import { describe, expect, it } from "vitest";
import { readPath, validateSchema } from "./jsonschema.js";

describe("validateSchema", () => {
  const schema = {
    type: "object",
    required: ["id", "amount"],
    properties: {
      id: { type: "string", format: "uuid" },
      amount: { type: "number", minimum: 0 },
      currency: { type: "string", enum: ["EUR", "USD"] },
      tags: { type: "array", items: { type: "string" } },
      note: { type: "string", nullable: true },
    },
  };
  it("accepts valid values", () => {
    expect(
      validateSchema(schema, {
        id: "8b3c1d1e-1a2b-4c3d-8e9f-0a1b2c3d4e5f",
        amount: 10.5,
        currency: "EUR",
        tags: ["a"],
        note: null,
      }),
    ).toEqual([]);
  });
  it("reports errors with paths", () => {
    const errs = validateSchema(schema, { id: "nope", amount: -1, currency: "GBP", tags: [1] });
    expect(errs.map((e) => e.path).sort()).toEqual(["$.amount", "$.currency", "$.id", "$.tags[0]"]);
  });
  it("reads paths", () => {
    expect(readPath({ a: { b: [{ c: 3 }] } }, "$.a.b[0].c")).toBe(3);
    expect(readPath({ a: 1 }, "$")).toEqual({ a: 1 });
    expect(readPath({ a: 1 }, "$.x.y")).toBeUndefined();
  });
});
