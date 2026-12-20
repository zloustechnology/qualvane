import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createOfflineLLM } from "@qualvane/agents";
import { llmFromEnv, type OrgContext } from "@qualvane/core";
import { Platform } from "@qualvane/platform";
import { createMcpServer } from "./server.js";

/**
 * Local mode: the MCP server runs the platform in-process against the local database.
 * Auth: QUALVANE_API_KEY (from the API's first start or `qualvane keys create`). Without it, a local
 * "Default" org is used with admin rights; fine on a developer laptop, never in shared deployments.
 */
const platform = await Platform.create({
  databaseUrl: process.env.DATABASE_URL || undefined,
  dataDir: process.env.DATABASE_URL ? undefined : (process.env.QUALVANE_DATA_DIR ?? ".data/db"),
  evidenceSigningKey: process.env.EVIDENCE_SIGNING_KEY || "dev-only-change-me",
  llm: llmFromEnv(createOfflineLLM()),
});

let ctx: OrgContext | null = null;
if (process.env.QUALVANE_API_KEY) {
  ctx = await platform.core.orgs.authenticate(process.env.QUALVANE_API_KEY);
  if (!ctx) throw new Error("QUALVANE_API_KEY is not valid for this database");
  ctx = { ...ctx, actor: `agent:mcp(${ctx.actor})` };
} else {
  const rows = await platform.core.db.query<{ id: string }>(
    "SELECT id FROM orgs ORDER BY created_at LIMIT 1",
  );
  const orgId = rows[0]?.id ?? (await platform.core.orgs.createOrg("Default")).id;
  ctx = { orgId, actor: "agent:mcp-local", scopes: ["admin"] };
}

const server = createMcpServer(platform, ctx);
await server.connect(new StdioServerTransport());
process.on("SIGINT", async () => {
  await platform.close();
  process.exit(0);
});
