import { readFileSync } from "node:fs";
import {
  BRAND,
  checkReadOnly,
  DEFECT_TRANSITIONS,
  type DefectStatus,
  type OrgContext,
  type TestCase,
  UiStep,
  ValidationError,
} from "@qualvane/core";
import type { Platform } from "@qualvane/platform";
import { Hono } from "hono";
import { z } from "zod";
import type { NetOptions } from "../net.js";
import { type ConsoleEnv, type LoginLimiter, mountAuth } from "./auth.js";
import { esc, html, layout, type Raw, raw, scoreBadge, statusBadge } from "./html.js";
import { mountKnowledge } from "./knowledge.js";
import { setupGuide } from "./setup.js";
import { mountTeam } from "./team.js";

type Env = ConsoleEnv;
const ASSETS = ["qualvane-mark.svg", "qualvane-lockup-reverse.svg", "qualvane-app-icon.svg"];
const STATUSES: DefectStatus[] = ["new", "triaged", "in_progress", "fixed", "verified", "closed", "reopened"];

const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
const opt = (v: unknown) => str(v) || undefined;

/**
 * Server-rendered web console for people: review requirements, approve cases, run tests, work defects,
 * check the audit trail. Agents use the API/MCP instead. Auth: email + password session or an API key,
 * kept in an httpOnly cookie.
 */
