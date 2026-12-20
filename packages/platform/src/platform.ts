import {
  designCasesFromOpenApi,
  designCasesWithLlm,
  exploreUiTest,
  reviewRequirement,
  scenariosToCases,
  suggestSeverity,
  triageFailure,
  uiCaseFrom,
  writeDefectReport,
} from "@qualvane/agents";
import {
  A11yTestDefinition,
  type CoreServices,
  checkReadOnly,
  createCoreServices,
  type Defect,
  gherkinText,
  type LLM,
  ModelGateway,
  NotFoundError,
  type OrgContext,
  openDb,
  PerfTestDefinition,
  PerfThresholds,
  type Project,
  type Requirement,
  type RequirementReview,
  type Run,
  type RunResult,
  requireScope,
  SecretBox,
  sha256,
  type TestCase,
  type UiStep,
  uiStepWriteReason,
  ValidationError,
} from "@qualvane/core";
import type { Fetch } from "@qualvane/integrations";
import {
  generateTestData,
  listOperations,
  type MockServer,
  type OpenApiDoc,
  parseOpenApi,
  startMockServer,
  type TestDataRequest,
} from "@qualvane/mock";
import type { Browser } from "@qualvane/runner";
import {
  type A11yViolation,
  blockWrites,
  type ExecuteResult,
  executeA11yTest,
  executeApiTest,
  executePerfTest,
  executeUiTest,
  exportK6Tests,
  exportTests,
  exportUiTests,
  launchBrowser,
  type PerfMetrics,
  performStep,
  snapshot,
} from "@qualvane/runner";
import { JOB_RUN, type RunJobPayload, Schedules, Webhooks, Worker } from "./automation.js";
import { ChangeReviews } from "./changes.js";
import { DataSets } from "./datasets.js";
import { Knowledge } from "./knowledge.js";
import { SecurityScanner } from "./security.js";
import { exportTenant, importTenant, type TenantBundle } from "./tenant.js";
import { TrackerSync } from "./trackers.js";

export interface PlatformConfig {
  databaseUrl?: string | undefined;
  dataDir?: string | undefined;
  /** PEM CA bundle for TLS to Postgres. */
  databaseCa?: string | undefined;
  evidenceSigningKey: string;
  /** Key for sealing integration credentials. Defaults to the evidence key (set both in production). */
  secretsKey?: string | undefined;
  llm: LLM;
  /** Public URL of this deployment, used in links from external issues. */
  publicUrl?: string | undefined;
  /** HTTP client for integrations (tests inject a fake). */
  fetch?: Fetch;
  /** Refuse webhook URLs on private networks or plain http. Default: on when NODE_ENV=production. */
  strictWebhookUrls?: boolean;
}

export interface RunTestsInput {
  projectId: string;
  /** Defaults to the project's baseUrl. */
  targetUrl?: string | undefined;
  /** Sent as Authorization on every request; never stored unmasked. */
  authHeader?: string | undefined;
  /** Specific cases; default = all approved API cases of the project. */
  testCaseIds?: string[] | undefined;
  tag?: string | undefined;
  trigger?: Run["trigger"];
  /** Retry failed cases once to detect flakiness (default true). */
  retryFailures?: boolean;
}

export interface RunReport {
  run: Run;
  results: RunResult[];
  defects: { defect: Defect; created: boolean }[];
}

/**
 * The application layer. API, MCP server, CLI and demo all call these methods, so behaviour
 * is identical whichever way a person or agent comes in.
 */
export class Platform {
  readonly mocks = new Map<string, MockServer>();
  readonly trackers: TrackerSync;
  readonly knowledge: Knowledge;
  readonly security: SecurityScanner;
  readonly changes: ChangeReviews;
  readonly dataSets: DataSets;
  readonly schedules: Schedules;
  readonly webhooks: Webhooks;
  private readonly box: SecretBox;

  private constructor(
    readonly core: CoreServices,
    readonly llm: ModelGateway,
    cfg: PlatformConfig,
  ) {
    this.box = new SecretBox(cfg.secretsKey || cfg.evidenceSigningKey);
    this.trackers = new TrackerSync(this, this.box, cfg.fetch ?? fetch, cfg.publicUrl);
    this.security = new SecurityScanner(this, cfg.fetch ?? fetch);
    this.changes = new ChangeReviews(this);
    this.knowledge = new Knowledge(this, cfg.fetch ?? fetch);
    this.dataSets = new DataSets(this);
    this.schedules = new Schedules(this, this.box);
    this.webhooks = new Webhooks(
      this,
      this.box,
      cfg.fetch ?? fetch,
      cfg.strictWebhookUrls ?? process.env.NODE_ENV === "production",
    );
  }

