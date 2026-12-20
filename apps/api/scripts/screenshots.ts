/** Seeds a demo workspace in-process and captures console screenshots: npx tsx apps/api/scripts/screenshots.ts <outDir> */
import { mkdirSync } from "node:fs";
import { serve } from "@hono/node-server";
import { createOfflineLLM, UI_EXPLORE_PURPOSE } from "@qualvane/agents";
import type { OrgContext, UiStep } from "@qualvane/core";
import { DEMO_TOKEN, demoBankOpenApi, startDemoBank } from "@qualvane/demo-bank";
import { Platform } from "@qualvane/platform";
import { launchBrowser } from "@qualvane/runner";
import { createApp } from "../src/app.js";

const out = process.argv[2] ?? "out/screenshots";
mkdirSync(out, { recursive: true });

const plan: UiStep[] = [
  { action: "fill", label: "Username", value: "noa" },
  { action: "fill", label: "Password", value: "demo" },
  { action: "click", role: "button", name: "Sign in" },
  { action: "click", role: "link", name: "New transfer" },
  { action: "select", label: "To account", value: "acc-1002" },
  { action: "fill", label: "Amount", value: "-5" },
  { action: "click", role: "button", name: "Send transfer" },
  { action: "expectText", role: "alert", text: "Enter an amount greater than 0." },
];
const llm = createOfflineLLM();
let i = 0;
llm.on(UI_EXPLORE_PURPOSE, () => {
  const step = plan[i++];
  const title = "Web app rejects a negative transfer";
  return step
    ? { thought: "next", done: false, step, title }
    : { thought: "done", done: true, step: null, title };
});

const platform = await Platform.create({ evidenceSigningKey: "screens", llm });
const org = await platform.core.orgs.createOrg("Acme Bank");
const ctx: OrgContext = { orgId: org.id, actor: "user:founder", scopes: ["admin"] };
// Screenshot-only account in a throwaway in-memory database.
const login = { email: "dana@acme.test", password: "screenshots-only-pass" };
await platform.core.users.create(ctx, { ...login, name: "Dana Mizrahi", role: "owner" });
await platform.core.users.createInvite(ctx, { email: "omer@acme.test", role: "qa" });
const bank = await startDemoBank({ bugs: { negativeTransfer: true } });

const project = await platform.createProject(ctx, {
  name: "Demo Bank",
  baseUrl: bank.url,
  openapi: demoBankOpenApi,
});
const req = await platform.addRequirement(ctx, {
  projectId: project.id,
  title: "As a customer I can transfer money between my accounts",
  description: "Transfers should be fast and easy.",
});
const review = await platform.reviewRequirement(ctx, req.id);
await platform.acceptCriteria(ctx, review.id);
const cases = await platform.generateTestCases(ctx, project.id);
await platform.core.testCases.setStatusMany(
  ctx,
  cases.map((c) => c.id),
  "approved",
);
const ui = await platform.generateUiTest(ctx, project.id, {
  intent: "Log in as noa/demo, transfer -5 EUR to the other account; it must be rejected.",
  startPath: "/app/login",
});
await platform.core.testCases.setStatusMany(ctx, [ui.testCase.id], "approved");
const report = await platform.runTests(ctx, { projectId: project.id, authHeader: `Bearer ${DEMO_TOKEN}` });
await platform.security.scan(ctx, project.id, { path: process.cwd(), dependencies: false });

const server = serve({ fetch: createApp(platform).fetch, port: 0 });
await new Promise((r) => server.once("listening", r));
const port = (server.address() as { port: number }).port;
const base = `http://127.0.0.1:${port}`;

const browser = await launchBrowser();
const page = await (
  await browser.newContext({ viewport: { width: 1360, height: 900 }, deviceScaleFactor: 1 })
).newPage();
const shot = async (path: string, name: string, full = true) => {
  await page.goto(base + path);
  await page.screenshot({ path: `${out}/${name}.png`, fullPage: full });
  console.log(`${name}.png`);
};
await shot("/console/login", "01-login", false);
await page.fill("input[name=email]", login.email);
await page.fill("input[name=password]", login.password);
await page.click("button");
await page.waitForURL(/\/console\/?$/);
await shot("/console", "02-projects", false);
await shot(`/console/projects/${project.id}`, "03-project");
await shot(`/console/requirements/${req.id}`, "04-requirement-review");
await shot(`/console/runs/${report.run.id}`, "05-run");
await shot("/console/defects", "06-defect-board", false);
if (report.defects[0]) await shot(`/console/defects/${report.defects[0].defect.id}`, "07-defect");
await shot("/console/evidence", "08-evidence");
await shot("/console/team", "09-team");
await shot("/", "00-landing");

await browser.close();
server.close();
await bank.close();
await platform.close();
