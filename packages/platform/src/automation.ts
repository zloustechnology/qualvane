import { createHmac, randomBytes } from "node:crypto";
import { isIP } from "node:net";
import {
  BRAND,
  type CreateScheduleInput,
  type Job,
  JobQueue,
  NotFoundError,
  newId,
  nextCronTime,
  type OrgContext,
  parseCron,
  requireScope,
  type Schedule,
  type SecretBox,
  ValidationError,
  type Webhook,
  type WebhookDelivery,
  type WebhookEvent,
} from "@qualvane/core";
import type { Platform, RunTestsInput } from "./platform.js";

type Fetch = typeof fetch;
const iso = (d: string | Date | null): string | null =>
  d === null ? null : (d instanceof Date ? d : new Date(d)).toISOString();

/** Scopes for work the platform does on its own (schedules, queued runs). */
const SYSTEM_SCOPES: OrgContext["scopes"] = ["read", "write", "run"];

export const JOB_RUN = "run";
export const JOB_WEBHOOK = "webhook";

export interface RunJobPayload {
  projectId: string;
  targetUrl?: string | undefined;
  tag?: string | undefined;
  testCaseIds?: string[] | undefined;
  /** Authorization header, sealed with the platform's SecretBox. */
  authSealed?: string | undefined;
  trigger: NonNullable<RunTestsInput["trigger"]>;
  scheduleId?: string;
}

interface ScheduleRow {
  id: string;
  org_id: string;
  project_id: string;
  name: string;
  cron: string;
  tag: string | null;
  target_url: string | null;
  auth_sealed: string | null;
  enabled: boolean;
  next_run_at: string | Date;
  last_run_at: string | Date | null;
  last_job_id: string | null;
  created_by: string;
  created_at: string | Date;
}

function toSchedule(r: ScheduleRow): Schedule {
  return {
    id: r.id,
    projectId: r.project_id,
    name: r.name,
    cron: r.cron,
    tag: r.tag,
    targetUrl: r.target_url,
    hasAuth: Boolean(r.auth_sealed),
    enabled: r.enabled,
    nextRunAt: iso(r.next_run_at)!,
    lastRunAt: iso(r.last_run_at),
    lastJobId: r.last_job_id,
    createdAt: iso(r.created_at)!,
  };
}

/** Blocks webhook targets on this machine or private networks when `strict` (production). */
export function checkWebhookUrl(raw: string, strict: boolean): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ValidationError("webhook url is not a valid URL");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:")
    throw new ValidationError("webhook url must be http(s)");
  if (!strict) return url;
  if (url.protocol !== "https:") throw new ValidationError("webhook url must use https");
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  const privateV4 = /^(10\.|127\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|0\.)/;
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".internal") ||
    (isIP(host) === 4 && privateV4.test(host)) ||
    (isIP(host) === 6 &&
      (host === "::1" || host.startsWith("fc") || host.startsWith("fd") || host.startsWith("fe80")))
  ) {
    throw new ValidationError("webhook url must be a public address");
  }
  return url;
}

/** `t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<body>">`, like common webhook providers. */
export function signWebhook(secret: string, body: string, unixSeconds: number): string {
  const mac = createHmac("sha256", secret).update(`${unixSeconds}.${body}`).digest("hex");
  return `t=${unixSeconds},v1=${mac}`;
}

/** Recurring test runs per project, enqueued as jobs when due. */
export class Schedules {
  constructor(
    private readonly platform: Platform,
    private readonly box: SecretBox,
  ) {}

  private get db() {
    return this.platform.core.db;
  }

