import { createOfflineLLM } from "@qualvane/agents";
import { DEMO_TOKEN, type DemoBank, demoBankOpenApi, startDemoBank } from "@qualvane/demo-bank";
import { Platform } from "@qualvane/platform";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "./app.js";
import { bootstrapIfEmpty } from "./config.js";

let platform: Platform;
let app: ReturnType<typeof createApp>;
let bank: DemoBank;
let auth: Record<string, string>;

beforeAll(async () => {
  platform = await Platform.create({ evidenceSigningKey: "k", llm: createOfflineLLM() });
  const key = (await bootstrapIfEmpty(platform))!;
  auth = { authorization: `Bearer ${key}`, "content-type": "application/json" };
  app = createApp(platform);
  bank = await startDemoBank();
});
afterAll(async () => {
  await bank.close();
  await platform.close();
});

const call = async <T = Record<string, unknown>>(method: string, path: string, body?: unknown) => {
  const res = await app.request(path, {
    method,
    headers: auth,
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: (res.status === 204 ? null : await res.json()) as T };
};

describe("jobs, schedules and webhooks over the API", () => {
  it("queues a run, schedules runs and manages webhooks", async () => {
    const p = await call("POST", "/v1/projects", {
      name: "Bank",
      baseUrl: bank.url,
      openapi: demoBankOpenApi,
    });
    const projectId = p.body.id as string;
    const cases = await call<{ id: string }[]>("POST", `/v1/projects/${projectId}/test-cases/generate`, {});
    expect(cases.status).toBe(201);
    await call("POST", "/v1/test-cases/approve", { ids: cases.body.map((c) => c.id) });

    const queued = await call("POST", `/v1/projects/${projectId}/runs?async=true`, {
      authHeader: `Bearer ${DEMO_TOKEN}`,
    });
    expect(queued.status).toBe(202);
    await platform.createWorker().tick();
    const job = await call("GET", `/v1/jobs/${queued.body.jobId}`);
    expect(job.body.status).toBe("done");
    expect((job.body.result as { status: string }).status).toBe("passed");

    const bad = await call("POST", `/v1/projects/${projectId}/schedules`, { name: "x", cron: "61 * * * *" });
    expect(bad.status).toBe(400);
    const sch = await call("POST", `/v1/projects/${projectId}/schedules`, {
      name: "Nightly",
      cron: "0 2 * * *",
    });
    expect(sch.status).toBe(201);
    const listed = await call<unknown[]>("GET", `/v1/projects/${projectId}/schedules`);
    expect(listed.body).toHaveLength(1);
    expect((await call("PATCH", `/v1/schedules/${sch.body.id}`, { enabled: false })).body.enabled).toBe(
      false,
    );
    expect((await call("POST", `/v1/schedules/${sch.body.id}/run`)).status).toBe(202);
    expect((await call("DELETE", `/v1/schedules/${sch.body.id}`)).status).toBe(204);

    const hook = await call("POST", "/v1/webhooks", { url: "http://127.0.0.1:9/h", events: ["run.failed"] });
    expect(hook.status).toBe(201);
    expect(String(hook.body.secret)).toMatch(/^whsec_/);
    const hooks = await call<Record<string, unknown>[]>("GET", "/v1/webhooks");
    expect(JSON.stringify(hooks.body)).not.toContain("whsec_");
    expect((await call("POST", "/v1/webhooks", { url: "x", events: [] })).status).toBe(400);
    expect((await call("DELETE", `/v1/webhooks/${hook.body.id}`)).status).toBe(204);
  });
});
