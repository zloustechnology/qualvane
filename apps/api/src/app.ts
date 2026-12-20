import {
  BRAND,
  BudgetExceededError,
  CreateRequirementInput,
  CreateScheduleInput,
  DefectStatus,
  ForbiddenError,
  ipAllowed,
  JobStatus,
  NotFoundError,
  type OrgContext,
  parseAllowlist,
  Role,
  requireScope,
  Severity,
  UiStep,
  ValidationError,
  WebhookEvent,
} from "@qualvane/core";
import { type Platform, UploadedFile } from "@qualvane/platform";
import { Hono } from "hono";
import { secureHeaders } from "hono/secure-headers";
import { z } from "zod";
import { createConsole } from "./console/routes.js";
import { type NetOptions, requestIp } from "./net.js";
import { createSite } from "./site.js";

type Env = { Variables: { ctx: OrgContext } };

const RunInput = z.object({
  targetUrl: z.string().url().optional(),
  authHeader: z.string().optional(),
  testCaseIds: z.array(z.string()).optional(),
  tag: z.string().optional(),
});

export interface AppOptions extends NetOptions {
  /** Required to run first-time setup in the console when set (always set it in production). */
  setupToken?: string | undefined;
  /** Canonical public URL, e.g. https://qualvane.com. */
  publicUrl?: string | undefined;
  /** Shown on the landing page as the early-access contact. Hidden when unset. */
  contactEmail?: string | undefined;
}