  async create(ctx: OrgContext, projectId: string, input: CreateScheduleInput): Promise<Schedule> {
    requireScope(ctx, "run");
    await this.platform.core.projects.get(ctx, projectId);
    const cron = parseCron(input.cron);
    const rows = await this.db.query<ScheduleRow>(
      `INSERT INTO schedules (id, org_id, project_id, name, cron, tag, target_url, auth_sealed, next_run_at, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
      [
        newId("sch"),
        ctx.orgId,
        projectId,
        input.name,
        input.cron.trim(),
        input.tag ?? null,
        input.targetUrl ?? null,
        input.authHeader ? this.box.seal(input.authHeader) : null,
        nextCronTime(cron, new Date()).toISOString(),
        ctx.actor,
      ],
    );
    return toSchedule(rows[0]!);
  }

  async list(ctx: OrgContext, projectId?: string): Promise<Schedule[]> {
    requireScope(ctx, "read");
    const rows = await this.db.query<ScheduleRow>(
      "SELECT * FROM schedules WHERE org_id=$1 AND ($2::text IS NULL OR project_id=$2) ORDER BY created_at",
      [ctx.orgId, projectId ?? null],
    );
    return rows.map(toSchedule);
  }

  async get(ctx: OrgContext, id: string): Promise<Schedule> {
    requireScope(ctx, "read");
    const rows = await this.db.query<ScheduleRow>("SELECT * FROM schedules WHERE id=$1 AND org_id=$2", [
      id,
      ctx.orgId,
    ]);
    if (!rows[0]) throw new NotFoundError("schedule", id);
    return toSchedule(rows[0]);
  }

  async setEnabled(ctx: OrgContext, id: string, enabled: boolean): Promise<Schedule> {
    requireScope(ctx, "run");
    const s = await this.get(ctx, id);
    const next = enabled ? nextCronTime(s.cron, new Date()).toISOString() : s.nextRunAt;
    await this.db.query("UPDATE schedules SET enabled=$1, next_run_at=$2 WHERE id=$3 AND org_id=$4", [
      enabled,
      next,
      id,
      ctx.orgId,
    ]);
    return { ...s, enabled, nextRunAt: next };
  }

  async remove(ctx: OrgContext, id: string): Promise<void> {
    requireScope(ctx, "run");
    await this.get(ctx, id);
    await this.db.query("DELETE FROM schedules WHERE id=$1 AND org_id=$2", [id, ctx.orgId]);
  }

  /** Enqueues a run for the schedule now, without changing its timetable. */
  async runNow(ctx: OrgContext, id: string): Promise<Job> {
    requireScope(ctx, "run");
    const rows = await this.db.query<ScheduleRow>("SELECT * FROM schedules WHERE id=$1 AND org_id=$2", [
      id,
      ctx.orgId,
    ]);
    if (!rows[0]) throw new NotFoundError("schedule", id);
    return this.platform.core.jobs.enqueue(ctx, { kind: JOB_RUN, payload: this.payload(rows[0]) });
  }

  private payload(r: ScheduleRow): RunJobPayload {
    return {
      projectId: r.project_id,
      ...(r.target_url ? { targetUrl: r.target_url } : {}),
      ...(r.tag ? { tag: r.tag } : {}),
      ...(r.auth_sealed ? { authSealed: r.auth_sealed } : {}),
      trigger: "schedule",
      scheduleId: r.id,
    };
  }

  /**
   * Enqueues one run per due schedule and moves each to its next time. Safe with several workers:
   * rows are locked with SKIP LOCKED inside one transaction. Missed slots are not replayed.
   */
  async enqueueDue(now = new Date()): Promise<number> {
    return this.db.tx(async (db) => {
      const due = await db.query<ScheduleRow>(
        "SELECT * FROM schedules WHERE enabled AND next_run_at <= $1 ORDER BY next_run_at FOR UPDATE SKIP LOCKED LIMIT 50",
        [now.toISOString()],
      );
      const jobs = new JobQueue(db);
      for (const r of due) {
        const ctx: OrgContext = { orgId: r.org_id, actor: `schedule:${r.id}`, scopes: SYSTEM_SCOPES };
        const job = await jobs.enqueue(ctx, { kind: JOB_RUN, payload: this.payload(r), maxAttempts: 1 });
        await db.query("UPDATE schedules SET next_run_at=$1, last_run_at=$2, last_job_id=$3 WHERE id=$4", [
          nextCronTime(r.cron, now).toISOString(),
          now.toISOString(),
          job.id,
          r.id,
        ]);
      }
      return due.length;
    });
  }
}

interface HookRow {
  id: string;
  org_id: string;
  url: string;
  events: unknown;
  secret_sealed: string;
  enabled: boolean;
  created_at: string | Date;
}

const toHook = (r: HookRow): Webhook => ({
  id: r.id,
  url: r.url,
  events: r.events as WebhookEvent[],
  enabled: r.enabled,
  createdAt: iso(r.created_at)!,
});

interface WebhookJobPayload {
  deliveryId: string;
  webhookId: string;
  event: WebhookEvent;
  body: string;
}

/** Outgoing, signed event notifications (run finished, defect opened, scan done) with retries. */
export class Webhooks {
  constructor(
    private readonly platform: Platform,
    private readonly box: SecretBox,
    private readonly fetchFn: Fetch,
    private readonly strictUrls: boolean,
  ) {}

  private get db() {
    return this.platform.core.db;
  }

  /** Returns the signing secret once. */
  async create(
    ctx: OrgContext,
    input: { url: string; events: WebhookEvent[] },
  ): Promise<Webhook & { secret: string }> {
    requireScope(ctx, "admin");
    if (!input.events.length) throw new ValidationError("pick at least one event");
    const url = checkWebhookUrl(input.url, this.strictUrls).toString();
    const secret = `whsec_${randomBytes(24).toString("base64url")}`;
    const rows = await this.db.query<HookRow>(
      "INSERT INTO webhooks (id, org_id, url, events, secret_sealed) VALUES ($1,$2,$3,$4,$5) RETURNING *",
      [newId("whk"), ctx.orgId, url, JSON.stringify([...new Set(input.events)]), this.box.seal(secret)],
    );
    await this.platform.core.evidence.append(ctx, "access.changed", rows[0]!.id, {
      action: "webhook.created",
      url,
      events: input.events,
    });
    return { ...toHook(rows[0]!), secret };
  }

  async list(ctx: OrgContext): Promise<Webhook[]> {
    requireScope(ctx, "read");
    const rows = await this.db.query<HookRow>("SELECT * FROM webhooks WHERE org_id=$1 ORDER BY created_at", [
      ctx.orgId,
    ]);
    return rows.map(toHook);
  }

  async remove(ctx: OrgContext, id: string): Promise<void> {
    requireScope(ctx, "admin");
    const r = await this.db.query(
      "UPDATE webhooks SET enabled=false WHERE id=$1 AND org_id=$2 RETURNING id",
      [id, ctx.orgId],
    );
    if (!r.length) throw new NotFoundError("webhook", id);
    await this.platform.core.evidence.append(ctx, "access.changed", id, { action: "webhook.disabled" });
  }

  async deliveries(ctx: OrgContext, webhookId: string, limit = 50): Promise<WebhookDelivery[]> {
    requireScope(ctx, "read");
    const rows = await this.db.query<{
      id: string;
      webhook_id: string;
      event: string;
      status: string;
      response_code: number | null;
      attempts: number;
      created_at: string | Date;
    }>(
      "SELECT * FROM webhook_deliveries WHERE webhook_id=$1 AND org_id=$2 ORDER BY created_at DESC LIMIT $3",
      [webhookId, ctx.orgId, limit],
    );
    return rows.map((r) => ({
      id: r.id,
      webhookId: r.webhook_id,
      event: r.event,
      status: r.status as WebhookDelivery["status"],
      responseCode: r.response_code,
      attempts: r.attempts,
      createdAt: iso(r.created_at)!,
    }));
  }

  /** Queues a delivery to every enabled webhook of the org that subscribed to the event. Never throws. */
  async emit(ctx: OrgContext, event: WebhookEvent, data: unknown): Promise<number> {
    try {
      const hooks = await this.db.query<HookRow>(
        "SELECT * FROM webhooks WHERE org_id=$1 AND enabled AND events ? $2",
        [ctx.orgId, event],
      );
      for (const h of hooks) {
        const deliveryId = newId("dlv");
        const body = JSON.stringify({ id: deliveryId, event, createdAt: new Date().toISOString(), data });
        await this.db.query(
          "INSERT INTO webhook_deliveries (id, org_id, webhook_id, event, status) VALUES ($1,$2,$3,$4,'pending')",
          [deliveryId, ctx.orgId, h.id, event],
        );
        const payload: WebhookJobPayload = { deliveryId, webhookId: h.id, event, body };
        await this.platform.core.jobs.enqueue(ctx, { kind: JOB_WEBHOOK, payload, maxAttempts: 5 });
      }
      return hooks.length;
    } catch (e) {
      console.error("webhook emit failed", e);
      return 0;
    }
  }

  /** Worker-side delivery. Throws on failure so the queue retries with backoff. */
  async deliver(job: Job): Promise<{ status: number }> {
    const p = job.payload as WebhookJobPayload;
    const rows = await this.db.query<HookRow>("SELECT * FROM webhooks WHERE id=$1 AND org_id=$2", [
      p.webhookId,
      job.orgId,
    ]);
    const hook = rows[0];
    const finalAttempt = job.attempts >= job.maxAttempts;
    const record = (status: string, code: number | null) =>
      this.db.query(
        "UPDATE webhook_deliveries SET status=$1, response_code=$2, attempts=$3, updated_at=now() WHERE id=$4",
        [status, code, job.attempts, p.deliveryId],
      );
    if (!hook || !hook.enabled) {
      await record("failed", null);
      return { status: 0 };
    }
    const ts = Math.floor(Date.now() / 1000);
    const prefix = `x-${BRAND.cliName}`;
    let code: number | null = null;
    try {
      const res = await this.fetchFn(hook.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "user-agent": `${BRAND.name}-Webhooks/1`,
          [`${prefix}-event`]: p.event,
          [`${prefix}-delivery`]: p.deliveryId,
          [`${prefix}-signature`]: signWebhook(this.box.open(hook.secret_sealed), p.body, ts),
        },
        body: p.body,
        redirect: "manual",
        signal: AbortSignal.timeout(10_000),
      });
      code = res.status;
      await res.body?.cancel();
      if (res.status >= 200 && res.status < 300) {
        await record("delivered", code);
        return { status: code };
      }
      throw new Error(`receiver answered ${res.status}`);
    } catch (e) {
      await record(finalAttempt ? "failed" : "pending", code);
      throw e;
    }
  }
}

/**
 * Background worker: turns due schedules into jobs and executes queued jobs (test runs, webhook
 * deliveries). Run one inside the API process or several as separate processes on the same DB.
 */
export class Worker {
  readonly id: string;
  private timer: NodeJS.Timeout | undefined;
  private busy = false;
  private stopped = true;

  constructor(
    private readonly platform: Platform,
    private readonly box: SecretBox,
    opts: { id?: string } = {},
  ) {
    this.id = opts.id ?? `worker_${randomBytes(4).toString("hex")}`;
  }

  /** One pass: schedules, then up to `maxJobs` jobs. Returns how many jobs ran. */
  async tick(opts: { now?: Date; maxJobs?: number } = {}): Promise<number> {
    await this.platform.schedules.enqueueDue(opts.now);
    let n = 0;
    const max = opts.maxJobs ?? 20;
    while (n < max) {
      const job = await this.platform.core.jobs.claim(this.id);
      if (!job) break;
      n++;
      try {
        const result = await this.handle(job);
        await this.platform.core.jobs.complete(job.id, result);
      } catch (e) {
        await this.platform.core.jobs.fail(job, (e as Error).message);
      }
    }
    return n;
  }

  private async handle(job: Job): Promise<unknown> {
    if (job.kind === JOB_WEBHOOK) return this.platform.webhooks.deliver(job);
    if (job.kind === JOB_RUN) {
      const p = job.payload as RunJobPayload;
      const ctx: OrgContext = { orgId: job.orgId, actor: job.actor, scopes: SYSTEM_SCOPES };
      const report = await this.platform.runTests(ctx, {
        projectId: p.projectId,
        targetUrl: p.targetUrl,
        tag: p.tag,
        testCaseIds: p.testCaseIds,
        authHeader: p.authSealed ? this.box.open(p.authSealed) : undefined,
        trigger: p.trigger,
      });
      return {
        runId: report.run.id,
        status: report.run.status,
        summary: report.run.summary,
        defects: report.defects.map((d) => d.defect.key),
      };
    }
    throw new Error(`unknown job kind: ${job.kind}`);
  }

  start(pollMs = 5000): void {
    if (!this.stopped) return;
    this.stopped = false;
    const loop = async () => {
      if (this.stopped) return;
      if (!this.busy) {
        this.busy = true;
        try {
          await this.tick();
        } catch (e) {
          console.error(`${this.id} tick failed`, e);
        } finally {
          this.busy = false;
        }
      }
      if (!this.stopped) this.timer = setTimeout(loop, pollMs);
    };
    this.timer = setTimeout(loop, 0);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    while (this.busy) await new Promise((r) => setTimeout(r, 50));
  }
}
