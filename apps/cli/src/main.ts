#!/usr/bin/env -S npx tsx
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, join, relative } from "node:path";
import { BRAND, type TestCase } from "@qualvane/core";
import { isIndexable } from "@qualvane/knowledge";
import { exportTests } from "@qualvane/runner";
import { scanDependencies, scanSecrets, toSarif } from "@qualvane/scanners";
import { Command } from "commander";
import { ApiClient } from "./client.js";

const program = new Command(BRAND.cliName).description(`${BRAND.name}: ${BRAND.tagline}`);
program
  .option("--url <url>", "API URL", process.env.QUALVANE_URL ?? "http://localhost:4000")
  .option("--key <key>", "API key (or QUALVANE_API_KEY)", process.env.QUALVANE_API_KEY)
  .option("--json", "print raw JSON");

const api = () => {
  const o = program.opts<{ url: string; key?: string }>();
  if (!o.key) throw new Error("Set QUALVANE_API_KEY or pass --key");
  return new ApiClient(o.url, o.key);
};
const out = (v: unknown, pretty?: () => void) => {
  if (program.opts().json || !pretty) console.log(JSON.stringify(v, null, 2));
  else pretty();
};

const projects = program.command("projects").description("manage projects");
projects.command("list").action(async () => {
  const ps = await api().call<{ id: string; name: string; baseUrl: string | null }[]>("GET", "/v1/projects");
  out(ps, () => console.table(ps.map((p) => ({ id: p.id, name: p.name, baseUrl: p.baseUrl }))));
});
projects
  .command("create <name>")
  .option("--base-url <url>")
  .option("--openapi <file>", "OpenAPI spec file (YAML or JSON)")
  .action(async (name: string, o: { baseUrl?: string; openapi?: string }) => {
    const p = await api().call("POST", "/v1/projects", {
      name,
      ...(o.baseUrl ? { baseUrl: o.baseUrl } : {}),
      ...(o.openapi ? { openapi: readFileSync(o.openapi, "utf8") } : {}),
    });
    out(p, () => console.log(`Created ${p.id}`));
  });
projects.command("import-openapi <projectId> <file>").action(async (id: string, file: string) => {
  out(await api().call("POST", `/v1/projects/${id}/openapi`, undefined, readFileSync(file, "utf8")));
});

const req = program.command("req").description("requirements");
req
  .command("add <projectId> <title>")
  .option("-d, --description <text>", "", "")
  .option("-a, --acceptance <text>")
  .action(async (projectId: string, title: string, o: { description: string; acceptance?: string }) => {
    const r = await api().call("POST", "/v1/requirements", {
      projectId,
      title,
      description: o.description,
      ...(o.acceptance ? { acceptanceCriteria: o.acceptance } : {}),
    });
    out(r, () => console.log(`Added ${r.id}`));
  });
req.command("review <requirementId>").action(async (id: string) => {
  const r = await api().call("POST", `/v1/requirements/${id}/review`);
  out(r, () => {
    console.log(`Score ${r.score}/100: ${r.summary}\n`);
    for (const f of r.findings)
      console.log(`- [${f.severity}] ${f.check}: ${f.problem}\n    -> ${f.suggestion}`);
    console.log(
      `\nProposed rewrite:\n${r.proposedDescription}\n\nReview id: ${r.id} (accept criteria: ${BRAND.cliName} req accept ${r.id})`,
    );
  });
});
req.command("accept <reviewId>").action(async (id: string) => {
  const cs = await api().call<{ id: string; title: string }[]>("POST", `/v1/reviews/${id}/accept`, {});
  out(cs, () => console.log(`Created ${cs.length} draft case(s)`));
});

const cases = program.command("cases").description("test cases");
cases.command("generate <projectId>").action(async (id: string) => {
  const cs = await api().call<{ id: string; title: string }[]>(
    "POST",
    `/v1/projects/${id}/test-cases/generate`,
    {},
  );
  out(cs, () => console.log(`Generated ${cs.length} draft case(s)`));
});
cases
  .command("list <projectId>")
  .option("--status <status>")
  .action(async (id: string, o: { status?: string }) => {
    const cs = await api().call<TestCase[]>(
      "GET",
      `/v1/projects/${id}/test-cases${o.status ? `?status=${o.status}` : ""}`,
    );
    out(cs, () =>
      console.table(cs.map((c) => ({ id: c.id, status: c.status, priority: c.priority, title: c.title }))),
    );
  });
