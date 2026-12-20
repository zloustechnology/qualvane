import { randomUUID } from "node:crypto";
import {
  type ApiStep,
  type ApiTestDefinition,
  type JsonSchema,
  mask,
  type ResultStatus,
  readPath,
  type StepLog,
  sha256,
  validateSchema,
} from "@qualvane/core";

export interface ExecuteOptions {
  baseUrl: string;
  /** Initial variables available to {{var}} templates. */
  vars?: Record<string, unknown>;
  /** Headers added to every request (e.g. Authorization). Never stored unmasked. */
  headers?: Record<string, string>;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export interface ExecuteResult {
  status: ResultStatus;
  durationMs: number;
  logs: StepLog[];
  /** Stable hash of what failed, used to group duplicate defects. Null when passed. */
  failureSignature: string | null;
}

const TEMPLATE = /\{\{\s*([$\w.]+)\s*\}\}/g;

function builtin(name: string): unknown {
  switch (name) {
    case "$uuid":
      return randomUUID();
    case "$now":
      return new Date().toISOString();
    case "$timestamp":
      return Date.now();
    default:
      return undefined;
  }
}

/** Replaces {{var}} in strings. A string that is exactly one template keeps the variable's type. */
export function render(value: unknown, vars: Record<string, unknown>): unknown {
  if (typeof value === "string") {
    const whole = /^\{\{\s*([$\w.]+)\s*\}\}$/.exec(value);
    if (whole) {
      const v = whole[1]!.startsWith("$") ? builtin(whole[1]!) : readPath(vars, `$.${whole[1]}`);
      return v === undefined ? value : v;
    }
    return value.replace(TEMPLATE, (m, name: string) => {
      const v = name.startsWith("$") ? builtin(name) : readPath(vars, `$.${name}`);
      return v === undefined ? m : String(v);
    });
  }
  if (Array.isArray(value)) return value.map((v) => render(v, vars));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = render(v, vars);
    return out;
  }
  return value;
}

function headersToObject(h: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  h.forEach((v, k) => {
    out[k] = v;
  });
  return out;
}

async function runStep(
  step: ApiStep,
  vars: Record<string, unknown>,
  opts: ExecuteOptions,
): Promise<{ log: StepLog; ok: boolean }> {
  const f = opts.fetchImpl ?? fetch;
  const path = String(render(step.path, vars));
  const url = new URL(
    path.replace(/^\//, ""),
    opts.baseUrl.endsWith("/") ? opts.baseUrl : `${opts.baseUrl}/`,
  );
  for (const [k, v] of Object.entries(step.query ?? {})) url.searchParams.set(k, String(render(v, vars)));
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  for (const [k, v] of Object.entries(step.headers ?? {})) headers[k] = String(render(v, vars));
  const body = step.body === undefined ? undefined : render(step.body, vars);
  if (body !== undefined) headers["content-type"] ??= "application/json";

  const log: StepLog = {
    step: step.name,
    request: { method: step.method, url: url.toString(), headers: mask(headers), body: mask(body) },
    response: null,
    assertions: [],
    error: null,
  };
  const started = performance.now();
  try {
    const res = await f(url, {
      method: step.method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(opts.timeoutMs ?? 15_000),
    });
    const text = await res.text();
    let json: unknown = text;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {
      /* keep text */
    }
    log.response = {
      status: res.status,
      headers: mask(headersToObject(res.headers)),
      body: mask(json),
      durationMs: Math.round(performance.now() - started),
    };

    const expected = Array.isArray(step.expect.status) ? step.expect.status : [step.expect.status];
    log.assertions.push({ name: "status", ok: expected.includes(res.status), expected, actual: res.status });
    if (step.expect.bodySchema && expected.includes(res.status)) {
      const errors = validateSchema(step.expect.bodySchema as JsonSchema, json);
      log.assertions.push({
        name: "body matches schema",
        ok: errors.length === 0,
        expected: "valid",
        actual: errors,
      });
    }
    for (const [p, want] of Object.entries(step.expect.bodyEquals ?? {})) {
      const got = readPath(json, p);
      const w = render(want, vars);
      log.assertions.push({
        name: `${p} equals`,
        ok: JSON.stringify(got) === JSON.stringify(w),
        expected: w,
        actual: got,
      });
    }
    for (const [name, p] of Object.entries(step.capture ?? {})) vars[name] = readPath(json, p);
  } catch (e) {
    log.error =
      e instanceof Error
        ? `${e.name}: ${e.message}${e.cause ? ` (${String((e.cause as Error).message ?? e.cause)})` : ""}`
        : String(e);
  }
  return { log, ok: log.error === null && log.assertions.every((a) => a.ok) };
}

/** Executes an API test definition step by step. Stops at the first failing step. */
export async function executeApiTest(def: ApiTestDefinition, opts: ExecuteOptions): Promise<ExecuteResult> {
  const vars: Record<string, unknown> = { ...(opts.vars ?? {}) };
  const logs: StepLog[] = [];
  const started = performance.now();
  let status: ResultStatus = "passed";
  let signature: string | null = null;
  for (const step of def.steps) {
    const { log, ok } = await runStep(step, vars, opts);
    logs.push(log);
    if (!ok) {
      status = log.error ? "error" : "failed";
      const failed = log.assertions.filter((a) => !a.ok).map((a) => a.name);
      signature = sha256(
        JSON.stringify({
          method: step.method,
          path: step.path,
          failed,
          status: log.response?.status ?? null,
          error: log.error ? log.error.split(":")[0] : null,
        }),
      ).slice(0, 16);
      break;
    }
  }
  return { status, durationMs: Math.round(performance.now() - started), logs, failureSignature: signature };
}
