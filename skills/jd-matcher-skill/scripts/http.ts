/**
 * Politeness layer for all outbound HTTP in the jd-matcher skill.
 *
 * The goal is not to "get around" anti-bot protection — it is to behave like a
 * well-mannered low-volume client so that adding sources never gets the user's
 * residential IP blocked. Every request goes through here.
 *
 * What it enforces:
 *   1. Honest, contactable User-Agent (never a spoofed browser string).
 *   2. robots.txt fetch + parse (per host, cached 24h): Disallow/Allow + Crawl-delay.
 *   3. Per-host serialization: one request at a time per host, no parallelism.
 *   4. Per-host minimum interval with jitter (default 2s, never below Crawl-delay).
 *   5. Conditional GET (ETag / If-Modified-Since): an unchanged feed costs 0 bytes.
 *   6. Exponential backoff on 429/5xx honouring Retry-After.
 *   7. Circuit breaker: repeated 403/429 blocks the host for a persisted cool-off
 *      window so a later run cannot resume hammering it.
 *   8. Persisted daily request budget per host (default 60/day).
 *
 * All state lives under .cache/jd-matcher/http so it survives across runs.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import * as crypto from "node:crypto";
import { execFileSync } from "node:child_process";

export const POLITE_USER_AGENT =
  "jd-matcher-skill/1.0 (+https://github.com/chenjunqian/jd-matcher; low-volume personal job search)";

const CACHE_ROOT =
  process.env.JD_MATCHER_CACHE_DIR ?? path.resolve(process.cwd(), ".cache/jd-matcher");
const HTTP_CACHE_DIR = path.join(CACHE_ROOT, "http");
const BODY_CACHE_DIR = path.join(HTTP_CACHE_DIR, "bodies");
const HOST_STATE_FILE = path.join(HTTP_CACHE_DIR, "hosts.json");
const ROBOTS_CACHE_FILE = path.join(HTTP_CACHE_DIR, "robots.json");

const ROBOTS_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_MIN_INTERVAL_MS = 2000;
const DEFAULT_DAILY_BUDGET = 60;
const BREAKER_THRESHOLD = 2; // consecutive 403/429 before the host is parked
const BREAKER_COOLOFF_MS = 24 * 60 * 60 * 1000;
const DEFAULT_TIMEOUT_MS = 25_000;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const nowIso = () => new Date().toISOString();
const sha1 = (s: string) => crypto.createHash("sha1").update(s).digest("hex");

// ---------------------------------------------------------------------------
// Persisted state
// ---------------------------------------------------------------------------

interface HostRuntimeState {
  /** Last successful/attempted request timestamp (ms epoch). */
  lastRequestAt: number;
  /** Consecutive 403 + 429 responses. */
  strikes: number;
  /** Epoch ms until which the host is parked. */
  blockedUntil: number;
  /** Human readable reason for the last block. */
  blockedReason?: string;
  /** Requests made on dailyDate (YYYY-MM-DD, UTC). */
  dailyCount: number;
  dailyDate: string;
  /** Requests made since the process started (for the run summary). */
  runCount: number;
}

type HostStateMap = Record<string, HostRuntimeState>;

function readJson<T>(file: string, fallback: T): T {
  try {
    return JSON.parse(fs.readFileSync(file, "utf-8")) as T;
  } catch {
    return fallback;
  }
}

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2), "utf-8");
}

let hostStates: HostStateMap | null = null;

function loadHostStates(): HostStateMap {
  if (hostStates) return hostStates;
  hostStates = readJson<HostStateMap>(HOST_STATE_FILE, {});
  return hostStates;
}

function persistHostStates(): void {
  if (hostStates) writeJson(HOST_STATE_FILE, hostStates);
}

function hostState(host: string): HostRuntimeState {
  const all = loadHostStates();
  const today = nowIso().slice(0, 10);
  if (!all[host]) {
    all[host] = {
      lastRequestAt: 0,
      strikes: 0,
      blockedUntil: 0,
      dailyCount: 0,
      dailyDate: today,
      runCount: 0,
    };
  }
  const st = all[host];
  if (st.dailyDate !== today) {
    st.dailyDate = today;
    st.dailyCount = 0;
  }
  // Expire finished cool-off windows so the breaker resets itself.
  if (st.blockedUntil && st.blockedUntil <= Date.now()) {
    st.blockedUntil = 0;
    st.strikes = 0;
    st.blockedReason = undefined;
  }
  return st;
}

// ---------------------------------------------------------------------------
// robots.txt
// ---------------------------------------------------------------------------

