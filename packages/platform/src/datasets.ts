import {
  DataSetSpec,
  NotFoundError,
  newId,
  type OrgContext,
  requireScope,
  ValidationError,
} from "@qualvane/core";
import { checkBankDataSet, ENTITIES, generateBankDataSet, generateTestData } from "@qualvane/mock";
import type { Platform } from "./platform.js";

export interface DataSet {
  id: string;
  projectId: string;
  name: string;
  spec: DataSetSpec;
  /** collection name -> records */
  data: Record<string, unknown[]>;
  counts: Record<string, number>;
  createdAt: string;
}

interface Row {
  id: string;
  project_id: string;
  name: string;
  spec: DataSetSpec;
  data: Record<string, unknown[]>;
  created_at: Date | string;
}
const toDataSet = (r: Row): DataSet => ({
  id: r.id,
  projectId: r.project_id,
  name: r.name,
  spec: r.spec,
  data: r.data,
  counts: Object.fromEntries(Object.entries(r.data).map(([k, v]) => [k, v.length])),
  createdAt: new Date(r.created_at).toISOString(),
});

/** Named, reproducible synthetic data sets per project (spec + seed), served by mocks or used in tests. */
export class DataSets {
  constructor(private readonly platform: Platform) {}

  async create(ctx: OrgContext, projectId: string, input: { name: string; spec: unknown }): Promise<DataSet> {
    requireScope(ctx, "write");
    await this.platform.core.projects.get(ctx, projectId);
    const spec = DataSetSpec.parse(input.spec);
    let data: Record<string, unknown[]>;
    if (spec.kind === "bank") {
      const d = generateBankDataSet(spec);
      const problems = checkBankDataSet(d);
      if (problems.length)
        throw new ValidationError(`generated data failed its checks: ${problems.slice(0, 3).join("; ")}`);
      data = { customers: d.customers, accounts: d.accounts, transactions: d.transactions };
    } else {
      if (!ENTITIES[spec.entity]) throw new ValidationError(`unknown entity ${spec.entity}`);
      data = {
        [spec.collection ?? `${spec.entity}s`]: generateTestData({
          entity: spec.entity,
          count: spec.count,
          ...(spec.seed !== undefined ? { seed: spec.seed } : {}),
          ...(spec.overrides ? { overrides: spec.overrides } : {}),
        }),
      };
    }
    const rows = await this.platform.core.db.query<Row>(
      `INSERT INTO data_sets (id, org_id, project_id, name, spec, data) VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (project_id, name) DO UPDATE SET spec=EXCLUDED.spec, data=EXCLUDED.data, created_at=now()
       RETURNING *`,
      [newId("ds"), ctx.orgId, projectId, input.name, JSON.stringify(spec), JSON.stringify(data)],
    );
    const ds = toDataSet(rows[0]!);
    await this.platform.core.evidence.append(ctx, "ai.decision", ds.id, {
      decision: "dataset.created",
      projectId,
      name: ds.name,
      spec,
      counts: ds.counts,
      synthetic: true,
    });
    return ds;
  }

  async list(ctx: OrgContext, projectId: string): Promise<Omit<DataSet, "data">[]> {
    requireScope(ctx, "read");
    const rows = await this.platform.core.db.query<Row>(
      "SELECT * FROM data_sets WHERE org_id=$1 AND project_id=$2 ORDER BY name",
      [ctx.orgId, projectId],
    );
    return rows.map(toDataSet).map(({ data: _d, ...rest }) => rest);
  }

  async get(ctx: OrgContext, idOrName: string, projectId?: string): Promise<DataSet> {
    requireScope(ctx, "read");
    const rows = await this.platform.core.db.query<Row>(
      "SELECT * FROM data_sets WHERE org_id=$1 AND (id=$2 OR (name=$2 AND project_id=$3)) LIMIT 1",
      [ctx.orgId, idOrName, projectId ?? ""],
    );
    if (!rows[0]) throw new NotFoundError("data set", idOrName);
    return toDataSet(rows[0]);
  }
}
