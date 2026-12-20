/**
 * Small JSON Schema validator covering the subset that OpenAPI 3.0/3.1 response schemas use in practice.
 * Kept dependency-free so generated tests and the runner share identical semantics.
 */

export type JsonSchema = {
  type?: string | string[];
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
  enum?: unknown[];
  const?: unknown;
  format?: string;
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number | boolean;
  exclusiveMaximum?: number | boolean;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  minItems?: number;
  maxItems?: number;
  nullable?: boolean;
  oneOf?: JsonSchema[];
  anyOf?: JsonSchema[];
  allOf?: JsonSchema[];
  additionalProperties?: boolean | JsonSchema;
  example?: unknown;
  default?: unknown;
  description?: string;
  $ref?: string;
  [k: string]: unknown;
};

export interface SchemaError {
  path: string;
  message: string;
}

function typeOf(v: unknown): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  if (typeof v === "number") return Number.isInteger(v) ? "integer" : "number";
  return typeof v;
}

function typeMatches(expected: string, v: unknown): boolean {
  const t = typeOf(v);
  if (expected === "number") return t === "number" || t === "integer";
  return t === expected;
}

const FORMATS: Record<string, (s: string) => boolean> = {
  "date-time": (s) => !Number.isNaN(Date.parse(s)) && /\d{4}-\d{2}-\d{2}T/.test(s),
  date: (s) => /^\d{4}-\d{2}-\d{2}$/.test(s),
  email: (s) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(s),
  uuid: (s) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s),
  uri: (s) => /^[a-z][a-z0-9+.-]*:/i.test(s),
};

export function validateSchema(schema: JsonSchema | undefined, value: unknown, path = "$"): SchemaError[] {
  if (!schema || typeof schema !== "object") return [];
  const errs: SchemaError[] = [];
  const err = (message: string, p = path) => errs.push({ path: p, message });

  if (value === null && schema.nullable) return [];
  if (schema.allOf) for (const s of schema.allOf) errs.push(...validateSchema(s, value, path));
  if (schema.anyOf && !schema.anyOf.some((s) => validateSchema(s, value, path).length === 0)) {
    err("does not match anyOf");
  }
  if (schema.oneOf) {
    const n = schema.oneOf.filter((s) => validateSchema(s, value, path).length === 0).length;
    if (n !== 1) err(`matches ${n} of oneOf (expected 1)`);
  }
  if (schema.const !== undefined && JSON.stringify(schema.const) !== JSON.stringify(value))
    err("not equal to const");
  if (schema.enum && !schema.enum.some((e) => JSON.stringify(e) === JSON.stringify(value))) {
    err(`not one of ${JSON.stringify(schema.enum)}`);
  }
  if (schema.type) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((t) => typeMatches(t, value))) {
      err(`expected ${types.join("|")}, got ${typeOf(value)}`);
      return errs;
    }
  }
  if (typeof value === "number") {
    if (schema.minimum !== undefined && value < schema.minimum) err(`< minimum ${schema.minimum}`);
    if (schema.maximum !== undefined && value > schema.maximum) err(`> maximum ${schema.maximum}`);
    if (typeof schema.exclusiveMinimum === "number" && value <= schema.exclusiveMinimum)
      err(`<= exclusiveMinimum ${schema.exclusiveMinimum}`);
    if (typeof schema.exclusiveMaximum === "number" && value >= schema.exclusiveMaximum)
      err(`>= exclusiveMaximum ${schema.exclusiveMaximum}`);
  }
  if (typeof value === "string") {
    if (schema.minLength !== undefined && value.length < schema.minLength)
      err(`shorter than ${schema.minLength}`);
    if (schema.maxLength !== undefined && value.length > schema.maxLength)
      err(`longer than ${schema.maxLength}`);
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) err(`does not match ${schema.pattern}`);
    const f = schema.format ? FORMATS[schema.format] : undefined;
    if (f && !f(value)) err(`invalid ${schema.format}`);
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems)
      err(`fewer than ${schema.minItems} items`);
    if (schema.maxItems !== undefined && value.length > schema.maxItems)
      err(`more than ${schema.maxItems} items`);
    if (schema.items) {
      for (const [i, v] of value.entries()) errs.push(...validateSchema(schema.items, v, `${path}[${i}]`));
    }
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    for (const r of schema.required ?? []) if (!(r in obj)) err(`missing required property "${r}"`);
    const props = schema.properties ?? {};
    for (const [k, v] of Object.entries(obj)) {
      if (props[k]) errs.push(...validateSchema(props[k], v, `${path}.${k}`));
      else if (schema.additionalProperties === false) err(`unexpected property "${k}"`);
      else if (typeof schema.additionalProperties === "object")
        errs.push(...validateSchema(schema.additionalProperties, v, `${path}.${k}`));
    }
  }
  return errs;
}

/** Reads a value by a simple JSON path: `$`, `$.a.b`, `$.items[0].id`. */
export function readPath(value: unknown, path: string): unknown {
  if (path === "$") return value;
  const parts = path
    .replace(/^\$\.?/, "")
    .split(/\.|\[(\d+)\]/)
    .filter((p) => p !== undefined && p !== "");
  let cur: unknown = value;
  for (const p of parts) {
    if (cur == null) return undefined;
    cur = Array.isArray(cur) && /^\d+$/.test(p) ? cur[Number(p)] : (cur as Record<string, unknown>)[p];
  }
  return cur;
}
