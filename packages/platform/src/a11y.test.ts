import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createOfflineLLM } from "@qualvane/agents";
import type { OrgContext, UiStep } from "@qualvane/core";
import { type DemoBank, startDemoBank } from "@qualvane/demo-bank";
import { findChrome } from "@qualvane/runner";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Platform } from "./platform.js";

const login: UiStep[] = [
  { action: "goto", value: "/app/login" },
  { action: "fill", label: "Username", value: "noa" },
  { action: "fill", label: "Password", value: "demo" },
  { action: "click", role: "button", name: "Sign in" },
  { action: "expectVisible", role: "heading", name: "Your accounts" },
];

describe.skipIf(!findChrome())("accessibility checks (axe-core in Chrome)", () => {
  let platform: Platform;
  let bank: DemoBank;
  let ctx: OrgContext;
  beforeAll(async () => {
    platform = await Platform.create({ evidenceSigningKey: "k", llm: createOfflineLLM() });
    const org = await platform.core.orgs.createOrg("Acme");
    ctx = { orgId: org.id, actor: "user:x", scopes: ["admin"] };
    bank = await startDemoBank({ bugs: { a11yBarriers: true } });
  });
  afterAll(async () => {
    await bank.close();
    await platform.close();
  });

  it("finds WCAG barriers behind a login, files a defect in a run, and passes once fixed", async () => {
    const p = await platform.createProject(ctx, { name: "Bank web", baseUrl: bank.url });
    const r = await platform.checkAccessibility(ctx, p.id, {
      pages: ["/app/accounts", "/app/transfer"],
      setup: login,
    });
    expect(r.status).toBe("failed");
    const rules = r.violations.map((v) => v.rule);
    expect(rules).toEqual(expect.arrayContaining(["image-alt", "button-name", "color-contrast"]));
    expect(r.violations.every((v) => v.page === "/app/accounts")).toBe(true); // transfer page is clean
    expect(r.testCase!.type).toBe("accessibility");

    await platform.core.testCases.setStatusMany(ctx, [r.testCase!.id], "approved");
    const run = await platform.runTests(ctx, { projectId: p.id });
    expect(run.results[0]!.status).toBe("failed");
    expect(run.defects[0]!.defect.title).toContain("Accessibility barriers");
    expect(run.defects[0]!.defect.title).toContain("image-alt");

    bank.bugs.a11yBarriers = false;
    const v = await platform.verifyDefect(ctx, run.defects[0]!.defect.id);
    expect(v.passed).toBe(true);

    const out = mkdtempSync(join(tmpdir(), "qv-a11y-"));
    const files = await platform.exportTests(ctx, p.id, out);
    const spec = readFileSync(files.find((f) => f.endsWith(".spec.ts"))!, "utf8");
    expect(spec).toContain("AxeBuilder");
    expect(spec).toContain('getByLabel("Username")');
  }, 90_000);
});
