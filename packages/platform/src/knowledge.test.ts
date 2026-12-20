import { gzipSync } from "node:zlib";
import { createOfflineLLM } from "@qualvane/agents";
import type { OrgContext } from "@qualvane/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Platform } from "./platform.js";

function tar(files: Record<string, string>): Buffer {
  const parts: Buffer[] = [];
  for (const [name, text] of Object.entries(files)) {
    const data = Buffer.from(text);
    const h = Buffer.alloc(512);
    h.write(name, 0);
    h.write(`${data.length.toString(8).padStart(11, "0")}\0`, 124);
    h.write("0", 156);
    parts.push(h, data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  return gzipSync(Buffer.concat([...parts, Buffer.alloc(1024)]));
}

const calls: { url: string; init?: RequestInit }[] = [];
const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input);
  calls.push({ url, ...(init ? { init } : {}) });
  const json = (b: unknown) =>
    new Response(JSON.stringify(b), { status: 200, headers: { "content-type": "application/json" } });
  if (url.includes("/_apis/wit/wiql")) return json({ workItems: [{ id: 7 }, { id: 8 }] });
  if (url.includes("/_apis/wit/workitems"))
    return json({
      value: [
        {
          id: 7,
          fields: {
            "System.Title": "Freeze card",
            "System.Description": "<p>As a customer I want to <b>freeze</b> my card</p>",
            "Microsoft.VSTS.Common.AcceptanceCriteria": "<li>Given an active card</li>",
          },
        },
        { id: 8, fields: { "System.Title": "Unfreeze card" } },
      ],
    });
  if (url.includes("api.linear.app"))
    return json({
      data: {
        issues: {
          nodes: [
            {
              identifier: "PAY-3",
              title: "Export statements",
              description: "Monthly CSV\n## Acceptance criteria\nGiven a month",
              url: "https://linear.app/x/PAY-3",
            },
          ],
        },
      },
    });
  if (url.includes("/wiki/api/v2/pages/123"))
    return json({
      title: "Loans PRD",
      body: {
        storage: {
          value: "<h2>Repayments</h2><p>As a borrower I want to repay early so that I pay less interest.</p>",
        },
      },
      _links: { webui: "/spaces/L/pages/123" },
    });
  if (url.includes("/tarball"))
    return new Response(
      new Uint8Array(
        tar({
          "acme-payments-1a2b/src/routes.ts":
            'router.post("/transfers", h);\nif (amount > 10000) throw new LimitError("Daily transfer limit is 10000 EUR");\nrouter.get("/accounts/:id", h);',
          "acme-payments-1a2b/test/transfers.test.ts":
            'it("creates a transfer", () => request(app).post("/transfers"));',
          "acme-payments-1a2b/logo.png": "binary",
        }),
      ),
      { status: 200 },
    );
  return new Response("not found", { status: 404 });
}) as typeof fetch;

let platform: Platform;
let ctx: OrgContext;
let projectId: string;

beforeAll(async () => {
  platform = await Platform.create({ evidenceSigningKey: "k", llm: createOfflineLLM(), fetch: fakeFetch });
  const org = await platform.core.orgs.createOrg("Acme");
  ctx = { orgId: org.id, actor: "user:test", scopes: ["admin"] };
  projectId = (await platform.createProject(ctx, { name: "Payments" })).id;
});
afterAll(async () => {
  await platform.close();
});

