# Progress log

## 2026-12-20: phase-1 MVP, milestones M0 to M5

Built from a clean repo in one session. `pnpm check` green (32 tests), `pnpm demo` runs the full acceptance flow.

What works:

- **Core**: zod domain model, Postgres schema (PGlite embedded for dev/tests, `DATABASE_URL` for real Postgres), tenant scoping on every query, hashed API keys with scopes, masking of PII/secrets (emails, IBANs, Luhn-valid card numbers, tokens, sensitive keys).
- **Evidence**: append-only, per-org hash chain with HMAC signatures; `verify` detects edits, gaps and bad signatures. Written on review, approval, run completion, defect creation and every defect transition.
- **Model gateway**: Anthropic SDK (structured outputs via zod, adaptive thinking, server-side refusal fallbacks), masks prompts, logs tokens and cost per call. `FakeLLM` + `createOfflineLLM()` give deterministic behaviour offline.
- **Requirements agent**: Claude reviewer with a checklist prompt; deterministic heuristic reviewer for offline use. Accepting criteria creates draft UAT cases linked to the requirement.
- **Test design**: from OpenAPI, per operation: happy path with response-schema check, missing required fields, numeric lower bounds (negative/zero amounts), unauthenticated access. GET-by-id chained to the list call to use a real id. Uses spec `example`s. Dedupe keys make regeneration idempotent. Optional LLM designer turns acceptance criteria into multi-step flows.
- **Mock + data**: any OpenAPI spec served as a deterministic mock (auth, request validation, per-operation overrides, latency). Synthetic finance data (customer, account, transaction, loan, policy) with checksum-valid fake IBANs, seeds and overrides.
- **Runner**: HTTP executor with templating/captures, masked request/response logs, failure signatures. Code export to plain `node --test` files (verified to run green on their own).
- **Triage + defects**: rules first (flaky on retry pass, environment on connection/5xx gateway/auth errors, contract drift, accepted-invalid-input = product defect), LLM only when rules are unsure. Built-in tracker with lifecycle rules, duplicate grouping by signature, comments, external links, severity from business impact. `verify_defect` reruns linked cases and closes or reopens.
- **Interfaces**: REST API (Hono), MCP server (20 tools, stdio, local mode), CLI (`qualvane`), demo script, CI workflow. The platform tests its own API in CI (self-test).

Known gaps / next:

- M6 done, see the entry below.
- MCP remote mode (MCP server talking to the REST API with an API key) for shared deployments.
- Run execution is synchronous in the request; move to the jobs queue before long suites.
- Synthetic data does not enforce cross-field consistency (e.g. loan `status` vs `daysOverdue`); add rules or LLM-guided generation.
- API OpenAPI document is hand-maintained for a subset of routes; generate it from zod schemas.
- Credentials for the system under test are passed per run; add an encrypted secrets store.

## 2026-12-20: milestone M6 and the Qualvane rename

Name is final: **Qualvane**, slogan "Quality at the speed of AI." Package scope `@qualvane/*`, env vars `QUALVANE_*`, CLI `qualvane`, brand values in `packages/core/src/brand.ts`.

What was added:

- **Web console** at `/console` (server-rendered on Hono, Qualvane brand): sign in with an API key, projects, requirement scores and rewrites, test review queue, runs, defect board, evidence, integrations, AI browser tests, security findings.
- **Jira Cloud and GitHub Issues** two-way sync: defects mirrored out with evidence links, status pulled back (closed there = fixed here, then `verify_defect`), Jira stories imported and reviewed with a comment posted back. Credentials sealed with AES-256-GCM.
- **AI browser tests**: the UI agent opens the app in Chrome (Playwright), reads the accessibility snapshot, picks one step at a time (role/label/text locators, no CSS), and records a draft test for a plain-language intent. Runs execute UI cases next to API cases; UI failures triage as defect / test needs update / environment. Export writes Playwright specs. Offline it records a smoke test. Demo bank has a web UI at `/app` (noa/demo) with the same negative-transfer bug.
- **Security scans**: built-in secret scanner (high-signal rules, entropy filter, allow marker `qualvane:allow-secret`, secrets never stored, only redacted) and dependency check against OSV.dev (package-lock, pnpm-lock, requirements.txt). SARIF 2.1.0 output, `qualvane scan` for CI (exit 1 at high+), API scans confined to `QUALVANE_SCAN_ROOT`, MCP tools `scan_security` / `get_security_sarif`, findings on the project page, "new since last scan" count, evidence record per scan.
- MCP server now has 27 tools (adds `generate_ui_test`, `scan_security`, `get_security_sarif`, `sync_trackers`, `import_jira_stories`).

