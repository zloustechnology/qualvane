import { parseUnifiedDiff } from "@qualvane/agents";
import {
  type ChangeFinding,
  type ChangeReview,
  maskText,
  NotFoundError,
  newId,
  type OrgContext,
  type Requirement,
  requireScope,
  type TestCase,
  ValidationError,
} from "@qualvane/core";
import {
  AzureDevOpsStories,
  type Fetch,
  fetchConfluencePage,
  LinearStories,
  type SourceStory,
} from "@qualvane/integrations";
import {
  coverageGaps,
  dedupeTests,
  type ExtractedStory,
  extractStories,
  fingerprint,
  htmlToText,
  type ImportedTest,
  type IntegrationImpact,
  importTestFile,
  indexRepo,
  integrationImpact,
  isIndexable,
  linkRepos,
  normPath,
  type RepoIndex,
  type RepoLink,
  readTar,
  type SourceFile,
  storiesFromFile,
} from "@qualvane/knowledge";
import { z } from "zod";
import type { Platform } from "./platform.js";

/** Upload limits: a file is sent as base64 JSON (API, MCP) or a form upload (console). */
export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const MAX_INDEX_FILES = 20_000;

export const UploadedFile = z.object({
  filename: z.string().min(1).max(300),
  /** base64 for binary files (.xlsx, .docx); plain text is also accepted for text files. */
  contentBase64: z.string().optional(),
  text: z.string().optional(),
});
export type UploadedFile = z.infer<typeof UploadedFile>;

function bufferOf(f: UploadedFile): Buffer {
  const buf =
    f.contentBase64 !== undefined
      ? Buffer.from(f.contentBase64, "base64")
      : Buffer.from(f.text ?? "", "utf8");
  if (buf.length === 0) throw new ValidationError(`${f.filename} is empty`);
  if (buf.length > MAX_UPLOAD_BYTES) throw new ValidationError(`${f.filename} is larger than 10 MB`);
  return buf;
}

export interface StoryImportResult {
  created: { id: string; title: string; externalKey: string | null; score: number | null }[];
  skipped: { title: string; reason: string }[];
}

export interface RepoSummary {
  id: string;
  name: string;
  url: string | null;
  indexedAt: string | null;
  stats: {
    files: number;
    languages: Record<string, number>;
    frameworks: string[];
    endpoints: number;
    calls: number;
    entities: number;
    topics: number;
    rules: number;
    tests: number;
    untestedEndpoints: number;
  } | null;
}

interface RepoRow {
  id: string;
  project_id: string;
  name: string;
  url: string | null;
  facts: RepoIndex | null;
  indexed_at: Date | string | null;
}

const summary = (r: RepoRow): RepoSummary => ({
  id: r.id,
  name: r.name,
  url: r.url,
  indexedAt: r.indexed_at ? new Date(r.indexed_at).toISOString() : null,
  stats: r.facts
    ? {
        files: r.facts.files,
        languages: r.facts.languages,
        frameworks: r.facts.frameworks,
        endpoints: r.facts.endpoints.length,
        calls: r.facts.calls.length,
        entities: r.facts.entities.length,
        topics: r.facts.topics.length,
        rules: r.facts.rules.length,
        tests: r.facts.tests.length,
        untestedEndpoints: coverageGaps(r.facts).untestedEndpoints.length,
      }
    : null,
});

/** Keeps facts, not code: rule texts and names are masked in case they carry customer data or secrets. */
function sanitize(ix: RepoIndex): RepoIndex {
  return { ...ix, rules: ix.rules.map((r) => ({ ...r, text: maskText(r.text) })) };
}

/**
 * Learns a customer's business, code and existing tests: story intake from files and trackers,
 * repository indexing, cross-repo links, integration impact, and test migration.
 */
export class Knowledge {
  constructor(
    private readonly platform: Platform,
    private readonly f: Fetch = fetch,
  ) {}

  // ---------------- stories ----------------

