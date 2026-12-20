import { sha256 } from "@qualvane/core";
import type { Fetch, Finding, FindingSeverity } from "./types.js";

/** What the checker needs to know about one API operation (from the OpenAPI spec). */
export interface AppOperation {
  method: string;
  path: string;
  requiresAuth: boolean;
  hasBody: boolean;
}

export interface AppCheckOptions {
  baseUrl: string;
  operations: AppOperation[];
  /** Authorization header of test user A. */
  authHeader?: string;
  /** Authorization header of a second test user B, enables object-level access checks. */
  otherAuthHeader?: string;
  /** Extra pages to check passively (HTML), e.g. ["/", "/login"]. */
  pages?: string[];
  fetch?: Fetch;
  timeoutMs?: number;
}

const EVIL_ORIGIN = "https://evil-origin.example";
const LEAK =
  /(\bat [\w$.<>]+ \(|Traceback \(most recent call last\)|\.(java|py|js|ts|rb|php|cs):\d+|SQLException|ORA-\d{5}|psql:|SequelizeDatabaseError|node_modules\/|System\.\w+Exception|Microsoft\.AspNetCore)/;

function f(
  ruleId: string,
  severity: FindingSeverity,
  title: string,
  where: string,
  detail: string,
  help: string,
): Finding {
  return {
    tool: "app",
    ruleId,
    severity,
    title,
    file: where,
    fingerprint: sha256(`app:${ruleId}:${where}`).slice(0, 24),
    detail,
    help,
  };
}

/** Fills {param} with a harmless placeholder for probing endpoints that need a path parameter. */
function concrete(path: string, id = "probe-1"): string {
  return path.replace(/\{[^}]+\}/g, encodeURIComponent(id));
}

/**
 * Safe checks of a running app: passive header/cookie/CORS checks, error leakage on one malformed request,
 * authentication on every operation, and object-level access with two test users. No attack payloads, no
 * fuzzing, no writes with valid data. Use only on systems you are allowed to test.
 */
