import { randomBytes, scrypt as scryptCb, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { sha256 } from "../canonical.js";
import { NotFoundError, type OrgContext, requireScope, ValidationError } from "../context.js";
import type { Db } from "../db/index.js";
import { type ApiKeyScope, type Invite, Role, type User } from "../domain/index.js";
import { newId } from "../ids.js";
import type { EvidenceService } from "./evidence.js";

const scrypt = promisify(scryptCb) as (
  pw: string,
  salt: Buffer,
  len: number,
  opts: object,
) => Promise<Buffer>;

/** What each role may do through the API and console. */
export const ROLE_SCOPES: Record<Role, ApiKeyScope[]> = {
  owner: ["admin"],
  admin: ["admin"],
  qa: ["read", "write", "run"],
  developer: ["read", "run"],
  viewer: ["read"],
};

export const SESSION_HOURS = 12;
export const INVITE_DAYS = 7;
export const MIN_PASSWORD_LENGTH = 12;

const SCRYPT = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const hash = await scrypt(password, salt, 64, SCRYPT);
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString("base64url")}$${hash.toString("base64url")}`;
}

export async function checkPassword(password: string, stored: string): Promise<boolean> {
  const [alg, n, r, p, saltB64, hashB64] = stored.split("$");
  if (alg !== "scrypt" || !saltB64 || !hashB64) return false;
  const expected = Buffer.from(hashB64, "base64url");
  const actual = await scrypt(password, Buffer.from(saltB64, "base64url"), expected.length, {
    N: Number(n),
    r: Number(r),
    p: Number(p),
    maxmem: SCRYPT.maxmem,
  });
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export function validatePassword(password: string): void {
  if (password.length < MIN_PASSWORD_LENGTH) {
    throw new ValidationError(`password must be at least ${MIN_PASSWORD_LENGTH} characters`);
  }
}

function normEmail(email: string): string {
  const e = email.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) throw new ValidationError("invalid email");
  return e;
}

interface UserRow {
  id: string;
  org_id: string;
  email: string;
  name: string;
  role: string;
  password_hash: string;
  disabled_at: string | Date | null;
  created_at: string | Date;
}

const iso = (d: string | Date): string => (d instanceof Date ? d.toISOString() : new Date(d).toISOString());

function toUser(r: UserRow): User {
  return {
    id: r.id,
    orgId: r.org_id,
    email: r.email,
    name: r.name,
    role: Role.parse(r.role),
    disabled: r.disabled_at !== null,
    createdAt: iso(r.created_at),
  };
}

/** Used so a sign-in for an unknown email costs the same time as a wrong password. */
let dummyHash: Promise<string> | undefined;

/** People, sign-in sessions, invites, roles and the org's monthly AI budget. */
export class UserService {
  constructor(
    private readonly db: Db,
    private readonly evidence: EvidenceService,
  ) {}

  async countAll(): Promise<number> {
    const rows = await this.db.query<{ n: string | number }>("SELECT count(*) AS n FROM users");
    return Number(rows[0]?.n ?? 0);
  }

  /**
   * First-run setup: makes the first owner. Uses the first org on this server (the one the API
   * bootstrap made) and renames it, or creates one. Refused once any user exists.
   */
  async setup(input: { orgName: string; email: string; name: string; password: string }): Promise<User> {
    if ((await this.countAll()) > 0) throw new ValidationError("setup already done");
    validatePassword(input.password);
    const email = normEmail(input.email);
    const orgName = input.orgName.trim() || "My team";
    const first = await this.db.query<{ id: string }>("SELECT id FROM orgs ORDER BY created_at LIMIT 1");
    let orgId = first[0]?.id;
    if (orgId) await this.db.query("UPDATE orgs SET name=$1 WHERE id=$2", [orgName, orgId]);
    else {
      orgId = newId("org");
      await this.db.query("INSERT INTO orgs (id, name) VALUES ($1,$2)", [orgId, orgName]);
    }
    const user = await this.insert(orgId, email, input.name, input.password, "owner");
    await this.evidence.append({ orgId, actor: `user:${user.id}`, scopes: [] }, "access.changed", user.id, {
      action: "setup.owner_created",
    });
    return user;
  }

  /** Adds a user directly (admins, tests, scripts). */
  async create(
    ctx: OrgContext,
    input: { email: string; name: string; password: string; role: Role },
  ): Promise<User> {
    requireScope(ctx, "admin");
    validatePassword(input.password);
    const user = await this.insert(ctx.orgId, normEmail(input.email), input.name, input.password, input.role);
    await this.evidence.append(ctx, "access.changed", user.id, { action: "user.created", role: user.role });
    return user;
  }

  private async insert(
    orgId: string,
    email: string,
    name: string,
    password: string,
    role: Role,
  ): Promise<User> {
    const existing = await this.db.query("SELECT 1 FROM users WHERE email=$1", [email]);
    if (existing.length) throw new ValidationError("a user with this email already exists");
    const id = newId("usr");
    const rows = await this.db.query<UserRow>(
      "INSERT INTO users (id, org_id, email, name, password_hash, role) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *",
      [id, orgId, email, name.trim() || email, await hashPassword(password), role],
    );
    return toUser(rows[0] as UserRow);
  }

  async list(ctx: OrgContext): Promise<User[]> {
    requireScope(ctx, "read");
    const rows = await this.db.query<UserRow>("SELECT * FROM users WHERE org_id=$1 ORDER BY created_at", [
      ctx.orgId,
    ]);
    return rows.map(toUser);
  }

  async get(ctx: OrgContext, id: string): Promise<User> {
    const rows = await this.db.query<UserRow>("SELECT * FROM users WHERE id=$1 AND org_id=$2", [
      id,
      ctx.orgId,
    ]);
    if (!rows[0]) throw new NotFoundError("user", id);
    return toUser(rows[0]);
  }

  /** Checks email + password. Returns null on any failure without saying which part was wrong. */
  async verifyPassword(email: string, password: string): Promise<User | null> {
    let e: string;
    try {
      e = normEmail(email);
    } catch {
      return null;
    }
    const rows = await this.db.query<UserRow>("SELECT * FROM users WHERE email=$1", [e]);
    const row = rows[0];
    if (!row) {
      dummyHash ??= hashPassword(randomBytes(16).toString("hex"));
      await checkPassword(password, await dummyHash);
      return null;
    }
    const ok = await checkPassword(password, row.password_hash);
    if (!ok || row.disabled_at) return null;
    return toUser(row);
  }

  /** Returns the plaintext session token once; only its hash is stored. */
  async createSession(user: User): Promise<{ token: string; expiresAt: string }> {
    const token = `qvs_${randomBytes(32).toString("base64url")}`;
    const expiresAt = new Date(Date.now() + SESSION_HOURS * 3600_000).toISOString();
    await this.db.query(
      "INSERT INTO sessions (token_hash, user_id, org_id, expires_at) VALUES ($1,$2,$3,$4)",
      [sha256(token), user.id, user.orgId, expiresAt],
    );
    return { token, expiresAt };
  }

  async authenticateSession(token: string): Promise<(OrgContext & { user: User }) | null> {
    if (!token.startsWith("qvs_")) return null;
    const rows = await this.db.query<UserRow>(
      `SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token_hash=$1 AND s.expires_at > now() AND u.disabled_at IS NULL`,
      [sha256(token)],
    );
    const row = rows[0];
    if (!row) return null;
    const user = toUser(row);
    return { orgId: user.orgId, actor: `user:${user.id}`, scopes: ROLE_SCOPES[user.role], user };
  }

  async endSession(token: string): Promise<void> {
    await this.db.query("DELETE FROM sessions WHERE token_hash=$1", [sha256(token)]);
  }

  /** Returns the plaintext invite token once. The link is shown to the admin to pass on. */
  async createInvite(
    ctx: OrgContext,
    input: { email: string; role: Role },
  ): Promise<Invite & { token: string }> {
    requireScope(ctx, "admin");
    const email = normEmail(input.email);
    if (input.role === "owner") throw new ValidationError("owners cannot be invited; invite as admin");
    const id = newId("inv");
    const token = `qvi_${randomBytes(24).toString("base64url")}`;
    const expiresAt = new Date(Date.now() + INVITE_DAYS * 86400_000).toISOString();
    await this.db.query(
      "INSERT INTO invites (id, org_id, token_hash, email, role, invited_by, expires_at) VALUES ($1,$2,$3,$4,$5,$6,$7)",
      [id, ctx.orgId, sha256(token), email, input.role, ctx.actor, expiresAt],
    );
    await this.evidence.append(ctx, "access.changed", id, {
      action: "user.invited",
      email,
      role: input.role,
    });
    return { id, email, role: input.role, invitedBy: ctx.actor, expiresAt, acceptedAt: null, token };
  }

  async listInvites(ctx: OrgContext): Promise<Invite[]> {
    requireScope(ctx, "admin");
    const rows = await this.db.query<{
      id: string;
      email: string;
      role: string;
      invited_by: string;
      expires_at: string | Date;
      accepted_at: string | Date | null;
    }>("SELECT * FROM invites WHERE org_id=$1 ORDER BY created_at DESC", [ctx.orgId]);
    return rows.map((r) => ({
      id: r.id,
      email: r.email,
      role: Role.parse(r.role),
      invitedBy: r.invited_by,
      expiresAt: iso(r.expires_at),
      acceptedAt: r.accepted_at ? iso(r.accepted_at) : null,
    }));
  }

  async findInvite(token: string): Promise<{ id: string; orgId: string; email: string; role: Role } | null> {
    const rows = await this.db.query<{ id: string; org_id: string; email: string; role: string }>(
      "SELECT id, org_id, email, role FROM invites WHERE token_hash=$1 AND accepted_at IS NULL AND expires_at > now()",
      [sha256(token)],
    );
    const r = rows[0];
    return r ? { id: r.id, orgId: r.org_id, email: r.email, role: Role.parse(r.role) } : null;
  }

  async acceptInvite(token: string, input: { name: string; password: string }): Promise<User> {
    const inv = await this.findInvite(token);
    if (!inv) throw new ValidationError("invite is invalid or expired");
    validatePassword(input.password);
    const user = await this.insert(inv.orgId, inv.email, input.name, input.password, inv.role);
    await this.db.query("UPDATE invites SET accepted_at=now() WHERE id=$1", [inv.id]);
    await this.evidence.append(
      { orgId: inv.orgId, actor: `user:${user.id}`, scopes: [] },
      "access.changed",
      user.id,
      {
        action: "invite.accepted",
        inviteId: inv.id,
        role: user.role,
      },
    );
    return user;
  }

  async setRole(ctx: OrgContext, userId: string, role: Role): Promise<User> {
    requireScope(ctx, "admin");
    const user = await this.get(ctx, userId);
    if (user.role === "owner" && role !== "owner") await this.assertAnotherOwner(ctx, userId);
    await this.db.query("UPDATE users SET role=$1 WHERE id=$2 AND org_id=$3", [role, userId, ctx.orgId]);
    await this.evidence.append(ctx, "access.changed", userId, {
      action: "role.changed",
      from: user.role,
      to: role,
    });
    return { ...user, role };
  }

  async setDisabled(ctx: OrgContext, userId: string, disabled: boolean): Promise<User> {
    requireScope(ctx, "admin");
    const user = await this.get(ctx, userId);
    if (disabled && user.role === "owner") await this.assertAnotherOwner(ctx, userId);
    await this.db.query(
      `UPDATE users SET disabled_at=${disabled ? "now()" : "NULL"} WHERE id=$1 AND org_id=$2`,
      [userId, ctx.orgId],
    );
    if (disabled) await this.db.query("DELETE FROM sessions WHERE user_id=$1", [userId]);
    await this.evidence.append(ctx, "access.changed", userId, {
      action: disabled ? "user.disabled" : "user.enabled",
    });
    return { ...user, disabled };
  }

  private async assertAnotherOwner(ctx: OrgContext, userId: string): Promise<void> {
    const rows = await this.db.query(
      "SELECT 1 FROM users WHERE org_id=$1 AND role='owner' AND disabled_at IS NULL AND id<>$2",
      [ctx.orgId, userId],
    );
    if (!rows.length) throw new ValidationError("the team needs at least one active owner");
  }

  async changePassword(ctx: OrgContext, userId: string, current: string, next: string): Promise<void> {
    const user = await this.get(ctx, userId);
    if (ctx.actor !== `user:${userId}`) throw new ValidationError("you can only change your own password");
    if (!(await this.verifyPassword(user.email, current)))
      throw new ValidationError("current password is wrong");
    validatePassword(next);
    await this.db.query("UPDATE users SET password_hash=$1 WHERE id=$2", [await hashPassword(next), userId]);
    await this.db.query("DELETE FROM sessions WHERE user_id=$1", [userId]);
  }

  /** Monthly AI spend cap in USD for the org. null removes the cap. */
  async setLlmBudget(ctx: OrgContext, usd: number | null): Promise<void> {
    requireScope(ctx, "admin");
    if (usd !== null && (!Number.isFinite(usd) || usd < 0)) throw new ValidationError("budget must be >= 0");
    await this.db.query("UPDATE orgs SET llm_budget_usd=$1 WHERE id=$2", [usd, ctx.orgId]);
    await this.evidence.append(ctx, "access.changed", ctx.orgId, { action: "llm_budget.changed", usd });
  }

  async llmUsage(ctx: OrgContext): Promise<{ budgetUsd: number | null; spentThisMonthUsd: number }> {
    return llmUsage(this.db, ctx.orgId);
  }
}

/** Budget and this calendar month's (UTC) AI spend for one org. */
export async function llmUsage(
  db: Db,
  orgId: string,
): Promise<{ budgetUsd: number | null; spentThisMonthUsd: number }> {
  const rows = await db.query<{ budget: string | number | null; spent: string | number | null }>(
    `SELECT o.llm_budget_usd AS budget,
       (SELECT COALESCE(SUM(cost_usd),0) FROM llm_calls c
        WHERE c.org_id=o.id AND c.created_at >= date_trunc('month', now())) AS spent
     FROM orgs o WHERE o.id=$1`,
    [orgId],
  );
  const r = rows[0];
  return {
    budgetUsd: r?.budget === null || r?.budget === undefined ? null : Number(r.budget),
    spentThisMonthUsd: Number(r?.spent ?? 0),
  };
}
