import { createOfflineLLM } from "@qualvane/agents";
import type { OrgContext } from "@qualvane/core";
import { DEMO_TOKEN, demoBankOpenApi, startDemoBank } from "@qualvane/demo-bank";
import { createFakeTrackers } from "@qualvane/integrations";
import { describe, expect, it } from "vitest";
import { Platform } from "./platform.js";

const DIFF = `diff --git a/src/transfers.ts b/src/transfers.ts
--- a/src/transfers.ts
+++ b/src/transfers.ts
@@ -40,4 +40,3 @@ export function createTransfer(input) {
-  if (input.amount <= 0) return badRequest("amount must be positive");
   const from = accounts.get(input.fromAccountId);
+  const total = parseFloat(input.amount) + 0.5;
`;

describe("change review (Quality Brain)", () => {
  it("reviews a diff, picks the transfer tests, runs only those, and comments on the PR", async () => {
    const fake = createFakeTrackers();
    fake.pulls.set(7, {
      title: "Allow zero transfers",
      body: "Product asked for it.",
      diff: DIFF,
      comments: [],
    });
    const platform = await Platform.create({
      evidenceSigningKey: "k",
      llm: createOfflineLLM(),
      fetch: fake.fetch,
    });
    const bank = await startDemoBank({ bugs: { negativeTransfer: true } });
    try {
      const org = await platform.core.orgs.createOrg("Acme");
      const ctx: OrgContext = { orgId: org.id, actor: "user:x", scopes: ["admin"] };
      const p = await platform.createProject(ctx, {
        name: "Bank",
        baseUrl: bank.url,
        openapi: demoBankOpenApi,
      });
      const cases = await platform.generateTestCases(ctx, p.id);
      await platform.core.testCases.setStatusMany(
        ctx,
        cases.map((c) => c.id),
        "approved",
      );

      const r = await platform.changes.review(ctx, p.id, { title: "Allow zero transfers", diff: DIFF });
      expect(r.riskLevel).not.toBe("low");
      expect(r.findings.map((f) => f.check)).toEqual(expect.arrayContaining(["money"]));
      const titles = r.selection.map((s) => s.title);
      expect(titles.some((t) => t.includes("/transfers"))).toBe(true);
      expect(titles.length).toBeLessThan(cases.length);

      const v = await platform.changes.verify(ctx, r.id, { authHeader: `Bearer ${DEMO_TOKEN}` });
      expect(v.verdict).toBe("fail");
      expect(v.report!.results).toHaveLength(r.selection.length);

      await platform.trackers.connect(ctx, p.id, {
        system: "github",
        owner: "acme",
        repo: "app",
        token: "t0k",
      });
      const pr = await platform.changes.reviewPullRequest(ctx, p.id, { number: 7, comment: true });
      expect(pr.review.title).toBe("#7 Allow zero transfers");
      expect(fake.pulls.get(7)!.comments).toHaveLength(1);
      await platform.changes.reviewPullRequest(ctx, p.id, { number: 7, comment: true });
      expect(fake.pulls.get(7)!.comments).toHaveLength(1); // updated in place, not duplicated
      expect(fake.pulls.get(7)!.comments[0]!.body).toContain("change review");
      expect((await platform.changes.list(ctx, p.id)).length).toBe(3);
      expect((await platform.core.evidence.verify(ctx)).valid).toBe(true);
    } finally {
      await bank.close();
      await platform.close();
    }
  }, 60_000);
});
