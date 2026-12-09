/**
 * Market observation for a China-based candidate.
 *
 * Everything here is read-only over the local knowledge base (data/jds) — it
 * makes zero network requests, so it is safe to run as often as you like while
 * still employed and not yet applying.
 *
 * Subcommands:
 *   snapshot    Write a dated market snapshot (JSON) + print the digest.
 *   trend       Diff the newest snapshot against the previous one.
 *   companies   Company-level watchlist ranked by hiring persistence + fit.
 *   eligibility Per-JD region/contractor classification table (debug aid).
 *
 * Usage:
 *   node skills/jd-matcher-skill/scripts/market.ts snapshot
 *   node skills/jd-matcher-skill/scripts/market.ts trend
 *   node skills/jd-matcher-skill/scripts/market.ts companies --top 40
 *   node skills/jd-matcher-skill/scripts/market.ts eligibility --verbose
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { normalizeCompanyKey } from "./utils.ts";
import { detectAgencyPlatform } from "./agency_blocklist.ts";

const ROOT = process.cwd();
const JDS_DIR = path.join(ROOT, "data/jds");
const MARKET_DIR = path.join(ROOT, "data/market");

// ---------------------------------------------------------------------------
// Loading
// ---------------------------------------------------------------------------

export interface JdRecord {
  file: string;
  id: string;
  title: string;
  company: string;
  source: string;
  url: string;
  postedAt: string;
  crawledAt: string;
  locations: string[];
  salary: string;
  tags: string[];
  body: string;
}

function parseScalar(raw: string): string {
  return raw.trim().replace(/^["']|["']$/g, "");
}

function parseList(raw: string): string[] {
  const inner = raw.trim().replace(/^\[|\]$/g, "").trim();
  if (!inner) return [];
  return inner
    .split(",")
    .map((s) => s.trim().replace(/^["']|["']$/g, ""))
    .filter(Boolean);
}

export function readJd(file: string): JdRecord | null {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf-8");
  } catch {
    return null;
  }
  if (!text.startsWith("---")) return null;
  const end = text.indexOf("\n---", 3);
  if (end === -1) return null;

  const head = text.slice(3, end);
  const body = text.slice(end + 4);
  const meta: Record<string, string> = {};
  for (const line of head.split("\n")) {
    const idx = line.indexOf(":");
    if (idx === -1) continue;
    meta[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
  }

  return {
    file,
    id: parseScalar(meta.id ?? ""),
    title: parseScalar(meta.title ?? ""),
    company: parseScalar(meta.company ?? ""),
    source: parseScalar(meta.source ?? ""),
    url: parseScalar(meta.url ?? ""),
    postedAt: parseScalar(meta.posted_at ?? ""),
    crawledAt: parseScalar(meta.crawled_at ?? ""),
    locations: parseList(meta.locations ?? ""),
    salary: parseScalar(meta.salary ?? ""),
    tags: parseList(meta.tags ?? ""),
    body,
  };
}

function walkJds(dir: string): string[] {
  const out: string[] = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkJds(full));
    else if (entry.isFile() && entry.name.endsWith(".md")) out.push(full);
  }
  return out;
}

export interface LoadStats {
  total: number;
  agencyFiltered: number;
  agencyNames: Record<string, number>;
}

/**
 * Load every JD in the knowledge base.
 *
 * Agency / talent-marketplace postings are dropped by default so the analysis
 * describes the direct-employer market only — same policy the crawl pipeline and
 * the evaluation reports already apply.
 */
export function loadAllJds(
  dir = JDS_DIR,
  options: { filterAgencies?: boolean; stats?: LoadStats } = {}
): JdRecord[] {
  const { filterAgencies = true, stats } = options;
  const all = walkJds(dir)
    .map(readJd)
    .filter((r): r is JdRecord => r !== null && Boolean(r.title));

  if (stats) {
    stats.total = all.length;
    stats.agencyFiltered = 0;
    stats.agencyNames = {};
  }
  if (!filterAgencies) return all;

  const kept: JdRecord[] = [];
  for (const jd of all) {
    const match = detectAgencyPlatform({
      company: jd.company,
      title: jd.title,
      url: jd.url,
      content: jd.body,
    });
    if (match) {
      if (stats) {
        stats.agencyFiltered += 1;
        stats.agencyNames[match.platform.name] = (stats.agencyNames[match.platform.name] ?? 0) + 1;
      }
      continue;
    }
    kept.push(jd);
  }
  return kept;
}

// ---------------------------------------------------------------------------
// Classification
// ---------------------------------------------------------------------------

/**
 * Where the candidate can legally be hired from.
 *
 * The whole market module is anchored on ONE country/region: "is this job open
 * to someone living in <anchor>?". The anchor is resolved from
 * `data/profile/expectations.md` (or `--anchor`), never hardcoded, so the same
 * dashboard works for a candidate in Shenzhen, São Paulo or Lagos.
 */
export interface EligibilityAnchor {
  key: string;
  /** Full name shown in headings, e.g. "China Mainland". */
  label: string;
  /** Short form used in funnel stage names, e.g. "China". */
  shortLabel: string;
  /**
   * Regex fragment (no flags) matching the anchor itself, or null in generic
   * mode (when no anchor could be determined).
   */
  selfSource: string | null;
  /**
   * Regex fragment matching broader region labels that should be read as
   * including the anchor ("APAC"/"Asia" for China, "LATAM" for Brazil).
   */
  scopeSource: string | null;
  /** True when this is the fallback used with no country information. */
  generic?: boolean;
  /** Optional UTC offset band that also implies the region. */
  utcOffsets?: number[];
}

export const ANCHORS: Record<string, EligibilityAnchor> = {
  china: {
    key: "china",
    label: "China Mainland",
    shortLabel: "China",
    selfSource: "china|mainland china|hong kong|macau|macao",
    scopeSource: "apac|asia|asia[ -]pacific|greater china",
    utcOffsets: [8],
  },
  india: {
    key: "india",
    label: "India",
    shortLabel: "India",
    selfSource: "india",
    scopeSource: "apac|asia|asia[ -]pacific|south asia",
    utcOffsets: [5.5],
  },
  singapore: {
    key: "singapore",
    label: "Singapore",
    shortLabel: "Singapore",
    selfSource: "singapore",
    scopeSource: "apac|asia|asia[ -]pacific",
    utcOffsets: [8],
  },
  us: {
    key: "us",
    label: "the United States",
    shortLabel: "US",
    selfSource: "united states|u\\.s\\.|usa|us",
    scopeSource: "north america|americas",
    utcOffsets: [-8, -7, -6, -5, -4],
  },
  uk: {
    key: "uk",
    label: "the United Kingdom",
    shortLabel: "UK",
    selfSource: "united kingdom|u\\.k\\.|uk|great britain",
    scopeSource: "emea|europe",
    utcOffsets: [0, 1],
  },
  eu: {
    key: "eu",
    label: "the EU",
    shortLabel: "EU",
    selfSource: "european union|eu|emea",
    scopeSource: "europe|emea",
    utcOffsets: [-1, 0, 1, 2, 3],
  },
  brazil: {
    key: "brazil",
    label: "Brazil",
    shortLabel: "Brazil",
    selfSource: "brazil|brasil",
    scopeSource: "latam|latin america|south america|americas",
    utcOffsets: [-5, -4, -3],
  },
  nigeria: {
    key: "nigeria",
    label: "Nigeria",
    shortLabel: "Nigeria",
    selfSource: "nigeria",
    scopeSource: "africa|emea|sub[ -]saharan africa",
    utcOffsets: [1],
  },
  philippines: {
    key: "philippines",
    label: "the Philippines",
    shortLabel: "Philippines",
    selfSource: "philippines",
    scopeSource: "apac|asia|asia[ -]pacific|southeast asia",
    utcOffsets: [8],
  },
  generic: {
    key: "generic",
    label: "your region",
    shortLabel: "your region",
    selfSource: null,
    scopeSource: null,
    generic: true,
  },
};

