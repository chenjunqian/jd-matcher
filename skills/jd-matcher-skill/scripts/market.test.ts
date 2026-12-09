import { describe, it, expect } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  classifyJd,
  classifyRoleFamily,
  buildSnapshot,
  buildFunnel,
  resolveEligibilityAnchor,
  ANCHORS,
  type JdRecord,
} from "./market.ts";

function jd(partial: Partial<JdRecord> & { title: string; company: string }): JdRecord {
  return {
    file: "x.md",
    id: partial.id ?? "id",
    title: partial.title,
    company: partial.company,
    source: partial.source ?? "remoteok",
    url: partial.url ?? "https://example.com/job",
    postedAt: partial.postedAt ?? "2026-11-01T00:00:00.000Z",
    crawledAt: partial.crawledAt ?? "2026-11-02T00:00:00.000Z",
    locations: partial.locations ?? [],
    salary: partial.salary ?? "",
    tags: partial.tags ?? [],
    body: partial.body ?? "",
  };
}

describe("classifyRoleFamily", () => {
  it("buckets infra roles before generic engineering", () => {
    expect(classifyRoleFamily("Senior Site Reliability Engineer")).toBe("sre");
    expect(classifyRoleFamily("Staff Platform Engineer")).toBe("platform-infra");
    expect(classifyRoleFamily("DevOps Engineer, Kubernetes")).toBe("devops-cloud");
  });

  it("buckets AI and data roles", () => {
    expect(classifyRoleFamily("AI Agent Engineer")).toBe("ai-engineering");
    expect(classifyRoleFamily("Senior Data Engineer")).toBe("data");
  });

  it("falls back to software-generic then non-engineering", () => {
    expect(classifyRoleFamily("Software Engineer II")).toBe("software-generic");
    expect(classifyRoleFamily("Account Executive")).toBe("non-engineering");
  });

  it("keeps trainers, annotators and sales roles out of the AI bucket", () => {
    expect(classifyRoleFamily("AI Trainer - Video Annotation")).toBe("non-engineering");
    expect(classifyRoleFamily("AI Content Reviewer – Video Annotation")).toBe("non-engineering");
    expect(classifyRoleFamily("Channel Sales Support Agent")).toBe("non-engineering");
    expect(classifyRoleFamily("Principal Product Manager")).toBe("non-engineering");
  });

  it("keeps engineering leadership inside the engineering tree", () => {
    expect(classifyRoleFamily("Engineering Manager, Platform")).toBe("leadership");
    expect(classifyRoleFamily("Director of Engineering")).toBe("leadership");
  });

  it("uses tags as a secondary signal", () => {
    expect(classifyRoleFamily("Member of Technical Staff", ["backend"])).toBe("backend");
  });
});

