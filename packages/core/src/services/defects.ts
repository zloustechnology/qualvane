import { NotFoundError, type OrgContext, requireScope, ValidationError } from "../context.js";
import type { Db } from "../db/index.js";
import type { Defect, DefectStatus, Severity } from "../domain/index.js";
import { newId } from "../ids.js";
import { mask } from "../mask.js";
import type { EvidenceService } from "./evidence.js";

/** Allowed lifecycle transitions of the built-in tracker. */
export const DEFECT_TRANSITIONS: Record<DefectStatus, DefectStatus[]> = {
  new: ["triaged", "in_progress", "fixed", "closed"],
  triaged: ["in_progress", "fixed", "closed"],
  in_progress: ["fixed", "triaged", "closed"],
  fixed: ["verified", "reopened"],
  verified: ["closed", "reopened"],
  closed: ["reopened"],
  reopened: ["triaged", "in_progress", "fixed", "closed"],
};

/** Statuses in which a defect is considered open for duplicate grouping. */
const OPEN: DefectStatus[] = ["new", "triaged", "in_progress", "fixed", "reopened"];

interface Row {
  id: string;
  org_id: string;
  project_id: string;
  seq: number;
  title: string;
  status: DefectStatus;
  severity: Severity;
  signature: string;
  steps: string[];
  expected: string;
  actual: string;
  evidence: unknown;
  test_case_ids: string[];
  owner: string | null;
  external_links: Defect["externalLinks"];
  occurrences: number;
  created_at: string | Date;
  updated_at: string | Date;
}

const toDefect = (r: Row): Defect => ({
  id: r.id,
  orgId: r.org_id,
  projectId: r.project_id,
  key: `DEF-${r.seq}`,
  title: r.title,
  status: r.status,
  severity: r.severity,
  signature: r.signature,
  stepsToReproduce: r.steps,
  expected: r.expected,
  actual: r.actual,
  evidence: r.evidence,
  testCaseIds: r.test_case_ids,
  owner: r.owner,
  externalLinks: r.external_links,
  occurrences: r.occurrences,
  createdAt: new Date(r.created_at).toISOString(),
  updatedAt: new Date(r.updated_at).toISOString(),
});

export interface NewDefect {
  projectId: string;
  title: string;
  severity: Severity;
  signature: string;
  stepsToReproduce: string[];
  expected: string;
  actual: string;
  evidence: unknown;
  testCaseId: string;
}

export class DefectService {
  constructor(
    private readonly db: Db,
    private readonly evidence: EvidenceService,
  ) {}

