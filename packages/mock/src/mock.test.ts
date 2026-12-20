import { readFileSync } from "node:fs";
import { validateSchema } from "@qualvane/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { listOperations, parseOpenApi } from "./openapi.js";
import { type MockServer, startMockServer } from "./server.js";
import { ENTITIES, fakeIban, generateTestData, rng, synth } from "./synth.js";

const doc = parseOpenApi(readFileSync(new URL("../fixtures/petbank.yaml", import.meta.url), "utf8"));

describe("openapi", () => {
  it("lists operations with resolved refs", () => {
    const ops = listOperations(doc);
    expect(ops.map((o) => `${o.method} ${o.path}`)).toEqual([
      "GET /accounts",
      "GET /accounts/{id}",
      "POST /transfers",
    ]);
    const t = ops.find((o) => o.operationId === "createTransfer")!;
    expect(t.requestBody?.schema.required).toContain("amount");
    expect(t.requiresAuth).toBe(true);
  });
});

describe("synth", () => {
  it("is deterministic and schema-valid", () => {
    const a = generateTestData({ entity: "account", count: 5, seed: 7 });
    const b = generateTestData({ entity: "account", count: 5, seed: 7 });
    expect(a).toEqual(b);
    for (const x of a) expect(validateSchema(ENTITIES.account, x)).toEqual([]);
  });
  it("applies overrides", () => {
    const loans = generateTestData({ entity: "loan", count: 3, overrides: { status: "overdue" } });
    expect(loans.every((l) => (l as { status: string }).status === "overdue")).toBe(true);
  });
  it("makes checksum-valid fake IBANs", () => {
    const iban = fakeIban(rng(1));
    const re = iban.slice(4) + iban.slice(0, 4);
    const num = re.replace(/[A-Z]/g, (c) => String(c.charCodeAt(0) - 55));
    let rem = 0;
    for (const ch of num) rem = (rem * 10 + Number(ch)) % 97;
    expect(rem).toBe(1);
  });
  it("respects numeric bounds", () => {
    const r = rng(3);
    for (let i = 0; i < 50; i++) {
      const v = synth({ type: "number", exclusiveMinimum: 0, maximum: 5 }, r) as number;
      expect(v).toBeGreaterThan(0);
      expect(v).toBeLessThanOrEqual(5);
    }
  });
});

describe("mock server", () => {
  let mock: MockServer;
  beforeAll(async () => {
    mock = await startMockServer(doc);
  });
  afterAll(async () => mock.close());
  const auth = { authorization: "Bearer test" };

  it("serves schema-valid responses", async () => {
    const res = await fetch(`${mock.url}/accounts/abc`, { headers: auth });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(validateSchema(listOperations(doc)[1]!.responses["200"]!, body)).toEqual([]);
  });
  it("enforces auth and validates requests", async () => {
    expect((await fetch(`${mock.url}/accounts`)).status).toBe(401);
    const bad = await fetch(`${mock.url}/transfers`, {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ fromAccountId: "a", toAccountId: "b", amount: -5, currency: "EUR" }),
    });
    expect(bad.status).toBe(400);
    const ok = await fetch(`${mock.url}/transfers`, {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ fromAccountId: "a", toAccountId: "b", amount: 5, currency: "EUR" }),
    });
    expect(ok.status).toBe(201);
    expect(((await ok.json()) as { amount: number }).amount).toBe(5);
  });
  it("supports overrides", async () => {
    mock.setOverride("listAccounts", { status: 503, body: { error: "down" } });
    expect((await fetch(`${mock.url}/accounts`, { headers: auth })).status).toBe(503);
    mock.setOverride("listAccounts", null);
  });
  it("404s unknown paths", async () => {
    expect((await fetch(`${mock.url}/nope`, { headers: auth })).status).toBe(404);
  });
});
