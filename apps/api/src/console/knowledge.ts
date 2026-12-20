import type { Platform, UploadedFile } from "@qualvane/platform";
import type { Hono } from "hono";
import type { ConsoleEnv } from "./auth.js";
import { html, layout } from "./html.js";

const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");

async function toUpload(f: File): Promise<UploadedFile> {
  const buf = Buffer.from(await f.arrayBuffer());
  return /\.(xlsx|docx)$/i.test(f.name)
    ? { filename: f.name, contentBase64: buf.toString("base64") }
    : { filename: f.name, text: buf.toString("utf8") };
}

const filesOf = (v: unknown): File[] =>
  (Array.isArray(v) ? v : [v]).filter((x): x is File => x instanceof File && x.size > 0);

/**
 * "Learn" page of a project: bring in stories without Jira, teach it the code (one or more repos),
 * see cross-repo links and untested endpoints, and migrate existing tests.
 */
export function mountKnowledge(app: Hono<ConsoleEnv>, platform: Platform): void {
  const { core, knowledge } = platform;
  const back = (id: string, m: string) => `/console/projects/${id}/learn?m=${encodeURIComponent(m)}`;

  app.get("/projects/:id/learn", async (c) => {
    const ctx = c.var.ctx;
    const p = await core.projects.get(ctx, c.req.param("id"));
    const [g, integrations, reqs, cases] = await Promise.all([
      knowledge.graph(ctx, p.id),
      platform.trackers.list(ctx, p.id),
      core.requirements.list(ctx, p.id),
      core.testCases.list(ctx, { projectId: p.id }),
    ]);
    const has = (s: string) => integrations.some((i) => i.system === s);
    const imported = cases.filter((x) => x.origin === "imported");
    const fromCode = cases.filter((x) => x.origin === "code");
    return c.html(
      layout(
        `${p.name}: learn`,
        html`<p class="eyebrow"><a href="/console/projects/${p.id}">${p.name}</a></p><h1>Learn the business, code and tests</h1>
        <p class="muted">Everything here feeds the story reviews, test design and change reviews. Only facts are kept from code, never the source itself.</p>
        <div class="grid g4">
          <div class="card"><div class="eyebrow">Stories</div><div class="stat">${reqs.length}</div></div>
          <div class="card"><div class="eyebrow">Repositories</div><div class="stat">${g.repos.length}</div></div>
          <div class="card"><div class="eyebrow">Untested endpoints</div><div class="stat"><span class="${g.untested.length ? "amber" : ""}">${g.untested.length}</span></div></div>
          <div class="card"><div class="eyebrow">Migrated tests</div><div class="stat">${imported.length}</div></div>
        </div>

        <h2>1. Stories and requirements</h2>
        <p class="muted">No Jira needed. Upload a tracker export or spreadsheet (CSV, Excel) or a requirements document (Word, Markdown, text, HTML, Gherkin). Each story, numbered requirement and "the system shall" statement becomes a requirement; duplicates are skipped.</p>
        <form method="post" action="/console/projects/${p.id}/learn/stories" enctype="multipart/form-data" class="card">
          <label>File</label><input type="file" name="file" required accept=".csv,.tsv,.xlsx,.docx,.md,.txt,.html,.htm,.feature">
          <label><input type="checkbox" name="review" value="1" style="width:auto"> Score each story now</label>
          <p><button>Import stories</button></p></form>
        <div class="grid g2">
          ${
            has("azure_devops")
              ? html`<form method="post" action="/console/projects/${p.id}/learn/azure-devops" class="card"><div class="eyebrow">Azure DevOps Boards</div><label>WIQL (optional; default: user stories, PBIs, requirements, features)</label><input name="wiql"><p><button>Import from Azure DevOps</button></p></form>`
              : html`<form method="post" action="/console/projects/${p.id}/integrations" class="card"><input type="hidden" name="system" value="azure_devops"><div class="eyebrow">Connect Azure DevOps Boards</div>
              <label>Organization URL</label><input name="orgUrl" placeholder="https://dev.azure.com/acme" required><label>Project</label><input name="project" required>
              <label>Personal access token (Work Items: Read)</label><input name="token" type="password" required><p><button>Connect</button></p></form>`
          }
          ${
            has("linear")
              ? html`<form method="post" action="/console/projects/${p.id}/learn/linear" class="card"><div class="eyebrow">Linear</div><label>Only issues with label (optional)</label><input name="label"><p><button>Import from Linear</button></p></form>`
              : html`<form method="post" action="/console/projects/${p.id}/integrations" class="card"><input type="hidden" name="system" value="linear"><div class="eyebrow">Connect Linear</div>
              <label>Team key</label><input name="teamKey" placeholder="PAY" required><label>API key</label><input name="apiKey" type="password" required><p><button>Connect</button></p></form>`
          }
          ${
            has("jira")
              ? html`<form method="post" action="/console/projects/${p.id}/learn/confluence" class="card"><div class="eyebrow">Confluence page (uses the Jira connection)</div><label>Page URL</label><input name="page" placeholder="https://acme.atlassian.net/wiki/spaces/X/pages/123/..." required><p><button>Import from Confluence</button></p></form>`
              : ""
          }
        </div>

        <h2>2. Code</h2>
        <p class="muted">Add every repository of the product. The platform learns endpoints, outbound calls, data models, events, validation rules and existing tests, links the repos to each other, and uses this when it reviews stories and changes.</p>
        ${
          g.repos.length
            ? html`<table><tr><th>Repository</th><th>Languages</th><th>Endpoints</th><th>Untested</th><th>Calls</th><th>Models</th><th>Events</th><th>Rules</th><th>Tests</th><th>Learned</th></tr>
            ${g.repos.map((r) => html`<tr><td>${r.url ? html`<a href="${r.url}">${r.name}</a>` : r.name}</td><td>${r.stats ? Object.keys(r.stats.languages).join(", ") : ""}<div class="muted" style="font-size:13px">${r.stats?.frameworks.join(", ") ?? ""}</div></td><td>${r.stats?.endpoints ?? "-"}</td><td>${r.stats?.untestedEndpoints ?? "-"}</td><td>${r.stats?.calls ?? "-"}</td><td>${r.stats?.entities ?? "-"}</td><td>${r.stats?.topics ?? "-"}</td><td>${r.stats?.rules ?? "-"}</td><td>${r.stats?.tests ?? "-"}</td><td>${r.indexedAt?.slice(0, 16).replace("T", " ") ?? "not yet"}</td></tr>`)}</table>`
            : html`<p class="muted">No repositories yet.</p>`
        }
        <div class="grid g2">
          <form method="post" action="/console/projects/${p.id}/learn/github" class="card"><div class="eyebrow">Learn a GitHub repository</div>
            <div class="grid g2"><div><label>Owner</label><input name="owner" required></div><div><label>Repository</label><input name="repo" required></div></div>
            <label>Branch or tag (optional)</label><input name="ref">
            <label>Token (optional if GitHub is connected; read-only contents scope)</label><input name="token" type="password">
            <p><button>Learn repository</button></p></form>
          <div class="card"><div class="eyebrow">Any other Git host, or code that must stay on your machines</div>
            <p>Run the CLI where the code is. It filters files locally and sends them for analysis; only the extracted facts are stored.</p>
            <pre>qualvane learn ${p.id} ./payments-api</pre>
            <p class="muted">In CI, run it on every merge to keep the knowledge current.</p></div>
        </div>
        ${
          g.links.length
            ? html`<h3>How the repositories connect</h3><table><tr><th>Kind</th><th>From</th><th>To</th><th>What</th><th>Where</th></tr>
            ${g.links.map((l) => html`<tr><td><code>${l.kind}</code></td><td>${l.from}</td><td>${l.to}</td><td>${l.detail}</td><td class="muted" style="font-size:13px">${l.fromFile} → ${l.toFile}</td></tr>`)}</table>
            <p class="muted">A change that touches one end of these links gets an integration or contract finding in its change review (pass the repo name: <code>qualvane review-diff --repo &lt;name&gt;</code> or <code>qualvane impact</code>).</p>`
            : ""
        }
        ${
          g.untested.length
            ? html`<h3>Endpoints without tests</h3><table><tr><th>Repository</th><th>Endpoint</th><th>Where</th></tr>${g.untested.slice(0, 50).map((e) => html`<tr><td>${e.repo}</td><td><code>${e.method} ${e.path}</code></td><td class="muted">${e.file}</td></tr>`)}</table>
            <form method="post" action="/console/projects/${p.id}/learn/suggest" class="inline"><button>Create draft tests for them</button></form> <span class="muted">${fromCode.length} drafted from code so far.</span>`
            : ""
        }

        <h2>3. Existing tests</h2>
        <p class="muted">Migrate what the team already has: Postman collections, Playwright, Cypress or Selenium code, Gherkin features, TestRail, Xray or Zephyr exports, and Excel test plans. Duplicates are removed, tests are linked to stories by key (e.g. PAY-12), and anything that cannot be converted to runnable steps is kept as a manual case marked for review.</p>
        <form method="post" action="/console/projects/${p.id}/learn/tests" enctype="multipart/form-data" class="card">
          <label>Files (select several)</label><input type="file" name="files" multiple required accept=".json,.csv,.tsv,.xlsx,.feature,.ts,.js,.mjs,.cjs,.tsx,.jsx,.py,.java,.kt,.cs">
          <label><input type="checkbox" name="approve" value="1" style="width:auto"> Approve converted tests right away</label>
          <p><button>Migrate tests</button></p></form>
        ${
          imported.length
            ? html`<p class="muted">${imported.length} migrated, ${imported.filter((x) => x.status === "draft").length} awaiting review on the <a href="/console/projects/${p.id}">project page</a>.</p>`
            : ""
        }`,
        { flash: c.req.query("m") },
      ),
    );
  });

  app.post("/projects/:id/learn/stories", async (c) => {
    const b = await c.req.parseBody();
    const [f] = filesOf(b.file);
    if (!f) return c.redirect(back(c.req.param("id"), "Choose a file first."));
    const r = await knowledge.importStoryFile(c.var.ctx, c.req.param("id"), await toUpload(f), {
      review: b.review === "1",
    });
    const scores = r.created.map((x) => x.score).filter((s): s is number => s !== null);
    const avg = scores.length
      ? ` Average readiness ${Math.round(scores.reduce((a, s) => a + s, 0) / scores.length)}/100.`
      : "";
    return c.redirect(
      back(
        c.req.param("id"),
        `Imported ${r.created.length} stories from ${f.name}; ${r.skipped.length} already present.${avg}`,
      ),
    );
  });
  app.post("/projects/:id/learn/azure-devops", async (c) => {
    const wiql = str((await c.req.parseBody()).wiql);
    const r = await knowledge.importAzureDevOps(c.var.ctx, c.req.param("id"), wiql ? { wiql } : {});
    return c.redirect(
      back(
        c.req.param("id"),
        `Imported ${r.created.length} work items; ${r.skipped.length} already present.`,
      ),
    );
  });
  app.post("/projects/:id/learn/linear", async (c) => {
    const label = str((await c.req.parseBody()).label);
    const r = await knowledge.importLinear(c.var.ctx, c.req.param("id"), label ? { label } : {});
    return c.redirect(
      back(
        c.req.param("id"),
        `Imported ${r.created.length} Linear issues; ${r.skipped.length} already present.`,
      ),
    );
  });
  app.post("/projects/:id/learn/confluence", async (c) => {
    const r = await knowledge.importConfluence(
      c.var.ctx,
      c.req.param("id"),
      str((await c.req.parseBody()).page),
    );
    return c.redirect(back(c.req.param("id"), `Imported ${r.created.length} stories from Confluence.`));
  });
  app.post("/projects/:id/learn/github", async (c) => {
    const b = await c.req.parseBody();
    const owner = str(b.owner);
    const repo = str(b.repo);
    const r = await knowledge.addRepo(c.var.ctx, c.req.param("id"), { name: repo });
    const s = await knowledge.indexFromGitHub(c.var.ctx, r.id, {
      owner,
      repo,
      ...(str(b.ref) ? { ref: str(b.ref) } : {}),
      ...(str(b.token) ? { token: str(b.token) } : {}),
    });
    return c.redirect(
      back(
        c.req.param("id"),
        `Learned ${repo}: ${s.stats?.endpoints ?? 0} endpoints, ${s.stats?.rules ?? 0} rules, ${s.stats?.tests ?? 0} tests.`,
      ),
    );
  });
  app.post("/projects/:id/learn/suggest", async (c) => {
    const r = await knowledge.suggestTestsForGaps(c.var.ctx, c.req.param("id"));
    return c.redirect(
      back(
        c.req.param("id"),
        `Created ${r.length} draft tests for untested endpoints. Review them on the project page.`,
      ),
    );
  });
  app.post("/projects/:id/learn/tests", async (c) => {
    const b = await c.req.parseBody({ all: true });
    const files = filesOf(b.files);
    if (!files.length) return c.redirect(back(c.req.param("id"), "Choose at least one file."));
    const r = await knowledge.importTests(
      c.var.ctx,
      c.req.param("id"),
      await Promise.all(files.map(toUpload)),
      { approve: b.approve === "1" },
    );
    const errs = r.errors.length ? ` Could not read: ${r.errors.map((e) => e.file).join(", ")}.` : "";
    return c.redirect(
      back(
        c.req.param("id"),
        `Migrated ${r.imported} tests; ${r.duplicates.length} duplicates skipped; ${r.linkedToStories} linked to stories; ${r.needsReview} need review.${errs}`,
      ),
    );
  });
}
