import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { type JsonSchema, validateSchema } from "@qualvane/core";
import { listOperations, type OpenApiDoc, type Operation, pathMatcher, successCode } from "./openapi.js";
import { rng, seedFrom, synth } from "./synth.js";

export interface MockOverride {
  status: number;
  body?: unknown;
  headers?: Record<string, string>;
  /** Added latency in ms, to simulate slow dependencies. */
  delayMs?: number;
}

export interface MockServerOptions {
  port?: number;
  host?: string;
  seed?: number;
  /** operationId -> fixed response */
  overrides?: Record<string, MockOverride>;
  /** Validate incoming JSON bodies against the spec and return 400 on mismatch (default true). */
  validateRequests?: boolean;
  /** Return 401 when an operation requires auth and no Authorization header/API key is sent (default true). */
  enforceAuth?: boolean;
}

export interface MockServer {
  url: string;
  operations: Operation[];
  /** Requests received, newest last (masked bodies are the caller's job). */
  log: { method: string; path: string; status: number; operationId: string | null }[];
  setOverride(operationId: string, o: MockOverride | null): void;
  close(): Promise<void>;
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

function propsOf(schema: JsonSchema | null): Record<string, JsonSchema> {
  if (!schema) return {};
  const out: Record<string, JsonSchema> = { ...(schema.properties ?? {}) };
  for (const s of schema.allOf ?? []) Object.assign(out, propsOf(s));
  return out;
}

function merge(generated: unknown, request: unknown, schema: JsonSchema | null): unknown {
  const props = propsOf(schema);
  if (
    Object.keys(props).length === 0 ||
    !generated ||
    typeof generated !== "object" ||
    !request ||
    typeof request !== "object"
  )
    return generated;
  const out = { ...(generated as Record<string, unknown>) };
  for (const [k, v] of Object.entries(request as Record<string, unknown>)) if (k in props) out[k] = v;
  return out;
}

/** Serves any OpenAPI 3 document as a deterministic mock API. */
export async function startMockServer(doc: OpenApiDoc, opts: MockServerOptions = {}): Promise<MockServer> {
  const operations = listOperations(doc);
  const matchers = operations.map((op) => ({ op, ...pathMatcher(op.path) }));
  const overrides = new Map(Object.entries(opts.overrides ?? {}));
  const log: MockServer["log"] = [];
  const seed = opts.seed ?? 42;

  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://mock");
    const method = (req.method ?? "GET").toUpperCase();
    const send = (
      status: number,
      body: unknown,
      headers: Record<string, string> = {},
      opId: string | null = null,
    ) => {
      log.push({ method, path: url.pathname, status, operationId: opId });
      res.writeHead(status, { "content-type": "application/json", ...headers });
      res.end(body === undefined ? "" : JSON.stringify(body));
    };
    try {
      const m = matchers.find((x) => x.op.method === method && x.re.test(url.pathname));
      if (!m) return send(404, { error: "no such operation in spec", method, path: url.pathname });
      const { op } = m;
      const raw = await readBody(req);
      let body: unknown;
      if (raw) {
        try {
          body = JSON.parse(raw);
        } catch {
          return send(400, { error: "invalid JSON body" }, {}, op.operationId);
        }
      }
      const ov = overrides.get(op.operationId);
      if (ov) {
        if (ov.delayMs) await new Promise((r) => setTimeout(r, ov.delayMs));
        return send(ov.status, ov.body, ov.headers, op.operationId);
      }
      if (
        opts.enforceAuth !== false &&
        op.requiresAuth &&
        !req.headers.authorization &&
        !req.headers["x-api-key"]
      ) {
        return send(401, { error: "unauthorized" }, {}, op.operationId);
      }
      if (opts.validateRequests !== false) {
        if (op.requestBody?.required && body === undefined) {
          return send(400, { error: "request body required" }, {}, op.operationId);
        }
        if (body !== undefined && op.requestBody) {
          const errors = validateSchema(op.requestBody.schema, body);
          if (errors.length)
            return send(400, { error: "validation failed", details: errors }, {}, op.operationId);
        }
        for (const p of op.parameters.filter((p) => p.in === "query" && p.required)) {
          if (!url.searchParams.has(p.name)) {
            return send(400, { error: `missing query parameter ${p.name}` }, {}, op.operationId);
          }
        }
      }
      const code = successCode(op);
      const schema = op.responses[code] ?? null;
      const r = rng(seedFrom(`${seed}:${method}:${url.pathname}`));
      const generated = schema ? synth(schema, r) : undefined;
      const payload =
        method === "POST" || method === "PUT" || method === "PATCH"
          ? merge(generated, body, schema)
          : generated;
      return send(Number(code), payload, {}, op.operationId);
    } catch (e) {
      return send(500, { error: "mock error", message: (e as Error).message });
    }
  });

  await new Promise<void>((resolve) => server.listen(opts.port ?? 0, opts.host ?? "127.0.0.1", resolve));
  const addr = server.address() as AddressInfo;
  return {
    url: `http://${opts.host ?? "127.0.0.1"}:${addr.port}`,
    operations,
    log,
    setOverride(id, o) {
      if (o) overrides.set(id, o);
      else overrides.delete(id);
    },
    close: () => new Promise((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
  };
}
