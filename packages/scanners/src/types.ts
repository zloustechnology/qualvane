export type FindingSeverity = "critical" | "high" | "medium" | "low";

export interface Finding {
  tool: "secrets" | "dependencies" | "app";
  ruleId: string;
  severity: FindingSeverity;
  title: string;
  /** Path relative to the scanned root. */
  file: string;
  line?: number;
  /** Stable id for dedupe and suppression (never contains the secret). */
  fingerprint: string;
  /** Redacted snippet or package@version. */
  detail: string;
  help?: string;
}

export type Fetch = typeof fetch;
