import { readFileSync } from "node:fs";
import { createOfflineLLM } from "@qualvane/agents";
import { llmFromEnv } from "@qualvane/core";
import { Platform } from "@qualvane/platform";

type Env = Record<string, string | undefined>;

/**
 * Postgres URL from DATABASE_URL, or from PGHOST/PGPORT/PGDATABASE/PGUSER/PGPASSWORD (how AWS ECS
 * injects an RDS-managed secret). Undefined means embedded PGlite.
 */
export function databaseUrlFromEnv(env: Env = process.env): string | undefined {
  if (env.DATABASE_URL) return env.DATABASE_URL;
  if (!env.PGHOST) return undefined;
  const user = encodeURIComponent(env.PGUSER ?? "postgres");
  const pass = env.PGPASSWORD ? `:${encodeURIComponent(env.PGPASSWORD)}` : "";
  return `postgres://${user}${pass}@${env.PGHOST}:${env.PGPORT ?? "5432"}/${encodeURIComponent(env.PGDATABASE ?? "postgres")}`;
}

/** Refuses to start in production with development defaults that would weaken security. */
export function checkProductionEnv(env: Env = process.env): void {
  if (env.NODE_ENV !== "production") return;
  const problems: string[] = [];
  if (!databaseUrlFromEnv(env)) problems.push("set DATABASE_URL (or PGHOST/PGUSER/PGPASSWORD)");
  for (const k of ["EVIDENCE_SIGNING_KEY", "SECRETS_KEY"]) {
    if (!env[k] || env[k]!.length < 32 || env[k]!.startsWith("dev-only"))
      problems.push(`set ${k} (32+ random characters)`);
  }
  if (env.EVIDENCE_SIGNING_KEY && env.EVIDENCE_SIGNING_KEY === env.SECRETS_KEY) {
    problems.push("EVIDENCE_SIGNING_KEY and SECRETS_KEY must differ");
  }
  if (problems.length) throw new Error(`Refusing to start in production: ${problems.join("; ")}`);
}

/** Builds the platform from environment variables (see .env.example). */
export async function platformFromEnv(env: Env = process.env): Promise<Platform> {
  checkProductionEnv(env);
  const url = databaseUrlFromEnv(env);
  return Platform.create({
    databaseUrl: url,
    dataDir: url ? undefined : (env.QUALVANE_DATA_DIR ?? ".data/db"),
    databaseCa: env.DATABASE_CA_FILE ? readFileSync(env.DATABASE_CA_FILE, "utf8") : undefined,
    evidenceSigningKey: env.EVIDENCE_SIGNING_KEY || "dev-only-change-me",
    secretsKey: env.SECRETS_KEY || undefined,
    publicUrl: env.PUBLIC_URL || undefined,
    llm: llmFromEnv(createOfflineLLM()),
  });
}

/**
 * Development convenience: creates a default org and an admin key on first start and returns the key
 * so it can be printed once. In production nothing is created: the first owner signs up at
 * /console/setup and creates API keys on the Team page, so no key ever lands in logs.
 */
export async function bootstrapIfEmpty(platform: Platform, env: Env = process.env): Promise<string | null> {
  if (env.NODE_ENV === "production") return null;
  const rows = await platform.core.db.query<{ n: number }>("SELECT count(*)::int AS n FROM orgs");
  if ((rows[0]?.n ?? 0) > 0) return null;
  const org = await platform.core.orgs.createOrg("Default");
  const key = await platform.core.orgs.createApiKey(org.id, "bootstrap-admin", ["admin"]);
  return key.key;
}

/** Private by default: outside production only this computer can reach the app. HOST overrides. */
export function listenHost(env: Env = process.env): string {
  return env.HOST || (env.NODE_ENV === "production" ? "0.0.0.0" : "127.0.0.1");
}
