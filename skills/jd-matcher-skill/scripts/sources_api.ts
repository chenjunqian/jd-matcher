/**
 * Additional crawl sources that expose documented, low-risk interfaces.
 *
 * Each of these is preferred over HTML scraping precisely because the token/IP
 * cost of getting it wrong is low:
 *
 *   himalayas  -> public JSON API at /jobs/api (robots.txt allows it; the
 *                 disallow rules cover /jobs?q= and /jobs?page=, not /jobs/api)
 *   jobicy     -> public JSON API (v2), documented, count<=50 per call
 *   hn-hiring  -> official Algolia HN Search API for the monthly
 *                 "Ask HN: Who is hiring?" thread (comments only)
 *
 * All traffic goes through politeFetch, which enforces robots.txt, a per-host
 * interval, conditional GETs, backoff and a circuit breaker.
 */

import type { JobMarkdownDocument } from "./types.ts";
import { cleanHtmlToMarkdown } from "./utils.ts";
import { politeFetch } from "./http.ts";

const nowIso = () => new Date().toISOString();

/** Himalayas/lists some array fields as stringified Python-ish lists. */
function looseArray(value: unknown): string[] {
  if (Array.isArray(value)) return value.map((v) => String(v)).filter(Boolean);
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith("[")) {
      try {
        const parsed = JSON.parse(trimmed.replace(/'/g, '"'));
        if (Array.isArray(parsed)) return parsed.map((v) => String(v)).filter(Boolean);
      } catch {
        // fall through to comma split
      }
      return trimmed
        .replace(/^\[|\]$/g, "")
        .split(",")
        .map((s) => s.trim().replace(/^['"]|['"]$/g, ""))
        .filter(Boolean);
    }
    return [trimmed];
  }
  return [];
}

function unixToIso(value: unknown): string {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return nowIso();
  // Himalayas returns seconds; guard against millisecond values.
  return new Date(n > 1e12 ? n : n * 1000).toISOString();
}

function salaryLabel(min: unknown, max: unknown, currency: unknown, period: unknown): string {
  const lo = Number(min);
  const hi = Number(max);
  const cur = typeof currency === "string" ? currency : "";
  const hasLo = Number.isFinite(lo) && lo > 0;
  const hasHi = Number.isFinite(hi) && hi > 0;
  if (!hasLo && !hasHi) return "";
  const range = hasLo && hasHi ? `${lo}-${hi}` : hasLo ? `${lo}+` : `<=${hi}`;
  const per = typeof period === "string" && period ? `/${period}` : "";
  return `${cur} ${range}${per}`.trim();
}

// ---------------------------------------------------------------------------
// Himalayas
// ---------------------------------------------------------------------------

const HIMALAYAS_API = "https://himalayas.app/jobs/api";

export interface HimalayasFetchOptions {
  limit?: number;
  /** Max API pages per run (each page = 1 HTTP request). Default 3. */
  pages?: number;
  /** Only keep jobs whose timezoneRestrictions include this UTC offset. */
  utcOffset?: number;
}

export function parseHimalayasJobs(payload: any, utcOffset?: number): JobMarkdownDocument[] {
  const jobs: any[] = Array.isArray(payload?.jobs) ? payload.jobs : [];
  const out: JobMarkdownDocument[] = [];

  for (const job of jobs) {
    const title = String(job?.title ?? "").trim();
    const company = String(job?.companyName ?? "").trim();
    const url = String(job?.guid ?? job?.applicationLink ?? "").trim() || HIMALAYAS_API;
    if (!title || !company) continue;

    const locations = looseArray(job?.locationRestrictions);
    const tzRaw: unknown[] = Array.isArray(job?.timezoneRestrictions)
      ? job.timezoneRestrictions
      : looseArray(job?.timezoneRestrictions);
    const tz: number[] = tzRaw.map((v) => Number(v)).filter((n) => Number.isFinite(n));

    if (typeof utcOffset === "number" && tz.length > 0 && !tz.includes(utcOffset)) continue;

    const tags = [
      ...looseArray(job?.parentCategories),
      ...looseArray(job?.categories),
      ...looseArray(job?.seniority),
      String(job?.employmentType ?? ""),
    ]
      .map((t) => t.toLowerCase().trim())
      .filter(Boolean);

    const label =
      locations.length > 0
        ? locations
        : tz.length > 0
          ? [`UTC${tz.map((h: number) => (h >= 0 ? `+${h}` : String(h))).join("/")}`]
          : ["Anywhere in the World"];

    const desc = cleanHtmlToMarkdown(String(job?.description ?? ""));
    const slug = String(job?.companySlug ?? "").trim();

    out.push({
      metadata: {
        id: `himalayas-${slug || "co"}-${String(job?.guid ?? title).split("/").filter(Boolean).pop() ?? ""}`.slice(0, 120),
        title,
        company,
        source: "himalayas",
        url,
        posted_at: unixToIso(job?.pubDate),
        crawled_at: nowIso(),
        locations: label,
        salary: salaryLabel(job?.minSalary, job?.maxSalary, job?.currency, job?.salaryPeriod),
        tags: Array.from(new Set(tags)),
        status: "active",
      },
      markdownContent: `# ${title} - ${company}\n\n## Job Details\n\n${desc}\n`,
    });
  }
  return out;
}

export async function crawlHimalayas(options: HimalayasFetchOptions = {}): Promise<JobMarkdownDocument[]> {
  const { limit = 40, pages = 3, utcOffset } = options;
  const collected: JobMarkdownDocument[] = [];
  let cursor: string | undefined;
  const pageSize = Math.min(50, Math.max(10, Math.ceil(limit / pages)));

  for (let page = 0; page < pages && collected.length < limit; page++) {
    const params = new URLSearchParams({ limit: String(pageSize) });
    if (cursor) params.set("cursor", cursor);
    // Fall back to offset only for the first page (cursor pagination is preferred).
    if (!cursor && page > 0) params.set("offset", String(page * pageSize));

    const res = await politeFetch(`${HIMALAYAS_API}?${params.toString()}`, {
      label: "himalayas",
      acceptStatuses: [404],
    });
    if (!res.ok || !res.body) {
      console.warn(`[himalayas] page ${page} failed (status ${res.status}${res.reason ? `, ${res.reason}` : ""})`);
      break;
    }

    let payload: any;
    try {
      payload = JSON.parse(res.body);
    } catch {
      console.warn(`[himalayas] page ${page} returned non-JSON`);
      break;
    }

    const docs = parseHimalayasJobs(payload, utcOffset);
    collected.push(...docs);

    cursor = typeof payload?.nextCursor === "string" ? payload.nextCursor : undefined;
    const total = Number(payload?.totalCount);
    if (res.fromCache) {
      // Conditional GET returned 304: the feed is byte-identical to last run, so
      // paging deeper would only spend requests to re-read jobs we already have.
      console.log(`[himalayas] feed unchanged since last run (304) — stopping after page ${page}`);
      break;
    }
    if (!cursor && Number.isFinite(total) && (page + 1) * pageSize >= total) break;
  }

  return collected.slice(0, limit);
}

// ---------------------------------------------------------------------------
// Jobicy
// ---------------------------------------------------------------------------

const JOBICY_API = "https://jobicy.com/api/v2/remote-jobs";

export function parseJobicyJobs(payload: any): JobMarkdownDocument[] {
  const jobs: any[] = Array.isArray(payload?.jobs) ? payload.jobs : [];
  const out: JobMarkdownDocument[] = [];

  for (const job of jobs) {
    const title = String(job?.jobTitle ?? "").trim();
    const company = String(job?.companyName ?? "").trim();
    const url = String(job?.url ?? "").trim();
    if (!title || !company || !url) continue;

    const geo = String(job?.jobGeo ?? "").trim();
    const tags = [
      ...looseArray(job?.jobIndustry),
      ...looseArray(job?.jobType),
      ...looseArray(job?.jobLevel),
    ]
      .map((t) => t.toLowerCase().trim())
      .filter(Boolean);

    out.push({
      metadata: {
        id: `jobicy-${String(job?.id ?? url.split("/").pop())}`,
        title,
        company,
        source: "jobicy",
        url,
        posted_at: job?.pubDate ? new Date(job.pubDate).toISOString() : nowIso(),
        crawled_at: nowIso(),
        locations: geo ? [geo] : ["Anywhere in the World"],
        salary: salaryLabel(job?.salaryMin, job?.salaryMax, job?.salaryCurrency, job?.salaryPeriod),
        tags: Array.from(new Set(tags)),
        status: "active",
      },
      markdownContent: `# ${title} - ${company}\n\n## Job Details\n\n${cleanHtmlToMarkdown(
        String(job?.jobDescription ?? "")
      )}\n`,
    });
  }
  return out;
}

export async function crawlJobicy(limit = 50): Promise<JobMarkdownDocument[]> {
  const count = Math.min(50, Math.max(1, limit));
  const res = await politeFetch(`${JOBICY_API}?count=${count}`, { label: "jobicy" });
  if (!res.ok || !res.body) {
    console.warn(`[jobicy] fetch failed (status ${res.status}${res.reason ? `, ${res.reason}` : ""})`);
    return [];
  }
  try {
    return parseJobicyJobs(JSON.parse(res.body)).slice(0, limit);
  } catch {
    console.warn("[jobicy] returned non-JSON");
    return [];
  }
}

// ---------------------------------------------------------------------------
// Hacker News "Who is hiring?"
// ---------------------------------------------------------------------------

const HN_ALGOLIA = "https://hn.algolia.com/api/v1";
const HN_ITEM = "https://news.ycombinator.com/item?id=";

export interface HnThreadRef {
  storyId: string;
  title: string;
  createdAt: string;
  numComments: number;
}

/** Find the most recent monthly "Ask HN: Who is hiring?" thread. */
export async function findLatestHnHiringThread(): Promise<HnThreadRef | null> {
  const url = `${HN_ALGOLIA}/search_by_date?tags=story,author_whoishiring&query=hiring&hitsPerPage=5`;
  const res = await politeFetch(url, { label: "hn", skipRobots: true });
  if (!res.ok || !res.body) return null;
  try {
    const payload = JSON.parse(res.body);
    const hit = (payload?.hits ?? []).find((h: any) =>
      /who is hiring/i.test(String(h?.title ?? ""))
    );
    if (!hit) return null;
    return {
      storyId: String(hit.objectID),
      title: String(hit.title),
      createdAt: String(hit.created_at),
      numComments: Number(hit.num_comments ?? 0),
    };
  } catch {
    return null;
  }
}

const HN_REMOTE_NO = /\b(no|onsite|on-site|in-office|in office|hybrid)\b/i;
const HN_REMOTE_YES = /\b(yes|fully remote|100% remote|remote[- ]first)\b/i;

/** Strip HTML from an Algolia comment body and normalise line breaks. */
export function hnCommentToText(html: string): string {
  return html
    .replace(/<p>/gi, "\n\n")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex) => String.fromCharCode(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_m, dec) => String.fromCharCode(Number.parseInt(dec, 10)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Segments that read like a role rather than a company, URL or location. */
const ROLE_SEGMENT =
  /\b(engineer|engineering|developer|devops|sre|site reliability|architect|scientist|designer|manager|director|lead|founder|analyst|researcher|programmer|administrator|consultant|intern|cto|vp|head of)\b/i;

const URL_LIKE = /^(https?:\/\/|www\.)|\.[a-z]{2,}(\/|$)/i;

/** Pipe segments that describe the working mode, not the role. */
const REMOTE_OR_TYPE_TOKEN =
  /^(remote|fully remote|onsite|on-site|hybrid|in[- ]office|full[- ]?time|part[- ]?time|contract|contractor|freelance|internship)$/i;

export interface HnPosting {
  company: string;
  title: string;
  location: string;
  remote: "yes" | "no" | "unspecified";
  salary: string;
  url: string;
  postedAt: string;
  body: string;
}

const FIELD_LABELS =
  /^(company|role|roles|position|title|location|locations|remote|salary|compensation|tech|technologies|stack|website|url|apply|contact|email|visa|onsite|on-site|timezone|time zone|employment|type|equity|notes)\s*:/i;

/**
 * Parse a "Who is hiring?" top-level comment.
 *
 * Real postings use both `A | B | C` one-liners and `Label: value` blocks, so
 * both shapes are handled and the whole first line is kept when nothing matches.
 */
export function parseHnPosting(text: string, url: string, postedAt: string): HnPosting | null {
  const lines = text.split("\n").map((l) => l.trim());
  const firstLine = lines.find((l) => l.length > 0);
  if (!firstLine) return null;

  const pick = (label: RegExp): string => {
    for (const line of lines) {
      if (label.test(line)) {
        return line.replace(label, "").trim().replace(/^[-–—:\s]+/, "");
      }
    }
    return "";
  };

  const pipes = firstLine
    .split("|")
    .map((s) => s.trim())
    .filter(Boolean);

  // --- company ---
  // The company is almost always pipe[0]; guard against posts that start with a
  // role or a URL instead.
  let company = pipes[0] ?? firstLine;
  if (URL_LIKE.test(company) || (ROLE_SEGMENT.test(company) && company.length > 40)) {
    company = pick(/^(company|companies)\s*:/i) || company;
  }
  // Buggy posts sometimes start with a field label ("Location: ..."); fall back
  // to the next segment so the company cell is not nonsense.
  if (FIELD_LABELS.test(company) && pipes.length > 1) {
    const next = pipes.find((s, i) => i > 0 && !FIELD_LABELS.test(s));
    if (next) company = next;
  }

  // --- title ---
  // Prefer an explicit Role: field, then the first pipe segment that reads like
  // a role. This fixes posts shaped `Company | https://site | Role`.
  let title = pick(/^(role|roles|position|title|hiring for)\s*:/i);
  if (!title) {
    for (const seg of pipes.slice(1)) {
      if (URL_LIKE.test(seg)) continue;
      if (ROLE_SEGMENT.test(seg)) {
        title = seg;
        break;
      }
    }
  }
  if (!title) {
    // Skip segments that are really a work-mode or employment-type token.
    const nonMeta = pipes
      .slice(1)
      .find((s) => !URL_LIKE.test(s) && !REMOTE_OR_TYPE_TOKEN.test(s));
    title = nonMeta ?? "Software Engineer";
  }

  // --- location / remote context ---
  // Keep every pipe segment that is neither the company nor the title: this is
  // where "Remote (US only)" / "EMEA" / "$180k" live, and they matter for geo.
  const locationField = pick(/^(location|locations|where|region)\s*:/i);
  const remoteField = pick(/^(remote|remote policy)\s*:/i);
  const leftovers = pipes
    .slice(1)
    .filter((s) => s !== title && !URL_LIKE.test(s) && s.length < 80);
  const locationToken = [remoteField, locationField, ...leftovers]
    .filter(Boolean)
    .join(" · ")
    .slice(0, 160);

  let remote: HnPosting["remote"] = "unspecified";
  // Use the head of the comment, not just the first line: many posts put
  // "Remote: Yes" on its own line below the company name.
  const context = `${text.slice(0, 800)}`;
  if (HN_REMOTE_NO.test(remoteField || "") && !HN_REMOTE_YES.test(remoteField || "")) {
    remote = "no";
  } else if (/\b(onsite|on-site|in-office|in office)\b/i.test(context) && !/remote/i.test(context)) {
    remote = "no";
  } else if (/\b(no remote|not remote|remote:? no)\b/i.test(context)) {
    remote = "no";
  } else if (/remote/i.test(context)) {
    // Covers both "Remote: Yes" and the very common bare "Remote" pipe segment.
    remote = "yes";
  }

  const salaryMatch = text.match(
    /(\$|USD|EUR|€|£|CAD|AUD)\s?\d{2,3}[,.]?\d*\s?[kK]?(\s?[-–]\s?(\$|USD|EUR|€|£)?\s?\d{2,3}[,.]?\d*\s?[kK]?)?/i
  );

  return {
    company: company.replace(/\s+/g, " ").slice(0, 120),
    title: title.replace(/\s+/g, " ").slice(0, 160),
    location: locationToken,
    remote,
    salary: salaryMatch ? salaryMatch[0].trim() : "",
    url,
    postedAt,
    body: text,
  };
}

export function hnPostingToDocument(posting: HnPosting): JobMarkdownDocument {
  const idBase = posting.url.split("id=").pop() ?? String(Date.now());
  return {
    metadata: {
      id: `hn-${idBase}`,
      title: posting.title,
      company: posting.company || "Unknown (HN)",
      source: "hn-hiring",
      url: posting.url,
      posted_at: posting.postedAt,
      crawled_at: nowIso(),
      locations: [
        posting.remote === "yes" ? "Remote" : "Unspecified",
        ...(posting.location ? [posting.location] : []),
      ],
      salary: posting.salary,
      tags: ["hn-who-is-hiring"],
      status: "active",
    },
    markdownContent: `# ${posting.title} - ${posting.company}\n\n## Job Details\n\nSource: Hacker News "Ask HN: Who is hiring?"\nThread post: ${posting.url}\n\n${posting.body}\n`,
  };
}

export interface HnFetchOptions {
  limit?: number;
  /** Max Algolia pages (200 comments each). Default 2. */
  pages?: number;
  /** Keep only postings that advertise remote. Default true. */
  remoteOnly?: boolean;
  threadId?: string;
}

export async function crawlHnWhoIsHiring(
  options: HnFetchOptions = {}
): Promise<JobMarkdownDocument[]> {
  const { limit = 40, pages = 2, remoteOnly = true, threadId } = options;

  let storyId = threadId;
  if (!storyId) {
    const thread = await findLatestHnHiringThread();
    if (!thread) {
      console.warn("[hn] could not locate the latest Who is hiring thread");
      return [];
    }
    storyId = thread.storyId;
    console.log(`[hn] using thread ${thread.storyId} — ${thread.title} (${thread.numComments} comments)`);
  }

  const out: JobMarkdownDocument[] = [];
  for (let page = 0; page < pages && out.length < limit; page++) {
    const url = `${HN_ALGOLIA}/search?tags=comment,story_${storyId}&hitsPerPage=200&page=${page}`;
    const res = await politeFetch(url, { label: "hn", skipRobots: true });
    if (!res.ok || !res.body) {
      console.warn(`[hn] page ${page} failed (status ${res.status})`);
      break;
    }
    let payload: any;
    try {
      payload = JSON.parse(res.body);
    } catch {
      break;
    }
    const hits: any[] = Array.isArray(payload?.hits) ? payload.hits : [];
    if (hits.length === 0) break;

    for (const hit of hits) {
      if (out.length >= limit) break;
      // Top-level postings only: replies are usually candidates pitching.
      if (String(hit?.parent_id ?? "") !== String(storyId)) continue;
      const text = hnCommentToText(String(hit?.comment_text ?? ""));
      if (text.length < 40) continue;
      const posting = parseHnPosting(text, `${HN_ITEM}${hit.objectID}`, String(hit.created_at ?? nowIso()));
      if (!posting) continue;
      if (remoteOnly && posting.remote !== "yes") continue;
      out.push(hnPostingToDocument(posting));
    }

    const nbPages = Number(payload?.nbPages ?? 0);
    if (!Number.isFinite(nbPages) || page + 1 >= nbPages) break;
  }

  return out;
}