describe("classifyJd region rules", () => {
  it("keeps a worldwide location field when nothing narrows it", () => {
    const c = classifyJd(
      jd({ company: "Acme", title: "Senior SRE", locations: ["Anywhere in the World"], body: "We are a remote team." })
    );
    expect(c.region).toBe("worldwide");
    expect(c.strength).toBe("strong");
  });

  it("narrows a worldwide tag when the body demands a specific country", () => {
    const c = classifyJd(
      jd({
        company: "Intermedia",
        title: "Core Systems Automation Engineer",
        locations: ["Anywhere in the World"],
        body: "ALL CANDIDATES MUST BE LOCATED IN GEORGIA. This role is not available elsewhere.",
      })
    );
    expect(c.region).toBe("region-locked");
    expect(c.strength).toBe("narrowed");
    expect(c.evidence.toLowerCase()).toContain("located");
  });

  it("does not narrow when the body names a China-scope region", () => {
    const c = classifyJd(
      jd({
        company: "Acme",
        title: "Backend Engineer",
        locations: ["Anywhere in the World"],
        body: "You must be located in China or Hong Kong for payroll reasons.",
      })
    );
    expect(c.region).toBe("worldwide");
  });

  it("detects explicit China exclusions ahead of any worldwide claim", () => {
    const c = classifyJd(
      jd({
        company: "Elastic",
        title: "Site Reliability Engineer",
        locations: ["Anywhere in the World"],
        body: "We cannot hire individuals who are located in or are nationals of Cuba, Iran, North Korea, China.",
      })
    );
    expect(c.region).toBe("explicitly-excludes-anchor");
  });

  it("does NOT flag a sanctions list that excludes other countries", () => {
    const c = classifyJd(
      jd({
        company: "Elastic",
        title: "Site Reliability Engineer",
        locations: ["Anywhere in the World"],
        body:
          "Export control and licensing requirements for individuals who are located in or are " +
          "nationals of the following sanctioned countries and regions: Belarus, Cuba, Iran, " +
          "North Korea, Syria, or Russia.",
      })
    );
    expect(c.region).toBe("worldwide");
  });

  it("flags a sanctions list that does name China", () => {
    const c = classifyJd(
      jd({
        company: "Acme",
        title: "Engineer",
        locations: ["Anywhere in the World"],
        body:
          "We cannot hire nationals of the following sanctioned countries and regions: " +
          "Belarus, Cuba, Iran, North Korea, Russia, or China.",
      })
    );
    expect(c.region).toBe("explicitly-excludes-anchor");
  });

  it("treats APAC / Asia labels as China-scope", () => {
    const c = classifyJd(jd({ company: "G-P", title: "Software Engineer II", locations: ["Asia Only"], body: "" }));
    expect(c.region).toBe("regional");
    expect(c.strength).toBe("strong");
  });

  it("does not treat a single country name as APAC", () => {
    const c = classifyJd(jd({ company: "X", title: "Engineer", locations: ["Singapore"], body: "" }));
    expect(c.region).toBe("region-locked");
  });

  it("narrows when the TITLE carries the region constraint", () => {
    const c = classifyJd(
      jd({
        company: "Close",
        title: "Senior Backend Engineer - Backend Platform (USA Only, 100% Remote)",
        locations: ["Anywhere in the World"],
        body: "We are a 100% remote team.",
      })
    );
    expect(c.region).toBe("region-locked");
    expect(c.strength).toBe("narrowed");
  });

  it("does not narrow on a parenthetical that names a China-scope region", () => {
    const c = classifyJd(
      jd({
        company: "X",
        title: "Backend Engineer (Asia Only)",
        locations: ["Anywhere in the World"],
        body: "",
      })
    );
    expect(c.region).toBe("worldwide");
  });

  it("ignores parentheticals that are not a region restriction", () => {
    const c = classifyJd(
      jd({
        company: "X",
        title: "Backend Engineer (100% Remote)",
        locations: ["Anywhere in the World"],
        body: "",
      })
    );
    expect(c.region).toBe("worldwide");
  });

  it("marks body-only worldwide claims as weak", () => {
    const c = classifyJd(
      jd({ company: "X", title: "Engineer", locations: ["United States"], body: "Actually we hire worldwide." })
    );
    expect(c.region).toBe("region-locked");
    expect(c.strength).toBe("n/a");
  });

  it("marks a body-only worldwide claim with no location field as weak", () => {
    const c = classifyJd(jd({ company: "X", title: "Engineer", locations: [], body: "We hire worldwide." }));
    expect(c.region).toBe("worldwide");
    expect(c.strength).toBe("weak");
  });
});

describe("classifyJd with a different eligibility anchor", () => {
  it("treats the anchor's own country as eligible", () => {
    const c = classifyJd(
      jd({ company: "X", title: "Backend Engineer", locations: ["United States"], body: "" }),
      ANCHORS.us
    );
    expect(c.region).toBe("regional");
  });

  it("treats a country that is NOT the anchor as locked", () => {
    const c = classifyJd(
      jd({ company: "X", title: "Backend Engineer", locations: ["United States"], body: "" }),
      ANCHORS.china
    );
    expect(c.region).toBe("region-locked");
  });

  it("does not narrow on the anchor's own country", () => {
    const c = classifyJd(
      jd({
        company: "X",
        title: "Backend Engineer",
        locations: ["Anywhere in the World"],
        body: "You must be located in the United States.",
      }),
      ANCHORS.us
    );
    expect(c.region).toBe("worldwide");
  });

  it("stays conservative in generic mode: only worldwide counts", () => {
    const jdUs = jd({ company: "X", title: "Backend", locations: ["United States"], body: "" });
    const jdAny = jd({ company: "Y", title: "Backend", locations: ["Anywhere in the World"], body: "" });
    expect(classifyJd(jdUs, ANCHORS.generic).region).toBe("region-locked");
    expect(classifyJd(jdAny, ANCHORS.generic).region).toBe("worldwide");
  });

  it("names the anchor in the funnel labels instead of a fixed country", () => {
    const records = [
      jd({ company: "A", title: "Backend Engineer", locations: ["United States"], body: "" }),
    ];
    expect(buildFunnel(records, ANCHORS.us)[1].label).toBe("US-eligible region");
    expect(buildFunnel(records, ANCHORS.china)[1].label).toBe("China-eligible region");
    // Generic mode must not invent a country name.
    expect(buildFunnel(records, ANCHORS.generic)[1].label).toBe("Worldwide / anywhere");
  });
});

