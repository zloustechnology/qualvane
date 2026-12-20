import {
  BRAND,
  type Defect,
  newId,
  type OrgContext,
  requireScope,
  type SecretBox,
  ValidationError,
} from "@qualvane/core";
import {
  type ExternalIssueRef,
  type ExternalTracker,
  type Fetch,
  GitHubIssuesTracker,
  JiraTracker,
} from "@qualvane/integrations";
import { z } from "zod";
import type { Platform } from "./platform.js";

export const GitHubConnect = z.object({
  system: z.literal("github"),
  owner: z.string().min(1),
  repo: z.string().min(1),
  token: z.string().min(1),
  labels: z.array(z.string()).optional(),
  autoCreate: z.boolean().default(true),
});
export const JiraConnect = z.object({
  system: z.literal("jira"),
  baseUrl: z
    .string()
    .url()
    .refine((u) => u.startsWith("https://"), "Jira base URL must be https"),
  email: z.string().email(),
  apiToken: z.string().min(1),
  projectKey: z.string().min(1),
  issueType: z.string().optional(),
  autoCreate: z.boolean().default(true),
});
export const TrackerConnect = z.discriminatedUnion("system", [GitHubConnect, JiraConnect]);
export type TrackerConnect = z.infer<typeof TrackerConnect>;

interface Row {
  id: string;
  system: "github" | "jira";
  config: Record<string, unknown>;
  secret_enc: string;
  auto_create: boolean;
}

/**
 * Two-way sync between the built-in tracker and the customer's tracker (Jira, GitHub Issues).
 * Credentials are sealed with SecretBox; only masked defect summaries leave the platform.
 */
export class TrackerSync {
  constructor(
    private readonly platform: Platform,
    private readonly box: SecretBox,
    private readonly f: Fetch = fetch,
    private readonly consoleUrl?: string,
  ) {}

  async connect(
    ctx: OrgContext,
    projectId: string,
    input: unknown,
  ): Promise<{ system: string; autoCreate: boolean }> {
    requireScope(ctx, "admin");
    const c = TrackerConnect.parse(input);
    await this.platform.core.projects.get(ctx, projectId);
    const { secret, config } =
      c.system === "github"
        ? { secret: c.token, config: { owner: c.owner, repo: c.repo, labels: c.labels } }
        : {
            secret: c.apiToken,
            config: { baseUrl: c.baseUrl, email: c.email, projectKey: c.projectKey, issueType: c.issueType },
          };
    await this.platform.core.db.query(
      `INSERT INTO integrations (id, org_id, project_id, system, config, secret_enc, auto_create) VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (project_id, system) DO UPDATE SET config=EXCLUDED.config, secret_enc=EXCLUDED.secret_enc, auto_create=EXCLUDED.auto_create`,
      [
        newId("int"),
        ctx.orgId,
        projectId,
        c.system,
        JSON.stringify(config),
        this.box.seal(secret),
        c.autoCreate,
      ],
    );
    return { system: c.system, autoCreate: c.autoCreate };
  }

  async list(
    ctx: OrgContext,
    projectId: string,
  ): Promise<{ system: string; config: unknown; autoCreate: boolean }[]> {
    requireScope(ctx, "read");
    const rows = await this.platform.core.db.query<Row>(
      "SELECT * FROM integrations WHERE org_id=$1 AND project_id=$2 ORDER BY system",
      [ctx.orgId, projectId],
    );
    return rows.map((r) => ({ system: r.system, config: r.config, autoCreate: r.auto_create }));
  }

  async disconnect(ctx: OrgContext, projectId: string, system: string): Promise<void> {
    requireScope(ctx, "admin");
    await this.platform.core.db.query(
      "DELETE FROM integrations WHERE org_id=$1 AND project_id=$2 AND system=$3",
      [ctx.orgId, projectId, system],
    );
  }

  private async trackers(
    ctx: OrgContext,
    projectId: string,
  ): Promise<{ tracker: ExternalTracker; autoCreate: boolean }[]> {
    const rows = await this.platform.core.db.query<Row>(
      "SELECT * FROM integrations WHERE org_id=$1 AND project_id=$2",
      [ctx.orgId, projectId],
    );
    return rows.map((r) => {
      const secret = this.box.open(r.secret_enc);
      const cfg = r.config as Record<string, string>;
      const tracker: ExternalTracker =
        r.system === "github"
          ? new GitHubIssuesTracker(
              {
                owner: cfg.owner!,
                repo: cfg.repo!,
                token: secret,
                ...(cfg.labels ? { labels: cfg.labels as unknown as string[] } : {}),
              },
              this.f,
            )
          : new JiraTracker(
              {
                baseUrl: cfg.baseUrl!,
                email: cfg.email!,
                apiToken: secret,
                projectKey: cfg.projectKey!,
                ...(cfg.issueType ? { issueType: cfg.issueType } : {}),
              },
              this.f,
            );
      return { tracker, autoCreate: r.auto_create };
    });
  }

