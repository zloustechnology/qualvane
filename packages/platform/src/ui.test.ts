import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createOfflineLLM, UI_EXPLORE_PURPOSE } from "@qualvane/agents";
import type { OrgContext, UiStep } from "@qualvane/core";
import { type DemoBank, startDemoBank } from "@qualvane/demo-bank";
import { findChrome } from "@qualvane/runner";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Platform } from "./platform.js";

const hasChrome = !!findChrome();

/** A scripted "model": returns the next planned step each turn and checks it was shown the page. */
function scriptedLlm(plan: UiStep[]) {
  const llm = createOfflineLLM();
  let i = 0;
  llm.on(UI_EXPLORE_PURPOSE, (req) => {
    expect(req.prompt).toContain('<data label="page_snapshot">');
    const step = plan[i++];
    return step
      ? { thought: `step ${i}`, done: false, step, title: "Negative transfer is rejected in the web app" }
      : { thought: "done", done: true, step: null, title: "Negative transfer is rejected in the web app" };
  });
  return llm;
}

const plan: UiStep[] = [
  { action: "fill", label: "Username", value: "noa" },
  { action: "fill", label: "Password", value: "demo" },
  { action: "click", role: "button", name: "Sign in" },
  { action: "expectVisible", role: "heading", name: "Your accounts" },
  { action: "click", role: "link", name: "New transfer" },
  { action: "select", label: "To account", value: "acc-1002" },
  { action: "fill", label: "Amount", value: "-5" },
  { action: "click", role: "button", name: "Send transfer" },
  { action: "expectText", role: "alert", text: "Enter an amount greater than 0." },
];

describe.skipIf(!hasChrome)("AI UI tests (real browser)", () => {
  let platform: Platform;
  let bank: DemoBank;
  let ctx: OrgContext;

  beforeAll(async () => {
    platform = await Platform.create({ evidenceSigningKey: "k", llm: scriptedLlm(plan) });
    const org = await platform.core.orgs.createOrg("Acme Bank");
    ctx = { orgId: org.id, actor: "user:founder", scopes: ["admin"] };
    bank = await startDemoBank({ bugs: { negativeTransfer: false } });
  });
  afterAll(async () => {
    await bank.close();
    await platform.close();
  });

  it("explores the app, records a test, catches the UI bug, and verifies the fix", async () => {
    const project = await platform.createProject(ctx, { name: "Demo Bank web", baseUrl: bank.url });
    const g = await platform.generateUiTest(ctx, project.id, {
      intent: "Log in as noa/demo, try to transfer -5 EUR to the other account; it must be rejected.",
      startPath: "/app/login",
    });
    expect(g.complete).toBe(true);
    expect(g.testCase.type).toBe("ui");
    expect(g.testCase.status).toBe("draft");
    const steps = (g.testCase.definition as { steps: UiStep[] }).steps;
    expect(steps).toHaveLength(plan.length + 1); // goto + plan
    await platform.core.testCases.setStatusMany(ctx, [g.testCase.id], "approved");

    // App is correct: the recorded test passes.
    const ok = await platform.runTests(ctx, { projectId: project.id });
    expect(ok.results.map((r) => r.status)).toEqual(["passed"]);

    // Regression ships: the test fails and files a defect with readable steps.
    bank.bugs.negativeTransfer = true;
    const bad = await platform.runTests(ctx, { projectId: project.id });
    expect(bad.results[0]!.status).toBe("failed");
    expect(bad.results[0]!.triage?.category).toBe("product_defect");
    expect(bad.defects).toHaveLength(1);
    const d = bad.defects[0]!.defect;
    expect(d.severity).toBe("critical");
    expect(d.stepsToReproduce.join("\n")).toContain('fill field "Amount" with "-5"');

    // Fix ships: verify the defect closes it.
    bank.bugs.negativeTransfer = false;
    const v = await platform.verifyDefect(ctx, d.id);
    expect(v.passed).toBe(true);

    // Export produces a Playwright spec.
    const out = mkdtempSync(join(tmpdir(), "qv-ui-"));
    const files = await platform.exportTests(ctx, project.id, out);
    const spec = files.find((f) => f.endsWith(".spec.ts"))!;
    expect(readFileSync(spec, "utf8")).toContain("getByLabel");
  }, 60_000);

  it("records a smoke test when no model is configured", async () => {
    const offline = await Platform.create({ evidenceSigningKey: "k", llm: createOfflineLLM() });
    try {
      const org = await offline.core.orgs.createOrg("Offline");
      const c: OrgContext = { orgId: org.id, actor: "user:x", scopes: ["admin"] };
      const p = await offline.createProject(c, { name: "Bank", baseUrl: bank.url });
      const g = await offline.generateUiTest(c, p.id, {
        intent: "Check sign in page",
        startPath: "/app/login",
      });
      expect(g.complete).toBe(false);
      expect((g.testCase.definition as { steps: UiStep[] }).steps[1]).toMatchObject({
        action: "expectVisible",
        role: "heading",
        name: "Sign in",
      });
    } finally {
      await offline.close();
    }
  }, 30_000);
});
