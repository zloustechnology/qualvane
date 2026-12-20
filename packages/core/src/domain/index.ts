import { z } from "zod";

export const Id = z.string().min(1);

export const ApiKeyScope = z.enum(["read", "write", "run", "admin"]);
export type ApiKeyScope = z.infer<typeof ApiKeyScope>;

/** People's roles. Each maps to API scopes (see ROLE_SCOPES in services/users.ts). */
export const Role = z.enum(["owner", "admin", "qa", "developer", "viewer"]);
export type Role = z.infer<typeof Role>;

export const User = z.object({
  id: z.string(),
  orgId: z.string(),
  email: z.string().email(),
  name: z.string(),
  role: Role,
  disabled: z.boolean(),
  createdAt: z.string(),
});
export type User = z.infer<typeof User>;

export const Invite = z.object({
  id: z.string(),
  email: z.string().email(),
  role: Role,
  invitedBy: z.string(),
  expiresAt: z.string(),
  acceptedAt: z.string().nullable(),
});
export type Invite = z.infer<typeof Invite>;

export const Project = z.object({
  id: Id,
  orgId: Id,
  name: z.string().min(1),
  baseUrl: z.string().url().nullable(),
  openapi: z.unknown().nullable(),
  /**
   * Read-only safe mode for apps wired to real data: only tests that view pages, read data or sign in
   * run; anything that would create, change or delete data is skipped, and the browser blocks writes.
   */
  safeMode: z.boolean().default(false),
  createdAt: z.string(),
});
export type Project = z.infer<typeof Project>;

export const CreateProjectInput = z.object({
  name: z.string().min(1).max(200),
  baseUrl: z.string().url().optional(),
  safeMode: z.boolean().optional(),
});

// ---------- Requirements ----------

export const RequirementSource = z.enum([
  "manual",
  "jira",
  "linear",
  "github",
  "azure_devops",
  "file",
  "confluence",
]);

export const Requirement = z.object({
  id: Id,
  orgId: Id,
  projectId: Id,
  title: z.string(),
  description: z.string(),
  acceptanceCriteria: z.string().nullable(),
  source: RequirementSource,
  externalKey: z.string().nullable(),
  latestScore: z.number().nullable(),
  createdAt: z.string(),
});
export type Requirement = z.infer<typeof Requirement>;

export const CreateRequirementInput = z.object({
  projectId: Id,
  title: z.string().min(1).max(500),
  description: z.string().max(50_000).default(""),
  acceptanceCriteria: z.string().max(50_000).optional(),
  source: RequirementSource.default("manual"),
  externalKey: z.string().optional(),
});

export const RequirementCheck = z.enum([
  "clarity",
  "completeness",
  "testability",
  "business_fit",
  "consistency",
  "edge_cases",
  "non_functional",
  "compliance",
  "dependencies",
]);
export type RequirementCheck = z.infer<typeof RequirementCheck>;

export const Severity = z.enum(["low", "medium", "high", "critical"]);
export type Severity = z.infer<typeof Severity>;

export const ReviewFinding = z.object({
  check: RequirementCheck,
  severity: Severity,
  quote: z
    .string()
    .describe("Exact text from the requirement this finding refers to, or empty if about something missing"),
  problem: z.string(),
  suggestion: z.string(),
});

export const GherkinScenario = z.object({
  title: z.string(),
  given: z.array(z.string()).min(1),
  when: z.array(z.string()).min(1),
  then: z.array(z.string()).min(1),
});
export type GherkinScenario = z.infer<typeof GherkinScenario>;

/** Plain-text Gherkin for acceptance criteria stored on a requirement. */
export function gherkinText(scenarios: GherkinScenario[]): string {
  return scenarios
    .map(
      (s) =>
        `Scenario: ${s.title}\n  Given ${s.given.join("\n  And ")}\n  When ${s.when.join("\n  And ")}\n  Then ${s.then.join("\n  And ")}`,
    )
    .join("\n\n");
}

/** Structured output of the requirements review agent. */
export const RequirementReviewOutput = z.object({
  score: z.number().int().min(0).max(100),
  summary: z.string(),
  findings: z.array(ReviewFinding),
  proposedDescription: z.string(),
  acceptanceCriteria: z.array(GherkinScenario),
});
export type RequirementReviewOutput = z.infer<typeof RequirementReviewOutput>;

export const RequirementReview = RequirementReviewOutput.extend({
  id: Id,
  requirementId: Id,
  model: z.string(),
  createdAt: z.string(),
});
export type RequirementReview = z.infer<typeof RequirementReview>;

// ---------- Test cases ----------

export const TestType = z.enum([
  "functional",
  "api",
  "ui",
  "performance",
  "security",
  "accessibility",
  "uat",
]);
export const TestCaseStatus = z.enum(["draft", "approved", "rejected", "retired"]);
export type TestCaseStatus = z.infer<typeof TestCaseStatus>;

