import type { OrgContext } from "./context.js";
import { openDb } from "./db/index.js";
import { type CoreServices, createCoreServices } from "./services/index.js";

/** In-memory database + services + an admin context. For tests and demos. */
export async function createTestEnv(): Promise<{
  core: CoreServices;
  ctx: OrgContext;
  close: () => Promise<void>;
}> {
  const db = await openDb();
  const core = createCoreServices(db, { evidenceSigningKey: "test-key" });
  const org = await core.orgs.createOrg("Test Org");
  const ctx: OrgContext = { orgId: org.id, actor: "user:test", scopes: ["admin"] };
  return { core, ctx, close: () => db.close() };
}