  /**
   * Exports one org for a move to another host (e.g. shared to private). Checks the audit trail
   * first. Ops-only: there is deliberately no API route, run it with the admin CLI.
   */
  async exportTenant(orgId: string): Promise<TenantBundle> {
    const v = await this.core.evidence.verify({ orgId, actor: "system:export", scopes: ["admin"] });
    if (!v.valid) throw new ValidationError(`audit trail is broken at ${v.brokenAt?.seq}; fix before moving`);
    return exportTenant(this.core.db, this.box, orgId, { count: v.count, headHash: v.headHash });
  }

  /** Imports a bundle, re-seals secrets and re-signs the audit trail with this host's keys, then records the move. */
  async importTenant(
    bundle: TenantBundle,
  ): Promise<{ counts: Record<string, number>; evidence: { count: number; headHash: string } }> {
    const counts = await importTenant(this.core.db, this.box, bundle);
    const ev = await this.core.evidence.resignImported(bundle.orgId);
    if (ev.headHash !== bundle.evidence.headHash || ev.count !== bundle.evidence.count) {
      throw new Error("imported audit trail differs from the exported one");
    }
    await this.core.evidence.append(
      { orgId: bundle.orgId, actor: "system:import", scopes: ["admin"] },
      "tenant.imported",
      bundle.orgId,
      {
        exportedAt: bundle.exportedAt,
        sourceHeadHash: bundle.evidence.headHash,
        records: counts,
      },
    );
    return { counts, evidence: ev };
  }

  /** A background worker for schedules, queued runs and webhook deliveries. Call start() or tick(). */
  createWorker(opts: { id?: string } = {}): Worker {
    return new Worker(this, this.box, opts);
  }

  /** Queues a test run for the worker and returns the job at once. The auth header is stored encrypted. */
  async enqueueRun(ctx: OrgContext, input: RunTestsInput) {
    requireScope(ctx, "run");
    await this.core.projects.get(ctx, input.projectId);
    const payload: RunJobPayload = {
      projectId: input.projectId,
      targetUrl: input.targetUrl,
      tag: input.tag,
      testCaseIds: input.testCaseIds,
      authSealed: input.authHeader ? this.box.seal(input.authHeader) : undefined,
      trigger: input.trigger ?? "manual",
    };
    return this.core.jobs.enqueue(ctx, { kind: JOB_RUN, payload, maxAttempts: 1 });
  }

  static async create(cfg: PlatformConfig): Promise<Platform> {
    const db = await openDb({ url: cfg.databaseUrl, dataDir: cfg.dataDir, ca: cfg.databaseCa });
    const core = createCoreServices(db, { evidenceSigningKey: cfg.evidenceSigningKey });
    return new Platform(core, new ModelGateway(cfg.llm, db), cfg);
  }

  /** Mirrors a defect to connected trackers; integration failures are recorded, never fatal to a run. */
  private async syncSafely(
    ctx: OrgContext,
    defectId: string,
    opts: { onlyAuto?: boolean; note?: string } = {},
  ) {
    try {
      return await this.trackers.pushDefect(ctx, defectId, opts);
    } catch (e) {
      await this.core.defects.comment(ctx, defectId, `Tracker sync failed: ${(e as Error).message}`);
      return null;
    }
  }

  async close(): Promise<void> {
    for (const m of this.mocks.values()) await m.close();
    this.mocks.clear();
    await this.core.db.close();
  }

  // ---------------- projects ----------------

  async createProject(
    ctx: OrgContext,
    input: { name: string; baseUrl?: string; openapi?: unknown; safeMode?: boolean },
  ): Promise<Project> {
    const p = await this.core.projects.create(ctx, {
      name: input.name,
      baseUrl: input.baseUrl,
      ...(input.safeMode ? { safeMode: true } : {}),
    });
    if (input.safeMode) await this.recordSafeMode(ctx, p.id, true);
    if (input.openapi) return this.importOpenApi(ctx, p.id, input.openapi);
    return p;
  }

  /**
   * Turns read-only safe mode on or off for a project. With it on, runs only execute tests that view
   * pages, read data or sign in; the browser blocks any write the app still tries.
   */
  async setSafeMode(ctx: OrgContext, projectId: string, on: boolean): Promise<Project> {
    const before = await this.core.projects.get(ctx, projectId);
    const p = await this.core.projects.update(ctx, projectId, { safeMode: on });
    if (before.safeMode !== on) await this.recordSafeMode(ctx, projectId, on);
    return p;
  }

