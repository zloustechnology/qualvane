# Vlayer (working name)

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
(`claude-opus-5-5` by default, override with `VLAYER_MODEL`). Without it, deterministic offline agents are used.

### Run the API and use the CLI

```bash
pnpm --filter @vlayer/api start               # prints an admin API key on first start
export VLAYER_URL=http://localhost:4000 VLAYER_API_KEY=vlk_...
PORT=4100 BUG_NEGATIVE=1 pnpm --filter @vlayer/demo-bank start    # optional: an app to test

alias vlayer="npx tsx apps/cli/src/main.ts"
curl -s localhost:4100/openapi.json > /tmp/bank.json
vlayer projects create "Demo Bank" --base-url http://127.0.0.1:4100 --openapi /tmp/bank.json
vlayer req add <projectId> "Customer can pay a bill" -d "Pay bills quickly"
vlayer req review <requirementId>
vlayer cases generate <projectId> && vlayer cases approve <projectId> --all-drafts
vlayer verify <projectId> --auth "Bearer demo-token"      # exit code 1 on fail: use in CI
vlayer defects list
vlayer cases export <projectId> ./tests/api              # plain node --test files
vlayer data loan -n 5
vlayer evidence
```

### Use it from an AI coding agent (MCP)

Add to your MCP client config (Claude Code: `.mcp.json`):

```json
{
  "mcpServers": {
    "vlayer": {
      "command": "npx",
      "args": ["tsx", "/path/to/repo/apps/mcp/src/main.ts"],
      "env": { "VLAYER_DATA_DIR": "/path/to/repo/.data/db" }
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