export const DEFAULT_ANCHOR = ANCHORS.china;

/** Resolve an anchor by key (case-insensitive), falling back to generic. */
export function getAnchor(key: string | undefined | null): EligibilityAnchor {
  if (!key) return DEFAULT_ANCHOR;
  const normalised = key.trim().toLowerCase();
  if (ANCHORS[normalised]) return ANCHORS[normalised];
  // Try a direct token match against the anchor self-tokens.
  for (const anchor of Object.values(ANCHORS)) {
    if (anchor.generic || !anchor.selfSource) continue;
    if (new RegExp(`^(?:${anchor.selfSource})$`, "i").test(normalised)) return anchor;
  }
  return ANCHORS.generic;
}

/**
 * Resolve the eligibility anchor from the candidate profile.
 *
 * Primary source is an explicit line in `data/profile/expectations.md`:
 *
 *     Work location anchor: China Mainland
 *
 * Without that line we fall back to scanning the whole profile for a known
 * country name, and finally to generic mode.
 */
export function resolveEligibilityAnchor(profilePath?: string): EligibilityAnchor {
  // An explicit --profile wins outright; the repo defaults are only a fallback.
  const candidates =
    profilePath && fs.existsSync(profilePath)
      ? [profilePath]
      : [
          path.join(ROOT, "data/profile/expectations.md"),
          path.join(ROOT, "data/profile/resume.md"),
        ].filter((p): p is string => fs.existsSync(p));

  const readFile = (file: string): string => {
    try {
      return fs.readFileSync(file, "utf-8");
    } catch {
      return "";
    }
  };

  const matchAnchorIn = (text: string): EligibilityAnchor | null => {
    const direct = getAnchor(text);
    if (!direct.generic) return direct;
    for (const anchor of Object.values(ANCHORS)) {
      if (anchor.generic || !anchor.selfSource) continue;
      if (new RegExp(`\\b(?:${anchor.selfSource})\\b`, "i").test(text)) return anchor;
    }
    return null;
  };

  // 1. An explicit anchor line always wins.
  for (const file of candidates) {
    const explicit = readFile(file).match(
      /(?:work\s+(?:location|authorization)s?\s*(?:anchor|region)|eligibility\s*anchor|location\s*anchor|工作地锚点)\s*[:\uff1a]\s*([^\n]+)/i
    );
    if (!explicit) continue;
    const hit = matchAnchorIn(explicit[1].trim());
    if (hit) return hit;
  }

  // 2. Fall back to the profile's declared job-location line, e.g.
  //    "Job location: Global, not exclude China Mainland".
  for (const file of candidates) {
    const line = readFile(file).match(
      /(?:job\s+location|location|locations|work(?:ing)?\s+location|工作地[点址]?)\s*[:\uff1a]\s*([^\n]+)/i
    );
    if (!line) continue;
    const hit = matchAnchorIn(line[1]);
    if (hit) return hit;
  }

  // 3. Last resort: "based in X" / "located in X" anywhere in the profile.
  for (const file of candidates) {
    const based = readFile(file).match(
      /\b(?:based|located|residing|resident)\s+(?:in|at)\s+([^\n.,;]{2,40})/i
    );
    if (!based) continue;
    const hit = matchAnchorIn(based[1]);
    if (hit) return hit;
  }

  // 4. Nothing resolvable — stay honest and generic rather than assuming China.
  return ANCHORS.generic;
}

export type RegionClass =
  | "worldwide"
  /** Structured location field names a region that includes the anchor. */
  | "regional"
  | "region-locked"
  | "explicitly-excludes-anchor"
  | "unknown";

export interface Classification {
  region: RegionClass;
  /** Human-readable evidence snippet for the decision. */
  evidence: string;
  /**
   * How the region verdict was reached:
   *   strong   — the structured `locations` field said worldwide/regional
   *   weak     — only the JD body said worldwide/global
   *   narrowed — the field said worldwide but the body added a geo constraint
   */
  strength: "strong" | "weak" | "narrowed" | "n/a";
  /** Payroll / contract wording that hints the employer can pay the anchor region. */
  payerHints: string[];
  /** Async / timezone wording that de-risks an offset. */
  asyncHints: string[];
  /** Role family bucket used for the watchlist. */
  roleFamily: string;
}

const WORLDWIDE_PATTERNS = [
  /\banywhere in the world\b/i,
  /\bworldwide\b/i,
  /\bworld-wide\b/i,
  /\bany\s+(?:country|location)\b/i,
  /\bglobally\b/i,
  /\bglobal remote\b/i,
  /\bfully distributed\b/i,
  /\bwork from anywhere\b/i,
];

const selfRe = (anchor: EligibilityAnchor): RegExp | null =>
  anchor.selfSource ? new RegExp(`\\b(?:${anchor.selfSource})\\b`, "i") : null;

const scopeRe = (anchor: EligibilityAnchor): RegExp | null =>
  anchor.scopeSource ? new RegExp(`\\b(?:${anchor.scopeSource})\\b`, "i") : null;

const utcBandRe = (anchor: EligibilityAnchor): RegExp | null => {
  if (!anchor.utcOffsets?.length) return null;
  const alternatives = anchor.utcOffsets
    .map((h) => String(h).replace(".", "\\.").replace("-", "\\-"))
    .join("|");
  return new RegExp(`\\b(?:utc|gmt)\\s?\\+?(?:${alternatives})\\b`, "i");
};

/**
 * Hard exclusions: "we cannot hire in <anchor>" and the anchor appearing in a
 * named list of excluded countries.
 */