  private async recordSafeMode(ctx: OrgContext, projectId: string, on: boolean): Promise<void> {
    await this.core.evidence.append(ctx, "project.safe_mode", projectId, { projectId, safeMode: on });
  }

  /** Throws when safe mode is on and the steps would change data. */
  private assertReadOnly(project: Project, def: Parameters<typeof checkReadOnly>[0], what: string): void {
    if (!project.safeMode) return;
    const check = checkReadOnly(def);
    if (!check.readOnly)
      throw new ValidationError(
        `Safe mode is on for ${project.name}, so this ${what} won't run: ${check.reasons.join("; ")}`,
      );
  }

  async importOpenApi(ctx: OrgContext, projectId: string, spec: unknown): Promise<Project> {
    const doc = parseOpenApi(spec as string | object);
    const ops = listOperations(doc);
    if (ops.length === 0) throw new ValidationError("OpenAPI document has no operations");
    return this.core.projects.setOpenApi(ctx, projectId, doc);
  }

  private async openapiOf(ctx: OrgContext, projectId: string): Promise<OpenApiDoc> {
    const p = await this.core.projects.get(ctx, projectId);
    if (!p.openapi) throw new ValidationError(`project ${projectId} has no OpenAPI spec; import one first`);
    return p.openapi as OpenApiDoc;
  }

  // ---------------- requirements ----------------

  addRequirement(ctx: OrgContext, input: unknown): Promise<Requirement> {
    return this.core.requirements.create(ctx, input);
  }

  async reviewRequirement(ctx: OrgContext, requirementId: string): Promise<RequirementReview> {
    requireScope(ctx, "write");
    const req = await this.core.requirements.get(ctx, requirementId);
    const project = await this.core.projects.get(ctx, req.projectId);
    const related = (await this.core.requirements.list(ctx, req.projectId))
      .filter((r) => r.id !== req.id)
      .map((r) => r.title)
      .slice(0, 30);
    const codeFacts = await this.knowledge.contextFor(
      ctx,
      req.projectId,
      `${req.title}\n${req.description}\n${req.acceptanceCriteria ?? ""}`,
    );
    const { output, model } = await reviewRequirement(this.llm, req, {
      projectName: project.name,
      relatedTitles: related,
      codeFacts,
      orgId: ctx.orgId,
    });
    const review = await this.core.requirements.saveReview(ctx, requirementId, output, model);
    await this.core.evidence.append(ctx, "requirement.reviewed", requirementId, {
      reviewId: review.id,
      score: output.score,
      findings: output.findings.length,
      codeFacts: codeFacts.length,
      model,
      ai: true,
    });
    return review;
  }

  /**
   * Edits a requirement (by a person) and reviews it again, so the score reflects the new text.
   * Returns the new review and the score before the edit.
   */
  async updateRequirement(
    ctx: OrgContext,
    requirementId: string,
    patch: { title?: string; description?: string; acceptanceCriteria?: string | null },
    reason: "edited" | "rewrite_applied" = "edited",
  ): Promise<{ requirement: Requirement; review: RequirementReview; previousScore: number | null }> {
    const before = await this.core.requirements.get(ctx, requirementId);
    const requirement = await this.core.requirements.update(ctx, requirementId, patch);
    await this.core.evidence.append(ctx, "requirement.updated", requirementId, {
      reason,
      previousScore: before.latestScore,
      changed: Object.keys(patch),
      externalKey: before.externalKey,
    });
    const review = await this.reviewRequirement(ctx, requirementId);
    return {
      requirement: await this.core.requirements.get(ctx, requirementId),
      review,
      previousScore: before.latestScore,
    };
  }

  /**
   * Applies a review's proposed rewrite: the description becomes the proposed text and the acceptance
   * criteria become its Given/When/Then scenarios. Then the requirement is reviewed again.
   */
  async applyRewrite(
    ctx: OrgContext,
    reviewId: string,
  ): Promise<{ requirement: Requirement; review: RequirementReview; previousScore: number | null }> {
    const rv = await this.core.requirements.getReview(ctx, reviewId);
    if (!rv.proposedDescription.trim()) throw new ValidationError("this review has no proposed rewrite");
    return this.updateRequirement(
      ctx,
      rv.requirementId,
      {
        description: rv.proposedDescription,
        ...(rv.acceptanceCriteria.length ? { acceptanceCriteria: gherkinText(rv.acceptanceCriteria) } : {}),
      },
      "rewrite_applied",
    );
  }