describe("resolveEligibilityAnchor", () => {
  it("reads an explicit anchor line", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jd-anchor-"));
    const file = path.join(dir, "expectations.md");
    fs.writeFileSync(file, "Work location anchor: Brazil\n");
    expect(resolveEligibilityAnchor(file).key).toBe("brazil");
  });

  it("falls back to the profile's job-location line", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jd-anchor-"));
    const file = path.join(dir, "expectations.md");
    fs.writeFileSync(file, "Job location: Global, not exclude China Mainland\n");
    expect(resolveEligibilityAnchor(file).key).toBe("china");
  });

  it("returns generic rather than guessing when nothing is stated", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jd-anchor-"));
    const file = path.join(dir, "expectations.md");
    fs.writeFileSync(file, "Job type: Full-time\nLanguage: English\n");
    expect(resolveEligibilityAnchor(file).generic).toBe(true);
  });
});

describe("classifyJd signals", () => {
  it("detects payroll / contractor hints", () => {
    const c = classifyJd(
      jd({
        company: "Acme",
        title: "Engineer",
        locations: ["Anywhere in the World"],
        body: "We pay contractors through Deel and support EOR in most countries.",
      })
    );
    expect(c.payerHints).toContain("deel");
    expect(c.payerHints).toContain("eor");
  });

  it("detects async / overlap wording", () => {
    const c = classifyJd(
      jd({
        company: "Acme",
        title: "Engineer",
        body: "We are an async-first team with a written culture and 4 hours overlap.",
      })
    );
    expect(c.asyncHints).toContain("async-first");
    expect(c.asyncHints).toContain("written-culture");
    expect(c.asyncHints).toContain("overlap-defined");
  });
});

describe("buildSnapshot", () => {
  const records: JdRecord[] = [
    jd({
      company: "Acme",
      title: "Senior SRE",
      locations: ["Anywhere in the World"],
      crawledAt: "2026-11-02T00:00:00.000Z",
      postedAt: "2026-11-01T00:00:00.000Z",
      salary: "USD 150000",
    }),
    jd({
      company: "Acme",
      title: "Platform Engineer",
      locations: ["Anywhere in the World"],
      crawledAt: "2026-11-09T00:00:00.000Z",
      postedAt: "2026-11-08T00:00:00.000Z",
    }),
    jd({
      company: "Locked Co",
      title: "Backend Engineer",
      locations: ["United States"],
      crawledAt: "2026-11-09T00:00:00.000Z",
      postedAt: "2026-11-08T00:00:00.000Z",
    }),
  ];

  it("aggregates region, role, salary and persistence", () => {
    const snap = buildSnapshot(records);
    expect(snap.knowledgeBase.totalJds).toBe(3);
    expect(snap.knowledgeBase.distinctCompanies).toBe(2);
    expect(snap.knowledgeBase.crawlDays).toBe(2);
    expect(snap.byRegion.worldwide).toBe(2);
    expect(snap.byRegion["region-locked"]).toBe(1);
    expect(snap.salary.disclosed).toBe(1);
    expect(snap.byRoleFamily.sre).toBe(1);
    expect(snap.persistentCompanies).toHaveLength(1);
    expect(snap.persistentCompanies[0].company).toBe("acme");
    expect(snap.persistentCompanies[0].departments).toBe(2);
  });

  it("buckets inflow by ISO week", () => {
    const snap = buildSnapshot(records);
    expect(Object.keys(snap.weeklyInflow).sort()).toEqual(["2026-W45", "2026-W46"]);
  });

  it("records agency attribution when provided", () => {
    const snap = buildSnapshot(records, {
      total: 10,
      agencyFiltered: 7,
      agencyNames: { Proxify: 7 },
    });
    expect(snap.knowledgeBase.rawTotalJds).toBe(10);
    expect(snap.knowledgeBase.agencyFiltered).toBe(7);
    expect(snap.knowledgeBase.agencyNames).toEqual({ Proxify: 7 });
  });
});
