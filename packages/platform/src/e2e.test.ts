import { execFile } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { createOfflineLLM } from "@qualvane/agents";
import type { OrgContext } from "@qualvane/core";
import { DEMO_TOKEN, type DemoBank, demoBankOpenApi, startDemoBank } from "@qualvane/demo-bank";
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
    const out = mkdtempSync(join(tmpdir(), "qualvane-export-"));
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

describe("tracker sync", () => {
  it("files defects in GitHub and Jira, pulls developer closure, verifies and closes everywhere", async () => {
    const { createFakeTrackers } = await import("@qualvane/integrations");
    const fake = createFakeTrackers();
    const p2 = await Platform.create({
      evidenceSigningKey: "k",
      llm: createOfflineLLM(),
      fetch: fake.fetch,
      publicUrl: "https://qv.example",
    });
    const bank2 = await startDemoBank({ bugs: { negativeTransfer: true } });
    try {
      const org = await p2.core.orgs.createOrg("T");
      const c: OrgContext = { orgId: org.id, actor: "user:t", scopes: ["admin"] };
      const project = await p2.createProject(c, {
        name: "Bank",
        baseUrl: bank2.url,
        openapi: demoBankOpenApi,
      });
      await p2.trackers.connect(c, project.id, {
        system: "github",
        owner: "acme",
        repo: "app",
        token: "ghp_secret",
      });
      await p2.trackers.connect(c, project.id, {
        system: "jira",
        baseUrl: "https://acme.atlassian.net",
        email: "qa@acme.test",
        apiToken: "jira_secret",
        projectKey: "PAY",
      });
      const raw = await p2.core.db.query<{ secret_enc: string }>("SELECT secret_enc FROM integrations");
      expect(JSON.stringify(raw)).not.toMatch(/ghp_secret|jira_secret/);

      const cases = await p2.generateTestCases(c, project.id);
      await p2.core.testCases.setStatusMany(
        c,
        cases.map((x) => x.id),
        "approved",
      );
      const report = await p2.runTests(c, { projectId: project.id, authHeader: auth });
      const d = report.defects[0]!.defect;
      expect(d.externalLinks.map((l) => l.system).sort()).toEqual(["github", "jira"]);
      expect(fake.gh.size).toBe(1);
      expect(fake.jira.size).toBe(1);

      // Developer closes the GitHub issue after fixing
      bank2.bugs.negativeTransfer = false;
      fake.gh.get(1)!.state = "closed";
      const changed = await p2.trackers.pull(c, project.id);
      expect(changed.map((x) => x.status)).toEqual(["fixed"]);

      const v = await p2.verifyDefect(c, d.id, { authHeader: auth });
      expect(v.defect.status).toBe("closed");
      expect(fake.jira.get("PAY-101")!.status).toBe("done");

      // Jira story import with review comment posted back
      const imported = await p2.trackers.importJiraStories(c, project.id, "project = PAY");
      expect(imported).toHaveLength(2);
      expect(fake.jira.get("PAY-1")!.comments[0]).toContain("readiness score");
      const again = await p2.trackers.importJiraStories(c, project.id, "project = PAY", { review: false });
      expect(again.map((x) => x.requirementId)).toEqual(imported.map((x) => x.requirementId));
    } finally {
      await bank2.close();
      await p2.close();
    }
  });
});