  /** Accepts the review's Given/When/Then criteria as draft test cases linked to the requirement. */
  async acceptCriteria(ctx: OrgContext, reviewId: string, titles?: string[]): Promise<TestCase[]> {
    const review = await this.core.requirements.getReview(ctx, reviewId);
    const req = await this.core.requirements.get(ctx, review.requirementId);
    const chosen = titles
      ? review.acceptanceCriteria.filter((s) => titles.includes(s.title))
      : review.acceptanceCriteria;
    return this.core.testCases.createMany(ctx, scenariosToCases(req.projectId, req.id, chosen));
  }

  // ---------------- test cases ----------------

  async generateTestCases(
    ctx: OrgContext,
    projectId: string,
    opts: { fromRequirementId?: string; useLlm?: boolean; operationIds?: string[]; tags?: string[] } = {},
  ): Promise<TestCase[]> {
    const doc = await this.openapiOf(ctx, projectId);
    const include =
      opts.operationIds || opts.tags
        ? {
            ...(opts.operationIds ? { operationIds: opts.operationIds } : {}),
            ...(opts.tags ? { tags: opts.tags } : {}),
          }
        : undefined;
    const created = await this.core.testCases.createMany(
      ctx,
      designCasesFromOpenApi(doc, projectId, include ? { include } : {}),
    );
    if (opts.useLlm && !this.llm.isFake && opts.fromRequirementId) {
      const review = await this.core.requirements.latestReview(ctx, opts.fromRequirementId);
      if (review) {
        const llmCases = await designCasesWithLlm(this.llm, {
          projectId,
          requirementId: opts.fromRequirementId,
          criteria: review.acceptanceCriteria,
          operations: listOperations(doc),
          orgId: ctx.orgId,
        });
        created.push(...(await this.core.testCases.createMany(ctx, llmCases)));
      }
    }
    return created;
  }

  // ---------------- runs ----------------

