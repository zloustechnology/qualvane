import { createOfflineLLM } from "@qualvane/agents";
import type { OrgContext } from "@qualvane/core";
import { demoBankOpenApi } from "@qualvane/demo-bank";
import { describe, expect, it } from "vitest";
import { Platform } from "./platform.js";

describe("data sets and stateful mocks", () => {
  it("saves a reproducible data set and serves it from a stateful mock of the project's API", async () => {
    const platform = await Platform.create({ evidenceSigningKey: "k", llm: createOfflineLLM() });
    try {
      const org = await platform.core.orgs.createOrg("Acme");
      const ctx: OrgContext = { orgId: org.id, actor: "user:x", scopes: ["admin"] };
      const p = await platform.createProject(ctx, { name: "Bank", openapi: demoBankOpenApi });
      const ds = await platform.dataSets.create(ctx, p.id, {
        name: "eu-retail",
        spec: { kind: "bank", customers: 3, accountsPerCustomer: 2, transactionsPerAccount: 4, seed: 11 },
      });
      expect(ds.counts).toEqual({ customers: 3, accounts: 6, transactions: expect.any(Number) });
      const again = await platform.dataSets.create(ctx, p.id, {
        name: "eu-retail",
        spec: { kind: "bank", customers: 3, accountsPerCustomer: 2, transactionsPerAccount: 4, seed: 11 },
      });
      expect(again.data).toEqual(ds.data); // same spec + seed = same data, upserted by name
      expect((await platform.dataSets.list(ctx, p.id)).map((d) => d.name)).toEqual(["eu-retail"]);
      await expect(
        platform.dataSets.create(ctx, p.id, {
          name: "x",
          spec: { kind: "entity", entity: "nope", count: 1 },
        }),
      ).rejects.toThrow(/unknown entity/);

      const m = await platform.startMock(ctx, p.id, { stateful: true, dataSetId: "eu-retail" });
      expect(m.seeded).toEqual({ "/accounts": 6 });
      const h = { authorization: "Bearer any", "content-type": "application/json" };
      const accounts = (await (await fetch(`${m.url}/accounts`, { headers: h })).json()) as { id: string }[];
      expect(accounts.map((a) => a.id)).toEqual((ds.data.accounts as { id: string }[]).map((a) => a.id));
      const one = await fetch(`${m.url}/accounts/${accounts[0]!.id}`, { headers: h });
      expect(one.status).toBe(200);
      expect((await fetch(`${m.url}/accounts/nope`, { headers: h })).status).toBe(404);
      await platform.stopMock(ctx, p.id);
    } finally {
      await platform.close();
    }
  });
});