function buildExclusionPatterns(anchor: EligibilityAnchor): RegExp[] {
  if (!anchor.selfSource) return [];
  const s = anchor.selfSource;
  return [
    new RegExp(`(?:cannot|can't|unable to|not able to|not permitted to|do not)\\s+(?:hire|employ|engage|support|onboard)[^.]{0,120}\\b(?:${s})\\b`, "i"),
    new RegExp(`\\b(?:${s})\\b[^.]{0,80}\\b(?:are|is|will be)\\s+(?:not\\s+)?(?:excluded|ineligible|unsupported)\\b`, "i"),
    new RegExp(`\\bnot\\s+(?:available|eligible)\\s+(?:in|to)\\s+(?:residents?\\s+(?:of\\s+)?)?(?:${s})\\b`, "i"),
    new RegExp(`\\bexcluding\\b[^.]{0,120}\\b(?:${s})\\b`, "i"),
    new RegExp(`\\bresidents?\\s+of\\b[^.]{0,200}\\b(?:${s})\\b`, "i"),
  ];
}

/**
 * Sanctions / export-control clauses need a window check rather than a bare regex:
 * a JD that lists "Belarus, Cuba, Iran, North Korea, Syria, or Russia" does NOT
 * exclude China, and treating it as though it did silently kills a live opening.
 */
const SANCTIONS_CLAUSE = /\b(?:sanctioned|embargoed|restricted)\s+(?:countries|jurisdictions|regions)\b|\bofac\b/i;
const SANCTIONS_WINDOW = 600;

/** Return the sanctions clause only when the anchor actually appears inside it. */
function findSanctionsExclusion(body: string, anchor: EligibilityAnchor): string {
  const self = selfRe(anchor);
  if (!self) return "";
  const match = body.match(SANCTIONS_CLAUSE);
  if (!match || match.index === undefined) return "";
  const window = body.slice(match.index, match.index + SANCTIONS_WINDOW);
  if (!self.test(window)) return "";
  return window.replace(/\s+/g, " ").trim().slice(0, 220);
}

/**
 * Location constraints that narrow a "worldwide" field.
 *
 * These exist because the `locations` tag routinely lies: a RemoteOK row tagged
 * "Anywhere in the World" is often body-limited to one country. This list is the
 * automated version of the manual re-checks the evaluation reports already do.
 */
const REGION_LOCK_PATTERNS: Array<[RegExp, string]> = [
  [/\bmust\s+be\s+(?:located|based|residing|resident)\s+in\s+(?:the\s+)?([A-Z][A-Za-z .]{2,40})/i, "must be located in"],
  [/\bonly\s+(?:able|permitted)\s+to\s+(?:hire|employ|consider)\s+(?:in|from)\s+([A-Z][A-Za-z .,]{2,60})/i, "only able to hire in"],
  [/\bwe\s+are\s+only\s+(?:hiring|considering|accepting)[^.\n]{0,60}?\b(?:in|from)\b([^.\n]{2,60})/i, "only hiring in"],
  [/\b(?:legally\s+)?(?:authorized|eligible)\s+to\s+work\s+in\s+(?:the\s+)?([A-Z][A-Za-z .,]{2,50})/i, "must be authorized to work in"],
  [/\bopen\s+(?:only\s+)?to\s+candidates?\s+(?:based|located|residing)\s+in\s+([^.\n]{2,60})/i, "open only to candidates in"],
  [/\bthis\s+(?:role|position)\s+is\s+(?:only\s+)?(?:available|open)\s+(?:in|to)[^.\n]{2,60}/i, "role only available in"],
  [/\brequired?:?\s*(?:to\s+be\s+)?(?:based|located|residing)\s+in\s+([A-Z][A-Za-z .,]{2,50})/i, "required to be based in"],
  [/\b(residents?|residency)\s+(?:of|in)\s+(?:the\s+)?([A-Z][A-Za-z .,]{2,50})/i, "residency required"],
  // "Remote (USA Only)", "Backend Engineer - US Only": the title carries the
  // constraint more often than the body does.
  [/\(([^)]{2,40})\s+only\)/i, "restricted to"],
  [/\b([A-Za-z.]{2,24}(?:\s+[A-Za-z.]{2,24})?)\s*[-\u2013]?\s*only\b/i, "restricted to"],
];

/** Country / region tokens that can appear right before "only". */
const ONLY_TOKENS =
  /\b(us|usa|u\.s\.|united states|america|north america|canada|uk|united kingdom|gb|europe|eu|emea|latam|latin america|australia|new zealand|india|japan|china|hong kong|taiwan|macau|germany|france|spain|portugal|netherlands|belgium|italy|poland|sweden|norway|denmark|finland|switzerland|austria|ireland|brazil|mexico|argentina|colombia|chile|peru|israel|turkey|egypt|nigeria|kenya|south africa|singapore|korea|philippines|vietnam|thailand|malaysia|indonesia|africa|apac|asia)\b/i;

const PAYER_PATTERNS: Array<[RegExp, string]> = [
  [/\bdeel\b/i, "deel"],
  [/\bremote\.com\b/i, "remote.com"],
  [/\boyster\b/i, "oyster"],
  [/\bvelocity global\b/i, "velocity-global"],
  [/\bpapaya\b/i, "papaya"],
  [/\bpayoneer\b/i, "payoneer"],
  [/\bwise\b/i, "wise"],
  [/\beor\b/i, "eor"],
  [/\bemployer of record\b/i, "eor"],
  [/\bcontractor\b/i, "contractor-ok"],
];

const ASYNC_PATTERNS: Array<[RegExp, string]> = [
  [/\basync(?:hronous)?[- ]first\b/i, "async-first"],
  [/\basync(?:hronous)?\b/i, "async"],
  [/\bwritten culture\b/i, "written-culture"],
  [/\boverlap\b[^.]{0,60}\bhours?\b/i, "overlap-defined"],
  [/\d+\s*[–-]?\s*\d*\s*hours?\s+(?:of\s+)?(?:daily\s+)?overlap/i, "overlap-defined"],
  [/\bcore hours\b/i, "core-hours"],
  [/\bmeeting[- ]light\b/i, "meeting-light"],
];

const ROLE_FAMILIES: Array<[RegExp, string]> = [
  [/\b(sre|site reliability|reliability engineer)\b/i, "sre"],
  [/\b(platform|infrastructure|infra)\b/i, "platform-infra"],
  [/\b(devops|cloud|kubernetes|k8s)\b/i, "devops-cloud"],
  [
    /\b(?:ai|ml|llm)\s+(?:engineer\w*|engineering|infra\w*|platform|tooling|coding|systems?|research|scientist|architect|developer|product|ops)\b/i,
    "ai-engineering",
  ],
  [/\b(?:machine learning|deep learning|agentic|ai agents?|llm|rag|fine-?tuning)\b/i, "ai-engineering"],
  [/\b(data engineer|data platform|analytics engineer)\b/i, "data"],
  [/\b(backend|back-end|server[- ]side)\b/i, "backend"],
  [/\b(full[- ]?stack|frontend|front-end|web engineer)\b/i, "fullstack-frontend"],
  [/\b(security|detection|appsec)\b/i, "security"],
  [/\b(mobile|ios|android)\b/i, "mobile"],
  [/\b(engineering manager|director|head of|vp of|lead)\b/i, "leadership"],
  [/\b(software engineer|software developer|engineer|developer|programmer)\b/i, "software-generic"],
];