cases
  .command("approve <projectId>")
  .option("--all-drafts", "approve every draft case of the project")
  .argument("[ids...]")
  .action(async (projectId: string, ids: string[], o: { allDrafts?: boolean }) => {
    let toApprove = ids;
    if (o.allDrafts) {
      const cs = await api().call<TestCase[]>("GET", `/v1/projects/${projectId}/test-cases?status=draft`);
      toApprove = cs.map((c) => c.id);
    }
    if (!toApprove.length) return console.log("Nothing to approve");
    const r = await api().call<unknown[]>("POST", "/v1/test-cases/approve", { ids: toApprove });
    out(r, () => console.log(`Approved ${r.length} case(s)`));
  });
cases.command("export <projectId> <outDir>").action(async (id: string, dir: string) => {
  const cs = await api().call<TestCase[]>("GET", `/v1/projects/${id}/test-cases?status=approved&type=api`);
  const files = exportTests(cs, dir);
  console.log(
    `Wrote ${files.length} files. Run: BASE_URL=<url> AUTH_HEADER='Bearer <token>' node --test ${dir}/*.test.mjs`,
  );
});

const runOpts = (c: Command) =>
  c
    .option("--target <url>", "system under test URL")
    .option("--auth <header>", "Authorization header for the target")
    .option("--tag <tag>");

runOpts(program.command("run <projectId>").description("run approved tests")).action(
  async (id: string, o: { target?: string; auth?: string; tag?: string }) => {
    const r = await api().call("POST", `/v1/projects/${id}/runs`, {
      targetUrl: o.target,
      authHeader: o.auth,
      tag: o.tag,
    });
    out(r, () => {
      const s = r.run.summary;
      console.log(`Run ${r.run.id}: ${r.run.status.toUpperCase()} (${s.passed}/${s.total} passed)`);
      for (const d of r.defects)
        console.log(
          `  ${d.created ? "NEW" : "again"} ${d.defect.key} [${d.defect.severity}] ${d.defect.title}`,
        );
    });
    if (r.run.status !== "passed") process.exitCode = 1;
  },
);
runOpts(
  program.command("verify <projectId>").description("verify a change: one verdict for CI or an agent"),
).action(async (id: string, o: { target?: string; auth?: string; tag?: string }) => {
  const v = await api().call("POST", `/v1/projects/${id}/verify-change`, {
    targetUrl: o.target,
    authHeader: o.auth,
    tag: o.tag,
  });
  out(v, () => console.log(`${v.verdict.toUpperCase()}: ${v.summary}`));
  if (v.verdict !== "pass") process.exitCode = 1;
});

const defects = program.command("defects").description("built-in defect tracker");
defects
  .command("list")
  .option("--status <status>")
  .action(async (o: { status?: string }) => {
    const ds = await api().call<{ key: string; status: string; severity: string; title: string }[]>(
      "GET",
      `/v1/defects${o.status ? `?status=${o.status}` : ""}`,
    );
    out(ds, () =>
      console.table(
        ds.map((d) => ({ key: d.key, status: d.status, severity: d.severity, title: d.title.slice(0, 80) })),
      ),
    );
  });
defects.command("show <key>").action(async (k: string) => out(await api().call("GET", `/v1/defects/${k}`)));
defects
  .command("move <key> <status>")
  .option("-n, --note <text>")
  .action(async (k: string, status: string, o: { note?: string }) => {
    const d = await api().call("PATCH", `/v1/defects/${k}`, { status, note: o.note });
    out(d, () => console.log(`${d.key} is now ${d.status}`));
  });
runOpts(defects.command("verify <key>")).action(async (k: string, o: { target?: string; auth?: string }) => {
  const v = await api().call("POST", `/v1/defects/${k}/verify`, { targetUrl: o.target, authHeader: o.auth });
  out(v, () =>
    console.log(`${v.defect.key}: ${v.passed ? "fix verified" : "still failing"}, status ${v.defect.status}`),
  );
});