  private async saveStories(
    ctx: OrgContext,
    projectId: string,
    stories: (ExtractedStory | (SourceStory & { section?: string }))[],
    source: Requirement["source"],
    origin: string,
    review: boolean,
  ): Promise<StoryImportResult> {
    requireScope(ctx, "write");
    await this.platform.core.projects.get(ctx, projectId);
    const existing = await this.platform.core.requirements.list(ctx, projectId);
    const byKey = new Set(existing.map((r) => r.externalKey).filter(Boolean));
    const byTitle = new Set(existing.map((r) => r.title.toLowerCase()));
    const result: StoryImportResult = { created: [], skipped: [] };
    for (const s of stories) {
      const title = "title" in s ? s.title : "";
      const key = "key" in s ? s.key : (s as ExtractedStory).externalKey;
      if (!title.trim()) continue;
      if ((key && byKey.has(key)) || byTitle.has(title.toLowerCase())) {
        result.skipped.push({ title, reason: "already imported" });
        continue;
      }
      const section = "section" in s && s.section ? `\n\nSection: ${s.section}` : "";
      const req = await this.platform.addRequirement(ctx, {
        projectId,
        title: title.slice(0, 500),
        description: `${s.description}${section}`.trim().slice(0, 50_000),
        ...(s.acceptanceCriteria ? { acceptanceCriteria: s.acceptanceCriteria.slice(0, 50_000) } : {}),
        source,
        ...(key ? { externalKey: key } : {}),
      });
      if (key) byKey.add(key);
      byTitle.add(title.toLowerCase());
      const score = review ? (await this.platform.reviewRequirement(ctx, req.id)).score : null;
      result.created.push({ id: req.id, title: req.title, externalKey: req.externalKey, score });
    }
    await this.platform.core.evidence.append(ctx, "requirements.imported", projectId, {
      origin,
      source,
      created: result.created.length,
      skipped: result.skipped.length,
    });
    return result;
  }

  /** Stories from a spreadsheet, tracker export (CSV/XLSX) or requirements document (Word, Markdown, text, HTML). */
  async importStoryFile(
    ctx: OrgContext,
    projectId: string,
    file: UploadedFile,
    opts: { review?: boolean } = {},
  ): Promise<StoryImportResult> {
    let stories: ExtractedStory[];
    try {
      stories = storiesFromFile(file.filename, bufferOf(file));
    } catch (e) {
      throw new ValidationError((e as Error).message);
    }
    if (!stories.length) throw new ValidationError(`no stories or requirements found in ${file.filename}`);
    return this.saveStories(ctx, projectId, stories, "file", file.filename, opts.review ?? false);
  }

  async importAzureDevOps(
    ctx: OrgContext,
    projectId: string,
    opts: { wiql?: string; review?: boolean } = {},
  ): Promise<StoryImportResult> {
    const { config, secret } = await this.platform.trackers.connection(ctx, projectId, "azure_devops");
    const stories = await new AzureDevOpsStories(
      { orgUrl: config.orgUrl ?? "", project: config.project ?? "", token: secret },
      this.f,
    ).search(opts.wiql);
    return this.saveStories(ctx, projectId, stories, "azure_devops", "Azure DevOps", opts.review ?? false);
  }

  async importLinear(
    ctx: OrgContext,
    projectId: string,
    opts: { label?: string; review?: boolean } = {},
  ): Promise<StoryImportResult> {
    const { config, secret } = await this.platform.trackers.connection(ctx, projectId, "linear");
    const stories = await new LinearStories({ apiKey: secret, teamKey: config.teamKey ?? "" }, this.f).search(
      opts.label ? { label: opts.label } : {},
    );
    return this.saveStories(ctx, projectId, stories, "linear", "Linear", opts.review ?? false);
  }

  /** A Confluence page (BRD, PRD, spec) on the same Atlassian site as the connected Jira. */
  async importConfluence(
    ctx: OrgContext,
    projectId: string,
    page: string,
    opts: { review?: boolean } = {},
  ): Promise<StoryImportResult> {
    const { config, secret } = await this.platform.trackers.connection(ctx, projectId, "jira");
    const p = await fetchConfluencePage(
      { baseUrl: config.baseUrl ?? "", email: config.email ?? "", apiToken: secret },
      page,
      this.f,
    );
    const stories = extractStories(`# ${p.title}\n${htmlToText(p.html)}`);
    if (!stories.length) throw new ValidationError(`no stories or requirements found on "${p.title}"`);
    return this.saveStories(ctx, projectId, stories, "confluence", p.url, opts.review ?? false);
  }

  // ---------------- repositories ----------------

  async addRepo(
    ctx: OrgContext,
    projectId: string,
    input: { name: string; url?: string },
  ): Promise<RepoSummary> {
    requireScope(ctx, "write");
    const d = z
      .object({
        name: z
          .string()
          .min(1)
          .max(200)
          .regex(/^[\w.\-/]+$/),
        url: z.string().url().optional(),
      })
      .parse(input);
    await this.platform.core.projects.get(ctx, projectId);
    const rows = await this.platform.core.db.query<RepoRow>(
      `INSERT INTO repos (id, org_id, project_id, name, url) VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (project_id, name) DO UPDATE SET url=COALESCE(EXCLUDED.url, repos.url) RETURNING *`,
      [newId("repo"), ctx.orgId, projectId, d.name, d.url ?? null],
    );
    return summary(rows[0]!);
  }

