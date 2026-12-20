import { describe, expect, it } from "vitest";
import { z } from "zod";
import { ValidationError } from "../context.js";
import { BudgetExceededError, FakeLLM, ModelGateway } from "../llm/index.js";
import { createTestEnv } from "../testing.js";
import { checkPassword, hashPassword, ROLE_SCOPES } from "./users.js";

const PW = "correct horse battery";

describe("passwords", () => {
  it("hashes with scrypt and verifies", async () => {
    const h = await hashPassword(PW);
    expect(h.startsWith("scrypt$")).toBe(true);
    expect(h).not.toContain(PW);
    expect(await checkPassword(PW, h)).toBe(true);
    expect(await checkPassword("wrong password!!", h)).toBe(false);
    expect(await checkPassword(PW, "garbage")).toBe(false);
  });
});

describe("UserService", () => {
  it("first-run setup creates an owner once", async () => {
    const env = await createTestEnv();
    const owner = await env.core.users.setup({
      orgName: "Acme Bank",
      email: "Dana@Acme.test",
      name: "Dana",
      password: PW,
    });
    expect(owner.role).toBe("owner");
    expect(owner.email).toBe("dana@acme.test");
    await expect(
      env.core.users.setup({ orgName: "x", email: "b@acme.test", name: "B", password: PW }),
    ).rejects.toBeInstanceOf(ValidationError);
    await env.close();
  });

  it("signs in, issues sessions with role scopes, and signs out", async () => {
    const env = await createTestEnv();
    const u = await env.core.users.create(env.ctx, {
      email: "qa@acme.test",
      name: "QA",
      password: PW,
      role: "qa",
    });
    expect(await env.core.users.verifyPassword("qa@acme.test", "nope nope nope")).toBeNull();
    expect(await env.core.users.verifyPassword("nobody@acme.test", PW)).toBeNull();
    const signedIn = await env.core.users.verifyPassword("QA@acme.test", PW);
    expect(signedIn?.id).toBe(u.id);
    const s = await env.core.users.createSession(u);
    const ctx = await env.core.users.authenticateSession(s.token);
    expect(ctx?.scopes).toEqual(ROLE_SCOPES.qa);
    expect(ctx?.actor).toBe(`user:${u.id}`);
    expect(await env.core.users.authenticateSession("qvs_forged")).toBeNull();
    await env.core.users.endSession(s.token);
    expect(await env.core.users.authenticateSession(s.token)).toBeNull();
    await env.close();
  });

  it("rejects short passwords and duplicate emails", async () => {
    const env = await createTestEnv();
    await expect(
      env.core.users.create(env.ctx, { email: "a@acme.test", name: "A", password: "short", role: "qa" }),
    ).rejects.toThrow(/at least 12/);
    await env.core.users.create(env.ctx, { email: "a@acme.test", name: "A", password: PW, role: "qa" });
    await expect(
      env.core.users.create(env.ctx, { email: "A@acme.test", name: "A2", password: PW, role: "qa" }),
    ).rejects.toThrow(/already exists/);
    await env.close();
  });

  it("invites: one-time token, role kept, evidence recorded", async () => {
    const env = await createTestEnv();
    const inv = await env.core.users.createInvite(env.ctx, { email: "dev@acme.test", role: "developer" });
    expect(inv.token.startsWith("qvi_")).toBe(true);
    expect((await env.core.users.findInvite(inv.token))?.email).toBe("dev@acme.test");
    const u = await env.core.users.acceptInvite(inv.token, { name: "Dev", password: PW });
    expect(u.role).toBe("developer");
    expect(u.orgId).toBe(env.ctx.orgId);
    await expect(env.core.users.acceptInvite(inv.token, { name: "Again", password: PW })).rejects.toThrow(
      /invalid/,
    );
    await expect(
      env.core.users.createInvite(env.ctx, { email: "x@acme.test", role: "owner" }),
    ).rejects.toThrow();
    const ev = await env.core.evidence.list(env.ctx, {});
    expect(ev.filter((e) => e.kind === "access.changed").length).toBeGreaterThanOrEqual(2);
    await env.close();
  });

  it("non-admins cannot manage people", async () => {
    const env = await createTestEnv();
    const qa = { ...env.ctx, scopes: ROLE_SCOPES.qa };
    await expect(env.core.users.createInvite(qa, { email: "x@acme.test", role: "viewer" })).rejects.toThrow(
      /scope/,
    );
    await expect(env.core.users.setLlmBudget(qa, 5)).rejects.toThrow(/scope/);
    await env.close();
  });

  it("keeps at least one active owner; disabling ends sessions", async () => {
    const env = await createTestEnv();
    const owner = await env.core.users.create(env.ctx, {
      email: "o@acme.test",
      name: "O",
      password: PW,
      role: "owner",
    });
    await expect(env.core.users.setRole(env.ctx, owner.id, "admin")).rejects.toThrow(/owner/);
    await expect(env.core.users.setDisabled(env.ctx, owner.id, true)).rejects.toThrow(/owner/);
    const qa = await env.core.users.create(env.ctx, {
      email: "q@acme.test",
      name: "Q",
      password: PW,
      role: "qa",
    });
    const s = await env.core.users.createSession(qa);
    await env.core.users.setDisabled(env.ctx, qa.id, true);
    expect(await env.core.users.authenticateSession(s.token)).toBeNull();
    expect(await env.core.users.verifyPassword("q@acme.test", PW)).toBeNull();
    const promoted = await env.core.users.setRole(env.ctx, qa.id, "viewer");
    expect(promoted.role).toBe("viewer");
    await env.close();
  });

  it("monthly AI budget blocks calls once spent", async () => {
    const env = await createTestEnv();
    const fake = new FakeLLM().on("t", () => ({ ok: true }));
    const gw = new ModelGateway(fake, env.core.db);
    const req = {
      purpose: "t",
      system: "s",
      prompt: "p",
      schema: z.object({ ok: z.boolean() }),
      orgId: env.ctx.orgId,
    };
    await gw.generate(req); // no budget: allowed
    await env.core.users.setLlmBudget(env.ctx, 0.5);
    await env.core.db.query(
      "INSERT INTO llm_calls (id, org_id, purpose, model, input_tokens, output_tokens, cost_usd) VALUES ('llm_x',$1,'t','m',1,1,0.6)",
      [env.ctx.orgId],
    );
    const usage = await env.core.users.llmUsage(env.ctx);
    expect(usage.budgetUsd).toBe(0.5);
    expect(usage.spentThisMonthUsd).toBeGreaterThanOrEqual(0.6);
    await expect(gw.generate(req)).rejects.toBeInstanceOf(BudgetExceededError);
    await env.core.users.setLlmBudget(env.ctx, null);
    await expect(gw.generate(req)).resolves.toBeTruthy();
    await env.close();
  });
});
