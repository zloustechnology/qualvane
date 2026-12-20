import { describe, expect, it } from "vitest";
import { clientIp, ipAllowed, normalizeIp, parseAllowlist } from "./ipallow.js";

describe("IP allowlist", () => {
  it("parses, normalizes and rejects bad entries", () => {
    expect(parseAllowlist(["203.0.113.0/24", " 198.51.100.7 ", "", "2001:db8::/32", "198.51.100.7"])).toEqual(
      ["203.0.113.0/24", "198.51.100.7/32", "2001:db8::/32"],
    );
    expect(() => parseAllowlist(["example.com"])).toThrow(/not an IP/);
    expect(() => parseAllowlist(["10.0.0.0/33"])).toThrow(/prefix/);
    expect(() => parseAllowlist(["0.0.0.0/0"])).toThrow(/too wide/);
  });

  it("matches IPv4, IPv6 and mapped addresses", () => {
    const list = parseAllowlist(["203.0.113.0/24", "2001:db8::/32"]);
    expect(ipAllowed("203.0.113.9", list)).toBe(true);
    expect(ipAllowed("::ffff:203.0.113.9", list)).toBe(true);
    expect(ipAllowed("203.0.114.1", list)).toBe(false);
    expect(ipAllowed("2001:db8:1::5", list)).toBe(true);
    expect(ipAllowed("2001:db9::1", list)).toBe(false);
    expect(ipAllowed(null, list)).toBe(false);
    expect(ipAllowed("1.2.3.4", null)).toBe(true);
    expect(ipAllowed("1.2.3.4", [])).toBe(true);
    expect(normalizeIp("fe80::1%eth0")).toBe("fe80::1");
  });

  it("only trusts X-Forwarded-For entries added by known proxies", () => {
    expect(clientIp("10.0.0.5", "6.6.6.6", 0)).toBe("10.0.0.5"); // header ignored without trusted proxies
    expect(clientIp("10.0.0.5", "6.6.6.6, 203.0.113.9", 1)).toBe("203.0.113.9"); // ALB appended the real client
    expect(clientIp("10.0.0.5", "203.0.113.9, 70.0.0.1", 2)).toBe("203.0.113.9");
    expect(clientIp(undefined, undefined, 1)).toBeNull();
  });
});
