import { createOfflineLLM } from "@qualvane/agents";
import { Platform } from "@qualvane/platform";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "./app.js";
import { bootstrapIfEmpty } from "./config.js";

const OFFICE = "203.0.113.10";
const HOME = "198.51.100.20";
const PW = "a long enough password";
let platform: Platform;
let app: ReturnType<typeof createApp>;
let key: string;

const from = (ip: string, extra: Record<string, string> = {}) => ({ "x-forwarded-for": ip, ...extra });

beforeAll(async () => {
  platform = await Platform.create({ evidenceSigningKey: "k", llm: createOfflineLLM() });
  key = (await bootstrapIfEmpty(platform))!;
  app = createApp(platform, { trustedProxyHops: 1 });
});
afterAll(async () => {
  await platform.close();
});

describe("organization IP allowlist", () => {
  it("restricts API, console and sign-in to the org's networks", async () => {
    const api = (ip: string, path = "/v1/projects", init: RequestInit = {}) =>
      app.request(path, {
        ...init,
        headers: from(ip, { authorization: `Bearer ${key}`, "content-type": "application/json" }),
      });

    // refuses a list that would lock the admin out
    const lockout = await api(HOME, "/v1/org/ip-allowlist", {
      method: "PUT",
      body: JSON.stringify({ allowlist: ["203.0.113.0/24"] }),
    });
    expect(lockout.status).toBe(400);
    const set = await api(OFFICE, "/v1/org/ip-allowlist", {
      method: "PUT",
      body: JSON.stringify({ allowlist: ["203.0.113.0/24"] }),
    });
    expect(((await set.json()) as { allowlist: string[] }).allowlist).toEqual(["203.0.113.0/24"]);

    expect((await api(OFFICE)).status).toBe(200);
    const blocked = await api(HOME);
    expect(blocked.status).toBe(403);
    expect(((await blocked.json()) as { error: string }).error).toBe("ip_not_allowed");

    // console sign-in with email and password
    await platform.core.users.setup({ orgName: "Acme", name: "Dana", email: "dana@acme.test", password: PW });
    const login = (ip: string) =>
      app.request("/console/login", {
        method: "POST",
        headers: from(ip),
        body: new URLSearchParams({ email: "dana@acme.test", password: PW }),
      });
    const denied = await login(HOME);
    expect(denied.status).toBe(403);
    expect(await denied.text()).toContain("Not allowed from this network");
    const ok = await login(OFFICE);
    expect(ok.status).toBe(302);
    const cookie = ok.headers.get("set-cookie")!.split(";")[0]!;
    expect((await app.request("/console", { headers: from(OFFICE, { cookie }) })).status).toBe(200);
    // a stolen session cookie used from outside is refused
    expect((await app.request("/console", { headers: from(HOME, { cookie }) })).status).toBe(403);

    // team page shows the setting; clearing reopens
    const team = await (await app.request("/console/team", { headers: from(OFFICE, { cookie }) })).text();
    expect(team).toContain("203.0.113.0/24");
    expect(team).toContain(OFFICE);
    await app.request("/console/team/network", {
      method: "POST",
      headers: from(OFFICE, { cookie }),
      body: new URLSearchParams({ allowlist: "" }),
    });
    expect((await api(HOME)).status).toBe(200);

    // the public site and health checks never depend on an org's list
    expect((await app.request("/", { headers: from(HOME) })).status).toBe(200);
  });

  it("host-wide allowlist for private single-tenant hosts", async () => {
    const privateHost = createApp(platform, { trustedProxyHops: 1, hostIpAllowlist: ["203.0.113.0/24"] });
    expect((await privateHost.request("/", { headers: from(HOME) })).status).toBe(403);
    expect((await privateHost.request("/console/login", { headers: from(HOME) })).status).toBe(403);
    expect((await privateHost.request("/", { headers: from(OFFICE) })).status).toBe(200);
    expect((await privateHost.request("/ready", { headers: from(HOME) })).status).toBe(200);
  });
});