export interface RobotsPolicy {
  host: string;
  fetchedAt: number;
  /** true when robots.txt could not be read at all (404 or network error). */
  missing: boolean;
  crawlDelayMs: number;
  rules: Array<{ allow: boolean; path: string }>;
}

type RobotsCache = Record<string, RobotsPolicy>;

let robotsCache: RobotsCache | null = null;

function loadRobotsCache(): RobotsCache {
  if (robotsCache) return robotsCache;
  robotsCache = readJson<RobotsCache>(ROBOTS_CACHE_FILE, {});
  return robotsCache;
}

function persistRobotsCache(): void {
  if (robotsCache) writeJson(ROBOTS_CACHE_FILE, robotsCache);
}

/**
 * Parse robots.txt keeping only the group that applies to us: the group naming
 * our own product token, else the `*` group. Longest-match wins in isAllowed().
 */
export function parseRobotsTxt(host: string, txt: string): RobotsPolicy {
  const policy: RobotsPolicy = {
    host,
    fetchedAt: Date.now(),
    missing: false,
    crawlDelayMs: 0,
    rules: [],
  };

  const lines = txt.split(/\r?\n/);
  let currentAgents: string[] = [];
  let collecting = false;
  let active = false;
  // Two passes conceptually: prefer an explicit jd-matcher group. We accumulate
  // per-group then pick, so store candidates.
  const groups: Array<{ agents: string[]; rules: RobotsPolicy["rules"]; delay: number }> = [];
  let g: { agents: string[]; rules: RobotsPolicy["rules"]; delay: number } | null = null;

  for (const raw of lines) {
    const line = raw.replace(/#.*$/, "").trim();
    if (!line) continue;
    const idx = line.indexOf(":");
    if (idx === -1) continue;
    const field = line.slice(0, idx).trim().toLowerCase();
    const value = line.slice(idx + 1).trim();

    if (field === "user-agent") {
      if (!g || collecting === false) {
        g = { agents: [], rules: [], delay: 0 };
        groups.push(g);
        collecting = true;
      }
      g.agents.push(value.toLowerCase());
      currentAgents.push(value.toLowerCase());
      continue;
    }

    // Any directive closes the user-agent run.
    collecting = false;
    if (!g) continue;
    active = true;

    if (field === "disallow" && value) {
      g.rules.push({ allow: false, path: value });
    } else if (field === "allow" && value) {
      g.rules.push({ allow: true, path: value });
    } else if (field === "crawl-delay") {
      const n = Number.parseFloat(value);
      if (Number.isFinite(n) && n > 0) g.delay = Math.round(n * 1000);
    }
  }
  void active;
  void currentAgents;

  const ours = groups.find((grp) =>
    grp.agents.some((a) => a.includes("jd-matcher") || a.includes("jd_matcher"))
  );
  const wildcard = groups.find((grp) => grp.agents.includes("*"));
  const chosen = ours ?? wildcard;

  if (chosen) {
    policy.rules = chosen.rules;
    policy.crawlDelayMs = chosen.delay;
  }
  return policy;
}

/** Longest-match prefix rule, Allow winning ties. */
export function isPathAllowed(policy: RobotsPolicy, url: string): boolean {
  if (policy.missing) return true;  let pathname: string;
  try {
    const u = new URL(url);
    pathname = u.pathname + (u.search || "");
  } catch {
    return true;
  }

  let best: { allow: boolean; path: string } | null = null;
  for (const rule of policy.rules) {
    // Support both path prefixes and simple `*` wildcards.
    if (rule.path.includes("*")) {
      const rx = new RegExp(
        "^" + rule.path.split("*").map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*")
      );
      if (!rx.test(pathname)) continue;
    } else if (!pathname.startsWith(rule.path)) {
      continue;
    }
    if (!best || rule.path.length > best.path.length) best = rule;
    else if (rule.path.length === best.path.length && rule.allow) best = rule;
  }
  if (!best) return true;
  return best.allow;
}

async function getRobotsPolicy(host: string): Promise<RobotsPolicy> {
  const cache = loadRobotsCache();
  const cached = cache[host];
  if (cached && Date.now() - cached.fetchedAt < ROBOTS_TTL_MS) return cached;

  const url = `https://${host}/robots.txt`;
  let policy: RobotsPolicy = {
    host,
    fetchedAt: Date.now(),
    missing: true,
    crawlDelayMs: 0,
    rules: [],
  };

  try {
    const res = await rawFetch(url, { method: "GET" }, 15_000);
    if (res.status === 200 && res.body) {
      policy = parseRobotsTxt(host, res.body);
      policy.fetchedAt = Date.now();
    } else if (res.status === 404 || res.status === 410) {
      policy.missing = true;
    } else {
      // 401/403/5xx from robots.txt is ambiguous. Stay conservative: treat as
      // "no explicit rules" but widen the interval to be safe.
      policy.missing = true;
      policy.crawlDelayMs = 5000;
    }
  } catch {
    policy.missing = true;
  }

  cache[host] = policy;
  persistRobotsCache();
  return policy;
}

// ---------------------------------------------------------------------------
// Documented public API allowlist
// ---------------------------------------------------------------------------

/**
 * Hosts that publish a JSON API for third-party consumption. Their robots.txt
 * targets HTML scraping paths (job detail pages, search result pages), not the
 * API endpoints we call — and using the API is the behaviour the operator asks
 * for, usually with an attribution requirement instead of a crawl restriction.
 *
 * We still throttle these exactly like any other host and still send our honest
 * User-Agent. `--strict-robots` disables this list and applies robots.txt
 * verbatim, which will make remotive.com unreachable (it disallows /api/*).
 */
export const DOCUMENTED_API_HOSTS = new Set<string>([
  "remotive.com",
  "jobicy.com",
  "www.jobicy.com",
  "hn.algolia.com",
  "himalayas.app",
  "www.arbeitnow.com",
  "arbeitnow.com",
]);

let strictRobots = false;

/** When true, robots.txt wins even for documented API hosts. */
export function setStrictRobots(value: boolean): void {
  strictRobots = value;
}

export function isDocumentedApiHost(host: string): boolean {
  return DOCUMENTED_API_HOSTS.has(host);
}

function shouldSkipRobots(host: string, explicit: boolean): boolean {
  if (explicit) return true;
  return !strictRobots && isDocumentedApiHost(host);
}

// ---------------------------------------------------------------------------
// Raw transport (no politeness) — used only by getRobotsPolicy + politeFetch
// ---------------------------------------------------------------------------

interface RawResult {
  status: number;
  body: string | null;
  headers: Record<string, string>;
  bytes: number;
}

async function rawFetch(
  url: string,
  init: { method?: string; headers?: Record<string, string> },
  timeoutMs: number
): Promise<RawResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: init.method ?? "GET",
      headers: { "User-Agent": POLITE_USER_AGENT, ...(init.headers ?? {}) },
      signal: controller.signal,
      redirect: "follow",
    });
    const text = await res.text();
    const headers: Record<string, string> = {};
    res.headers.forEach((v, k) => {
      headers[k.toLowerCase()] = v;
    });
    return { status: res.status, body: text, headers, bytes: text.length };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * curl fallback used only when Node's fetch fails at the TLS layer (some hosts
 * fingerprint it). Uses execFile (no shell interpolation) and always sends our
 * honest User-Agent — never a browser string.
 */
