import { randomBytes } from "node:crypto";
import { sha256 } from "../canonical.js";
import type { OrgContext } from "../context.js";
import type { Db } from "../db/index.js";
import { type ApiKeyScope, ApiKeyScope as ScopeSchema } from "../domain/index.js";
import { newId } from "../ids.js";

export class OrgService {
  constructor(private readonly db: Db) {}

  async createOrg(name: string): Promise<{ id: string; name: string }> {
    const id = newId("org");
    await this.db.query("INSERT INTO orgs (id, name) VALUES ($1,$2)", [id, name]);
    return { id, name };
  }

  /** Returns the plaintext key once. Only its hash is stored. */
  async createApiKey(
    orgId: string,
    name: string,
    scopes: ApiKeyScope[],
  ): Promise<{ id: string; key: string; scopes: ApiKeyScope[] }> {
    const id = newId("key");
    const key = `qvk_${randomBytes(32).toString("base64url")}`;
    await this.db.query("INSERT INTO api_keys (id, org_id, name, key_hash, scopes) VALUES ($1,$2,$3,$4,$5)", [
      id,
      orgId,
      name,
      sha256(key),
      JSON.stringify(scopes),
    ]);
    return { id, key, scopes };
  }

  async authenticate(key: string): Promise<OrgContext | null> {
    const rows = await this.db.query<{ id: string; org_id: string; scopes: unknown }>(
      "SELECT id, org_id, scopes FROM api_keys WHERE key_hash=$1 AND revoked_at IS NULL",
      [sha256(key)],
    );
    const r = rows[0];
    if (!r) return null;
    return { orgId: r.org_id, actor: `apikey:${r.id}`, scopes: ScopeSchema.array().parse(r.scopes) };
  }

  async revokeApiKey(orgId: string, id: string): Promise<void> {
    await this.db.query("UPDATE api_keys SET revoked_at=now() WHERE id=$1 AND org_id=$2", [id, orgId]);
  }
}
