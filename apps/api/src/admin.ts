import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { BRAND } from "@qualvane/core";
import { decryptBundle, encryptBundle, purgeTenant } from "@qualvane/platform";
import { platformFromEnv } from "./config.js";

/**
 * Operator commands that act across tenants, so they run only with direct database access (never over HTTP).
 *
 *   QUALVANE_TENANT_PASSPHRASE=... admin tenant-export --org org_x --out acme.qvt
 *   QUALVANE_TENANT_PASSPHRASE=... admin tenant-import --in acme.qvt        (on the target host)
 *   admin tenant-purge --org org_x --confirm org_x                           (on the source, after checking the target)
 */
const USAGE = `usage: admin tenant-export --org ID --out FILE | tenant-import --in FILE | tenant-purge --org ID --confirm ID | tenant-list`;

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    org: { type: "string" },
    out: { type: "string" },
    in: { type: "string" },
    confirm: { type: "string" },
  },
});
const passphrase = () => {
  const p = process.env.QUALVANE_TENANT_PASSPHRASE ?? "";
  if (p.length < 16)
    throw new Error("set QUALVANE_TENANT_PASSPHRASE (16+ characters) to encrypt or decrypt the bundle");
  return p;
};

const platform = await platformFromEnv();
try {
  switch (positionals[0]) {
    case "tenant-list": {
      const rows = await platform.core.db.query<{
        id: string;
        name: string;
        users: number;
        projects: number;
      }>(
        `SELECT o.id, o.name, (SELECT count(*)::int FROM users u WHERE u.org_id=o.id) AS users,
           (SELECT count(*)::int FROM projects p WHERE p.org_id=o.id) AS projects FROM orgs o ORDER BY o.created_at`,
      );
      console.table(rows);
      break;
    }
    case "tenant-export": {
      if (!values.org || !values.out) throw new Error(USAGE);
      const bundle = await platform.exportTenant(values.org);
      writeFileSync(values.out, encryptBundle(bundle, passphrase()), { mode: 0o600 });
      const counts = Object.entries(bundle.tables).map(([t, r]) => `${t}=${r.length}`);
      console.log(`Exported ${bundle.orgName} (${bundle.orgId}) to ${values.out}: ${counts.join(" ")}`);
      console.log(`Audit trail: ${bundle.evidence.count} records, head ${bundle.evidence.headHash}`);
      break;
    }
    case "tenant-import": {
      if (!values.in) throw new Error(USAGE);
      const bundle = decryptBundle(readFileSync(values.in), passphrase());
      const r = await platform.importTenant(bundle);
      console.log(`Imported ${bundle.orgName} (${bundle.orgId}) into this ${BRAND.name} host.`);
      console.log(
        `Audit trail re-signed and matches the source: ${r.evidence.count} records, head ${r.evidence.headHash}`,
      );
      console.log("People sign in again with their existing passwords. Delete the bundle file when done.");
      break;
    }
    case "tenant-purge": {
      if (!values.org || values.confirm !== values.org)
        throw new Error("repeat the org id with --confirm to delete it");
      await purgeTenant(platform.core.db, values.org);
      console.log(`Deleted all data of ${values.org} from this host.`);
      break;
    }
    default:
      console.log(USAGE);
  }
} finally {
  await platform.close();
}