export function createConsole(
  platform: Platform,
  opts: { setupToken?: string | undefined; limiter?: LoginLimiter } & NetOptions = {},
): Hono<Env> {
  const app = new Hono<Env>();
  const { core } = platform;
  const assets = new Map(
    ASSETS.map((f) => [f, readFileSync(new URL(`./assets/${f}`, import.meta.url), "utf8")]),
  );

  app.get("/assets/:file", (c) => {
    const svg = assets.get(c.req.param("file"));
    if (!svg) return c.notFound();
    return c.body(svg, 200, { "content-type": "image/svg+xml", "cache-control": "public, max-age=86400" });
  });

  mountAuth(app, platform, opts);
  mountTeam(app, platform, opts);
  mountKnowledge(app, platform);

  app.onError((err, c) =>
    c.html(
      layout(
        "Error",
        html`<h1>Something went wrong</h1><pre>${err.message}</pre><p><a href="/console">Back to the console</a></p>`,
      ),
      400,
    ),
  );

  const page = (title: string, body: Raw, flash?: string) => layout(title, body, { flash });

  // ---------------- projects ----------------
  app.get("/", async (c) => {
    const ctx = c.var.ctx;
    const projects = await core.projects.list(ctx);
    const open = (await core.defects.list(ctx)).filter((d) => !["closed", "verified"].includes(d.status));
    return c.html(
      page(
        "Projects",
        html`<p class="eyebrow">Workspace</p><h1>Projects</h1>
        <div class="grid g4"><div class="card"><div class="eyebrow">Projects</div><div class="stat">${projects.length}</div></div>
        <div class="card"><div class="eyebrow">Open defects</div><div class="stat"><span class="${open.length ? "amber" : ""}">${open.length}</span></div></div></div>
        <table><tr><th>Name</th><th>Target</th><th>API spec</th><th>Created</th></tr>
        ${projects.map((p) => html`<tr><td><a href="/console/projects/${p.id}">${p.name}</a></td><td><code>${p.baseUrl ?? "-"}</code></td><td>${p.openapi ? "yes" : "no"}</td><td class="muted">${p.createdAt.slice(0, 10)}</td></tr>`)}
        </table>
        <h2>New project</h2><form method="post" action="/console/projects" class="card">
        <div class="grid g2"><div><label>Name</label><input name="name" required></div><div><label>Base URL of the app under test</label><input name="baseUrl" type="url" placeholder="https://staging.example.com"></div></div>
        <label style="display:flex;gap:8px;align-items:center;font-weight:400"><input type="checkbox" name="safeMode" value="1" style="width:auto"> Safe mode: read-only (only view pages, read data and sign in; for apps connected to real data)</label>
        <label>OpenAPI spec (YAML or JSON, optional)</label><textarea name="openapi" rows="6" placeholder="openapi: 3.0.3 ..."></textarea>
        <p><button>Create project</button></p></form>`,
        c.req.query("m"),
      ),
    );
  });
  app.post("/projects", async (c) => {
    const b = await c.req.parseBody();
    const p = await platform.createProject(c.var.ctx, {
      name: str(b.name),
      ...(opt(b.baseUrl) ? { baseUrl: str(b.baseUrl) } : {}),
      ...(opt(b.openapi) ? { openapi: str(b.openapi) } : {}),
      ...(b.safeMode ? { safeMode: true } : {}),
    });
    return c.redirect(`/console/projects/${p.id}`);
  });
  app.post("/projects/:id/settings", async (c) => {
    const b = await c.req.parseBody();
    const baseUrl = opt(b.baseUrl);
    if (baseUrl && !/^https?:\/\//i.test(baseUrl))
      throw new ValidationError("The app address must start with http:// or https://");
    const p = await core.projects.update(c.var.ctx, c.req.param("id"), {
      ...(opt(b.name) ? { name: str(b.name) } : {}),
      baseUrl: baseUrl ?? null,
    });
    return c.redirect(`/console/projects/${p.id}?m=${encodeURIComponent("Settings saved.")}`);
  });
  app.post("/projects/:id/safe-mode", async (c) => {
    const b = await c.req.parseBody();
    const on = str(b.on) === "1";
    const p = await platform.setSafeMode(c.var.ctx, c.req.param("id"), on);
    return c.redirect(
      `/console/projects/${p.id}?m=${encodeURIComponent(on ? "Safe mode is on: only read-only tests and sign-in will run." : "Safe mode is off.")}`,
    );
  });

  app.get("/projects/:id", async (c) => {
    const ctx = c.var.ctx;
    const p = await core.projects.get(ctx, c.req.param("id"));
    const [reqs, cases, runs, defects, integrations, scans] = await Promise.all([
      core.requirements.list(ctx, p.id),
      core.testCases.list(ctx, { projectId: p.id }),
      core.runs.list(ctx, p.id, 20),
      core.defects.list(ctx, { projectId: p.id }),
      platform.trackers.list(ctx, p.id),
      platform.security.list(ctx, p.id, 1),
    ]);
    const changes = await platform.changes.list(ctx, p.id, 10);
    const dataSets = await platform.dataSets.list(ctx, p.id);
    const schedules = await platform.schedules.list(ctx, p.id);
    const repos = await platform.knowledge.listRepos(ctx, p.id);
    const scan = scans[0];
    const drafts = cases.filter((x) => x.status === "draft");
    const approved = cases.filter((x) => x.status === "approved");
    const caseRow = (x: TestCase) =>
      html`<tr><td>${statusBadge(x.status)}</td><td><code>${x.priority}</code></td><td>${x.title}<div class="muted" style="font-size:13px">${x.intent}</div></td><td><code>${x.type}</code></td>
      <td>${
        x.status === "draft"
          ? html`<form class="inline" method="post" action="/console/test-cases/${x.id}/status"><input type="hidden" name="status" value="approved"><button>Approve</button></form>
      <form class="inline" method="post" action="/console/test-cases/${x.id}/status"><input type="hidden" name="status" value="rejected"><button class="secondary">Reject</button></form>`
          : ""
      }</td></tr>`;
    return c.html(
      page(
        p.name,
        html`<p class="eyebrow">Project</p><h1>${p.name}${p.safeMode ? html` <span class="badge pass" title="Only tests that view pages, read data or sign in will run">Safe mode: read-only</span>` : ""}</h1><p class="muted">Target <code>${p.baseUrl ?? "not set"}</code> · API spec ${p.openapi ? "imported" : "missing"} · <a href="/console/projects/${p.id}/learn">Learn stories, code and existing tests</a> · <a href="#settings">Settings</a></p>
        ${setupGuide({ project: p, requirements: reqs, cases, runs, trackers: integrations.length, repos: repos.length, offlineAi: platform.llm.isFake })}
        <details class="card" id="settings"${p.baseUrl ? "" : " open"}><summary><strong>Project settings</strong></summary>
          <form method="post" action="/console/projects/${p.id}/settings"><div class="grid g2">
          <div><label>Name</label><input name="name" value="${p.name}" required></div>
          <div><label>Address of the app under test</label><input name="baseUrl" type="url" value="${p.baseUrl ?? ""}" placeholder="http://localhost:8081"></div></div>
          <p class="muted" style="font-size:13px">The address you open the app at in your browser. Tests and AI browser sessions start here.</p>
          <p><button>Save settings</button></p></form></details>
        <div class="grid g4">
          <div class="card"><div class="eyebrow">Requirements</div><div class="stat">${reqs.length}</div></div>
          <div class="card"><div class="eyebrow">Approved tests</div><div class="stat">${approved.length}</div></div>
          <div class="card"><div class="eyebrow">Awaiting review</div><div class="stat">${drafts.length}</div></div>
          <div class="card"><div class="eyebrow">Open defects</div><div class="stat">${defects.filter((d) => !["closed", "verified"].includes(d.status)).length}</div></div>
        </div>

        <h2 id="run">Run tests</h2>
        <form method="post" action="/console/projects/${p.id}/safe-mode" class="card" id="safe-mode"><div class="eyebrow">Safe mode (read-only)</div>
          <p class="muted">${
            p.safeMode
              ? "On. Only tests that open pages, read data or sign in will run. Tests that would create, change or delete data are skipped, and the browser blocks any write the app still tries."
              : "Off. Turn it on when this app is connected to real data, so tests can only view pages and sign in."
          }</p>
          <input type="hidden" name="on" value="${p.safeMode ? "0" : "1"}">
          <p><button class="${p.safeMode ? "secondary" : ""}">${p.safeMode ? "Turn safe mode off" : "Turn safe mode on"}</button></p></form>
        <form method="post" action="/console/projects/${p.id}/run" class="card"><div class="grid g2">
          <div><label>Target URL</label><input name="targetUrl" type="url" value="${p.baseUrl ?? ""}"></div>
          <div><label>Authorization header for the target (not stored)</label><input name="authHeader" type="password" autocomplete="off" placeholder="Bearer ..."></div></div>
          <p><button>Run ${approved.filter((x) => x.definition.kind !== "manual").length} approved automated tests</button>${
            p.safeMode
              ? html` <span class="muted">${approved.filter((x) => x.definition.kind !== "manual" && !checkReadOnly(x.definition).readOnly).length} would change data and will be skipped</span>`
              : ""
          }</p></form>
        ${
          runs.length
            ? html`<table><tr><th>Run</th><th>Status</th><th>Result</th><th>Trigger</th><th>Started</th></tr>
          ${runs.map((r) => html`<tr><td><a href="/console/runs/${r.id}"><code>${r.id}</code></a></td><td>${statusBadge(r.status)}</td><td>${r.summary.passed}/${r.summary.total} passed</td><td>${r.trigger}</td><td class="muted">${r.startedAt.replace("T", " ").slice(0, 19)}</td></tr>`)}</table>`
            : ""
        }

        <h2>Code changes</h2>
        ${
          changes.length
            ? html`<table><tr><th>Risk</th><th>Change</th><th>Findings</th><th>Tests selected</th><th>Reviewed</th></tr>
          ${changes.map((r) => html`<tr><td>${statusBadge(r.riskLevel === "high" ? "critical" : r.riskLevel === "medium" ? "medium" : "passed")} ${r.risk}</td><td><a href="/console/changes/${r.id}">${r.title}</a></td><td>${r.findings.length}</td><td>${r.selection.length}</td><td class="muted">${r.createdAt.replace("T", " ").slice(0, 16)}</td></tr>`)}</table>`
            : ""
        }
        <form method="post" action="/console/projects/${p.id}/changes" class="card"><div class="eyebrow">Review a change</div>
          <label>Title</label><input name="title" required placeholder="Add transfer fee">
          <label>Diff (paste the output of <code>git diff</code>)</label><textarea name="diff" rows="5" required style="font-family:var(--mono, monospace)"></textarea>
          <p><button>Review change</button></p></form>

        <h2 id="requirements">Requirements</h2>
        <table><tr><th>Score</th><th>Requirement</th><th>Source</th></tr>
        ${reqs.map((r) => html`<tr><td>${scoreBadge(r.latestScore)}</td><td><a href="/console/requirements/${r.id}">${r.title}</a></td><td>${r.externalKey ?? r.source}</td></tr>`)}</table>
        <form method="post" action="/console/requirements" class="card"><input type="hidden" name="projectId" value="${p.id}">
          <label>Title</label><input name="title" required placeholder="As a customer I can ...">
          <label>Description</label><textarea name="description" rows="3"></textarea>
          <label>Acceptance criteria (optional)</label><textarea name="acceptanceCriteria" rows="3"></textarea>
          <p><button>Add and review</button></p></form>

        <h2 id="tests">Test cases</h2>
        <p>${p.openapi ? html`<form class="inline" method="post" action="/console/projects/${p.id}/generate"><button>Generate from API spec</button></form>` : html`<span class="muted">Import an API spec to generate API tests.</span>`}
        ${drafts.length ? html` <form class="inline" method="post" action="/console/projects/${p.id}/approve-drafts"><button class="secondary">Approve all ${drafts.length} drafts</button></form>` : ""}</p>
        <table><tr><th>Status</th><th>Priority</th><th>Case</th><th>Type</th><th></th></tr>${[...drafts, ...cases.filter((x) => x.status !== "draft")].map(caseRow)}</table>

        <form method="post" action="/console/projects/${p.id}/ui-tests" class="card" id="ui-test"><div class="eyebrow">Write a browser test with AI</div>
          <label>What should the test check? (include test login details if needed)</label><textarea name="intent" rows="2" required placeholder="Log in as noa/demo, transfer -5 EUR; it must be rejected"></textarea>
          <label>Start page</label><input name="startPath" value="/" placeholder="/login">
          <p><button>Explore and record test</button></p></form>

        ${
          approved.some((x) => x.definition.kind === "api")
            ? html`<form method="post" action="/console/projects/${p.id}/performance" class="card"><div class="eyebrow">Load-test an API flow</div>
          <label>Flow</label><select name="fromTestCaseId">${approved.filter((x) => x.definition.kind === "api").map((x) => html`<option value="${x.id}">${x.title}</option>`)}</select>
          <div class="grid g4"><div><label>Users</label><input name="virtualUsers" type="number" value="10" min="1" max="200"></div>
          <div><label>Seconds</label><input name="durationSec" type="number" value="20" min="1" max="600"></div>
          <div><label>p95 target (ms)</label><input name="p95Ms" type="number" value="500" min="1"></div>
          <div><label>Max errors (%)</label><input name="errorRatePct" type="number" value="1" min="0" max="100" step="0.1"></div></div>
          <label>Authorization header for the target (not stored)</label><input name="authHeader" type="password" autocomplete="off" placeholder="Bearer ...">
          <p><button>Run load test</button></p></form>`
            : ""
        }
        <form method="post" action="/console/projects/${p.id}/accessibility" class="card"><div class="eyebrow">Check accessibility (WCAG 2.2 AA)</div>
          <label>Pages, one per line</label><textarea name="pages" rows="2" required placeholder="/
/login"></textarea>
          <label>Sign-in steps first (optional, JSON list of browser steps)</label><textarea name="setup" rows="2" placeholder='[{"action":"goto","value":"/login"},{"action":"fill","label":"Username","value":"test-user"}]'></textarea>
          <p><button>Check pages</button></p></form>

        <h2>Defects</h2>${defectTable(defects)}

        <h2>Security</h2>
        ${
          scan
            ? html`<p class="muted">Last scan of <code>${scan.target}</code> at ${scan.createdAt.replace("T", " ").slice(0, 19)} · dependency check: ${scan.summary.dependencyCheck} · <a href="/v1/security-scans/${scan.id}/sarif">SARIF</a></p>
          <table><tr><th>Severity</th><th>Finding</th><th>Where</th><th>Detail</th></tr>${scan.findings
            .slice(0, 100)
            .map(
              (f) =>
                html`<tr><td>${statusBadge(f.severity)}</td><td>${f.title}<div class="muted" style="font-size:13px">${f.help ?? ""}</div></td><td><code>${f.file}${f.line ? `:${f.line}` : ""}</code></td><td><code>${f.detail}</code></td></tr>`,
            )}</table>${scan.findings.length === 0 ? html`<p>No secrets or vulnerable dependencies found.</p>` : ""}`
            : html`<p class="muted">No scans yet. Run <code>qualvane scan</code> in CI or call <code>scan_security</code> from your agent.</p>`
        }

        <form method="post" action="/console/projects/${p.id}/app-security" class="card"><div class="eyebrow">Check the running app's security (safe checks, no attacks)</div>
          <div class="grid g2"><div><label>Test user A authorization (not stored)</label><input name="authHeader" type="password" autocomplete="off" placeholder="Bearer ..."></div>
          <div><label>Test user B authorization, for access-control checks (not stored)</label><input name="otherAuthHeader" type="password" autocomplete="off" placeholder="Bearer ..."></div></div>
          <label>Pages to check</label><input name="pages" value="/">
          <p><button>Run security checks</button></p></form>

        <h2>Test data</h2>
        <p class="muted">Synthetic and reproducible: the same settings and seed always give the same data. No real customer data.</p>
        ${
          dataSets.length
            ? html`<table><tr><th>Name</th><th>Contents</th><th>Seed</th><th></th></tr>${dataSets.map(
                (d) =>
                  html`<tr><td>${d.name}</td><td>${Object.entries(d.counts)
                    .map(([k, v]) => `${v} ${k}`)
                    .join(
                      ", ",
                    )}</td><td>${String((d.spec as { seed?: number }).seed ?? 42)}</td><td>${p.openapi ? html`<form class="inline" method="post" action="/console/projects/${p.id}/mock"><input type="hidden" name="dataSetId" value="${d.id}"><button class="secondary">Serve in a mock</button></form>` : ""}</td></tr>`,
              )}</table>`
            : ""
        }
        <form method="post" action="/console/projects/${p.id}/data-sets" class="card"><div class="eyebrow">New banking data set (customers, accounts, transactions)</div>
          <div class="grid g4"><div><label>Name</label><input name="name" required value="retail-${dataSets.length + 1}"></div>
          <div><label>Customers</label><input name="customers" type="number" value="20" min="1" max="2000"></div>
          <div><label>Accounts each</label><input name="accountsPerCustomer" type="number" value="2" min="1" max="10"></div>
          <div><label>Transactions per account</label><input name="transactionsPerAccount" type="number" value="10" min="0" max="200"></div></div>
          <div class="grid g2"><div><label>Country (optional)</label><input name="country" maxlength="2" placeholder="DE"></div><div><label>Seed</label><input name="seed" type="number" value="42"></div></div>
          <p><button>Create data set</button></p></form>

        <h2>Schedules</h2>
        <p class="muted">Run this project's approved tests on a timetable (cron, UTC). Results, defects and webhooks work as for manual runs.</p>
        ${
          schedules.length
            ? html`<table><tr><th>Name</th><th>When</th><th>Tag</th><th>Next run</th><th>Last run</th><th></th></tr>${schedules.map(
                (s) => html`<tr><td>${s.name}</td><td><code>${s.cron}</code></td><td>${s.tag ?? "all"}</td>
                <td class="muted">${s.enabled ? `${s.nextRunAt.slice(0, 16).replace("T", " ")} UTC` : "paused"}</td>
                <td class="muted">${s.lastRunAt ? s.lastRunAt.slice(0, 16).replace("T", " ") : "-"}</td>
                <td><form class="inline" method="post" action="/console/schedules/${s.id}/run"><button class="secondary">Run now</button></form>
                <form class="inline" method="post" action="/console/schedules/${s.id}/toggle"><button class="secondary">${s.enabled ? "Pause" : "Resume"}</button></form>
                <form class="inline" method="post" action="/console/schedules/${s.id}/delete"><button class="secondary">Delete</button></form></td></tr>`,
              )}</table>`
            : ""
        }
        <form method="post" action="/console/projects/${p.id}/schedules" class="card"><div class="eyebrow">New schedule</div>
          <div class="grid g4"><div><label>Name</label><input name="name" required value="Nightly regression"></div>
          <div><label>Cron (UTC)</label><input name="cron" required value="0 2 * * *"></div>
          <div><label>Only tag (optional)</label><input name="tag" placeholder="smoke"></div>
          <div><label>Authorization header (optional, encrypted)</label><input name="authHeader" type="password" autocomplete="off" placeholder="Bearer ..."></div></div>
          <p class="muted">Examples: <code>0 2 * * *</code> nightly 02:00, <code>*/30 * * * 1-5</code> every 30 minutes on weekdays.</p>
          <p><button>Create schedule</button></p></form>

        <h2 id="integrations">Integrations</h2>
        <p class="muted">Defects are always kept here with full evidence. Connect Jira or GitHub Issues to mirror them both ways; credentials are encrypted.</p>
        ${
          integrations.length
            ? html`<table><tr><th>System</th><th>Settings</th><th>Auto-create issues</th><th></th></tr>${integrations.map((i) => html`<tr><td>${i.system}</td><td><code>${JSON.stringify(i.config)}</code></td><td>${i.autoCreate ? "yes" : "no"}</td><td><form class="inline" method="post" action="/console/projects/${p.id}/integrations/${i.system}/delete"><button class="secondary">Disconnect</button></form></td></tr>`)}</table>
          <p><form class="inline" method="post" action="/console/projects/${p.id}/integrations/pull"><button class="secondary">Pull status from trackers</button></form></p>`
            : ""
        }
        ${integrations.some((i) => i.system === "jira") ? html`<form method="post" action="/console/projects/${p.id}/jira/import" class="card"><label>Import and review Jira stories (JQL)</label><input name="jql" value="project = ${String((integrations.find((i) => i.system === "jira")?.config as { projectKey?: string })?.projectKey ?? "")} AND issuetype = Story AND updated >= -14d"><p><button>Import and review</button></p></form>` : ""}
        <div class="grid g2">
          <form method="post" action="/console/projects/${p.id}/integrations" class="card"><input type="hidden" name="system" value="jira"><div class="eyebrow">Connect Jira Cloud</div>
            <label>Site URL</label><input name="baseUrl" type="url" placeholder="https://acme.atlassian.net" required>
            <label>Account email</label><input name="email" type="email" required>
            <label>API token</label><input name="apiToken" type="password" autocomplete="off" required>
            <label>Project key for bugs</label><input name="projectKey" placeholder="PAY" required>
            <p><button>Connect Jira</button></p></form>
          <form method="post" action="/console/projects/${p.id}/integrations" class="card"><input type="hidden" name="system" value="github"><div class="eyebrow">Connect GitHub Issues</div>
            <label>Owner</label><input name="owner" required><label>Repository</label><input name="repo" required>
            <label>Token (Issues read and write)</label><input name="token" type="password" autocomplete="off" required>
            <p><button>Connect GitHub</button></p></form>
        </div>`,
        c.req.query("m"),
      ),
    );
  });

  app.post("/projects/:id/generate", async (c) => {
    const created = await platform.generateTestCases(c.var.ctx, c.req.param("id"));
    return c.redirect(
      `/console/projects/${c.req.param("id")}?m=${encodeURIComponent(`Generated ${created.length} draft test case(s). Review and approve them below.`)}`,
    );
  });
  app.post("/projects/:id/approve-drafts", async (c) => {
    const drafts = await core.testCases.list(c.var.ctx, { projectId: c.req.param("id"), status: "draft" });
    await core.testCases.setStatusMany(
      c.var.ctx,
      drafts.map((d) => d.id),
      "approved",
    );
    return c.redirect(
      `/console/projects/${c.req.param("id")}?m=${encodeURIComponent(`Approved ${drafts.length} test case(s).`)}`,
    );
  });
  app.post("/projects/:id/integrations", async (c) => {
    const b = await c.req.parseBody();
    const fields = Object.fromEntries(Object.entries(b).filter(([, v]) => typeof v === "string" && v !== ""));
    await platform.trackers.connect(c.var.ctx, c.req.param("id"), fields);
    return c.redirect(
      `/console/projects/${c.req.param("id")}?m=${encodeURIComponent(`Connected ${String(b.system)}.`)}`,
    );
  });
  app.post("/projects/:id/integrations/:system/delete", async (c) => {
    await platform.trackers.disconnect(c.var.ctx, c.req.param("id"), c.req.param("system"));
    return c.redirect(`/console/projects/${c.req.param("id")}`);
  });
  app.post("/projects/:id/integrations/pull", async (c) => {
    const changed = await platform.trackers.pull(c.var.ctx, c.req.param("id"));
    return c.redirect(
      `/console/projects/${c.req.param("id")}?m=${encodeURIComponent(`${changed.length} defect(s) updated from trackers.`)}`,
    );
  });
  app.post("/projects/:id/jira/import", async (c) => {
    const jql = str((await c.req.parseBody()).jql);
    const out = await platform.trackers.importJiraStories(c.var.ctx, c.req.param("id"), jql);
    return c.redirect(
      `/console/projects/${c.req.param("id")}?m=${encodeURIComponent(`Imported and reviewed ${out.length} stor(ies).`)}`,
    );
  });
  app.post("/test-cases/:id/status", async (c) => {
    const status = str((await c.req.parseBody()).status);
    if (status !== "approved" && status !== "rejected") return c.text("bad status", 400);
    const tc = await core.testCases.update(c.var.ctx, c.req.param("id"), { status });
    return c.redirect(`/console/projects/${tc.projectId}`);
  });
  app.post("/projects/:id/ui-tests", async (c) => {
    const b = await c.req.parseBody();
    const r = await platform.generateUiTest(c.var.ctx, c.req.param("id"), {
      intent: str(b.intent),
      startPath: opt(b.startPath),
    });
    const n = (r.testCase.definition as { steps: unknown[] }).steps.length;
    return c.redirect(
      `/console/projects/${c.req.param("id")}?m=${encodeURIComponent(`Recorded "${r.testCase.title}" (${n} steps). Review and approve it below.`)}`,
    );
  });
  app.post("/projects/:id/run", async (c) => {
    const b = await c.req.parseBody();
    const r = await platform.runTests(c.var.ctx, {
      projectId: c.req.param("id"),
      targetUrl: opt(b.targetUrl),
      authHeader: opt(b.authHeader),
    });
    return c.redirect(`/console/runs/${r.run.id}`);
  });

  // ---------------- requirements ----------------
  app.post("/requirements", async (c) => {
    const b = await c.req.parseBody();
    const r = await platform.addRequirement(c.var.ctx, {
      projectId: str(b.projectId),
      title: str(b.title),
      description: str(b.description),
      ...(opt(b.acceptanceCriteria) ? { acceptanceCriteria: str(b.acceptanceCriteria) } : {}),
    });
    await platform.reviewRequirement(c.var.ctx, r.id);
    return c.redirect(`/console/requirements/${r.id}`);
  });
  app.post("/requirements/:id/review", async (c) => {
    await platform.reviewRequirement(c.var.ctx, c.req.param("id"));
    return c.redirect(`/console/requirements/${c.req.param("id")}`);
  });
  app.post("/projects/:id/schedules", async (c) => {
    const b = await c.req.parseBody();
    const s = await platform.schedules.create(c.var.ctx, c.req.param("id"), {
      name: str(b.name),
      cron: str(b.cron),
      ...(opt(b.tag) ? { tag: str(b.tag) } : {}),
      ...(opt(b.authHeader) ? { authHeader: str(b.authHeader) } : {}),
    });
    const msg = `Schedule "${s.name}" created. Next run ${s.nextRunAt.slice(0, 16).replace("T", " ")} UTC.`;
    return c.redirect(`/console/projects/${c.req.param("id")}?m=${encodeURIComponent(msg)}`);
  });
  app.post("/schedules/:id/:action", async (c) => {
    const ctx = c.var.ctx;
    const s = await platform.schedules.get(ctx, c.req.param("id"));
    const action = c.req.param("action");
    let msg = "";
    if (action === "run") {
      await platform.schedules.runNow(ctx, s.id);
      msg = `"${s.name}" queued. Results appear under Runs in a moment.`;
    } else if (action === "toggle") {
      msg = (await platform.schedules.setEnabled(ctx, s.id, !s.enabled)).enabled ? "Resumed." : "Paused.";
    } else if (action === "delete") {
      await platform.schedules.remove(ctx, s.id);
      msg = `Schedule "${s.name}" deleted.`;
    } else return c.notFound();
    return c.redirect(`/console/projects/${s.projectId}?m=${encodeURIComponent(msg)}`);
  });
  app.post("/projects/:id/data-sets", async (c) => {
    const b = await c.req.parseBody();
    const num = (v: unknown) => (opt(v) === undefined ? undefined : Number(v));
    const d = await platform.dataSets.create(c.var.ctx, c.req.param("id"), {
      name: str(b.name),
      spec: {
        kind: "bank",
        customers: num(b.customers) ?? 20,
        accountsPerCustomer: num(b.accountsPerCustomer),
        transactionsPerAccount: num(b.transactionsPerAccount),
        ...(opt(b.country) ? { country: str(b.country).toUpperCase() } : {}),
        seed: num(b.seed),
      },
    });
    const msg = `Data set "${d.name}" created: ${Object.entries(d.counts)
      .map(([k, v]) => `${v} ${k}`)
      .join(", ")}.`;
    return c.redirect(`/console/projects/${c.req.param("id")}?m=${encodeURIComponent(msg)}`);
  });
  app.post("/projects/:id/mock", async (c) => {
    const b = await c.req.parseBody();
    await platform.stopMock(c.var.ctx, c.req.param("id"));
    const m = await platform.startMock(c.var.ctx, c.req.param("id"), {
      stateful: true,
      dataSetId: opt(b.dataSetId),
    });
    const msg = `Stateful mock running at ${m.url} with ${
      Object.entries(m.seeded)
        .map(([k, v]) => `${v} records at ${k}`)
        .join(", ") || "no seeded records"
    }.`;
    return c.redirect(`/console/projects/${c.req.param("id")}?m=${encodeURIComponent(msg)}`);
  });
  app.post("/projects/:id/app-security", async (c) => {
    const b = await c.req.parseBody();
    const s = await platform.security.scanApp(c.var.ctx, c.req.param("id"), {
      authHeader: opt(b.authHeader),
      otherAuthHeader: opt(b.otherAuthHeader),
      pages: str(b.pages)
        .split(/[\s,]+/)
        .filter(Boolean),
    });
    const msg = `Security checks found ${s.summary.total} issue(s): ${s.summary.bySeverity.critical} critical, ${s.summary.bySeverity.high} high. See Security below.`;
    return c.redirect(`/console/projects/${c.req.param("id")}?m=${encodeURIComponent(msg)}`);
  });
  app.post("/projects/:id/performance", async (c) => {
    const b = await c.req.parseBody();
    const num = (v: unknown) => (opt(v) === undefined ? undefined : Number(v));
    const r = await platform.checkPerformance(c.var.ctx, c.req.param("id"), {
      fromTestCaseId: str(b.fromTestCaseId),
      virtualUsers: num(b.virtualUsers),
      durationSec: num(b.durationSec),
      thresholds: { p95Ms: num(b.p95Ms), errorRatePct: num(b.errorRatePct) },
      authHeader: opt(b.authHeader),
    });
    const m = r.metrics;
    const msg = `Load test ${r.status}: ${m.requests} requests (${m.rps}/s), p95 ${m.p95} ms, errors ${m.errorRatePct}%. A draft performance test was added below.`;
    return c.redirect(`/console/projects/${c.req.param("id")}?m=${encodeURIComponent(msg)}`);
  });
  app.post("/projects/:id/accessibility", async (c) => {
    const b = await c.req.parseBody();
    const pages = str(b.pages)
      .split(/\r?\n/)
      .map((x) => x.trim())
      .filter(Boolean);
    const setupText = opt(b.setup);
    let setup: UiStep[] | undefined;
    try {
      setup = setupText ? z.array(UiStep).parse(JSON.parse(setupText)) : undefined;
    } catch {
      return c.redirect(
        `/console/projects/${c.req.param("id")}?m=${encodeURIComponent("Sign-in steps must be a JSON list of browser steps.")}`,
      );
    }
    const r = await platform.checkAccessibility(c.var.ctx, c.req.param("id"), { pages, setup });
    const msg = r.violations.length
      ? `${r.violations.length} accessibility issue type(s) found: ${[...new Set(r.violations.map((v) => `${v.rule} (${v.impact})`))].join(", ")}. A draft accessibility test was added below.`
      : "No WCAG violations found. A draft accessibility test was added below.";
    return c.redirect(`/console/projects/${c.req.param("id")}?m=${encodeURIComponent(msg)}`);
  });
  app.post("/projects/:id/changes", async (c) => {
    const b = await c.req.parseBody();
    const r = await platform.changes.review(c.var.ctx, c.req.param("id"), {
      title: str(b.title),
      diff: str(b.diff),
    });
    return c.redirect(`/console/changes/${r.id}`);
  });
  app.post("/changes/:id/verify", async (c) => {
    const b = await c.req.parseBody();
    const r = await platform.changes.verify(c.var.ctx, c.req.param("id"), { authHeader: opt(b.authHeader) });
    if (r.report) return c.redirect(`/console/runs/${r.report.run.id}`);
    return c.redirect(`/console/changes/${c.req.param("id")}?m=${encodeURIComponent(r.summary)}`);
  });
  app.get("/changes/:id", async (c) => {
    const r = await platform.changes.get(c.var.ctx, c.req.param("id"));
    return c.html(
      page(
        r.title,
        html`<p class="eyebrow">Change review · <a href="/console/projects/${r.projectId}">project</a></p><h1>${r.title}</h1>
        <div class="grid g4">
          <div class="card"><div class="eyebrow">Risk</div><div class="stat">${r.risk}</div>${statusBadge(r.riskLevel === "high" ? "critical" : r.riskLevel === "medium" ? "medium" : "passed")}</div>
          <div class="card"><div class="eyebrow">Findings</div><div class="stat">${r.findings.length}</div></div>
          <div class="card"><div class="eyebrow">Tests to run</div><div class="stat">${r.selection.length}</div></div>
          <div class="card"><div class="eyebrow">Tests to add</div><div class="stat">${r.suggestedTests.length}</div></div>
        </div>
        <p>${r.summary}</p>
        <h2>Findings</h2>
        <table><tr><th>Severity</th><th>Check</th><th>Where</th><th>Finding</th><th>Suggestion</th></tr>
        ${r.findings.map((f) => html`<tr><td>${statusBadge(f.severity)}</td><td>${f.check}</td><td><code>${f.file}${f.line ? `:${f.line}` : ""}</code></td><td>${f.message}</td><td class="muted">${f.suggestion}</td></tr>`)}</table>
        <h2>Files by risk</h2>
        <table><tr><th>Risk</th><th>File</th><th>+/-</th><th>Why</th></tr>
        ${r.files.map((f) => html`<tr><td>${f.risk}</td><td><code>${f.path}</code></td><td>+${f.added} / -${f.removed}</td><td class="muted">${f.reasons.join("; ")}</td></tr>`)}</table>
        <h2>Tests to run</h2>
        <table>${r.selection.map((s) => html`<tr><td>${s.title}</td><td class="muted">${s.reason}</td></tr>`)}</table>
        ${
          r.selection.length
            ? html`<form method="post" action="/console/changes/${r.id}/verify" class="card"><label>Authorization header for the target (not stored)</label><input name="authHeader" type="password" autocomplete="off" placeholder="Bearer ..."><p><button>Run the ${r.selection.length} selected tests</button></p></form>`
            : ""
        }
        <h2>Tests to add</h2>
        <table>${r.suggestedTests.map((s) => html`<tr><td><code>${s.type}</code></td><td>${s.reason}</td></tr>`)}</table>
        <p class="muted">Model: ${r.model}</p>`,
        c.req.query("m"),
      ),
    );
  });

  app.get("/requirements/:id", async (c) => {
    const ctx = c.var.ctx;
    const r = await core.requirements.get(ctx, c.req.param("id"));
    const rv = await core.requirements.latestReview(ctx, r.id);
    const linked = await core.testCases.list(ctx, { projectId: r.projectId, requirementId: r.id });
    return c.html(
      page(
        r.title,
        html`<p class="eyebrow"><a href="/console/projects/${r.projectId}">Project</a> / Requirement</p><h1>${r.title}</h1>
        <div class="grid g2"><div class="card"><div class="eyebrow">As written</div><p style="white-space:pre-wrap">${r.description || html`<span class="muted">(no description)</span>`}</p>
        ${r.acceptanceCriteria ? html`<div class="eyebrow">Acceptance criteria</div><pre>${r.acceptanceCriteria}</pre>` : ""}
        <details><summary>Edit this requirement</summary><form method="post" action="/console/requirements/${r.id}/edit">
          <label>Title</label><input name="title" value="${r.title}" required>
          <label>Description</label><textarea name="description" rows="6">${r.description}</textarea>
          <label>Acceptance criteria</label><textarea name="acceptanceCriteria" rows="6">${r.acceptanceCriteria ?? ""}</textarea>
          <p><button>Save and review again</button></p></form></details>
        ${r.externalKey ? html`<p class="muted" style="font-size:13px">Changes here update the copy in ${BRAND.name}. Copy them to ${r.externalKey} in your tracker too.</p>` : ""}</div>
        <div class="card"><div class="eyebrow">Readiness</div><div class="stat">${rv ? html`${rv.score}<span class="muted" style="font-size:20px">/100</span>` : "-"}</div><p>${rv?.summary ?? ""}</p>
        ${rv && rv.score < 80 ? html`<p><a href="#rewrite">See the proposed rewrite</a> and apply it, or edit the requirement yourself. Both review it again.</p>` : ""}
        <form method="post" action="/console/requirements/${r.id}/review"><button class="secondary">${rv ? "Review again" : "Review"}</button></form>
        ${rv ? html`<p class="muted" style="font-size:13px">Reviewed by ${rv.model === "fake" ? "offline rules" : rv.model} · AI output, a person decides what to accept.</p>` : ""}</div></div>
        ${
          rv
            ? html`<h2>Findings</h2><table><tr><th>Severity</th><th>Check</th><th>Problem</th><th>Suggestion</th></tr>
          ${rv.findings.map((f) => html`<tr><td>${statusBadge(f.severity)}</td><td><code>${f.check}</code></td><td>${f.quote ? html`<q>${f.quote}</q> ` : ""}${f.problem}</td><td>${f.suggestion}</td></tr>`)}</table>
          <h2 id="rewrite">Proposed rewrite</h2>
          <div class="card"><pre style="white-space:pre-wrap">${rv.proposedDescription}</pre>
          <p class="muted" style="font-size:13px">Applying replaces the description and acceptance criteria with this rewrite and the criteria below, then reviews it again. Fill in anything in [brackets] afterwards with Edit.</p>
          <form method="post" action="/console/reviews/${rv.id}/apply"><button>Apply rewrite and review again</button></form></div>
          <h2>Acceptance criteria</h2>
          ${rv.acceptanceCriteria.map((s) => html`<div class="card"><strong>${s.title}</strong><pre>Given ${s.given.join("\n  and ")}\nWhen ${s.when.join("\n  and ")}\nThen ${s.then.join("\n  and ")}</pre></div>`)}
          <form method="post" action="/console/reviews/${rv.id}/accept"><button class="secondary">Create draft tests from these criteria</button></form>`
            : ""
        }
        <h2>Linked tests</h2><table>${linked.map((t) => html`<tr><td>${statusBadge(t.status)}</td><td>${t.title}</td></tr>`)}</table>`,
        c.req.query("m"),
      ),
    );
  });
  const scoreMsg = (prev: number | null, now: number, blanks: boolean) =>
    `${prev === null ? `Score ${now}/100` : `Score ${prev} → ${now}/100`}.${blanks ? " Fill in the [bracketed] blanks with Edit, then it is reviewed again." : ""}`;
  app.post("/reviews/:id/apply", async (c) => {
    const r = await platform.applyRewrite(c.var.ctx, c.req.param("id"));
    const blanks = /\[[^\]\n]{2,60}\]/.test(
      `${r.requirement.description}\n${r.requirement.acceptanceCriteria ?? ""}`,
    );
    return c.redirect(
      `/console/requirements/${r.requirement.id}?m=${encodeURIComponent(`Rewrite applied. ${scoreMsg(r.previousScore, r.review.score, blanks)}`)}`,
    );
  });
  app.post("/requirements/:id/edit", async (c) => {
    const b = await c.req.parseBody();
    const r = await platform.updateRequirement(c.var.ctx, c.req.param("id"), {
      title: str(b.title),
      description: str(b.description),
      acceptanceCriteria: opt(b.acceptanceCriteria) ? str(b.acceptanceCriteria) : null,
    });
    const blanks = /\[[^\]\n]{2,60}\]/.test(
      `${r.requirement.description}\n${r.requirement.acceptanceCriteria ?? ""}`,
    );
    return c.redirect(
      `/console/requirements/${r.requirement.id}?m=${encodeURIComponent(`Saved. ${scoreMsg(r.previousScore, r.review.score, blanks)}`)}`,
    );
  });
  app.post("/reviews/:id/accept", async (c) => {
    const ctx = c.var.ctx;
    const rv = await core.requirements.getReview(ctx, c.req.param("id"));
    const created = await platform.acceptCriteria(ctx, rv.id);
    return c.redirect(
      `/console/requirements/${rv.requirementId}?m=${encodeURIComponent(`Created ${created.length} draft test(s).`)}`,
    );
  });

  // ---------------- runs ----------------
  app.get("/runs/:id", async (c) => {
    const { run, results } = await platform.getRun(c.var.ctx, c.req.param("id"));
    const titles = new Map(
      (await core.testCases.list(c.var.ctx, { projectId: run.projectId })).map(
        (t) => [t.id, t.title] as const,
      ),
    );
    return c.html(
      page(
        `Run ${run.id}`,
        html`<p class="eyebrow"><a href="/console/projects/${run.projectId}">Project</a> / Run</p><h1>Run ${statusBadge(run.status)}</h1>
        <p class="muted"><code>${run.id}</code> against <code>${run.targetUrl}</code> · ${run.trigger} · ${run.startedAt.replace("T", " ").slice(0, 19)}</p>
        <div class="grid g4">${(["total", "passed", "failed", "errored"] as const).map((k) => html`<div class="card"><div class="eyebrow">${k}</div><div class="stat">${run.summary[k]}</div></div>`)}</div>
        ${run.summary.skipped ? html`<p class="flash">Safe mode skipped ${run.summary.skipped} test${run.summary.skipped === 1 ? "" : "s"} that would change data. They are marked below.</p>` : ""}
        <table><tr><th>Result</th><th>Test</th><th>Triage</th><th>Defect</th></tr>
        ${results.map(
          (
            r,
          ) => html`<tr><td>${statusBadge(r.status)}${r.attempts > 1 ? html` <span class="muted">(${r.attempts} tries)</span>` : ""}</td>
          <td>${titles.get(r.testCaseId) ?? r.testCaseId}${r.status === "skipped" ? html`<div class="muted" style="font-size:13px">${(r.logs.at(-1)?.error ?? "").replace(/^SafeMode\w+: /, "Safe mode: ")}</div>` : ""}<details><summary class="muted">steps</summary>${r.logs.map(
            (l) =>
              html`<pre>${l.request.method} ${l.request.url}${l.request.body !== undefined ? `\n${JSON.stringify(l.request.body, null, 2)}` : ""}\n→ ${l.response ? `${l.response.status} (${l.response.durationMs} ms)\n${JSON.stringify(l.response.body, null, 2)?.slice(0, 2000)}` : l.error}\n${l.assertions.map((a) => `${a.ok ? "✓" : "✗"} ${a.name}: expected ${JSON.stringify(a.expected)}, got ${JSON.stringify(a.actual)}`).join("\n")}</pre>`,
          )}</details></td>
          <td>${r.triage ? html`${statusBadge(r.triage.category === "product_defect" ? "failed" : r.triage.category === "flaky" ? "flaky" : "blocked")} <span style="font-size:13px">${r.triage.reason}</span>` : ""}</td>
          <td>${r.defectId ? html`<a href="/console/defects/${r.defectId}">view</a>` : ""}</td></tr>`,
        )}</table>`,
      ),
    );
  });

  // ---------------- defects ----------------
  app.get("/defects", async (c) => {
    const defects = await core.defects.list(c.var.ctx);
    return c.html(
      page(
        "Defects",
        html`<p class="eyebrow">Built-in tracker</p><h1>Defects</h1><p class="muted">Syncs with Jira or GitHub Issues when connected; works on its own when not.</p>
        <div class="grid g7">${STATUSES.map(
          (
            s,
          ) => html`<div class="col"><div class="eyebrow">${s.replace("_", " ")} (${defects.filter((d) => d.status === s).length})</div>
          ${defects.filter((d) => d.status === s).map((d) => html`<div class="card"><a href="/console/defects/${d.key}"><code>${d.key}</code></a> ${statusBadge(d.severity)}<div style="font-size:13px">${d.title.slice(0, 120)}</div></div>`)}</div>`,
        )}</div>`,
      ),
    );
  });
  app.get("/defects/:id", async (c) => {
    const ctx = c.var.ctx;
    const d = await core.defects.get(ctx, c.req.param("id"));
    const comments = await core.defects.comments(ctx, d.id);
    const next = DEFECT_TRANSITIONS[d.status];
    return c.html(
      page(
        d.key,
        html`<p class="eyebrow"><a href="/console/defects">Defects</a> / ${d.key}</p><h1>${d.title}</h1>
        <p>${statusBadge(d.status)} ${statusBadge(d.severity)} <span class="muted">${d.occurrences} occurrence(s) · owner ${d.owner ?? "unassigned"} · <a href="/console/projects/${d.projectId}">project</a></span></p>
        ${d.externalLinks.map((l) => html`<p>Linked: <a href="${l.url.startsWith("https://") ? l.url : "#"}">${l.system} ${l.key}</a></p>`)}
        <div class="grid g2"><div class="card"><div class="eyebrow">Steps to reproduce</div><ol>${d.stepsToReproduce.map((s) => html`<li><code style="font-size:13px">${s.replace(/^\d+\.\s*/, "")}</code></li>`)}</ol>
        <div class="eyebrow">Expected</div><p>${d.expected}</p><div class="eyebrow">Actual</div><p>${d.actual}</p></div>
        <div class="card"><div class="eyebrow">Actions</div>
          <form method="post" action="/console/defects/${d.id}/verify"><label>Authorization header for the target (not stored)</label><input name="authHeader" type="password" autocomplete="off"><p><button>Re-run linked tests and verify fix</button></p></form>
          <form method="post" action="/console/defects/${d.id}/move"><label>Move to</label><select name="status">${next.map((s) => html`<option>${s}</option>`)}</select><label>Note</label><input name="note"><p><button class="secondary">Update status</button></p></form>
        </div></div>
        <h2>Comments</h2>${comments.map((m) => html`<div class="card"><div class="muted" style="font-size:13px">${m.author} · ${m.createdAt.replace("T", " ").slice(0, 19)}</div>${m.body}</div>`)}
        <form method="post" action="/console/defects/${d.id}/comment"><textarea name="body" rows="2" required></textarea><p><button class="secondary">Comment</button></p></form>
        <h2>Evidence</h2><details><summary>Masked request/response logs</summary><pre>${JSON.stringify(d.evidence, null, 2).slice(0, 20000)}</pre></details>`,
        c.req.query("m"),
      ),
    );
  });
  app.post("/defects/:id/move", async (c) => {
    const b = await c.req.parseBody();
    const d = await core.defects.transition(
      c.var.ctx,
      c.req.param("id"),
      str(b.status) as DefectStatus,
      opt(b.note),
    );
    return c.redirect(`/console/defects/${d.key}`);
  });
  app.post("/defects/:id/comment", async (c) => {
    const b = await c.req.parseBody();
    const d = await core.defects.get(c.var.ctx, c.req.param("id"));
    await core.defects.comment(c.var.ctx, d.id, str(b.body));
    return c.redirect(`/console/defects/${d.key}`);
  });
  app.post("/defects/:id/verify", async (c) => {
    const b = await c.req.parseBody();
    const v = await platform.verifyDefect(c.var.ctx, c.req.param("id"), { authHeader: opt(b.authHeader) });
    return c.redirect(
      `/console/defects/${v.defect.key}?m=${encodeURIComponent(v.passed ? "Fix verified: linked tests pass." : "Still failing: see the new run.")}`,
    );
  });

  // ---------------- evidence ----------------
  app.get("/evidence", async (c) => {
    const ctx = c.var.ctx;
    const [chain, records] = await Promise.all([core.evidence.verify(ctx), core.evidence.list(ctx)]);
    return c.html(
      page(
        "Audit trail",
        html`<p class="eyebrow">Evidence</p><h1>Audit trail</h1>
        <div class="card">${chain.valid ? statusBadge("passed") : statusBadge("failed")} ${chain.valid ? `Intact: ${chain.count} signed, hash-chained records.` : `Broken at record ${chain.brokenAt?.seq}: ${chain.brokenAt?.reason}`} <span class="muted">Head <code>${chain.headHash.slice(0, 16)}</code></span></div>
        <table><tr><th>#</th><th>When</th><th>Event</th><th>Subject</th><th>Actor</th><th>Hash</th></tr>
        ${records
          .slice(-200)
          .reverse()
          .map(
            (r) =>
              html`<tr><td>${r.seq}</td><td class="muted">${r.createdAt.replace("T", " ").slice(0, 19)}</td><td><code>${r.kind}</code></td><td><code>${r.subjectId}</code></td><td>${r.actor}</td><td><code>${r.hash.slice(0, 12)}</code></td></tr>`,
          )}</table>`,
      ),
    );
  });

  return app;
}

function defectTable(defects: Awaited<ReturnType<Platform["core"]["defects"]["list"]>>): Raw {
  if (!defects.length) return raw(`<p class="muted">No defects. ${esc("")}</p>`);
  return html`<table><tr><th>Key</th><th>Status</th><th>Severity</th><th>Title</th><th>Seen</th></tr>
  ${defects.map((d) => html`<tr><td><a href="/console/defects/${d.key}"><code>${d.key}</code></a></td><td>${statusBadge(d.status)}</td><td>${statusBadge(d.severity)}</td><td>${d.title}</td><td>${d.occurrences}×</td></tr>`)}</table>`;
}
