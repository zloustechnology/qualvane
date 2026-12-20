import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";
import type { Db, SecretBox } from "@qualvane/core";
import { BRAND, ValidationError } from "@qualvane/core";

/**
 * Org-scoped tables in insert order (parents first). Sessions and queued jobs are left out: people
 * sign in again on the new host and the new host's worker schedules its own runs.
 */
export const TENANT_TABLES = [
  "orgs",
  "api_keys",
  "users",
  "invites",
  "projects",
  "repos",
  "requirements",
  "requirement_reviews",
  "test_cases",
  "runs",
  "defects",
  "run_results",
  "defect_comments",
  "evidence_records",
  "llm_calls",
  "integrations",
  "security_scans",
  "change_reviews",
  "data_sets",
  "schedules",
  "webhooks",
  "webhook_deliveries",
] as const;

/** Columns sealed with the host's SECRETS_KEY. They travel opened inside the encrypted bundle. */
const SEALED: Record<string, string> = {
  integrations: "secret_enc",
  schedules: "auth_sealed",
  webhooks: "secret_sealed",
};

export interface TenantBundle {
  format: "qualvane-tenant/1";
  exportedAt: string;
  orgId: string;
  orgName: string;
  /** Audit trail head on the source host, checked again after import. */
  evidence: { count: number; headHash: string };
  tables: Record<string, Record<string, unknown>[]>;
}

const orgColumn = (table: string) => (table === "orgs" ? "id" : "org_id");

/** Reads every row of one org. Sealed secrets are opened so the target can re-seal them with its own key. */
export async function exportTenant(
  db: Db,
  box: SecretBox,
  orgId: string,
  evidence: { count: number; headHash: string },
): Promise<TenantBundle> {
  const tables: TenantBundle["tables"] = {};
  for (const t of TENANT_TABLES) {
    const rows = await db.query<Record<string, unknown>>(`SELECT * FROM ${t} WHERE ${orgColumn(t)}=$1`, [
      orgId,
    ]);
    const col = SEALED[t];
    tables[t] = col ? rows.map((r) => ({ ...r, [col]: r[col] ? box.open(String(r[col])) : r[col] })) : rows;
  }
  const org = tables.orgs?.[0];
  if (!org) throw new ValidationError(`org not found: ${orgId}`);
  return {
    format: "qualvane-tenant/1",
    exportedAt: new Date().toISOString(),
    orgId,
    orgName: String(org.name),
    evidence,
    tables,
  };
}

function toParam(v: unknown): unknown {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) return v.toISOString();
  if (typeof v === "object") return JSON.stringify(v); // JSONB columns
  return v;
}

/** Writes a bundle into this host's database in one transaction. Refuses if the org already exists. */
export async function importTenant(
  db: Db,
  box: SecretBox,
  bundle: TenantBundle,
): Promise<Record<string, number>> {
  if (bundle.format !== "qualvane-tenant/1") throw new ValidationError("not a tenant bundle");
  const exists = await db.query("SELECT 1 FROM orgs WHERE id=$1", [bundle.orgId]);
  if (exists.length) throw new ValidationError(`org ${bundle.orgId} already exists on this host`);
  const counts: Record<string, number> = {};
  await db.tx(async (t) => {
    for (const table of TENANT_TABLES) {
      const rows = bundle.tables[table] ?? [];
      const col = SEALED[table];
      for (const row of rows) {
        const r = col && row[col] ? { ...row, [col]: box.seal(String(row[col])) } : row;
        // Users' email must be unique across a host; a clash means the person already has an account here.
        const cols = Object.keys(r);
        if (!cols.every((c) => /^[a-z_]+$/.test(c))) throw new ValidationError(`bad column in ${table}`);
        await t.query(
          `INSERT INTO ${table} (${cols.join(",")}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(",")})`,
          cols.map((c) => toParam(r[c])),
        );
      }
      counts[table] = rows.length;
    }
  });
  return counts;
}

/** Deletes one org's rows (children first). Used after a verified move off a shared host. */
export async function purgeTenant(db: Db, orgId: string): Promise<void> {
  await db.tx(async (t) => {
    await t.query("DELETE FROM sessions WHERE org_id=$1", [orgId]);
    await t.query("DELETE FROM jobs WHERE org_id=$1", [orgId]);
    for (const table of [...TENANT_TABLES].reverse()) {
      await t.query(`DELETE FROM ${table} WHERE ${orgColumn(table)}=$1`, [orgId]);
    }
  });
}

const MAGIC = Buffer.from(`${BRAND.cliName.toUpperCase()}T1`);

/** AES-256-GCM with a scrypt-derived key. The bundle holds customer data and secrets: never store it unencrypted. */
export function encryptBundle(bundle: TenantBundle, passphrase: string): Buffer {
  if (passphrase.length < 16) throw new ValidationError("passphrase must be at least 16 characters");
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = scryptSync(passphrase, salt, 32, { N: 32768, r: 8, p: 1, maxmem: 128 * 1024 * 1024 });
  const c = createCipheriv("aes-256-gcm", key, iv);
  const body = Buffer.concat([c.update(JSON.stringify(bundle), "utf8"), c.final()]);
  return Buffer.concat([MAGIC, salt, iv, c.getAuthTag(), body]);
}

export function decryptBundle(file: Buffer, passphrase: string): TenantBundle {
  if (!file.subarray(0, MAGIC.length).equals(MAGIC))
    throw new ValidationError("not an encrypted tenant bundle");
  const o = MAGIC.length;
  const salt = file.subarray(o, o + 16);
  const iv = file.subarray(o + 16, o + 28);
  const tag = file.subarray(o + 28, o + 44);
  const key = scryptSync(passphrase, salt, 32, { N: 32768, r: 8, p: 1, maxmem: 128 * 1024 * 1024 });
  const d = createDecipheriv("aes-256-gcm", key, iv);
  d.setAuthTag(tag);
  try {
    return JSON.parse(
      Buffer.concat([d.update(file.subarray(o + 44)), d.final()]).toString("utf8"),
    ) as TenantBundle;
  } catch {
    throw new ValidationError("wrong passphrase or damaged file");
  }
}