  async github(ctx: OrgContext, projectId: string): Promise<GitHubIssuesTracker> {
    const t = (await this.trackers(ctx, projectId)).find((x) => x.tracker.system === "github");
    if (!t) throw new ValidationError("no GitHub connection for this project");
    return t.tracker as GitHubIssuesTracker;
  }

  async jira(ctx: OrgContext, projectId: string): Promise<JiraTracker> {
    const t = (await this.trackers(ctx, projectId)).find((x) => x.tracker.system === "jira");
    if (!t) throw new ValidationError("no Jira connection for this project");
    return t.tracker as JiraTracker;
  }

  /** Creates the external issue if missing, otherwise mirrors the current status. */
  async pushDefect(
    ctx: OrgContext,
    idOrKey: string,
    opts: { onlyAuto?: boolean; note?: string } = {},
  ): Promise<Defect> {
    let d = await this.platform.core.defects.get(ctx, idOrKey);
    for (const { tracker, autoCreate } of await this.trackers(ctx, d.projectId)) {
      const link = d.externalLinks.find((l) => l.system === tracker.system);
      if (!link) {
        if (opts.onlyAuto && !autoCreate) continue;
        const ref = await tracker.createIssue(d, this.consoleUrl);
        d = await this.platform.core.defects.addExternalLink(ctx, d.id, ref);
      } else {
        await tracker.pushStatus(link as ExternalIssueRef, d.status, opts.note);
      }
    }
    return d;
  }

  /**
   * Pulls external state. When a developer closes the external issue, our defect moves to "fixed"
   * (awaiting verification by re-running its tests). Returns the defects that changed.
   */
  async pull(ctx: OrgContext, projectId: string): Promise<Defect[]> {
    const trackers = await this.trackers(ctx, projectId);
    const changed: Defect[] = [];
    const open = (await this.platform.core.defects.list(ctx, { projectId })).filter((d) =>
      ["new", "triaged", "in_progress", "reopened"].includes(d.status),
    );
    for (const d of open) {
      for (const { tracker } of trackers) {
        const link = d.externalLinks.find((l) => l.system === tracker.system);
        if (!link) continue;
        const state = await tracker.fetchState(link as ExternalIssueRef);
        if (state === "done") {
          changed.push(
            await this.platform.core.defects.transition(
              ctx,
              d.id,
              "fixed",
              `Resolved in ${tracker.system} ${link.key}; awaiting verification.`,
            ),
          );
          break;
        }
        if (state === "in_progress" && d.status !== "in_progress") {
          changed.push(
            await this.platform.core.defects.transition(
              ctx,
              d.id,
              "in_progress",
              `In progress in ${tracker.system} ${link.key}.`,
            ),
          );
          break;
        }
      }
    }
    return changed;
  }

  /** Imports Jira stories as requirements (idempotent by key), reviews them, and posts the score back as a comment. */
  async importJiraStories(
    ctx: OrgContext,
    projectId: string,
    jql: string,
    opts: { review?: boolean; postComment?: boolean } = {},
  ): Promise<{ key: string; requirementId: string; score: number | null }[]> {
    const jira = await this.jira(ctx, projectId);
    const stories = await jira.searchStories(jql);
    const existing = new Map(
      (await this.platform.core.requirements.list(ctx, projectId)).map((r) => [r.externalKey, r]),
    );
    const out: { key: string; requirementId: string; score: number | null }[] = [];
    for (const s of stories) {
      const req =
        existing.get(s.key) ??
        (await this.platform.addRequirement(ctx, {
          projectId,
          title: s.summary,
          description: s.description,
          source: "jira",
          externalKey: s.key,
        }));
      let score: number | null = req.latestScore;
      if (opts.review !== false) {
        const rv = await this.platform.reviewRequirement(ctx, req.id);
        score = rv.score;
        if (opts.postComment !== false) {
          const top = rv.findings
            .slice(0, 5)
            .map((f) => `- [${f.severity}] ${f.problem} Suggestion: ${f.suggestion}`)
            .join("\n");
          await jira.comment(
            { system: "jira", key: s.key, url: s.url },
            `${BRAND.name} readiness score: ${rv.score}/100. ${rv.summary}\n${top}\n(AI review; nothing in this story was changed.)`,
          );
        }
      }
      out.push({ key: s.key, requirementId: req.id, score });
    }
    return out;
  }
}