  async runTests(ctx: OrgContext, input: RunTestsInput): Promise<RunReport> {
    requireScope(ctx, "run");
    const project = await this.core.projects.get(ctx, input.projectId);
    const targetUrl = input.targetUrl ?? project.baseUrl;
    if (!targetUrl) throw new ValidationError("no targetUrl given and the project has no baseUrl");

    let cases: TestCase[];
    if (input.testCaseIds?.length) {
      cases = await Promise.all(input.testCaseIds.map((id) => this.core.testCases.get(ctx, id)));
    } else {
      cases = await this.core.testCases.list(ctx, {
        projectId: project.id,
        status: "approved",
        tag: input.tag,
      });
    }
    cases = cases.filter((c) => c.definition.kind !== "manual");

    const previous = (await this.core.runs.list(ctx, project.id, 1))[0];
    const prevResults = previous ? await this.core.runs.results(ctx, previous.id) : [];
    const prevPassed = new Set(prevResults.filter((r) => r.status === "passed").map((r) => r.testCaseId));

    const run = await this.core.runs.create(ctx, project.id, input.trigger ?? "manual", targetUrl);
    const headers: Record<string, string> = input.authHeader ? { authorization: input.authHeader } : {};
    const results: RunResult[] = [];
    const defects: RunReport["defects"] = [];

    let browser: Browser | null = null;
    const readOnly = project.safeMode;
    try {
      for (const tc of cases) {
        const def = tc.definition;
        if (def.kind === "manual") continue;
        if (readOnly) {
          const check = checkReadOnly(def);
          if (!check.readOnly) {
            results.push(
              await this.core.runs.addResult(ctx, {
                runId: run.id,
                testCaseId: tc.id,
                status: "skipped",
                attempts: 0,
                durationMs: 0,
                logs: [
                  {
                    step: "safe mode",
                    request: { method: "SKIP", url: targetUrl, headers: {} },
                    response: null,
                    assertions: [],
                    error: `SafeModeSkipped: this test would change data (${check.reasons.join("; ")})`,
                  },
                ],
                failureSignature: null,
                triage: null,
                defectId: null,
              }),
            );
            continue;
          }
        }
        if ((def.kind === "ui" || def.kind === "a11y") && !browser) browser = await launchBrowser();
        const exec = (): Promise<ExecuteResult> => {
          switch (def.kind) {
            case "ui":
              return executeUiTest(def, {
                baseUrl: targetUrl,
                browser: browser!,
                screenshotOnFailure: false,
                readOnly,
              });
            case "a11y":
              return executeA11yTest(def, { baseUrl: targetUrl, browser: browser!, readOnly });
            case "perf":
              return executePerfTest(def, { baseUrl: targetUrl, headers });
            default:
              return executeApiTest(def, { baseUrl: targetUrl, headers });
          }
        };
        let r = await exec();
        let attempts = 1;
        let retryStatus: "passed" | "failed" | "error" | null = null;
        // Load tests are not retried: a rerun doubles the load and hides real slowness.
        if (
          r.status !== "passed" &&
          r.status !== "skipped" &&
          input.retryFailures !== false &&
          def.kind !== "perf"
        ) {
          const again = await exec();
          attempts = 2;
          retryStatus = again.status === "skipped" ? null : again.status;
          if (again.status === "passed") r = { ...r }; // keep first failure logs as evidence of flakiness
        }
        let triage: RunResult["triage"] = null;
        if (r.status === "failed" || r.status === "error") {
          triage = await triageFailure(
            this.llm,
            {
              testCase: tc,
              status: r.status,
              logs: r.logs,
              retryStatus,
              passedPreviously: prevPassed.has(tc.id),
            },
            ctx.orgId,
          );
        }
        const finalStatus = retryStatus === "passed" ? "passed" : r.status;
        let result = await this.core.runs.addResult(ctx, {
          runId: run.id,
          testCaseId: tc.id,
          status: finalStatus,
          attempts,
          durationMs: r.durationMs,
          logs: r.logs,
          failureSignature: r.failureSignature,
          triage,
          defectId: null,
        });
        if (triage?.category === "product_defect" && r.failureSignature) {
          const report = writeDefectReport(tc, r.logs, triage);
          const d = await this.core.defects.report(ctx, {
            projectId: project.id,
            ...report,
            severity: suggestSeverity(tc, triage),
            signature: r.failureSignature,
            testCaseId: tc.id,
          });
          const i = defects.findIndex((x) => x.defect.id === d.defect.id);
          if (i >= 0) defects[i] = { defect: d.defect, created: defects[i]!.created || d.created };
          else defects.push(d);
          await this.core.runs.setResultDefect(ctx, result.id, d.defect.id);
          result = { ...result, defectId: d.defect.id };
        }
        results.push(result);
      }
    } finally {
      await browser?.close();
    }

    for (const d of defects) {
      const synced = await this.syncSafely(ctx, d.defect.id, { onlyAuto: true });
      if (synced) d.defect = synced;
    }

    const finished = await this.core.runs.finish(ctx, run.id);
    await this.core.evidence.append(ctx, "run.completed", run.id, {
      projectId: project.id,
      trigger: finished.trigger,
      targetUrl,
      status: finished.status,
      summary: finished.summary,
      cases: results.map((r) => ({
        testCaseId: r.testCaseId,
        status: r.status,
        triage: r.triage?.category ?? null,
      })),
      defects: defects.map((d) => d.defect.key),
    });
    const event = {
      runId: finished.id,
      projectId: project.id,
      projectName: project.name,
      trigger: finished.trigger,
      status: finished.status,
      summary: finished.summary,
    };
    await this.webhooks.emit(ctx, "run.completed", event);
    if (finished.status !== "passed") await this.webhooks.emit(ctx, "run.failed", event);
    for (const d of defects.filter((x) => x.created)) {
      await this.webhooks.emit(ctx, "defect.created", {
        key: d.defect.key,
        id: d.defect.id,
        title: d.defect.title,
        severity: d.defect.severity,
        projectId: project.id,
        runId: finished.id,
      });
    }
    return { run: finished, results, defects };
  }

  /** Phase-1 "verify a change": run the project's approved cases and return one verdict. */
  async verifyChange(
    ctx: OrgContext,
    input: Omit<RunTestsInput, "trigger"> & { description?: string },
  ): Promise<{ verdict: "pass" | "fail" | "blocked"; report: RunReport; summary: string }> {
    const report = await this.runTests(ctx, { ...input, trigger: "agent" });
    const realDefects = report.results.filter((r) => r.triage?.category === "product_defect").length;
    const envProblems = report.results.filter((r) => r.triage?.category === "environment").length;
    const verdict =
      realDefects > 0
        ? "fail"
        : envProblems > 0
          ? "blocked"
          : report.run.status === "passed"
            ? "pass"
            : "fail";
    const s = report.run.summary;
    const summary =
      `${s.passed}/${s.total} passed. ` +
      (realDefects
        ? `${realDefects} failing check(s) caused by ${report.defects.length} product defect(s): ${report.defects.map((d) => `${d.defect.key} ${d.defect.title}`).join("; ")} `
        : "") +
      (envProblems ? `${envProblems} environment problem(s); fix the environment and re-run. ` : "");
    return { verdict, report, summary: summary.trim() };
  }

