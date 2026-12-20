/**
 * End-to-end demo of the phase-1 MVP (docs/MVP_SCOPE.md §3). Runs offline with deterministic agents,
 * or with real Claude output when ANTHROPIC_API_KEY is set.
 *   pnpm demo
 */
import { execFile } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { createOfflineLLM } from "@qualvane/agents";
import { BRAND, llmFromEnv, type OrgContext } from "@qualvane/core";
import { DEMO_TOKEN, demoBankOpenApi, startDemoBank } from "@qualvane/demo-bank";
import { Platform } from "@qualvane/platform";

const h = (s: string) => console.log(`\n\x1b[1m== ${s}\x1b[0m`);
const auth = `Bearer ${DEMO_TOKEN}`;

const platform = await Platform.create({ evidenceSigningKey: "demo", llm: llmFromEnv(createOfflineLLM()) });
const bank = await startDemoBank({ bugs: { negativeTransfer: true } });
try {
  console.log(`${BRAND.name} demo (agents: ${platform.llm.isFake ? "offline/deterministic" : "Claude"})`);
  const org = await platform.core.orgs.createOrg("Acme Bank");
  const ctx: OrgContext = { orgId: org.id, actor: "user:qa-lead", scopes: ["admin"] };

  h("1. Onboard the app");
  const project = await platform.createProject(ctx, {
    name: "Demo Bank",
    baseUrl: bank.url,
    openapi: demoBankOpenApi,
  });
  console.log(`Project ${project.name} at ${bank.url} (seeded bug: negative transfers accepted)`);

  h("2. Review a vague story before coding");
  const req = await platform.addRequirement(ctx, {
    projectId: project.id,
    title: "As a customer I can transfer money between my accounts",
    description: "Transfers should be fast and easy.",
  });
  const review = await platform.reviewRequirement(ctx, req.id);
  console.log(`Score ${review.score}/100: ${review.summary}`);
  for (const f of review.findings.slice(0, 6)) console.log(`  - [${f.severity}] ${f.check}: ${f.problem}`);
  if (review.findings.length > 6) console.log(`  ... and ${review.findings.length - 6} more`);
  const ac = await platform.acceptCriteria(ctx, review.id);
  console.log(`Accepted ${ac.length} Given/When/Then criteria as draft acceptance tests`);

  h("3. Generate API regression cases from the OpenAPI spec and approve them");
  const cases = await platform.generateTestCases(ctx, project.id);
  for (const c of cases) console.log(`  ${c.priority}  ${c.title}`);
  await platform.core.testCases.setStatusMany(
    ctx,
    cases.map((c) => c.id),
    "approved",
  );

  h("4. Verify the release");
  const v = await platform.verifyChange(ctx, { projectId: project.id, authHeader: auth });
  console.log(`Verdict: ${v.verdict.toUpperCase()}. ${v.summary}`);

  h("5. Defect filed automatically (no Jira needed)");
  for (const { defect: d } of v.report.defects) {
    console.log(`${d.key} [${d.severity}] ${d.status}: ${d.title}`);
    console.log(`  Steps: ${d.stepsToReproduce.join(" | ")}`);
    console.log(`  Expected: ${d.expected}\n  Actual:   ${d.actual}`);
  }

  h("6. Developer fixes the bug; platform verifies and closes the defect");
  bank.bugs.negativeTransfer = false;
  for (const { defect } of v.report.defects) {
    const r = await platform.verifyDefect(ctx, defect.id, { authHeader: auth });
    console.log(`${r.defect.key}: ${r.passed ? "fix verified" : "still failing"} -> ${r.defect.status}`);
  }

  h("7. Export tests as plain code and run them without the platform");
  const out = mkdtempSync(join(tmpdir(), "qualvane-demo-"));
  const files = await platform.exportTests(ctx, project.id, out);
  const { stdout } = await promisify(execFile)(
    process.execPath,
    ["--test", ...files.filter((f) => f.endsWith(".test.mjs"))],
    {
      env: { ...process.env, BASE_URL: bank.url, AUTH_HEADER: auth },
    },
  );
  const pass = /# pass (\d+)/.exec(stdout)?.[1];
  const fail = /# fail (\d+)/.exec(stdout)?.[1];
  console.log(`Wrote ${files.length - 1} test files to ${out}; node --test: ${pass} passed, ${fail} failed`);

  h("8. Audit trail");
  const chain = await platform.core.evidence.verify(ctx);
  console.log(
    `${chain.valid ? "Intact" : "BROKEN"}: ${chain.count} signed, hash-chained records (head ${chain.headHash.slice(0, 12)}...)`,
  );
} finally {
  await bank.close();
  await platform.close();
}
