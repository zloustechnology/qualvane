import { BRAND } from "@qualvane/core";
import { Hono } from "hono";
import { esc } from "./console/html.js";

const c = BRAND.colors;

const FEATURES: [string, string][] = [
  [
    "Learns your product",
    "Reads every repository: endpoints, calls between services, data models, events, business rules and existing tests. It keeps the facts, never your source code.",
  ],
  [
    "Requirements review",
    "Scores stories for clarity, testability and edge cases before code is written, checks them against the rules your code already enforces, and drafts acceptance criteria.",
  ],
  [
    "Works with or without Jira",
    "Bring stories from Jira, Azure DevOps, Linear, GitHub or Confluence, or simply upload an Excel sheet, CSV export or Word requirements document.",
  ],
  [
    "Change review",
    "Reads each pull request, flags risky changes to money, auth and data, and picks the tests that matter for it.",
  ],
  [
    "Many repositories, one picture",
    "Knows which services call which. When a change breaks a contract another team depends on, it says so and asks for the integration test.",
  ],
  [
    "Keeps the tests you have",
    "Migrates Postman, Playwright, Cypress, Selenium, Gherkin, TestRail, Xray and Excel test plans, removes duplicates and links them to stories.",
  ],
  [
    "Tests written by agents",
    "API, UI, accessibility, performance and security tests from your OpenAPI spec and stories. Approved by people, runnable without us.",
  ],
  [
    "Test data and mocks",
    "Realistic, consistent synthetic data for any domain (with a ready-made banking pack), stateful mocks of any API, all callable by agents over MCP.",
  ],
  [
    "Defects that close themselves",
    "Failures are triaged, real bugs are filed with evidence, synced with Jira or GitHub, and re-verified when fixed.",
  ],
  [
    "Audit-ready evidence",
    "Every run, approval and AI decision lands in a signed, hash-chained record, ready for customers, auditors and regulated industries such as finance.",
  ],
];

/** Public landing page, served on every domain that points at this app (qualvane.com and qualvane.ai). */
export function landingPage(
  opts: { canonicalUrl?: string | undefined; contactEmail?: string | undefined } = {},
): string {
  const canonical = opts.canonicalUrl ? `<link rel="canonical" href="${esc(opts.canonicalUrl)}">` : "";
  const features = FEATURES.map(([t, d]) => `<div class="f"><h3>${esc(t)}</h3><p>${esc(d)}</p></div>`).join(
    "",
  );
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(BRAND.name)} · ${esc(BRAND.tagline)}</title>
<meta name="description" content="${esc(BRAND.descriptor)}.">${canonical}
<meta property="og:title" content="${esc(BRAND.name)}"><meta property="og:description" content="${esc(BRAND.tagline)}.">
<link rel="icon" href="/console/assets/qualvane-app-icon.svg">
<style>
*{box-sizing:border-box}body{margin:0;background:${c.paper};color:${c.ink};font:17px/1.6 "IBM Plex Sans",system-ui,sans-serif}
a{color:${c.teal}}.wrap{max-width:1080px;margin:0 auto;padding:0 24px}
header{background:${c.inkDeep};color:${c.paper}}header .wrap{display:flex;align-items:center;justify-content:space-between;padding-top:16px;padding-bottom:16px}
header img{height:56px;display:block}@media(max-width:600px){header img{height:44px}}header a.btn{background:${c.teal};color:${c.onTeal};padding:10px 18px;border-radius:999px;text-decoration:none;font-weight:600}
.hero{background:${c.inkDeep};color:${c.paper};padding:72px 0 96px}.hero h1{font-size:clamp(36px,6vw,64px);line-height:1.08;margin:0 0 20px;max-width:14ch}
.hero p{font-size:20px;max-width:46ch;color:#C9D6D3;margin:0 0 32px}.hero .eyebrow{color:${c.amber};text-transform:uppercase;letter-spacing:.12em;font-size:13px;font-weight:600}
.cta{display:inline-block;background:${c.amber};color:${c.ink};padding:14px 24px;border-radius:999px;font-weight:700;text-decoration:none;margin-right:12px}
.cta.ghost{background:transparent;color:${c.paper};border:1px solid #4A5A5E}
section{padding:72px 0}h2{font-size:32px;margin:0 0 32px}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(280px,1fr));gap:20px}
.f{background:#fff;border:1px solid ${c.line};border-radius:16px;padding:24px}.f h3{margin:0 0 8px;font-size:19px}.f p{margin:0;color:${c.muted}}
.band{background:${c.mist}}.band ol{padding-left:20px}.band li{margin:8px 0}
footer{padding:32px 0;color:${c.muted};font-size:14px;border-top:1px solid ${c.line}}
</style></head><body>
<header><div class="wrap"><img src="/console/assets/qualvane-lockup-reverse.svg" alt="${esc(BRAND.name)}"><a class="btn" href="/console/login">Sign in</a></div></header>
<div class="hero"><div class="wrap"><div class="eyebrow">${esc(BRAND.descriptor)}</div>
<h1>${esc(BRAND.tagline)}.</h1>
<p>Your teams and their coding agents ship faster than ever. ${esc(BRAND.name)} checks every story, change and release, and keeps the evidence, so speed never costs you quality or an audit.</p>
${opts.contactEmail ? `<a class="cta" href="mailto:${esc(opts.contactEmail)}?subject=${encodeURIComponent(`${BRAND.name} early access`)}">Request early access</a><a class="cta ghost" href="#how">See how it works</a>` : `<a class="cta" href="#how">See how it works</a>`}</div></div>
<section><div class="wrap"><h2>One platform from requirement to release</h2><div class="grid">${features}</div></div></section>
<section class="band" id="how"><div class="wrap"><h2>Built for agents and people</h2>
<ol><li>${esc(BRAND.name)} learns your stories, your code and the tests you already have, in an afternoon.</li>
<li>Coding agents call ${esc(BRAND.name)} over MCP to verify a change before they open a pull request.</li>
<li>QA leads review and approve what the agents wrote, in the console or in their tracker.</li>
<li>Every release carries a signed record of what was tested, what failed and who approved it.</li></ol></div></section>
<footer><div class="wrap">© ${new Date().getUTCFullYear()} ${esc(BRAND.name)}. ${esc(BRAND.tagline)}.</div></footer>
</body></html>`;
}

export function createSite(
  opts: { publicUrl?: string | undefined; contactEmail?: string | undefined } = {},
): Hono {
  const app = new Hono();
  app.get("/", (c) =>
    c.html(landingPage({ canonicalUrl: opts.publicUrl, contactEmail: opts.contactEmail }), 200, {
      "cache-control": "public, max-age=300",
    }),
  );
  app.get("/robots.txt", (c) => c.text("User-agent: *\nAllow: /\nDisallow: /console\nDisallow: /v1\n"));
  return app;
}