program
  .command("data <entity>")
  .description("generate synthetic test data (customer, account, transaction, loan, policy)")
  .option("-n, --count <n>", "", "5")
  .option("--seed <n>")
  .action(async (entity: string, o: { count: string; seed?: string }) => {
    out(
      await api().call("POST", "/v1/test-data", {
        entity,
        count: Number(o.count),
        ...(o.seed ? { seed: Number(o.seed) } : {}),
      }),
    );
  });

program
  .command("evidence")
  .description("verify the audit trail")
  .action(async () => {
    const v = await api().call("GET", "/v1/evidence/verify");
    out(v, () =>
      console.log(
        v.valid
          ? `Audit trail intact (${v.count} records)`
          : `BROKEN at #${v.brokenAt.seq}: ${v.brokenAt.reason}`,
      ),
    );
  });

program
  .command("review-diff <projectId>")
  .description("review a code change: pipe `git diff` in, or pass --base to diff against a branch")
  .option("--base <ref>", "diff HEAD against this ref (e.g. origin/main)")
  .option("--title <title>", "change title", "Local change")
  .option("--markdown", "print a Markdown report (for PR comments / CI summaries)")
  .option("--fail-on <level>", "exit 1 when risk is at or above this level (high|medium|none)", "none")
  .option("--repo <name>", "repo this diff belongs to; adds cross-repo integration findings")
  .action(
    async (
      id: string,
      o: { base?: string; title: string; markdown?: boolean; failOn: string; repo?: string },
    ) => {
      const diff = o.base
        ? execFileSync("git", ["diff", "--no-color", `${o.base}...HEAD`], {
            encoding: "utf8",
            maxBuffer: 50_000_000,
          })
        : readFileSync(0, "utf8");
      const r = await api().call("POST", `/v1/projects/${id}/change-reviews`, {
        title: o.title,
        diff,
        ...(o.repo ? { repo: o.repo } : {}),
      });
      if (o.markdown) console.log(await api().call("GET", `/v1/change-reviews/${r.id}?format=markdown`));
      else
        out(r, () => {
          console.log(`${r.riskLevel.toUpperCase()} risk (${r.risk}/100): ${r.summary}`);
          for (const f of r.findings)
            console.log(`  ${f.severity.padEnd(8)} ${f.file}${f.line ? `:${f.line}` : ""}  ${f.message}`);
          if (r.selection.length) console.log(`Tests to run: ${r.selection.length} (review id ${r.id})`);
        });
      const levels = ["low", "medium", "high"];
      if (o.failOn !== "none" && levels.indexOf(r.riskLevel) >= levels.indexOf(o.failOn))
        process.exitCode = 1;
    },
  );

program
  .command("app-security <projectId>")
  .description(
    "safe security checks of the running app (headers, CORS, auth on every operation, IDOR with two users)",
  )
  .option("--auth <header>", "Authorization header of test user A")
  .option("--other-auth <header>", "Authorization header of test user B")
  .option("--page <path...>", "HTML pages to check", ["/"])
  .action(async (id: string, o: { auth?: string; otherAuth?: string; page: string[] }) => {
    const s = await api().call("POST", `/v1/projects/${id}/app-security-checks`, {
      pages: o.page,
      ...(o.auth ? { authHeader: o.auth } : {}),
      ...(o.otherAuth ? { otherAuthHeader: o.otherAuth } : {}),
    });
    out(s, () => {
      if (!s.findings.length) console.log("No findings.");
      for (const f of s.findings)
        console.log(`${f.severity.toUpperCase().padEnd(8)} ${f.file}  ${f.title} [${f.detail}]`);
    });
    if (s.findings.some((f: { severity: string }) => f.severity === "critical" || f.severity === "high"))
      process.exitCode = 1;
  });

