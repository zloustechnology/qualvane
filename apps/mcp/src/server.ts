import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { BRAND, DataSetSpec, DefectStatus, type OrgContext, Severity, UiStep } from "@qualvane/core";
import type { Platform, RunReport } from "@qualvane/platform";
import { z } from "zod";

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };

const json = (value: unknown): ToolResult => ({
  content: [{ type: "text", text: JSON.stringify(value, null, 2) }],
});

async function safe(fn: () => Promise<unknown> | unknown): Promise<ToolResult> {
  try {
    return json(await fn());
  } catch (e) {
    return { content: [{ type: "text", text: `Error: ${(e as Error).message}` }], isError: true };
  }
}

/** Compact run report for agents: verdict, failures with triage and defects, no full logs. */
export function summarizeReport(r: RunReport) {
  return {
    runId: r.run.id,
    status: r.run.status,
    summary: r.run.summary,
    failures: r.results
      .filter((x) => x.status !== "passed")
      .map((x) => {
        const last = x.logs.at(-1);
        return {
          testCaseId: x.testCaseId,
          status: x.status,
          step: last?.step,
          request: last ? `${last.request.method} ${last.request.url}` : undefined,
          responseStatus: last?.response?.status,
          failedAssertions: last?.assertions.filter((a) => !a.ok),
          error: last?.error,
          triage: x.triage,
          defectId: x.defectId,
        };
      }),
    defects: r.defects.map((d) => ({
      key: d.defect.key,
      id: d.defect.id,
      title: d.defect.title,
      severity: d.defect.severity,
      new: d.created,
    })),
  };
}

const runArgs = {
  projectId: z.string().describe("Project id"),
  targetUrl: z
    .string()
    .url()
    .optional()
    .describe("Base URL of the system under test; defaults to the project's baseUrl"),
  authHeader: z
    .string()
    .optional()
    .describe('Authorization header value for the system under test, e.g. "Bearer <token>"'),
  testCaseIds: z.array(z.string()).optional().describe("Only these cases; default is all approved API cases"),
  tag: z.string().optional().describe("Only approved cases with this tag, e.g. smoke"),
};

/**
 * MCP server exposing every platform capability as a tool, so coding agents (Claude Code, Cursor, Copilot)
 * can review requirements, generate and run tests, and work defects.
 */
