import { timingSafeEqual } from "node:crypto";
import { BRAND, ipAllowed, type OrgContext, type User } from "@qualvane/core";
import type { Platform } from "@qualvane/platform";
import type { Context, Hono } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { type NetOptions, requestIp } from "../net.js";
import { html, layout } from "./html.js";

export type ConsoleEnv = { Variables: { ctx: OrgContext; user: User | undefined } };

export const COOKIE = "qv_key";
const WINDOW_MS = 15 * 60_000;
const MAX_FAILURES = 5;

const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");

/** Counts failed sign-ins per client and email in memory. Five failures lock that pair for 15 minutes. */
export class LoginLimiter {
  private readonly failures = new Map<string, number[]>();
  constructor(private readonly now: () => number = Date.now) {}

  private recent(key: string): number[] {
    const cutoff = this.now() - WINDOW_MS;
    const list = (this.failures.get(key) ?? []).filter((t) => t > cutoff);
    if (list.length) this.failures.set(key, list);
    else this.failures.delete(key);
    return list;
  }
  blocked(key: string): boolean {
    return this.recent(key).length >= MAX_FAILURES;
  }
  fail(key: string): void {
    this.failures.set(key, [...this.recent(key), this.now()]);
  }
  reset(key: string): void {
    this.failures.delete(key);
  }
}