export function createApp(platform: Platform, opts: AppOptions = {}): Hono<Env> {
  const app = new Hono<Env>();
  const { core } = platform;

  app.onError((err, c) => {
    if (err instanceof z.ZodError) return c.json({ error: "validation_failed", issues: err.issues }, 400);
    if (err instanceof ValidationError)
      return c.json({ error: "validation_failed", message: err.message }, 400);
    if (err instanceof NotFoundError) return c.json({ error: "not_found", message: err.message }, 404);
    if (err instanceof ForbiddenError) return c.json({ error: "forbidden", message: err.message }, 403);
    if (err instanceof BudgetExceededError)
      return c.json({ error: "ai_budget_reached", message: err.message }, 402);
    console.error(err);
    return c.json({ error: "internal_error" }, 500);
  });

  app.use(
    "*",
    secureHeaders({
      contentSecurityPolicy: {
        defaultSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", "data:"],
        scriptSrc: ["'none'"],
        frameAncestors: ["'none'"],
        formAction: ["'self'"],
        baseUri: ["'none'"],
      },
      strictTransportSecurity: "max-age=31536000; includeSubDomains",
      referrerPolicy: "strict-origin-when-cross-origin",
      crossOriginEmbedderPolicy: false,
    }),
  );

  // Private hosts: only the customer's networks reach anything but the health probes.
  const hostList = opts.hostIpAllowlist?.length ? parseAllowlist(opts.hostIpAllowlist) : null;
  if (hostList) {
    app.use("*", async (c, next) => {
      if (c.req.path === "/health" || c.req.path === "/ready") return next();
      if (!ipAllowed(requestIp(c, opts), hostList)) return c.text("Forbidden", 403);
      await next();
    });
  }

  /** Liveness: the process is up. */
  app.get("/health", (c) => c.json({ ok: true, name: BRAND.name }));
  /** Readiness: the database answers. Load balancers should route only to ready instances. */
  app.get("/ready", async (c) => {
    try {
      await core.db.query("SELECT 1");
      return c.json({ ok: true });
    } catch {
      return c.json({ ok: false }, 503);
    }
  });
  app.route("/console", createConsole(platform, opts));
  app.route("/", createSite(opts));
  app.get("/openapi.json", (c) => c.json(openApiDocument()));

  app.use("/v1/*", async (c, next) => {
    const header = c.req.header("authorization") ?? "";
    const key = header.startsWith("Bearer ") ? header.slice(7) : (c.req.header("x-api-key") ?? "");
    const ctx = !key
      ? null
      : key.startsWith("qvs_")
        ? await core.users.authenticateSession(key)
        : await core.orgs.authenticate(key);
    if (!ctx) return c.json({ error: "unauthorized" }, 401);
    if (!ipAllowed(requestIp(c, opts), await core.orgs.getIpAllowlist(ctx.orgId))) {
      return c.json(
        { error: "ip_not_allowed", message: "Your organization does not allow access from this network" },
        403,
      );
    }
    c.set("ctx", { orgId: ctx.orgId, actor: ctx.actor, scopes: ctx.scopes });
    await next();
  });

  app.get("/v1/org/ip-allowlist", async (c) => {
    requireScope(c.var.ctx, "admin");
    return c.json({ allowlist: await core.orgs.getIpAllowlist(c.var.ctx.orgId), yourIp: requestIp(c, opts) });
  });
  app.put("/v1/org/ip-allowlist", async (c) => {
    const ctx = c.var.ctx;
    requireScope(ctx, "admin");
    const body = z.object({ allowlist: z.array(z.string()).max(200) }).parse(await c.req.json());
    const list = parseAllowlist(body.allowlist);
    if (list.length && !ipAllowed(requestIp(c, opts), list)) {
      throw new ValidationError("the list must include your current IP, or you would lock yourself out");
    }
    const saved = await core.orgs.setIpAllowlist(ctx.orgId, list);
    await core.evidence.append(ctx, "access.changed", ctx.orgId, {
      action: "ip_allowlist.changed",
      allowlist: saved,
    });
    return c.json({ allowlist: saved });
  });

  // People, roles, invites, AI budget
  app.get("/v1/users", async (c) => c.json(await core.users.list(c.var.ctx)));
  app.post("/v1/users", async (c) => {
    const body = z
      .object({ email: z.string().email(), name: z.string().min(1), password: z.string(), role: Role })
      .parse(await c.req.json());
    return c.json(await core.users.create(c.var.ctx, body), 201);
  });
  app.patch("/v1/users/:id", async (c) => {
    const body = z
      .object({ role: Role.optional(), disabled: z.boolean().optional() })
      .parse(await c.req.json());
    const id = c.req.param("id");
    if (body.role) await core.users.setRole(c.var.ctx, id, body.role);
    if (body.disabled !== undefined) await core.users.setDisabled(c.var.ctx, id, body.disabled);
    return c.json(await core.users.get(c.var.ctx, id));
  });
  app.get("/v1/invites", async (c) => c.json(await core.users.listInvites(c.var.ctx)));
  app.post("/v1/invites", async (c) => {
    const body = z.object({ email: z.string().email(), role: Role }).parse(await c.req.json());
    const inv = await core.users.createInvite(c.var.ctx, body);
    const url = `${new URL(c.req.url).origin}/console/invite/${inv.token}`;
    return c.json({ ...inv, url }, 201);
  });
  app.get("/v1/org/ai-usage", async (c) => c.json(await core.users.llmUsage(c.var.ctx)));
  app.put("/v1/org/ai-budget", async (c) => {
    const body = z.object({ usd: z.number().min(0).nullable() }).parse(await c.req.json());
    await core.users.setLlmBudget(c.var.ctx, body.usd);
    return c.json(await core.users.llmUsage(c.var.ctx));
  });

  // Projects
  app.get("/v1/projects", async (c) => c.json(await core.projects.list(c.var.ctx)));
  app.post("/v1/projects", async (c) => {
    const body = z
      .object({
        name: z.string().min(1),
        baseUrl: z.string().url().optional(),
        openapi: z.unknown().optional(),
        safeMode: z.boolean().optional(),
      })
      .parse(await c.req.json());
    return c.json(await platform.createProject(c.var.ctx, body), 201);
  });
  app.get("/v1/projects/:id", async (c) => c.json(await core.projects.get(c.var.ctx, c.req.param("id"))));
  app.patch("/v1/projects/:id", async (c) => {
    const body = z
      .object({
        name: z.string().optional(),
        baseUrl: z.string().url().nullable().optional(),
        safeMode: z.boolean().optional(),
      })
      .parse(await c.req.json());
    const { safeMode, ...rest } = body;
    const id = c.req.param("id");
    if (safeMode !== undefined) await platform.setSafeMode(c.var.ctx, id, safeMode);
    return c.json(await core.projects.update(c.var.ctx, id, rest));
  });
  app.post("/v1/projects/:id/openapi", async (c) => {
    const text = await c.req.text();
    const p = await platform.importOpenApi(c.var.ctx, c.req.param("id"), text);
    return c.json({ id: p.id, imported: true });
  });

  // Requirements
  app.get("/v1/projects/:id/requirements", async (c) =>
    c.json(await core.requirements.list(c.var.ctx, c.req.param("id"))),
  );
  app.post("/v1/requirements", async (c) => {
    const body = CreateRequirementInput.parse(await c.req.json());
    return c.json(await platform.addRequirement(c.var.ctx, body), 201);
  });
  app.get("/v1/requirements/:id", async (c) => {
    const id = c.req.param("id");
    const [requirement, review] = await Promise.all([
      core.requirements.get(c.var.ctx, id),
      core.requirements.latestReview(c.var.ctx, id),
    ]);
    return c.json({ requirement, latestReview: review });
  });
  app.post("/v1/requirements/:id/review", async (c) =>
    c.json(await platform.reviewRequirement(c.var.ctx, c.req.param("id"))),
  );
  app.post("/v1/reviews/:id/accept", async (c) => {
    const body = z
      .object({ titles: z.array(z.string()).optional() })
      .parse(await c.req.json().catch(() => ({})));
    return c.json(await platform.acceptCriteria(c.var.ctx, c.req.param("id"), body.titles), 201);
  });

  // Test cases
  app.post("/v1/projects/:id/test-cases/generate", async (c) => {
    const body = z
      .object({
        fromRequirementId: z.string().optional(),
        useLlm: z.boolean().optional(),
        operationIds: z.array(z.string()).optional(),
        tags: z.array(z.string()).optional(),
      })
      .parse(await c.req.json().catch(() => ({})));
    return c.json(await platform.generateTestCases(c.var.ctx, c.req.param("id"), body), 201);
  });
  app.get("/v1/projects/:id/test-cases", async (c) => {
    const q = z
      .object({
        status: z.enum(["draft", "approved", "rejected", "retired"]).optional(),
        type: z.enum(["functional", "api", "performance", "security", "accessibility", "uat"]).optional(),
        tag: z.string().optional(),
        requirementId: z.string().optional(),
      })
      .parse(c.req.query());
    return c.json(await core.testCases.list(c.var.ctx, { projectId: c.req.param("id"), ...q }));
  });
  app.get("/v1/test-cases/:id", async (c) => c.json(await core.testCases.get(c.var.ctx, c.req.param("id"))));
  app.patch("/v1/test-cases/:id", async (c) =>
    c.json(await core.testCases.update(c.var.ctx, c.req.param("id"), await c.req.json())),
  );
  app.post("/v1/test-cases/approve", async (c) => {
    const body = z.object({ ids: z.array(z.string()).min(1) }).parse(await c.req.json());
    return c.json(await core.testCases.setStatusMany(c.var.ctx, body.ids, "approved"));
  });

  // Runs
  app.post("/v1/projects/:id/runs", async (c) => {
    const body = RunInput.parse(await c.req.json().catch(() => ({})));
    if (c.req.query("async") === "true") {
      const job = await platform.enqueueRun(c.var.ctx, { projectId: c.req.param("id"), ...body });
      return c.json({ jobId: job.id, status: job.status, poll: `/v1/jobs/${job.id}` }, 202);
    }
    return c.json(await platform.runTests(c.var.ctx, { projectId: c.req.param("id"), ...body }), 201);
  });

  // Jobs, schedules, webhooks
  app.get("/v1/jobs", async (c) => {
    const status = c.req.query("status");
    return c.json(await core.jobs.list(c.var.ctx, status ? { status: JobStatus.parse(status) } : {}));
  });
  app.get("/v1/jobs/:id", async (c) => c.json(await core.jobs.get(c.var.ctx, c.req.param("id"))));
  app.get("/v1/projects/:id/schedules", async (c) =>
    c.json(await platform.schedules.list(c.var.ctx, c.req.param("id"))),
  );
  app.post("/v1/projects/:id/schedules", async (c) => {
    const body = CreateScheduleInput.parse(await c.req.json());
    return c.json(await platform.schedules.create(c.var.ctx, c.req.param("id"), body), 201);
  });
  app.patch("/v1/schedules/:id", async (c) => {
    const body = z.object({ enabled: z.boolean() }).parse(await c.req.json());
    return c.json(await platform.schedules.setEnabled(c.var.ctx, c.req.param("id"), body.enabled));
  });
  app.post("/v1/schedules/:id/run", async (c) => {
    const job = await platform.schedules.runNow(c.var.ctx, c.req.param("id"));
    return c.json({ jobId: job.id, status: job.status }, 202);
  });
  app.delete("/v1/schedules/:id", async (c) => {
    await platform.schedules.remove(c.var.ctx, c.req.param("id"));
    return c.body(null, 204);
  });
  app.get("/v1/webhooks", async (c) => c.json(await platform.webhooks.list(c.var.ctx)));
  app.post("/v1/webhooks", async (c) => {
    const body = z
      .object({ url: z.string().url(), events: z.array(WebhookEvent).min(1) })
      .parse(await c.req.json());
    return c.json(await platform.webhooks.create(c.var.ctx, body), 201);
  });
  app.get("/v1/webhooks/:id/deliveries", async (c) =>
    c.json(await platform.webhooks.deliveries(c.var.ctx, c.req.param("id"))),
  );
  app.delete("/v1/webhooks/:id", async (c) => {
    await platform.webhooks.remove(c.var.ctx, c.req.param("id"));
    return c.body(null, 204);
  });
  app.post("/v1/projects/:id/verify-change", async (c) => {
    const body = RunInput.extend({ description: z.string().optional() }).parse(
      await c.req.json().catch(() => ({})),
    );
    const v = await platform.verifyChange(c.var.ctx, { projectId: c.req.param("id"), ...body });
    return c.json({
      verdict: v.verdict,
      summary: v.summary,
      runId: v.report.run.id,
      defects: v.report.defects.map((d) => d.defect),
    });
  });
  app.get("/v1/projects/:id/runs", async (c) => c.json(await core.runs.list(c.var.ctx, c.req.param("id"))));
  app.get("/v1/runs/:id", async (c) => c.json(await platform.getRun(c.var.ctx, c.req.param("id"))));

  // Defects
  app.get("/v1/defects", async (c) => {
    const q = z
      .object({ projectId: z.string().optional(), status: DefectStatus.optional() })
      .parse(c.req.query());
    return c.json(await core.defects.list(c.var.ctx, q));
  });
  app.get("/v1/defects/:id", async (c) => {
    const d = await core.defects.get(c.var.ctx, c.req.param("id"));
    return c.json({ ...d, comments: await core.defects.comments(c.var.ctx, d.id) });
  });
  app.patch("/v1/defects/:id", async (c) => {
    const body = z
      .object({
        status: DefectStatus.optional(),
        note: z.string().optional(),
        owner: z.string().nullable().optional(),
        severity: Severity.optional(),
        title: z.string().optional(),
      })
      .parse(await c.req.json());
    const id = c.req.param("id");
    let d = await core.defects.update(c.var.ctx, id, body);
    if (body.status) d = await core.defects.transition(c.var.ctx, id, body.status, body.note);
    else if (body.note) await core.defects.comment(c.var.ctx, d.id, body.note);
    return c.json(d);
  });
  app.post("/v1/defects/:id/verify", async (c) => {
    const body = z
      .object({ targetUrl: z.string().url().optional(), authHeader: z.string().optional() })
      .parse(await c.req.json().catch(() => ({})));
    const v = await platform.verifyDefect(c.var.ctx, c.req.param("id"), body);
    return c.json({ defect: v.defect, passed: v.passed, runId: v.report.run.id });
  });

  // Data and mocks
  app.post("/v1/test-data", async (c) => {
    const body = z
      .object({
        entity: z.string().optional(),
        schema: z.record(z.string(), z.unknown()).optional(),
        count: z.number().int().min(1).max(10_000),
        seed: z.number().int().optional(),
        overrides: z.record(z.string(), z.unknown()).optional(),
      })
      .parse(await c.req.json());
    return c.json(platform.generateTestData(body));
  });
  app.post("/v1/projects/:id/mock", async (c) => {
    const body = z
      .object({
        seed: z.number().int().optional(),
        stateful: z.boolean().optional(),
        dataSetId: z.string().optional(),
      })
      .parse(await c.req.json().catch(() => ({})));
    return c.json(await platform.startMock(c.var.ctx, c.req.param("id"), body), 201);
  });
  app.post("/v1/projects/:id/data-sets", async (c) => {
    const body = z.object({ name: z.string().min(1).max(100), spec: z.unknown() }).parse(await c.req.json());
    return c.json(await platform.dataSets.create(c.var.ctx, c.req.param("id"), body), 201);
  });
  app.get("/v1/projects/:id/data-sets", async (c) =>
    c.json(await platform.dataSets.list(c.var.ctx, c.req.param("id"))),
  );
  app.get("/v1/projects/:id/data-sets/:ds", async (c) =>
    c.json(await platform.dataSets.get(c.var.ctx, c.req.param("ds"), c.req.param("id"))),
  );
  app.delete("/v1/projects/:id/mock", async (c) =>
    c.json({ stopped: await platform.stopMock(c.var.ctx, c.req.param("id")) }),
  );

  // AI UI tests
  app.post("/v1/projects/:id/ui-tests", async (c) => {
    const body = z
      .object({
        intent: z.string().min(1),
        startPath: z.string().optional(),
        targetUrl: z.string().url().optional(),
        maxSteps: z.number().int().min(1).max(40).optional(),
      })
      .parse(await c.req.json());
    return c.json(await platform.generateUiTest(c.var.ctx, c.req.param("id"), body), 201);
  });

  // Performance (load test of an API flow)
  app.post("/v1/projects/:id/performance", async (c) => {
    const body = z
      .object({
        fromTestCaseId: z.string().optional(),
        steps: z.array(z.unknown()).optional(),
        virtualUsers: z.number().int().min(1).max(200).optional(),
        durationSec: z.number().min(1).max(600).optional(),
        rampUpSec: z.number().min(0).max(300).optional(),
        thresholds: z
          .object({
            p95Ms: z.number().positive().optional(),
            errorRatePct: z.number().min(0).max(100).optional(),
            minRps: z.number().min(0).optional(),
          })
          .optional(),
        targetUrl: z.string().url().optional(),
        authHeader: z.string().optional(),
      })
      .parse(await c.req.json());
    return c.json(await platform.checkPerformance(c.var.ctx, c.req.param("id"), body), 201);
  });

  // Accessibility (axe-core, WCAG)
  app.post("/v1/projects/:id/accessibility", async (c) => {
    const body = z
      .object({
        pages: z.array(z.string().min(1)).min(1).max(50),
        setup: z.array(UiStep).optional(),
        targetUrl: z.string().url().optional(),
        standard: z.enum(["wcag21aa", "wcag22aa"]).optional(),
        failOn: z.enum(["minor", "moderate", "serious", "critical"]).optional(),
      })
      .parse(await c.req.json());
    return c.json(await platform.checkAccessibility(c.var.ctx, c.req.param("id"), body), 201);
  });

  // Change review ("Quality Brain")
  app.post("/v1/projects/:id/change-reviews", async (c) => {
    const body = z
      .object({
        title: z.string().min(1),
        description: z.string().optional(),
        diff: z.string().min(1).max(5_000_000),
        repo: z.string().optional(),
      })
      .parse(await c.req.json());
    return c.json(await platform.changes.review(c.var.ctx, c.req.param("id"), body), 201);
  });
  app.post("/v1/projects/:id/pull-requests/:number/review", async (c) => {
    const q = z.object({ comment: z.boolean().optional() }).parse(await c.req.json().catch(() => ({})));
    return c.json(
      await platform.changes.reviewPullRequest(c.var.ctx, c.req.param("id"), {
        number: z.coerce.number().int().positive().parse(c.req.param("number")),
        ...(q.comment !== undefined ? { comment: q.comment } : {}),
      }),
      201,
    );
  });
  app.get("/v1/projects/:id/change-reviews", async (c) =>
    c.json(await platform.changes.list(c.var.ctx, c.req.param("id"))),
  );
  app.get("/v1/change-reviews/:id", async (c) => {
    const r = await platform.changes.get(c.var.ctx, c.req.param("id"));
    if (c.req.query("format") === "markdown") return c.text(platform.changes.markdown(r));
    return c.json(r);
  });
  app.post("/v1/change-reviews/:id/verify", async (c) => {
    const body = z
      .object({ targetUrl: z.string().url().optional(), authHeader: z.string().optional() })
      .parse(await c.req.json().catch(() => ({})));
    return c.json(await platform.changes.verify(c.var.ctx, c.req.param("id"), body));
  });

  // Security scans (secrets + dependency vulnerabilities)
  app.post("/v1/projects/:id/security-scans", async (c) => {
    const body = z
      .object({ path: z.string().min(1), dependencies: z.boolean().optional() })
      .parse(await c.req.json());
    return c.json(
      await platform.security.scan(c.var.ctx, c.req.param("id"), body, {
        allowedRoot: process.env.QUALVANE_SCAN_ROOT ?? null,
      }),
      201,
    );
  });
  app.post("/v1/projects/:id/app-security-checks", async (c) => {
    const body = z
      .object({
        targetUrl: z.string().url().optional(),
        authHeader: z.string().optional(),
        otherAuthHeader: z.string().optional(),
        pages: z.array(z.string()).max(20).optional(),
      })
      .parse(await c.req.json().catch(() => ({})));
    return c.json(await platform.security.scanApp(c.var.ctx, c.req.param("id"), body), 201);
  });
  app.get("/v1/projects/:id/security-scans", async (c) =>
    c.json(await platform.security.list(c.var.ctx, c.req.param("id"))),
  );
  app.get("/v1/security-scans/:id", async (c) =>
    c.json(await platform.security.get(c.var.ctx, c.req.param("id"))),
  );
  app.get("/v1/security-scans/:id/sarif", async (c) =>
    c.json(await platform.security.sarif(c.var.ctx, c.req.param("id"))),
  );

  // Tracker integrations (Jira, GitHub Issues)
  app.get("/v1/projects/:id/integrations", async (c) =>
    c.json(await platform.trackers.list(c.var.ctx, c.req.param("id"))),
  );
  app.post("/v1/projects/:id/integrations", async (c) =>
    c.json(await platform.trackers.connect(c.var.ctx, c.req.param("id"), await c.req.json()), 201),
  );
  app.delete("/v1/projects/:id/integrations/:system", async (c) => {
    await platform.trackers.disconnect(c.var.ctx, c.req.param("id"), c.req.param("system"));
    return c.json({ removed: true });
  });
  app.post("/v1/projects/:id/integrations/pull", async (c) =>
    c.json(await platform.trackers.pull(c.var.ctx, c.req.param("id"))),
  );
  app.post("/v1/projects/:id/jira/import", async (c) => {
    const body = z
      .object({ jql: z.string().min(1), review: z.boolean().optional(), postComment: z.boolean().optional() })
      .parse(await c.req.json());
    return c.json(await platform.trackers.importJiraStories(c.var.ctx, c.req.param("id"), body.jql, body));
  });
  app.post("/v1/defects/:id/sync", async (c) =>
    c.json(await platform.trackers.pushDefect(c.var.ctx, c.req.param("id"))),
  );

  // Knowledge: story intake, code learning, multi-repo impact, test migration
  const kb = platform.knowledge;
  app.post("/v1/projects/:id/stories/import", async (c) => {
    const body = UploadedFile.extend({ review: z.boolean().optional() }).parse(await c.req.json());
    return c.json(
      await kb.importStoryFile(c.var.ctx, c.req.param("id"), body, { review: body.review ?? false }),
      201,
    );
  });
  app.post("/v1/projects/:id/azure-devops/import", async (c) => {
    const body = z
      .object({ wiql: z.string().optional(), review: z.boolean().optional() })
      .parse(await c.req.json().catch(() => ({})));
    return c.json(await kb.importAzureDevOps(c.var.ctx, c.req.param("id"), body), 201);
  });
  app.post("/v1/projects/:id/linear/import", async (c) => {
    const body = z
      .object({ label: z.string().optional(), review: z.boolean().optional() })
      .parse(await c.req.json().catch(() => ({})));
    return c.json(await kb.importLinear(c.var.ctx, c.req.param("id"), body), 201);
  });
  app.post("/v1/projects/:id/confluence/import", async (c) => {
    const body = z
      .object({ page: z.string().min(1), review: z.boolean().optional() })
      .parse(await c.req.json());
    return c.json(await kb.importConfluence(c.var.ctx, c.req.param("id"), body.page, body), 201);
  });
  app.get("/v1/projects/:id/repos", async (c) => c.json(await kb.listRepos(c.var.ctx, c.req.param("id"))));
  app.post("/v1/projects/:id/repos", async (c) => {
    const body = z.object({ name: z.string(), url: z.string().url().optional() }).parse(await c.req.json());
    return c.json(await kb.addRepo(c.var.ctx, c.req.param("id"), body), 201);
  });
  app.post("/v1/repos/:id/index", async (c) => {
    const body = z
      .object({ files: z.array(z.object({ path: z.string().max(1000), content: z.string() })).max(20_000) })
      .parse(await c.req.json());
    return c.json(await kb.indexFiles(c.var.ctx, c.req.param("id"), body.files));
  });
  app.post("/v1/repos/:id/index-github", async (c) => {
    const body = z
      .object({
        owner: z.string().min(1),
        repo: z.string().min(1),
        ref: z.string().optional(),
        token: z.string().optional(),
      })
      .parse(await c.req.json());
    return c.json(await kb.indexFromGitHub(c.var.ctx, c.req.param("id"), body));
  });
  app.get("/v1/projects/:id/knowledge", async (c) => c.json(await kb.graph(c.var.ctx, c.req.param("id"))));
  app.post("/v1/projects/:id/integration-impact", async (c) => {
    const body = z
      .object({ repo: z.string().min(1), diff: z.string().min(1).max(5_000_000) })
      .parse(await c.req.json());
    return c.json(await kb.integrationImpact(c.var.ctx, c.req.param("id"), body.repo, body.diff));
  });
  app.post("/v1/projects/:id/knowledge/suggest-tests", async (c) =>
    c.json(await kb.suggestTestsForGaps(c.var.ctx, c.req.param("id")), 201),
  );
  app.post("/v1/projects/:id/tests/import", async (c) => {
    const body = z
      .object({ files: z.array(UploadedFile).min(1).max(200), approve: z.boolean().optional() })
      .parse(await c.req.json());
    return c.json(await kb.importTests(c.var.ctx, c.req.param("id"), body.files, body), 201);
  });

  // Evidence
  app.get("/v1/evidence", async (c) => {
    const q = z.object({ subjectId: z.string().optional() }).parse(c.req.query());
    return c.json(await core.evidence.list(c.var.ctx, q));
  });
  app.get("/v1/evidence/verify", async (c) => c.json(await core.evidence.verify(c.var.ctx)));

  return app;
}