/**
 * Titles that are clearly not an engineering IC role. Checked before the role
 * matchers because a generic word ("AI", "data", "cloud") in a non-engineering
 * title otherwise drags trainers, annotators and sales roles into the AI bucket.
 */
const NON_ENGINEERING_TITLE =
  /\b(trainer|annotat\w*|labell?er|labeling|rater|reviewer|translat\w*|tutor|teacher|recruiter|sourcer|accountant|bookkeep\w*|paralegal|attorney|counsel|nurse|clinician|therapist|sales|sdr|bdr|account executive|customer support|customer success|support specialist|support representative|marketing|copywriter|content writer|editor|graphic designer|ux designer|ui designer|product designer|product manager|program manager|project manager|business analyst|data entry|virtual assistant|operations manager|operations specialist|support operations|finance manager|financial services|services agent|insurance agent|travel agent|real estate agent|claims|underwriter|data annotation)\b/i;

/** People-management titles. Senior IC titles (staff/principal) are NOT leadership. */
const ENGINEERING_LEADERSHIP =
  /\b(engineering manager|eng manager|director of engineering|head of engineering|vp of engineering|vp engineering|chief technology officer|cto)\b/i;

export function classifyRoleFamily(title: string, tags: string[] = []): string {
  const haystack = `${title} ${tags.join(" ")}`;
  if (NON_ENGINEERING_TITLE.test(title) && !ENGINEERING_LEADERSHIP.test(title)) {
    return "non-engineering";
  }
  // People-management wins over the specialty: "Engineering Manager, Platform" is
  // a different career track from "Platform Engineer".
  if (ENGINEERING_LEADERSHIP.test(title)) return "leadership";
  for (const [re, name] of ROLE_FAMILIES) if (re.test(title)) return name;
  for (const [re, name] of ROLE_FAMILIES) if (re.test(haystack)) return name;
  return "non-engineering";
}

const SNIPPET = 160;

function findEvidence(body: string, patterns: RegExp[]): string {
  for (const re of patterns) {
    const m = body.match(re);
    if (m) {
      const idx = m.index ?? 0;
      const start = Math.max(0, idx - 60);
      return body.slice(start, start + SNIPPET).replace(/\s+/g, " ").trim();
    }
  }
  return "";
}

export function classifyJd(
  jd: JdRecord,
  anchor: EligibilityAnchor = DEFAULT_ANCHOR
): Classification {
  const haystack = `${jd.locations.join(" | ")}\n${jd.title}\n${jd.body}`;
  const locationsText = jd.locations.join(" | ");

  const payerHints = PAYER_PATTERNS.filter(([re]) => re.test(haystack)).map(([, n]) => n);
  const asyncHints = ASYNC_PATTERNS.filter(([re]) => re.test(haystack)).map(([, n]) => n);
  const roleFamily = classifyRoleFamily(jd.title, jd.tags);
  const base = { payerHints, asyncHints, roleFamily };

  const self = selfRe(anchor);
  const scope = scopeRe(anchor);
  const utcBand = utcBandRe(anchor);

  // 1. An explicit "we cannot hire in <anchor>" beats everything.
  const excludeEvidence =
    findEvidence(haystack, buildExclusionPatterns(anchor)) || findSanctionsExclusion(jd.body, anchor);
  if (excludeEvidence) {
    return {
      ...base,
      region: "explicitly-excludes-anchor",
      evidence: excludeEvidence,
      strength: "n/a",
    };
  }

  // 2. Geo narrowing. This is the automated version of the manual re-checks the
  //    reports do — a "worldwide" tag does not survive a body that says
  //    "must be located in the United States". The constraint often lives in the
  //    title ("Senior Backend Engineer - USA Only"), so both are scanned.
  const narrowingText = `${jd.title}\n${jd.body}`;
  let narrowing: { evidence: string; target: string } | null = null;
  for (const [re, label] of REGION_LOCK_PATTERNS) {
    const m = narrowingText.match(re);
    if (!m) continue;
    const target = (m[1] ?? "").trim() || m[0].trim();
    // A constraint naming the anchor itself, or a region that contains it, is
    // not a narrowing.
    if (self && self.test(target)) continue;
    if (scope && scope.test(target)) continue;
    if (label === "restricted to" && !ONLY_TOKENS.test(target)) continue;
    narrowing = { evidence: `${label}: ${m[0].replace(/\s+/g, " ").trim()}`, target };
    break;
  }

  const locationSaysWorldwide = WORLDWIDE_PATTERNS.some((re) => re.test(locationsText));
  const bodySaysWorldwide = WORLDWIDE_PATTERNS.some((re) => re.test(jd.body));
  const locationNamesAnchor = Boolean(self && self.test(locationsText));
  const locationSaysScope =
    Boolean(scope && scope.test(locationsText)) || Boolean(utcBand && utcBand.test(locationsText));
  const hasLocationField = locationsText.trim().length > 0;

  // 3. Structured field wins when there is no counter-evidence.
  if (locationSaysWorldwide) {
    if (narrowing) {
      return { ...base, region: "region-locked", evidence: narrowing.evidence, strength: "narrowed" };
    }
    return {
      ...base,
      region: "worldwide",
      evidence: findEvidence(locationsText, WORLDWIDE_PATTERNS) || locationsText.slice(0, SNIPPET),
      strength: "strong",
    };
  }

  if (locationNamesAnchor || locationSaysScope) {
    return {
      ...base,
      region: "regional",
      evidence: locationsText.slice(0, SNIPPET),
      strength: "strong",
    };
  }

  // 4. A structured field naming other countries outranks a body claim.
  if (hasLocationField) {
    return { ...base, region: "region-locked", evidence: locationsText.slice(0, SNIPPET), strength: "n/a" };
  }

  // 5. Body-only claims are recorded but marked as unverified.
  const bodyScopeEvidence = scope ? findEvidence(jd.body, [scope]) : "";
  if (bodyScopeEvidence) {
    return { ...base, region: "regional", evidence: bodyScopeEvidence, strength: "weak" };
  }

  if (bodySaysWorldwide) {
    return {
      ...base,
      region: "worldwide",
      evidence: findEvidence(jd.body, WORLDWIDE_PATTERNS),
      strength: "weak",
    };
  }

  return { ...base, region: "unknown", evidence: "", strength: "n/a" };
}

/** True when the verdict means "someone living in the anchor region can apply". */
export function isEligible(region: RegionClass): boolean {
  return region === "worldwide" || region === "regional";
}

// ---------------------------------------------------------------------------
// Snapshot
// ---------------------------------------------------------------------------

