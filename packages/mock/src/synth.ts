import type { JsonSchema } from "@qualvane/core";
import { makeConsistent } from "./datasets.js";

/** Small seeded PRNG (mulberry32). Same seed, same data. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function seedFrom(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
}

type Rand = () => number;
const pick = <T>(r: Rand, xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
const int = (r: Rand, min: number, max: number) => Math.floor(r() * (max - min + 1)) + min;

const FIRST = [
  "Noa",
  "Ariel",
  "Maya",
  "Daniel",
  "Lea",
  "Omer",
  "Sara",
  "Yoni",
  "Emma",
  "Lucas",
  "Mia",
  "Leon",
];
const LAST = [
  "Levi",
  "Cohen",
  "Mizrahi",
  "Peretz",
  "Muller",
  "Schmidt",
  "Rossi",
  "Dubois",
  "Smith",
  "Garcia",
];
const CITIES = ["Tel Aviv", "Haifa", "Berlin", "Paris", "Madrid", "London", "New York", "Amsterdam"];
const CURRENCIES = ["EUR", "USD", "ILS", "GBP"];

function uuid(r: Rand): string {
  const h = () => int(r, 0, 15).toString(16);
  const s = Array.from({ length: 32 }, h);
  s[12] = "4";
  s[16] = ((int(r, 0, 3) & 0x3) | 0x8).toString(16);
  const j = s.join("");
  return `${j.slice(0, 8)}-${j.slice(8, 12)}-${j.slice(12, 16)}-${j.slice(16, 20)}-${j.slice(20)}`;
}

/** Synthetic IBAN with a valid mod-97 checksum (DE format). Clearly fake bank code 99999999. */
export function fakeIban(r: Rand): string {
  const bank = "99999999";
  const acct = Array.from({ length: 10 }, () => int(r, 0, 9)).join("");
  const bban = bank + acct;
  const numeric = `${bban}131400`; // D=13, E=14, "00"
  let rem = 0;
  for (const ch of numeric) rem = (rem * 10 + Number(ch)) % 97;
  const check = String(98 - rem).padStart(2, "0");
  return `DE${check}${bban}`;
}

function dateIn(r: Rand, yearFrom = 2020, yearTo = 2026): Date {
  const start = Date.UTC(yearFrom, 0, 1);
  const end = Date.UTC(yearTo, 11, 31);
  return new Date(start + Math.floor(r() * (end - start)));
}

/** Value by property name when the schema itself is too loose (finance-aware). */
function byName(name: string, r: Rand): unknown {
  const n = name.toLowerCase();
  if (n === "iban") return fakeIban(r);
  if (n.includes("email")) return `user${int(r, 1000, 9999)}@example.test`;
  if (n === "currency" || n.endsWith("currency")) return pick(r, CURRENCIES);
  if (n.includes("firstname") || n === "first_name") return pick(r, FIRST);
  if (n.includes("lastname") || n === "last_name" || n === "surname") return pick(r, LAST);
  if (n === "name" || n.endsWith("name")) return `${pick(r, FIRST)} ${pick(r, LAST)}`;
  if (n.includes("city")) return pick(r, CITIES);
  if (n.includes("phone")) return `+972-50-${int(r, 100, 999)}-${int(r, 1000, 9999)}`;
  if (n.includes("country")) return pick(r, ["IL", "DE", "FR", "ES", "GB", "US"]);
  if (n.includes("pan") || n.includes("cardnumber")) return `**** **** **** ${int(r, 1000, 9999)}`;
  return undefined;
}

export interface SynthOptions {
  /** property name hint for the current value */
  name?: string;
  depth?: number;
  /** Prefer `example`/`default` from the schema when present (default true). */
  useExamples?: boolean;
}