  /**
   * Creates a defect, or if an open defect with the same failure signature exists, attaches this
   * occurrence to it (duplicate grouping). Returns the defect and whether it was new.
   */
  async report(ctx: OrgContext, d: NewDefect): Promise<{ defect: Defect; created: boolean }> {
    requireScope(ctx, "run");
    const result = await this.db.tx(async (db) => {
      await db.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`defects:${ctx.orgId}`]);
      const existing = await db.query<Row>(
        `SELECT * FROM defects WHERE org_id=$1 AND project_id=$2 AND signature=$3 AND status = ANY($4) LIMIT 1`,
        [ctx.orgId, d.projectId, d.signature, OPEN],
      );
      if (existing[0]) {
        const ids = Array.from(new Set([...existing[0].test_case_ids, d.testCaseId]));
        const rows = await db.query<Row>(
          `UPDATE defects SET occurrences=occurrences+1, test_case_ids=$1, actual=$2, evidence=$3, updated_at=now()
           WHERE id=$4 RETURNING *`,
          [JSON.stringify(ids), mask(d.actual), JSON.stringify(mask(d.evidence)), existing[0].id],
        );
        return { defect: toDefect(rows[0]!), created: false };
      }
      const seqRow = await db.query<{ next: number }>(
        "SELECT COALESCE(MAX(seq),0)+1 AS next FROM defects WHERE org_id=$1",
        [ctx.orgId],
      );
      const rows = await db.query<Row>(
        `INSERT INTO defects (id, org_id, project_id, seq, title, status, severity, signature, steps, expected, actual, evidence, test_case_ids)
         VALUES ($1,$2,$3,$4,$5,'new',$6,$7,$8,$9,$10,$11,$12) RETURNING *`,
        [
          newId("def"),
          ctx.orgId,
          d.projectId,
          seqRow[0]!.next,
          mask(d.title),
          d.severity,
          d.signature,
          JSON.stringify(mask(d.stepsToReproduce)),
          mask(d.expected),
          mask(d.actual),
          JSON.stringify(mask(d.evidence)),
          JSON.stringify([d.testCaseId]),
        ],
      );
      return { defect: toDefect(rows[0]!), created: true };
    });
    if (result.created) {
      await this.evidence.append(ctx, "defect.created", result.defect.id, {
        key: result.defect.key,
        title: result.defect.title,
        severity: result.defect.severity,
        signature: result.defect.signature,
      });
    }
    return result;
  }

  async get(ctx: OrgContext, idOrKey: string): Promise<Defect> {
    requireScope(ctx, "read");
    const m = /^DEF-(\d+)$/i.exec(idOrKey);
    const rows = m
      ? await this.db.query<Row>("SELECT * FROM defects WHERE seq=$1 AND org_id=$2", [
          Number(m[1]),
          ctx.orgId,
        ])
      : await this.db.query<Row>("SELECT * FROM defects WHERE id=$1 AND org_id=$2", [idOrKey, ctx.orgId]);
    if (!rows[0]) throw new NotFoundError("defect", idOrKey);
    return toDefect(rows[0]);
  }

  async list(ctx: OrgContext, f: { projectId?: string; status?: DefectStatus } = {}): Promise<Defect[]> {
    requireScope(ctx, "read");
    const where = ["org_id=$1"];
    const params: unknown[] = [ctx.orgId];
    if (f.projectId) {
      params.push(f.projectId);
      where.push(`project_id=$${params.length}`);
    }
    if (f.status) {
      params.push(f.status);
      where.push(`status=$${params.length}`);
    }
    const rows = await this.db.query<Row>(
      `SELECT * FROM defects WHERE ${where.join(" AND ")} ORDER BY seq`,
      params,
    );
    return rows.map(toDefect);
  }

  async transition(ctx: OrgContext, idOrKey: string, to: DefectStatus, note?: string): Promise<Defect> {
    requireScope(ctx, "write");
    const cur = await this.get(ctx, idOrKey);
    if (cur.status === to) return cur;
    if (!DEFECT_TRANSITIONS[cur.status].includes(to)) {
      throw new ValidationError(`cannot move ${cur.key} from ${cur.status} to ${to}`);
    }
    const rows = await this.db.query<Row>(
      "UPDATE defects SET status=$1, updated_at=now() WHERE id=$2 AND org_id=$3 RETURNING *",
      [to, cur.id, ctx.orgId],
    );
    if (note) await this.comment(ctx, cur.id, note);
    await this.evidence.append(ctx, "defect.transitioned", cur.id, {
      key: cur.key,
      from: cur.status,
      to,
      note,
    });
    return toDefect(rows[0]!);
  }

  async update(
    ctx: OrgContext,
    idOrKey: string,
    patch: { owner?: string | null; severity?: Severity; title?: string },
  ): Promise<Defect> {
    requireScope(ctx, "write");
    const cur = await this.get(ctx, idOrKey);
    const rows = await this.db.query<Row>(
      "UPDATE defects SET owner=$1, severity=$2, title=$3, updated_at=now() WHERE id=$4 AND org_id=$5 RETURNING *",
      [
        patch.owner === undefined ? cur.owner : patch.owner,
        patch.severity ?? cur.severity,
        patch.title ?? cur.title,
        cur.id,
        ctx.orgId,
      ],
    );
    return toDefect(rows[0]!);
  }

  async comment(ctx: OrgContext, defectId: string, body: string): Promise<void> {
    requireScope(ctx, "write");
    await this.db.query(
      "INSERT INTO defect_comments (id, org_id, defect_id, author, body) VALUES ($1,$2,$3,$4,$5)",
      [newId("cmt"), ctx.orgId, defectId, ctx.actor, mask(body)],
    );
  }

  async comments(
    ctx: OrgContext,
    defectId: string,
  ): Promise<{ author: string; body: string; createdAt: string }[]> {
    requireScope(ctx, "read");
    const rows = await this.db.query<{ author: string; body: string; created_at: string | Date }>(
      "SELECT author, body, created_at FROM defect_comments WHERE defect_id=$1 AND org_id=$2 ORDER BY created_at",
      [defectId, ctx.orgId],
    );
    return rows.map((r) => ({
      author: r.author,
      body: r.body,
      createdAt: new Date(r.created_at).toISOString(),
    }));
  }

  async addExternalLink(
    ctx: OrgContext,
    idOrKey: string,
    link: { system: string; key: string; url: string },
  ): Promise<Defect> {
    requireScope(ctx, "write");
    const cur = await this.get(ctx, idOrKey);
    const links = [
      ...cur.externalLinks.filter((l) => !(l.system === link.system && l.key === link.key)),
      link,
    ];
    const rows = await this.db.query<Row>(
      "UPDATE defects SET external_links=$1, updated_at=now() WHERE id=$2 AND org_id=$3 RETURNING *",
      [JSON.stringify(links), cur.id, ctx.orgId],
    );
    return toDefect(rows[0]!);
  }
}