  /**
   * Re-runs the cases linked to a defect. All pass: the defect moves to verified, then closed, with evidence.
   * Any fail: it is reopened (or stays open) with the new evidence.
   */
  async verifyDefect(
    ctx: OrgContext,
    idOrKey: string,
    input: { targetUrl?: string; authHeader?: string } = {},
  ): Promise<{ defect: Defect; passed: boolean; report: RunReport }> {
    const d = await this.core.defects.get(ctx, idOrKey);
    const report = await this.runTests(ctx, {
      projectId: d.projectId,
      targetUrl: input.targetUrl,
      authHeader: input.authHeader,
      testCaseIds: d.testCaseIds,
      trigger: "defect_verification",
    });
    const passed = report.results.length > 0 && report.results.every((r) => r.status === "passed");
    let cur = d;
    const note = `Verification run ${report.run.id}: ${report.run.summary.passed}/${report.run.summary.total} passed.`;
    if (passed) {
      if (["new", "triaged", "in_progress", "reopened"].includes(cur.status)) {
        cur = await this.core.defects.transition(ctx, cur.id, "fixed", "Marked fixed: linked tests pass.");
      }
      if (cur.status === "fixed") cur = await this.core.defects.transition(ctx, cur.id, "verified", note);
      if (cur.status === "verified") cur = await this.core.defects.transition(ctx, cur.id, "closed");
    } else if (cur.status === "fixed" || cur.status === "verified" || cur.status === "closed") {
      cur = await this.core.defects.transition(ctx, cur.id, "reopened", note);
    } else {
      await this.core.defects.comment(ctx, cur.id, `${note} Still failing.`);
    }
    if (cur.externalLinks.length) cur = (await this.syncSafely(ctx, cur.id, { note })) ?? cur;
    return { defect: cur, passed, report };
  }

  // ---------------- export, data, mocks ----------------

  async exportTests(ctx: OrgContext, projectId: string, outDir: string): Promise<string[]> {
    const approved = await this.core.testCases.list(ctx, { projectId, status: "approved" });
    const api = approved.filter((c) => c.definition.kind === "api");
    const ui = approved.filter((c) => c.definition.kind === "ui" || c.definition.kind === "a11y");
    const perf = approved.filter((c) => c.definition.kind === "perf");
    if (api.length + ui.length + perf.length === 0)
      throw new ValidationError("no approved automated test cases to export");
    const files = api.length ? await exportTests(api, outDir) : [];
    if (ui.length) files.push(...(await exportUiTests(ui, `${outDir}/ui`)));
    if (perf.length) files.push(...exportK6Tests(perf, `${outDir}/perf`));
    return files;
  }

