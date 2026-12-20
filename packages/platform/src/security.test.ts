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

describe("security checks of the running app", () => {
  it("finds broken object-level authorization and error leaks, and clears them after the fix", async () => {
    const { DEMO_TOKEN, DEMO_TOKEN_OTHER, demoBankOpenApi, startDemoBank } = await import(
      "@qualvane/demo-bank"
    );
    const platform = await Platform.create({ evidenceSigningKey: "k", llm: createOfflineLLM() });
    const bank = await startDemoBank({ bugs: { idor: true, leakyErrors: true } });
    try {
      const org = await platform.core.orgs.createOrg("Acme");
      const ctx: OrgContext = { orgId: org.id, actor: "user:x", scopes: ["admin"] };
      const p = await platform.createProject(ctx, {
        name: "Bank",
        baseUrl: bank.url,
        openapi: demoBankOpenApi,
      });
      const input = {
        authHeader: `Bearer ${DEMO_TOKEN}`,
        otherAuthHeader: `Bearer ${DEMO_TOKEN_OTHER}`,
        pages: ["/app/login"],
      };
      const s = await platform.security.scanApp(ctx, p.id, input);
      const rules = s.findings.map((f) => f.ruleId);
      expect(s.findings[0]).toMatchObject({
        ruleId: "broken-object-authorization",
        severity: "critical",
        file: "GET /accounts/{id}",
      });
      expect(rules).toEqual(
        expect.arrayContaining([
          "malformed-input",
          "missing-x-content-type-options",
          "clickjacking",
          "missing-content-security-policy",
        ]),
      );
      expect(rules).not.toContain("missing-authentication");
      expect(JSON.stringify(s.findings)).not.toContain(DEMO_TOKEN);

      bank.bugs.idor = false;
      bank.bugs.leakyErrors = false;
      const after = await platform.security.scanApp(ctx, p.id, input);
      expect(after.findings.map((f) => f.ruleId)).not.toContain("broken-object-authorization");
      expect(after.findings.map((f) => f.ruleId)).not.toContain("malformed-input");
      expect(after.summary.newSinceLast).toBe(0);
    } finally {
      await bank.close();
      await platform.close();
    }
  });

  it("flags operations that work without authentication", async () => {
    const { checkRunningApp } = await import("@qualvane/scanners");
    const open = (async () =>
      new Response("[]", { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch;
    const f = await checkRunningApp({
      baseUrl: "http://app.test",
      operations: [{ method: "GET", path: "/payments", requiresAuth: true, hasBody: false }],
      fetch: open,
    });
    expect(f.find((x) => x.ruleId === "missing-authentication")).toMatchObject({
      severity: "critical",
      file: "GET /payments",
    });
  });
});
