import { createOfflineLLM } from "@qualvane/agents";
import { Platform } from "@qualvane/platform";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../app.js";
import { bootstrapIfEmpty } from "../config.js";
import { LoginLimiter } from "./auth.js";

const PW = "a long enough password";
let platform: Platform;
let app: ReturnType<typeof createApp>;
let apiKey: string;

const form = (path: string, body: Record<string, string>, cookie?: string) =>
  app.request(path, {
    method: "POST",
    headers: cookie ? { cookie } : {},
    body: new URLSearchParams(body),
  });
const cookieOf = (res: Response) => res.headers.get("set-cookie")!.split(";")[0]!;

beforeAll(async () => {
  platform = await Platform.create({ evidenceSigningKey: "k", llm: createOfflineLLM() });
  apiKey = (await bootstrapIfEmpty(platform))!;
  app = createApp(platform, { setupToken: "setup-secret-for-tests" });
});
afterAll(async () => {
  await platform.close();
});

describe("console accounts", () => {
  it("first-run setup needs the setup token, then works once", async () => {
    expect(await (await app.request("/console/login")).text()).toContain("Create the first owner");
    const page = await (await app.request("/console/setup")).text();
    expect(page).toContain("Setup token");
    const bad = await form("/console/setup", {
      orgName: "Acme",
      name: "Dana",
      email: "dana@acme.test",
      password: PW,
      setupToken: "wrong",
    });
    expect(bad.status).toBe(403);
    const ok = await form("/console/setup", {
      orgName: "Acme",
      name: "Dana",
      email: "dana@acme.test",
      password: PW,
      setupToken: "setup-secret-for-tests",
    });
    expect(ok.status).toBe(302);
    const cookie = cookieOf(ok);
    expect(cookie.startsWith("qv_key=qvs_")).toBe(true);
    const home = await app.request("/console", { headers: { cookie } });
    expect(home.status).toBe(200);
    // the owner joined the bootstrap org, so API-key data and people share one workspace
    const users = await (
      await app.request("/v1/users", { headers: { authorization: `Bearer ${apiKey}` } })
    ).json();
    expect(users).toHaveLength(1);
    expect((await app.request("/console/setup")).headers.get("location")).toBe("/console/login");
  });

  it("signs in with email and password, invites a QA, enforces roles", async () => {
    const bad = await form("/console/login", { email: "dana@acme.test", password: "wrong password here" });
    expect(bad.headers.get("location")).toBe("/console/login?e=1");
    const res = await form("/console/login", { email: "dana@acme.test", password: PW });
    expect(res.headers.get("location")).toBe("/console");
    const owner = cookieOf(res);

    const team = await (await app.request("/console/team", { headers: { cookie: owner } })).text();
    expect(team).toContain("dana@acme.test");
    expect(team).toContain("Invite someone");

    const inv = await (
      await form("/console/team/invite", { email: "noa@acme.test", inviteRole: "viewer" }, owner)
    ).text();
    const link = /\/console\/invite\/(qvi_[A-Za-z0-9_-]+)/.exec(inv)?.[0];
    expect(link).toBeTruthy();
    expect(await (await app.request(link!)).text()).toContain("noa@acme.test");
    const joined = await form(link!, { name: "Noa", password: PW });
    expect(joined.status).toBe(302);
    const viewer = cookieOf(joined);

    // viewers can read but not change things
    expect((await app.request("/console", { headers: { cookie: viewer } })).status).toBe(200);
    const denied = await form("/console/projects", { name: "Nope" }, viewer);
    expect(await denied.text()).toContain("missing scope");
    const viewerTeam = await (await app.request("/console/team", { headers: { cookie: viewer } })).text();
    expect(viewerTeam).not.toContain("Invite someone");

    // the session works as a bearer token on the API too
    const token = viewer.split("=")[1]!;
    const me = await app.request("/v1/projects", { headers: { authorization: `Bearer ${token}` } });
    expect(me.status).toBe(200);

    // sign out ends the session server-side
    await app.request("/console/logout", { headers: { cookie: viewer } });
    expect((await app.request("/console", { headers: { cookie: viewer } })).headers.get("location")).toBe(
      "/console/login",
    );
  });

  it("sets the AI budget from the team page and the API", async () => {
    const owner = cookieOf(await form("/console/login", { email: "dana@acme.test", password: PW }));
    await form("/console/team/budget", { usd: "25" }, owner);
    const usage = (await (
      await app.request("/v1/org/ai-usage", { headers: { authorization: `Bearer ${apiKey}` } })
    ).json()) as { budgetUsd: number | null };
    expect(usage.budgetUsd).toBe(25);
    const put = await app.request("/v1/org/ai-budget", {
      method: "PUT",
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({ usd: null }),
    });
    expect(((await put.json()) as { budgetUsd: number | null }).budgetUsd).toBeNull();
  });

  it("owners create and revoke API keys on the team page", async () => {
    const owner = cookieOf(await form("/console/login", { email: "dana@acme.test", password: PW }));
    const page = await (await form("/console/team/keys", { name: "ci", access: "run" }, owner)).text();
    const key = /value="(qvk_[A-Za-z0-9_-]+)"/.exec(page)?.[1];
    expect(key).toBeTruthy();
    const ok = await app.request("/v1/projects", { headers: { authorization: `Bearer ${key}` } });
    expect(ok.status).toBe(200);
    const denied = await app.request("/v1/users", {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({ email: "x@acme.test", name: "X", password: PW, role: "qa" }),
    });
    expect(denied.status).toBe(403);
    const team = await (await app.request("/console/team", { headers: { cookie: owner } })).text();
    const id = /\/console\/team\/keys\/(key_[a-z0-9]+)\/revoke/.exec(team.slice(team.indexOf(">ci<")))?.[1];
    expect(id).toBeTruthy();
    await form(`/console/team/keys/${id}/revoke`, {}, owner);
    expect((await app.request("/v1/projects", { headers: { authorization: `Bearer ${key}` } })).status).toBe(
      401,
    );
  });

  it("locks out after five failed sign-ins", () => {
    let now = 0;
    const l = new LoginLimiter(() => now);
    for (let i = 0; i < 5; i++) l.fail("ip|x");
    expect(l.blocked("ip|x")).toBe(true);
    expect(l.blocked("ip|y")).toBe(false);
    now += 16 * 60_000;
    expect(l.blocked("ip|x")).toBe(false);
  });
});
