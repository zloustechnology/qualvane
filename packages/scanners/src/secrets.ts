import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { sha256 } from "@qualvane/core";
import type { Finding, FindingSeverity } from "./types.js";

interface Rule {
  id: string;
  title: string;
  severity: FindingSeverity;
  re: RegExp;
}

/** High-signal rules only: a noisy secret scanner gets switched off. */
export const SECRET_RULES: Rule[] = [
  {
    id: "private-key",
    title: "Private key",
    severity: "critical",
    re: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----/,
  },
  {
    id: "aws-access-key",
    title: "AWS access key id",
    severity: "critical",
    re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
  },
  {
    id: "github-token",
    title: "GitHub token",
    severity: "critical",
    re: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{60,})\b/,
  },
  {
    id: "anthropic-key",
    title: "Anthropic API key",
    severity: "critical",
    re: /\bsk-ant-[A-Za-z0-9_-]{20,}/,
  },
  {
    id: "openai-key",
    title: "OpenAI API key",
    severity: "critical",
    re: /\bsk-(?:proj-)?[A-Za-z0-9]{32,}\b/,
  },
  {
    id: "stripe-live-key",
    title: "Stripe live secret key",
    severity: "critical",
    re: /\b[rs]k_live_[0-9A-Za-z]{20,}\b/,
  },
  { id: "slack-token", title: "Slack token", severity: "high", re: /\bxox[abposr]-[0-9A-Za-z-]{10,}\b/ },
  { id: "google-api-key", title: "Google API key", severity: "high", re: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  {
    id: "connection-string-password",
    title: "Password in a connection string",
    severity: "high",
    re: /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqp):\/\/[^:\s/"']+:([^@\s"'$<{]{6,})@/,
  },
  {
    id: "hardcoded-password",
    title: "Hard-coded password",
    severity: "medium",
    re: /\b(?:password|passwd|secret|api[_-]?key|token)\b\s*[:=]\s*["']([^"'\s$<{]{12,})["']/i,
  },
];

const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  ".next",
  "coverage",
  ".data",
  "vendor",
  "out",
]);
const SKIP_FILE =
  /\.(png|jpe?g|gif|ico|pdf|zip|gz|tgz|woff2?|ttf|mp4|lock|bundle|wasm|svg)$|(^|\/)(pnpm-lock\.yaml|package-lock\.json|yarn\.lock)$/i;
const ALLOW_MARKER = /qualvane:allow-secret|gitleaks:allow/;
const PLACEHOLDER = /^(x+|\*+|changeme|example|dummy|test|your[_-]|<|\$\{)/i;

/** Shannon entropy in bits per char; real secrets are high, words and placeholders are low. */
export function entropy(s: string): number {
  const counts = new Map<string, number>();
  for (const ch of s) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let h = 0;
  for (const n of counts.values()) {
    const p = n / s.length;
    h -= p * Math.log2(p);
  }
  return h;
}

export function redact(s: string): string {
  return s.length <= 8 ? "****" : `${s.slice(0, 4)}…${"*".repeat(4)}(${s.length} chars)`;
}

export function scanText(text: string, file: string): Finding[] {
  const out: Finding[] = [];
  const lines = text.split(/\r?\n/);
  lines.forEach((line, i) => {
    if (line.length > 2000 || ALLOW_MARKER.test(line)) return;
    for (const r of SECRET_RULES) {
      const m = r.re.exec(line);
      if (!m) continue;
      const secret = m[1] ?? m[0];
      if (r.severity === "medium" && (PLACEHOLDER.test(secret) || entropy(secret) < 3.2)) continue;
      if (r.id === "connection-string-password" && PLACEHOLDER.test(secret)) continue;
      out.push({
        tool: "secrets",
        ruleId: r.id,
        severity: r.severity,
        title: `${r.title} in ${file}`,
        file,
        line: i + 1,
        fingerprint: sha256(`${file}:${r.id}:${sha256(secret)}`).slice(0, 24),
        detail: redact(secret),
        help: "Remove it from the code, rotate it now (it is in history), and load it from a secret store or env var.",
      });
    }
  });
  return out;
}

/** Walks a working tree and scans text files. Test fixtures still count: a real key in a test is still leaked. */
export function scanSecrets(root: string, opts: { maxFiles?: number; maxBytes?: number } = {}): Finding[] {
  const out: Finding[] = [];
  let files = 0;
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      const st = statSync(p, { throwIfNoEntry: false });
      if (!st) continue;
      if (st.isDirectory()) {
        if (!SKIP_DIRS.has(name)) walk(p);
        continue;
      }
      const rel = relative(root, p).split("\\").join("/");
      if (!st.isFile() || SKIP_FILE.test(rel) || st.size > (opts.maxBytes ?? 1_000_000)) continue;
      if (++files > (opts.maxFiles ?? 20_000)) return;
      const buf = readFileSync(p);
      if (buf.subarray(0, 8000).includes(0)) continue; // binary
      out.push(...scanText(buf.toString("utf8"), rel));
    }
  };
  walk(root);
  return out;
}
