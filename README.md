# Qualvane

The verification layer for AI-built software: an agent-native platform that reviews requirements, generates and runs
tests, files and verifies defects, supplies test data and mocks, and keeps a signed audit trail. Every capability is
available to people (REST API, CLI) and to AI coding agents (MCP).

> Placeholder name until branding is decided. It lives in `packages/core/src/brand.ts`.

## Quick start

```bash
pnpm install
pnpm demo        # full phase-1 flow against a demo banking API, offline
pnpm check       # typecheck + lint + tests
```

With `ANTHROPIC_API_KEY` set, requirement reviews, LLM test design and ambiguous failure triage use Claude
(`claude-opus-5-5` by default, override with `QUALVANE_MODEL`). Without it, deterministic offline agents are used.

### Run the API and use the CLI

```bash
pnpm --filter @qualvane/api start               # prints an admin API key on first start
export QUALVANE_URL=http://localhost:4000 QUALVANE_API_KEY=qvk_...
PORT=4100 BUG_NEGATIVE=1 pnpm --filter @qualvane/demo-bank start    # optional: an app to test

alias qualvane="npx tsx apps/cli/src/main.ts"
curl -s localhost:4100/openapi.json > /tmp/bank.json
qualvane projects create "Demo Bank" --base-url http://127.0.0.1:4100 --openapi /tmp/bank.json
qualvane req add <projectId> "Customer can pay a bill" -d "Pay bills quickly"
qualvane req review <requirementId>
qualvane cases generate <projectId> && qualvane cases approve <projectId> --all-drafts
qualvane verify <projectId> --auth "Bearer demo-token"      # exit code 1 on fail: use in CI
qualvane defects list
qualvane cases export <projectId> ./tests/api              # plain node --test files
qualvane data loan -n 5
qualvane evidence
```

### Use it from an AI coding agent (MCP)

Add to your MCP client config (Claude Code: `.mcp.json`):

```json
{
  "mcpServers": {
    "qualvane": {
      "command": "npx",
      "args": ["tsx", "/path/to/repo/apps/mcp/src/main.ts"],
      "env": { "QUALVANE_DATA_DIR": "/path/to/repo/.data/db" }
    }
  }
}
```

Tools: `create_project`, `import_openapi`, `add_requirement`, `review_requirement`, `accept_criteria`,
`generate_test_cases`, `list_test_cases`, `approve_test_cases`, `run_tests`, `verify_change`, `get_run`,
`list_defects`, `get_defect`, `update_defect`, `verify_defect`, `export_tests`, `generate_test_data`,
`start_mock`, `stop_mock`, `verify_evidence`.

## Docs

- `docs/PRODUCT_SPEC.md`: what and why
- `docs/ARCHITECTURE.md`: how and key decisions
- `docs/MVP_SCOPE.md`: milestones and status
- `docs/PROGRESS.md`: build log and known gaps
- `AGENTS.md` / `CLAUDE.md`: rules for coding agents working in this repo