program
  .command("perf <projectId> <testCaseId>")
  .description("load-test the flow of an API test case and save a draft performance test")
  .option("--users <n>", "virtual users", "10")
  .option("--duration <sec>", "seconds", "30")
  .option("--p95 <ms>", "p95 latency target", "500")
  .option("--errors <pct>", "max error rate %", "1")
  .option("--auth <header>", "Authorization header for the target")
  .action(
    async (
      id: string,
      tcId: string,
      o: { users: string; duration: string; p95: string; errors: string; auth?: string },
    ) => {
      const r = await api().call("POST", `/v1/projects/${id}/performance`, {
        fromTestCaseId: tcId,
        virtualUsers: Number(o.users),
        durationSec: Number(o.duration),
        thresholds: { p95Ms: Number(o.p95), errorRatePct: Number(o.errors) },
        ...(o.auth ? { authHeader: o.auth } : {}),
      });
      out(r, () => {
        const m = r.metrics;
        console.log(
          `${r.status.toUpperCase()}: ${m.requests} requests in ${m.durationSec}s (${m.rps}/s), p50 ${m.p50} ms, p95 ${m.p95} ms, p99 ${m.p99} ms, errors ${m.errorRatePct}%`,
        );
        for (const s of m.steps)
          console.log(
            `  ${s.step}: p95 ${s.p95} ms, ${s.errors} errors${s.topError ? ` (${s.topError})` : ""}`,
          );
      });
      if (r.status !== "passed") process.exitCode = 1;
    },
  );

program
  .command("a11y <projectId> <pages...>")
  .description("check pages for WCAG 2.2 AA barriers (axe-core) and save a draft accessibility test")
  .option("--setup <file>", "JSON file with browser steps to run first (e.g. sign in)")
  .option("--fail-on <impact>", "minor|moderate|serious|critical", "serious")
  .action(async (id: string, pages: string[], o: { setup?: string; failOn: string }) => {
    const r = await api().call("POST", `/v1/projects/${id}/accessibility`, {
      pages,
      failOn: o.failOn,
      ...(o.setup ? { setup: JSON.parse(readFileSync(o.setup, "utf8")) } : {}),
    });
    out(r, () => {
      if (!r.violations.length) console.log("No WCAG violations found.");
      for (const v of r.violations)
        console.log(`${v.impact.padEnd(9)} ${v.page}  ${v.rule}: ${v.help} (${v.targets.length})`);
    });
    if (r.status !== "passed") process.exitCode = 1;
  });

program
  .command("ui-test <projectId> <intent>")
  .description("let the AI agent explore the app in a browser and record a draft UI test")
  .option("--start <path>", "page to start on", "/")
  .option("--target <url>", "app URL (defaults to the project base URL)")
  .action(async (id: string, intent: string, o: { start: string; target?: string }) => {
    const r = await api().call("POST", `/v1/projects/${id}/ui-tests`, {
      intent,
      startPath: o.start,
      ...(o.target ? { targetUrl: o.target } : {}),
    });
    out(r, () => {
      console.log(`Draft test ${r.testCase.id}: ${r.testCase.title}${r.complete ? "" : " (smoke only)"}`);
      for (const s of r.testCase.definition.steps) console.log(`  - ${JSON.stringify(s)}`);
    });
  });

program
  .command("scan [dir]")
  .description("scan a working tree for leaked secrets and vulnerable dependencies (runs locally)")
  .option("--sarif <file>", "write SARIF 2.1.0 for GitHub code scanning")
  .option("--no-deps", "skip the OSV.dev dependency check")
  .option("--fail-on <severity>", "exit 1 at or above this severity (critical|high|medium|low|none)", "high")
  .action(async (dir: string | undefined, o: { sarif?: string; deps: boolean; failOn: string }) => {
    const root = dir ?? ".";
    const findings = scanSecrets(root);
    if (o.deps) findings.push(...(await scanDependencies(root)));
    if (o.sarif) writeFileSync(o.sarif, JSON.stringify(toSarif(findings), null, 2));
    out(findings, () => {
      if (findings.length === 0) console.log("No secrets or vulnerable dependencies found.");
      for (const f of findings)
        console.log(
          `${f.severity.toUpperCase().padEnd(8)} ${f.file}${f.line ? `:${f.line}` : ""}  ${f.title}  [${f.detail}]`,
        );
    });
    const order = ["critical", "high", "medium", "low"];
    const limit = order.indexOf(o.failOn);
    if (limit >= 0 && findings.some((f) => order.indexOf(f.severity) <= limit)) process.exitCode = 1;
  });

// ---------------- knowledge ----------------

/** Reads a file for upload: text as-is, Office files as base64. */
function upload(file: string): { filename: string; text?: string; contentBase64?: string } {
  const buf = readFileSync(file);
  return /\.(xlsx|docx)$/i.test(file)
    ? { filename: basename(file), contentBase64: buf.toString("base64") }
    : { filename: basename(file), text: buf.toString("utf8") };
}

