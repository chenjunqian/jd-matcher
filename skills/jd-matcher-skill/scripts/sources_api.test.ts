import { describe, it, expect } from "vitest";
import {
  parseHimalayasJobs,
  parseJobicyJobs,
  parseHnPosting,
  hnCommentToText,
  hnPostingToDocument,
} from "./sources_api.ts";

describe("parseHimalayasJobs", () => {
  const payload = {
    jobs: [
      {
        title: "Senior Platform Engineer",
        companyName: "Acme",
        companySlug: "acme",
        guid: "https://himalayas.app/companies/acme/jobs/senior-platform-engineer",
        pubDate: "1796836175",
        locationRestrictions: "['Worldwide']",
        timezoneRestrictions: [-5, 8],
        description: "<p>Own the <strong>Kubernetes</strong> platform.</p>",
        minSalary: "120000",
        maxSalary: "160000",
        currency: "USD",
        salaryPeriod: "annual",
        categories: "['Platform-Engineer']",
        parentCategories: "['Engineering']",
        seniority: "['Senior']",
        employmentType: "Full Time",
      },
    ],
  };

  it("maps API fields onto the knowledge-base schema", () => {
    const [doc] = parseHimalayasJobs(payload);
    expect(doc.metadata.company).toBe("Acme");
    expect(doc.metadata.source).toBe("himalayas");
    expect(doc.metadata.title).toBe("Senior Platform Engineer");
    expect(doc.metadata.locations).toEqual(["Worldwide"]);
    expect(doc.metadata.salary).toBe("USD 120000-160000/annual");
    expect(doc.metadata.posted_at).toBe("2026-12-09T17:09:35.000Z");
    expect(doc.metadata.tags).toContain("platform-engineer");
    expect(doc.markdownContent).toContain("Own the Kubernetes platform.");
  });

  it("filters by UTC offset when the job publishes timezone restrictions", () => {
    expect(parseHimalayasJobs(payload, 8)).toHaveLength(1);
    expect(parseHimalayasJobs(payload, 3)).toHaveLength(0);
  });

  it("keeps jobs that publish no timezone data when filtering by offset", () => {
    const noTz = { jobs: [{ ...payload.jobs[0], timezoneRestrictions: [] }] };
    expect(parseHimalayasJobs(noTz, 8)).toHaveLength(1);
  });

  it("skips entries missing a title or company", () => {
    expect(parseHimalayasJobs({ jobs: [{ title: "", companyName: "X" }] })).toHaveLength(0);
    expect(parseHimalayasJobs({})).toHaveLength(0);
  });

  it("labels jobs without location restrictions as worldwide", () => {
    const noLoc = { jobs: [{ ...payload.jobs[0], locationRestrictions: [], timezoneRestrictions: [] }] };
    expect(parseHimalayasJobs(noLoc)[0].metadata.locations).toEqual(["Anywhere in the World"]);
  });
});

describe("parseJobicyJobs", () => {
  const payload = {
    jobs: [
      {
        id: "168236",
        url: "https://jobicy.com/jobs/168236-senior-sre",
        jobTitle: "Senior SRE",
        companyName: "Ultima",
        jobGeo: "Anywhere",
        jobIndustry: "['Software']",
        jobType: "['Full-Time']",
        jobLevel: "Senior",
        jobDescription: "<p>Run our SLOs.</p>",
        pubDate: "2026-12-09T12:51:40+00:00",
        salaryMin: "120000",
        salaryMax: "140000",
        salaryCurrency: "USD",
        salaryPeriod: "yearly",
      },
    ],
  };

  it("maps API fields and normalises the stringified arrays", () => {
    const [doc] = parseJobicyJobs(payload);
    expect(doc.metadata.id).toBe("jobicy-168236");
    expect(doc.metadata.company).toBe("Ultima");
    expect(doc.metadata.locations).toEqual(["Anywhere"]);
    expect(doc.metadata.tags).toEqual(expect.arrayContaining(["software", "full-time", "senior"]));
    expect(doc.metadata.salary).toBe("USD 120000-140000/yearly");
    expect(doc.markdownContent).toContain("Run our SLOs.");
  });

  it("ignores entries without a URL", () => {
    const bad = { jobs: [{ jobTitle: "X", companyName: "Y" }] };
    expect(parseJobicyJobs(bad)).toHaveLength(0);
  });
});

describe("hnCommentToText", () => {
  it("converts paragraphs, entities and numeric escapes", () => {
    const html =
      "Tether | Senior Node.js<p>Remote: Yes<p>Salary $180k&#x2F;yr &amp; equity<p>&#8217;quoted&#8217;";
    const text = hnCommentToText(html);
    expect(text).toContain("Tether | Senior Node.js");
    expect(text).toContain("Remote: Yes");
    expect(text).toContain("$180k/yr & equity");
    expect(text).toContain("\u2019quoted\u2019");
    expect(text).not.toContain("<p>");
  });
});

describe("parseHnPosting", () => {
  const url = "https://news.ycombinator.com/item?id=123";
  const postedAt = "2026-12-05T10:00:00Z";

  it("parses the classic one-liner shape", () => {
    const p = parseHnPosting(
      "Acme | Senior Backend Engineer | Remote (Worldwide) | Full-time | $180k-$220k",
      url,
      postedAt
    );
    expect(p).not.toBeNull();
    expect(p!.company).toBe("Acme");
    expect(p!.title).toBe("Senior Backend Engineer");
    expect(p!.remote).toBe("yes");
    expect(p!.location).toContain("Remote (Worldwide)");
    expect(p!.salary).toContain("$180k");
  });

  it("parses the label-block shape", () => {
    const p = parseHnPosting(
      ["Acme Corp", "Role: Staff SRE", "Location: Asia / APAC", "Remote: Yes", "Skills: Kubernetes, Go"].join("\n"),
      url,
      postedAt
    );
    expect(p!.company).toBe("Acme Corp");
    expect(p!.title).toBe("Staff SRE");
    expect(p!.location).toContain("Asia / APAC");
    expect(p!.remote).toBe("yes");
  });

  it("marks on-site postings as not remote", () => {
    const p = parseHnPosting("Acme | Engineer | Onsite in Berlin", url, postedAt);
    expect(p!.remote).toBe("no");
  });

  it("recovers the role when a URL sits in the second field", () => {
    const p = parseHnPosting("LiveKit | http://livekit.io/ | Voice AI Engineer | Remote", url, postedAt);
    expect(p!.company).toBe("LiveKit");
    expect(p!.title).toBe("Voice AI Engineer");
  });

  it("falls back to a generic title when no role segment exists", () => {
    const p = parseHnPosting("Acme | Remote", url, postedAt);
    expect(p!.title).toBe("Software Engineer");
  });

  it("returns null for empty text", () => {
    expect(parseHnPosting("   ", url, postedAt)).toBeNull();
  });
});

describe("hnPostingToDocument", () => {
  it("builds a knowledge-base document with the HN permalink", () => {
    const p = parseHnPosting("Acme | Senior SRE | Remote (Worldwide)", "https://news.ycombinator.com/item?id=999", "2026-12-05T10:00:00Z");
    const doc = hnPostingToDocument(p!);
    expect(doc.metadata.id).toBe("hn-999");
    expect(doc.metadata.source).toBe("hn-hiring");
    expect(doc.metadata.url).toBe("https://news.ycombinator.com/item?id=999");
    expect(doc.metadata.locations).toContain("Remote");
    expect(doc.metadata.tags).toEqual(["hn-who-is-hiring"]);
    expect(doc.markdownContent).toContain("news.ycombinator.com/item?id=999");
  });
});
