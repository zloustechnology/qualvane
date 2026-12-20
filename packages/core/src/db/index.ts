import { mkdirSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import pg from "pg";
import { MIGRATIONS } from "./schema.sql.js";

/** Minimal database interface shared by PGlite (dev/tests) and node-postgres (prod). */
export interface Db {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  exec(sql: string): Promise<void>;
  /** Runs fn inside a transaction. Nested calls reuse the outer transaction. */
  tx<T>(fn: (db: Db) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

class PgliteDb implements Db {
  constructor(
    private readonly pg: PGlite | { query: PGlite["query"]; exec: PGlite["exec"] },
    private readonly inTx = false,
  ) {}
  async query<T>(sql: string, params: unknown[] = []): Promise<T[]> {
    const res = await this.pg.query<T>(sql, params as unknown[]);
    return res.rows;
  }
  async exec(sql: string): Promise<void> {
    await this.pg.exec(sql);
  }
  async tx<T>(fn: (db: Db) => Promise<T>): Promise<T> {
    if (this.inTx || !(this.pg instanceof PGlite)) return fn(this);
    return this.pg.transaction(async (t) => fn(new PgliteDb(t, true)));
  }
  async close(): Promise<void> {
    if (this.pg instanceof PGlite) await this.pg.close();
  }
}

class NodePgDb implements Db {
  constructor(
    private readonly client: pg.Pool | pg.PoolClient,
    private readonly inTx = false,
  ) {}
  async query<T>(sql: string, params: unknown[] = []): Promise<T[]> {
    const res = await this.client.query(sql, params);
    return res.rows as T[];
  }
  async exec(sql: string): Promise<void> {
    await this.client.query(sql);
  }
  async tx<T>(fn: (db: Db) => Promise<T>): Promise<T> {
    if (this.inTx) return fn(this);
    const pool = this.client as pg.Pool;
    const conn = await pool.connect();
    try {
      await conn.query("BEGIN");
      const out = await fn(new NodePgDb(conn, true));
      await conn.query("COMMIT");
      return out;
    } catch (e) {
      await conn.query("ROLLBACK");
      throw e;
    } finally {
      conn.release();
    }
  }
  async close(): Promise<void> {
    if (!this.inTx) await (this.client as pg.Pool).end();
  }
}

export interface OpenDbOptions {
  /** postgres:// URL. When absent, an embedded PGlite database is used. */
  url?: string | undefined;
  /** PGlite data directory. Omit for in-memory. */
  dataDir?: string | undefined;
  /** PEM CA bundle to verify the Postgres server certificate (e.g. the AWS RDS bundle). Enables TLS. */
  ca?: string | undefined;
}

export async function openDb(opts: OpenDbOptions = {}): Promise<Db> {
  let db: Db;
  if (opts.url) {
    db = new NodePgDb(
      new pg.Pool({
        connectionString: opts.url,
        ...(opts.ca ? { ssl: { ca: opts.ca, rejectUnauthorized: true } } : {}),
      }),
    );
  } else {
    if (opts.dataDir) mkdirSync(opts.dataDir, { recursive: true });
    const lite = new PGlite(opts.dataDir);
    await lite.waitReady;
    db = new PgliteDb(lite);
  }
  await migrate(db);
  return db;
}

/** Lock id that serialises migrations when several processes (web, workers) start at once. */
const MIGRATION_LOCK = 7_244_213;

export async function migrate(db: Db): Promise<void> {
  // One transaction holding an advisory lock: a second process waits, then sees the work done.
  await db.tx(async (t) => {
    await t.query("SELECT pg_advisory_xact_lock($1)", [MIGRATION_LOCK]);
    await t.exec(
      "CREATE TABLE IF NOT EXISTS schema_migrations (id TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())",
    );
    const done = new Set(
      (await t.query<{ id: string }>("SELECT id FROM schema_migrations")).map((r) => r.id),
    );
    for (const m of MIGRATIONS) {
      if (done.has(m.id)) continue;
      await t.exec(m.sql);
      await t.query("INSERT INTO schema_migrations (id) VALUES ($1)", [m.id]);
    }
  });
}
