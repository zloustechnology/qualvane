import type { ApiStep, JsonSchema, NewTestCase } from "@qualvane/core";
import {
  listOperations,
  type OpenApiDoc,
  type Operation,
  rng,
  seedFrom,
  successCode,
  synth,
} from "@qualvane/mock";

/**
 * Deterministic test-case designer: derives API regression cases from an OpenAPI document.
 * Produces, per operation:
 *  - a happy-path case (valid input, expected success code, response schema check)
 *  - negative cases for missing required body fields (max 3 per operation)
 *  - boundary cases for numeric fields with a minimum/exclusiveMinimum (e.g. negative amounts)
 *  - an auth case (no credentials -> 401/403) when the operation requires auth
 * GET-by-id operations are chained after the matching list operation to use a real id.
 */

const BAD_REQUEST = [400, 422];

function step(partial: Omit<ApiStep, "headers" | "query" | "capture"> & Partial<ApiStep>): ApiStep {
  return { headers: {}, query: {}, capture: {}, ...partial };
}

function fillPath(op: Operation, values: Record<string, string>): string {
  return op.path.replace(/\{([^}]+)\}/g, (_, n: string) => values[n] ?? `{{${n}}}`);
}

function requiredQuery(op: Operation, seed: string): Record<string, string> {
  const r = rng(seedFrom(seed));
  const q: Record<string, string> = {};
  for (const p of op.parameters.filter((p) => p.in === "query" && p.required)) {
    q[p.name] = String(synth(p.schema, r, { name: p.name }));
  }
  return q;
}

function propsOf(schema: JsonSchema | undefined): { props: Record<string, JsonSchema>; required: string[] } {
  if (!schema) return { props: {}, required: [] };
  const props: Record<string, JsonSchema> = { ...(schema.properties ?? {}) };
  const required = [...(schema.required ?? [])];
  for (const s of schema.allOf ?? []) {
    const sub = propsOf(s);
    Object.assign(props, sub.props);
    required.push(...sub.required);
  }
  return { props, required };
}

/** Finds a list operation whose path is the parent of a `/{id}` path, and the item id property. */
function listParent(
  op: Operation,
  all: Operation[],
): { list: Operation; param: string; idProp: string } | null {
  const m = /^(.*)\/\{([^}]+)\}$/.exec(op.path);
  if (!m) return null;
  const list = all.find((o) => o.method === "GET" && o.path === m[1]);
  if (!list) return null;
  const schema = list.responses[successCode(list)];
  const items = schema?.type === "array" ? schema.items : undefined;
  const { props } = propsOf(items);
  const idProp = "id" in props ? "id" : Object.keys(props).find((k) => /id$/i.test(k));
  return idProp ? { list, param: m[2]!, idProp } : null;
}

export interface DesignOptions {
  /** Limit to these operationIds or tags. */
  include?: { operationIds?: string[]; tags?: string[] };
  seed?: number;
}

