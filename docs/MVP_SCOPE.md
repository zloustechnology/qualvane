# Phase-1 MVP scope

Goal: a demo-able, design-partner-ready product a QA lead (the founder) can use to onboard a fintech app, score its stories, generate and approve API regression cases, run them against mocks or a real environment, track defects without Jira, and hand over an evidence pack. Everything also works from an AI coding agent through MCP.

Definition of done for phase 1: the end-to-end demo in §3 runs from a clean checkout with `pnpm install && pnpm demo`, with no paid API key (FakeLLM), and again with `ANTHROPIC_API_KEY` set for real agent output.

## 1. Milestones (build in this order)

Each milestone ends with green `pnpm check` (typecheck + lint + tests) and a short entry in `docs/PROGRESS.md`.

### M0 — Foundation

- [x] Monorepo (pnpm, TypeScript strict, Vitest, Biome), CI workflow
- [x] `packages/core`: zod domain schemas, SQL migrations, PGlite/Postgres DB factory, OrgContext, API keys
- [x] Model gateway with `AnthropicLLM` and `FakeLLM`, cost/usage logging
- [x] Evidence store (hash chain + HMAC) with `verifyChain()`
- [x] `mask()` for PII/secrets

### M1 — Requirements quality

- [x] `reviewRequirement` agent: score, findings per check, rewrite, Given/When/Then criteria
- [x] Service + API `POST /v1/requirements`, `POST /v1/requirements/:id/review`
- [x] Accepting criteria creates draft TestCases linked to the requirement
- [x] MCP tools `review_requirement`, `list_requirements`

### M2 — Test cases and API test generation

- [x] Import OpenAPI 3 spec into a project (`POST /v1/projects/:id/openapi`)
- [x] Deterministic case designer: per operation, schema/status checks, required-field negative cases, auth check if security defined
- [x] LLM case designer (optional, adds business-flow chains and boundary cases)
- [x] Case review: approve / reject / edit (`PATCH /v1/test-cases/:id`)
- [x] Code generator: approved API cases → plain TypeScript test files (`node:test` + fetch), written to an output directory (customer repo path)
- [x] MCP tools `import_openapi`, `generate_test_cases`, `list_test_cases`, `approve_test_case`, `export_tests`

### M3 — Mocks and test data

- [x] `packages/mock`: serve any OpenAPI spec as a mock server with schema-valid synthetic responses (seeded, deterministic); per-operation overrides
- [x] Synthetic data generator from a JSON schema / named entity, with seed; finance-aware formats (IBAN, currency amounts, masked PAN, dates)
- [x] MCP tools `start_mock`, `generate_test_data`

### M4 — Runs, triage, defects, evidence

- [x] Runner executes API cases directly (in-process HTTP executor using case definitions), records per-test results and artifacts (request/response, masked)
- [x] Run service + API + MCP `run_tests`, `get_run`; run verdict (pass / fail / error)
- [x] Triage: rule-based classifier (network/env errors → environment; schema drift on intended change → needs update; retry-pass → flaky) + optional LLM explanation
- [x] Built-in defect tracker: create from failures, duplicate grouping by signature, lifecycle transitions with validation, comments
- [x] Fix verification: `verify_defect` reruns linked cases, closes or reopens
- [x] Evidence record per run and per approval; `GET /v1/evidence/verify`
- [x] MCP tools `list_defects`, `update_defect`, `verify_defect`, `verify_change` (phase-1 version: runs approved cases for the project and returns verdict + defects)

### M5 — Demo, CLI, self-test

- [x] `examples/demo-bank`: tiny banking API (accounts, transfers) with an OpenAPI spec and a seeded bug toggle
- [x] `pnpm demo` script: full flow in §3, printing a summary
- [x] CLI `qualvane` covering the same flow against the API
- [x] Platform self-test: the API's own OpenAPI spec is imported and tested by the platform in CI

### M6 — Integrations and console (phase 1b, after M5)

- [x] GitHub Issues two-way defect sync
- [x] Jira Cloud: import stories, post review as comment, two-way defect sync
- [x] Web console (server-rendered on Hono, Qualvane brand): projects, requirements with scores, case review queue, runs, defects board, evidence
- [x] Playwright UI test generation from plain-language intent (explore → case → code)
- [x] Secret scanner (built in, Gitleaks-style rules) + OSV.dev dependency check → SARIF findings

