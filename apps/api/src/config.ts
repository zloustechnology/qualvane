import { createOfflineLLM } from "@qualvane/agents";
import { llmFromEnv } from "@qualvane/core";
import { Platform } from "@qualvane/platform";

/** Builds the platform from environment variables (see .env.example). */
export async function platformFromEnv(): Promise<Platform> {
  return Platform.create({
    databaseUrl: process.env.DATABASE_URL || undefined,
    dataDir: process.env.DATABASE_URL ? undefined : (process.env.QUALVANE_DATA_DIR ?? ".data/db"),
    evidenceSigningKey: process.env.EVIDENCE_SIGNING_KEY || "dev-only-change-me",
    secretsKey: process.env.SECRETS_KEY || undefined,
    publicUrl: process.env.PUBLIC_URL || undefined,
    llm: llmFromEnv(createOfflineLLM()),
  });
}

/** Creates a default org and admin key on first start. The key is printed once and never stored in plaintext. */
export async function bootstrapIfEmpty(platform: Platform): Promise<string | null> {
  const rows = await platform.core.db.query<{ n: number }>("SELECT count(*)::int AS n FROM orgs");
  if ((rows[0]?.n ?? 0) > 0) return null;
  const org = await platform.core.orgs.createOrg("Default");
  const key = await platform.core.orgs.createApiKey(org.id, "bootstrap-admin", ["admin"]);
  return key.key;
}
