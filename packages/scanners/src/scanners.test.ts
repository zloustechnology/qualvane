import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readPackages, scanDependencies, scanSecrets, toSarif } from "./index.js";

// Fake keys are assembled at runtime so this file itself never trips a scanner.
const awsKey = ["AKIA", "Z7Q2", "M4XK", "9PLV", "3TRB"].join("");
const ghToken = `ghp_${"aB3dE5gH7jK9mN1pQ3sT5vX7zA9cE1gI3kM5"}`;

function repo() {
  const root = mkdtempSync(join(tmpdir(), "qv-scan-"));
  mkdirSync(join(root, "src"));
  mkdirSync(join(root, "node_modules", "x"), { recursive: true });
  writeFileSync(
    join(root, "src", "config.ts"),
    `export const aws = "${awsKey}";\nconst db = "postgres://app:S3cr3tPw9x@db:5432/x";\n`, // qualvane:allow-secret
  );
  writeFileSync(
    join(root, "src", "ok.ts"),
    `const password = "changeme-please-now";\nconst t = "${ghToken}"; // qualvane:allow-secret\n`,
  );
  writeFileSync(join(root, "node_modules", "x", "i.js"), `"${awsKey}"`);
  writeFileSync(
    join(root, "package-lock.json"),
    JSON.stringify({
      packages: {
        "": {},
        "node_modules/lodash": { version: "4.17.15" },
        "node_modules/zod": { version: "4.6.7" },
      },
    }),
  );
  return root;
}

describe("security scanners", () => {
  it("finds real secrets, skips placeholders, allow-listed lines and node_modules, never stores the secret", () => {
    const f = scanSecrets(repo());
    expect(f.map((x) => `${x.file}:${x.line}:${x.ruleId}`).sort()).toEqual([
      "src/config.ts:1:aws-access-key",
      "src/config.ts:2:connection-string-password",
    ]);
    expect(JSON.stringify(f)).not.toContain(awsKey);
  });

  it("queries OSV for locked dependency versions and emits SARIF", async () => {
    const root = repo();
    expect(readPackages(root).map((p) => p.name)).toEqual(["lodash", "zod"]);
    const fake = (async (url: string, init?: RequestInit) => {
      if (url.endsWith("/querybatch")) {
        const q = JSON.parse(String(init?.body)) as { queries: { package: { name: string } }[] };
        return Response.json({
          results: q.queries.map((x) =>
            x.package.name === "lodash" ? { vulns: [{ id: "GHSA-p6mc-m468-83gw" }] } : {},
          ),
        });
      }
      return Response.json({
        id: "GHSA-p6mc-m468-83gw",
        summary: "Prototype pollution in lodash",
        aliases: ["CVE-2020-8203"],
        database_specific: { severity: "HIGH" },
      });
    }) as typeof fetch;
    const deps = await scanDependencies(root, fake);
    expect(deps).toHaveLength(1);
    expect(deps[0]).toMatchObject({ severity: "high", file: "package-lock.json" });
    const sarif = toSarif([...scanSecrets(root), ...deps]) as {
      version: string;
      runs: { results: unknown[] }[];
    };
    expect(sarif.version).toBe("2.1.0");
    expect(sarif.runs.flatMap((r) => r.results)).toHaveLength(3);
  });

  it("parses pnpm-lock.yaml", () => {
    const root = mkdtempSync(join(tmpdir(), "qv-pnpm-"));
    writeFileSync(
      join(root, "pnpm-lock.yaml"),
      "lockfileVersion: '9.0'\n\npackages:\n\n  '@hono/node-server@2.0.1':\n    resolution: {}\n\n  zod@4.6.7:\n    resolution: {}\n\nsnapshots:\n\n  zod@4.6.7: {}\n",
    );
    expect(readPackages(root).map((p) => `${p.name}@${p.version}`)).toEqual([
      "@hono/node-server@2.0.1",
      "zod@4.6.7",
    ]);
  });
});