export function designCasesFromOpenApi(
  doc: OpenApiDoc,
  projectId: string,
  opts: DesignOptions = {},
): NewTestCase[] {
  const all = listOperations(doc);
  const ops = all.filter(
    (o) =>
      (!opts.include?.operationIds || opts.include.operationIds.includes(o.operationId)) &&
      (!opts.include?.tags || o.tags.some((t) => opts.include!.tags!.includes(t))),
  );
  const cases: NewTestCase[] = [];
  const seed = opts.seed ?? 42;

  for (const op of ops) {
    const code = Number(successCode(op));
    const respSchema = op.responses[String(code)] ?? undefined;
    const label = `${op.method} ${op.path}`;
    const r = rng(seedFrom(`${seed}:${op.operationId}`));
    const body = op.requestBody ? synth(op.requestBody.schema, r) : undefined;
    const query = requiredQuery(op, `${seed}:${op.operationId}:q`);
    const tags = ["openapi", op.operationId, ...op.tags];
    const base = {
      projectId,
      requirementId: null,
      type: "api" as const,
      origin: "openapi" as const,
    };

    // Path params: chain from list op when possible, else synthetic values.
    const prelude: ApiStep[] = [];
    const pathValues: Record<string, string> = {};
    const parent = listParent(op, all);
    if (parent) {
      prelude.push(
        step({
          name: `find an existing item via ${parent.list.method} ${parent.list.path}`,
          method: parent.list.method,
          path: parent.list.path,
          query: requiredQuery(parent.list, `${seed}:${parent.list.operationId}:q`),
          expect: { status: Number(successCode(parent.list)), bodyEquals: {} },
          capture: { [parent.param]: `$[0].${parent.idProp}` },
        }),
      );
    } else {
      for (const p of op.parameters.filter((p) => p.in === "path")) {
        pathValues[p.name] = String(
          synth(p.schema, rng(seedFrom(`${seed}:${op.operationId}:${p.name}`)), { name: p.name }),
        );
      }
    }
    const path = fillPath(op, pathValues);

    // 1. Happy path
    cases.push({
      ...base,
      title: `${label} succeeds with valid input`,
      intent: `${op.summary || op.operationId}: a valid request returns ${code} and a response matching the contract.`,
      priority: op.method === "GET" ? "p2" : "p1",
      tags: [...tags, "happy-path", "smoke"],
      dedupeKey: `${op.operationId}:happy`,
      definition: {
        kind: "api",
        steps: [
          ...prelude,
          step({
            name: label,
            method: op.method,
            path,
            query,
            ...(body !== undefined ? { body } : {}),
            expect: { status: code, ...(respSchema ? { bodySchema: respSchema } : {}), bodyEquals: {} },
          }),
        ],
      },
    });

    // 2. Missing required body fields
    if (op.requestBody && body && typeof body === "object" && !Array.isArray(body)) {
      const { required } = propsOf(op.requestBody.schema);
      for (const field of required.slice(0, 3)) {
        const without = { ...(body as Record<string, unknown>) };
        delete without[field];
        cases.push({
          ...base,
          title: `${label} rejects a request without "${field}"`,
          intent: `The required field "${field}" is enforced; the API must refuse the request and change nothing.`,
          priority: "p2",
          tags: [...tags, "negative", "validation"],
          dedupeKey: `${op.operationId}:missing:${field}`,
          definition: {
            kind: "api",
            steps: [
              ...prelude,
              step({
                name: `${label} without ${field}`,
                method: op.method,
                path,
                query,
                body: without,
                expect: { status: BAD_REQUEST, bodyEquals: {} },
              }),
            ],
          },
        });
      }

      // 3. Numeric lower bounds (e.g. amounts must be positive)
      const { props } = propsOf(op.requestBody.schema);
      for (const [field, s] of Object.entries(props)) {
        const t = Array.isArray(s.type) ? s.type[0] : s.type;
        if (t !== "number" && t !== "integer") continue;
        const bound =
          typeof s.exclusiveMinimum === "number"
            ? s.exclusiveMinimum
            : s.minimum !== undefined
              ? s.minimum - (t === "integer" ? 1 : 0.01)
              : null;
        if (bound === null) continue;
        const values = Array.from(new Set([Math.round(bound * 100) / 100, -1]));
        for (const v of values) {
          cases.push({
            ...base,
            title: `${label} rejects ${field} = ${v}`,
            intent: `"${field}" below its allowed minimum must be refused (boundary check). Critical for money fields.`,
            priority: /amount|balance|price|premium|principal/i.test(field) ? "p0" : "p1",
            tags: [...tags, "negative", "boundary"],
            dedupeKey: `${op.operationId}:min:${field}:${v}`,
            definition: {
              kind: "api",
              steps: [
                ...prelude,
                step({
                  name: `${label} with ${field}=${v}`,
                  method: op.method,
                  path,
                  query,
                  body: { ...(body as Record<string, unknown>), [field]: v },
                  expect: { status: BAD_REQUEST, bodyEquals: {} },
                }),
              ],
            },
          });
        }
      }
    }

    // 4. Authentication required
    if (op.requiresAuth) {
      cases.push({
        ...base,
        title: `${label} refuses unauthenticated requests`,
        intent: "Without credentials the API must answer 401/403 and disclose no data.",
        priority: "p0",
        tags: [...tags, "security", "auth"],
        dedupeKey: `${op.operationId}:noauth`,
        definition: {
          kind: "api",
          steps: [
            step({
              name: `${label} without credentials`,
              method: op.method,
              path: fillPath(
                op,
                Object.fromEntries(op.parameters.filter((p) => p.in === "path").map((p) => [p.name, "1"])),
              ),
              query,
              headers: { authorization: "" },
              ...(body !== undefined ? { body } : {}),
              expect: { status: [401, 403], bodyEquals: {} },
            }),
          ],
        },
      });
    }
  }
  return cases;
}