  /**
   * Load-tests an API flow (from an existing API test case, or given steps) and saves a draft perf test.
   * Only run against environments you are allowed to load; virtual users and duration are capped.
   */
  async checkPerformance(
    ctx: OrgContext,
    projectId: string,
    input: {
      fromTestCaseId?: string | undefined;
      steps?: unknown[] | undefined;
      virtualUsers?: number | undefined;
      durationSec?: number | undefined;
      rampUpSec?: number | undefined;
      thresholds?:
        | { p95Ms?: number | undefined; errorRatePct?: number | undefined; minRps?: number | undefined }
        | undefined;
      targetUrl?: string | undefined;
      authHeader?: string | undefined;
    },
  ): Promise<{ status: string; metrics: PerfMetrics; testCase: TestCase | null }> {
    requireScope(ctx, "run");
    const project = await this.core.projects.get(ctx, projectId);
    const baseUrl = input.targetUrl ?? project.baseUrl;
    if (!baseUrl) throw new ValidationError("no targetUrl given and the project has no baseUrl");
    let steps = input.steps;
    let title = "custom flow";
    if (input.fromTestCaseId) {
      const src = await this.core.testCases.get(ctx, input.fromTestCaseId);
      if (src.definition.kind !== "api") throw new ValidationError("fromTestCaseId must be an API test case");
      steps = src.definition.steps;
      title = src.title;
    }
    if (!steps?.length) throw new ValidationError("give fromTestCaseId or steps");
    const def = PerfTestDefinition.parse({
      kind: "perf",
      steps,
      ...(input.virtualUsers ? { virtualUsers: input.virtualUsers } : {}),
      ...(input.durationSec ? { durationSec: input.durationSec } : {}),
      ...(input.rampUpSec ? { rampUpSec: input.rampUpSec } : {}),
      thresholds: PerfThresholds.parse(input.thresholds ?? {}),
    });
    this.assertReadOnly(project, def, "load test");
    const r = await executePerfTest(def, {
      baseUrl,
      headers: input.authHeader ? { authorization: input.authHeader } : {},
    });
    const [tc] = await this.core.testCases.createMany(ctx, [
      {
        projectId,
        requirementId: null,
        title: `Load: ${title} (${def.virtualUsers} users, p95 <= ${def.thresholds.p95Ms} ms)`.slice(0, 200),
        intent: `Under ${def.virtualUsers} concurrent users for ${def.durationSec}s, p95 stays at or below ${def.thresholds.p95Ms} ms and errors at or below ${def.thresholds.errorRatePct}%.`,
        type: "performance",
        priority: "p2",
        tags: ["perf", "load"],
        definition: def,
        origin: "manual",
        dedupeKey: `perf:${sha256(JSON.stringify(def)).slice(0, 16)}`,
      },
    ]);
    await this.core.evidence.append(ctx, "ai.decision", tc?.id ?? projectId, {
      decision: "performance.checked",
      projectId,
      status: r.status,
      metrics: {
        ...r.metrics,
        steps: r.metrics.steps.map((x) => ({ step: x.step, p95: x.p95, errors: x.errors })),
      },
    });
    return { status: r.status, metrics: r.metrics, testCase: tc ?? null };
  }

  /**
   * Accessibility check (axe-core, WCAG 2.2 AA by default) of the given pages, after optional setup steps
   * such as signing in. Returns the violations now and saves a draft a11y test case for regression runs.
   */
  async checkAccessibility(
    ctx: OrgContext,
    projectId: string,
    input: {
      pages: string[];
      setup?: UiStep[] | undefined;
      targetUrl?: string | undefined;
      standard?: "wcag21aa" | "wcag22aa" | undefined;
      failOn?: "minor" | "moderate" | "serious" | "critical" | undefined;
    },
  ): Promise<{ status: string; violations: A11yViolation[]; testCase: TestCase | null }> {
    requireScope(ctx, "run");
    const project = await this.core.projects.get(ctx, projectId);
    const baseUrl = input.targetUrl ?? project.baseUrl;
    if (!baseUrl) throw new ValidationError("no targetUrl given and the project has no baseUrl");
    if (!input.pages.length) throw new ValidationError("pages is required");
    const def = A11yTestDefinition.parse({
      kind: "a11y",
      setup: input.setup ?? [],
      pages: input.pages,
      ...(input.standard ? { standard: input.standard } : {}),
      ...(input.failOn ? { failOn: input.failOn } : {}),
    });
    this.assertReadOnly(project, def, "accessibility check");
    const r = await executeA11yTest(def, { baseUrl, readOnly: project.safeMode });
    const [tc] = await this.core.testCases.createMany(ctx, [
      {
        projectId,
        requirementId: null,
        title: `Accessibility (${def.standard.toUpperCase()}): ${def.pages.join(", ")}`.slice(0, 200),
        intent: `Pages meet ${def.standard.toUpperCase()} with no ${def.failOn}+ violations (European Accessibility Act / EN 301 549).`,
        type: "accessibility",
        priority: "p1",
        tags: ["a11y", "wcag"],
        definition: def,
        origin: "manual",
        dedupeKey: `a11y:${def.standard}:${def.pages.join(",")}`,
      },
    ]);
    await this.core.evidence.append(ctx, "ai.decision", tc?.id ?? projectId, {
      decision: "accessibility.checked",
      projectId,
      pages: def.pages,
      standard: def.standard,
      status: r.status,
      violations: r.violations.map((v) => ({
        page: v.page,
        rule: v.rule,
        impact: v.impact,
        count: v.targets.length,
      })),
    });
    return { status: r.status, violations: r.violations, testCase: tc ?? null };
  }

