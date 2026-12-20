import type { Project, Requirement, Run, TestCase } from "@qualvane/core";
import { html, type Raw } from "./html.js";

export interface SetupState {
  project: Project;
  requirements: Requirement[];
  cases: TestCase[];
  runs: Run[];
  trackers: number;
  repos: number;
  offlineAi: boolean;
}

interface Step {
  title: string;
  done: boolean;
  /** Shown while the step is open: what to do and where. */
  how: Raw;
  /** Shown once done. */
  status?: string;
  optional?: boolean;
}

/** The ordered setup steps for a project, with what is done and what to do next. */
export function setupSteps(s: SetupState): Step[] {
  const id = s.project.id;
  const reviewed = s.requirements.filter((r) => r.latestScore !== null);
  const weak = reviewed.filter((r) => (r.latestScore ?? 0) < 80);
  const approved = s.cases.filter((c) => c.status === "approved" && c.definition.kind !== "manual");
  const drafts = s.cases.filter((c) => c.status === "draft");
  return [
    {
      title: "Tell us where the app runs",
      done: !!s.project.baseUrl,
      status: s.project.baseUrl ? `Testing ${s.project.baseUrl}` : "",
      how: html`Open <a href="#settings">Project settings</a> and enter the address you open the app at, for example <code>http://localhost:8081</code>.`,
    },
    {
      title: "Protect real data",
      done: s.project.safeMode,
      optional: true,
      status: s.project.safeMode ? "Safe mode is on: tests only view pages, read data and sign in." : "",
      how: html`If this app is connected to real data, <a href="#safe-mode">turn safe mode on</a> so no test can create, change or delete anything.`,
    },
    {
      title: "Add what the app should do",
      done: s.requirements.length > 0,
      status: `${s.requirements.length} requirement${s.requirements.length === 1 ? "" : "s"}`,
      how: html`Type a user story in <a href="#requirements">Requirements</a>, or bring many at once from a file, Azure DevOps, Linear or Confluence on the <a href="/console/projects/${id}/learn">Learn page</a>. Jira works too under <a href="#integrations">Integrations</a>.`,
    },
    {
      title: "Improve the stories",
      done: s.requirements.length > 0 && reviewed.length === s.requirements.length && weak.length === 0,
      status: "Every requirement scores 80 or more.",
      how:
        s.requirements.length === 0
          ? html`Each requirement you add gets a readiness score and suggestions.`
          : html`${weak.length || s.requirements.length - reviewed.length} requirement${(weak.length || s.requirements.length - reviewed.length) === 1 ? "" : "s"} below 80. Open one in <a href="#requirements">Requirements</a>, click <strong>Apply rewrite and review again</strong> or edit it, and fill in any [bracketed] blanks.`,
    },
    {
      title: "Create tests",
      done: s.cases.length > 0,
      status: `${s.cases.length} test${s.cases.length === 1 ? "" : "s"}`,
      how: html`Pick any: on a requirement click <strong>Create draft tests from these criteria</strong>; describe a check in <a href="#ui-test">Write a browser test with AI</a> (for example "sign in as test@example.com and check the listings page shows"); ${s.project.openapi ? html`<a href="#tests">generate API tests from the spec</a>; ` : ""}or import tests you already have on the <a href="/console/projects/${id}/learn">Learn page</a>.`,
    },
    {
      title: "Approve the tests you want to run",
      done: approved.length > 0,
      status: `${approved.length} approved`,
      how: html`New tests start as drafts so a person checks them first. ${drafts.length ? html`${drafts.length} waiting in <a href="#tests">Test cases</a>: click Approve on each, or Approve all.` : html`Approve them in <a href="#tests">Test cases</a>.`}`,
    },
    {
      title: "Run them",
      done: s.runs.length > 0,
      status: s.runs[0] ? `Last run: ${s.runs[0].summary.passed}/${s.runs[0].summary.total} passed` : "",
      how: html`Click <strong>Run approved automated tests</strong> in <a href="#run">Run tests</a>. Failures are triaged and real bugs become defects.`,
    },
    {
      title: "Send bugs to your tracker",
      done: s.trackers > 0,
      optional: true,
      status: "Connected",
      how: html`Connect Jira or GitHub Issues in <a href="#integrations">Integrations</a> so defects are filed for you.`,
    },
    {
      title: "Let it learn your code",
      done: s.repos > 0,
      optional: true,
      status: `${s.repos} repositor${s.repos === 1 ? "y" : "ies"} learned`,
      how: html`Point it at your repository on the <a href="/console/projects/${id}/learn">Learn page</a> so reviews know the real rules and endpoints.`,
    },
    ...(s.offlineAi
      ? [
          {
            title: "Turn on full AI",
            done: false,
            optional: true,
            how: html`AI features use built-in offline rules right now. Add <code>ANTHROPIC_API_KEY</code> to the <code>.env</code> file and restart for AI-written reviews and browser tests.`,
          },
        ]
      : []),
  ];
}

/** The setup guide card at the top of a project page. Collapses once the required steps are done. */
export function setupGuide(s: SetupState): Raw {
  const steps = setupSteps(s);
  const required = steps.filter((x) => !x.optional);
  const doneCount = required.filter((x) => x.done).length;
  const next = steps.find((x) => !x.done && !x.optional);
  const list = html`<ol class="setup">${steps.map(
    (x) =>
      html`<li class="${x.done ? "done" : x === next ? "next" : ""}"><span class="tick" aria-hidden="true">${x.done ? "✓" : "○"}</span><div><strong>${x.title}</strong>${x.optional ? html` <span class="muted">(optional)</span>` : ""}
      <div class="muted" style="font-size:14px">${x.done ? (x.status ?? "Done") : x.how}</div></div></li>`,
  )}</ol>`;
  const style = html`<style>.setup{list-style:none;padding:0;margin:8px 0 0}.setup li{display:flex;gap:12px;padding:8px 0;border-top:1px solid var(--line)}.setup li:first-child{border-top:0}.setup .tick{width:20px;flex:none;font-weight:600;color:var(--muted)}.setup li.done .tick{color:var(--pass)}.setup li.next{background:var(--mist);border-radius:8px;padding:8px}.setup li.next .tick{color:var(--teal)}</style>`;
  if (!next)
    return html`${style}<details class="card" id="setup"><summary><strong>Setup complete</strong> <span class="muted">(${doneCount}/${required.length} steps)</span></summary>${list}</details>`;
  return html`${style}<div class="card" id="setup"><div class="eyebrow">Set up this project · ${doneCount} of ${required.length} done</div>
    <p style="margin:4px 0 0"><strong>Next:</strong> ${next.title}</p>${list}</div>`;
}
