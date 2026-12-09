# Job Expectations & Constraints (Example)

The AI Agent strictly applies these constraints and preferences during JD filtering and evaluation:

---

## 0. Eligibility Anchor (drives the Market panel)

Set this to the country/region you can legally be hired from. The dashboard's
eligibility funnel, employer watchlist and triple-gate shortlist are all computed
against it — nothing is hardcoded to a particular country.

```
Work location anchor: China Mainland
```

Supported values (case-insensitive, free text also works as long as it names one):
`China Mainland` · `Singapore` · `India` · `United States` · `United Kingdom` · `EU` ·
`Brazil` · `Nigeria` · `Philippines`.

If this line is absent, the anchor is inferred from the `Job location` line below.
If nothing names a country, the dashboard falls back to **generic mode** and only
marks postings that say "worldwide / anywhere" as eligible — it will never silently
assume a country for you.

Override per run with `--anchor <key>` on `market.ts`.

---

## 1. Hard Constraints (Strict Veto)
- **Work Model**: Must support 100% Remote work.
- **Geographic & Timezone Limitations**:
  - Worldwide / Anywhere in the World, or APAC / EMEA friendly timezones.
  - **Do NOT accept**: Jobs strictly requiring "US Only", "Must be US Citizen", or "Must reside within North America".
- **Target Role Titles**:
  - Full Stack Engineer / Senior Full Stack Developer
  - Backend Engineer / Systems Engineer
  - Frontend Engineer / Web Developer
  - Software Engineer / Application Developer
- **Minimum Compensation Floor (when disclosed)**:
  - Not lower than $60,000 USD / year (undisclosed salary is acceptable and will not trigger rejection).

---

## 2. Strong Preferences (Positive Modifiers)
- **Tech Stack**: TypeScript, React, Next.js, Node.js, Go, PostgreSQL, Cloudflare / Serverless architectures.
- **Team Culture**: Async-first communication, emphasis on software craftsmanship and automated testing.
- **Domains**: Developer Tools (DevTools), AI-powered applications, B2B SaaS platforms.