export interface Snapshot {
  takenAt: string;
  /** The candidate region this snapshot was computed against. */
  anchor: { key: string; label: string; shortLabel: string; generic: boolean };
  knowledgeBase: {
    totalJds: number;
    distinctCompanies: number;
    crawlDays: number;
    firstCrawled: string;
    lastCrawled: string;
    /** Present when the snapshot was built with agency filtering enabled. */
    rawTotalJds?: number;
    agencyFiltered?: number;
    agencyNames?: Record<string, number>;
  };
  bySource: Record<string, number>;
  byRegion: Record<RegionClass, number>;
  byStrength: Record<string, number>;
  byRoleFamily: Record<string, number>;
  byMonthPosted: Record<string, number>;
  /** Jobs per week, bucketed by the ISO week they were crawled in. */
  weeklyInflow: Record<string, number>;
  salary: { disclosed: number; total: number };
  payerHints: Record<string, number>;
  asyncHints: Record<string, number>;
  /** Companies seen on more than one crawl day (continuously hiring). */
  persistentCompanies: Array<{ company: string; departments: number; postings: number; bestRegion: RegionClass }>;
}

function isoWeek(dateStr: string): string {
  const d = new Date(dateStr);
  if (Number.isNaN(d.getTime())) return "unknown";
  const target = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const dayNum = (target.getUTCDay() + 6) % 7;
  target.setUTCDate(target.getUTCDate() - dayNum + 3);
  const firstThursday = new Date(Date.UTC(target.getUTCFullYear(), 0, 4));
  const diff = target.getTime() - firstThursday.getTime();
  const week = 1 + Math.round(diff / (7 * 24 * 3600 * 1000));
  return `${target.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}

const REGION_RANK: Record<RegionClass, number> = {
  worldwide: 4,
  regional: 3,
  unknown: 2,
  "region-locked": 1,
  "explicitly-excludes-anchor": 0,
};

export function buildSnapshot(
  jds: JdRecord[],
  loadStats?: LoadStats,
  anchor: EligibilityAnchor = DEFAULT_ANCHOR
): Snapshot {
  const bySource: Record<string, number> = {};
  const byRegion: Record<RegionClass, number> = {
    worldwide: 0,
    regional: 0,
    "region-locked": 0,
    "explicitly-excludes-anchor": 0,
    unknown: 0,
  };
  const byRoleFamily: Record<string, number> = {};
  const byStrength: Record<string, number> = {};
  const byMonthPosted: Record<string, number> = {};
  const weeklyInflow: Record<string, number> = {};
  const payerHints: Record<string, number> = {};
  const asyncHints: Record<string, number> = {};
  let salaryDisclosed = 0;

  const companies = new Map<
    string,
    { postings: number; days: Set<string>; bestRegion: RegionClass }
  >();
  const crawlDays = new Set<string>();

  for (const jd of jds) {
    bySource[jd.source] = (bySource[jd.source] ?? 0) + 1;

    const c = classifyJd(jd, anchor);
    byRegion[c.region] += 1;
    byStrength[c.strength] = (byStrength[c.strength] ?? 0) + 1;
    byRoleFamily[c.roleFamily] = (byRoleFamily[c.roleFamily] ?? 0) + 1;
    for (const p of c.payerHints) payerHints[p] = (payerHints[p] ?? 0) + 1;
    for (const a of c.asyncHints) asyncHints[a] = (asyncHints[a] ?? 0) + 1;
    if (jd.salary.trim()) salaryDisclosed += 1;

    const postedMonth = jd.postedAt.slice(0, 7);
    if (postedMonth) byMonthPosted[postedMonth] = (byMonthPosted[postedMonth] ?? 0) + 1;

    const crawlDay = jd.crawledAt.slice(0, 10);
    if (crawlDay) {
      crawlDays.add(crawlDay);
      const wk = isoWeek(crawlDay);
      weeklyInflow[wk] = (weeklyInflow[wk] ?? 0) + 1;
    }

    const key = normalizeCompanyKey(jd.company);
    if (!key) continue;
    const rec = companies.get(key) ?? { postings: 0, days: new Set<string>(), bestRegion: "unknown" as RegionClass };
    rec.postings += 1;
    if (crawlDay) rec.days.add(crawlDay);
    if (REGION_RANK[c.region] > REGION_RANK[rec.bestRegion]) rec.bestRegion = c.region;
    companies.set(key, rec);
  }

  const sortedDays = [...crawlDays].sort();

  const persistentCompanies = [...companies.entries()]
    .filter(([, v]) => v.days.size > 1)
    .map(([company, v]) => ({
      company,
      departments: v.days.size,
      postings: v.postings,
      bestRegion: v.bestRegion,
    }))
    .sort((a, b) => b.departments - a.departments || b.postings - a.postings);

  return {
    takenAt: new Date().toISOString(),
    anchor: {
      key: anchor.key,
      label: anchor.label,
      shortLabel: anchor.shortLabel,
      generic: Boolean(anchor.generic),
    },
    knowledgeBase: {
      totalJds: jds.length,
      distinctCompanies: companies.size,
      crawlDays: crawlDays.size,
      firstCrawled: sortedDays[0] ?? "",
      lastCrawled: sortedDays[sortedDays.length - 1] ?? "",
      ...(loadStats
        ? { rawTotalJds: loadStats.total, agencyFiltered: loadStats.agencyFiltered, agencyNames: loadStats.agencyNames }
        : {}),
    },
    bySource,
    byRegion,
    byStrength,
    byRoleFamily,
    byMonthPosted,
    weeklyInflow,
    salary: { disclosed: salaryDisclosed, total: jds.length },
    payerHints,
    asyncHints,
    persistentCompanies,
  };
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

function pct(n: number, total: number): string {
  if (!total) return "0.0%";
  return `${((n / total) * 100).toFixed(1)}%`;
}

function bar(n: number, max: number, width = 24): string {
  if (!max) return "";
  return "█".repeat(Math.max(0, Math.round((n / max) * width)));
}

function cmdSnapshot(quiet = false, anchor: EligibilityAnchor = DEFAULT_ANCHOR): Snapshot {
  const stats: LoadStats = { total: 0, agencyFiltered: 0, agencyNames: {} };
  const jds = loadAllJds(undefined, { stats });
  const snap = buildSnapshot(jds, stats, anchor);
  fs.mkdirSync(MARKET_DIR, { recursive: true });
  const file = path.join(MARKET_DIR, `snapshot-${isoWeek(snap.takenAt)}.json`);
  fs.writeFileSync(file, JSON.stringify(snap, null, 2) + "\n", "utf-8");

  if (quiet) return snap;

  const total = snap.knowledgeBase.totalJds;
  console.log(`\n═══ Market snapshot ${snap.takenAt.slice(0, 10)} ═══`);
  console.log(`Anchor         : ${snap.anchor.label}${snap.anchor.generic ? " (generic — no country resolved from profile)" : ""}`);
  console.log(`Knowledge base : ${total} JDs / ${snap.knowledgeBase.distinctCompanies} companies / ${snap.knowledgeBase.crawlDays} crawl days`);
  if (stats.agencyFiltered > 0) {
    const names = Object.entries(stats.agencyNames)
      .map(([n, c]) => `${n} ${c}`)
      .join(", ");
    console.log(`Agency dropped : ${stats.agencyFiltered} of ${stats.total} (${names})`);
  }
  console.log(`Span           : ${snap.knowledgeBase.firstCrawled} → ${snap.knowledgeBase.lastCrawled}`);
  console.log(`Snapshot saved : ${path.relative(ROOT, file)}\n`);

  console.log(`Region eligibility for ${snap.anchor.shortLabel} (the binding constraint):`);
  const regionOrder: RegionClass[] = [
    "worldwide",
    "regional",
    "unknown",
    "region-locked",
    "explicitly-excludes-anchor",
  ];
  const maxRegion = Math.max(...regionOrder.map((r) => snap.byRegion[r]));
  for (const r of regionOrder) {
    const n = snap.byRegion[r];
    console.log(`  ${r.padEnd(24)} ${String(n).padStart(5)}  ${pct(n, total).padStart(6)}  ${bar(n, maxRegion)}`);
  }
  const anchorEligible = snap.byRegion.worldwide + snap.byRegion.regional;
  console.log(
    `  → strong ${snap.byStrength.strong ?? 0} · weak (body only) ${snap.byStrength.weak ?? 0} · narrowed by body ${snap.byStrength.narrowed ?? 0}`
  );

  console.log("\nRole family:");
  const rf = Object.entries(snap.byRoleFamily).sort((a, b) => b[1] - a[1]);
  const maxRf = rf[0]?.[1] ?? 1;
  for (const [name, n] of rf) console.log(`  ${name.padEnd(20)} ${String(n).padStart(5)}  ${bar(n, maxRf, 18)}`);

  console.log("\nWeekly inflow (new JDs crawled):");
  const weeks = Object.entries(snap.weeklyInflow).sort((a, b) => a[0].localeCompare(b[0]));
  const maxW = Math.max(...weeks.map(([, n]) => n));
  for (const [w, n] of weeks) console.log(`  ${w}  ${String(n).padStart(4)}  ${bar(n, maxW, 28)}`);

  console.log("\nPayer / contract signals (China-payable proxy):");
  const payers = Object.entries(snap.payerHints).sort((a, b) => b[1] - a[1]);
  for (const [name, n] of payers) console.log(`  ${name.padEnd(18)} ${String(n).padStart(5)}  ${pct(n, total).padStart(6)}`);
  if (payers.length === 0) console.log("  (none detected — most JDs never mention the payer)");

  console.log("\nAsync / timezone signals (12h-offset risk):");
  const asyncs = Object.entries(snap.asyncHints).sort((a, b) => b[1] - a[1]);
  for (const [name, n] of asyncs.slice(0, 6)) console.log(`  ${name.padEnd(18)} ${String(n).padStart(5)}  ${pct(n, total).padStart(6)}`);

  console.log("\nSalary disclosure:");
  console.log(`  ${snap.salary.disclosed} / ${snap.salary.total}  (${pct(snap.salary.disclosed, total)})`);

  console.log("\nPersistent employers (seen on >1 crawl day = continuously hiring):");
  console.log(`  ${snap.persistentCompanies.length} companies`);
  for (const c of snap.persistentCompanies.slice(0, 12)) {
    console.log(`  ${String(c.departments).padStart(3)}d ${String(c.postings).padStart(4)} posts  ${c.company.padEnd(28)} [${c.bestRegion}]`);
  }

  console.log(
    `\n► Headline: ${anchorEligible} of ${total} JDs (${pct(anchorEligible, total)}) look ${snap.anchor.shortLabel}-eligible from location text alone\n`
  );
  return snap;
}

function cmdTrend(): void {
  if (!fs.existsSync(MARKET_DIR)) {
    console.log("No snapshots yet. Run: node skills/jd-matcher-skill/scripts/market.ts snapshot");
    return;
  }
  const files = fs
    .readdirSync(MARKET_DIR)
    .filter((f) => f.startsWith("snapshot-") && f.endsWith(".json"))
    .sort();
  if (files.length < 2) {
    console.log(`Only ${files.length} snapshot(s). Need at least 2 to show a trend — run snapshot again next week.`);
    return;
  }

  const load = (f: string) => JSON.parse(fs.readFileSync(path.join(MARKET_DIR, f), "utf-8")) as Snapshot;
  const prev = load(files[files.length - 2]);
  const cur = load(files[files.length - 1]);

  console.log(`\n═══ Trend: ${files[files.length - 2]} → ${files[files.length - 1]} ═══\n`);
  const row = (label: string, a: number, b: number) => {
    const d = b - a;
    const sign = d > 0 ? "+" : "";
    console.log(`  ${label.padEnd(28)} ${String(a).padStart(6)} → ${String(b).padStart(6)}  (${sign}${d})`);
  };

  row("Total JDs", prev.knowledgeBase.totalJds, cur.knowledgeBase.totalJds);
  row("Companies", prev.knowledgeBase.distinctCompanies, cur.knowledgeBase.distinctCompanies);
  row("Anchor-eligible (text)", prev.byRegion.worldwide + prev.byRegion.regional, cur.byRegion.worldwide + cur.byRegion.regional);
  row("Worldwide", prev.byRegion.worldwide, cur.byRegion.worldwide);
  row("Regional (APAC/Asia/…)", prev.byRegion.regional, cur.byRegion.regional);
  row("Explicitly excludes anchor", prev.byRegion["explicitly-excludes-anchor"], cur.byRegion["explicitly-excludes-anchor"]);
  row("Salary disclosed", prev.salary.disclosed, cur.salary.disclosed);
  row("Persistent employers", prev.persistentCompanies.length, cur.persistentCompanies.length);

  const newCompanies = cur.persistentCompanies
    .filter((c) => !prev.persistentCompanies.some((p) => p.company === c.company))
    .slice(0, 10);
  if (newCompanies.length) {
    console.log("\n  Newly persistent (now hiring across multiple days):");
    for (const c of newCompanies) console.log(`    + ${c.company} (${c.departments}d, ${c.postings} posts)`);
  }
  console.log();
}

const INFRA_FAMILIES = new Set([
  "sre",
  "platform-infra",
  "devops-cloud",
  "ai-engineering",
  "backend",
  "data",
]);

const ENGINEERING_FAMILIES = new Set([
  ...INFRA_FAMILIES,
  "fullstack-frontend",
  "software-generic",
  "security",
  "mobile",
]);

/**
 * Jobs that clear all three practical gates at once:
 *   1. China-eligible by location, 2. infra/backend/AI role, 3. a payer or async signal.
 */

export interface CompanyWatchRow {
  company: string;
  postings: number;
  days: number;
  /** China-eligible postings. */
  eligible: number;
  /** Infra/backend/AI postings, regardless of region. */
  infraish: number;
  /** Postings that are BOTH China-eligible AND infra/backend/AI — the metric that ranks. */
  eligibleInfra: number;
  bestRegion: RegionClass;
  payer: string[];
  asyncHints: string[];
  roleFamilies: Record<string, number>;
  lastSeen: string;
  score: number;
}

/**
 * Aggregate every JD into one row per employer.
 *
 * Rank = hiring persistence (days seen) × China-eligible postings × infra relevance.
 * Persistence is the strongest free signal available: an employer that appears on
 * several crawl days has an open req, a budget, and a team that is genuinely short.
 */
export function buildCompanyWatchlist(
  jds: JdRecord[],
  anchor: EligibilityAnchor = DEFAULT_ANCHOR
): CompanyWatchRow[] {
  const agg = new Map<
    string,
    {
      display: string;
      postings: number;
      days: Set<string>;
      regions: Record<RegionClass, number>;
      roleFamilies: Record<string, number>;
      payer: Set<string>;
      asyncHints: Set<string>;
      eligibleInfra: number;
      lastSeen: string;
    }
  >();

  for (const jd of jds) {
    const key = normalizeCompanyKey(jd.company);
    if (!key) continue;
    const c = classifyJd(jd, anchor);
    const day = jd.crawledAt.slice(0, 10);
    const rec =
      agg.get(key) ??
      {
        display: jd.company,
        postings: 0,
        days: new Set<string>(),
        regions: {
          worldwide: 0,
          regional: 0,
          "region-locked": 0,
          "explicitly-excludes-anchor": 0,
          unknown: 0,
        } as Record<RegionClass, number>,
        roleFamilies: {} as Record<string, number>,
        payer: new Set<string>(),
        asyncHints: new Set<string>(),
        eligibleInfra: 0,
        lastSeen: "",
      };
    rec.postings += 1;
    if (day) rec.days.add(day);
    if (day > rec.lastSeen) rec.lastSeen = day;
    rec.regions[c.region] += 1;
    rec.roleFamilies[c.roleFamily] = (rec.roleFamilies[c.roleFamily] ?? 0) + 1;
    const regionEligible = isEligible(c.region);
    if (regionEligible && INFRA_FAMILIES.has(c.roleFamily)) rec.eligibleInfra += 1;
    for (const p of c.payerHints) rec.payer.add(p);
    for (const a of c.asyncHints) rec.asyncHints.add(a);
    agg.set(key, rec);
  }

  return [...agg.values()]
    .map((r) => {
      const eligible = r.regions.worldwide + r.regions.regional;
      const bestRegion: RegionClass =
        r.regions.worldwide > 0 ? "worldwide" : r.regions.regional > 0 ? "regional" : "region-locked";
      const infraish =
        (r.roleFamilies["platform-infra"] ?? 0) +
        (r.roleFamilies["sre"] ?? 0) +
        (r.roleFamilies["devops-cloud"] ?? 0) +
        (r.roleFamilies["backend"] ?? 0) +
        (r.roleFamilies["ai-engineering"] ?? 0) +
        (r.roleFamilies["data"] ?? 0);
      // Weight the intersection hardest: an employer that posts genuinely
      // applicable infra roles is worth far more than one with many eligible
      // postings that are all sales/support.
      const score = r.eligibleInfra * 6 + r.days.size * 2 + eligible * 2 + infraish;
      return {
        company: r.display,
        postings: r.postings,
        days: r.days.size,
        eligible,
        infraish,
        eligibleInfra: r.eligibleInfra,
        bestRegion,
        payer: [...r.payer],
        asyncHints: [...r.asyncHints],
        roleFamilies: r.roleFamilies,
        lastSeen: r.lastSeen,
        score,
      };
    })
    .sort((a, b) => b.score - a.score || b.days - a.days);
}

export interface DealRow {
  company: string;
  title: string;
  source: string;
  url: string;
  region: RegionClass;
  strength: Classification["strength"];
  roleFamily: string;
  payer: string[];
  asyncHints: string[];
}

export function buildDealList(
  jds: JdRecord[],
  anchor: EligibilityAnchor = DEFAULT_ANCHOR
): DealRow[] {
  const rows: DealRow[] = [];
  for (const jd of jds) {
    const c = classifyJd(jd, anchor);
    if (!isEligible(c.region)) continue;
    if (!INFRA_FAMILIES.has(c.roleFamily)) continue;
    if (c.payerHints.length === 0 && c.asyncHints.length === 0) continue;
    rows.push({
      company: jd.company,
      title: jd.title,
      source: jd.source,
      url: jd.url,
      region: c.region,
      strength: c.strength,
      roleFamily: c.roleFamily,
      payer: c.payerHints,
      asyncHints: c.asyncHints,
    });
  }
  return rows.sort(
    (a, b) =>
      Number(b.region === "worldwide") - Number(a.region === "worldwide") ||
      a.company.localeCompare(b.company)
  );
}

export interface FunnelStage {
  label: string;
  count: number;
  /** Fraction of the whole knowledge base. */
  share: number;
}

/** The eligibility funnel that answers "how many jobs can I actually apply to". */
export function buildFunnel(
  jds: JdRecord[],
  anchor: EligibilityAnchor = DEFAULT_ANCHOR
): FunnelStage[] {
  const total = jds.length || 1;
  const classified = jds.map((jd) => classifyJd(jd, anchor));
  const eligible = classified.filter((c) => isEligible(c.region));
  const eligibleEng = eligible.filter((c) => ENGINEERING_FAMILIES.has(c.roleFamily));
  const eligibleInfra = eligible.filter((c) => INFRA_FAMILIES.has(c.roleFamily));
  const stage = (label: string, n: number): FunnelStage => ({
    label,
    count: n,
    share: n / total,
  });
  return [
    stage("All crawled JDs", jds.length),
    stage(anchor.generic ? "Worldwide / anywhere" : `${anchor.shortLabel}-eligible region`, eligible.length),
    stage("× engineering role", eligibleEng.length),
    stage("× infra / backend / AI", eligibleInfra.length),
  ];
}

function cmdCompanies(top = 40, eligibleOnly = false, anchor: EligibilityAnchor = DEFAULT_ANCHOR): void {
  const jds = loadAllJds();
  let rows = buildCompanyWatchlist(jds, anchor);
  const allCount = rows.length;

  if (eligibleOnly) rows = rows.filter((r) => r.eligible > 0);

  console.log(`\n═══ Company watchlist for ${anchor.label} (top ${top}) ═══`);
  console.log(`Ranked by: China-eligible infra postings x hiring persistence x eligible volume\n`);
  console.log(
    "  #  score  days post  cn+  apply  payer        last seen   company / best region / role mix"
  );
  console.log("  " + "─".repeat(112));

  rows.slice(0, top).forEach((r, i) => {
    const roleMix = Object.entries(r.roleFamilies)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 2)
      .map(([k, v]) => `${k}:${v}`)
      .join(",");
    const payer = r.payer.slice(0, 2).join(",") || "-";
    console.log(
      `  ${String(i + 1).padStart(2)} ${String(r.score).padStart(5)} ${String(r.days).padStart(4)} ${String(r.postings).padStart(4)} ` +
        `${String(r.eligible).padStart(4)} ${String(r.eligibleInfra).padStart(6)}  ${payer.padEnd(12)} ${r.lastSeen.padEnd(11)} ` +
        `${r.company.slice(0, 30).padEnd(31)} ${roleMix}`
    );
  });

  const eligibleCount = rows.filter((r) => r.eligible > 0).length;
  if (eligibleOnly) {
    console.log(
      `\n► Showing ${rows.length} companies with >=1 ${anchor.shortLabel}-eligible posting (${allCount - rows.length} filtered out). Full CSV: data/market/watchlist.csv\n`
    );
  } else {
    console.log(
      `\n► ${eligibleCount} / ${rows.length} companies posted at least one ${anchor.shortLabel}-eligible role. Full CSV: data/market/watchlist.csv\n`
    );
  }

  // CSV export for spreadsheet / outreach tracking.
  fs.mkdirSync(MARKET_DIR, { recursive: true });
  const csv = [
    "company,score,days_seen,postings,china_eligible_postings,infra_postings,eligible_infra_postings,best_region,payer_hints,role_mix,last_seen",
    ...rows.map((r) =>
      [
        `"${r.company.replace(/"/g, '""')}"`,
        r.score,
        r.days,
        r.postings,
        r.eligible,
        r.infraish,
        r.eligibleInfra,
        r.bestRegion,
        `"${r.payer.join(";")}"`,
        `"${Object.entries(r.roleFamilies).map(([k, v]) => `${k}:${v}`).join(";")}"`,
        r.lastSeen,
      ].join(",")
    ),
  ].join("\n");
  fs.writeFileSync(path.join(MARKET_DIR, "watchlist.csv"), csv + "\n", "utf-8");
}