export function createMcpServer(platform: Platform, ctx: OrgContext): McpServer {
  const server = new McpServer({ name: BRAND.mcpServerName, version: "0.1.0" });
  const { core } = platform;
  const ro = { readOnlyHint: true, openWorldHint: false };

  server.registerTool(
    "list_projects",
    { description: "List projects (applications under test).", inputSchema: {}, annotations: ro },
    () =>
      safe(() =>
        core.projects
          .list(ctx)
          .then((ps) => ps.map(({ openapi, ...p }) => ({ ...p, hasOpenApi: !!openapi }))),
      ),
  );

  server.registerTool(
    "create_project",
    {
      description:
        "Create a project for an application under test. Optionally pass its OpenAPI spec (JSON object or YAML/JSON text).",
      inputSchema: {
        name: z.string(),
        baseUrl: z.string().url().optional(),
        openapi: z.union([z.string(), z.record(z.string(), z.unknown())]).optional(),
        safeMode: z
          .boolean()
          .optional()
          .describe("Read-only safe mode: only tests that view pages, read data or sign in will run"),
      },
    },
    (a) =>
      safe(async () => {
        const p = await platform.createProject(ctx, a);
        return { id: p.id, name: p.name, baseUrl: p.baseUrl, hasOpenApi: !!p.openapi, safeMode: p.safeMode };
      }),
  );

  server.registerTool(
    "set_safe_mode",
    {
      description:
        "Turn read-only safe mode on or off for a project. Use it when the app under test is connected to real data: with it on, runs skip any test that would create, change or delete data, and the browser blocks writes (sign-in is allowed).",
      inputSchema: { projectId: z.string(), on: z.boolean() },
    },
    (a) =>
      safe(async () => {
        const p = await platform.setSafeMode(ctx, a.projectId, a.on);
        return { id: p.id, safeMode: p.safeMode };
      }),
  );

  server.registerTool(
    "import_openapi",
    {
      description: "Attach or replace the OpenAPI 3 spec of a project (YAML or JSON text).",
      inputSchema: { projectId: z.string(), spec: z.string() },
    },
    (a) =>
      safe(async () => ({ id: (await platform.importOpenApi(ctx, a.projectId, a.spec)).id, imported: true })),
  );

  server.registerTool(
    "add_requirement",
    {
      description: "Add a requirement (user story or business case) to a project.",
      inputSchema: {
        projectId: z.string(),
        title: z.string(),
        description: z.string().default(""),
        acceptanceCriteria: z.string().optional(),
        externalKey: z.string().optional().describe("e.g. a Jira key such as PAY-123"),
      },
    },
    (a) => safe(() => platform.addRequirement(ctx, a)),
  );

  server.registerTool(
    "review_requirement",
    {
      description:
        "Score a requirement 0-100 for clarity, completeness, testability, edge cases, non-functional needs and compliance. Returns findings, a proposed rewrite and Given/When/Then acceptance criteria.",
      inputSchema: { requirementId: z.string() },
    },
    (a) => safe(() => platform.reviewRequirement(ctx, a.requirementId)),
  );

  server.registerTool(
    "list_requirements",
    {
      description: "List requirements of a project with their latest scores.",
      inputSchema: { projectId: z.string() },
      annotations: ro,
    },
    (a) => safe(() => core.requirements.list(ctx, a.projectId)),
  );

  server.registerTool(
    "accept_criteria",
    {
      description:
        "Accept acceptance criteria from a requirement review as draft test cases (all, or only the given titles).",
      inputSchema: { reviewId: z.string(), titles: z.array(z.string()).optional() },
    },
    (a) => safe(() => platform.acceptCriteria(ctx, a.reviewId, a.titles)),
  );

  server.registerTool(
    "generate_test_cases",
    {
      description:
        "Generate API test cases from the project's OpenAPI spec (happy path, validation, boundaries, auth). New cases start as drafts and need approval before they run.",
      inputSchema: {
        projectId: z.string(),
        operationIds: z.array(z.string()).optional(),
        tags: z.array(z.string()).optional(),
        fromRequirementId: z
          .string()
          .optional()
          .describe("Also design flow cases from this requirement's accepted criteria (needs a real LLM)"),
        useLlm: z.boolean().optional(),
      },
    },
    (a) =>
      safe(async () =>
        (await platform.generateTestCases(ctx, a.projectId, a)).map((c) => ({
          id: c.id,
          title: c.title,
          priority: c.priority,
          status: c.status,
        })),
      ),
  );

  server.registerTool(
    "list_test_cases",
    {
      description: "List test cases of a project.",
      inputSchema: {
        projectId: z.string(),
        status: z.enum(["draft", "approved", "rejected", "retired"]).optional(),
        tag: z.string().optional(),
        includeDefinition: z.boolean().default(false),
      },
      annotations: ro,
    },
    (a) =>
      safe(async () => {
        const cases = await core.testCases.list(ctx, {
          projectId: a.projectId,
          status: a.status,
          tag: a.tag,
        });
        return a.includeDefinition ? cases : cases.map(({ definition, ...c }) => c);
      }),
  );

  server.registerTool(
    "approve_test_cases",
    {
      description:
        "Approve draft test cases so they run in regression. Approval is recorded in the audit trail with your identity.",
      inputSchema: { ids: z.array(z.string()).min(1) },
    },
    (a) =>
      safe(async () =>
        (await core.testCases.setStatusMany(ctx, a.ids, "approved")).map((c) => ({
          id: c.id,
          status: c.status,
        })),
      ),
  );

  server.registerTool(
    "run_tests",
    {
      description:
        "Run approved API tests against a target. Failures are retried once, triaged, and real product defects are filed automatically.",
      inputSchema: runArgs,
    },
    (a) => safe(async () => summarizeReport(await platform.runTests(ctx, { ...a, trigger: "agent" }))),
  );

  server.registerTool(
    "verify_change",
    {
      description:
        "Verify a code change before merging: runs the project's approved tests and returns one verdict (pass, fail, blocked) with defects. Call after you change code; fix what fails and call again.",
      inputSchema: {
        ...runArgs,
        description: z.string().optional().describe("What changed, for the audit trail"),
      },
    },
    (a) =>
      safe(async () => {
        const v = await platform.verifyChange(ctx, a);
        return { ...summarizeReport(v.report), verdict: v.verdict, summary: v.summary };
      }),
  );

  server.registerTool(
    "get_run",
    {
      description: "Get a run with full per-step logs (masked).",
      inputSchema: { runId: z.string() },
      annotations: ro,
    },
    (a) => safe(() => platform.getRun(ctx, a.runId)),
  );

  server.registerTool(
    "list_defects",
    {
      description: "List defects in the built-in tracker.",
      inputSchema: { projectId: z.string().optional(), status: DefectStatus.optional() },
      annotations: ro,
    },
    (a) => safe(async () => (await core.defects.list(ctx, a)).map(({ evidence, ...d }) => d)),
  );

  server.registerTool(
    "get_defect",
    {
      description: "Get one defect (by id or key like DEF-3) with evidence and comments.",
      inputSchema: { id: z.string() },
      annotations: ro,
    },
    (a) =>
      safe(async () => {
        const d = await core.defects.get(ctx, a.id);
        return { ...d, comments: await core.defects.comments(ctx, d.id) };
      }),
  );

  server.registerTool(
    "update_defect",
    {
      description:
        "Change a defect's status (new, triaged, in_progress, fixed, verified, closed, reopened), owner, severity, or add a note.",
      inputSchema: {
        id: z.string(),
        status: DefectStatus.optional(),
        note: z.string().optional(),
        owner: z.string().nullable().optional(),
        severity: Severity.optional(),
      },
    },
    (a) =>
      safe(async () => {
        let d = await core.defects.update(ctx, a.id, {
          ...(a.owner !== undefined ? { owner: a.owner } : {}),
          ...(a.severity ? { severity: a.severity } : {}),
        });
        if (a.status) d = await core.defects.transition(ctx, a.id, a.status, a.note);
        else if (a.note) await core.defects.comment(ctx, d.id, a.note);
        return d;
      }),
  );

  server.registerTool(
    "verify_defect",
    {
      description:
        "Re-run the tests linked to a defect. If they pass, the defect is verified and closed with evidence; if not, it is reopened.",
      inputSchema: {
        id: z.string(),
        targetUrl: z.string().url().optional(),
        authHeader: z.string().optional(),
      },
    },
    (a) =>
      safe(async () => {
        const v = await platform.verifyDefect(ctx, a.id, a);
        return { key: v.defect.key, status: v.defect.status, passed: v.passed, runId: v.report.run.id };
      }),
  );

  server.registerTool(
    "export_tests",
    {
      description:
        "Write approved API tests as plain JavaScript files (node --test) into a directory, e.g. the customer's repo.",
      inputSchema: { projectId: z.string(), outDir: z.string() },
    },
    (a) =>
      safe(async () => ({
        files: await platform.exportTests(ctx, a.projectId, a.outDir),
        run: "BASE_URL=<url> AUTH_HEADER='Bearer <token>' node --test <outDir>/*.test.mjs",
      })),
  );

  server.registerTool(
    "generate_test_data",
    {
      description:
        "Generate synthetic, deterministic test data. Built-in finance entities: customer, account, transaction, loan, policy. Or pass a JSON schema.",
      inputSchema: {
        entity: z.string().optional(),
        schema: z.record(z.string(), z.unknown()).optional(),
        count: z.number().int().min(1).max(1000),
        seed: z.number().int().optional(),
        overrides: z
          .record(z.string(), z.unknown())
          .optional()
          .describe('Fixed field values, e.g. {"status":"overdue"}'),
      },
      annotations: ro,
    },
    (a) => safe(() => platform.generateTestData(a)),
  );

  server.registerTool(
    "start_mock",
    {
      description:
        "Start a mock server for the project's OpenAPI spec (schema-valid, deterministic responses). stateful=true remembers writes (POST then GET returns it); dataSetId serves a saved data set's records. Returns its URL.",
      inputSchema: {
        projectId: z.string(),
        seed: z.number().int().optional(),
        stateful: z.boolean().optional(),
        dataSetId: z.string().optional().describe("Data set id or name"),
      },
    },
    (a) =>
      safe(() =>
        platform.startMock(ctx, a.projectId, {
          ...(a.seed !== undefined ? { seed: a.seed } : {}),
          ...(a.stateful !== undefined ? { stateful: a.stateful } : {}),
          ...(a.dataSetId ? { dataSetId: a.dataSetId } : {}),
        }),
      ),
  );

  server.registerTool(
    "create_data_set",
    {
      description:
        "Create (or replace, by name) a reproducible synthetic data set for the project. kind 'bank': linked customers, accounts and transactions whose balances add up. kind 'entity': N records of a built-in entity (customer, account, transaction, loan, policy) with consistent fields and optional overrides. No real personal data.",
      inputSchema: { projectId: z.string(), name: z.string(), spec: DataSetSpec },
    },
    (a) =>
      safe(async () => {
        const d = await platform.dataSets.create(ctx, a.projectId, a);
        return {
          id: d.id,
          name: d.name,
          counts: d.counts,
          sample: Object.fromEntries(Object.entries(d.data).map(([k, v]) => [k, v.slice(0, 2)])),
        };
      }),
  );

  server.registerTool(
    "get_data_set",
    {
      description:
        "Read a saved data set (by id or name), optionally one collection and a limited number of rows.",
      inputSchema: {
        projectId: z.string(),
        idOrName: z.string(),
        collection: z.string().optional(),
        limit: z.number().int().optional(),
      },
    },
    (a) =>
      safe(async () => {
        const d = await platform.dataSets.get(ctx, a.idOrName, a.projectId);
        const pick = a.collection ? { [a.collection]: d.data[a.collection] ?? [] } : d.data;
        return {
          ...d,
          data: Object.fromEntries(Object.entries(pick).map(([k, v]) => [k, v.slice(0, a.limit ?? 100)])),
        };
      }),
  );

  server.registerTool(
    "stop_mock",
    { description: "Stop the project's mock server.", inputSchema: { projectId: z.string() } },
    (a) => safe(async () => ({ stopped: await platform.stopMock(ctx, a.projectId) })),
  );

  server.registerTool(
    "review_change",
    {
      description:
        "Review a code change (unified diff from git diff) before merging: risk score, findings (removed auth/validation checks, injection, secrets, money as float, missing tests), which existing tests to run, and which test types to add. Call verify_change_review next to run the selected tests.",
      inputSchema: {
        projectId: z.string(),
        title: z.string(),
        description: z.string().optional(),
        diff: z.string().describe("Output of git diff for the change"),
      },
    },
    (a) => safe(() => platform.changes.review(ctx, a.projectId, a)),
  );

  server.registerTool(
    "review_pull_request",
    {
      description:
        "Review a GitHub pull request through the project's GitHub connection; optionally post or update the review as a PR comment.",
      inputSchema: { projectId: z.string(), number: z.number().int(), comment: z.boolean().optional() },
    },
    (a) => safe(() => platform.changes.reviewPullRequest(ctx, a.projectId, a)),
  );

  server.registerTool(
    "verify_change_review",
    {
      description: "Run only the tests a change review selected against the target and return one verdict.",
      inputSchema: {
        reviewId: z.string(),
        targetUrl: z.string().optional(),
        authHeader: z.string().optional(),
      },
    },
    (a) =>
      safe(async () => {
        const r = await platform.changes.verify(ctx, a.reviewId, a);
        return { verdict: r.verdict, summary: r.summary, runId: r.report?.run.id ?? null };
      }),
  );

  server.registerTool(
    "check_performance",
    {
      description:
        "Load-test an API flow (an existing API test case, or steps) with N virtual users for a duration; reports p50/p95/p99, error rate and throughput against thresholds and saves a draft performance test. Only use against environments you may load.",
      inputSchema: {
        projectId: z.string(),
        fromTestCaseId: z.string().optional(),
        virtualUsers: z.number().int().min(1).max(200).optional(),
        durationSec: z.number().min(1).max(600).optional(),
        p95Ms: z.number().positive().optional(),
        errorRatePct: z.number().min(0).max(100).optional(),
        targetUrl: z.string().optional(),
        authHeader: z.string().optional(),
      },
    },
    (a) =>
      safe(() =>
        platform.checkPerformance(ctx, a.projectId, {
          ...a,
          thresholds: { p95Ms: a.p95Ms, errorRatePct: a.errorRatePct },
        }),
      ),
  );

  server.registerTool(
    "check_accessibility",
    {
      description:
        "Check pages for accessibility barriers (axe-core, WCAG 2.2 AA; relevant to the European Accessibility Act) in a real browser. Optional setup steps sign in first. Saves a draft accessibility test for regression runs.",
      inputSchema: {
        projectId: z.string(),
        pages: z.array(z.string()).describe("Paths, e.g. ['/app/accounts']"),
        setup: z.array(UiStep).optional().describe("Browser steps to run first, e.g. sign in"),
        targetUrl: z.string().optional(),
        failOn: z.enum(["minor", "moderate", "serious", "critical"]).optional(),
      },
    },
    (a) => safe(() => platform.checkAccessibility(ctx, a.projectId, a)),
  );

  server.registerTool(
    "generate_ui_test",
    {
      description:
        "Open the app in a real browser and let the UI test agent record a browser test for a plain-language intent (e.g. 'log in as noa/demo and transfer -5; it must be rejected'). Creates a draft test case for approval.",
      inputSchema: {
        projectId: z.string(),
        intent: z.string(),
        startPath: z.string().optional().describe("Page to start on, e.g. /login"),
        targetUrl: z.string().optional().describe("Defaults to the project's base URL"),
      },
    },
    (a) =>
      safe(async () => {
        const r = await platform.generateUiTest(ctx, a.projectId, a);
        return { testCase: r.testCase, complete: r.complete, transcript: r.transcript };
      }),
  );

  server.registerTool(
    "scan_security",
    {
      description:
        "Scan a local working tree for leaked secrets and known-vulnerable dependencies (OSV.dev). Returns findings by severity; use get_security_sarif for SARIF.",
      inputSchema: {
        projectId: z.string(),
        path: z.string().describe("Directory to scan"),
        dependencies: z.boolean().optional().describe("Check dependencies against OSV (default true)"),
      },
    },
    (a) =>
      safe(async () => {
        const s = await platform.security.scan(ctx, a.projectId, a);
        return { scanId: s.id, summary: s.summary, findings: s.findings.slice(0, 50) };
      }),
  );

  server.registerTool(
    "check_app_security",
    {
      description:
        "Safe security checks of the running app (no attack payloads): security headers, cookie flags, CORS, error leakage, authentication on every API operation, and object-level access (IDOR/BOLA) using a second test user's credentials. Only on systems you may test.",
      inputSchema: {
        projectId: z.string(),
        targetUrl: z.string().optional(),
        authHeader: z.string().optional().describe("Test user A"),
        otherAuthHeader: z.string().optional().describe("Test user B, enables object-level access checks"),
        pages: z.array(z.string()).optional().describe("HTML pages to check, default ['/']"),
      },
    },
    (a) =>
      safe(async () => {
        const s = await platform.security.scanApp(ctx, a.projectId, a);
        return { scanId: s.id, summary: s.summary, findings: s.findings };
      }),
  );

  server.registerTool(
    "get_security_sarif",
    { description: "SARIF 2.1.0 report for a security scan.", inputSchema: { scanId: z.string() } },
    (a) => safe(() => platform.security.sarif(ctx, a.scanId)),
  );

  server.registerTool(
    "sync_trackers",
    {
      description:
        "Pull status from the connected Jira / GitHub Issues: defects closed there move to 'fixed' here, ready for verify_defect.",
      inputSchema: { projectId: z.string() },
    },
    (a) =>
      safe(async () =>
        (await platform.trackers.pull(ctx, a.projectId)).map((d) => ({ key: d.key, status: d.status })),
      ),
  );

  server.registerTool(
    "import_jira_stories",
    {
      description:
        "Import Jira stories by JQL as requirements, review each one, and post the readiness score back to Jira as a comment.",
      inputSchema: {
        projectId: z.string(),
        jql: z.string().describe('e.g. "project = PAY AND issuetype = Story AND sprint in openSprints()"'),
        postComment: z.boolean().default(true),
      },
    },
    (a) =>
      safe(() =>
        platform.trackers.importJiraStories(ctx, a.projectId, a.jql, { postComment: a.postComment }),
      ),
  );

  server.registerTool(
    "verify_evidence",
    {
      description: "Check that the audit trail (hash chain and signatures) is intact.",
      inputSchema: {},
      annotations: ro,
    },
    () => safe(() => core.evidence.verify(ctx)),
  );

  server.registerTool(
    "queue_run",
    {
      description:
        "Queue a test run in the background and return a job id at once. Use for long suites; poll get_job for the result.",
      inputSchema: runArgs,
    },
    (a) =>
      safe(async () => {
        const job = await platform.enqueueRun(ctx, { ...a, trigger: "agent" });
        return { jobId: job.id, status: job.status };
      }),
  );

  server.registerTool(
    "get_job",
    {
      description: "Status and result of a background job (queued run or webhook delivery).",
      inputSchema: { jobId: z.string() },
      annotations: ro,
    },
    (a) => safe(() => core.jobs.get(ctx, a.jobId)),
  );

  server.registerTool(
    "create_schedule",
    {
      description:
        'Run a project\'s approved tests on a timetable. cron is 5 fields in UTC, e.g. "0 2 * * *" nightly at 02:00, "*/30 * * * 1-5" every 30 minutes on weekdays.',
      inputSchema: {
        projectId: z.string(),
        name: z.string(),
        cron: z.string(),
        tag: z.string().optional().describe("Only run cases with this tag"),
        targetUrl: z.string().url().optional(),
        authHeader: z
          .string()
          .optional()
          .describe("Authorization header for the app under test; stored encrypted"),
      },
    },
    ({ projectId, ...input }) => safe(() => platform.schedules.create(ctx, projectId, input)),
  );

  server.registerTool(
    "list_schedules",
    {
      description: "Schedules of a project with their next run time.",
      inputSchema: { projectId: z.string() },
      annotations: ro,
    },
    (a) => safe(() => platform.schedules.list(ctx, a.projectId)),
  );

  // ---------------- knowledge ----------------

  const fileInput = {
    filename: z
      .string()
      .describe(
        "Name with extension; decides the parser (.csv .xlsx .docx .md .txt .html .feature .json, test code)",
      ),
    text: z.string().optional().describe("File content for text files"),
    contentBase64: z.string().optional().describe("File content as base64, for .xlsx and .docx"),
  };

  server.registerTool(
    "import_stories",
    {
      description:
        "Import user stories or requirements from a file when the team has no Jira: a tracker export or spreadsheet (CSV/XLSX), or a requirements document (Word, Markdown, text, HTML, Gherkin). Duplicates are skipped. Set review to score each story.",
      inputSchema: { projectId: z.string(), ...fileInput, review: z.boolean().optional() },
    },
    ({ projectId, review, ...file }) =>
      safe(() => platform.knowledge.importStoryFile(ctx, projectId, file, { review: review ?? false })),
  );

  server.registerTool(
    "index_repo",
    {
      description:
        "Teach the platform a code base: send source files of one repository. It learns endpoints, outbound calls, data models, events, validation rules and existing tests, and keeps only those facts (not the code). Call once per repo; repos of the same project are linked automatically.",
      inputSchema: {
        projectId: z.string(),
        repo: z.string().describe("Repository name, e.g. payments-api"),
        files: z.array(z.object({ path: z.string(), content: z.string() })).max(20_000),
      },
    },
    (a) =>
      safe(async () => {
        const r = await platform.knowledge.addRepo(ctx, a.projectId, { name: a.repo });
        return platform.knowledge.indexFiles(ctx, r.id, a.files);
      }),
  );

  server.registerTool(
    "get_knowledge",
    {
      description:
        "What the platform knows about a project's code: repos, cross-repo links (HTTP, events, shared models), untested endpoints and enforced rules.",
      inputSchema: { projectId: z.string() },
      annotations: ro,
    },
    (a) => safe(() => platform.knowledge.graph(ctx, a.projectId)),
  );

  server.registerTool(
    "integration_impact",
    {
      description:
        "Before merging a change to one repo, ask which other repos it affects and whether an integration or contract test is needed. Pass the unified diff (git diff).",
      inputSchema: { projectId: z.string(), repo: z.string(), diff: z.string() },
      annotations: ro,
    },
    (a) => safe(() => platform.knowledge.integrationImpact(ctx, a.projectId, a.repo, a.diff)),
  );

  server.registerTool(
    "suggest_tests_from_code",
    {
      description:
        "Create draft API test cases for endpoints found in the code that no existing test exercises.",
      inputSchema: { projectId: z.string() },
    },
    (a) => safe(() => platform.knowledge.suggestTestsForGaps(ctx, a.projectId)),
  );

  server.registerTool(
    "import_tests",
    {
      description:
        "Migrate existing tests: Postman collections, Playwright/Cypress/Selenium code, Gherkin features, TestRail/Xray/Zephyr exports and Excel test plans. Duplicates are removed and tests are linked to stories by key. Imported tests start as drafts unless approve is true.",
      inputSchema: {
        projectId: z.string(),
        files: z.array(z.object(fileInput)).min(1).max(200),
        approve: z.boolean().optional(),
      },
    },
    (a) =>
      safe(async () => {
        const r = await platform.knowledge.importTests(ctx, a.projectId, a.files, {
          approve: a.approve ?? false,
        });
        return {
          ...r,
          cases: r.cases.map((c) => ({ id: c.id, title: c.title, type: c.type, status: c.status })),
        };
      }),
  );

  return server;
}
