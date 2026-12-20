/**
 * Redacts personal data and secrets from text or JSON before it is sent to an LLM, stored as an artifact,
 * or attached to a defect. Conservative by design: false positives are acceptable, leaks are not.
 */

const RULES: { name: string; re: RegExp; replace: (m: string) => string }[] = [
  // Authorization headers and bearer tokens
  { name: "bearer", re: /\b(Bearer)\s+[A-Za-z0-9\-._~+/]+=*/g, replace: () => "Bearer [REDACTED]" },
  // Common API key shapes (sk-..., ghp_..., xoxb-..., AKIA...)
  {
    name: "api_key",
    re: /\b(sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16})\b/g,
    replace: () => "[REDACTED_KEY]",
  },
  // JWTs
  {
    name: "jwt",
    re: /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\b/g,
    replace: () => "[REDACTED_JWT]",
  },
  { name: "email", re: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, replace: () => "[EMAIL]" },
  // IBAN: 2 letters, 2 digits, 11-30 alphanumerics (optionally spaced in groups of 4)
  {
    name: "iban",
    re: /\b[A-Z]{2}\d{2}(?:\s?[A-Z0-9]{4}){2,7}(?:\s?[A-Z0-9]{1,4})?\b/g,
    replace: (m) => `${m.slice(0, 4)}[IBAN]`,
  },
  // Card numbers (PAN): 13-19 digits with optional spaces/dashes, Luhn-checked
  {
    name: "pan",
    re: /\b(?:\d[ -]?){12,18}\d\b/g,
    replace: (m) => (luhn(m.replace(/\D/g, "")) ? `[PAN ****${m.replace(/\D/g, "").slice(-4)}]` : m),
  },
  // Phone numbers in international format
  { name: "phone", re: /\+\d{1,3}[\s-]?\(?\d{1,4}\)?(?:[\s-]?\d{2,4}){2,4}\b/g, replace: () => "[PHONE]" },
];

const SENSITIVE_KEYS =
  /^(password|passwd|secret|token|access_token|refresh_token|api[_-]?key|authorization|cookie|set-cookie|ssn|cvv|cvc|pin)$/i;

export function luhn(digits: string): boolean {
  if (digits.length < 13 || digits.length > 19) return false;
  let sum = 0;
  let dbl = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (dbl) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    dbl = !dbl;
  }
  return sum % 10 === 0;
}

export function maskText(input: string): string {
  let out = input;
  for (const r of RULES) out = out.replace(r.re, r.replace);
  return out;
}

/** Deep-masks any JSON-like value. Values under sensitive keys are fully redacted. */
export function mask<T>(value: T): T {
  return maskValue(value, 0) as T;
}

function maskValue(value: unknown, depth: number): unknown {
  if (depth > 50) return "[TRUNCATED]";
  if (typeof value === "string") return maskText(value);
  if (Array.isArray(value)) return value.map((v) => maskValue(v, depth + 1));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = SENSITIVE_KEYS.test(k) ? "[REDACTED]" : maskValue(v, depth + 1);
    }
    return out;
  }
  return value;
}
