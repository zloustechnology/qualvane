import { execFile } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { createOfflineLLM } from "@vlayer/agents";
import type { OrgContext } from "@vlayer/core";
import { DEMO_TOKEN, type DemoBank, demoBankOpenApi, startDemoBank } from "@vlayer/demo-bank";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Platform } from "./platform.js";

let platform: Platform;
let bank: DemoBank;
let ctx: OrgContext;
const auth = `Bearer ${DEMO_TOKEN}`;

beforeAll(async () => {
  platform = await Platform.create({ evidenceSigningKey: "k", llm: createOfflineLLM() });
  const org = await platform.core.orgs.createOrg("Acme Bank");
  ctx = { orgId: org.id, actor: "user:founder", scopes: ["admin"] };
  bank = await startDemoBank({ bugs: { negativeTransfer: true } });
});
afterAll(async () => {
  await bank.close();
  await platform.close();
});

describe("phase-1 acceptance flow", () => {
  it("reviews a story, finds a seeded bug, tracks it to closure and exports runnable tests", async () => {
    const project = await platform.createProject(ctx, {
      name: "Demo Bank",
      baseUrl: bank.url,
      openapi: demoBankOpenApi,
    });

    // Requirements quality
    const req = await platform.addRequirement(ctx, {
      projectId: project.id,
      title: "As a customer I can transfer money between my accounts",
      description: "Transfers should be fast and easy.",
    });
    const review = await platform.reviewRequirement(ctx, req.id);
    expect(review.score).toBeLessThan(60);
    expect(review.findings.map((f) => f.check)).toEqual(
      expect.arrayContaining(["clarity", "testability", "edge_cases"]),
    );
    const acCases = await platform.acceptCriteria(ctx, review.id);
    expect(acCases.length).toBeGreaterThanOrEqual(3);
    expect(acCases.every((c) => c.status === "draft" && c.requirementId === req.id)).toBe(true);

    // Test case generation from OpenAPI, then approval
    const cases = await platform.generateTestCases(ctx, project.id);
    expect(cases.length).toBeGreaterThanOrEqual(8);
    const again = await platform.generateTestCases(ctx, project.id);
    expect(again).toHaveLength(0); // dedupe
    await platform.core.testCases.setStatusMany(
      ctx,
      cases.map((c) => c.id),
      "approved",
    );

    // Run against the buggy bank
    const report = await platform.runTests(ctx, { projectId: project.id, authHeader: auth });
    expect(report.run.status).toBe("failed");
    const failed = report.results.filter((r) => r.status !== "passed");
    expect(failed.length).toBeGreaterThan(0);
    expect(failed.every((r) => r.triage?.category === "product_defect")).toBe(true);
    expect(report.defects.length).toBeGreaterThan(0);
    const defectIds = new Set(report.defects.map((d) => d.defect.id));
    const defect = await platform.core.defects.get(ctx, [...defectIds][0]!);
    expect(defect.title).toMatch(/amount/);
    expect(defect.severity).toBe("critical");
    expect(JSON.stringify(defect.evidence)).not.toContain(DEMO_TOKEN);

    // Fix the bug and verify the defect
    bank.bugs.negativeTransfer = false;
    for (const id of defectIds) {
      const v = await platform.verifyDefect(ctx, id, { authHeader: auth });
      expect(v.passed).toBe(true);
      expect(v.defect.status).toBe("closed");
    }
    const green = await platform.runTests(ctx, { projectId: project.id, authHeader: auth });
    expect(green.run.status).toBe("passed");

    // Exported tests run on their own with node --test
    const out = mkdtempSync(join(tmpdir(), "vlayer-export-"));
    const files = await platform.exportTests(ctx, project.id, out);
    expect(files.length).toBe(cases.length + 1);
    const { stdout } = await promisify(execFile)(
      process.execPath,
      ["--test", ...files.filter((f) => f.endsWith(".test.mjs"))],
      {
        env: { ...process.env, BASE_URL: bank.url, AUTH_HEADER: auth },
      },
    );
    expect(stdout).toMatch(/# fail 0/);

    // Evidence chain is intact
    const chain = await platform.core.evidence.verify(ctx);
    expect(chain.valid).toBe(true);
    expect(chain.count).toBeGreaterThan(cases.length);
  });

  it("classifies an unreachable target as an environment problem, not a defect", async () => {
    const project = await platform.createProject(ctx, {
      name: "Down",
      baseUrl: "http://127.0.0.1:9",
      openapi: demoBankOpenApi,
    });
    const cases = await platform.generateTestCases(ctx, project.id, { operationIds: ["listAccounts"] });
    await platform.core.testCases.setStatusMany(
      ctx,
      cases.map((c) => c.id),
      "approved",
    );
    const v = await platform.verifyChange(ctx, { projectId: project.id, authHeader: auth });
    expect(v.verdict).toBe("blocked");
    expect(v.report.defects).toHaveLength(0);
  });

  it("runs tests against a mock generated from the spec", async () => {
    const project = await platform.createProject(ctx, { name: "Mocked", openapi: demoBankOpenApi });
    const mock = await platform.startMock(ctx, project.id);
    const cases = await platform.generateTestCases(ctx, project.id);
    await platform.core.testCases.setStatusMany(
      ctx,
      cases.map((c) => c.id),
      "approved",
    );
    const report = await platform.runTests(ctx, {
      projectId: project.id,
      targetUrl: mock.url,
      authHeader: "Bearer x",
    });
    const bad = report.results.filter((r) => r.status !== "passed");
    expect(bad.map((b) => b.logs.at(-1)?.step)).toEqual([]);
  });
});
