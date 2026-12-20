import { createOfflineLLM } from "@qualvane/agents";
import { DEMO_TOKEN, type DemoBank, demoBankOpenApi, startDemoBank } from "@qualvane/demo-bank";
import { Platform } from "@qualvane/platform";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../app.js";
import { bootstrapIfEmpty } from "../config.js";

let platform: Platform;
let app: ReturnType<typeof createApp>;
let cookie: string;
let bank: DemoBank;

beforeAll(async () => {
  platform = await Platform.create({ evidenceSigningKey: "k", llm: createOfflineLLM() });
  const key = (await bootstrapIfEmpty(platform))!;
  app = createApp(platform);
  bank = await startDemoBank({ bugs: { negativeTransfer: true } });
  const res = await app.request("/console/login", { method: "POST", body: new URLSearchParams({ key }) });
  expect(res.status).toBe(302);
  cookie = res.headers.get("set-cookie")!.split(";")[0]!;
  expect(res.headers.get("set-cookie")).toMatch(/HttpOnly/i);
});
afterAll(async () => {
  await bank.close();
  await platform.close();
});

const get = (path: string) => app.request(path, { headers: { cookie } });
const post = (path: string, form: Record<string, string> = {}) =>
  app.request(path, { method: "POST", headers: { cookie }, body: new URLSearchParams(form) });

