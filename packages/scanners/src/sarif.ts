import { BRAND } from "@qualvane/core";
import type { Finding } from "./types.js";

const LEVEL = { critical: "error", high: "error", medium: "warning", low: "note" } as const;

/** SARIF 2.1.0, readable by GitHub code scanning and most security tools. */
export function toSarif(findings: Finding[]): unknown {
  const byTool = new Map<string, Finding[]>();
  for (const f of findings) byTool.set(f.tool, [...(byTool.get(f.tool) ?? []), f]);
  if (byTool.size === 0) byTool.set("secrets", []);
  return {
    $schema: "https://json.schemastore.org/sarif-2.1.0.json",
    version: "2.1.0",
    runs: [...byTool.entries()].map(([tool, fs]) => ({
      tool: {
        driver: {
          name: `${BRAND.name} ${tool}`,
          rules: [...new Map(fs.map((f) => [f.ruleId, f])).values()].map((f) => ({
            id: f.ruleId,
            shortDescription: { text: f.title.split(" in ")[0] },
            ...(f.help ? { help: { text: f.help } } : {}),
          })),
        },
      },
      results: fs.map((f) => ({
        ruleId: f.ruleId,
        level: LEVEL[f.severity],
        message: { text: `${f.title} (${f.detail})` },
        partialFingerprints: { primary: f.fingerprint },
        locations: [
          {
            physicalLocation: {
              artifactLocation: { uri: f.file },
              ...(f.line ? { region: { startLine: f.line } } : {}),
            },
          },
        ],
      })),
    })),
  };
}
