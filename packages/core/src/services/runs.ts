import { NotFoundError, type OrgContext, requireScope } from "../context.js";
import type { Db } from "../db/index.js";
import type { Run, RunResult } from "../domain/index.js";
import { newId } from "../ids.js";

interface RunRow {
  id: string;
  org_id: string;
  project_id: string;
  trigger: Run["trigger"];
  status: Run["status"];
  target_url: string;
  summary: Run["summary"];
  started_at: string | Date;
  finished_at: string | Date | null;
}

const toRun = (r: RunRow): Run => ({
  id: r.id,
  orgId: r.org_id,
  projectId: r.project_id,
  trigger: r.trigger,
  status: r.status,
  targetUrl: r.target_url,
  summary: r.summary,
  startedAt: new Date(r.started_at).toISOString(),
  finishedAt: r.finished_at ? new Date(r.finished_at).toISOString() : null,
});

interface ResultRow {
  id: string;
  run_id: string;
  test_case_id: string;
  status: RunResult["status"];
  attempts: number;
  duration_ms: number;
  logs: RunResult["logs"];
  failure_signature: string | null;
  triage: RunResult["triage"];
  defect_id: string | null;
}

const toResult = (r: ResultRow): RunResult => ({
  id: r.id,
  runId: r.run_id,
  testCaseId: r.test_case_id,
  status: r.status,
  attempts: r.attempts,
  durationMs: r.duration_ms,
  logs: r.logs,
  failureSignature: r.failure_signature,
  triage: r.triage,
  defectId: r.defect_id,
});

export class RunService {
  constructor(private readonly db: Db) {}

  async create(ctx: OrgContext, projectId: string, trigger: Run["trigger"], targetUrl: string): Promise<Run> {
    requireScope(ctx, "run");
    const rows = await this.db.query<RunRow>(
      `INSERT INTO runs (id, org_id, project_id, trigger, status, target_url, summary)
       VALUES ($1,$2,$3,$4,'running',$5,$6) RETURNING *`,
      [
        newId("run"),
        ctx.orgId,
        projectId,
        trigger,
        targetUrl,
        JSON.stringify({ total: 0, passed: 0, failed: 0, errored: 0 }),
      ],
    );
    return toRun(rows[0]!);
  }

  async addResult(ctx: OrgContext, result: Omit<RunResult, "id">): Promise<RunResult> {
    requireScope(ctx, "run");
    const rows = await this.db.query<ResultRow>(
      `INSERT INTO run_results (id, org_id, run_id, test_case_id, status, attempts, duration_ms, logs, failure_signature, triage, defect_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
      [
        newId("res"),
        ctx.orgId,
        result.runId,
        result.testCaseId,
        result.status,
        result.attempts,
        Math.round(result.durationMs),
        JSON.stringify(result.logs),
        result.failureSignature,
        result.triage ? JSON.stringify(result.triage) : null,
        result.defectId,
      ],
    );
    return toResult(rows[0]!);
  }

  async setResultDefect(ctx: OrgContext, resultId: string, defectId: string): Promise<void> {
    await this.db.query("UPDATE run_results SET defect_id=$1 WHERE id=$2 AND org_id=$3", [
      defectId,
      resultId,
      ctx.orgId,
    ]);
  }

  async finish(ctx: OrgContext, runId: string): Promise<Run> {
    requireScope(ctx, "run");
    const results = await this.results(ctx, runId);
    const summary = {
      total: results.length,
      passed: results.filter((r) => r.status === "passed").length,
      failed: results.filter((r) => r.status === "failed").length,
      errored: results.filter((r) => r.status === "error").length,
      skipped: results.filter((r) => r.status === "skipped").length,
    };
    const status: Run["status"] = summary.errored > 0 ? "error" : summary.failed > 0 ? "failed" : "passed";
    const rows = await this.db.query<RunRow>(
      "UPDATE runs SET status=$1, summary=$2, finished_at=now() WHERE id=$3 AND org_id=$4 RETURNING *",
      [status, JSON.stringify(summary), runId, ctx.orgId],
    );
    return toRun(rows[0]!);
  }

  async get(ctx: OrgContext, id: string): Promise<Run> {
    requireScope(ctx, "read");
    const rows = await this.db.query<RunRow>("SELECT * FROM runs WHERE id=$1 AND org_id=$2", [id, ctx.orgId]);
    if (!rows[0]) throw new NotFoundError("run", id);
    return toRun(rows[0]);
  }

  async list(ctx: OrgContext, projectId: string, limit = 50): Promise<Run[]> {
    requireScope(ctx, "read");
    const rows = await this.db.query<RunRow>(
      "SELECT * FROM runs WHERE org_id=$1 AND project_id=$2 ORDER BY started_at DESC LIMIT $3",
      [ctx.orgId, projectId, limit],
    );
    return rows.map(toRun);
  }

  async results(ctx: OrgContext, runId: string): Promise<RunResult[]> {
    requireScope(ctx, "read");
    const rows = await this.db.query<ResultRow>(
      "SELECT * FROM run_results WHERE run_id=$1 AND org_id=$2 ORDER BY id",
      [runId, ctx.orgId],
    );
    return rows.map(toResult);
  }
}
