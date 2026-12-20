import type { JsonSchema } from "@qualvane/core";
import { parse as parseYaml } from "yaml";

export type OpenApiDoc = {
  openapi?: string;
  info?: { title?: string; version?: string };
  servers?: { url: string }[];
  paths?: Record<string, Record<string, unknown>>;
  components?: { schemas?: Record<string, JsonSchema>; securitySchemes?: Record<string, unknown> };
  security?: Record<string, string[]>[];
  [k: string]: unknown;
};

export interface Parameter {
  name: string;
  in: "path" | "query" | "header" | "cookie";
  required: boolean;
  schema: JsonSchema;
}

export interface Operation {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD" | "OPTIONS";
  path: string;
  operationId: string;
  summary: string;
  tags: string[];
  parameters: Parameter[];
  requestBody: { required: boolean; schema: JsonSchema } | null;
  /** status code (as string, e.g. "200", "4XX", "default") -> response body schema (null if no JSON body) */
  responses: Record<string, JsonSchema | null>;
  requiresAuth: boolean;
}

/** Parses a JSON or YAML OpenAPI document. */
export function parseOpenApi(text: string | object): OpenApiDoc {
  const doc =
    typeof text === "string" ? (text.trim().startsWith("{") ? JSON.parse(text) : parseYaml(text)) : text;
  if (!doc || typeof doc !== "object" || !("paths" in doc))
    throw new Error("not an OpenAPI document (no paths)");
  return doc as OpenApiDoc;
}

/** Resolves local $refs (#/components/...) recursively. Cycles are cut and left as {}. */
export function deref<T>(doc: OpenApiDoc, value: T, seen: Set<string> = new Set()): T {
  if (Array.isArray(value)) return value.map((v) => deref(doc, v, seen)) as T;
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    if (typeof obj.$ref === "string") {
      const ref = obj.$ref;
      if (seen.has(ref) || !ref.startsWith("#/")) return {} as T;
      const target = ref
        .slice(2)
        .split("/")
        .reduce<unknown>(
          (acc, k) =>
            (acc as Record<string, unknown> | undefined)?.[k.replace(/~1/g, "/").replace(/~0/g, "~")],
          doc,
        );
      const next = new Set(seen);
      next.add(ref);
      return deref(doc, target, next) as T;
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) out[k] = deref(doc, v, seen);
    return out as T;
  }
  return value;
}

const METHODS = ["get", "post", "put", "patch", "delete", "head", "options"] as const;

function jsonSchemaOf(content: unknown): JsonSchema | null {
  if (!content || typeof content !== "object") return null;
  const c = content as Record<string, { schema?: JsonSchema }>;
  const key = Object.keys(c).find((k) => k.includes("json")) ?? Object.keys(c)[0];
  return key ? (c[key]?.schema ?? {}) : null;
}

export function listOperations(input: OpenApiDoc): Operation[] {
  const doc = deref(input, input);
  const ops: Operation[] = [];
  for (const [path, item] of Object.entries(doc.paths ?? {})) {
    const shared = (item.parameters as Parameter[] | undefined) ?? [];
    for (const m of METHODS) {
      const op = item[m] as Record<string, unknown> | undefined;
      if (!op) continue;
      const params = [...shared, ...((op.parameters as Parameter[] | undefined) ?? [])].map((p) => ({
        name: p.name,
        in: p.in,
        required: p.in === "path" ? true : Boolean(p.required),
        schema: p.schema ?? { type: "string" },
      }));
      const rb = op.requestBody as { required?: boolean; content?: unknown } | undefined;
      const responses: Record<string, JsonSchema | null> = {};
      for (const [code, r] of Object.entries((op.responses as Record<string, { content?: unknown }>) ?? {})) {
        responses[code] = jsonSchemaOf(r?.content);
      }
      const security = (op.security as unknown[] | undefined) ?? doc.security ?? [];
      ops.push({
        method: m.toUpperCase() as Operation["method"],
        path,
        operationId: (op.operationId as string) ?? `${m}_${path.replace(/[^a-zA-Z0-9]+/g, "_")}`,
        summary: (op.summary as string) ?? (op.description as string) ?? "",
        tags: (op.tags as string[]) ?? [],
        parameters: params,
        requestBody: rb ? { required: Boolean(rb.required), schema: jsonSchemaOf(rb.content) ?? {} } : null,
        responses,
        requiresAuth:
          Array.isArray(security) && security.some((s) => s && Object.keys(s as object).length > 0),
      });
    }
  }
  return ops;
}

/** Lowest 2xx response code, or "200". */
export function successCode(op: Operation): string {
  const codes = Object.keys(op.responses)
    .filter((c) => /^2\d\d$/.test(c))
    .sort();
  return codes[0] ?? (op.responses["2XX"] !== undefined ? "200" : "200");
}

/** Converts `/accounts/{id}` into a regex and param name list. */
export function pathMatcher(template: string): { re: RegExp; names: string[] } {
  const names: string[] = [];
  const src = template.replace(/[.*+?^${}()|[\]\\]/g, (c) => (c === "{" || c === "}" ? c : `\\${c}`));
  const re = new RegExp(
    `^${src.replace(/\{([^}]+)\}/g, (_, n: string) => {
      names.push(n);
      return "([^/]+)";
    })}/?$`,
  );
  return { re, names };
}