describe("knowledge", () => {
  it("imports stories from files and trackers without Jira, skipping duplicates", async () => {
    const csv =
      "ID,Title,Description\nUS-1,Transfer money,As a customer I want to transfer money to another account\n";
    const r1 = await platform.knowledge.importStoryFile(ctx, projectId, {
      filename: "backlog.csv",
      text: csv,
    });
    expect(r1.created.map((c) => c.externalKey)).toEqual(["US-1"]);
    const r2 = await platform.knowledge.importStoryFile(ctx, projectId, {
      filename: "backlog.csv",
      text: csv,
    });
    expect(r2).toMatchObject({
      created: [],
      skipped: [{ title: "Transfer money", reason: "already imported" }],
    });
    await expect(
      platform.knowledge.importStoryFile(ctx, projectId, { filename: "spec.pdf", text: "x" }),
    ).rejects.toThrow(/Word/);

    await platform.trackers.connect(ctx, projectId, {
      system: "azure_devops",
      orgUrl: "https://dev.azure.com/acme",
      project: "Bank",
      token: "pat",
    });
    const ado = await platform.knowledge.importAzureDevOps(ctx, projectId);
    expect(ado.created.map((c) => c.externalKey)).toEqual(["ADO-7", "ADO-8"]);
    const req = await platform.core.requirements.get(ctx, ado.created[0]!.id);
    expect(req).toMatchObject({
      source: "azure_devops",
      description: "As a customer I want to freeze my card",
      acceptanceCriteria: "- Given an active card",
    });
    const auth = new Headers(calls.find((c) => c.url.includes("wiql"))?.init?.headers).get("authorization");
    expect(auth).toBe(`Basic ${Buffer.from(":pat").toString("base64")}`);

    await platform.trackers.connect(ctx, projectId, { system: "linear", teamKey: "PAY", apiKey: "lin_key" });
    const lin = await platform.knowledge.importLinear(ctx, projectId);
    expect((await platform.core.requirements.get(ctx, lin.created[0]!.id)).acceptanceCriteria).toBe(
      "Given a month",
    );

    await platform.trackers.connect(ctx, projectId, {
      system: "jira",
      baseUrl: "https://acme.atlassian.net",
      email: "qa@acme.test",
      apiToken: "t",
      projectKey: "PAY",
      autoCreate: false,
    });
    const conf = await platform.knowledge.importConfluence(
      ctx,
      projectId,
      "https://acme.atlassian.net/wiki/spaces/L/pages/123/Loans",
    );
    expect(conf.created[0]?.title).toBe("Repay early");
    // Story sources never become defect trackers.
    expect(
      (await platform.trackers.list(ctx, projectId)).find((t) => t.system === "linear")?.autoCreate,
    ).toBe(false);
  });

  it("learns a GitHub repo and uses the code when reviewing stories", async () => {
    const repo = await platform.knowledge.addRepo(ctx, projectId, { name: "payments-api" });
    const s = await platform.knowledge.indexFromGitHub(ctx, repo.id, {
      owner: "acme",
      repo: "payments",
      token: "gh",
    });
    expect(s.stats).toMatchObject({ endpoints: 2, rules: 1, tests: 1, untestedEndpoints: 1 });
    expect(s.url).toBe("https://github.com/acme/payments");

    const req = await platform.addRequirement(ctx, {
      projectId,
      title: "Transfer money between accounts",
      description: "As a customer I want to send a transfer from my account to another account.",
    });
    const review = await platform.reviewRequirement(ctx, req.id);
    expect(
      review.findings.some(
        (f) => f.check === "consistency" && f.problem.includes("Daily transfer limit is 10000 EUR"),
      ),
    ).toBe(true);
    expect(review.proposedDescription).toContain("POST /transfers");
    expect(review.acceptanceCriteria.some((a) => a.title.startsWith("Rule from code"))).toBe(true);

    const drafts = await platform.knowledge.suggestTestsForGaps(ctx, projectId);
    expect(drafts.map((d) => d.title)).toEqual(["GET /accounts/{} (payments-api) has no test"]);
    expect(await platform.knowledge.suggestTestsForGaps(ctx, projectId)).toEqual([]); // idempotent
  });

  it("flags cross-repo impact in change reviews", async () => {
    const web = await platform.knowledge.addRepo(ctx, projectId, { name: "web" });
    await platform.knowledge.indexFiles(ctx, web.id, [
      { path: "src/api.ts", content: "axios.post(`${API_URL}/transfers`, body)" },
    ]);
    const diff =
      'diff --git a/src/routes.ts b/src/routes.ts\n--- a/src/routes.ts\n+++ b/src/routes.ts\n@@ -1,2 +1,2 @@\n-router.post("/transfers", h);\n+router.post("/transfers", h2);\n';
    const r = await platform.changes.review(ctx, projectId, {
      title: "Change transfers",
      diff,
      repo: "payments-api",
    });
    expect(r.riskLevel).toBe("high");
    expect(r.findings[0]).toMatchObject({ check: "api_contract", severity: "high" });
    expect(r.summary).toContain("Affects web");
    const g = await platform.knowledge.graph(ctx, projectId);
    expect(g.links).toEqual([expect.objectContaining({ kind: "http", from: "web", to: "payments-api" })]);
  });

  it("migrates existing tests, linked to stories and without duplicates", async () => {
    const files = [
      {
        filename: "bank.postman_collection.json",
        text: JSON.stringify({
          item: [{ name: "US-1 create transfer", request: { method: "POST", url: "{{base}}/transfers" } }],
        }),
      },
      {
        filename: "plan.csv",
        text: "Title,Steps,Expected Result\nRefund a payment,1. Open 2. Refund,Refund issued\n",
      },
      { filename: "notes.docx", text: "x" },
    ];
    const r = await platform.knowledge.importTests(ctx, projectId, files, { approve: true });
    expect(r).toMatchObject({ imported: 2, linkedToStories: 1, byFormat: { postman: 1, spreadsheet: 1 } });
    expect(r.errors[0]?.file).toBe("notes.docx");
    expect(r.cases.every((c) => c.status === "approved" && c.origin === "imported")).toBe(true);
    const again = await platform.knowledge.importTests(ctx, projectId, files.slice(0, 2));
    expect(again.imported).toBe(0);
    expect(again.duplicates).toHaveLength(2);
    const ev = await platform.core.evidence.list(ctx, {});
    expect(ev.map((e) => e.kind)).toEqual(
      expect.arrayContaining(["requirements.imported", "repo.indexed", "tests.imported"]),
    );
    expect((await platform.core.evidence.verify(ctx)).valid).toBe(true);
  });

  it("moves repos with the tenant", async () => {
    const bundle = await platform.exportTenant(ctx.orgId);
    expect(bundle.tables.repos?.length).toBe(2);
  });
});

describe("requirement rewrites", () => {
  it("applies a rewrite, re-scores it and records evidence", async () => {
    const p = await Platform.create({ evidenceSigningKey: "k", llm: createOfflineLLM() });
    try {
      const org = await p.core.orgs.createOrg("R");
      const ctx: OrgContext = { orgId: org.id, actor: "user:x", scopes: ["admin"] };
      const project = await p.createProject(ctx, { name: "App" });
      const req = await p.core.requirements.create(ctx, {
        projectId: project.id,
        title: "Search homes",
        description: "Fast and easy.",
      });
      const rv = await p.reviewRequirement(ctx, req.id);
      const r = await p.applyRewrite(ctx, rv.id);
      expect(r.previousScore).toBe(rv.score);
      expect(r.review.score).toBeGreaterThan(rv.score);
      expect(r.requirement.description).toBe(rv.proposedDescription);
      expect(r.requirement.acceptanceCriteria).toContain("Scenario: Happy path");
      expect(r.requirement.latestScore).toBe(r.review.score);
      const kinds = (await p.core.evidence.list(ctx, { subjectId: req.id })).map((e) => e.kind);
      expect(kinds).toEqual(["requirement.reviewed", "requirement.updated", "requirement.reviewed"]);
    } finally {
      await p.close();
    }
  });
});
