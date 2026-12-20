import { NotFoundError, type OrgContext, requireScope } from "../context.js";
import type { Db } from "../db/index.js";
import {
  CreateRequirementInput,
  type Requirement,
  type RequirementReview,
  type RequirementReviewOutput,
} from "../domain/index.js";
import { newId } from "../ids.js";

interface Row {
  id: string;
  org_id: string;
  project_id: string;
  title: string;
  description: string;
  acceptance_criteria: string | null;
  source: Requirement["source"];
  external_key: string | null;
  latest_score: number | null;
  created_at: string | Date;
}

const toReq = (r: Row): Requirement => ({
  id: r.id,
  orgId: r.org_id,
  projectId: r.project_id,
  title: r.title,
  description: r.description,
  acceptanceCriteria: r.acceptance_criteria,
  source: r.source,
  externalKey: r.external_key,
  latestScore: r.latest_score,
  createdAt: new Date(r.created_at).toISOString(),
});

interface ReviewRow {
  id: string;
  requirement_id: string;
  output: RequirementReviewOutput;
  model: string;
  created_at: string | Date;
}

const toReview = (r: ReviewRow): RequirementReview => ({
  ...r.output,
  id: r.id,
  requirementId: r.requirement_id,
  model: r.model,
  createdAt: new Date(r.created_at).toISOString(),
});

export class RequirementService {
  constructor(private readonly db: Db) {}

  async create(ctx: OrgContext, input: unknown): Promise<Requirement> {
    requireScope(ctx, "write");
    const d = CreateRequirementInput.parse(input);
    const proj = await this.db.query("SELECT 1 FROM projects WHERE id=$1 AND org_id=$2", [
      d.projectId,
      ctx.orgId,
    ]);
    if (!proj[0]) throw new NotFoundError("project", d.projectId);
    const rows = await this.db.query<Row>(
      `INSERT INTO requirements (id, org_id, project_id, title, description, acceptance_criteria, source, external_key)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [
        newId("req"),
        ctx.orgId,
        d.projectId,
        d.title,
        d.description,
        d.acceptanceCriteria ?? null,
        d.source,
        d.externalKey ?? null,
      ],
    );
    return toReq(rows[0]!);
  }

  /** Edits the text of a requirement. The score is cleared until it is reviewed again. */
  async update(
    ctx: OrgContext,
    id: string,
    patch: { title?: string; description?: string; acceptanceCriteria?: string | null },
  ): Promise<Requirement> {
    requireScope(ctx, "write");
    const r = await this.get(ctx, id);
    const rows = await this.db.query<Row>(
      `UPDATE requirements SET title=$1, description=$2, acceptance_criteria=$3, latest_score=NULL
       WHERE id=$4 AND org_id=$5 RETURNING *`,
      [
        (patch.title ?? r.title).slice(0, 500),
        patch.description ?? r.description,
        patch.acceptanceCriteria === undefined ? r.acceptanceCriteria : patch.acceptanceCriteria,
        id,
        ctx.orgId,
      ],
    );
    return toReq(rows[0]!);
  }

  async get(ctx: OrgContext, id: string): Promise<Requirement> {
    requireScope(ctx, "read");
    const rows = await this.db.query<Row>("SELECT * FROM requirements WHERE id=$1 AND org_id=$2", [
      id,
      ctx.orgId,
    ]);
    if (!rows[0]) throw new NotFoundError("requirement", id);
    return toReq(rows[0]);
  }

  async list(ctx: OrgContext, projectId: string): Promise<Requirement[]> {
    requireScope(ctx, "read");
    const rows = await this.db.query<Row>(
      "SELECT * FROM requirements WHERE org_id=$1 AND project_id=$2 ORDER BY created_at",
      [ctx.orgId, projectId],
    );
    return rows.map(toReq);
  }

  async saveReview(
    ctx: OrgContext,
    requirementId: string,
    output: RequirementReviewOutput,
    model: string,
  ): Promise<RequirementReview> {
    requireScope(ctx, "write");
    await this.get(ctx, requirementId);
    return this.db.tx(async (db) => {
      const rows = await db.query<ReviewRow>(
        `INSERT INTO requirement_reviews (id, org_id, requirement_id, score, output, model)
         VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
        [newId("rrv"), ctx.orgId, requirementId, output.score, JSON.stringify(output), model],
      );
      await db.query("UPDATE requirements SET latest_score=$1 WHERE id=$2 AND org_id=$3", [
        output.score,
        requirementId,
        ctx.orgId,
      ]);
      return toReview(rows[0]!);
    });
  }

  async getReview(ctx: OrgContext, reviewId: string): Promise<RequirementReview> {
    requireScope(ctx, "read");
    const rows = await this.db.query<ReviewRow>(
      "SELECT * FROM requirement_reviews WHERE id=$1 AND org_id=$2",
      [reviewId, ctx.orgId],
    );
    if (!rows[0]) throw new NotFoundError("review", reviewId);
    return toReview(rows[0]);
  }

  async latestReview(ctx: OrgContext, requirementId: string): Promise<RequirementReview | null> {
    requireScope(ctx, "read");
    const rows = await this.db.query<ReviewRow>(
      "SELECT * FROM requirement_reviews WHERE requirement_id=$1 AND org_id=$2 ORDER BY created_at DESC LIMIT 1",
      [requirementId, ctx.orgId],
    );
    return rows[0] ? toReview(rows[0]) : null;
  }
}
