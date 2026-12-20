import { randomBytes } from "node:crypto";
import { sha256 } from "../canonical.js";
import type { OrgContext } from "../context.js";
import type { Db } from "../db/index.js";
import { type ApiKeyScope, ApiKeyScope as ScopeSchema } from "../domain/index.js";
import { newId } from "../ids.js";
import { parseAllowlist } from "../ipallow.js";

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

  async listApiKeys(
    orgId: string,
  ): Promise<{ id: string; name: string; scopes: ApiKeyScope[]; createdAt: string; revoked: boolean }[]> {
    const rows = await this.db.query<{
      id: string;
      name: string;
      scopes: unknown;
      created_at: string | Date;
      revoked_at: unknown;
    }>("SELECT id, name, scopes, created_at, revoked_at FROM api_keys WHERE org_id=$1 ORDER BY created_at", [
      orgId,
    ]);
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      scopes: ScopeSchema.array().parse(r.scopes),
      createdAt: new Date(r.created_at).toISOString(),
      revoked: r.revoked_at !== null,
    }));
  }

  /** Networks allowed to reach this org's console, API and MCP. null = anywhere. */
  async getIpAllowlist(orgId: string): Promise<string[] | null> {
    const rows = await this.db.query<{ ip_allowlist: unknown }>("SELECT ip_allowlist FROM orgs WHERE id=$1", [
      orgId,
    ]);
    const v = rows[0]?.ip_allowlist;
    return Array.isArray(v) && v.length ? (v as string[]) : null;
  }

  /** Saves a normalized list (empty clears it). Callers must check the admin's own IP stays allowed. */
  async setIpAllowlist(orgId: string, entries: string[]): Promise<string[] | null> {
    const list = parseAllowlist(entries);
    await this.db.query("UPDATE orgs SET ip_allowlist=$1 WHERE id=$2", [
      list.length ? JSON.stringify(list) : null,
      orgId,
    ]);
    return list.length ? list : null;
  }

  async revokeApiKey(orgId: string, id: string): Promise<void> {
    await this.db.query("UPDATE api_keys SET revoked_at=now() WHERE id=$1 AND org_id=$2", [id, orgId]);
  }
}
