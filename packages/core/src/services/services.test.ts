import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { OrgContext } from "../context.js";
import type { CoreServices } from "./index.js";
import { createTestEnv } from "../testing.js";

let core: CoreServices;
let ctx: OrgContext;
let close: () => Promise<void>;

beforeEach(async () => {
  ({ core, ctx, close } = await createTestEnv());
});
afterEach(async () => close());

const apiDef = {
  kind: "api" as const,
  steps: [
    {
      name: "list",
      method: "GET" as const,
      path: "/accounts",
      headers: {},
      query: {},
      expect: { status: 200, bodyEquals: {} },
      capture: {},
    },
  ],
};

describe("api keys", () => {
  it("authenticates by key and stores only a hash", async () => {
    const k = await core.orgs.createApiKey(ctx.orgId, "ci", ["run"]);
    const auth = await core.orgs.authenticate(k.key);
    expect(auth?.orgId).toBe(ctx.orgId);
    expect(auth?.scopes).toEqual(["run"]);
    const raw = await core.db.query<{ key_hash: string }>("SELECT key_hash FROM api_keys");
    expect(raw[0]!.key_hash).not.toContain(k.key);
    await core.orgs.revokeApiKey(ctx.orgId, k.id);
    expect(await core.orgs.authenticate(k.key)).toBeNull();
  });

  it("enforces scopes", async () => {
    const readOnly: OrgContext = { ...ctx, scopes: ["read"] };
    await expect(core.projects.create(readOnly, { name: "x" })).rejects.toThrow(/scope/);
  });
});

describe("tenancy", () => {
  it("does not leak projects across orgs", async () => {
    const p = await core.projects.create(ctx, { name: "A" });
    const other = await core.orgs.createOrg("Other");
    const octx: OrgContext = { orgId: other.id, actor: "user:o", scopes: ["admin"] };
    await expect(core.projects.get(octx, p.id)).rejects.toThrow(/not found/);
    expect(await core.projects.list(octx)).toEqual([]);
  });
});

describe("test cases", () => {
  it("dedupes by key and records approval evidence", async () => {
    const p = await core.projects.create(ctx, { name: "A" });
    const base = {
      projectId: p.id,
      requirementId: null,
      title: "List accounts",
      intent: "returns 200",
      type: "api" as const,
      priority: "p1" as const,
      tags: ["smoke"],
      definition: apiDef,
      origin: "openapi" as const,
      dedupeKey: "GET /accounts 200",
    };
    const first = await core.testCases.createMany(ctx, [base]);
    const second = await core.testCases.createMany(ctx, [base]);
    expect(first).toHaveLength(1);
    expect(second).toHaveLength(0);
    expect(await core.testCases.list(ctx, { projectId: p.id, tag: "smoke" })).toHaveLength(1);
    await core.testCases.update(ctx, first[0]!.id, { status: "approved" });
    const ev = await core.evidence.list(ctx, { subjectId: first[0]!.id });
    expect(ev.map((e) => e.kind)).toEqual(["testcase.approved"]);
  });
});

describe("evidence", () => {
  it("builds a valid chain and detects tampering", async () => {
    await core.evidence.append(ctx, "ai.decision", "x", { a: 1, email: "a@b.co" });
    await core.evidence.append(ctx, "ai.decision", "y", { b: [1, 2] });
    await core.evidence.append(ctx, "ai.decision", "z", null);
    const ok = await core.evidence.verify(ctx);
    expect(ok).toMatchObject({ valid: true, count: 3 });
    const recs = await core.evidence.list(ctx);
    expect(JSON.stringify(recs[0]!.payload)).not.toContain("a@b.co");

    await core.db.query("UPDATE evidence_records SET payload=$1 WHERE seq=2", [JSON.stringify({ b: [9] })]);
    const bad = await core.evidence.verify(ctx);
    expect(bad.valid).toBe(false);
    expect(bad.brokenAt?.seq).toBe(2);
  });
});

describe("defects", () => {
  it("groups duplicates by signature and enforces lifecycle", async () => {
    const p = await core.projects.create(ctx, { name: "A" });
    const d = {
      projectId: p.id,
      title: "Transfer accepts negative amount",
      severity: "critical" as const,
      signature: "sig1",
      stepsToReproduce: ["POST /transfers amount=-5"],
      expected: "400",
      actual: "201",
      evidence: {},
      testCaseId: "tc_1",
    };
    const a = await core.defects.report(ctx, d);
    const b = await core.defects.report(ctx, { ...d, testCaseId: "tc_2" });
    expect(a.created).toBe(true);
    expect(b.created).toBe(false);
    expect(b.defect.occurrences).toBe(2);
    expect(b.defect.testCaseIds).toEqual(["tc_1", "tc_2"]);
    expect(a.defect.key).toBe("DEF-1");

    await expect(core.defects.transition(ctx, "DEF-1", "verified")).rejects.toThrow(/cannot move/);
    await core.defects.transition(ctx, "DEF-1", "fixed", "fixed in abc123");
    await core.defects.transition(ctx, "DEF-1", "verified");
    const closed = await core.defects.transition(ctx, "DEF-1", "closed");
    expect(closed.status).toBe("closed");
    expect(await core.defects.comments(ctx, closed.id)).toHaveLength(1);

    // A new failure after close opens a new defect.
    const c = await core.defects.report(ctx, d);
    expect(c.created).toBe(true);
    expect(c.defect.key).toBe("DEF-2");
  });
});
