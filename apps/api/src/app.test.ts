import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import { createOfflineLLM } from "@qualvane/agents";
import { DEMO_TOKEN, type DemoBank, demoBankOpenApi, startDemoBank } from "@qualvane/demo-bank";
import { Platform } from "@qualvane/platform";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp, openApiDocument } from "./app.js";
import { bootstrapIfEmpty } from "./config.js";

let platform: Platform;
let app: ReturnType<typeof createApp>;
let key: string;
let bank: DemoBank;

beforeAll(async () => {
  platform = await Platform.create({ evidenceSigningKey: "k", llm: createOfflineLLM() });
  key = (await bootstrapIfEmpty(platform))!;
  app = createApp(platform);
  bank = await startDemoBank({ bugs: { negativeTransfer: true } });
});
afterAll(async () => {
  await bank.close();
  await platform.close();
});

const call = async (method: string, path: string, body?: unknown, k = key) => {
  const res = await app.request(path, {
    method,
    headers: { authorization: `Bearer ${k}`, "content-type": "application/json" },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  // biome-ignore lint/suspicious/noExplicitAny: test helper returns arbitrary JSON
  return { status: res.status, json: (await res.json()) as any };
};

describe("REST API", () => {
  it("requires an API key", async () => {
    expect((await call("GET", "/v1/projects", undefined, "wrong")).status).toBe(401);
    expect((await app.request("/health")).status).toBe(200);
  });

  it("runs the core flow over HTTP", async () => {
    const p = await call("POST", "/v1/projects", {
      name: "Bank",
      baseUrl: bank.url,
      openapi: demoBankOpenApi,
    });
    expect(p.status).toBe(201);
    const req = await call("POST", "/v1/requirements", {
      projectId: p.json.id,
      title: "Transfer money",
      description: "fast",
    });
    const review = await call("POST", `/v1/requirements/${req.json.id}/review`);
    expect(review.json.score).toBeLessThan(60);
    const gen = await call("POST", `/v1/projects/${p.json.id}/test-cases/generate`, {});
    expect(gen.status).toBe(201);
    await call("POST", "/v1/test-cases/approve", { ids: gen.json.map((c: { id: string }) => c.id) });
    const v = await call("POST", `/v1/projects/${p.json.id}/verify-change`, {
      authHeader: `Bearer ${DEMO_TOKEN}`,
    });
    expect(v.json.verdict).toBe("fail");
    expect(v.json.defects.length).toBeGreaterThan(0);
    const d = await call("GET", `/v1/defects/${v.json.defects[0].key}`);
    expect(d.json.status).toBe("new");
    const bad = await call("PATCH", `/v1/defects/${d.json.id}`, { status: "verified" });
    expect(bad.status).toBe(400);
    const ev = await call("GET", "/v1/evidence/verify");
    expect(ev.json.valid).toBe(true);
  });

  it("validates input", async () => {
    expect((await call("POST", "/v1/projects", {})).status).toBe(400);
    expect((await call("GET", "/v1/projects/nope")).status).toBe(404);
  });
});

describe("self-test: the platform tests its own API", () => {
  it("generates and passes tests from its own OpenAPI document", async () => {
    const server = serve({ fetch: app.fetch, port: 0 });
    await new Promise((r) => server.once("listening", r));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const p = await call("POST", "/v1/projects", {
        name: "Self",
        baseUrl: url,
        openapi: openApiDocument(),
      });
      const gen = await call("POST", `/v1/projects/${p.json.id}/test-cases/generate`, {});
      expect(gen.json.length).toBeGreaterThanOrEqual(8);
      await call("POST", "/v1/test-cases/approve", { ids: gen.json.map((c: { id: string }) => c.id) });
      const run = await call("POST", `/v1/projects/${p.json.id}/runs`, { authHeader: `Bearer ${key}` });
      const failures = run.json.results
        .filter((r: { status: string }) => r.status !== "passed")
        .map((r: { logs: { step: string; response: unknown }[] }) => r.logs.at(-1));
      expect(failures).toEqual([]);
    } finally {
      await new Promise((r) => server.close(r));
    }
  });
});