/** Hand-maintained index of routes; the platform's own self-test imports this spec. */
export function openApiDocument() {
  const ok = (desc = "ok") => ({
    description: desc,
    content: { "application/json": { schema: { type: "object" } } },
  });
  const okArr = {
    description: "ok",
    content: { "application/json": { schema: { type: "array", items: { type: "object" } } } },
  };
  return {
    openapi: "3.0.3",
    info: { title: `${BRAND.name} API`, version: "0.1.0" },
    security: [{ bearer: [] }],
    components: { securitySchemes: { bearer: { type: "http", scheme: "bearer" } } },
    paths: {
      "/health": { get: { operationId: "health", security: [], responses: { "200": ok() } } },
      "/v1/projects": {
        get: { operationId: "listProjects", responses: { "200": okArr } },
        post: {
          operationId: "createProject",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["name"],
                  properties: { name: { type: "string", minLength: 1, example: "Self-test project" } },
                },
              },
            },
          },
          responses: { "201": ok("created"), "400": ok("invalid") },
        },
      },
      "/v1/defects": { get: { operationId: "listDefects", responses: { "200": okArr } } },
      "/v1/evidence/verify": {
        get: {
          operationId: "verifyEvidence",
          responses: {
            "200": {
              description: "ok",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    required: ["valid", "count"],
                    properties: { valid: { type: "boolean" }, count: { type: "integer" } },
                  },
                },
              },
            },
          },
        },
      },
      "/v1/test-data": {
        post: {
          operationId: "generateTestData",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["count"],
                  properties: {
                    entity: { type: "string", example: "account" },
                    count: { type: "integer", minimum: 1, maximum: 10000, example: 3 },
                  },
                },
              },
            },
          },
          responses: { "200": okArr, "400": ok("invalid") },
        },
      },
    },
  };
}
