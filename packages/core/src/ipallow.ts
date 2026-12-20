import { BlockList, isIP } from "node:net";
import { ValidationError } from "./context.js";

/** Strips IPv4-mapped IPv6 (`::ffff:10.0.0.1`) and zone ids so checks see the real address. */
export function normalizeIp(ip: string): string {
  const s = ip.trim().replace(/%.*$/, "");
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(s);
  return mapped ? mapped[1]! : s;
}

/** Parses and normalizes CIDRs or single addresses ("203.0.113.0/24", "2001:db8::/32", "198.51.100.7"). */
export function parseAllowlist(entries: string[]): string[] {
  const out: string[] = [];
  for (const raw of entries) {
    const e = raw.trim();
    if (!e) continue;
    const [addr, bits] = e.split("/");
    const family = isIP(addr ?? "");
    if (!family) throw new ValidationError(`not an IP address or CIDR: ${e}`);
    const max = family === 4 ? 32 : 128;
    const prefix = bits === undefined ? max : Number(bits);
    if (!Number.isInteger(prefix) || prefix < 0 || prefix > max)
      throw new ValidationError(`bad prefix length: ${e}`);
    if (prefix < (family === 4 ? 8 : 16))
      throw new ValidationError(`range too wide (allow at most a /${family === 4 ? 8 : 16}): ${e}`);
    out.push(`${addr}/${prefix}`);
  }
  return [...new Set(out)];
}

/** True when the IP falls inside any entry. An empty or missing list allows everyone. */
export function ipAllowed(ip: string | null | undefined, allowlist: string[] | null | undefined): boolean {
  if (!allowlist || allowlist.length === 0) return true;
  if (!ip) return false;
  const addr = normalizeIp(ip);
  const family = isIP(addr);
  if (!family) return false;
  const list = new BlockList();
  for (const entry of allowlist) {
    const [a, b] = entry.split("/");
    const f = isIP(a ?? "");
    if (!f) continue;
    list.addSubnet(a!, Number(b), f === 4 ? "ipv4" : "ipv6");
  }
  return list.check(addr, family === 4 ? "ipv4" : "ipv6");
}

/**
 * Client address behind `trustedHops` reverse proxies (an AWS load balancer is 1): the entry that
 * many places from the right of X-Forwarded-For. With 0 hops the socket address is used, so a
 * client can't spoof its address by sending the header itself.
 */
export function clientIp(
  socketIp: string | undefined,
  forwardedFor: string | undefined,
  trustedHops: number,
): string | null {
  if (trustedHops <= 0 || !forwardedFor) return socketIp ? normalizeIp(socketIp) : null;
  const chain = forwardedFor
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const ip = chain[chain.length - trustedHops] ?? chain[0];
  return ip ? normalizeIp(ip) : null;
}