  /**
   * The UI test agent explores the running app in a real browser and records a draft test for
   * the intent ("log in as noa/demo and transfer -5; it must be rejected"). A person approves it.
   */
  async generateUiTest(
    ctx: OrgContext,
    projectId: string,
    input: {
      intent: string;
      startPath?: string | undefined;
      targetUrl?: string | undefined;
      maxSteps?: number;
    },
  ): Promise<{ testCase: TestCase; transcript: unknown[]; complete: boolean }> {
    requireScope(ctx, "write");
    const project = await this.core.projects.get(ctx, projectId);
    const baseUrl = input.targetUrl ?? project.baseUrl;
    if (!baseUrl) throw new ValidationError("no targetUrl given and the project has no baseUrl");
    if (!input.intent?.trim()) throw new ValidationError("intent is required");
    const browser = await launchBrowser();
    try {
      const context = await browser.newContext();
      const blocked = project.safeMode ? await blockWrites(context) : null;
      const page = await context.newPage();
      const perform = async (s: UiStep): Promise<void> => {
        const reason = project.safeMode ? uiStepWriteReason(s) : null;
        if (reason) throw new Error(`Safe mode is on: ${reason}. Only view pages, read data or sign in.`);
        const before = blocked?.length ?? 0;
        await performStep(page, baseUrl, s, 6000);
        if (blocked && blocked.length > before)
          throw new Error(`Safe mode blocked a change to data: ${blocked.slice(before).join(", ")}`);
      };
      const r = await exploreUiTest(
        this.llm,
        { snapshot: () => snapshot(page), perform },
        {
          intent: input.intent,
          ...(input.startPath ? { startPath: input.startPath } : {}),
          ...(input.maxSteps ? { maxSteps: input.maxSteps } : {}),
          orgId: ctx.orgId,
          ...(project.safeMode
            ? {
                guidance:
                  "Safe mode is on: the app uses real data. Only open pages, read what is shown and sign in. Never create, change or delete anything.",
              }
            : {}),
        },
      );
      const [tc] = await this.core.testCases.createMany(ctx, [uiCaseFrom(projectId, input.intent, r)]);
      await this.core.evidence.append(ctx, "ai.decision", tc!.id, {
        decision: "ui_test.generated",
        projectId,
        intent: input.intent,
        steps: r.definition.steps.length,
        complete: r.complete,
        model: this.llm.llm.name,
      });
      return { testCase: tc!, transcript: r.transcript, complete: r.complete };
    } finally {
      await browser.close();
    }
  }

  generateTestData(req: TestDataRequest): unknown[] {
    return generateTestData(req);
  }

  async startMock(
    ctx: OrgContext,
    projectId: string,
    opts: { port?: number; seed?: number; stateful?: boolean; dataSetId?: string } = {},
  ): Promise<{ url: string; operations: number; seeded: Record<string, number> }> {
    requireScope(ctx, "run");
    const doc = await this.openapiOf(ctx, projectId);
    const key = `${ctx.orgId}:${projectId}`;
    const existing = this.mocks.get(key);
    if (existing) {
      const seeded = Object.fromEntries([...existing.store.entries()].map(([k, v]) => [k, v.length]));
      return { url: existing.url, operations: existing.operations.length, seeded };
    }
    // Serve a data set's collections under the spec's collection paths with the same last segment.
    let data: Record<string, unknown[]> | undefined;
    if (opts.dataSetId) {
      const ds = await this.dataSets.get(ctx, opts.dataSetId, projectId);
      const collections = listOperations(doc)
        .filter((o) => !o.path.includes("{"))
        .map((o) => o.path);
      data = {};
      for (const [name, rows] of Object.entries(ds.data)) {
        const path = collections.find((c) => c.split("/").pop() === name);
        if (path) data[path] = rows;
      }
    }
    const mock = await startMockServer(doc, {
      ...(opts.port !== undefined ? { port: opts.port } : {}),
      ...(opts.seed !== undefined ? { seed: opts.seed } : {}),
      ...(opts.stateful ? { stateful: true } : {}),
      ...(data ? { data } : {}),
    });
    this.mocks.set(key, mock);
    const seeded = Object.fromEntries([...mock.store.entries()].map(([k, v]) => [k, v.length]));
    return { url: mock.url, operations: mock.operations.length, seeded };
  }

  async stopMock(ctx: OrgContext, projectId: string): Promise<boolean> {
    const key = `${ctx.orgId}:${projectId}`;
    const m = this.mocks.get(key);
    if (!m) return false;
    await m.close();
    this.mocks.delete(key);
    return true;
  }

  async getRun(ctx: OrgContext, runId: string): Promise<{ run: Run; results: RunResult[] }> {
    const run = await this.core.runs.get(ctx, runId);
    if (!run) throw new NotFoundError("run", runId);
    return { run, results: await this.core.runs.results(ctx, runId) };
  }
}
