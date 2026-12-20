import { NotFoundError, type OrgContext, requireScope } from "../context.js";
import type { Db } from "../db/index.js";
import { CreateProjectInput, type Project } from "../domain/index.js";
import { newId } from "../ids.js";

interface Row {
  id: string;
  org_id: string;
  name: string;
  base_url: string | null;
  openapi: unknown;
  safe_mode?: boolean | null;
  created_at: string | Date;
}

const toProject = (r: Row): Project => ({
  id: r.id,
  orgId: r.org_id,
  name: r.name,
  baseUrl: r.base_url,
  openapi: r.openapi ?? null,
  safeMode: r.safe_mode === true,
  createdAt: new Date(r.created_at).toISOString(),
});

export class ProjectService {
  constructor(private readonly db: Db) {}

  async create(ctx: OrgContext, input: unknown): Promise<Project> {
    requireScope(ctx, "write");
    const data = CreateProjectInput.parse(input);
    const id = newId("prj");
    const rows = await this.db.query<Row>(
      "INSERT INTO projects (id, org_id, name, base_url, safe_mode) VALUES ($1,$2,$3,$4,$5) RETURNING *",
      [id, ctx.orgId, data.name, data.baseUrl ?? null, data.safeMode ?? false],
    );
    return toProject(rows[0]!);
  }

  async get(ctx: OrgContext, id: string): Promise<Project> {
    requireScope(ctx, "read");
    const rows = await this.db.query<Row>("SELECT * FROM projects WHERE id=$1 AND org_id=$2", [
      id,
      ctx.orgId,
    ]);
    if (!rows[0]) throw new NotFoundError("project", id);
    return toProject(rows[0]);
  }

  async list(ctx: OrgContext): Promise<Project[]> {
    requireScope(ctx, "read");
    const rows = await this.db.query<Row>("SELECT * FROM projects WHERE org_id=$1 ORDER BY created_at", [
      ctx.orgId,
    ]);
    return rows.map(toProject);
  }

  async update(
    ctx: OrgContext,
    id: string,
    patch: { baseUrl?: string | null; name?: string; safeMode?: boolean },
  ): Promise<Project> {
    requireScope(ctx, "write");
    const p = await this.get(ctx, id);
    const rows = await this.db.query<Row>(
      "UPDATE projects SET name=$1, base_url=$2, safe_mode=$3 WHERE id=$4 AND org_id=$5 RETURNING *",
      [
        patch.name ?? p.name,
        patch.baseUrl === undefined ? p.baseUrl : patch.baseUrl,
        patch.safeMode ?? p.safeMode,
        id,
        ctx.orgId,
      ],
    );
    return toProject(rows[0]!);
  }

  async setOpenApi(ctx: OrgContext, id: string, spec: unknown): Promise<Project> {
    requireScope(ctx, "write");
    await this.get(ctx, id);
    const rows = await this.db.query<Row>(
      "UPDATE projects SET openapi=$1 WHERE id=$2 AND org_id=$3 RETURNING *",
      [JSON.stringify(spec), id, ctx.orgId],
    );
    return toProject(rows[0]!);
  }
}