/** Generates a value that satisfies the schema (best effort for the supported subset). */
export function synth(schema: JsonSchema | undefined, r: Rand, opts: SynthOptions = {}): unknown {
  const depth = opts.depth ?? 0;
  if (!schema || depth > 8) return null;
  if (opts.useExamples !== false && schema.example !== undefined) return schema.example;
  if (opts.useExamples !== false && schema.default !== undefined) return schema.default;
  if (schema.const !== undefined) return schema.const;
  if (schema.enum?.length) return pick(r, schema.enum);
  if (schema.allOf?.length) {
    const merged: JsonSchema = { type: "object", properties: {}, required: [] };
    for (const s of schema.allOf) {
      Object.assign(merged.properties!, s.properties ?? {});
      merged.required!.push(...(s.required ?? []));
    }
    return synth(merged, r, { ...opts, depth: depth + 1 });
  }
  if (schema.oneOf?.length) return synth(schema.oneOf[0], r, { ...opts, depth: depth + 1 });
  if (schema.anyOf?.length) return synth(schema.anyOf[0], r, { ...opts, depth: depth + 1 });

  const type = Array.isArray(schema.type) ? schema.type.find((t) => t !== "null") : schema.type;
  const inferred = type ?? (schema.properties ? "object" : schema.items ? "array" : "string");

  switch (inferred) {
    case "object": {
      const out: Record<string, unknown> = {};
      for (const [k, s] of Object.entries(schema.properties ?? {})) {
        out[k] = synth(s, r, { ...opts, name: k, depth: depth + 1 });
      }
      return out;
    }
    case "array": {
      const min = schema.minItems ?? 1;
      const max = Math.max(min, Math.min(schema.maxItems ?? 3, 3));
      return Array.from({ length: int(r, min, max) }, () =>
        synth(schema.items, r, { ...opts, depth: depth + 1 }),
      );
    }
    case "integer":
    case "number": {
      const min =
        typeof schema.exclusiveMinimum === "number" ? schema.exclusiveMinimum + 1 : (schema.minimum ?? 0);
      const max =
        typeof schema.exclusiveMaximum === "number"
          ? schema.exclusiveMaximum - 1
          : (schema.maximum ?? min + 10_000);
      if (inferred === "integer") return int(r, Math.ceil(min), Math.floor(max));
      // Two decimals keeps values realistic for money, rates and percentages; clamp back into bounds.
      const v = Math.round((min + r() * (max - min)) * 100) / 100;
      return Math.min(max, Math.max(min, v));
    }
    case "boolean":
      return r() < 0.5;
    case "null":
      return null;
    default: {
      switch (schema.format) {
        case "uuid":
          return uuid(r);
        case "date-time":
          return dateIn(r).toISOString();
        case "date":
          return dateIn(r).toISOString().slice(0, 10);
        case "email":
          return `user${int(r, 1000, 9999)}@example.test`;
        case "uri":
          return `https://example.test/${int(r, 1, 999)}`;
      }
      const named = opts.name ? byName(opts.name, r) : undefined;
      if (typeof named === "string") return fit(named, schema);
      if (opts.name && /(^id$|Id$|_id$)/.test(opts.name))
        return fit(`${opts.name.replace(/Id$|_id$/, "")}_${int(r, 1000, 9999)}`, schema);
      return fit(`${opts.name ?? "value"}-${int(r, 100, 999)}`, schema);
    }
  }
}

function fit(s: string, schema: JsonSchema): string {
  let out = s;
  if (schema.maxLength !== undefined) out = out.slice(0, schema.maxLength);
  if (schema.minLength !== undefined) while (out.length < schema.minLength) out += "x";
  return out;
}

/** Built-in finance entities for `generate_test_data` requests by name. */
export const ENTITIES: Record<string, JsonSchema> = {
  customer: {
    type: "object",
    properties: {
      id: { type: "string", format: "uuid" },
      firstName: { type: "string" },
      lastName: { type: "string" },
      email: { type: "string", format: "email" },
      phone: { type: "string" },
      country: { type: "string" },
      city: { type: "string" },
      createdAt: { type: "string", format: "date-time" },
    },
  },
  account: {
    type: "object",
    properties: {
      id: { type: "string", format: "uuid" },
      iban: { type: "string" },
      currency: { type: "string" },
      balance: { type: "number", minimum: 0, maximum: 250000 },
      status: { type: "string", enum: ["active", "frozen", "closed"] },
      openedAt: { type: "string", format: "date" },
    },
  },
  transaction: {
    type: "object",
    properties: {
      id: { type: "string", format: "uuid" },
      amount: { type: "number", minimum: 0.01, maximum: 20000 },
      currency: { type: "string" },
      direction: { type: "string", enum: ["debit", "credit"] },
      counterpartyName: { type: "string" },
      counterpartyIban: { type: "string" },
      bookedAt: { type: "string", format: "date-time" },
    },
  },
  loan: {
    type: "object",
    properties: {
      id: { type: "string", format: "uuid" },
      principal: { type: "number", minimum: 1000, maximum: 500000 },
      currency: { type: "string" },
      interestRatePct: { type: "number", minimum: 0.5, maximum: 15 },
      termMonths: { type: "integer", minimum: 6, maximum: 360 },
      status: { type: "string", enum: ["current", "overdue", "defaulted", "repaid"] },
      daysOverdue: { type: "integer", minimum: 0, maximum: 180 },
    },
  },
  policy: {
    type: "object",
    properties: {
      id: { type: "string", format: "uuid" },
      product: { type: "string", enum: ["car", "home", "life", "travel", "health"] },
      premium: { type: "number", minimum: 10, maximum: 5000 },
      currency: { type: "string" },
      status: { type: "string", enum: ["quoted", "active", "lapsed", "cancelled"] },
      startDate: { type: "string", format: "date" },
    },
  },
};

export interface TestDataRequest {
  entity?: string;
  schema?: JsonSchema;
  count: number;
  seed?: number;
  /** Field overrides applied to every record, e.g. { status: "overdue", country: "DE" } */
  overrides?: Record<string, unknown>;
  /** Apply the entity's business rules so fields agree with each other (default true for built-in entities). */
  consistent?: boolean;
}

export function generateTestData(req: TestDataRequest): unknown[] {
  const schema = req.schema ?? (req.entity ? ENTITIES[req.entity] : undefined);
  if (!schema) throw new Error(`unknown entity "${req.entity}". Known: ${Object.keys(ENTITIES).join(", ")}`);
  const r = rng(req.seed ?? 42);
  const rows = Array.from({ length: Math.min(req.count, 10_000) }, () => {
    const v = synth(schema, r, { useExamples: false });
    return v && typeof v === "object" && !Array.isArray(v) ? { ...v, ...(req.overrides ?? {}) } : v;
  });
  return req.entity && !req.schema && req.consistent !== false
    ? makeConsistent(req.entity, rows, req.seed ?? 42, req.overrides ?? {})
    : rows;
}
