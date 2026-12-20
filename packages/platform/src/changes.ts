import { changeReviewMarkdown, reviewChange } from "@qualvane/agents";
import {
  BRAND,
  type ChangeReview,
  NotFoundError,
  newId,
  type OrgContext,
  requireScope,
  ValidationError,
} from "@qualvane/core";
import type { Platform, RunReport } from "./platform.js";

interface Row {
  id: string;
  project_id: string;
  review: Omit<ChangeReview, "id" | "projectId" | "createdAt">;
  created_at: Date | string;
}

const toReview = (r: Row): ChangeReview => ({
  ...r.review,
  id: r.id,
  projectId: r.project_id,
  createdAt: new Date(r.created_at).toISOString(),
});

const MARKER = "<!-- qualvane:change-review -->";

/** The "Quality Brain": reviews a change, maps risk, and decides which tests to run and add. */
export class ChangeReviews {
  constructor(private readonly platform: Platform) {}

  async review(
    ctx: OrgContext,
    projectId: string,
    input: { title: string; description?: string | undefined; diff: string; repo?: string | undefined },
  ): Promise<ChangeReview> {
    requireScope(ctx, "write");
    if (!input.diff.includes("diff --git"))
      throw new ValidationError("diff must be unified diff output (git diff)");
    await this.platform.core.projects.get(ctx, projectId);
    const cases = await this.platform.core.testCases.list(ctx, { projectId, status: "approved" });
    const base = await reviewChange(this.platform.llm, {
      title: input.title,
      ...(input.description ? { description: input.description } : {}),
      diff: input.diff,
      cases,
      orgId: ctx.orgId,
    });
    let r: Omit<ChangeReview, "id" | "projectId" | "createdAt"> = base;
    if (input.repo) {
      const enriched = await this.platform.knowledge.enrichChangeReview(
        ctx,
        { ...base, id: "", projectId, createdAt: "" },
        input.repo,
        input.diff,
      );
      const { id: _i, projectId: _p, createdAt: _c, ...rest } = enriched;
      r = rest;
    }
    const rows = await this.platform.core.db.query<Row>(
      "INSERT INTO change_reviews (id, org_id, project_id, title, review) VALUES ($1,$2,$3,$4,$5) RETURNING *",
      [newId("chg"), ctx.orgId, projectId, input.title, JSON.stringify(r)],
    );
    const review = toReview(rows[0]!);
    await this.platform.core.evidence.append(ctx, "change.reviewed", review.id, {
      projectId,
      title: input.title,
      risk: review.risk,
      riskLevel: review.riskLevel,
      findings: review.findings.map((f) => ({
        check: f.check,
        severity: f.severity,
        file: f.file,
        line: f.line,
      })),
      selectedTests: review.selection.map((s) => s.testCaseId),
      model: review.model,
    });
    return review;
  }

  async get(ctx: OrgContext, id: string): Promise<ChangeReview> {
    requireScope(ctx, "read");
    const rows = await this.platform.core.db.query<Row>(
      "SELECT * FROM change_reviews WHERE org_id=$1 AND id=$2",
      [ctx.orgId, id],
    );
    if (!rows[0]) throw new NotFoundError("change review", id);
    return toReview(rows[0]);
  }

  async list(ctx: OrgContext, projectId: string, limit = 20): Promise<ChangeReview[]> {
    requireScope(ctx, "read");
    const rows = await this.platform.core.db.query<Row>(
      "SELECT * FROM change_reviews WHERE org_id=$1 AND project_id=$2 ORDER BY created_at DESC LIMIT $3",
      [ctx.orgId, projectId, limit],
    );
    return rows.map(toReview);
  }

  markdown(r: ChangeReview): string {
    return changeReviewMarkdown(r, BRAND.name);
  }

  /** Reviews a GitHub pull request through the project's GitHub connection; optionally comments the result. */
  async reviewPullRequest(
    ctx: OrgContext,
    projectId: string,
    input: { number: number; comment?: boolean },
  ): Promise<{ review: ChangeReview; commentUrl: string | null; url: string }> {
    const gh = await this.platform.trackers.github(ctx, projectId);
    const pr = await gh.pullRequest(input.number);
    const review = await this.review(ctx, projectId, {
      title: `#${input.number} ${pr.title}`,
      description: pr.body,
      diff: pr.diff,
    });
    const commentUrl = input.comment
      ? await gh.upsertPullComment(input.number, this.markdown(review), MARKER)
      : null;
    return { review, commentUrl, url: pr.url };
  }

  /** Runs only the tests the review selected, and returns one verdict. */
  async verify(
    ctx: OrgContext,
    reviewId: string,
    input: { targetUrl?: string | undefined; authHeader?: string | undefined } = {},
  ): Promise<{
    verdict: "pass" | "fail" | "blocked" | "no_tests";
    summary: string;
    report: RunReport | null;
  }> {
    const review = await this.get(ctx, reviewId);
    if (review.selection.length === 0) {
      return {
        verdict: "no_tests",
        summary: "The review selected no existing tests; add the suggested ones.",
        report: null,
      };
    }
    const r = await this.platform.verifyChange(ctx, {
      projectId: review.projectId,
      testCaseIds: review.selection.map((s) => s.testCaseId),
      targetUrl: input.targetUrl,
      authHeader: input.authHeader,
    });
    return r;
  }
}