function cmdEligibility(verbose = false, limit = 40, anchor: EligibilityAnchor = DEFAULT_ANCHOR): void {
  const jds = loadAllJds();
  const buckets = new Map<RegionClass, typeof jds>();
  for (const jd of jds) {
    const c = classifyJd(jd, anchor);
    const list = buckets.get(c.region) ?? [];
    list.push(jd);
    buckets.set(c.region, list);
  }

  console.log(`\n═══ Eligibility classification against ${anchor.label} (${jds.length} JDs) ═══\n`);
  for (const [region, list] of [...buckets.entries()].sort((a, b) => b[1].length - a[1].length)) {
    console.log(`${region.toUpperCase()}  —  ${list.length} JDs (${pct(list.length, jds.length)})`);
    if (verbose) {
      for (const jd of list.slice(0, limit)) {
        const c = classifyJd(jd, anchor);
        console.log(
          `   · ${jd.company.slice(0, 26).padEnd(28)} ${jd.title.slice(0, 40).padEnd(42)} [${c.strength}] ${c.evidence.slice(0, 60)}`
        );
      }
      if (list.length > limit) console.log(`   … ${list.length - limit} more`);
    }
    console.log();
  }

  fs.mkdirSync(MARKET_DIR, { recursive: true });
  const out = jds.map((jd) => {
    const c = classifyJd(jd, anchor);
    return {
      company: jd.company,
      title: jd.title,
      source: jd.source,
      url: jd.url,
      region: c.region,
      strength: c.strength,
      evidence: c.evidence,
      payerHints: c.payerHints,
      asyncHints: c.asyncHints,
      roleFamily: c.roleFamily,
      locations: jd.locations,
    };
  });
  fs.writeFileSync(path.join(MARKET_DIR, "eligibility.json"), JSON.stringify(out, null, 2) + "\n", "utf-8");
  console.log(`Wrote data/market/eligibility.json (${out.length} records)\n`);
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function main(): void {
  const argv = process.argv.slice(2);
  const cmd = argv[0] ?? "snapshot";
  const flags = new Set(argv.filter((a) => a.startsWith("--")));
  const num = (name: string, fallback: number) => {
    const i = argv.indexOf(name);
    if (i === -1) return fallback;
    const v = Number.parseInt(argv[i + 1] ?? "", 10);
    return Number.isFinite(v) ? v : fallback;
  };
  const str = (name: string): string | undefined => {
    const i = argv.indexOf(name);
    return i === -1 ? undefined : argv[i + 1];
  };
  // Priority: --anchor > profile (expectations.md) > default (China).
  const anchorFlag = str("--anchor");
  const anchor = anchorFlag ? getAnchor(anchorFlag) : resolveEligibilityAnchor(str("--profile"));

  switch (cmd) {
    case "snapshot":
      cmdSnapshot(false, anchor);
      break;
    case "trend":
      cmdTrend();
      break;
    case "companies":
      cmdCompanies(num("--top", 40), flags.has("--eligible-only"), anchor);
      break;
    case "eligibility":
      cmdEligibility(flags.has("--verbose"), num("--limit", 40), anchor);
      break;
    case "all":
      cmdSnapshot(false, anchor);
      cmdCompanies(num("--top", 40), false, anchor);
      break;
    case "anchors":
      console.log("\nAvailable eligibility anchors:\n");
      for (const a of Object.values(ANCHORS)) {
        console.log(`  ${a.key.padEnd(14)} ${a.label}${a.generic ? "  (fallback)" : ""}`);
      }
      console.log(
        `\nResolved from profile: ${resolveEligibilityAnchor().label}\nOverride with --anchor <key>.\n`
      );
      break;
    default:
      console.log(`Unknown command: ${cmd}

Usage:
  node skills/jd-matcher-skill/scripts/market.ts <command> [options]

Commands:
  snapshot      Record + print the current market picture (no network)
  trend         Diff the newest snapshot against the previous one
  companies     Company watchlist ranked by persistence + eligibility + fit
  eligibility   Per-JD region classification (writes data/market/eligibility.json)
  all           snapshot + companies

Options:
  --anchor <key>    eligibility anchor (china|india|singapore|us|uk|eu|brazil|nigeria|philippines|generic)
                    default: resolved from data/profile/expectations.md, else china
  --profile <path>  profile file to resolve the anchor from
  --top N           rows for the companies command (default 40)
  --eligible-only   only companies with >=1 anchor-eligible posting
  --verbose         per-JD detail for the eligibility command
  --limit N         rows per bucket for the eligibility command

Commands:
  snapshot | trend | companies | eligibility | all | anchors
`);
  }
}

const isMain =
  Boolean(process.argv[1]) &&
  (path.resolve(process.argv[1]) === fileURLToPath(import.meta.url) ||
    process.argv[1].endsWith("market.ts"));

if (isMain) {
  try {
    main();
  } catch (err) {
    console.error("[market] fatal:", err);
    process.exit(1);
  }
}