Known gaps / next:

- UI failure screenshots are captured by the runner but not stored yet (needs object storage).
- Security findings don't open defects automatically yet; add an "open defect for critical findings" option.
- Deploy: host the API + console (both qualvane.com and qualvane.ai to the same app); needs Postgres and an Anthropic key in the host's secrets.

## 2026-12-20: M7 change review and test selection

- `packages/agents/src/change-review.ts`: diff parser, rules, risk map, test selection, suggested test types, Markdown report; optional LLM pass for logic and business-risk findings.
- `Platform.changes`: `review`, `reviewPullRequest` (GitHub connection; upserts one PR comment), `verify` (runs only the selected tests), stored in `change_reviews` with evidence.
- Try it: `git diff origin/main... | qualvane review-diff <projectId> --markdown`, MCP `review_change` / `verify_change_review`, or paste a diff on the project page.
- Gaps: no GitHub App webhook yet (call the API from CI); selection is keyword/resource based, not coverage based.

## 2026-12-20: M8 accessibility checks

- `packages/runner/src/a11y.ts`: injects axe-core into the page (Chrome via Playwright), WCAG 2.1/2.2 AA tags, violations with impact, WCAG criteria, element targets.
- New test kind `a11y` (setup steps such as sign-in, pages, standard, fail threshold, ignored rules). Runs execute it; triage files a product defect listing the rules; export writes Playwright + `@axe-core/playwright` specs.
- `Platform.checkAccessibility` (API `POST /v1/projects/:id/accessibility`, MCP `check_accessibility`, CLI `qualvane a11y`, console form) returns violations now and saves a draft regression test.
- Demo bank: `bugs.a11yBarriers` puts an image without alt text, an unnamed button and low-contrast text on the accounts page.
- Gaps: no keyboard-only/focus-order checks yet (axe covers static rules); screen reader testing stays manual.

## 2026-12-20: M9 API performance checks

- `packages/runner/src/perf.ts`: virtual users repeat an API flow for a duration (ramp-up, think time), lean requests (no bodies stored), per-step and overall p50/p90/p95/p99, error rate, throughput; thresholds decide pass/fail.
- New test kind `perf`; runs execute it without retries; triage: every request failing (e.g. bad credentials, unreachable) = environment, missed threshold = product defect with the numbers. Export writes k6 scripts (`-e BASE_URL -e AUTH`).
- `Platform.checkPerformance` from an existing API case (API, MCP `check_performance`, CLI `qualvane perf`, console form). Caps: 200 users, 600 s.
- Demo bank: `bugs.slowAccounts` adds 250 ms to `GET /accounts`.
- Gaps: single load generator process (fine to ~200 users); distributed load and browser-level (Web Vitals) perf come later.

## 2026-12-20: M10 security checks of the running app

