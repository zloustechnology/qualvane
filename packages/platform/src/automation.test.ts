import { createHmac } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createOfflineLLM } from "@qualvane/agents";
import type { OrgContext } from "@qualvane/core";
import { DEMO_TOKEN, type DemoBank, demoBankOpenApi, startDemoBank } from "@qualvane/demo-bank";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { checkWebhookUrl, signWebhook } from "./automation.js";
import { Platform } from "./platform.js";

let platform: Platform;
let bank: DemoBank;
let ctx: OrgContext;
let receiver: Server;
let receiverUrl: string;
let failNext = 0;
const received: { headers: Record<string, string | string[] | undefined>; body: string }[] = [];

beforeAll(async () => {
  platform = await Platform.create({ evidenceSigningKey: "k", llm: createOfflineLLM() });
  const org = await platform.core.orgs.createOrg("Acme");
  ctx = { orgId: org.id, actor: "user:x", scopes: ["admin"] };
  bank = await startDemoBank({ bugs: { negativeTransfer: true } });
  receiver = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => {
      body += c;
    });
    req.on("end", () => {
      if (failNext > 0) {
        failNext--;
        res.writeHead(500).end();
        return;
      }
      received.push({ headers: req.headers, body });
      res.writeHead(204).end();
    });
  });
  await new Promise<void>((r) => receiver.listen(0, "127.0.0.1", r));
  receiverUrl = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/hook`;
});
afterAll(async () => {
  receiver.close();
  await bank.close();
  await platform.close();
});

describe("schedules, queued runs and webhooks", () => {
  it("runs a due schedule in the worker and sends signed webhooks", async () => {
    const project = await platform.createProject(ctx, {
      name: "Bank",
      baseUrl: bank.url,
      openapi: demoBankOpenApi,
    });
    const cases = await platform.generateTestCases(ctx, project.id);
    await platform.core.testCases.setStatusMany(
      ctx,
      cases.map((c) => c.id),
      "approved",
    );
    const hook = await platform.webhooks.create(ctx, {
      url: receiverUrl,
      events: ["run.completed", "defect.created"],
    });
    expect(hook.secret.startsWith("whsec_")).toBe(true);

    const sch = await platform.schedules.create(ctx, project.id, {
      name: "Nightly",
      cron: "0 2 * * *",
      authHeader: `Bearer ${DEMO_TOKEN}`,
    });
    expect(sch.hasAuth).toBe(true);
    expect(sch.nextRunAt.slice(11, 16)).toBe("02:00");
    const stored = await platform.core.db.query<{ auth_sealed: string }>("SELECT auth_sealed FROM schedules");
    expect(stored[0]!.auth_sealed).not.toContain(DEMO_TOKEN);

    const worker = platform.createWorker({ id: "w1" });
    expect(await worker.tick()).toBe(0); // not due yet
    const later = new Date(new Date(sch.nextRunAt).getTime() + 1000);
    const ran = await worker.tick({ now: later });
    expect(ran).toBeGreaterThanOrEqual(1); // the run, then webhook deliveries
    await worker.tick();

    const after = await platform.schedules.get(ctx, sch.id);
    expect(new Date(after.nextRunAt).getTime()).toBeGreaterThan(later.getTime());
    const job = await platform.core.jobs.get(ctx, after.lastJobId!);
    expect(job.status).toBe("done");
    const result = job.result as { runId: string; status: string; defects: string[] };
    expect(result.status).toBe("failed"); // the seeded bug
    const run = await platform.getRun(ctx, result.runId);
    expect(run.run.trigger).toBe("schedule");

    const events = received.map((r) => JSON.parse(r.body) as { event: string; data: { runId?: string } });
    expect(events.map((e) => e.event)).toEqual(expect.arrayContaining(["run.completed", "defect.created"]));
    const first = received[0]!;
    const sig = String(first.headers["x-qualvane-signature"]);
    const t = Number(/t=(\d+)/.exec(sig)![1]);
    const mac = createHmac("sha256", hook.secret).update(`${t}.${first.body}`).digest("hex");
    expect(sig).toBe(`t=${t},v1=${mac}`);
    expect(first.body).not.toContain(DEMO_TOKEN);

    const deliveries = await platform.webhooks.deliveries(ctx, hook.id);
    expect(deliveries.every((d) => d.status === "delivered")).toBe(true);
  });

  it("queues a run from the API path and retries failing webhooks with backoff", async () => {
    const project = (await platform.core.projects.list(ctx))[0]!;
    const job = await platform.enqueueRun(ctx, {
      projectId: project.id,
      authHeader: `Bearer ${DEMO_TOKEN}`,
      tag: "nothing-has-this-tag",
    });
    expect(job.status).toBe("queued");
    expect(JSON.stringify(job.payload)).not.toContain(DEMO_TOKEN);
    received.length = 0;
    failNext = 1;
    const worker = platform.createWorker();
    await worker.tick();
    expect((await platform.core.jobs.get(ctx, job.id)).status).toBe("done");
    // first delivery attempt got a 500, so the job is requeued for later
    const pending = await platform.core.jobs.list(ctx, { status: "queued" });
    expect(pending.some((j) => j.kind === "webhook" && j.attempts === 1)).toBe(true);
    await platform.core.db.query("UPDATE jobs SET run_at=now() WHERE status='queued'");
    await worker.tick();
    expect(received).toHaveLength(1);
  });

  it("schedules can be paused, run now and removed; bad cron is refused", async () => {
    const project = (await platform.core.projects.list(ctx))[0]!;
    await expect(
      platform.schedules.create(ctx, project.id, { name: "x", cron: "every day" }),
    ).rejects.toThrow(/5 fields/);
    const s = await platform.schedules.create(ctx, project.id, {
      name: "Hourly smoke",
      cron: "*/15 * * * *",
      tag: "smoke",
    });
    const paused = await platform.schedules.setEnabled(ctx, s.id, false);
    expect(paused.enabled).toBe(false);
    const job = await platform.schedules.runNow(ctx, s.id);
    expect((job.payload as { trigger: string }).trigger).toBe("schedule");
    await platform.schedules.remove(ctx, s.id);
    expect((await platform.schedules.list(ctx, project.id)).map((x) => x.id)).not.toContain(s.id);
    const viewer = { ...ctx, scopes: ["read" as const] };
    await expect(
      platform.schedules.create(viewer, project.id, { name: "n", cron: "0 * * * *" }),
    ).rejects.toThrow(/scope/);
  });

  it("checks webhook URLs strictly in production", () => {
    expect(() => checkWebhookUrl("http://127.0.0.1:9/x", true)).toThrow();
    expect(() => checkWebhookUrl("https://localhost/x", true)).toThrow();
    expect(() => checkWebhookUrl("https://10.0.0.5/x", true)).toThrow();
    expect(() => checkWebhookUrl("https://[::1]/x", true)).toThrow();
    expect(checkWebhookUrl("https://hooks.example.com/q", true).hostname).toBe("hooks.example.com");
    expect(checkWebhookUrl("http://127.0.0.1:9/x", false).port).toBe("9");
    expect(signWebhook("s", "{}", 1)).toMatch(/^t=1,v1=[0-9a-f]{64}$/);
  });
});
