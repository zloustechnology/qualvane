import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createOfflineLLM } from "@qualvane/agents";
import type { OrgContext } from "@qualvane/core";
import { DEMO_TOKEN, demoBankOpenApi, startDemoBank } from "@qualvane/demo-bank";
import { percentile } from "@qualvane/runner";
import { describe, expect, it } from "vitest";
import { Platform } from "./platform.js";

describe("performance checks", () => {
  it("computes nearest-rank percentiles", () => {
    const xs = Array.from({ length: 100 }, (_, i) => i + 1);
    expect([percentile(xs, 50), percentile(xs, 95), percentile(xs, 99), percentile([], 95)]).toEqual([
      50, 95, 99, 0,
    ]);
  });

  it("load-tests a flow, files a defect when p95 regresses, verifies the fix, exports k6", async () => {
    const platform = await Platform.create({ evidenceSigningKey: "k", llm: createOfflineLLM() });
    const bank = await startDemoBank({ bugs: { slowAccounts: true } });
    try {
      const org = await platform.core.orgs.createOrg("Acme");
      const ctx: OrgContext = { orgId: org.id, actor: "user:x", scopes: ["admin"] };
      const p = await platform.createProject(ctx, {
        name: "Bank",
        baseUrl: bank.url,
        openapi: demoBankOpenApi,
      });
      const cases = await platform.generateTestCases(ctx, p.id);
      const list = cases.find((c) => c.title === "GET /accounts succeeds with valid input")!;
      const auth = `Bearer ${DEMO_TOKEN}`;

      const r = await platform.checkPerformance(ctx, p.id, {
        fromTestCaseId: list.id,
        virtualUsers: 5,
        durationSec: 1.5,
        thresholds: { p95Ms: 150, errorRatePct: 1 },
        authHeader: auth,
      });
      expect(r.status).toBe("failed");
      expect(r.metrics.p95).toBeGreaterThanOrEqual(240);
      expect(r.metrics.errors).toBe(0);
      expect(r.metrics.requests).toBeGreaterThan(10);
      expect(r.testCase!.type).toBe("performance");

      await platform.core.testCases.setStatusMany(ctx, [r.testCase!.id], "approved");
      const run = await platform.runTests(ctx, { projectId: p.id, authHeader: auth });
      expect(run.results[0]!.status).toBe("failed");
      expect(run.results[0]!.attempts).toBe(1);
      expect(run.defects[0]!.defect.title).toContain("Performance below target");

      bank.bugs.slowAccounts = false;
      const v = await platform.verifyDefect(ctx, run.defects[0]!.defect.id, { authHeader: auth });
      expect(v.passed).toBe(true);

      // Wrong credentials: environment problem, not a product defect.
      const bad = await platform.runTests(ctx, { projectId: p.id, authHeader: "Bearer nope" });
      expect(bad.results[0]!.triage?.category).toBe("environment");
      expect(bad.defects).toHaveLength(0);

      const out = mkdtempSync(join(tmpdir(), "qv-k6-"));
      const files = await platform.exportTests(ctx, p.id, out);
      const k6 = readFileSync(files.find((f) => f.endsWith(".k6.js"))!, "utf8");
      expect(k6).toContain('http_req_duration: ["p(95)<=150"]');
      expect(k6).toContain("vus: 5");
      expect(k6).not.toContain(DEMO_TOKEN);
    } finally {
      await bank.close();
      await platform.close();
    }
  }, 60_000);
});