- `packages/scanners/src/app-checks.ts`: safe checks only (no attack payloads, no fuzzing): security headers (nosniff, HSTS on HTTPS, CSP, framing, referrer policy), version disclosure, CORS reflecting any origin, cookie flags, stack traces in responses, one malformed request per body-taking operation, authentication on every operation that needs it, and object-level access (BOLA/IDOR) by having user B read objects user A listed.
- `Platform.security.scanApp` stores results with the other security scans (same findings table, SARIF, "new since last"). API `POST /v1/projects/:id/app-security-checks`, MCP `check_app_security`, CLI `qualvane app-security`, console form.
- Demo bank is now multi-user (`DEMO_TOKEN`, `DEMO_TOKEN_OTHER`), lists only the caller's accounts, and has `bugs.idor` and `bugs.leakyErrors`.
- Gaps: findings don't open defects automatically yet; active DAST (ZAP) in an isolated sandbox is a later phase.

## 2026-12-20: M11 test data and mocks

- Built-in entities now follow business rules (`packages/mock/src/datasets.ts`): loan status drives days overdue and outstanding amount, closed accounts have zero balance, cities match countries, policies get end dates. Caller overrides always win and dependent fields follow them.
- `generateBankDataSet`: linked customers, accounts and transactions; balances equal opening balance plus booked transactions, never negative, transactions dated after account opening; `checkBankDataSet` verifies it. Deterministic by seed.
- Saved data sets per project (`data_sets` table, upsert by name, evidence record). API `/v1/projects/:id/data-sets`, MCP `create_data_set` / `get_data_set`, console section.
- Stateful mocks: `stateful: true` remembers POSTs and supports GET/PUT/PATCH/DELETE by id; `dataSetId` serves a data set's collections at the matching spec paths. MCP `start_mock` takes both.
- Gaps: production-derived data (subsetting + masking inside the customer's network) is a later phase.

## 2026-12-20: M12 accounts, roles and AI budget

- People: `users` (scrypt password hashes), `sessions` (12 h, only token hashes stored), `invites` (7 days, one-time link). `UserService` in core. Roles map to scopes: owner/admin = admin, qa = read+write+run, developer = read+run, viewer = read. Agents keep using scoped API keys (`qvk_...`, was `vlk_`).
- Console: email + password sign-in (API key still works under "Sign in with an API key instead"), 5 failed attempts per client and email lock that pair for 15 minutes, first-run `/console/setup` (needs `QUALVANE_SETUP_TOKEN` when set, and always in production; the owner joins the server's first org), `/console/invite/:token`, Team page (roles, enable/disable, invites, AI budget, change own password). At least one active owner is always kept.
- API: session tokens work as Bearer tokens; `/v1/users`, `/v1/invites`, `/v1/org/ai-usage`, `PUT /v1/org/ai-budget`. Over budget returns 402 `ai_budget_reached`.
- AI budget: `ModelGateway` refuses calls once this month's `llm_calls` cost reaches the org's cap. Change review and failure triage fall back to their rule-based results, so runs never fail because of the cap.
- Every people change writes an `access.changed` evidence record.
- Gaps: no SSO/SAML, no email sending (invite links are shown once to the admin), no password reset by email (an admin can disable and re-invite).

## 2026-12-20: M13 background jobs, schedules and webhooks

- `jobs` table + `JobQueue` (core): claim with `FOR UPDATE SKIP LOCKED`, retries with backoff (30 s, 2 min, 8 min, ... max 1 h), stale jobs reclaimed after 15 min. Several workers can share one database.
- Cron (`packages/core/src/cron.ts`): 5 fields, UTC, ranges/lists/steps, classic day-of-month OR day-of-week rule.
- Platform `Schedules` (per project: cron, optional tag, target URL, Authorization header stored encrypted), `Webhooks` (events `run.completed`, `run.failed`, `defect.created`, `security.scanned`; JSON body signed `x-qualvane-signature: t=..,v1=HMAC-SHA256(secret, "t.body")`; 5 attempts; delivery log) and `Worker` (enqueues due schedules, runs jobs). In production webhook URLs must be public https.
- The API process runs a worker by default (`QUALVANE_WORKER=0` to turn off, then `pnpm --filter @qualvane/api worker`).
- API: `POST /v1/projects/:id/runs?async=true` (202 + job), `/v1/jobs`, schedules CRUD + run now, webhooks CRUD + deliveries. MCP: `queue_run`, `get_job`, `create_schedule`, `list_schedules`. Console: Schedules section on the project page, Webhooks on the Team page.
- Try it: create a schedule with cron `*/5 * * * *` in the console and watch Runs fill in.
- Gaps: no per-schedule notification routing (use webhooks); missed slots while no worker runs are skipped, not replayed.

## 2026-12-20: M14 public site and deployment

- Public landing page at `/` (`apps/api/src/site.ts`), same on every domain, canonical link to `PUBLIC_URL`, early-access mail button only when `QUALVANE_CONTACT_EMAIL` is set, `robots.txt`.
- Security headers on every response (CSP with no scripts, HSTS, nosniff, frame protection, referrer policy). Console cookies are `Secure` behind a TLS-terminating proxy (`x-forwarded-proto`).
- `/ready` readiness check (database), `/health` liveness. Graceful shutdown on SIGTERM.
- `Dockerfile` (Node 22, Chromium for UI tests, runs as `node`, `HEALTHCHECK`), `.dockerignore`, CI job that builds the image and smoke-tests it.
- Verified locally: image builds (without Chromium, Debian mirrors are blocked in this sandbox), starts, `/ready` ok, setup with token works, shutdown in 0.1 s.
- `docs/DEPLOYMENT.md`: env vars, hosting options (container + managed Postgres recommended; all-Vercel later), DNS for both domains, go-live checklist.
- Gaps: not deployed yet (needs a hosting choice, a Postgres database and production secrets).

## 2026-12-20: IP allowlists, private hosts, tenant moves, AWS

- Per-organization IP allowlist (`orgs.ip_allowlist`, migration 0008): enforced on the API, MCP keys and console (login, invite accept, every request). Team page "Network access" with lockout protection; `GET/PUT /v1/org/ip-allowlist`; evidence on every change. Host-wide `QUALVANE_IP_ALLOWLIST`. Client IP from the socket, `X-Forwarded-For` only for `QUALVANE_TRUSTED_PROXY_HOPS` proxies.
- Team page: API key create/revoke (shown once). Keys are now `qvk_...`.
- Tenant export/import (`packages/platform/src/tenant.ts`, admin CLI `apps/api/src/admin.ts`): encrypted bundle, credentials re-encrypted with the target key, evidence chain verified and re-signed, `tenant.imported` evidence, purge on the source.
- Production guards: refuses to start without Postgres and strong, distinct keys; no bootstrap key in logs; Postgres over verified TLS (`DATABASE_CA_FILE`, RDS bundle in the image); migrations under an advisory lock (safe with several tasks).
- AWS as Terraform (`infra/aws`): host module (VPC, ALB + ACM, ECS Fargate web/worker, RDS, Secrets Manager, logs), shared env (both domains, ECR, GitHub OIDC deploy role), private single-tenant example. `deploy.yml` workflow deploys from CI after the repo variables are set. CI image smoke test now runs in production mode against Postgres.
- Try it: `docs/DEPLOYMENT.md` sections "Go-live, step by step", "Restricting access" and "Moving a customer to a private host".
- Verified: `pnpm check` green; tenant move CLI between two databases with different keys; image in production mode against Postgres 16; `terraform validate` for both envs (not applied, no AWS account yet).
- Gaps: no AWS WAF or rate limiting yet; worker does not autoscale; tenant move needs a short write freeze (no live replication); admin CLI on ECS needs ECS Exec or a one-off task.

## 2026-12-20: M15 learn the customer

- New package `@qualvane/knowledge` (no new dependencies): zip/tar readers, CSV and Excel (.xlsx) readers, Word (.docx) and HTML text, story extraction from documents, code indexer, repo linker and integration impact, test importers.
- Platform `Knowledge` service, migration 0009 (`repos` table, moved with tenants). Azure DevOps and Linear connections (import only), Confluence import with the Jira credentials.
- Story reviews get `code_facts` (matching endpoints, models, events and rules); the offline reviewer flags rules the story does not state and adds them as criteria.
- Change reviews accept `repo` and add `api_contract` findings for affected repos.
- API: `/v1/projects/:id/stories/import`, `azure-devops/import`, `linear/import`, `confluence/import`, `repos`, `/v1/repos/:id/index`, `index-github`, `/v1/projects/:id/knowledge`, `integration-impact`, `knowledge/suggest-tests`, `tests/import`. MCP: `import_stories`, `index_repo`, `get_knowledge`, `integration_impact`, `suggest_tests_from_code`, `import_tests`. CLI: `import-stories`, `learn`, `impact`, `import-tests`, `review-diff --repo`. Console: project, "Learn stories, code and existing tests".
- Tried on our own code: learning `apps/api`, `apps/cli` and the demo bank found 145 API routes, 21 real CLI-to-API links, and the bank's 8 business rules; a story review then flagged 3 rules the story missed, and a change to `POST /v1/requirements` raised a contract finding for the CLI.
- Website: new feature cards (learns your product, works with or without Jira, many repositories, keeps the tests you have); positioning broadened so it does not read as finance-only.
- Gaps: PDF and old .doc/.xls are refused with a hint; code learning is pattern-based (no type resolution), so dynamic routes or URLs built far from the call are missed; GitLab/Bitbucket via the CLI only; imported Selenium Java with page objects converts to manual cases.

## 2026-12-20: M16 safe mode (read-only testing of apps on real data)

- `packages/core/src/safety.ts`: `checkReadOnly` screens a test (API/perf methods, browser clicks on Save/Delete/Send/Book-style buttons); `allowRequestInSafeMode` lets GET/HEAD/OPTIONS and sign-in POSTs through (Supabase `/auth/v1/token`, `/login`, Firebase `signInWith…`), never sign-up or account changes.
- `projects.safe_mode` (migration 0010). Runs record data-changing tests as `skipped` with the reason; run summaries now count `skipped`. The runner's `blockWrites` aborts any write request from the page on any host and marks the test skipped. The AI explorer refuses write-looking steps, load and accessibility checks refuse write steps, and the app security scan only probes read operations.
- `platform.setSafeMode` writes `project.safe_mode` evidence. API: `safeMode` on `POST/PATCH /v1/projects`. MCP: `set_safe_mode`, `create_project { safeMode }`. Console: checkbox on new project, toggle on the project page, count of tests that will be skipped, reasons on the run page.
- Try it: docs/LOCAL.md "Testing an app that uses real data". Real-browser test against the demo bank proves balances do not change even when a test submits the form with Enter.
- Gaps: cannot stop a GET that writes on the server; POST-based reads (GraphQL, Supabase rpc) are blocked; WebSocket messages are not inspected.

## 2026-12-20: M17 guided setup and requirement editing

- Feedback from first real use: setup was not obvious, and approving a review did not change the requirement or its score (the only button turned criteria into draft tests).
- Project page: "Set up this project" guide (`apps/api/src/console/setup.ts`) with seven required steps and optional ones (safe mode, tracker, code learning, full AI), the next step highlighted and links to the right section; collapses when done. New "Project settings" form (name, app address).
- Requirement page: "Apply rewrite and review again" (`platform.applyRewrite`), "Edit this requirement" (`platform.updateRequirement`), flash shows "Score A → B". Evidence `requirement.updated`. Tracker-sourced requirements note that the tracker copy needs the same change.
- Offline reviewer: keeps the story's own role and "so that" benefit, no banking wording in generic stories, and flags [bracketed] blanks (high) and [assumption] marks (medium) so an applied rewrite is not a false 100.
- Gaps: rewrites are not pushed back to Jira/Azure DevOps/Linear; no diff view between versions.