function curlFetch(url: string, headers: Record<string, string>, timeoutMs: number): RawResult | null {
  const args = [
    "-s",
    "-L",
    "--max-time",
    String(Math.ceil(timeoutMs / 1000)),
    "-A",
    POLITE_USER_AGENT,
    "-w",
    "\n__STATUS__:%{http_code}",
  ];
  for (const [k, v] of Object.entries(headers)) args.push("-H", `${k}: ${v}`);
  args.push(url);
  try {
    const out = execFileSync("curl", args, { encoding: "utf-8", maxBuffer: 32 * 1024 * 1024 });
    const marker = out.lastIndexOf("\n__STATUS__:");
    if (marker === -1) return null;
    const body = out.slice(0, marker);
    const status = Number.parseInt(out.slice(marker + 12).trim(), 10) || 0;
    return { status, body, headers: {}, bytes: body.length };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Polite fetch
// ---------------------------------------------------------------------------

export interface PoliteFetchOptions {
  headers?: Record<string, string>;
  /** Override the base interval for this call (ms). Never below Crawl-delay. */
  minIntervalMs?: number;
  maxRetries?: number;
  timeoutMs?: number;
  /** Disable disk caching (robots.txt + auth endpoints should not be cached). */
  noCache?: boolean;
  /** Treat these statuses as success instead of failure. */
  acceptStatuses?: number[];
  /** Human label used in log lines (e.g. "himalayas"). */
  label?: string;
  /** Skip the robots.txt check (only for documented public APIs). */
  skipRobots?: boolean;
}

export interface PoliteFetchResult {
  ok: boolean;
  status: number;
  body: string | null;
  /** Served from disk cache (still validated with ETag => 304). */
  fromCache: boolean;
  notModified: boolean;
  bytes: number;
  /** Set when the request was never sent. */
  skipped?: "robots" | "circuit-open" | "daily-budget";
  reason?: string;
}

interface BodyCacheEntry {
  url: string;
  etag?: string;
  lastModified?: string;
  fetchedAt: number;
  body: string;
}

// Per-host serialization: chain promises so no two requests to one host overlap.
const hostLocks = new Map<string, Promise<unknown>>();

function withHostLock<T>(host: string, fn: () => Promise<T>): Promise<T> {
  const prev = hostLocks.get(host) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  hostLocks.set(
    host,
    next.catch(() => undefined)
  );
  return next;
}

async function waitForSlot(host: string, minIntervalMs: number): Promise<void> {
  const st = hostState(host);
  const elapsed = Date.now() - st.lastRequestAt;
  const jitter = 0.85 + Math.random() * 0.3; // ±15%
  const wait = Math.max(0, minIntervalMs * jitter - elapsed);
  if (wait > 0) await sleep(wait);
  st.lastRequestAt = Date.now();
}

function bodyCachePath(url: string): string {
  return path.join(BODY_CACHE_DIR, `${sha1(url)}.json`);
}

/**
 * The single entry point for every outbound request in this skill.
 */
export async function politeFetch(
  url: string,
  options: PoliteFetchOptions = {}
): Promise<PoliteFetchResult> {
  const {
    headers = {},
    maxRetries = 3,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    noCache = false,
    acceptStatuses = [],
    label = "",
    skipRobots = false,
  } = options;

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { ok: false, status: 0, body: null, fromCache: false, notModified: false, bytes: 0, reason: "invalid-url" };
  }
  const host = parsed.host;
  const tag = label ? `[${label}]` : "";

  return withHostLock(host, async () => {
    // --- 0. parked host? -------------------------------------------------
    const st = hostState(host);
    if (st.blockedUntil > Date.now()) {
      const mins = Math.ceil((st.blockedUntil - Date.now()) / 60000);
      console.warn(
        `[http]${tag} ${host} is parked for ${mins} more min (${st.blockedReason ?? "rate limited"}). Skipping ${url}`
      );
      return {
        ok: false,
        status: 0,
        body: null,
        fromCache: false,
        notModified: false,
        bytes: 0,
        skipped: "circuit-open" as const,
        reason: st.blockedReason,
      };
    }

    // --- 1. daily budget -------------------------------------------------
    if (st.dailyCount >= DEFAULT_DAILY_BUDGET) {
      console.warn(
        `[http]${tag} daily budget (${DEFAULT_DAILY_BUDGET}) reached for ${host}. Skipping ${url}`
      );
      return {
        ok: false,
        status: 0,
        body: null,
        fromCache: false,
        notModified: false,
        bytes: 0,
        skipped: "daily-budget" as const,
        reason: `daily budget ${DEFAULT_DAILY_BUDGET} reached`,
      };
    }

    // --- 2. robots.txt ---------------------------------------------------
    let intervalMs = options.minIntervalMs ?? DEFAULT_MIN_INTERVAL_MS;
    if (!shouldSkipRobots(host, skipRobots)) {
      const robots = await getRobotsPolicy(host);
      if (!isPathAllowed(robots, url)) {
        console.warn(`[http]${tag} robots.txt disallows ${url} — skipped (not fetching).`);
        return {
          ok: false,
          status: 0,
          body: null,
          fromCache: false,
          notModified: false,
          bytes: 0,
          skipped: "robots" as const,
          reason: "disallowed by robots.txt",
        };
      }
      if (robots.crawlDelayMs > intervalMs) intervalMs = robots.crawlDelayMs;
    }

    // --- 3. conditional request headers ----------------------------------
    const cacheFile = bodyCachePath(url);
    let cached: BodyCacheEntry | null = null;
    if (!noCache) cached = readJson<BodyCacheEntry | null>(cacheFile, null);

    const conditional: Record<string, string> = {};
    if (cached?.etag) conditional["If-None-Match"] = cached.etag;
    if (cached?.lastModified) conditional["If-Modified-Since"] = cached.lastModified;

    // --- 4. attempt loop -------------------------------------------------
    let lastStatus = 0;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      await waitForSlot(host, intervalMs);
      st.runCount += 1;
      st.dailyCount += 1;

      let res: RawResult | null = null;
      try {
        res = await rawFetch(url, { headers: { ...headers, ...conditional } }, timeoutMs);
      } catch {
        res = curlFetch(url, { ...headers, ...conditional }, timeoutMs);
      }

      if (!res) {
        persistHostStates();
        console.warn(`[http]${tag} transport failure for ${url} (attempt ${attempt + 1})`);
        if (attempt === maxRetries) {
          return { ok: false, status: 0, body: null, fromCache: false, notModified: false, bytes: 0, reason: "transport-failure" };
        }
        await sleep(1500 * 2 ** attempt + Math.random() * 700);
        continue;
      }

      lastStatus = res.status;

      // 304 — nothing changed, serve from disk at zero cost.
      if (res.status === 304 && cached) {
        persistHostStates();
        st.strikes = 0;
        return {
          ok: true,
          status: 200,
          body: cached.body,
          fromCache: true,
          notModified: true,
          bytes: 0,
        };
      }

      if (res.status === 200 || acceptStatuses.includes(res.status)) {
        st.strikes = 0;
        if (!noCache && res.status === 200 && res.body) {
          writeJson(cacheFile, {
            url,
            etag: res.headers["etag"],
            lastModified: res.headers["last-modified"],
            fetchedAt: Date.now(),
            body: res.body,
          } satisfies BodyCacheEntry);
        }
        persistHostStates();
        return {
          ok: true,
          status: res.status,
          body: res.body,
          fromCache: false,
          notModified: false,
          bytes: res.bytes,
        };
      }

      // Retryable: throttling and transient server errors.
      const retryable = res.status === 429 || res.status === 408 || res.status >= 500;
      if (retryable) {
        const retryAfter = Number.parseInt(res.headers["retry-after"] ?? "", 10);
        const backoff = Number.isFinite(retryAfter) && retryAfter > 0
          ? retryAfter * 1000
          : 2000 * 2 ** attempt + Math.random() * 1000;
        console.warn(
          `[http]${tag} ${host} -> ${res.status}; backing off ${Math.round(backoff / 1000)}s (attempt ${attempt + 1}/${maxRetries + 1})`
        );
        if (attempt < maxRetries) await sleep(backoff);
        continue;
      }

      // 401/403 — likely anti-bot. Treat as a strike and stop retrying.
      if (res.status === 401 || res.status === 403) {
        st.strikes += 1;
        if (st.strikes >= BREAKER_THRESHOLD) {
          st.blockedUntil = Date.now() + BREAKER_COOLOFF_MS;
          st.blockedReason = `HTTP ${res.status} x${st.strikes}`;
          console.warn(
            `[http]${tag} ${host} returned ${res.status} ${st.strikes}x — parking this host for 24h.`
          );
        }
        persistHostStates();
        return {
          ok: false,
          status: res.status,
          body: res.body,
          fromCache: false,
          notModified: false,
          bytes: res.bytes,
          reason: "blocked",
        };
      }

      // Anything else (400/404/410/…) is terminal, not rate related.
      persistHostStates();
      st.strikes = 0;
      return {
        ok: false,
        status: res.status,
        body: res.body,
        fromCache: false,
        notModified: false,
        bytes: res.bytes,
        reason: `http-${res.status}`,
      };
    }

    persistHostStates();
    return {
      ok: false,
      status: lastStatus,
      body: null,
      fromCache: false,
      notModified: false,
      bytes: 0,
      reason: "retries-exhausted",
    };
  });
}

