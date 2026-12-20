import { mask, type ResultStatus, type StepLog, sha256, type UiTestDefinition } from "@qualvane/core";
import type { Browser } from "playwright-core";
import { blockWrites, describeStep, launchBrowser, performStep } from "./browser.js";
import type { ExecuteResult } from "./execute.js";

export interface UiExecuteOptions {
  baseUrl: string;
  browser?: Browser;
  timeoutMs?: number;
  /** Capture a PNG screenshot on failure (base64 in the log). Default true. */
  screenshotOnFailure?: boolean;
  /** Safe mode: block any request that could change data and report the test as skipped if one is tried. */
  readOnly?: boolean;
}

/** Runs a UI test in a fresh browser context. Stops at the first failing step. */
export async function executeUiTest(
  def: UiTestDefinition,
  opts: UiExecuteOptions,
): Promise<ExecuteResult & { screenshot?: string }> {
  const own = !opts.browser;
  const browser = opts.browser ?? (await launchBrowser());
  const context = await browser.newContext();
  const blocked = opts.readOnly ? await blockWrites(context) : null;
  const page = await context.newPage();
  const logs: StepLog[] = [];
  const started = performance.now();
  let status: ResultStatus = "passed";
  let signature: string | null = null;
  let screenshot: string | undefined;
  try {
    const steps =
      def.steps[0]?.action === "goto" ? def.steps : [{ action: "goto" as const, value: "/" }, ...def.steps];
    for (const s of steps) {
      const t0 = performance.now();
      const log: StepLog = {
        step: describeStep(s),
        request: {
          method: "UI",
          url: page.url() === "about:blank" ? opts.baseUrl : page.url(),
          headers: {},
          body: mask(s),
        },
        response: null,
        assertions: [],
        error: null,
      };
      try {
        await performStep(page, opts.baseUrl, s, opts.timeoutMs ?? 8000);
        log.assertions.push({ name: describeStep(s), ok: true, expected: "ok", actual: "ok" });
        log.response = { status: 200, headers: {}, durationMs: Math.round(performance.now() - t0) };
        logs.push(log);
      } catch (e) {
        const msg = (e as Error).message.split("\n")[0]!.slice(0, 400);
        const isAssert = s.action.startsWith("expect");
        if (isAssert)
          log.assertions.push({
            name: describeStep(s),
            ok: false,
            expected: s.text ?? s.value ?? s.name ?? "visible",
            actual: msg,
          });
        else log.error = `UiActionError: ${msg}`;
        logs.push(log);
        status = isAssert ? "failed" : "error";
        signature = sha256(
          JSON.stringify({
            ui: true,
            action: s.action,
            role: s.role,
            name: s.name,
            label: s.label,
            text: s.text,
          }),
        ).slice(0, 16);
        if (opts.screenshotOnFailure !== false) {
          screenshot = (await page.screenshot({ type: "png" }).catch(() => undefined))?.toString("base64");
        }
        break;
      }
    }
  } finally {
    await context.close();
    if (own) await browser.close();
  }
  if (blocked?.length) return safeModeStop(blocked, logs, started);
  return {
    status,
    durationMs: Math.round(performance.now() - started),
    logs,
    failureSignature: signature,
    ...(screenshot ? { screenshot } : {}),
  };
}

/** Result for a test that tried to change data while safe mode was on: skipped, with what was blocked. */
export function safeModeStop(blocked: string[], logs: StepLog[], started: number): ExecuteResult {
  const unique = [...new Set(blocked)];
  return {
    status: "skipped",
    durationMs: Math.round(performance.now() - started),
    logs: [
      ...logs,
      {
        step: "safe mode",
        request: { method: "UI", url: unique[0]?.split(" ")[1] ?? "", headers: {} },
        response: null,
        assertions: [],
        error: `SafeModeBlocked: the page tried to change data and safe mode stopped it: ${unique.slice(0, 5).join(", ")}`,
      },
    ],
    failureSignature: null,
  };
}