export async function checkRunningApp(o: AppCheckOptions): Promise<Finding[]> {
  const fx = o.fetch ?? fetch;
  const base = o.baseUrl.endsWith("/") ? o.baseUrl : `${o.baseUrl}/`;
  const https = base.startsWith("https://");
  const out: Finding[] = [];
  const req = (path: string, init: RequestInit = {}) =>
    fx(new URL(path.replace(/^\//, ""), base), {
      ...init,
      redirect: "manual",
      signal: AbortSignal.timeout(o.timeoutMs ?? 10_000),
    });
  const auth = (h?: string): Record<string, string> => (h ? { authorization: h } : {});

  // 1. Passive checks on pages and one representative API response.
  const firstGet = o.operations.find((op) => op.method === "GET" && !op.path.includes("{"));
  const targets = [...(o.pages ?? []), ...(firstGet ? [firstGet.path] : [])];
  const seenHeaders = new Set<string>();
  for (const path of targets) {
    const isApi = path === firstGet?.path;
    const res = await req(path, {
      headers: { ...(isApi ? auth(o.authHeader) : {}), origin: EVIL_ORIGIN },
    }).catch(() => null);
    if (!res) continue;
    const body = await res.text();
    const h = res.headers;
    const isHtml = (h.get("content-type") ?? "").includes("text/html");
    const miss = (name: string, sev: FindingSeverity, help: string, cond = true) => {
      if (!cond || h.get(name) || seenHeaders.has(`${name}:${isHtml}`)) return;
      seenHeaders.add(`${name}:${isHtml}`);
      out.push(
        f(
          `missing-${name}`,
          sev,
          `Missing ${name} header`,
          path,
          `${res.status} ${isHtml ? "HTML" : "API"} response`,
          help,
        ),
      );
    };
    miss("x-content-type-options", "low", "Send X-Content-Type-Options: nosniff on every response.");
    miss(
      "strict-transport-security",
      "medium",
      "Send Strict-Transport-Security (HSTS) on HTTPS responses.",
      https,
    );
    if (isHtml) {
      miss(
        "content-security-policy",
        "medium",
        "Send a Content-Security-Policy to limit script sources (reduces XSS impact).",
      );
      if (!h.get("x-frame-options") && !/frame-ancestors/.test(h.get("content-security-policy") ?? "")) {
        out.push(
          f(
            "clickjacking",
            "medium",
            "Page can be framed by other sites (clickjacking)",
            path,
            "no X-Frame-Options or CSP frame-ancestors",
            "Send X-Frame-Options: DENY or CSP frame-ancestors 'none'.",
          ),
        );
      }
      miss("referrer-policy", "low", "Send Referrer-Policy: strict-origin-when-cross-origin (or stricter).");
    }
    const server = `${h.get("server") ?? ""} ${h.get("x-powered-by") ?? ""}`.trim();
    if (/\d+\.\d+/.test(server)) {
      out.push(
        f(
          "version-disclosure",
          "low",
          "Server software version disclosed",
          path,
          server,
          "Remove version numbers from Server / X-Powered-By headers.",
        ),
      );
    }
    const acao = h.get("access-control-allow-origin");
    if (acao === EVIL_ORIGIN || (acao === "*" && h.get("access-control-allow-credentials") === "true")) {
      out.push(
        f(
          "cors-any-origin",
          h.get("access-control-allow-credentials") === "true" ? "high" : "medium",
          "CORS allows any website to read responses",
          path,
          `Access-Control-Allow-Origin: ${acao}${h.get("access-control-allow-credentials") === "true" ? " with credentials" : ""}`,
          "Allow only your own front-end origins; never reflect the Origin header.",
        ),
      );
    }
    const cookies = typeof h.getSetCookie === "function" ? h.getSetCookie() : [];
    for (const c of cookies) {
      const name = c.split("=")[0]!.trim();
      const lower = c.toLowerCase();
      const problems = [
        !lower.includes("httponly") && /sess|auth|token|sid|jwt/i.test(name) ? "HttpOnly" : null,
        https && !lower.includes("secure") ? "Secure" : null,
        !lower.includes("samesite") ? "SameSite" : null,
      ].filter(Boolean);
      if (problems.length) {
        out.push(
          f(
            `cookie-flags-${name}`,
            problems.includes("HttpOnly") ? "medium" : "low",
            `Cookie "${name}" is missing ${problems.join(", ")}`,
            path,
            problems.join(", "),
            "Set session cookies with HttpOnly; Secure; SameSite=Lax (or Strict).",
          ),
        );
      }
    }
    if (LEAK.test(body)) {
      out.push(
        f(
          "error-leak",
          "medium",
          "Response shows internal error details",
          path,
          body.slice(0, 80).replace(/\s+/g, " "),
          "Return a generic error and log details server-side.",
        ),
      );
    }
  }

  // 2. Error leakage on one malformed request per body-taking operation (first 5).
  for (const op of o.operations.filter((x) => x.hasBody).slice(0, 5)) {
    const path = concrete(op.path);
    const res = await req(path, {
      method: op.method,
      headers: { ...auth(o.authHeader), "content-type": "application/json" },
      body: '{"malformed": ',
    }).catch(() => null);
    if (!res) continue;
    const body = await res.text();
    if (res.status >= 500 || LEAK.test(body)) {
      out.push(
        f(
          "malformed-input",
          LEAK.test(body) ? "medium" : "low",
          LEAK.test(body)
            ? "Malformed input returns internal error details"
            : "Malformed input causes a server error",
          `${op.method} ${op.path}`,
          `HTTP ${res.status}: ${body.slice(0, 80).replace(/\s+/g, " ")}`,
          "Validate input and answer 400 with a generic message; never return stack traces.",
        ),
      );
    }
  }

  // 3. Authentication on every operation that should require it.
  for (const op of o.operations.filter((x) => x.requiresAuth)) {
    const path = concrete(op.path);
    const res = await req(path, {
      method: op.method,
      ...(op.hasBody ? { headers: { "content-type": "application/json" }, body: "{}" } : {}),
    }).catch(() => null);
    if (res && res.status >= 200 && res.status < 300) {
      out.push(
        f(
          "missing-authentication",
          "critical",
          "Operation works without authentication",
          `${op.method} ${op.path}`,
          `HTTP ${res.status} with no credentials`,
          "Require authentication on this operation and add a regression test for 401.",
        ),
      );
    }
    await res?.body?.cancel().catch(() => undefined);
  }

  // 4. Object-level access (BOLA / IDOR): user B reads objects that user A listed.
  if (o.authHeader && o.otherAuthHeader) {
    for (const detail of o.operations.filter((x) => x.method === "GET" && /\{[^}]+\}$/.test(x.path))) {
      const listPath = detail.path.replace(/\/\{[^}]+\}$/, "");
      if (!o.operations.some((x) => x.method === "GET" && x.path === listPath)) continue;
      const listRes = await req(listPath, { headers: auth(o.authHeader) }).catch(() => null);
      if (!listRes?.ok) continue;
      const items = (await listRes.json().catch(() => null)) as unknown;
      const arr = Array.isArray(items)
        ? items
        : ((items as { items?: unknown[]; data?: unknown[] })?.items ??
          (items as { data?: unknown[] })?.data ??
          []);
      const ids = arr
        .map((x) =>
          x && typeof x === "object"
            ? ((x as Record<string, unknown>).id ?? (x as Record<string, unknown>).key)
            : undefined,
        )
        .filter((x): x is string | number => typeof x === "string" || typeof x === "number")
        .slice(0, 3);
      for (const id of ids) {
        const res = await req(concrete(detail.path, String(id)), { headers: auth(o.otherAuthHeader) }).catch(
          () => null,
        );
        if (res && res.status >= 200 && res.status < 300) {
          out.push(
            f(
              "broken-object-authorization",
              "critical",
              "Another user can read this user's data (broken object-level authorization)",
              `GET ${detail.path}`,
              `user B got HTTP ${res.status} for user A's object ${String(id).slice(0, 4)}…`,
              "Check ownership of the object on every request (OWASP API1:2023) and add a regression test.",
            ),
          );
          await res.body?.cancel().catch(() => undefined);
          break;
        }
        await res?.body?.cancel().catch(() => undefined);
      }
    }
  }
  const order = { critical: 0, high: 1, medium: 2, low: 3 };
  return out.sort((a, b) => order[a.severity] - order[b.severity]);
}