export const HttpMethod = z.enum(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);

/** A single HTTP step of an API test case. Values may contain {{var}} placeholders. */
export const ApiStep = z.object({
  name: z.string(),
  method: HttpMethod,
  path: z
    .string()
    .describe("Path with params filled in or as {{var}} placeholders, e.g. /accounts/{{accountId}}"),
  headers: z.record(z.string(), z.string()).default({}),
  query: z.record(z.string(), z.string()).default({}),
  body: z.unknown().optional(),
  expect: z.object({
    status: z.union([z.number().int(), z.array(z.number().int())]),
    /** JSON schema the response body must satisfy (subset supported by the runner). */
    bodySchema: z.unknown().optional(),
    /** Simple JSON-path-like equality checks: { "$.currency": "EUR" } */
    bodyEquals: z.record(z.string(), z.unknown()).default({}),
  }),
  /** Save values from the response for later steps: { accountId: "$.id" } */
  capture: z.record(z.string(), z.string()).default({}),
});
export type ApiStep = z.infer<typeof ApiStep>;

export const ApiTestDefinition = z.object({
  kind: z.literal("api"),
  steps: z.array(ApiStep).min(1),
});
export type ApiTestDefinition = z.infer<typeof ApiTestDefinition>;

/** One browser action or assertion. Locators are role/label/text based so tests survive markup changes. */
export const UiStep = z.object({
  action: z.enum([
    "goto",
    "click",
    "fill",
    "select",
    "check",
    "press",
    "expectVisible",
    "expectText",
    "expectUrl",
    "expectNotVisible",
  ]),
  /** ARIA role for getByRole, e.g. button, link, heading, textbox, combobox, checkbox, row, cell */
  role: z.string().optional(),
  /** Accessible name for the role locator */
  name: z.string().optional(),
  /** Form label for getByLabel (fill/select/check) */
  label: z.string().optional(),
  /** Visible text for getByText, or expected text for expectText */
  text: z.string().optional(),
  /** Value to fill/select, key to press, path for goto, or URL substring for expectUrl */
  value: z.string().optional(),
  note: z.string().optional(),
});
export type UiStep = z.infer<typeof UiStep>;

export const UiTestDefinition = z.object({
  kind: z.literal("ui"),
  steps: z.array(UiStep).min(1),
});
export type UiTestDefinition = z.infer<typeof UiTestDefinition>;

/** Load test of an API flow: virtual users repeat the steps for a duration; thresholds decide pass/fail. */
export const PerfThresholds = z.object({
  p95Ms: z.number().positive().default(500),
  errorRatePct: z.number().min(0).max(100).default(1),
  minRps: z.number().min(0).optional(),
});
export const PerfTestDefinition = z.object({
  kind: z.literal("perf"),
  steps: z.array(ApiStep).min(1),
  virtualUsers: z.number().int().min(1).max(200).default(10),
  durationSec: z.number().min(1).max(600).default(30),
  rampUpSec: z.number().min(0).max(300).default(0),
  thinkTimeMs: z.number().int().min(0).max(60_000).default(0),
  thresholds: PerfThresholds.default({ p95Ms: 500, errorRatePct: 1 }),
});
export type PerfTestDefinition = z.infer<typeof PerfTestDefinition>;

/** Accessibility check: optional setup steps (e.g. sign in), then an axe-core WCAG scan of each page. */
export const A11yTestDefinition = z.object({
  kind: z.literal("a11y"),
  setup: z.array(UiStep).default([]),
  pages: z.array(z.string()).min(1),
  /** WCAG level to check. */
  standard: z.enum(["wcag21aa", "wcag22aa"]).default("wcag22aa"),
  /** Fail the test at or above this impact. */
  failOn: z.enum(["minor", "moderate", "serious", "critical"]).default("serious"),
  /** axe rule ids accepted as known issues (with a reason in the case intent). */
  ignoreRules: z.array(z.string()).default([]),
});
export type A11yTestDefinition = z.infer<typeof A11yTestDefinition>;

export const ManualTestDefinition = z.object({
  kind: z.literal("manual"),
  scenario: GherkinScenario,
});

export const TestDefinition = z.discriminatedUnion("kind", [
  ApiTestDefinition,
  UiTestDefinition,
  A11yTestDefinition,
  PerfTestDefinition,
  ManualTestDefinition,
]);
export type TestDefinition = z.infer<typeof TestDefinition>;

