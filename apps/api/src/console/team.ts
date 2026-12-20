import {
  type ApiKeyScope,
  BRAND,
  ipAllowed,
  type OrgContext,
  parseAllowlist,
  ROLE_SCOPES,
  Role,
  WebhookEvent,
} from "@qualvane/core";
import type { Platform } from "@qualvane/platform";
import type { Hono } from "hono";
import { type NetOptions, requestIp } from "../net.js";
import type { ConsoleEnv } from "./auth.js";
import { html, layout, type Raw } from "./html.js";

const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
const isAdmin = (ctx: OrgContext) => ctx.scopes.includes("admin");

const ROLE_HELP: Record<Role, string> = {
  owner: "everything; a team always keeps at least one owner",
  admin: "everything, including people, webhooks and the AI budget",
  qa: "write requirements and tests, run tests, work defects",
  developer: "read everything and run tests",
  viewer: "read only",
};

/** Team page: people, roles, invites (link shown once), the monthly AI budget and your own password. */
export function mountTeam(app: Hono<ConsoleEnv>, platform: Platform, net: NetOptions = {}): void {
  const { core } = platform;

  const render = async (
    ctx: OrgContext,
    me: ConsoleEnv["Variables"]["user"],
    flash?: string,
    extra?: Raw,
    yourIp?: string | null,
  ) => {
    const admin = isAdmin(ctx);
    const [users, invites, usage, hooks] = await Promise.all([
      core.users.list(ctx),
      admin ? core.users.listInvites(ctx) : Promise.resolve([]),
      core.users.llmUsage(ctx),
      platform.webhooks.list(ctx),
    ]);
    const allowlist = await core.orgs.getIpAllowlist(ctx.orgId);
    const keys = admin ? (await core.orgs.listApiKeys(ctx.orgId)).filter((k) => !k.revoked) : [];
    const activeHooks = hooks.filter((h) => h.enabled);
    const pending = invites.filter((i) => !i.acceptedAt && i.expiresAt > new Date().toISOString());
    const roleSelect = (name: string, current?: Role) =>
      html`<select name="${name}">${Role.options.map((r) => html`<option value="${r}" ${r === current ? html`selected` : ""}>${r}</option>`)}</select>`;
    return layout(
      "Team",
      html`<p class="eyebrow">Workspace</p><h1>Team</h1>
      ${extra ?? ""}
      <table><tr><th>Name</th><th>Email</th><th>Role</th><th>Status</th>${admin ? html`<th></th>` : ""}</tr>
      ${users.map(
        (
          u,
        ) => html`<tr><td>${u.name}${me?.id === u.id ? html` <span class="muted">(you)</span>` : ""}</td><td>${u.email}</td>
        <td><code>${u.role}</code></td><td>${u.disabled ? "disabled" : "active"}</td>
        ${
          admin
            ? html`<td><form method="post" action="/console/team/users/${u.id}" style="display:flex;gap:8px;align-items:center">
            ${roleSelect("role", u.role)}<button>Save role</button>
            <button name="disabled" value="${u.disabled ? "false" : "true"}" class="secondary">${u.disabled ? "Enable" : "Disable"}</button></form></td>`
            : ""
        }</tr>`,
      )}
      </table>
      ${users.length === 0 ? html`<p class="muted">No people yet: this workspace is used with API keys only.</p>` : ""}
      <h2>Roles</h2><table>${Role.options.map((r) => html`<tr><td><code>${r}</code></td><td>${ROLE_HELP[r]}</td><td class="muted">${ROLE_SCOPES[r].join(", ")}</td></tr>`)}</table>
      ${
        admin
          ? html`<h2>Invite someone</h2><form method="post" action="/console/team/invite" class="card">
          <div class="grid g2"><div><label>Email</label><input name="email" type="email" required></div><div><label>Role</label>${roleSelect("inviteRole", "qa")}</div></div>
          <p><button>Create invite link</button></p></form>
          ${
            pending.length
              ? html`<h3>Pending invites</h3><table><tr><th>Email</th><th>Role</th><th>Expires</th></tr>${pending.map(
                  (i) =>
                    html`<tr><td>${i.email}</td><td><code>${i.role}</code></td><td class="muted">${i.expiresAt.slice(0, 10)}</td></tr>`,
                )}</table>`
              : ""
          }`
          : ""
      }
      <h2>AI budget</h2>
      <div class="grid g4"><div class="card"><div class="eyebrow">Spent this month</div><div class="stat">$${usage.spentThisMonthUsd.toFixed(2)}</div></div>
      <div class="card"><div class="eyebrow">Monthly cap</div><div class="stat">${usage.budgetUsd === null ? "none" : `$${usage.budgetUsd.toFixed(2)}`}</div></div></div>
      <p class="muted">When the cap is reached, AI features pause until next month. Rule-based checks, test runs and scans keep working.</p>
      ${
        admin
          ? html`<form method="post" action="/console/team/budget" class="card"><label>Monthly cap in USD (empty for no cap)</label>
          <input name="usd" type="number" min="0" step="0.01" value="${usage.budgetUsd ?? ""}"><p><button>Save cap</button></p></form>`
          : ""
      }
      ${
        admin
          ? html`<h2>API keys</h2>
          <p class="muted">For coding agents, CI and scripts (REST API and MCP). Give each its own key with the smallest scope it needs.</p>
          ${
            keys.length
              ? html`<table><tr><th>Name</th><th>Scopes</th><th>Created</th><th></th></tr>${keys.map(
                  (
                    k,
                  ) => html`<tr><td>${k.name}</td><td><code>${k.scopes.join(", ")}</code></td><td class="muted">${k.createdAt.slice(0, 10)}</td>
                  <td><form class="inline" method="post" action="/console/team/keys/${k.id}/revoke"><button class="secondary">Revoke</button></form></td></tr>`,
                )}</table>`
              : ""
          }
          <form method="post" action="/console/team/keys" class="card"><div class="grid g2"><div><label>Name</label><input name="name" required placeholder="ci-pipeline"></div>
          <div><label>Access</label><select name="access"><option value="run">read + run tests (CI, agents)</option><option value="write">read + write + run (agents that create tests)</option><option value="read">read only</option><option value="admin">admin</option></select></div></div>
          <p><button>Create API key</button></p></form>`
          : ""
      }
      <h2>Network access</h2>
      <p class="muted">Limit the console, API and MCP to your organization's networks (office, VPN, CI runners). One IP or CIDR range per line. Empty means any network.${yourIp ? html` Your current IP: <code>${yourIp}</code>.` : ""}</p>
      ${allowlist ? html`<p><b>Restricted to:</b> <code>${allowlist.join(", ")}</code></p>` : html`<p><b>Open to any network.</b></p>`}
      ${
        admin
          ? html`<form method="post" action="/console/team/network" class="card"><label>Allowed networks</label>
          <textarea name="allowlist" rows="4" placeholder="203.0.113.0/24&#10;198.51.100.7">${(allowlist ?? []).join("\n")}</textarea>
          <p><button>Save network access</button></p></form>`
          : ""
      }
      <h2>Webhooks</h2>
      <p class="muted">We POST signed JSON to these URLs when events happen. Verify the <code>x-${BRAND.cliName}-signature</code> header (HMAC-SHA256 of <code>t.body</code>) with the secret shown when you add the webhook.</p>
      ${
        activeHooks.length
          ? html`<table><tr><th>URL</th><th>Events</th><th></th></tr>${activeHooks.map(
              (h) => html`<tr><td><code>${h.url}</code></td><td>${h.events.join(", ")}</td>
              <td>${admin ? html`<form class="inline" method="post" action="/console/team/webhooks/${h.id}/delete"><button class="secondary">Remove</button></form>` : ""}</td></tr>`,
            )}</table>`
          : ""
      }
      ${
        admin
          ? html`<form method="post" action="/console/team/webhooks" class="card"><label>URL</label><input name="url" type="url" required placeholder="https://hooks.example.com/qa">
          <div>${WebhookEvent.options.map((e) => html`<label style="display:inline-flex;gap:6px;margin-right:16px"><input type="checkbox" name="events" value="${e}" ${e === "run.failed" || e === "defect.created" ? html`checked` : ""}> ${e}</label>`)}</div>
          <p><button>Add webhook</button></p></form>`
          : ""
      }
      ${
        me
          ? html`<h2>Your password</h2><form method="post" action="/console/team/password" class="card">
          <div class="grid g2"><div><label>Current password</label><input name="current" type="password" autocomplete="current-password" required></div>
          <div><label>New password (12 or more)</label><input name="next" type="password" minlength="12" autocomplete="new-password" required></div></div>
          <p><button>Change password</button></p><p class="muted">You will be signed out everywhere.</p></form>`
          : ""
      }`,
      { flash },
    );
  };

  app.get("/team", async (c) =>
    c.html(await render(c.var.ctx, c.var.user, c.req.query("m"), undefined, requestIp(c, net))),
  );

  app.post("/team/network", async (c) => {
    const ctx = c.var.ctx;
    if (!isAdmin(ctx)) return c.redirect("/console/team?m=Only admins can change network access.");
    const lines = str((await c.req.parseBody()).allowlist).split(/[\s,]+/);
    const list = parseAllowlist(lines);
    const ip = requestIp(c, net);
    if (list.length && !ipAllowed(ip, list)) {
      return c.redirect(
        `/console/team?m=${encodeURIComponent(`Not saved: the list must include your current IP (${ip ?? "unknown"}), or you would lock yourself out.`)}`,
      );
    }
    const saved = await core.orgs.setIpAllowlist(ctx.orgId, list);
    await core.evidence.append(ctx, "access.changed", ctx.orgId, {
      action: "ip_allowlist.changed",
      allowlist: saved,
    });
    return c.redirect(
      `/console/team?m=${encodeURIComponent(saved ? "Network access restricted." : "Network access open to any network.")}`,
    );
  });

  app.post("/team/invite", async (c) => {
    const b = await c.req.parseBody();
    const inv = await core.users.createInvite(c.var.ctx, {
      email: str(b.email),
      role: Role.parse(str(b.inviteRole)),
    });
    const url = `${new URL(c.req.url).origin}/console/invite/${inv.token}`;
    const box = html`<div class="card"><p><b>Invite link for ${inv.email}</b> (shown once, valid 7 days). Send it to them privately:</p>
      <input readonly value="${url}"></div>`;
    return c.html(await render(c.var.ctx, c.var.user, undefined, box));
  });

  app.post("/team/users/:id", async (c) => {
    const b = await c.req.parseBody();
    const id = c.req.param("id");
    if (b.disabled === "true" || b.disabled === "false") {
      await core.users.setDisabled(c.var.ctx, id, b.disabled === "true");
    } else {
      await core.users.setRole(c.var.ctx, id, Role.parse(str(b.role)));
    }
    return c.redirect("/console/team?m=Saved.");
  });

  app.post("/team/keys", async (c) => {
    const ctx = c.var.ctx;
    if (!isAdmin(ctx)) return c.redirect("/console/team?m=Only admins can create API keys.");
    const b = await c.req.parseBody();
    const access = str(b.access);
    const scopes: ApiKeyScope[] =
      access === "admin"
        ? ["admin"]
        : access === "write"
          ? ["read", "write", "run"]
          : access === "read"
            ? ["read"]
            : ["read", "run"];
    const name = str(b.name).slice(0, 80) || "api-key";
    const key = await core.orgs.createApiKey(ctx.orgId, name, scopes);
    await core.evidence.append(ctx, "access.changed", key.id, { action: "apikey.created", name, scopes });
    const box = html`<div class="card"><p><b>API key "${name}" created.</b> Copy it now; it is shown only once:</p>
      <input readonly value="${key.key}"></div>`;
    return c.html(await render(ctx, c.var.user, undefined, box));
  });
  app.post("/team/keys/:id/revoke", async (c) => {
    const ctx = c.var.ctx;
    if (!isAdmin(ctx)) return c.redirect("/console/team?m=Only admins can revoke API keys.");
    await core.orgs.revokeApiKey(ctx.orgId, c.req.param("id"));
    await core.evidence.append(ctx, "access.changed", c.req.param("id"), { action: "apikey.revoked" });
    return c.redirect("/console/team?m=API key revoked.");
  });

  app.post("/team/webhooks", async (c) => {
    const b = await c.req.parseBody({ all: true });
    const events = ([] as unknown[]).concat(b.events ?? []).map((e) => WebhookEvent.parse(e));
    const hook = await platform.webhooks.create(c.var.ctx, { url: str(b.url), events });
    const box = html`<div class="card"><p><b>Webhook added.</b> Signing secret (shown once, store it in the receiver):</p>
      <input readonly value="${hook.secret}"></div>`;
    return c.html(await render(c.var.ctx, c.var.user, undefined, box));
  });
  app.post("/team/webhooks/:id/delete", async (c) => {
    await platform.webhooks.remove(c.var.ctx, c.req.param("id"));
    return c.redirect("/console/team?m=Webhook removed.");
  });

  app.post("/team/budget", async (c) => {
    const raw = str((await c.req.parseBody()).usd);
    await core.users.setLlmBudget(c.var.ctx, raw === "" ? null : Number(raw));
    return c.redirect("/console/team?m=AI budget saved.");
  });

  app.post("/team/password", async (c) => {
    const me = c.var.user;
    if (!me) return c.redirect("/console/team?m=Signed in with an API key: no password to change.");
    const b = await c.req.parseBody();
    await core.users.changePassword(
      c.var.ctx,
      me.id,
      typeof b.current === "string" ? b.current : "",
      typeof b.next === "string" ? b.next : "",
    );
    return c.redirect("/console/login");
  });
}
