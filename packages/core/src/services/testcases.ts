import { NotFoundError, type OrgContext, requireScope } from "../context.js";
import type { Db } from "../db/index.js";
import { type TestCase, type TestCaseStatus, UpdateTestCaseInput } from "../domain/index.js";
import { newId } from "../ids.js";
import type { EvidenceService } from "./evidence.js";

interface Row {
  id: string;
  org_id: string;
  project_id: string;
  requirement_id: string | null;
  title: string;
  intent: string;
  type: TestCase["type"];
  status: TestCase["status"];
  priority: TestCase["priority"];
  tags: string[];
  definition: TestCase["definition"];
  origin: TestCase["origin"];
  created_at: string | Date;
  updated_at: string | Date;
}

const toCase = (r: Row): TestCase => ({
  id: r.id,
  orgId: r.org_id,
  projectId: r.project_id,
  requirementId: r.requirement_id,
  title: r.title,
  intent: r.intent,
  type: r.type,
  status: r.status,
  priority: r.priority,
  tags: r.tags,
  definition: r.definition,
  origin: r.origin,
  createdAt: new Date(r.created_at).toISOString(),
  updatedAt: new Date(r.updated_at).toISOString(),
});

export type NewTestCase = Omit<TestCase, "id" | "orgId" | "createdAt" | "updatedAt" | "status"> & {
  status?: TestCaseStatus;
  /** Stable key so regenerating from the same source does not create duplicates. */
  dedupeKey?: string;
};

export interface TestCaseFilter {
  projectId: string;
  status?: TestCaseStatus | undefined;
  type?: TestCase["type"] | undefined;
  tag?: string | undefined;
  requirementId?: string | undefined;
}

export class TestCaseService {
  constructor(
    private readonly db: Db,
    private readonly evidence: EvidenceService,
  ) {}

  /** Inserts cases; ones whose dedupeKey already exists are skipped. Returns the inserted cases. */
  async createMany(ctx: OrgContext, cases: NewTestCase[]): Promise<TestCase[]> {
    requireScope(ctx, "write");
    const out: TestCase[] = [];
    await this.db.tx(async (db) => {
      for (const c of cases) {
        const rows = await db.query<Row>(
          `INSERT INTO test_cases (id, org_id, project_id, requirement_id, title, intent, type, status, priority, tags, definition, origin, dedupe_key)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
           ON CONFLICT (project_id, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING
           RETURNING *`,
          [
            newId("tc"),
            ctx.orgId,
            c.projectId,
            c.requirementId,
            c.title,
            c.intent,
            c.type,
            c.status ?? "draft",
            c.priority,
            JSON.stringify(c.tags),
            JSON.stringify(c.definition),
            c.origin,
            c.dedupeKey ?? null,
          ],
        );
        if (rows[0]) out.push(toCase(rows[0]));
      }
    });
    return out;
  }

  async get(ctx: OrgContext, id: string): Promise<TestCase> {
    requireScope(ctx, "read");
    const rows = await this.db.query<Row>("SELECT * FROM test_cases WHERE id=$1 AND org_id=$2", [
      id,
      ctx.orgId,
    ]);
    if (!rows[0]) throw new NotFoundError("test case", id);
    return toCase(rows[0]);
  }

  async list(ctx: OrgContext, f: TestCaseFilter): Promise<TestCase[]> {
    requireScope(ctx, "read");
    const where = ["org_id=$1", "project_id=$2"];
    const params: unknown[] = [ctx.orgId, f.projectId];
    if (f.status) {
      params.push(f.status);
      where.push(`status=$${params.length}`);
    }
    if (f.type) {
      params.push(f.type);
      where.push(`type=$${params.length}`);
    }
    if (f.requirementId) {
      params.push(f.requirementId);
      where.push(`requirement_id=$${params.length}`);
    }
    if (f.tag) {
      params.push(JSON.stringify([f.tag]));
      where.push(`tags @> $${params.length}::jsonb`);
    }
    const rows = await this.db.query<Row>(
      `SELECT * FROM test_cases WHERE ${where.join(" AND ")} ORDER BY created_at, id`,
      params,
    );
    return rows.map(toCase);
  }

  async update(ctx: OrgContext, id: string, input: unknown): Promise<TestCase> {
    requireScope(ctx, "write");
    const patch = UpdateTestCaseInput.parse(input);
    const cur = await this.get(ctx, id);
    const next = { ...cur, ...patch };
    const rows = await this.db.query<Row>(
      `UPDATE test_cases SET title=$1, intent=$2, status=$3, priority=$4, tags=$5, definition=$6, updated_at=now()
       WHERE id=$7 AND org_id=$8 RETURNING *`,
      [
        next.title,
        next.intent,
        next.status,
        next.priority,
        JSON.stringify(next.tags),
        JSON.stringify(next.definition),
        id,
        ctx.orgId,
      ],
    );
    const updated = toCase(rows[0]!);
    if (
      patch.status &&
      patch.status !== cur.status &&
      (patch.status === "approved" || patch.status === "rejected")
    ) {
      await this.evidence.append(
        ctx,
        patch.status === "approved" ? "testcase.approved" : "testcase.rejected",
        id,
        {
          title: updated.title,
          definition: updated.definition,
        },
      );
    }
    return updated;
  }

  async setStatusMany(ctx: OrgContext, ids: string[], status: TestCaseStatus): Promise<TestCase[]> {
    const out: TestCase[] = [];
    for (const id of ids) out.push(await this.update(ctx, id, { status }));
    return out;
  }
}