function walk(dir: string, root = dir, acc: { path: string; content: string }[] = []) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const rel = relative(root, full).replaceAll("\\", "/");
    const st = statSync(full);
    if (st.isDirectory()) {
      if (isIndexable(`${rel}/x.ts`)) walk(full, root, acc);
    } else if (isIndexable(rel, st.size)) acc.push({ path: rel, content: readFileSync(full, "utf8") });
  }
  return acc;
}

program
  .command("import-stories <projectId> <file>")
  .description(
    "import stories from a CSV/XLSX export or a requirements document (.docx, .md, .txt, .html, .feature)",
  )
  .option("--review", "score each imported story")
  .action(async (id: string, file: string, o: { review?: boolean }) => {
    const r = await api().call("POST", `/v1/projects/${id}/stories/import`, {
      ...upload(file),
      review: !!o.review,
    });
    out(r, () => {
      console.log(`Imported ${r.created.length} stories, skipped ${r.skipped.length} already present.`);
      for (const c of r.created)
        console.log(`  ${c.externalKey ?? c.id}  ${c.title}${c.score !== null ? `  (${c.score}/100)` : ""}`);
    });
  });

program
  .command("learn <projectId> <dir>")
  .description(
    "teach the platform a repository: endpoints, calls, models, events, rules and tests (only facts are sent upstream after local filtering)",
  )
  .option("--repo <name>", "repository name (default: folder name)")
  .action(async (id: string, dir: string, o: { repo?: string }) => {
    const name = o.repo ?? basename(dir.replace(/\/$/, "")) ?? "repo";
    const files = walk(dir);
    const repo = await api().call("POST", `/v1/projects/${id}/repos`, { name });
    const s = await api().call("POST", `/v1/repos/${repo.id}/index`, { files });
    out(s, () => {
      const t = s.stats;
      console.log(
        `${name}: ${t.files} files, ${Object.keys(t.languages).join(", ")}${t.frameworks.length ? ` (${t.frameworks.join(", ")})` : ""}`,
      );
      console.log(
        `  ${t.endpoints} endpoints (${t.untestedEndpoints} without tests), ${t.calls} outbound calls, ${t.entities} data models, ${t.topics} events, ${t.rules} rules, ${t.tests} tests`,
      );
    });
  });

program
  .command("impact <projectId> <repo>")
  .description(
    "which other repos a change affects and whether integration tests are needed (pipe git diff, or --base)",
  )
  .option("--base <ref>", "diff HEAD against this ref")
  .action(async (id: string, repo: string, o: { base?: string }) => {
    const diff = o.base
      ? execFileSync("git", ["diff", "--no-color", `${o.base}...HEAD`], {
          encoding: "utf8",
          maxBuffer: 50_000_000,
        })
      : readFileSync(0, "utf8");
    const r = await api().call<{ level: string; otherRepo: string; reason: string; suggestedTest: string }[]>(
      "POST",
      `/v1/projects/${id}/integration-impact`,
      { repo, diff },
    );
    out(r, () => {
      if (!r.length) console.log("No other repo is affected.");
      for (const i of r)
        console.log(`${i.level.toUpperCase()} ${i.otherRepo}: ${i.reason}\n  -> ${i.suggestedTest}`);
    });
  });

program
  .command("import-tests <projectId> <files...>")
  .description(
    "migrate tests: Postman .json, Playwright/Cypress/Selenium code, .feature, TestRail/Xray/Excel exports",
  )
  .option("--approve", "approve converted tests right away (unconvertible ones stay drafts)")
  .action(async (id: string, files: string[], o: { approve?: boolean }) => {
    const r = await api().call("POST", `/v1/projects/${id}/tests/import`, {
      files: files.map(upload),
      approve: !!o.approve,
    });
    out(r, () => {
      console.log(
        `Imported ${r.imported} tests (${Object.entries(r.byFormat)
          .map(([k, v]) => `${k} ${v}`)
          .join(
            ", ",
          )}); ${r.duplicates.length} duplicates skipped; ${r.linkedToStories} linked to stories; ${r.needsReview} need review.`,
      );
      for (const e of r.errors) console.log(`  could not read ${e.file}: ${e.error}`);
    });
  });

program.parseAsync().catch((e: Error) => {
  console.error(e.message);
  process.exit(1);
});
