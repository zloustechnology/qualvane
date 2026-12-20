import { type ApiStep, type PerfTestDefinition, readPath, type StepLog, sha256 } from "@qualvane/core";
import type { ExecuteResult } from "./execute.js";
import { render } from "./execute.js";

export interface StepMetrics {
  step: string;
  requests: number;
  errors: number;
  p50: number;
  p90: number;
  p95: number;
  p99: number;
  max: number;
  /** Most common unexpected status or error, for the report. */
  topError: string | null;
}

export interface PerfMetrics {
  durationSec: number;
  iterations: number;
  requests: number;
  errors: number;
  errorRatePct: number;
  rps: number;
  p50: number;
  p95: number;
  p99: number;
  steps: StepMetrics[];
}

export function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[i]!);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Runs a load test: each virtual user repeats the flow until the duration ends. Requests are lean (status
 * and captures only); response bodies are not stored. Use only against environments you are allowed to load.
 */
export async function executePerfTest(
  def: PerfTestDefinition,
  opts: { baseUrl: string; headers?: Record<string, string>; fetchImpl?: typeof fetch; timeoutMs?: number },
): Promise<ExecuteResult & { metrics: PerfMetrics }> {
  const f = opts.fetchImpl ?? fetch;
  const base = opts.baseUrl.endsWith("/") ? opts.baseUrl : `${opts.baseUrl}/`;
  const samples = def.steps.map(() => [] as number[]);
  const errors = def.steps.map(() => new Map<string, number>());
  let iterations = 0;
  const started = performance.now();
  const deadline = started + def.durationSec * 1000;

  const once = async (step: ApiStep, i: number, vars: Record<string, unknown>): Promise<boolean> => {
    const url = new URL(String(render(step.path, vars)).replace(/^\//, ""), base);
    for (const [k, v] of Object.entries(step.query ?? {})) url.searchParams.set(k, String(render(v, vars)));
    const headers: Record<string, string> = { ...(opts.headers ?? {}) };
    for (const [k, v] of Object.entries(step.headers ?? {})) headers[k] = String(render(v, vars));
    const body = step.body === undefined ? undefined : render(step.body, vars);
    if (body !== undefined) headers["content-type"] ??= "application/json";
    const t0 = performance.now();
    let problem: string | null = null;
    try {
      const res = await f(url, {
        method: step.method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(opts.timeoutMs ?? 15_000),
      });
      const expected = Array.isArray(step.expect.status) ? step.expect.status : [step.expect.status];
      const needJson = Object.keys(step.capture ?? {}).length > 0;
      const text = await res.text();
      if (!expected.includes(res.status)) problem = `HTTP ${res.status}`;
      else if (needJson) {
        const json = text ? JSON.parse(text) : undefined;
        for (const [name, p] of Object.entries(step.capture ?? {})) vars[name] = readPath(json, p);
      }
    } catch (e) {
      problem =
        (e as Error).name === "TimeoutError"
          ? "timeout"
          : `${(e as Error).name}: ${(e as Error).message}`.slice(0, 120);
    }
    samples[i]!.push(performance.now() - t0);
    if (problem) errors[i]!.set(problem, (errors[i]!.get(problem) ?? 0) + 1);
    return problem === null;
  };

  const vu = async (n: number) => {
    if (def.rampUpSec > 0) await sleep((def.rampUpSec * 1000 * n) / def.virtualUsers);
    while (performance.now() < deadline) {
      const vars: Record<string, unknown> = { vu: n, iteration: iterations };
      for (let i = 0; i < def.steps.length; i++) {
        if (!(await once(def.steps[i]!, i, vars))) break;
      }
      iterations++;
      if (def.thinkTimeMs) await sleep(def.thinkTimeMs);
    }
  };
  await Promise.all(Array.from({ length: def.virtualUsers }, (_, n) => vu(n)));

  const elapsed = (performance.now() - started) / 1000;
  const all = samples.flat().sort((a, b) => a - b);
  const errCount = errors.reduce((n, m) => n + [...m.values()].reduce((a, b) => a + b, 0), 0);
  const steps: StepMetrics[] = def.steps.map((s, i) => {
    const xs = [...samples[i]!].sort((a, b) => a - b);
    const top = [...errors[i]!.entries()].sort((a, b) => b[1] - a[1])[0];
    return {
      step: `${s.method} ${s.path}`,
      requests: xs.length,
      errors: [...errors[i]!.values()].reduce((a, b) => a + b, 0),
      p50: percentile(xs, 50),
      p90: percentile(xs, 90),
      p95: percentile(xs, 95),
      p99: percentile(xs, 99),
      max: Math.round(xs[xs.length - 1] ?? 0),
      topError: top ? `${top[0]} (${top[1]}x)` : null,
    };
  });
  const metrics: PerfMetrics = {
    durationSec: Math.round(elapsed * 10) / 10,
    iterations,
    requests: all.length,
    errors: errCount,
    errorRatePct: all.length ? Math.round((errCount / all.length) * 10000) / 100 : 100,
    rps: Math.round((all.length / Math.max(elapsed, 0.001)) * 10) / 10,
    p50: percentile(all, 50),
    p95: percentile(all, 95),
    p99: percentile(all, 99),
    steps,
  };

  const t = def.thresholds;
  const logs: StepLog[] = steps.map((m) => ({
    step: `${m.step} under load (${def.virtualUsers} users, ${def.durationSec}s)`,
    request: { method: "PERF", url: m.step, headers: {} },
    response: { status: 0, headers: {}, durationMs: m.p95, body: m },
    assertions: [{ name: `p95 <= ${t.p95Ms} ms`, ok: m.p95 <= t.p95Ms, expected: t.p95Ms, actual: m.p95 }],
    error: null,
  }));
  const total: StepLog = {
    step: "whole flow",
    request: { method: "PERF", url: opts.baseUrl, headers: {} },
    response: { status: 0, headers: {}, durationMs: metrics.p95, body: { ...metrics, steps: undefined } },
    assertions: [
      {
        name: `error rate <= ${t.errorRatePct}%`,
        ok: metrics.errorRatePct <= t.errorRatePct,
        expected: t.errorRatePct,
        actual: metrics.errorRatePct,
      },
      ...(t.minRps !== undefined
        ? [
            {
              name: `throughput >= ${t.minRps} req/s`,
              ok: metrics.rps >= t.minRps,
              expected: t.minRps,
              actual: metrics.rps,
            },
          ]
        : []),
    ],
    error:
      metrics.requests > 0 && metrics.errors === metrics.requests
        ? `PerfError: every request failed (${steps.find((s) => s.topError)?.topError ?? "unknown"})`
        : null,
  };
  logs.push(total);
  const failed = logs.flatMap((l) =>
    l.assertions.filter((a) => !a.ok).map((a) => `${l.request.url}:${a.name.split(" ")[0]}`),
  );
  const status: ExecuteResult["status"] = total.error ? "error" : failed.length ? "failed" : "passed";
  return {
    status,
    durationMs: Math.round(elapsed * 1000),
    logs,
    failureSignature:
      status === "passed"
        ? null
        : sha256(`perf:${failed.sort().join(",")}:${total.error ?? ""}`).slice(0, 16),
    metrics,
  };
}
