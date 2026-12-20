import { FakeLLM, ModelGateway, type TestCase } from "@qualvane/core";
import { describe, expect, it } from "vitest";
import { changeReviewMarkdown, parseUnifiedDiff, reviewChange, reviewDiffByRules } from "./change-review.js";

const key = ["AKIA", "Z7Q2", "M4XK", "9PLV", "3TRB"].join("");

export const RISKY_DIFF = `diff --git a/src/transfers/service.ts b/src/transfers/service.ts
index 1111111..2222222 100644
--- a/src/transfers/service.ts
+++ b/src/transfers/service.ts
@@ -10,9 +10,10 @@ export async function createTransfer(db, input) {
   const from = await getAccount(db, input.fromAccountId);
-  if (input.amount <= 0) throw new ValidationError("amount must be positive");
+  const fee = parseFloat(input.amount) * 0.015;
   const to = await getAccount(db, input.toAccountId);
-  requireScope(ctx, "transfer");
+  // TODO: put the scope check back
+  const rows = await db.query(\`SELECT * FROM limits WHERE account = '\${input.fromAccountId}'\`);
   return book(db, from, to, input.amount + fee);
 }
diff --git a/src/config.ts b/src/config.ts
new file mode 100644
--- /dev/null
+++ b/src/config.ts
@@ -0,0 +1,2 @@
+export const awsKey = "${key}";
+export const region = "eu-west-1";
diff --git a/README.md b/README.md
--- a/README.md
+++ b/README.md
@@ -1,1 +1,1 @@
-Old
+New TODO later
`;

const tc = (id: string, path: string, priority: TestCase["priority"] = "p2"): TestCase => ({
  id,
  orgId: "org",
  projectId: "p",
  requirementId: null,
  title: `${path} check ${id}`,
  intent: "",
  type: "api",
  status: "approved",
  priority,
  tags: [],
  definition: {
    kind: "api",
    steps: [
      {
        name: "s",
        method: "GET",
        path,
        headers: {},
        query: {},
        expect: { status: 200, bodyEquals: {} },
        capture: {},
      },
    ],
  },
  origin: "openapi",
  createdAt: "",
  updatedAt: "",
});

describe("change review", () => {
  it("parses unified diffs with line numbers and statuses", () => {
    const files = parseUnifiedDiff(RISKY_DIFF);
    expect(files.map((f) => [f.path, f.status, f.added.length, f.removed.length])).toEqual([
      ["src/transfers/service.ts", "modified", 3, 2],
      ["src/config.ts", "added", 2, 0],
      ["README.md", "modified", 1, 1],
    ]);
    expect(files[0]!.added[0]).toEqual({ line: 11, text: "  const fee = parseFloat(input.amount) * 0.015;" });
    expect(files[0]!.removed[1]!.line).toBe(13);
  });

  it("flags removed checks, injection, float money, secrets and missing tests; ignores docs", () => {
    const { findings, files } = reviewDiffByRules(parseUnifiedDiff(RISKY_DIFF));
    const got = findings.map((f) => `${f.check}:${f.severity}:${f.file}:${f.line ?? ""}`);
    expect(got).toEqual(
      expect.arrayContaining([
        "money:high:src/transfers/service.ts:11",
        "auth:high:src/transfers/service.ts:13",
        "security:high:src/transfers/service.ts:14",
        "money:medium:src/transfers/service.ts:11",
        "quality:low:src/transfers/service.ts:13",
        "secret:critical:src/config.ts:1",
        "tests:medium:src/transfers/service.ts:",
      ]),
    );
    expect(got.some((g) => g.includes("README.md"))).toBe(false);
    expect(JSON.stringify(findings)).not.toContain(key);
    expect(files.find((f) => f.path === "src/transfers/service.ts")!.reasons).toContain("handles money");
  });

  it("selects related tests, adds p0 checks on risky changes, suggests test types, renders markdown", async () => {
    const llm = new ModelGateway(new FakeLLM());
    const cases = [tc("t1", "/transfers"), tc("t2", "/accounts/{{id}}"), tc("t3", "/customers", "p0")];
    const r = await reviewChange(llm, { title: "Add transfer fee", diff: RISKY_DIFF, cases });
    expect(r.riskLevel).toBe("high");
    expect(r.selection.map((s) => s.testCaseId)).toEqual(["t1", "t2", "t3"]); // t2: the code reads accounts
    expect(r.selection.find((s) => s.testCaseId === "t3")!.reason).toContain("p0");
    expect(r.suggestedTests.map((s) => s.type)).toEqual(expect.arrayContaining(["security", "api", "uat"]));
    const md = changeReviewMarkdown(r, "Brand");
    expect(md).toContain("high risk");
    expect(md).toContain("`src/transfers/service.ts:13`");
  });

  it("keeps a docs-only change low risk with no selection", async () => {
    const llm = new ModelGateway(new FakeLLM());
    const diff =
      "diff --git a/docs/a.md b/docs/a.md\n--- a/docs/a.md\n+++ b/docs/a.md\n@@ -1 +1 @@\n-a\n+b\n";
    const r = await reviewChange(llm, { title: "Docs", diff, cases: [tc("t3", "/customers", "p0")] });
    expect(r.riskLevel).toBe("low");
    expect(r.findings).toEqual([]);
    expect(r.selection).toEqual([]);
  });

  it("asks a real model for extra findings and dedupes them", async () => {
    const fake = new FakeLLM().on("change_review", () => ({
      summary: "Fee is added to the amount but never shown to the customer.",
      findings: [
        {
          check: "money",
          severity: "high",
          file: "src/transfers/service.ts",
          line: 15,
          message: "Fee charged silently.",
          suggestion: "Show it.",
        },
        {
          check: "money",
          severity: "high",
          file: "src/transfers/service.ts",
          line: 11,
          message: "dup",
          suggestion: "dup",
        },
      ],
    }));
    Object.defineProperty(fake, "name", { value: "claude-test" });
    const r = await reviewChange(new ModelGateway(fake), { title: "Fee", diff: RISKY_DIFF, cases: [] });
    expect(r.summary).toContain("never shown");
    expect(r.findings.filter((f) => f.line === 15)).toHaveLength(1);
    expect(r.findings.filter((f) => f.message === "dup")).toHaveLength(0);
  });
});
