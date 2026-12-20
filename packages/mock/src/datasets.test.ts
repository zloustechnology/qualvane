import { describe, expect, it } from "vitest";
import { checkBankDataSet, generateBankDataSet } from "./datasets.js";
import type { OpenApiDoc } from "./openapi.js";
import { startMockServer } from "./server.js";
import { generateTestData } from "./synth.js";

describe("consistent test data", () => {
  it("keeps dependent fields in line with overrides", () => {
    const loans = generateTestData({
      entity: "loan",
      count: 30,
      seed: 3,
      overrides: { status: "defaulted" },
    }) as Record<string, number>[];
    expect(loans.every((l) => l.daysOverdue! >= 90 && l.outstanding! > 0)).toBe(true);
    const all = generateTestData({ entity: "loan", count: 200, seed: 9 }) as Record<string, unknown>[];
    for (const l of all) {
      if (l.status === "current" || l.status === "repaid") expect(l.daysOverdue).toBe(0);
      if (l.status === "repaid") expect(l.outstanding).toBe(0);
      if (l.status === "overdue") expect(l.daysOverdue as number).toBeLessThan(90);
    }
    const closed = generateTestData({
      entity: "account",
      count: 5,
      overrides: { status: "closed" },
    }) as Record<string, unknown>[];
    expect(closed.every((a) => a.balance === 0)).toBe(true);
    const fixed = generateTestData({
      entity: "loan",
      count: 3,
      overrides: { status: "defaulted", daysOverdue: 5 },
    }) as Record<string, unknown>[];
    expect(fixed.every((l) => l.daysOverdue === 5)).toBe(true); // caller wins
    const de = generateTestData({ entity: "customer", count: 10, overrides: { country: "DE" } }) as Record<
      string,
      string
    >[];
    expect(de.every((c) => ["Berlin", "Munich", "Frankfurt"].includes(c.city!))).toBe(true);
    const policies = generateTestData({ entity: "policy", count: 20, seed: 5 }) as Record<string, string>[];
    expect(policies.every((p) => p.endDate! > p.startDate!)).toBe(true);
  });

  it("builds linked customers, accounts and transactions whose balances add up", () => {
    for (const seed of [1, 2, 3, 42]) {
      const d = generateBankDataSet({
        customers: 8,
        accountsPerCustomer: 2,
        transactionsPerAccount: 12,
        seed,
      });
      expect(d.customers).toHaveLength(8);
      expect(d.accounts).toHaveLength(16);
      expect(checkBankDataSet(d)).toEqual([]);
    }
    const a = generateBankDataSet({ customers: 2, seed: 7 });
    const b = generateBankDataSet({ customers: 2, seed: 7 });
    expect(a).toEqual(b); // deterministic
    const il = generateBankDataSet({ customers: 2, country: "IL", seed: 1 });
    expect(il.accounts.every((x) => x.currency === "ILS")).toBe(true);
  });
});

const notesApi: OpenApiDoc = {
  openapi: "3.0.3",
  info: { title: "Notes", version: "1" },
  paths: {
    "/notes": {
      get: {
        operationId: "listNotes",
        responses: {
          "200": {
            description: "ok",
            content: {
              "application/json": { schema: { type: "array", items: { $ref: "#/components/schemas/Note" } } },
            },
          },
        },
      },
      post: {
        operationId: "createNote",
        requestBody: {
          required: true,
          content: { "application/json": { schema: { $ref: "#/components/schemas/NewNote" } } },
        },
        responses: {
          "201": {
            description: "ok",
            content: { "application/json": { schema: { $ref: "#/components/schemas/Note" } } },
          },
        },
      },
    },
    "/notes/{id}": {
      get: {
        operationId: "getNote",
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
        responses: {
          "200": {
            description: "ok",
            content: { "application/json": { schema: { $ref: "#/components/schemas/Note" } } },
          },
        },
      },
      patch: {
        operationId: "updateNote",
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
        responses: {
          "200": {
            description: "ok",
            content: { "application/json": { schema: { $ref: "#/components/schemas/Note" } } },
          },
        },
      },
      delete: {
        operationId: "deleteNote",
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
        responses: { "204": { description: "gone" } },
      },
    },
  },
  components: {
    schemas: {
      NewNote: { type: "object", required: ["text"], properties: { text: { type: "string" } } },
      Note: { type: "object", properties: { id: { type: "string" }, text: { type: "string" } } },
    },
  },
} as unknown as OpenApiDoc;

describe("stateful mocks", () => {
  it("remembers created records and serves seeded data", async () => {
    const m = await startMockServer(notesApi, {
      stateful: true,
      data: { "/notes": [{ id: "n-0", text: "seeded" }] },
    });
    try {
      const j = (p: string, init?: RequestInit) =>
        fetch(m.url + p, init).then(async (r) => ({
          status: r.status,
          body: await r.text().then((t) => (t ? JSON.parse(t) : null)),
        }));
      const created = await j("/notes", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: "hello" }),
      });
      expect(created.status).toBe(201);
      expect(created.body.text).toBe("hello");
      const id = created.body.id;
      expect((await j(`/notes/${id}`)).body.text).toBe("hello");
      expect((await j("/notes")).body.map((n: { text: string }) => n.text)).toEqual(["seeded", "hello"]);
      expect(
        (
          await j(`/notes/${id}`, {
            method: "PATCH",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ text: "edited" }),
          })
        ).body.text,
      ).toBe("edited");
      expect((await j(`/notes/${id}`, { method: "DELETE" })).status).toBe(204);
      expect((await j(`/notes/${id}`)).status).toBe(404);
      expect(
        (await j("/notes", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }))
          .status,
      ).toBe(400); // still validates
    } finally {
      await m.close();
    }
  });
});