describe("console", () => {
  it("redirects to login without a session and rejects bad keys", async () => {
    expect((await app.request("/console")).headers.get("location")).toBe("/console/login");
    const bad = await app.request("/console/login", {
      method: "POST",
      body: new URLSearchParams({ key: "nope" }),
    });
    expect(bad.headers.get("location")).toBe("/console/login?e=1");
    expect((await app.request("/console/assets/qualvane-mark.svg")).status).toBe(200);
  });

  it("safe mode skips tests that would change data", async () => {
    const created = await post("/console/projects", {
      name: "Live data app",
      baseUrl: bank.url,
      openapi: JSON.stringify(demoBankOpenApi),
      safeMode: "1",
    });
    const projectPath = created.headers.get("location")!;
    const projectId = projectPath.split("/").pop()!;
    expect(await (await get(projectPath)).text()).toContain("Safe mode: read-only");
    await post(`/console/projects/${projectId}/generate`);
    await post(`/console/projects/${projectId}/approve-drafts`);
    const before = await (await get(projectPath)).text();
    expect(before).toMatch(/\d+ would change data and will be skipped/);
    const run = await post(`/console/projects/${projectId}/run`, {
      targetUrl: bank.url,
      authHeader: `Bearer ${DEMO_TOKEN}`,
    });
    const runPage = await (await get(run.headers.get("location")!)).text();
    expect(runPage).toMatch(/Safe mode skipped \d+ tests? that would change data/);
    expect(runPage).toContain("Safe mode: this test would change data (POST /transfers changes data)");

    const off = await post(`/console/projects/${projectId}/safe-mode`, { on: "0" });
    expect(off.headers.get("location")).toContain("Safe%20mode%20is%20off");
    expect(await (await get(projectPath)).text()).not.toContain("Safe mode: read-only");
  });

  it("guides project setup and applies a requirement rewrite", async () => {
    const created = await post("/console/projects", { name: "SelfRealty" });
    const projectPath = created.headers.get("location")!;
    const projectId = projectPath.split("/").pop()!;
    let page = await (await get(projectPath)).text();
    expect(page).toContain("Set up this project · 0 of 6 done");
    expect(page).toContain("<strong>Next:</strong> Tell us where the app runs");

    await post(`/console/projects/${projectId}/settings`, {
      name: "SelfRealty",
      baseUrl: "http://localhost:8081",
    });
    page = await (await get(projectPath)).text();
    expect(page).toContain("Testing http://localhost:8081");
    expect(page).toContain("<strong>Next:</strong> Add what the app should do");

    const r = await post("/console/requirements", {
      projectId,
      title: "As a buyer I can save a listing to my favourites",
      description: "It should be quick.",
    });
    const reqPath = r.headers.get("location")!;
    const before = await (await get(reqPath)).text();
    const reviewId = /\/console\/reviews\/([^/]+)\/apply/.exec(before)![1]!;
    const applied = await post(`/console/reviews/${reviewId}/apply`);
    const flash = decodeURIComponent(applied.headers.get("location")!.split("?m=")[1]!);
    expect(flash).toMatch(/^Rewrite applied\. Score (\d+) → (\d+)\/100\. Fill in the \[bracketed\] blanks/);
    const [, from, to] = /Score (\d+) → (\d+)/.exec(flash)!;
    expect(Number(to)).toBeGreaterThan(Number(from));
    const after = await (await get(reqPath)).text();
    expect(after).toContain(
      "As a buyer, I want to save a listing to my favourites so that [business benefit].",
    );
    expect(after).toContain("Scenario: Happy path");

    const reqId = reqPath.split("/").pop()!;
    const saved = await post(`/console/requirements/${reqId}/edit`, {
      title: "As a buyer I can save a listing to my favourites",
      description:
        "As a buyer, I want to save a listing to my favourites so that I can compare homes later.\nErrors: invalid input returns a field-level message.\nSecurity: only signed-in users may do this.\nPerformance: confirmation within 2 seconds. Accessibility: WCAG 2.2 AA.",
      acceptanceCriteria:
        "Scenario: Save\n  Given a buyer who is signed in\n  When they save a listing\n  Then it appears on their favourites page",
    });
    const savedFlash = decodeURIComponent(saved.headers.get("location")!.split("?m=")[1]!);
    expect(savedFlash).toMatch(/^Saved\. Score \d+ → \d+\/100\.$/);
  });

  it("walks the whole flow through the UI", async () => {
    const created = await post("/console/projects", {
      name: "Bank <script>alert(1)</script>",
      baseUrl: bank.url,
      openapi: JSON.stringify(demoBankOpenApi),
    });
    const projectPath = created.headers.get("location")!;
    const projectId = projectPath.split("/").pop()!;
    const page = await (await get(projectPath)).text();
    expect(page).toContain("Bank &lt;script&gt;");
    expect(page).not.toContain("<script>alert");
    expect(page).toContain("Qualvane");

    const r = await post("/console/requirements", {
      projectId,
      title: "Transfer money",
      description: "fast and easy",
    });
    const reqPage = await (await get(r.headers.get("location")!)).text();
    expect(reqPage).toContain("Findings");
    expect(reqPage).toMatch(/Create draft tests from these criteria/);
    expect(reqPage).toContain("Apply rewrite and review again");

    await post(`/console/projects/${projectId}/generate`);
    await post(`/console/projects/${projectId}/approve-drafts`);
    const run = await post(`/console/projects/${projectId}/run`, {
      targetUrl: bank.url,
      authHeader: `Bearer ${DEMO_TOKEN}`,
    });
    const runPage = await (await get(run.headers.get("location")!)).text();
    expect(runPage).toContain("accepted a request it must reject");
    expect(runPage).not.toContain(DEMO_TOKEN);

    const board = await (await get("/console/defects")).text();
    expect(board).toContain("DEF-1");
    bank.bugs.negativeTransfer = false;
    const v = await post("/console/defects/DEF-1/verify", { authHeader: `Bearer ${DEMO_TOKEN}` });
    const defectPage = await (await get(v.headers.get("location")!)).text();
    expect(defectPage).toContain("Fix verified");
    expect(defectPage).toMatch(/closed/);

    const ev = await (await get("/console/evidence")).text();
    expect(ev).toContain("Intact");

    // Change review from a pasted diff, then run only the selected tests
    const diff =
      "diff --git a/src/transfers.ts b/src/transfers.ts\n--- a/src/transfers.ts\n+++ b/src/transfers.ts\n@@ -1,2 +1,1 @@\n-  if (amount <= 0) return bad();\n   book();\n";
    const ch = await post(`/console/projects/${projectId}/changes`, { title: "Allow zero <b>", diff });
    expect(ch.status).toBe(302);
    const chPage = await (await get(ch.headers.get("location")!)).text();
    expect(chPage).toContain("A money boundary check was removed.");
    expect(chPage).toContain("Allow zero &lt;b&gt;");
    expect(chPage).toContain("Run the");
    const vr = await post(`${ch.headers.get("location")!}/verify`, { authHeader: `Bearer ${DEMO_TOKEN}` });
    expect(vr.headers.get("location")).toMatch(/\/console\/runs\//);
    const proj = await (await get(`/console/projects/${projectId}`)).text();
    expect(proj).toContain("Code changes");
  });

  it("creates, runs and deletes a schedule and adds a webhook", async () => {
    const created = await post("/console/projects", { name: "Scheduled", baseUrl: bank.url });
    const projectPath = created.headers.get("location")!;
    const projectId = projectPath.split("/").pop()!;
    const res = await post(`/console/projects/${projectId}/schedules`, {
      name: "Nightly",
      cron: "0 2 * * *",
    });
    expect(decodeURIComponent(res.headers.get("location")!)).toContain("Next run");
    const page = await (await get(projectPath)).text();
    expect(page).toContain("Nightly");
    const id = /\/console\/schedules\/(sch_[a-z0-9]+)\/run/.exec(page)![1]!;
    expect((await post(`/console/schedules/${id}/run`)).status).toBe(302);
    expect((await post(`/console/schedules/${id}/toggle`)).status).toBe(302);
    expect(await (await get(projectPath)).text()).toContain("paused");
    await post(`/console/schedules/${id}/delete`);
    expect(await (await get(projectPath)).text()).not.toContain(`schedules/${id}`);
    const body = new URLSearchParams([
      ["url", "http://127.0.0.1:9/hook"],
      ["events", "run.failed"],
      ["events", "defect.created"],
    ]);
    const hook = await app.request("/console/team/webhooks", { method: "POST", headers: { cookie }, body });
    const html = await hook.text();
    expect(html).toContain("whsec_");
    expect(html).toContain("run.failed, defect.created");
  });
});

describe("learn page", () => {
  it("imports stories and migrates tests from uploaded files", async () => {
    const created = await post("/console/projects", { name: "Learn UI" });
    const id = created.headers.get("location")!.split("/").pop()!;
    expect(await (await get(`/console/projects/${id}`)).text()).toContain(`/console/projects/${id}/learn`);
    const page = await (await get(`/console/projects/${id}/learn`)).text();
    expect(page).toContain("Learn the business, code and tests");
    expect(page).toContain(`qualvane learn ${id}`);

    const stories = new FormData();
    stories.set("file", new File(["Key,Summary\nPAY-1,Transfer money\n"], "stories.csv"));
    stories.set("review", "1");
    const r1 = await app.request(`/console/projects/${id}/learn/stories`, {
      method: "POST",
      headers: { cookie },
      body: stories,
    });
    expect(decodeURIComponent(r1.headers.get("location")!)).toMatch(
      /Imported 1 stories from stories\.csv; 0 already present\. Average readiness \d+\/100/,
    );

    const tests = new FormData();
    tests.append(
      "files",
      new File(["Feature: Pay\n Scenario: PAY-1 transfer\n  When I pay\n  Then done\n"], "pay.feature"),
    );
    tests.append("files", new File(["Title,Steps\nRefund,Click refund\n"], "plan.csv"));
    const r2 = await app.request(`/console/projects/${id}/learn/tests`, {
      method: "POST",
      headers: { cookie },
      body: tests,
    });
    expect(decodeURIComponent(r2.headers.get("location")!)).toContain(
      "Migrated 2 tests; 0 duplicates skipped; 1 linked to stories",
    );
    expect(await (await get(`/console/projects/${id}/learn`)).text()).toContain("2 migrated");
  });
});
