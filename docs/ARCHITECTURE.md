# Architecture

## Shape

A cloud control plane (API, MCP server, CLI, console, workers) plus a runner that executes tests either in our cloud or inside the customer's network. One TypeScript monorepo for the MVP. Python agent services may come later where Python libraries are clearly better (data synthesis, ML); they will talk to the control plane over the same HTTP API.

```
            people                      AI agents / CI
              │                               │
        ┌─────▼─────┐   ┌──────────┐   ┌──────▼──────┐
        │  console  │   │   CLI    │   │ MCP server  │
        └─────┬─────┘   └────┬─────┘   └──────┬──────┘
              └──────────────┼────────────────┘
                       ┌─────▼─────┐
                       │  REST API │  (Hono, zod-validated, OpenAPI)
                       └─────┬─────┘
                ┌────────────┼──────────────────────────┐
                │      packages/core (services)          │
                │  requirements · cases · runs · defects │
                │  evidence · data · mocks · findings    │
                │  model gateway (LLM) · job queue       │
                └────┬───────────────┬──────────────┬────┘
                     │               │              │
               Postgres         object store     workers ──► runner
           (raw SQL; PGlite     (local disk in    (agents,    (Playwright /
            in dev & tests)       MVP, S3 later)    triage)     node tests)
```

The MCP server and CLI are thin clients. The MCP server can run in two modes: **local** (calls `packages/core` in-process; good for demos and a single developer) and **remote** (calls the REST API with an API key; what customers use).

## Repository layout

```
apps/
  api/        Hono REST API (+ OpenAPI JSON at /openapi.json)
  mcp/        MCP server (stdio + streamable HTTP)
  cli/        `qualvane` CLI
  console/    (inside apps/api) server-rendered web console on Hono at /console
packages/
  core/       Domain types (zod), DB schema + migrations, services, model gateway, evidence, job queue
  agents/     LLM-backed agents: requirements reviewer, case designer, API test generator, triage
  mock/       OpenAPI-driven mock server and synthetic data generator
  runner/     Executes generated tests, collects results and artifacts
  scanners/   Wrappers around open-source scanners producing SARIF (phase 1b)
examples/
  demo-bank/  A small fake banking API (+ OpenAPI) used for demos, e2e tests and self-testing
docs/
```

## Key decisions

| Decision        | Choice                                                                                                                                                                    | Why                                                                                                |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| Language        | TypeScript (Node 22, ESM) everywhere in MVP                                                                                                                               | One toolchain for API, MCP, CLI, runner and Playwright output; easy for coding agents              |
| Package manager | pnpm workspaces                                                                                                                                                           | Fast, strict                                                                                       |
| HTTP            | Hono + @hono/node-server                                                                                                                                                  | Small, typed, runs anywhere (Node, Vercel, containers)                                             |
| Validation      | zod schemas in `packages/core/src/domain` are the single source of truth for API, MCP tool inputs and LLM structured outputs                                              |
| DB              | Postgres via raw SQL behind a small Db interface (append-only migrations); PGlite (in-process Postgres) for local dev and tests                                           | Real SQL semantics with zero setup; same migrations in prod                                        |
| Jobs            | Postgres-backed queue (`jobs` table, `FOR UPDATE SKIP LOCKED`)                                                                                                            | No extra infra in MVP. Move to Temporal when runs need durable multi-step orchestration (phase 2)  |
| LLM             | Anthropic SDK behind `ModelGateway` interface; default model `claude-opus-5-5`; structured outputs with zod                                                               | One place to swap providers (Bedrock, Azure, customer-hosted) and to log cost. `FakeLLM` for tests |
| Generated tests | Plain TypeScript using Node's built-in test runner + fetch for API tests; Playwright for UI                                                                               | Customer can run them without us                                                                   |
| Evidence        | Append-only `evidence_records` table, each record holds SHA-256 of its content and the previous record's hash (hash chain per org), plus HMAC signature with a server key | Tamper-evident; auditors can re-verify. KMS-backed signing later                                   |
| Testing         | Vitest; every package has unit tests; `examples/demo-bank` drives integration tests                                                                                       |                                                                                                    |
| Lint/format     | Biome                                                                                                                                                                     | One fast tool                                                                                      |

## Data flow: "verify a change" (target, phases 1–2)

1. A PR is opened (GitHub app webhook) or an agent calls the `verify_change` MCP tool with a diff.
2. Code review agent + scanners run in parallel → findings (SARIF) + risk map.
3. Quality Brain selects test cases (impact by touched files/endpoints/requirements) and plans new ones if gaps exist.
4. Data fabric and mock service provide data and mocks for the plan.
5. Runner executes; results stream back.
6. Triage agent classifies failures; real defects are created/updated and routed.
7. A run verdict + evidence record is produced; comment posted on the PR.

Phase 1 implements steps 1 (manual/MCP trigger), 3 (simple selection: all approved cases for the project, filtered by tags), 4 (mocks from OpenAPI, synthetic data), 5 (API tests), 6 (rule-based + LLM triage), 7.

## Security baseline (MVP)

- Every table has `org_id`; services take an `OrgContext` and never query without it.
- API keys: random 32 bytes, shown once, stored as SHA-256 hash, scoped (`read`, `write`, `run`, `admin`).
- App content (pages, API responses) passed to LLMs is wrapped as data, never instructions; agents have fixed tool lists per call.
- Secrets only from environment variables; never written to evidence, logs or prompts. `mask()` helper redacts emails, card numbers (PAN), IBANs, phone numbers, tokens before LLM calls and before persisting artifacts.

## Later phases (for orientation, do not build yet)

- Phase 2: GitHub app + PR comments, code review agent, built-in scanners (Opengrep, OSV-Scanner, Gitleaks, Trivy, ZAP baseline), Jira two-way sync, Playwright UI test generation and healing, self-hosted runner (outbound-only), Temporal, SSO.
- Phase 3: performance (k6), accessibility (axe + vision), UAT flows, data subsetting/masking from production DBs inside the runner, knowledge graph with embeddings, compliance packs, mobile (Appium/Maestro).
