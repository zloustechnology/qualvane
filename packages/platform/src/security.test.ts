import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createOfflineLLM } from "@qualvane/agents";
import type { OrgContext } from "@qualvane/core";
import { describe, expect, it } from "vitest";
import { Platform } from "./platform.js";

const key = ["AKIA", "Z7Q2", "M4XK", "9PLV", "3TRB"].join("");

describe("security scans", () => {
  it("stores findings, counts new ones, records evidence, and confines API scans to the scan root", async () => {
    const platform = await Platform.create({ evidenceSigningKey: "k", llm: createOfflineLLM() });
    try {
      const org = await platform.core.orgs.createOrg("Acme");
      const ctx: OrgContext = { orgId: org.id, actor: "user:x", scopes: ["admin"] };
      const p = await platform.createProject(ctx, { name: "App" });
      const root = mkdtempSync(join(tmpdir(), "qv-sec-"));
      mkdirSync(join(root, "repo"));
      writeFileSync(join(root, "repo", "a.ts"), `const k = "${key}"; // fixture\n`);

      const s1 = await platform.security.scan(ctx, p.id, { path: join(root, "repo"), dependencies: false });
      expect(s1.summary).toMatchObject({ total: 1, newSinceLast: 1, dependencyCheck: "skipped" });
      expect(s1.summary.bySeverity.critical).toBe(1);
      const s2 = await platform.security.scan(ctx, p.id, { path: join(root, "repo"), dependencies: false });
      expect(s2.summary.newSinceLast).toBe(0);
      expect((await platform.security.list(ctx, p.id)).map((s) => s.id)).toEqual([s2.id, s1.id]);
      expect(JSON.stringify(await platform.security.sarif(ctx, s1.id))).toContain("aws-access-key");
      expect((await platform.core.evidence.verify(ctx)).valid).toBe(true);

      await expect(platform.security.scan(ctx, p.id, { path: root }, { allowedRoot: null })).rejects.toThrow(
        /disabled/,
      );
      await expect(
        platform.security.scan(ctx, p.id, { path: tmpdir() }, { allowedRoot: join(root, "repo") }),
      ).rejects.toThrow(/inside/);
      await expect(
        platform.security.scan(
          ctx,
          p.id,
          { path: join(root, "repo"), dependencies: false },
          { allowedRoot: root },
        ),
      ).resolves.toBeTruthy();
    } finally {
      await platform.close();
    }
  });
});