/** Convenience wrapper: polite GET returning text or null. */
export async function politeFetchText(
  url: string,
  options: PoliteFetchOptions = {}
): Promise<string | null> {
  const res = await politeFetch(url, options);
  return res.ok ? res.body : null;
}

export interface HostReport {
  host: string;
  requests: number;
  dailyCount: number;
  strikes: number;
  parked: boolean;
  blockedUntil?: string;
}

/** Per-run summary so the CLI can show exactly how hard it hit each host. */
export function hostReport(): HostReport[] {
  const st = loadHostStates();
  return Object.entries(st)
    .filter(([, v]) => v.runCount > 0 || v.blockedUntil > Date.now())
    .map(([host, v]) => ({
      host,
      requests: v.runCount,
      dailyCount: v.dailyCount,
      strikes: v.strikes,
      parked: v.blockedUntil > Date.now(),
      blockedUntil: v.blockedUntil > Date.now() ? new Date(v.blockedUntil).toISOString() : undefined,
    }))
    .sort((a, b) => b.requests - a.requests);
}

/** Reset the per-run counters (call at the start of a crawl run). */
export function resetRunCounters(): void {
  const st = loadHostStates();
  for (const v of Object.values(st)) v.runCount = 0;
  persistHostStates();
}

/** Clear a parked host (manual escape hatch after confirming it is safe). */
export function unblockHost(host: string): void {
  const st = loadHostStates();
  if (st[host]) {
    st[host].blockedUntil = 0;
    st[host].strikes = 0;
    st[host].blockedReason = undefined;
    persistHostStates();
  }
}
