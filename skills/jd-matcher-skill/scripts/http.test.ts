import { describe, it, expect } from "vitest";
import {
  parseRobotsTxt,
  isPathAllowed,
  isDocumentedApiHost,
  POLITE_USER_AGENT,
} from "./http.ts";

describe("parseRobotsTxt", () => {
  it("extracts Disallow rules and Crawl-delay from the wildcard group", () => {
    const policy = parseRobotsTxt(
      "example.com",
      `
User-agent: *
Crawl-delay: 3
Disallow: /private
Allow: /private/public
`
    );
    expect(policy.crawlDelayMs).toBe(3000);
    expect(policy.rules).toEqual([
      { allow: false, path: "/private" },
      { allow: true, path: "/private/public" },
    ]);
  });

  it("prefers a group naming our own product token over the wildcard group", () => {
    const policy = parseRobotsTxt(
      "example.com",
      `
User-agent: *
Disallow: /

User-agent: jd-matcher-skill
Disallow: /admin
Crawl-delay: 1
`
    );
    expect(policy.crawlDelayMs).toBe(1000);
    expect(policy.rules).toEqual([{ allow: false, path: "/admin" }]);
    // The wildcard's blanket Disallow must not leak into our group.
    expect(isPathAllowed(policy, "https://example.com/jobs")).toBe(true);
  });

  it("strips comments and ignores unknown directives", () => {
    const policy = parseRobotsTxt(
      "example.com",
      `
# a comment
User-agent: *
Sitemap: https://example.com/sitemap.xml
Disallow: /secret   # trailing comment
`
    );
    expect(policy.rules).toEqual([{ allow: false, path: "/secret" }]);
  });

  it("returns an empty policy when the file has no rules", () => {
    const policy = parseRobotsTxt("example.com", "");
    expect(policy.rules).toEqual([]);
    expect(policy.crawlDelayMs).toBe(0);
    expect(isPathAllowed(policy, "https://example.com/anything")).toBe(true);
  });
});

describe("isPathAllowed", () => {
  const policy = parseRobotsTxt(
    "example.com",
    `
User-agent: *
Disallow: /jobs/
Allow: /jobs/api
Disallow: /jobs?page=
Disallow: /*sort=
`
  );

  it("allows paths with no matching rule", () => {
    expect(isPathAllowed(policy, "https://example.com/about")).toBe(true);
  });

  it("blocks disallowed prefixes", () => {
    expect(isPathAllowed(policy, "https://example.com/jobs/engineering")).toBe(false);
  });

  it("lets a longer Allow rule win over a shorter Disallow", () => {
    expect(isPathAllowed(policy, "https://example.com/jobs/api")).toBe(true);
  });

  it("matches wildcard rules", () => {
    expect(isPathAllowed(policy, "https://example.com/jobs?sort=date")).toBe(false);
  });

  it("treats a robots.txt that could not be read as allow-all", () => {
    const missing = { ...parseRobotsTxt("x.com", ""), missing: true };
    expect(isPathAllowed(missing, "https://x.com/anything")).toBe(true);
  });
});

describe("documented API allowlist", () => {
  it("recognises hosts that publish a JSON API", () => {
    expect(isDocumentedApiHost("remotive.com")).toBe(true);
    expect(isDocumentedApiHost("hn.algolia.com")).toBe(true);
    expect(isDocumentedApiHost("example.com")).toBe(false);
  });
});

describe("POLITE_USER_AGENT", () => {
  it("is identifiable and contactable rather than a spoofed browser", () => {
    expect(POLITE_USER_AGENT).toContain("jd-matcher-skill");
    expect(POLITE_USER_AGENT).toContain("github.com/chenjunqian/jd-matcher");
    expect(POLITE_USER_AGENT).not.toContain("Mozilla");
    expect(POLITE_USER_AGENT).not.toContain("Chrome");
  });
});
