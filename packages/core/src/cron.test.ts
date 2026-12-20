import { describe, expect, it } from "vitest";
import { nextCronTime, parseCron } from "./cron.js";
import { createTestEnv } from "./testing.js";

const at = (s: string) => new Date(s);

describe("cron", () => {
  it("finds the next matching minute in UTC", () => {
    expect(nextCronTime("0 2 * * *", at("2026-12-20T01:30:00Z")).toISOString()).toBe(
      "2026-12-20T02:00:00.000Z",
    );
    expect(nextCronTime("0 2 * * *", at("2026-12-20T02:00:00Z")).toISOString()).toBe(
      "2026-12-21T02:00:00.000Z",
    );
    expect(nextCronTime("*/15 * * * *", at("2026-12-20T10:07:30Z")).toISOString()).toBe(
      "2026-12-20T10:15:00.000Z",
    );
    // weekdays at 06:30: Sunday 20 Dec 2026 -> Monday 21
    expect(nextCronTime("30 6 * * 1-5", at("2026-12-20T08:00:00Z")).toISOString()).toBe(
      "2026-12-21T06:30:00.000Z",
    );
    expect(nextCronTime("0 0 1 1 *", at("2026-12-20T00:00:00Z")).toISOString()).toBe(
      "2027-01-01T00:00:00.000Z",
    );
    expect(nextCronTime("0 9 29 2 *", at("2026-03-01T00:00:00Z")).toISOString()).toBe(
      "2028-02-29T09:00:00.000Z",
    );
    expect(parseCron("0 0 * * 7").weekdays.has(0)).toBe(true);
  });

  it("rejects bad expressions", () => {
    expect(() => parseCron("* * *")).toThrow(/5 fields/);
    expect(() => parseCron("61 * * * *")).toThrow(/range/);
    expect(() => parseCron("a * * * *")).toThrow(/bad cron/);
    expect(() => nextCronTime("0 0 31 2 *", new Date())).toThrow(/never/);
  });
});

describe("JobQueue", () => {
  it("claims each job once, retries with backoff, then fails", async () => {
    const env = await createTestEnv();
    const { jobs } = env.core;
    const a = await jobs.enqueue(env.ctx, { kind: "t", payload: { n: 1 }, maxAttempts: 2 });
    await jobs.enqueue(env.ctx, { kind: "t", payload: { n: 2 }, runAt: new Date(Date.now() + 3600_000) });
    const claimed = await jobs.claim("w1");
    expect(claimed?.id).toBe(a.id);
    expect(claimed?.attempts).toBe(1);
    expect(await jobs.claim("w2")).toBeNull(); // running, and the other is not due
    expect(await jobs.fail(claimed!, "boom")).toBe("queued");
    expect((await jobs.get(env.ctx, a.id)).runAt > new Date().toISOString()).toBe(true);
    await env.core.db.query("UPDATE jobs SET run_at=now() WHERE id=$1", [a.id]);
    const again = (await jobs.claim("w1"))!;
    expect(again.attempts).toBe(2);
    expect(await jobs.fail(again, "boom")).toBe("failed");
    expect((await jobs.get(env.ctx, a.id)).error).toBe("boom");
    // kinds filter and stale reclaim
    const b = await jobs.enqueue(env.ctx, { kind: "other", payload: null });
    expect(await jobs.claim("w1", { kinds: ["t"] })).toBeNull();
    expect((await jobs.claim("w1", { kinds: ["other"] }))?.id).toBe(b.id);
    expect((await jobs.claim("w3", { staleAfterMs: -1000 }))?.id).toBe(b.id);
    await jobs.complete(b.id, { ok: true });
    expect((await jobs.get(env.ctx, b.id)).result).toEqual({ ok: true });
    await env.close();
  });
});
