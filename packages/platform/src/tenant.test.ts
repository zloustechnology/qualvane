import { createOfflineLLM } from "@qualvane/agents";
import type { OrgContext } from "@qualvane/core";
import { demoBankOpenApi } from "@qualvane/demo-bank";
import { describe, expect, it } from "vitest";
import { Platform } from "./platform.js";
import { decryptBundle, encryptBundle, purgeTenant } from "./tenant.js";

const PW = "a long enough password";

describe("moving a tenant from a shared host to a private host", () => {
  it("exports, imports with new keys, keeps the audit trail and secrets, then purges the source", async () => {
    const shared = await Platform.create({
      evidenceSigningKey: "shared-evidence",
      secretsKey: "shared-secrets",
      llm: createOfflineLLM(),
    });
    const priv = await Platform.create({
      evidenceSigningKey: "private-evidence",
      secretsKey: "private-secrets",
      llm: createOfflineLLM(),
    });
    try {
      const acme = await shared.core.orgs.createOrg("Acme Bank");
      const other = await shared.core.orgs.createOrg("Other Corp");
      const ctx: OrgContext = { orgId: acme.id, actor: "user:x", scopes: ["admin"] };
      await shared.core.users.create(ctx, {
        email: "dana@acme.test",
        name: "Dana",
        password: PW,
        role: "owner",
      });
      const p = await shared.createProject(ctx, {
        name: "Bank",
        openapi: demoBankOpenApi,
        baseUrl: "https://staging.acme.test",
      });
      const cases = await shared.generateTestCases(ctx, p.id);
      await shared.core.testCases.setStatusMany(
        ctx,
        cases.map((c) => c.id),
        "approved",
      );
      await shared.schedules.create(ctx, p.id, {
        name: "Nightly",
        cron: "0 2 * * *",
        authHeader: "Bearer staging-token",
      });
      await shared.core.orgs.setIpAllowlist(acme.id, ["203.0.113.0/24"]);
      await shared.core.projects.create(
        { orgId: other.id, actor: "user:y", scopes: ["admin"] },
        { name: "Not Acme" },
      );

      const bundle = await shared.exportTenant(acme.id);
      expect(bundle.tables.projects!.map((r) => r.name)).toEqual(["Bank"]); // nothing from other tenants
      const file = encryptBundle(bundle, "correct horse battery staple");
      expect(file.toString("utf8")).not.toContain("staging-token");
      expect(file.toString("utf8")).not.toContain("dana@acme.test");
      expect(() => decryptBundle(file, "wrong passphrase!!")).toThrow(/passphrase/);

      const result = await priv.importTenant(decryptBundle(file, "correct horse battery staple"));
      expect(result.counts.test_cases).toBe(cases.length);
      expect((await priv.core.evidence.verify(ctx)).valid).toBe(true); // re-signed with the private key
      const kinds = (await priv.core.evidence.list(ctx)).map((e) => e.kind);
      expect(kinds.at(-1)).toBe("tenant.imported");
      // people keep their passwords, secrets are re-sealed with the private host's key
      expect(await priv.core.users.verifyPassword("dana@acme.test", PW)).not.toBeNull();
      const [sch] = await priv.schedules.list(ctx);
      expect(sch!.hasAuth).toBe(true);
      const job = await priv.schedules.runNow(ctx, sch!.id);
      expect(job.payload).toMatchObject({ projectId: p.id });
      expect(await priv.core.orgs.getIpAllowlist(acme.id)).toEqual(["203.0.113.0/24"]);
      await expect(priv.importTenant(bundle)).rejects.toThrow(/already exists/);

      // a tampered bundle is refused
      const third = await Platform.create({ evidenceSigningKey: "third", llm: createOfflineLLM() });
      const tampered = structuredClone(bundle);
      (tampered.tables.evidence_records![0] as { actor: string }).actor = "someone-else";
      await expect(third.importTenant(tampered)).rejects.toThrow(/broken/);
      await third.close();

      await purgeTenant(shared.core.db, acme.id);
      expect(await shared.core.db.query("SELECT 1 FROM orgs WHERE id=$1", [acme.id])).toHaveLength(0);
      expect(
        await shared.core.projects.list({ orgId: other.id, actor: "user:y", scopes: ["admin"] }),
      ).toHaveLength(1);
    } finally {
      await shared.close();
      await priv.close();
    }
  });
});
