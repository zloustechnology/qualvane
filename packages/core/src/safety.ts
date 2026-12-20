import type { TestDefinition, UiStep } from "./domain/index.js";

/**
 * Read-only safe mode. Used when the app under test is wired to real data: only tests that view pages,
 * read data or sign in may run. Two layers: `checkReadOnly` screens a test before it runs, and
 * `allowRequestInSafeMode` is the browser-level backstop that blocks any write the page still tries.
 */

const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/** Sign-in endpoints (Supabase /auth/v1/token, /login, /oauth/token, /api/session …). */
const AUTH_PATH =
  /(^|\/)(auth|login|log-in|signin|sign-in|sign_in|session|sessions|token|oauth2?|logout|log-out|signout|sign-out|callback|otp|verify|magic-?link)(\/|$|[?:.])/i;
/** Auth endpoints that create or change accounts are still writes. */
const ACCOUNT_WRITE = /(sign-?up|register|user(s)?\/?$|password|recover|reset|invite|admin|delete)/i;
/** Hosted identity providers whose sign-in calls are POSTs. */
const AUTH_HOSTS =
  /^(identitytoolkit|securetoken)\.googleapis\.com$|(^|\.)auth0\.com$|(^|\.)clerk\.(com|accounts\.dev)$/i;

/** Button, link or key names that usually create, change or delete data. */
const WRITE_WORDS =
  /\b(save|submit|create|add|new|delete|remove|update|edit|publish|send|post|upload|confirm|approve|reject|pay|purchase|buy|book|order|checkout|check out|transfer|archive|import|register|sign ?up|invite|apply|accept|reset|destroy|clear|drop|move|rename|duplicate|copy to|assign|share|list (it|property|my)|schedule|subscribe|unsubscribe|favou?rite|like|rate|review|comment|reply)\b/i;

export function isSignInPath(pathname: string): boolean {
  return AUTH_PATH.test(pathname) && !ACCOUNT_WRITE.test(pathname);
}

/** True when a request made by the app under test may go through in safe mode. */
export function allowRequestInSafeMode(method: string, url: string): boolean {
  const m = method.toUpperCase();
  if (READ_METHODS.has(m)) return true;
  if (m !== "POST") return false;
  try {
    const u = new URL(url);
    if (AUTH_HOSTS.test(u.hostname)) return !ACCOUNT_WRITE.test(u.pathname) || /signInWith/i.test(u.pathname);
    return isSignInPath(u.pathname);
  } catch {
    return false;
  }
}

/** Why a single browser step may change data, or null when it only views, types or signs in. */
export function uiStepWriteReason(s: UiStep): string | null {
  if (s.action !== "click" && s.action !== "press" && s.action !== "check" && s.action !== "select")
    return null;
  const label = [s.name, s.text, s.label].filter(Boolean).join(" ");
  if (/\b(sign|log) ?in\b|\blogin\b/i.test(label)) return null;
  if (WRITE_WORDS.test(label)) return `${s.action} "${label}" looks like it changes data`;
  return null;
}

export interface ReadOnlyCheck {
  readOnly: boolean;
  reasons: string[];
}

/** Screens a test definition: does it only view pages, read data or sign in? */
export function checkReadOnly(def: TestDefinition): ReadOnlyCheck {
  const reasons: string[] = [];
  switch (def.kind) {
    case "api":
    case "perf":
      for (const s of def.steps) {
        if (READ_METHODS.has(s.method)) continue;
        if (s.method === "POST" && isSignInPath(s.path.split("?")[0] ?? "")) continue;
        reasons.push(`${s.method} ${s.path} changes data`);
      }
      break;
    case "ui":
      for (const s of def.steps) {
        const r = uiStepWriteReason(s);
        if (r) reasons.push(r);
      }
      break;
    case "a11y":
      for (const s of def.setup) {
        const r = uiStepWriteReason(s);
        if (r) reasons.push(r);
      }
      break;
    case "manual":
      break;
  }
  return { readOnly: reasons.length === 0, reasons };
}