function sameSecret(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

function clientKey(c: Context, email: string): string {
  const ip = (c.req.header("x-forwarded-for") ?? "").split(",")[0]?.trim() || "local";
  return `${ip}|${email.toLowerCase()}`;
}

function keepCookie(c: Context, value: string, maxAgeSec?: number): void {
  setCookie(c, COOKIE, value, {
    httpOnly: true,
    sameSite: "Strict",
    path: "/console",
    // Behind a TLS-terminating load balancer the request URL is http; trust its forwarded protocol.
    secure: c.req.url.startsWith("https") || c.req.header("x-forwarded-proto") === "https",
    ...(maxAgeSec ? { maxAge: maxAgeSec } : {}),
  });
}

/**
 * Public console routes (sign-in, first-run setup, invite acceptance, sign-out) and the middleware
 * that resolves the cookie to a user session or an API key for every other console page.
 */
export function mountAuth(
  app: Hono<ConsoleEnv>,
  platform: Platform,
  opts: { setupToken?: string | undefined; limiter?: LoginLimiter } & NetOptions = {},
): void {
  const { core } = platform;
  const limiter = opts.limiter ?? new LoginLimiter();
  const blockedPage = () =>
    layout(
      "Not allowed",
      html`<div style="max-width:520px"><h1>Not allowed from this network</h1>
      <p>Your organization only allows ${BRAND.name} from its own networks. Connect through your company network or VPN and try again.</p></div>`,
      { nav: false },
    );
  const orgAllows = async (c: Context, orgId: string) =>
    ipAllowed(requestIp(c, opts), await core.orgs.getIpAllowlist(orgId));

  const needsSetupToken = Boolean(opts.setupToken) || process.env.NODE_ENV === "production";

  const loginPage = (flash?: string, noUsers = false) =>
    layout(
      "Sign in",
      html`<div style="max-width:480px"><p class="eyebrow">${BRAND.name} console</p><h1>Sign in</h1>
      ${noUsers ? html`<p class="card">New server? <a href="/console/setup">Create the first owner account</a>.</p>` : ""}
      <form method="post" action="/console/login"><label for="e">Email</label><input id="e" name="email" type="email" autocomplete="username" required>
      <label for="p">Password</label><input id="p" name="password" type="password" autocomplete="current-password" required>
      <p><button>Sign in</button></p></form>
      <details><summary class="muted">Sign in with an API key instead</summary>
      <form method="post" action="/console/login"><label for="k">API key</label><input id="k" name="key" type="password" autocomplete="off" required>
      <p><button class="secondary">Sign in with key</button></p></form></details></div>`,
      { nav: false, flash },
    );

  app.get("/login", async (c) =>
    c.html(
      loginPage(
        c.req.query("e") ? "Those details are not right." : undefined,
        (await core.users.countAll()) === 0,
      ),
    ),
  );

  app.post("/login", async (c) => {
    const b = await c.req.parseBody();
    const key = str(b.key);
    if (key) {
      const limitKey = clientKey(c, "apikey");
      if (limiter.blocked(limitKey))
        return c.html(loginPage("Too many attempts. Try again in 15 minutes."), 429);
      const keyCtx = await core.orgs.authenticate(key);
      if (!keyCtx) {
        limiter.fail(limitKey);
        return c.redirect("/console/login?e=1");
      }
      if (!(await orgAllows(c, keyCtx.orgId))) return c.html(blockedPage(), 403);
      keepCookie(c, key);
      return c.redirect("/console");
    }
    const email = str(b.email);
    const limitKey = clientKey(c, email);
    if (limiter.blocked(limitKey))
      return c.html(loginPage("Too many attempts. Try again in 15 minutes."), 429);
    const user = await core.users.verifyPassword(email, typeof b.password === "string" ? b.password : "");
    if (!user) {
      limiter.fail(limitKey);
      return c.redirect("/console/login?e=1");
    }
    limiter.reset(limitKey);
    if (!(await orgAllows(c, user.orgId))) return c.html(blockedPage(), 403);
    const s = await core.users.createSession(user);
    keepCookie(c, s.token, 12 * 3600);
    return c.redirect("/console");
  });

  app.get("/logout", async (c) => {
    const token = getCookie(c, COOKIE);
    if (token?.startsWith("qvs_")) await core.users.endSession(token);
    deleteCookie(c, COOKIE, { path: "/console" });
    return c.redirect("/console/login");
  });

  const setupPage = (flash?: string) =>
    layout(
      "Set up",
      html`<div style="max-width:520px"><p class="eyebrow">Welcome to ${BRAND.name}</p><h1>Create the first owner</h1>
      <p class="muted">This page works once, while the server has no users.</p>
      <form method="post" action="/console/setup">
      <label>Team or company name</label><input name="orgName" required>
      <label>Your name</label><input name="name" required>
      <label>Email</label><input name="email" type="email" autocomplete="username" required>
      <label>Password (12 characters or more)</label><input name="password" type="password" minlength="12" autocomplete="new-password" required>
      ${needsSetupToken ? html`<label>Setup token (from QUALVANE_SETUP_TOKEN)</label><input name="setupToken" type="password" autocomplete="off" required>` : ""}
      <p><button>Create owner and sign in</button></p></form></div>`,
      { nav: false, flash },
    );

  app.get("/setup", async (c) => {
    if ((await core.users.countAll()) > 0) return c.redirect("/console/login");
    return c.html(setupPage());
  });
  app.post("/setup", async (c) => {
    if ((await core.users.countAll()) > 0) return c.redirect("/console/login");
    const b = await c.req.parseBody();
    if (needsSetupToken) {
      if (!opts.setupToken) return c.html(setupPage("Set QUALVANE_SETUP_TOKEN on the server first."), 403);
      if (!sameSecret(str(b.setupToken), opts.setupToken))
        return c.html(setupPage("Wrong setup token."), 403);
    }
    try {
      const user = await core.users.setup({
        orgName: str(b.orgName),
        name: str(b.name),
        email: str(b.email),
        password: typeof b.password === "string" ? b.password : "",
      });
      const s = await core.users.createSession(user);
      keepCookie(c, s.token, 12 * 3600);
      return c.redirect("/console");
    } catch (e) {
      return c.html(setupPage((e as Error).message), 400);
    }
  });

  const invitePage = (token: string, email: string, flash?: string) =>
    layout(
      "Join",
      html`<div style="max-width:480px"><p class="eyebrow">${BRAND.name}</p><h1>Join your team</h1>
      <p class="muted">You were invited as <b>${email}</b>.</p>
      <form method="post" action="/console/invite/${token}">
      <label>Your name</label><input name="name" required>
      <label>Password (12 characters or more)</label><input name="password" type="password" minlength="12" autocomplete="new-password" required>
      <p><button>Create account</button></p></form></div>`,
      { nav: false, flash },
    );

  app.get("/invite/:token", async (c) => {
    const inv = await core.users.findInvite(c.req.param("token"));
    if (!inv)
      return c.html(
        layout("Invite", html`<h1>This invite is invalid or has expired</h1>`, { nav: false }),
        404,
      );
    return c.html(invitePage(c.req.param("token"), inv.email));
  });
  app.post("/invite/:token", async (c) => {
    const token = c.req.param("token");
    const inv = await core.users.findInvite(token);
    if (!inv) return c.redirect(`/console/invite/${token}`);
    if (!(await orgAllows(c, inv.orgId))) return c.html(blockedPage(), 403);
    const b = await c.req.parseBody();
    try {
      const user = await core.users.acceptInvite(token, {
        name: str(b.name),
        password: typeof b.password === "string" ? b.password : "",
      });
      const s = await core.users.createSession(user);
      keepCookie(c, s.token, 12 * 3600);
      return c.redirect("/console");
    } catch (e) {
      return c.html(invitePage(token, inv.email, (e as Error).message), 400);
    }
  });

  app.use("*", async (c, next) => {
    const token = getCookie(c, COOKIE);
    if (token?.startsWith("qvs_")) {
      const s = await core.users.authenticateSession(token);
      if (!s) return c.redirect("/console/login");
      if (!(await orgAllows(c, s.orgId))) return c.html(blockedPage(), 403);
      c.set("ctx", { orgId: s.orgId, actor: s.actor, scopes: s.scopes });
      c.set("user", s.user);
      return next();
    }
    const ctx = token ? await core.orgs.authenticate(token) : null;
    if (!ctx) return c.redirect("/console/login");
    if (!(await orgAllows(c, ctx.orgId))) return c.html(blockedPage(), 403);
    c.set("ctx", { ...ctx, actor: `console:${ctx.actor}` });
    c.set("user", undefined);
    await next();
  });
}