  async listRepos(ctx: OrgContext, projectId: string): Promise<RepoSummary[]> {
    return (await this.repoRows(ctx, projectId)).map(summary);
  }

  private async repoRows(ctx: OrgContext, projectId: string): Promise<RepoRow[]> {
    requireScope(ctx, "read");
    return this.platform.core.db.query<RepoRow>(
      "SELECT * FROM repos WHERE org_id=$1 AND project_id=$2 ORDER BY name",
      [ctx.orgId, projectId],
    );
  }

  private async repoRow(ctx: OrgContext, repoId: string): Promise<RepoRow> {
    requireScope(ctx, "read");
    const rows = await this.platform.core.db.query<RepoRow>("SELECT * FROM repos WHERE org_id=$1 AND id=$2", [
      ctx.orgId,
      repoId,
    ]);
    if (!rows[0]) throw new NotFoundError("repo", repoId);
    return rows[0];
  }

  /** Indexes source files sent by the CLI, an agent or CI. Only extracted facts are stored. */
  async indexFiles(ctx: OrgContext, repoId: string, files: SourceFile[]): Promise<RepoSummary> {
    requireScope(ctx, "write");
    const row = await this.repoRow(ctx, repoId);
    if (files.length > MAX_INDEX_FILES) throw new ValidationError(`too many files (max ${MAX_INDEX_FILES})`);
    const ix = sanitize(
      indexRepo(
        row.name,
        files.filter((f) => isIndexable(f.path, f.content.length)),
      ),
    );
    const rows = await this.platform.core.db.query<RepoRow>(
      "UPDATE repos SET facts=$3, indexed_at=now() WHERE org_id=$1 AND id=$2 RETURNING *",
      [ctx.orgId, repoId, JSON.stringify(ix)],
    );
    const s = summary(rows[0]!);
    await this.platform.core.evidence.append(ctx, "repo.indexed", repoId, {
      repo: row.name,
      project: row.project_id,
      ...s.stats,
    });
    return s;
  }

