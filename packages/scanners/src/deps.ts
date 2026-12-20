import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { sha256 } from "@qualvane/core";
import type { Fetch, Finding, FindingSeverity } from "./types.js";

export interface Pkg {
  ecosystem: "npm" | "PyPI";
  name: string;
  version: string;
  file: string;
}

/** Reads exact versions from lockfiles: package-lock.json (v2/v3), pnpm-lock.yaml, requirements.txt pins. */
export function readPackages(root: string): Pkg[] {
  const out: Pkg[] = [];
  const npmLock = join(root, "package-lock.json");
  if (existsSync(npmLock)) {
    const j = JSON.parse(readFileSync(npmLock, "utf8")) as {
      packages?: Record<string, { version?: string }>;
    };
    for (const [path, v] of Object.entries(j.packages ?? {})) {
      if (!path || !v.version) continue;
      const name = path.slice(path.lastIndexOf("node_modules/") + "node_modules/".length);
      out.push({ ecosystem: "npm", name, version: v.version, file: "package-lock.json" });
    }
  }
  const pnpmLock = join(root, "pnpm-lock.yaml");
  if (existsSync(pnpmLock)) {
    const text = readFileSync(pnpmLock, "utf8");
    const section = text.split(/^packages:\s*$/m)[1]?.split(/^\S/m)[0] ?? "";
    for (const m of section.matchAll(/^ {2}'?(@?[^@\s'][^@\s']*)@([0-9][^(':\s]*)/gm)) {
      out.push({ ecosystem: "npm", name: m[1]!, version: m[2]!, file: "pnpm-lock.yaml" });
    }
  }
  const req = join(root, "requirements.txt");
  if (existsSync(req)) {
    for (const m of readFileSync(req, "utf8").matchAll(/^\s*([A-Za-z0-9_.-]+)\s*==\s*([^\s;#]+)/gm)) {
      out.push({ ecosystem: "PyPI", name: m[1]!, version: m[2]!, file: "requirements.txt" });
    }
  }
  const seen = new Set<string>();
  return out.filter((p) => {
    const k = `${p.ecosystem}:${p.name}@${p.version}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

interface OsvVuln {
  id: string;
  summary?: string;
  aliases?: string[];
  database_specific?: { severity?: string };
}

const OSV = "https://api.osv.dev/v1";

function severityOf(v: OsvVuln): FindingSeverity {
  const s = (v.database_specific?.severity ?? "").toUpperCase();
  if (s === "CRITICAL") return "critical";
  if (s === "HIGH") return "high";
  if (s === "LOW") return "low";
  return "medium";
}

/** Looks up known vulnerabilities in OSV.dev (the database behind OSV-Scanner). */
export async function scanDependencies(root: string, f: Fetch = fetch): Promise<Finding[]> {
  const pkgs = readPackages(root);
  const out: Finding[] = [];
  const details = new Map<string, OsvVuln>();
  for (let i = 0; i < pkgs.length; i += 500) {
    const batch = pkgs.slice(i, i + 500);
    const res = await f(`${OSV}/querybatch`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        queries: batch.map((p) => ({
          package: { ecosystem: p.ecosystem, name: p.name },
          version: p.version,
        })),
      }),
    });
    if (!res.ok) throw new Error(`OSV query failed: HTTP ${res.status}`);
    const j = (await res.json()) as { results: { vulns?: { id: string }[] }[] };
    for (const [k, r] of j.results.entries()) {
      const p = batch[k]!;
      for (const { id } of r.vulns ?? []) {
        if (!details.has(id)) {
          const d = await f(`${OSV}/vulns/${encodeURIComponent(id)}`);
          details.set(id, d.ok ? ((await d.json()) as OsvVuln) : { id });
        }
        const v = details.get(id)!;
        out.push({
          tool: "dependencies",
          ruleId: id,
          severity: severityOf(v),
          title: `${p.name}@${p.version}: ${v.summary ?? id}`,
          file: p.file,
          fingerprint: sha256(`${p.ecosystem}:${p.name}@${p.version}:${id}`).slice(0, 24),
          detail: `${p.ecosystem} ${p.name}@${p.version}${v.aliases?.length ? ` (${v.aliases.join(", ")})` : ""}`,
          help: `See https://osv.dev/vulnerability/${id} and upgrade to a fixed version.`,
        });
      }
    }
  }
  return out;
}