export const TestCase = z.object({
  id: Id,
  orgId: Id,
  projectId: Id,
  requirementId: Id.nullable(),
  title: z.string(),
  intent: z.string(),
  type: TestType,
  status: TestCaseStatus,
  priority: z.enum(["p0", "p1", "p2", "p3"]),
  tags: z.array(z.string()),
  definition: TestDefinition,
  origin: z.enum(["openapi", "requirement", "llm", "manual", "defect", "imported", "code"]),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type TestCase = z.infer<typeof TestCase>;

export const UpdateTestCaseInput = z.object({
  title: z.string().optional(),
  intent: z.string().optional(),
  status: TestCaseStatus.optional(),
  priority: z.enum(["p0", "p1", "p2", "p3"]).optional(),
  tags: z.array(z.string()).optional(),
  definition: TestDefinition.optional(),
});

// ---------- Runs ----------

export const RunStatus = z.enum(["queued", "running", "passed", "failed", "error"]);
export const RunTrigger = z.enum(["manual", "agent", "pr", "schedule", "defect_verification"]);

export const Run = z.object({
  id: Id,
  orgId: Id,
  projectId: Id,
  trigger: RunTrigger,
  status: RunStatus,
  targetUrl: z.string(),
  summary: z.object({
    total: z.number(),
    passed: z.number(),
    failed: z.number(),
    errored: z.number(),
    /** Tests not run, e.g. because safe mode stopped them from changing data. */
    skipped: z.number().optional(),
  }),
  startedAt: z.string(),
  finishedAt: z.string().nullable(),
});
export type Run = z.infer<typeof Run>;

export const ResultStatus = z.enum(["passed", "failed", "error", "skipped"]);
export type ResultStatus = z.infer<typeof ResultStatus>;

export const StepLog = z.object({
  step: z.string(),
  request: z.object({
    method: z.string(),
    url: z.string(),
    headers: z.record(z.string(), z.string()),
    body: z.unknown().optional(),
  }),
  response: z
    .object({
      status: z.number(),
      headers: z.record(z.string(), z.string()),
      body: z.unknown().optional(),
      durationMs: z.number(),
    })
    .nullable(),
  assertions: z.array(
    z.object({ name: z.string(), ok: z.boolean(), expected: z.unknown(), actual: z.unknown() }),
  ),
  error: z.string().nullable(),
});
export type StepLog = z.infer<typeof StepLog>;

export const TriageCategory = z.enum([
  "product_defect",
  "flaky",
  "environment",
  "test_needs_update",
  "unknown",
]);
export type TriageCategory = z.infer<typeof TriageCategory>;

export const RunResult = z.object({
  id: Id,
  runId: Id,
  testCaseId: Id,
  status: ResultStatus,
  attempts: z.number().int(),
  durationMs: z.number(),
  logs: z.array(StepLog),
  failureSignature: z.string().nullable(),
  triage: z.object({ category: TriageCategory, reason: z.string() }).nullable(),
  defectId: Id.nullable(),
});
export type RunResult = z.infer<typeof RunResult>;

// ---------- Defects ----------

export const DefectStatus = z.enum([
  "new",
  "triaged",
  "in_progress",
  "fixed",
  "verified",
  "closed",
  "reopened",
]);
export type DefectStatus = z.infer<typeof DefectStatus>;

export const Defect = z.object({
  id: Id,
  orgId: Id,
  projectId: Id,
  key: z.string().describe("Human key, e.g. DEF-12"),
  title: z.string(),
  status: DefectStatus,
  severity: Severity,
  signature: z.string(),
  stepsToReproduce: z.array(z.string()),
  expected: z.string(),
  actual: z.string(),
  evidence: z.unknown(),
  testCaseIds: z.array(Id),
  owner: z.string().nullable(),
  externalLinks: z.array(z.object({ system: z.string(), key: z.string(), url: z.string() })),
  occurrences: z.number().int(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Defect = z.infer<typeof Defect>;

export const DefectComment = z.object({
  id: Id,
  defectId: Id,
  author: z.string(),
  body: z.string(),
  createdAt: z.string(),
});

// ---------- Evidence ----------

export const EvidenceKind = z.enum([
  "access.changed",
  "change.reviewed",
  "project.safe_mode",
  "repo.indexed",
  "requirements.imported",
  "tests.imported",
  "run.completed",
  "security.scanned",
  "tenant.imported",
  "testcase.approved",
  "testcase.rejected",
  "requirement.reviewed",
  "requirement.updated",
  "defect.created",
  "defect.transitioned",
  "ai.decision",
]);
export type EvidenceKind = z.infer<typeof EvidenceKind>;

export const EvidenceRecord = z.object({
  id: Id,
  orgId: Id,
  seq: z.number().int(),
  kind: EvidenceKind,
  subjectId: z.string(),
  actor: z.string(),
  payload: z.unknown(),
  prevHash: z.string(),
  hash: z.string(),
  signature: z.string(),
  createdAt: z.string(),
});
export type EvidenceRecord = z.infer<typeof EvidenceRecord>;

// ---------- Change review ("Quality Brain") ----------

export const ChangeCheck = z.enum([
  "secret",
  "security",
  "money",
  "auth",
  "tests",
  "dependencies",
  "config",
  "api_contract",
  "data",
  "quality",
]);
export type ChangeCheck = z.infer<typeof ChangeCheck>;

export const ChangeFinding = z.object({
  check: ChangeCheck,
  severity: Severity,
  file: z.string(),
  line: z.number().int().nullable(),
  message: z.string(),
  suggestion: z.string(),
});
export type ChangeFinding = z.infer<typeof ChangeFinding>;

export const ChangedFile = z.object({
  path: z.string(),
  status: z.enum(["added", "modified", "deleted", "renamed"]),
  added: z.number().int(),
  removed: z.number().int(),
  risk: z.number().int().min(0).max(100),
  reasons: z.array(z.string()),
});
export type ChangedFile = z.infer<typeof ChangedFile>;

export const ChangeReview = z.object({
  id: Id,
  projectId: Id,
  title: z.string(),
  risk: z.number().int().min(0).max(100),
  riskLevel: z.enum(["low", "medium", "high"]),
  summary: z.string(),
  files: z.array(ChangedFile),
  findings: z.array(ChangeFinding),
  selection: z.array(z.object({ testCaseId: Id, title: z.string(), reason: z.string() })),
  suggestedTests: z.array(z.object({ type: TestType, reason: z.string() })),
  model: z.string(),
  createdAt: z.string(),
});
export type ChangeReview = z.infer<typeof ChangeReview>;

// ---------- Test data ----------

/** Spec of a reproducible synthetic data set (same spec + seed = same data). */
export const DataSetSpec = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("bank"),
    customers: z.number().int().min(1).max(2000),
    accountsPerCustomer: z.number().int().min(1).max(10).optional(),
    transactionsPerAccount: z.number().int().min(0).max(200).optional(),
    country: z.string().length(2).optional(),
    seed: z.number().int().optional(),
  }),
  z.object({
    kind: z.literal("entity"),
    entity: z.string(),
    count: z.number().int().min(1).max(10_000),
    /** Collection name the records are served under in mocks, default entity + "s". */
    collection: z.string().optional(),
    overrides: z.record(z.string(), z.unknown()).optional(),
    seed: z.number().int().optional(),
  }),
]);
export type DataSetSpec = z.infer<typeof DataSetSpec>;

// ---------- Jobs, schedules, webhooks ----------

export const JobStatus = z.enum(["queued", "running", "done", "failed"]);
export type JobStatus = z.infer<typeof JobStatus>;

export const Job = z.object({
  id: z.string(),
  orgId: z.string(),
  kind: z.string(),
  payload: z.unknown(),
  status: JobStatus,
  attempts: z.number().int(),
  maxAttempts: z.number().int(),
  runAt: z.string(),
  result: z.unknown(),
  error: z.string().nullable(),
  actor: z.string(),
  createdAt: z.string(),
  finishedAt: z.string().nullable(),
});
export type Job = z.infer<typeof Job>;

export const Schedule = z.object({
  id: z.string(),
  projectId: z.string(),
  name: z.string(),
  cron: z.string(),
  tag: z.string().nullable(),
  targetUrl: z.string().nullable(),
  hasAuth: z.boolean(),
  enabled: z.boolean(),
  nextRunAt: z.string(),
  lastRunAt: z.string().nullable(),
  lastJobId: z.string().nullable(),
  createdAt: z.string(),
});
export type Schedule = z.infer<typeof Schedule>;

export const CreateScheduleInput = z.object({
  name: z.string().min(1).max(120),
  /** Five-field cron in UTC, e.g. "0 2 * * *" for 02:00 every day. */
  cron: z.string().min(9),
  tag: z.string().optional(),
  targetUrl: z.string().url().optional(),
  /** Authorization header for the app under test; stored encrypted. */
  authHeader: z.string().optional(),
});
export type CreateScheduleInput = z.infer<typeof CreateScheduleInput>;

export const WebhookEvent = z.enum(["run.completed", "run.failed", "defect.created", "security.scanned"]);
export type WebhookEvent = z.infer<typeof WebhookEvent>;

export const Webhook = z.object({
  id: z.string(),
  url: z.string().url(),
  events: z.array(WebhookEvent),
  enabled: z.boolean(),
  createdAt: z.string(),
});
export type Webhook = z.infer<typeof Webhook>;

export const WebhookDelivery = z.object({
  id: z.string(),
  webhookId: z.string(),
  event: z.string(),
  status: z.enum(["pending", "delivered", "failed"]),
  responseCode: z.number().int().nullable(),
  attempts: z.number().int(),
  createdAt: z.string(),
});
export type WebhookDelivery = z.infer<typeof WebhookDelivery>;
