import { createHmac, timingSafeEqual } from "node:crypto";
import { canonicalJson, sha256 } from "../canonical.js";
import type { OrgContext } from "../context.js";
import type { Db } from "../db/index.js";
import type { EvidenceKind, EvidenceRecord } from "../domain/index.js";
import { newId, nowIso } from "../ids.js";
import { mask } from "../mask.js";

const GENESIS = "0".repeat(64);

interface Row {
  id: string;
  org_id: string;
  seq: number;
  kind: string;
  subject_id: string;
  actor: string;
  payload: unknown;
  prev_hash: string;
  hash: string;
  signature: string;
  created_at: string | Date;
}

function toRecord(r: Row): EvidenceRecord {
  return {
    id: r.id,
    orgId: r.org_id,
    seq: r.seq,
    kind: r.kind as EvidenceKind,
    subjectId: r.subject_id,
    actor: r.actor,
    payload: r.payload,
    prevHash: r.prev_hash,
    hash: r.hash,
    signature: r.signature,
    createdAt: new Date(r.created_at).toISOString(),
  };
}

export interface ChainVerification {
  valid: boolean;
  count: number;
  /** First broken record, if any. */
  brokenAt: { seq: number; reason: string } | null;
  headHash: string;
}

/**
 * Append-only, hash-chained and HMAC-signed audit trail, one chain per org.
 * hash = sha256(prevHash + canonical({seq, kind, subjectId, actor, payload, createdAt}))
 */
export class EvidenceService {
  constructor(
    private readonly db: Db,
    private readonly signingKey: string,
  ) {}

  private sign(hash: string): string {
    return createHmac("sha256", this.signingKey).update(hash).digest("hex");
  }

  static contentHash(
    prevHash: string,
    r: Pick<EvidenceRecord, "seq" | "kind" | "subjectId" | "actor" | "payload" | "createdAt">,
  ): string {
    return sha256(
      prevHash +
        canonicalJson({
          seq: r.seq,
          kind: r.kind,
          subjectId: r.subjectId,
          actor: r.actor,
          payload: r.payload,
          createdAt: r.createdAt,
        }),
    );
  }

  async append(
    ctx: OrgContext,
    kind: EvidenceKind,
    subjectId: string,
    payload: unknown,
  ): Promise<EvidenceRecord> {
    return this.db.tx(async (db) => {
      // Serialize appends per org. Advisory lock works in Postgres and PGlite.
      await db.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`evidence:${ctx.orgId}`]);
      const last = await db.query<{ seq: number; hash: string }>(
        "SELECT seq, hash FROM evidence_records WHERE org_id=$1 ORDER BY seq DESC LIMIT 1",
        [ctx.orgId],
      );
      const prevHash = last[0]?.hash ?? GENESIS;
      const seq = (last[0]?.seq ?? 0) + 1;
      const createdAt = nowIso();
      const safePayload = JSON.parse(JSON.stringify(mask(payload ?? null)));
      const hash = EvidenceService.contentHash(prevHash, {
        seq,
        kind,
        subjectId,
        actor: ctx.actor,
        payload: safePayload,
        createdAt,
      });
      const rec: EvidenceRecord = {
        id: newId("evd"),
        orgId: ctx.orgId,
        seq,
        kind,
        subjectId,
        actor: ctx.actor,
        payload: safePayload,
        prevHash,
        hash,
        signature: this.sign(hash),
        createdAt,
      };
      await db.query(
        `INSERT INTO evidence_records (id, org_id, seq, kind, subject_id, actor, payload, prev_hash, hash, signature, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [
          rec.id,
          rec.orgId,
          rec.seq,
          rec.kind,
          rec.subjectId,
          rec.actor,
          JSON.stringify(rec.payload),
          rec.prevHash,
          rec.hash,
          rec.signature,
          rec.createdAt,
        ],
      );
      return rec;
    });
  }

  async list(ctx: OrgContext, opts: { subjectId?: string; limit?: number } = {}): Promise<EvidenceRecord[]> {
    const rows = opts.subjectId
      ? await this.db.query<Row>(
          "SELECT * FROM evidence_records WHERE org_id=$1 AND subject_id=$2 ORDER BY seq LIMIT $3",
          [ctx.orgId, opts.subjectId, opts.limit ?? 1000],
        )
      : await this.db.query<Row>("SELECT * FROM evidence_records WHERE org_id=$1 ORDER BY seq LIMIT $2", [
          ctx.orgId,
          opts.limit ?? 10000,
        ]);
    return rows.map(toRecord);
  }

  async verify(ctx: OrgContext): Promise<ChainVerification> {
    const rows = await this.db.query<Row>("SELECT * FROM evidence_records WHERE org_id=$1 ORDER BY seq", [
      ctx.orgId,
    ]);
    let prev = GENESIS;
    let expectedSeq = 1;
    for (const row of rows) {
      const r = toRecord(row);
      const fail = (reason: string): ChainVerification => ({
        valid: false,
        count: rows.length,
        brokenAt: { seq: r.seq, reason },
        headHash: prev,
      });
      if (r.seq !== expectedSeq) return fail(`expected seq ${expectedSeq}`);
      if (r.prevHash !== prev) return fail("prev_hash does not match previous record");
      const h = EvidenceService.contentHash(prev, r);
      if (h !== r.hash) return fail("content hash mismatch (record was altered)");
      const sig = Buffer.from(this.sign(h), "hex");
      const got = Buffer.from(r.signature, "hex");
      if (sig.length !== got.length || !timingSafeEqual(sig, got)) return fail("bad signature");
      prev = r.hash;
      expectedSeq++;
    }
    return { valid: true, count: rows.length, brokenAt: null, headHash: prev };
  }

  /**
   * Re-signs an org's chain with this server's key after a tenant moves here. Refuses unless every
   * record's hash chain is intact, so the move cannot hide tampering: hashes stay as they were.
   */
  async resignImported(orgId: string): Promise<{ count: number; headHash: string }> {
    const rows = await this.db.query<Row>("SELECT * FROM evidence_records WHERE org_id=$1 ORDER BY seq", [
      orgId,
    ]);
    let prev = GENESIS;
    let expectedSeq = 1;
    for (const row of rows) {
      const r = toRecord(row);
      if (r.seq !== expectedSeq || r.prevHash !== prev || EvidenceService.contentHash(prev, r) !== r.hash) {
        throw new Error(`imported audit trail is broken at record ${r.seq}`);
      }
      prev = r.hash;
      expectedSeq++;
    }
    await this.db.tx(async (t) => {
      for (const row of rows) {
        await t.query("UPDATE evidence_records SET signature=$1 WHERE id=$2", [this.sign(row.hash), row.id]);
      }
    });
    return { count: rows.length, headHash: prev };
  }
}
