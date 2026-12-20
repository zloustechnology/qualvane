# Product spec

> Product name: **Qualvane**. Slogan: "Quality at the speed of AI." Brand values live in one place: `packages/core/src/brand.ts`. Domains: qualvane.com and qualvane.ai.

Source: the research and product design doc (Claude Doc "AI-native testing platform: research and product design"). This file turns it into build requirements. When the two disagree, this file wins for engineering; raise the conflict with the founder.

## 1. What we are building

One agent-native platform that:

0. Learns the customer's product: stories from any tracker or document, every code repository (endpoints, service-to-service calls, data models, events, business rules, existing tests) and the tests they already have.
1. Scores the quality of each requirement (story / business case, from any source) before code is written, checked against the rules the code already enforces.
2. Reviews each code change and runs built-in scanners, producing a risk map.
3. Decides what to test, across test types, for each change ("Quality Brain").
4. Creates test cases (readable) and automated tests (plain Playwright / TypeScript code in the customer's repo).
5. Runs functional, API, performance, security, accessibility and UAT checks.
6. Supplies realistic test data and mocks for those checks.
7. Separates real defects from noise, writes the bug report, routes it, and verifies the fix.
8. Produces a signed evidence record for every run (audit trail for DORA, SOC 2, EAA).

Every capability is a typed API endpoint **and** an MCP tool **and** a CLI command. The web console is for people to review, approve and see evidence.

## 2. Who it is for

Any software team of 50 to 500 engineers that is adopting AI coding agents and whose QA cannot keep up. The product is industry-neutral.

- First go-to-market focus: regulated industries, where evidence and audit trails matter most (finance: banks, insurers, fintechs and their vendors). Finance is a launch focus, not a limit.
- Buyer: VP Engineering or Head of QA. Users: QA leads, developers, coding agents (Claude Code, Copilot, Cursor) via MCP.
- Second market: telecom BSS/OSS vendors and operators.

## 2a. Learning the customer (no Jira required)

- **Stories:** Jira, GitHub Issues, Azure DevOps Boards, Linear, Confluence pages, or uploaded files: CSV/Excel tracker exports and spreadsheets, Word/Markdown/text/HTML requirement documents, Gherkin features. Stories, numbered requirements and "the system shall" statements are extracted; duplicates are skipped.
- **Code:** each repository is indexed from GitHub (tarball) or by the CLI where the code lives (`qualvane learn`). Only facts are stored, never source: endpoints (Express/Hono/Fastify/Nest/Next, Spring/JAX-RS, ASP.NET, FastAPI/Flask/Django, Go, OpenAPI files), outbound HTTP calls, data models (SQL, Prisma, JPA, SQLAlchemy/Django), events (Kafka, Rabbit, SQS listeners), validation and business rules, and existing tests with the endpoints they exercise.
- **Many repos:** repos of a project are linked (HTTP call to endpoint, event producer to consumer, shared models). A change to one end of a link raises a contract or integration finding with a suggested test.
- **Existing tests:** Postman collections, Playwright/Cypress/Selenium code, Gherkin, TestRail/Xray/Zephyr exports and Excel test plans become test cases (runnable steps where possible, manual cases marked for review otherwise), deduplicated and linked to stories by key.
- **Use of the knowledge:** story reviews cite rules and endpoints from the code; draft tests are created for untested endpoints; change reviews include cross-repo impact.

## 3. Wedge we sell first

Managed, agent-delivered regression coverage of the customer's critical flows, with test data and mocks included, priced per covered flow with a coverage guarantee. Founder's QA expertise is in the loop (human review of generated cases).

Product implications for the MVP:

- The founder (acting as "QA reviewer") must be able to onboard a customer app, generate cases, review/approve them, run them on every PR, and hand the customer evidence.
- Requirements scoring and code review/scanning give value on day one, before environments and data are connected.

## 4. Principles (non-negotiable)

1. **Agent-first, human-approved.** Every action is an API + MCP tool with typed JSON in/out, a cost budget and scoped permissions. High-risk actions need a named human approval.
2. **Decide before you generate.** Pick the smallest useful set of tests per change.
3. **Open output, no lock-in.** Generated tests are plain Playwright / TypeScript (later k6, ZAP, axe, pytest) committed to the customer's repo and runnable without us.
4. **Runs where the data lives.** A runner can execute inside the customer's network. Raw production data never leaves.
5. **Evidence by default.** Every run produces a tamper-evident record: what changed, what was tested, with which data, verdict, who approved.
6. **Plan once with an LLM, replay deterministic code.** LLMs plan, judge and heal; cached code runs. Keeps cost per run low.
7. **The platform tests itself.** Our CI runs our own agents against our own console and API.

## 5. Core objects

| Object                | Meaning                                                                                                                                                           |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Organization, Project | Tenant and an application under test (repo, base URL, OpenAPI spec, tracker link)                                                                                 |
| Requirement           | A story or business case, with source (manual, Jira, Linear, GitHub issue)                                                                                        |
| RequirementReview     | Score 0–100, findings by check, proposed rewrite, suggested Given/When/Then                                                                                       |
| TestCase              | Readable intent, steps, expected results, data needs, type (functional, api, perf, security, a11y, uat), status (draft, approved, retired), links to requirements |
| AutomatedTest         | Code generated from a case, path in repo, framework, last healed                                                                                                  |
| Run                   | One execution: trigger (PR, manual, schedule, agent), scope, environment, status, verdict                                                                         |
| RunResult             | Per-test outcome with artifacts (logs, trace, screenshots)                                                                                                        |
| Finding               | Scanner or review output (SARIF-shaped), severity, triage state                                                                                                   |
| Defect                | Built-in tracker record, lifecycle New → Triaged → In progress → Fixed → Verified → Closed (or Reopened), external links (Jira, GitHub Issues, …)                 |
| DataSet / MockService | Synthetic data generated on request; a mock served from an OpenAPI spec                                                                                           |
| EvidenceRecord        | Hash-chained, signed record of a run or decision, incl. AI steps (model, version, input hash, verdict) and human approvals                                        |

## 6. Defects (answers "what if the customer has no Jira?")

- Built-in tracker always holds the full evidence (board + list, statuses above, owners, comments, severity SLAs, notifications).
- Two-way sync adapters: Jira (Atlassian Marketplace app), GitHub Issues, Azure DevOps, Linear, GitLab, ServiceNow. Phase 1 ships the built-in tracker and GitHub Issues sync; Jira sync is phase 1b.
- Triage agent classifies every failure: product defect, flaky test, environment/data problem, intended change (test needs update). Only product defects become Defects; others are healed or quarantined with a reason.
- Duplicate grouping by failure signature.
- Fix verification: when a linked fix lands, rerun the failing and related tests; close with evidence or reopen.
- Every fixed defect gets a permanent regression test.

## 7. Requirements quality checks

Clarity/ambiguity, completeness, testability, business-case fit, consistency, missing edge cases (limits, currencies, time zones, concurrency, roles), non-functional needs (perf, security, a11y/WCAG/EAA), compliance (GDPR, DORA, PCI), dependencies. Output: score, findings with severity and quote, a proposed rewrite, and acceptance criteria in Given/When/Then that become draft test cases. Nothing in the source tracker changes without a person accepting.

## 8. Non-functional requirements

- Multi-tenant from day one (every row has `org_id`; every query scoped).
- Auth: API keys for agents/CI in MVP (scoped, hashed at rest); SSO/OIDC and passkeys in phase 2.
- All LLM calls go through one model gateway (`packages/core/src/llm`) that logs model, version, tokens, cost, and can be swapped to the customer's own provider. No direct SDK calls elsewhere.
- No real secrets or personal data in prompts or logs; masking helper used before any LLM call that includes app data.
- Every LLM-backed feature has a deterministic fake for tests (`FakeLLM`) so CI never calls a paid API.
- Cost caps per run and per org.

## 9. Out of scope for phase 1

Mobile and desktop drivers, real-device clouds, performance at scale, DAST exploit sandboxes, production-data subsetting, private/air-gapped install, SSO, SOC 2. See `MVP_SCOPE.md` for the phase-1 list and `ARCHITECTURE.md` for how later phases slot in.