  /** Downloads and indexes a GitHub repository (tarball API) with the project's GitHub connection or a given token. */
  async indexFromGitHub(
    ctx: OrgContext,
    repoId: string,
    opts: { owner: string; repo: string; ref?: string; token?: string },
  ): Promise<RepoSummary> {
    const row = await this.repoRow(ctx, repoId);
    const token =
      opts.token ??
      (await this.platform.trackers.connection(ctx, row.project_id, "github").catch(() => null))?.secret;
    if (!token) throw new ValidationError("no GitHub token: connect GitHub for this project or pass a token");
    const url = `https://api.github.com/repos/${encodeURIComponent(opts.owner)}/${encodeURIComponent(opts.repo)}/tarball${opts.ref ? `/${encodeURIComponent(opts.ref)}` : ""}`;
    const res = await this.f(url, {
      headers: { authorization: `Bearer ${token}`, "x-github-api-version": "2022-11-28" },
    });
    if (!res.ok) throw new ValidationError(`GitHub tarball download failed: ${res.status}`);
    const entries = readTar(Buffer.from(await res.arrayBuffer()), (n) =>
      isIndexable(n.replace(/^[^/]+\//, "")),
    );
    const files = [...entries].map(([p, b]) => ({
      path: p.replace(/^[^/]+\//, ""),
      content: b.toString("utf8"),
    }));
    if (!row.url)
      await this.platform.core.db.query("UPDATE repos SET url=$3 WHERE org_id=$1 AND id=$2", [
        ctx.orgId,
        repoId,
        `https://github.com/${opts.owner}/${opts.repo}`,
      ]);
    return this.indexFiles(ctx, repoId, files);
  }

  /** Everything learned for a project: repos, cross-repo links and test coverage gaps. */
  async graph(
    ctx: OrgContext,
    projectId: string,
  ): Promise<{
    repos: RepoSummary[];
    links: RepoLink[];
    untested: { repo: string; method: string; path: string; file: string }[];
    rules: { repo: string; text: string; file: string; line: number }[];
  }> {
    const rows = await this.repoRows(ctx, projectId);
    const ixs = rows.flatMap((r) => (r.facts ? [r.facts] : []));
    return {
      repos: rows.map(summary),
      links: linkRepos(ixs),
      untested: ixs.flatMap((ix) =>
        coverageGaps(ix).untestedEndpoints.map((e) => ({
          repo: ix.repo,
          method: e.method,
          path: e.path,
          file: `${e.file}:${e.line}`,
        })),
      ),
      rules: ixs
        .flatMap((ix) => ix.rules.map((r) => ({ repo: ix.repo, text: r.text, file: r.file, line: r.line })))
        .slice(0, 500),
    };
  }

  /** Facts from the code relevant to a story (endpoints, models, rules), for reviews and test design. */
  async contextFor(ctx: OrgContext, projectId: string, text: string, limit = 12): Promise<string[]> {
    const rows = await this.repoRows(ctx, projectId);
    const ixs = rows.flatMap((r) => (r.facts ? [r.facts] : []));
    if (!ixs.length) return [];
    const stop = new Set([
      "the",
      "and",
      "for",
      "with",
      "that",
      "this",
      "from",
      "into",
      "want",
      "able",
      "user",
      "customer",
      "should",
      "must",
      "when",
      "then",
      "given",
      "have",
      "can",
    ]);
    const words = new Set(
      text
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter((w) => w.length > 3 && !stop.has(w))
        .flatMap((w) => [w, w.replace(/s$/, ""), w.replace(/ies$/, "y")]),
    );
    const hits = (s: string) =>
      s
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter((w) => words.has(w) || words.has(w.replace(/s$/, ""))).length;
    const facts: { score: number; text: string }[] = [];
    for (const ix of ixs) {
      for (const e of ix.endpoints)
        facts.push({ score: hits(e.path) * 2, text: `endpoint ${e.method} ${e.path} (${ix.repo})` });
      for (const e of ix.entities)
        facts.push({
          score: hits(`${e.name} ${e.fields.join(" ")}`) * 2,
          text: `data ${e.name}(${e.fields.slice(0, 12).join(", ")}) (${ix.repo})`,
        });
      for (const r of ix.rules)
        facts.push({ score: hits(r.text) + 0.5, text: `rule ${r.text} (${ix.repo} ${r.file}:${r.line})` });
      for (const t of ix.topics)
        facts.push({
          score: hits(t.name) * 2,
          text: `event ${t.name} ${t.role === "produce" ? "published" : "consumed"} (${ix.repo})`,
        });
    }
    return facts
      .filter((f) => f.score >= 1.5)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map((f) => f.text);
  }

  /** Integration findings for a change to one repo of the project. */
  async integrationImpact(
    ctx: OrgContext,
    projectId: string,
    repo: string,
    diff: string,
  ): Promise<IntegrationImpact[]> {
    const rows = await this.repoRows(ctx, projectId);
    const ixs = rows.flatMap((r) => (r.facts ? [r.facts] : []));
    if (!ixs.some((i) => i.repo === repo))
      throw new ValidationError(`repo "${repo}" is not indexed in this project`);
    const changed = parseUnifiedDiff(diff).map((f) => ({
      path: f.path,
      lines: [...f.added, ...f.removed].map((l) => l.line),
    }));
    return integrationImpact(repo, changed, ixs, linkRepos(ixs));
  }

  /** Adds integration findings and suggested contract tests to a change review. */
  async enrichChangeReview(
    ctx: OrgContext,
    review: ChangeReview,
    repo: string,
    diff: string,
  ): Promise<ChangeReview> {
    const impact = await this.integrationImpact(ctx, review.projectId, repo, diff);
    if (!impact.length) return review;
    const findings: ChangeFinding[] = impact.map((i) => ({
      check: "api_contract",
      severity: i.level === "contract" ? "high" : "medium",
      file: i.reason.match(/\(([^)]+)\)/)?.[1]?.split(":")[0] ?? repo,
      line: null,
      message: i.reason,
      suggestion: i.suggestedTest,
    }));
    const risk = Math.max(review.risk, impact.some((i) => i.level === "contract") ? 70 : 50);
    return {
      ...review,
      risk,
      riskLevel: risk >= 70 ? "high" : "medium",
      summary: `${review.summary} Affects ${[...new Set(impact.map((i) => i.otherRepo))].join(", ")}: integration testing needed.`,
      findings: [...findings, ...review.findings],
      suggestedTests: [
        ...impact.map((i) => ({ type: "api" as const, reason: i.suggestedTest })),
        ...review.suggestedTests,
      ],
    };
  }

  /** Draft API test cases for endpoints that no existing test exercises. */
  async suggestTestsForGaps(ctx: OrgContext, projectId: string, limit = 25): Promise<TestCase[]> {
    requireScope(ctx, "write");
    const g = await this.graph(ctx, projectId);
    const rules = g.rules;
    const cases = g.untested
      .filter((e) => e.method !== "ANY")
      .slice(0, limit)
      .map((e) => {
        const related = rules.filter((r) => r.repo === e.repo && r.file === e.file.split(":")[0]).slice(0, 4);
        const path = e.path.replace(/\{\}/g, () => "{{id}}");
        const ok =
          e.method === "POST" ? [200, 201, 202] : e.method === "DELETE" ? [200, 202, 204] : [200, 204];
        return {
          projectId,
          requirementId: null,
          title: `${e.method} ${e.path} (${e.repo}) has no test`,
          intent: `Found in ${e.file} with no test exercising it.${related.length ? ` Rules to cover: ${related.map((r) => r.text).join("; ")}.` : ""}`,
          type: "api" as const,
          priority: (["POST", "PUT", "PATCH", "DELETE"].includes(e.method)
            ? "p1"
            : "p2") as TestCase["priority"],
          tags: ["from-code", `repo:${e.repo}`],
          definition: {
            kind: "api" as const,
            steps: [
              {
                name: `${e.method} ${path}`,
                method: e.method as "GET",
                path,
                headers: {},
                query: {},
                expect: { status: ok, bodyEquals: {} },
                capture: {},
              },
            ],
          },
          origin: "code" as const,
          dedupeKey: `code:${e.repo}:${e.method}:${e.path}`,
        };
      });
    return this.platform.core.testCases.createMany(ctx, cases);
  }

  // ---------------- test migration ----------------

  async importTests(
    ctx: OrgContext,
    projectId: string,
    files: UploadedFile[],
    opts: { approve?: boolean } = {},
  ): Promise<{
    imported: number;
    duplicates: { title: string; source: string }[];
    linkedToStories: number;
    needsReview: number;
    byFormat: Record<string, number>;
    errors: { file: string; error: string }[];
    cases: TestCase[];
  }> {
    requireScope(ctx, "write");
    await this.platform.core.projects.get(ctx, projectId);
    const parsed: ImportedTest[] = [];
    const errors: { file: string; error: string }[] = [];
    for (const f of files) {
      try {
        parsed.push(...importTestFile(f.filename, bufferOf(f)));
      } catch (e) {
        errors.push({ file: f.filename, error: (e as Error).message });
      }
    }
    if (!parsed.length && errors.length)
      throw new ValidationError(errors.map((e) => `${e.file}: ${e.error}`).join("; "));
    const existing = await this.platform.core.testCases.list(ctx, { projectId });
    const existingFp = new Set(existing.map((c) => fingerprint(c.title, stepTexts(c))));
    const { unique, duplicates } = dedupeTests(parsed, existingFp);
    const reqs = await this.platform.core.requirements.list(ctx, projectId);
    const byKey = new Map(reqs.filter((r) => r.externalKey).map((r) => [r.externalKey as string, r.id]));
    let linked = 0;
    const cases = unique.map((t) => {
      const requirementId = t.references.map((k) => byKey.get(k)).find(Boolean) ?? null;
      if (requirementId) linked++;
      return {
        projectId,
        requirementId,
        title: t.title.slice(0, 500),
        intent: `${t.intent} Source: ${t.source.ref}.`,
        type: t.type,
        priority: t.priority,
        tags: [...new Set(t.tags)].slice(0, 20),
        definition: t.definition,
        origin: "imported" as const,
        status: opts.approve && !t.tags.includes("needs-review") ? ("approved" as const) : ("draft" as const),
        dedupeKey: `import:${t.fingerprint}`.slice(0, 500),
      };
    });
    const created = await this.platform.core.testCases.createMany(ctx, cases);
    const byFormat: Record<string, number> = {};
    for (const t of unique) byFormat[t.source.format] = (byFormat[t.source.format] ?? 0) + 1;
    await this.platform.core.evidence.append(ctx, "tests.imported", projectId, {
      files: files.map((f) => f.filename),
      imported: created.length,
      duplicates: duplicates.length,
      byFormat,
      approved: opts.approve ?? false,
    });
    return {
      imported: created.length,
      duplicates: duplicates.map((d) => ({ title: d.title, source: `${d.source.file} (${d.source.ref})` })),
      linkedToStories: linked,
      needsReview: unique.filter((t) => t.tags.includes("needs-review")).length,
      byFormat,
      errors,
      cases: created,
    };
  }
}

function stepTexts(c: TestCase): string[] {
  const d = c.definition;
  if (d.kind === "api" || d.kind === "perf") return d.steps.map((s) => `${s.method} ${normPath(s.path)}`);
  if (d.kind === "ui")
    return d.steps.map((s) => `${s.action} ${s.label ?? s.text ?? s.name ?? s.value ?? ""}`);
  if (d.kind === "manual") return d.scenario.when;
  return [];
}
