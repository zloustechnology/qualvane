import { createOfflineLLM, UI_EXPLORE_PURPOSE } from "@qualvane/agents";
import type { OrgContext, TestDefinition, UiStep } from "@qualvane/core";
import { DEMO_TOKEN, type DemoBank, startDemoBank } from "@qualvane/demo-bank";
import { findChrome } from "@qualvane/runner";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Platform } from "./platform.js";

const hasChrome = !!findChrome();

const signIn: UiStep[] = [
  { action: "goto", value: "/app/login" },
  { action: "fill", label: "Username", value: "noa" },
  { action: "fill", label: "Password", value: "demo" },
  { action: "click", role: "button", name: "Sign in" },
];

describe.skipIf(!hasChrome)("safe mode (real browser)", () => {
  let platform: Platform;
  let bank: DemoBank;
  let ctx: OrgContext;
  const balances = async () =>
    JSON.stringify(
      await (
        await fetch(`${bank.url}/accounts`, { headers: { authorization: `Bearer ${DEMO_TOKEN}` } })
      ).json(),
    );

  beforeAll(async () => {
    const llm = createOfflineLLM();
    // A model that tries to submit a transfer: safe mode must refuse the click.
    let turn = 0;
    llm.on(UI_EXPLORE_PURPOSE, () => {
      const plan: UiStep[] = [
        ...signIn.slice(1),
        { action: "click", role: "link", name: "New transfer" },
        { action: "click", role: "button", name: "Send transfer" },
      ];
      const step = plan[turn++];
      return step
        ? { thought: "next", done: false, step, title: "Transfer" }
        : { thought: "done", done: true, step: null, title: "Transfer" };
    });
    platform = await Platform.create({ evidenceSigningKey: "k", llm });
    const org = await platform.core.orgs.createOrg("Realty");
    ctx = { orgId: org.id, actor: "user:founder", scopes: ["admin"] };
    bank = await startDemoBank();
  });
  afterAll(async () => {
    await bank.close();
    await platform.close();
  });

  it("runs only read-only tests and blocks every write", async () => {
    const project = await platform.createProject(ctx, { name: "Live app", baseUrl: bank.url });
    expect(project.safeMode).toBe(false);
    const on = await platform.setSafeMode(ctx, project.id, true);
    expect(on.safeMode).toBe(true);

    const add = async (title: string, definition: TestDefinition) => {
      const [tc] = await platform.core.testCases.createMany(ctx, [
        {
          projectId: project.id,
          requirementId: null,
          title,
          intent: title,
          type: definition.kind === "api" ? "api" : "ui",
          priority: "p1",
          tags: [],
          definition,
          origin: "manual",
        },
      ]);
      await platform.core.testCases.setStatusMany(ctx, [tc!.id], "approved");
      return tc!;
    };
    const view = await add("Sign in and view accounts", {
      kind: "ui",
      steps: [...signIn, { action: "expectVisible", role: "heading", name: "Your accounts" }],
    });
    const obvious = await add("Send a transfer", {
      kind: "ui",
      steps: [
        ...signIn,
        { action: "goto", value: "/app/transfer" },
        { action: "fill", label: "Amount", value: "5" },
        { action: "click", role: "button", name: "Send transfer" },
      ],
    });
    // Looks harmless (pressing Enter) but submits the form: the browser guard must stop it.
    const sneaky = await add("Press Enter in the amount field", {
      kind: "ui",
      steps: [
        ...signIn,
        { action: "goto", value: "/app/transfer" },
        { action: "fill", label: "Amount", value: "7" },
        { action: "press", label: "Amount", value: "Enter" },
      ],
    });
    const apiWrite = await add("API transfer", {
      kind: "api",
      steps: [
        {
          name: "transfer",
          method: "POST",
          path: "/transfers",
          headers: {},
          query: {},
          body: { fromAccountId: "acc-1001", toAccountId: "acc-1002", amount: 1, currency: "EUR" },
          expect: { status: 201, bodyEquals: {} },
          capture: {},
        },
      ],
    });

    const before = await balances();
    const report = await platform.runTests(ctx, { projectId: project.id, retryFailures: false });
    const status = new Map(report.results.map((r) => [r.testCaseId, r]));
    expect(status.get(view.id)!.status).toBe("passed");
    expect(status.get(obvious.id)!.status).toBe("skipped");
    expect(status.get(obvious.id)!.logs[0]!.error).toContain("Send transfer");
    expect(status.get(apiWrite.id)!.status).toBe("skipped");
    expect(status.get(sneaky.id)!.status).toBe("skipped");
    expect(status.get(sneaky.id)!.logs.at(-1)!.error).toContain("POST");
    expect(report.run.summary.skipped).toBe(3);
    expect(report.run.status).toBe("passed");
    expect(await balances()).toBe(before);

    // The AI explorer is not allowed to click "Send transfer" either.
    const g = await platform.generateUiTest(ctx, project.id, {
      intent: "Send 5 EUR",
      startPath: "/app/login",
    });
    const refused = g.transcript.find((t) => JSON.stringify(t).includes("Safe mode is on"));
    expect(refused).toBeTruthy();
    expect(await balances()).toBe(before);

    // Load tests that write are refused; turning safe mode off is recorded as evidence.
    await expect(
      platform.checkPerformance(ctx, project.id, {
        fromTestCaseId: apiWrite.id,
        durationSec: 1,
        virtualUsers: 1,
      }),
    ).rejects.toThrow(/Safe mode is on/);
    await platform.setSafeMode(ctx, project.id, false);
    const ev = await platform.core.evidence.list(ctx, { subjectId: project.id });
    expect(
      ev
        .filter((e) => e.kind === "project.safe_mode")
        .map((e) => (e.payload as { safeMode: boolean }).safeMode),
    ).toEqual([true, false]);
  }, 90_000);
});
