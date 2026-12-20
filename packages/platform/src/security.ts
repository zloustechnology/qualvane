import { existsSync, realpathSync, statSync } from "node:fs";
import { relative, resolve } from "node:path";
import { NotFoundError, newId, type OrgContext, requireScope, ValidationError } from "@qualvane/core";
import { type Fetch, type Finding, scanDependencies, scanSecrets, toSarif } from "@qualvane/scanners";
import type { Platform } from "./platform.js";

export interface SecurityScan {
  id: string;
  projectId: string;
  target: string;
  createdAt: string;
  summary: {
    total: number;
    bySeverity: Record<Finding["severity"], number>;
    secrets: number;
    dependencies: number;
    dependencyCheck: "ok" | "skipped" | string;
    newSinceLast: number;
  };
  findings: Finding[];
}

interface Row {
  id: string;
  project_id: string;
  target: string;
  summary: SecurityScan["summary"];
  findings: Finding[];
  created_at: Date | string;
}

const toScan = (r: Row): SecurityScan => ({
  id: r.id,
  projectId: r.project_id,
  target: r.target,
  summary: r.summary,
  findings: r.findings,
  createdAt: new Date(r.created_at).toISOString(),
});

const ORDER = { critical: 0, high: 1, medium: 2, low: 3 } as const;

/** Secret scanning and dependency vulnerability scanning of a working tree, stored with evidence. */
export class SecurityScanner {
  constructor(
    private readonly platform: Platform,
    private readonly fetch: Fetch,
  ) {}

  async scan(
    ctx: OrgContext,
    projectId: string,
    input: { path: string; dependencies?: boolean },
    opts: { allowedRoot?: string | null } = {},
  ): Promise<SecurityScan> {
    requireScope(ctx, "run");
    await this.platform.core.projects.get(ctx, projectId);
    if (!input.path || !existsSync(input.path) || !statSync(input.path).isDirectory()) {
      throw new ValidationError(`path is not a directory on the server: ${input.path}`);
    }
    if (opts.allowedRoot !== undefined) {
      // Hosted API: only scan checkouts under the configured root, never arbitrary server paths.
      if (!opts.allowedRoot)
        throw new ValidationError("security scans over the API are disabled (set QUALVANE_SCAN_ROOT)");
      const root = realpathSync(opts.allowedRoot);
      const rel = relative(root, realpathSync(resolve(input.path)));
      if (rel.startsWith("..") || resolve(root, rel) !== realpathSync(resolve(input.path))) {
        throw new ValidationError("path must be inside QUALVANE_SCAN_ROOT");
      }
    }
    const findings = scanSecrets(input.path);
    let dependencyCheck = "skipped";
    if (input.dependencies !== false) {
      try {
        findings.push(...(await scanDependencies(input.path, this.fetch)));
        dependencyCheck = "ok";
      } catch (e) {
        dependencyCheck = `failed: ${(e as Error).message}`;
      }
    }
    findings.sort((a, b) => ORDER[a.severity] - ORDER[b.severity]);
    const previous = (await this.list(ctx, projectId, 1))[0];
    const seen = new Set(previous?.findings.map((f) => f.fingerprint) ?? []);
    const bySeverity = { critical: 0, high: 0, medium: 0, low: 0 };
    for (const f of findings) bySeverity[f.severity]++;
    const summary: SecurityScan["summary"] = {
      total: findings.length,
      bySeverity,
      secrets: findings.filter((f) => f.tool === "secrets").length,
      dependencies: findings.filter((f) => f.tool === "dependencies").length,
      dependencyCheck,
      newSinceLast: findings.filter((f) => !seen.has(f.fingerprint)).length,
    };
    const rows = await this.platform.core.db.query<Row>(
      `INSERT INTO security_scans (id, org_id, project_id, target, summary, findings)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
      [newId("scan"), ctx.orgId, projectId, input.path, JSON.stringify(summary), JSON.stringify(findings)],
    );
    const scan = toScan(rows[0]!);
    await this.platform.core.evidence.append(ctx, "security.scanned", scan.id, {
      projectId,
      summary,
      fingerprints: findings.map((f) => f.fingerprint),
    });
    return scan;
  }

  async list(ctx: OrgContext, projectId: string, limit = 20): Promise<SecurityScan[]> {
    requireScope(ctx, "read");
    const rows = await this.platform.core.db.query<Row>(
      "SELECT * FROM security_scans WHERE org_id=$1 AND project_id=$2 ORDER BY created_at DESC LIMIT $3",
      [ctx.orgId, projectId, limit],
    );
    return rows.map(toScan);
  }

  async get(ctx: OrgContext, scanId: string): Promise<SecurityScan> {
    requireScope(ctx, "read");
    const rows = await this.platform.core.db.query<Row>(
      "SELECT * FROM security_scans WHERE org_id=$1 AND id=$2",
      [ctx.orgId, scanId],
    );
    if (!rows[0]) throw new NotFoundError("security scan", scanId);
    return toScan(rows[0]);
  }

  async sarif(ctx: OrgContext, scanId: string): Promise<unknown> {
    return toSarif((await this.get(ctx, scanId)).findings);
  }
}
