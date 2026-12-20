import { NotFoundError, type OrgContext, requireScope } from "../context.js";
import type { Db } from "../db/index.js";
import type { Job, JobStatus } from "../domain/index.js";
import { newId } from "../ids.js";

interface JobRow {
  id: string;
  org_id: string;
  kind: string;
  payload: unknown;
  status: string;
  attempts: number;
  max_attempts: number;
  run_at: string | Date;
  locked_by: string | null;
  result: unknown;
  error: string | null;
  actor: string;
  created_at: string | Date;
  finished_at: string | Date | null;
}

const iso = (d: string | Date | null): string | null =>
  d === null ? null : (d instanceof Date ? d : new Date(d)).toISOString();

function toJob(r: JobRow): Job {
  return {
    id: r.id,
    orgId: r.org_id,
    kind: r.kind,
    payload: r.payload,
    status: r.status as JobStatus,
    attempts: r.attempts,
    maxAttempts: r.max_attempts,
    runAt: iso(r.run_at)!,
    result: r.result ?? null,
    error: r.error,
    actor: r.actor,
    createdAt: iso(r.created_at)!,
    finishedAt: iso(r.finished_at),
  };
}

/** Retry delay after the n-th failed attempt: 30 s, 2 min, 8 min, ... capped at 1 h. */
export function backoffMs(attempt: number): number {
  return Math.min(3600_000, 30_000 * 4 ** Math.max(0, attempt - 1));
}

/**
 * Durable job queue in Postgres. Workers claim with FOR UPDATE SKIP LOCKED, so several workers
 * can share one database without taking the same job. A job whose worker died is reclaimed after
 * `staleAfterMs`.
 */
export class JobQueue {
  constructor(private readonly db: Db) {}

  async enqueue(
    ctx: OrgContext,
    input: { kind: string; payload: unknown; runAt?: Date; maxAttempts?: number },
  ): Promise<Job> {
    const rows = await this.db.query<JobRow>(
      `INSERT INTO jobs (id, org_id, kind, payload, run_at, max_attempts, actor)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [
        newId("job"),
        ctx.orgId,
        input.kind,
        JSON.stringify(input.payload ?? null),
        (input.runAt ?? new Date()).toISOString(),
        input.maxAttempts ?? 3,
        ctx.actor,
      ],
    );
    return toJob(rows[0]!);
  }

  async get(ctx: OrgContext, id: string): Promise<Job> {
    requireScope(ctx, "read");
    const rows = await this.db.query<JobRow>("SELECT * FROM jobs WHERE id=$1 AND org_id=$2", [id, ctx.orgId]);
    if (!rows[0]) throw new NotFoundError("job", id);
    return toJob(rows[0]);
  }

  async list(ctx: OrgContext, opts: { status?: JobStatus; limit?: number } = {}): Promise<Job[]> {
    requireScope(ctx, "read");
    const rows = await this.db.query<JobRow>(
      `SELECT * FROM jobs WHERE org_id=$1 AND ($2::text IS NULL OR status=$2) ORDER BY created_at DESC LIMIT $3`,
      [ctx.orgId, opts.status ?? null, opts.limit ?? 50],
    );
    return rows.map(toJob);
  }

  /** Claims the next due job for any org. Worker-side: the job carries its org and actor. */
  async claim(workerId: string, opts: { staleAfterMs?: number; kinds?: string[] } = {}): Promise<Job | null> {
    const stale = new Date(Date.now() - (opts.staleAfterMs ?? 15 * 60_000)).toISOString();
    const rows = await this.db.query<JobRow>(
      `UPDATE jobs SET status='running', locked_at=now(), locked_by=$1, attempts=attempts+1
       WHERE id = (
         SELECT id FROM jobs
         WHERE ((status='queued' AND run_at <= now()) OR (status='running' AND locked_at < $2))
           AND ($3::jsonb IS NULL OR $3::jsonb ? kind)
         ORDER BY run_at FOR UPDATE SKIP LOCKED LIMIT 1
       ) RETURNING *`,
      [workerId, stale, opts.kinds ? JSON.stringify(opts.kinds) : null],
    );
    return rows[0] ? toJob(rows[0]) : null;
  }

  async complete(id: string, result: unknown): Promise<void> {
    await this.db.query(
      "UPDATE jobs SET status='done', result=$2, error=NULL, finished_at=now(), locked_by=NULL WHERE id=$1",
      [id, JSON.stringify(result ?? null)],
    );
  }

  /** Requeues with backoff until max attempts, then marks failed. */
  async fail(job: Job, error: string): Promise<JobStatus> {
    const final = job.attempts >= job.maxAttempts;
    await this.db.query(
      `UPDATE jobs SET status=$2, error=$3, locked_by=NULL, run_at=$4, finished_at=${final ? "now()" : "NULL"} WHERE id=$1`,
      [
        job.id,
        final ? "failed" : "queued",
        error.slice(0, 2000),
        new Date(Date.now() + backoffMs(job.attempts)).toISOString(),
      ],
    );
    return final ? "failed" : "queued";
  }
}