## 1b. Phase 2 milestones (overnight build, 2026-12-20)

### M7 — Code change review and test selection ("Quality Brain")

- [x] Unified-diff parser; rule checks on added/removed lines (removed auth/validation, injection, TLS off, XSS, weak crypto, money as float, skipped tests, destructive migrations, secrets, deps/config/API contract changes)
- [x] Per-file risk map and overall risk; LLM review adds logic/business findings (FakeLLM offline)
- [x] Select existing tests by touched resources (+ p0 on risky changes); suggest test types to add
- [x] GitHub PR review (diff via API) with an upserted PR comment; API, MCP, CLI (`review-diff`), console pages; evidence

### M8 — Accessibility checks

- [x] axe-core WCAG 2.2 AA scan of pages in a real browser; findings with rule, impact, selector, help; EAA mapping
- [x] a11y test cases runnable in runs; export as Playwright + axe

### M9 — API performance checks

- [x] Built-in load runner (virtual users, duration, p50/p95/p99, error rate, thresholds); perf test cases in runs; k6 script export

### M10 — Security checks of the running app (safe, passive-first)

- [x] Security headers, cookies, TLS redirects, CORS, error leakage, unauthenticated access to every operation, basic object-level access (IDOR) using two test users

### M11 — Test data and mocks

- [x] Cross-field consistent synthetic data with rules, saved data sets, stateful mocks (POST then GET returns it), MCP tools

### M12 — Accounts, roles, limits

- [x] Users with password (scrypt) sign-in for the console, roles (owner/admin/qa/developer/viewer; agents use scoped API keys), invites, per-org LLM cost cap enforced in the gateway

### M13 — Background jobs and schedules

- [x] Postgres job queue (SKIP LOCKED) with a worker; async runs; scheduled (cron) runs per project; webhooks out

### M14 — Website and deployment

- [x] Public landing page (Qualvane brand), Dockerfile, health checks, Vercel/containers deployment notes for qualvane.com + qualvane.ai

## 2. Explicit non-goals for phase 1

Mobile/desktop drivers, performance and accessibility agents, DAST, production data subsetting, SSO, billing, self-hosted runner packaging, Temporal.

## 3. End-to-end demo script (acceptance test)

1. Create org + project "Demo Bank" with the demo API's OpenAPI spec.
2. Add the story "As a customer I can transfer money between my accounts" (deliberately vague). Review it → score below 60, findings include missing limits/currency/error cases; accept criteria → draft cases.
3. Generate API cases from OpenAPI → ~N cases; approve all.
4. Start demo-bank with the seeded bug on (transfer allows negative amounts). Run cases.
5. One case fails → triage marks "product defect" → defect created with steps, expected vs actual, masked request/response.
6. Turn the bug off, `verify_defect` → reruns → defect Verified → Closed.
7. Export generated test code to `./out/tests` and run it with `node --test` independently.
8. `GET /v1/evidence/verify` → chain valid; print evidence summary.

### M15 — Learn the customer (stories, code, multiple repos, existing tests)

- [x] Story intake without Jira: CSV/XLSX exports, Word/Markdown/text/HTML documents, Gherkin; Azure DevOps, Linear, Confluence
- [x] Code learning per repo (GitHub tarball or CLI `learn`): endpoints, calls, models, events, rules, tests; facts only
- [x] Cross-repo links and integration/contract impact on changes (`impact`, change review `--repo`)
- [x] Test migration: Postman, Playwright, Cypress, Selenium, Gherkin, TestRail/Xray/Zephyr, Excel; dedupe and story links
- [x] Story reviews use code facts; draft tests for untested endpoints; console "Learn" page; MCP tools

### M16 — Safe mode for apps on real data

- [x] Per-project read-only safe mode: runs skip data-changing tests, the browser blocks writes (sign-in allowed), AI explorer, load test and security scan stay read-only; evidence on every change; console toggle, API and MCP `set_safe_mode`

### M17 — Guided setup and requirement editing

- [x] Project setup guide (ordered steps, next step highlighted, links to where to act), project settings form
- [x] Apply a review's rewrite to the requirement, edit requirements in the console, re-review on every change with "Score A → B"; blanks and [assumption] marks count against the score
