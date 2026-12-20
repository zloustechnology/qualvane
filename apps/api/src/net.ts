import { clientIp } from "@qualvane/core";
import type { Context } from "hono";

/** Network settings for the HTTP app. */
export interface NetOptions {
  /** Reverse proxies in front of the app that append to X-Forwarded-For (AWS ALB = 1). Default 0. */
  trustedProxyHops?: number | undefined;
  /** Host-wide allowlist (CIDRs). For private single-tenant hosts. Empty = open. */
  hostIpAllowlist?: string[] | undefined;
}

/** The caller's IP as far as we can trust it (see clientIp). */
export function requestIp(c: Context, opts: NetOptions): string | null {
  const incoming = (c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined)?.incoming;
  return clientIp(
    incoming?.socket?.remoteAddress,
    c.req.header("x-forwarded-for"),
    opts.trustedProxyHops ?? 0,
  );
}
