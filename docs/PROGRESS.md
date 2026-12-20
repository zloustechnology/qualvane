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

- M6 (see MVP_SCOPE): GitHub Issues + Jira sync, web console, Playwright UI test generation, Gitleaks/OSV-Scanner wrappers.
- MCP remote mode (MCP server talking to the REST API with an API key) for shared deployments.
- Run execution is synchronous in the request; move to the jobs queue before long suites.
- Synthetic data does not enforce cross-field consistency (e.g. loan `status` vs `daysOverdue`); add rules or LLM-guided generation.
- API OpenAPI document is hand-maintained for a subset of routes; generate it from zod schemas.
- Credentials for the system under test are passed per run; add an encrypted secrets store.
