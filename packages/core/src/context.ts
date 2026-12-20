import type { ApiKeyScope } from "./domain/index.js";

/** Identity and tenant for every service call. Services must never query without it. */
export interface OrgContext {
  orgId: string;
  /** Who is acting: `user:<id>`, `agent:<name>`, `apikey:<id>`, `system`. */
  actor: string;
  scopes: ApiKeyScope[];
}

export class ForbiddenError extends Error {
  constructor(scope: string) {
    super(`missing scope: ${scope}`);
  }
}

export class NotFoundError extends Error {
  constructor(what: string, id: string) {
    super(`${what} not found: ${id}`);
  }
}

export class ValidationError extends Error {}

export function requireScope(ctx: OrgContext, scope: ApiKeyScope): void {
  if (ctx.scopes.includes("admin") || ctx.scopes.includes(scope)) return;
  // write implies read; run implies read
  if (scope === "read" && (ctx.scopes.includes("write") || ctx.scopes.includes("run"))) return;
  throw new ForbiddenError(scope);
}
