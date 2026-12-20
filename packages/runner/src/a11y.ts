import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { type A11yTestDefinition, type StepLog, sha256 } from "@qualvane/core";
import type { Browser, Page } from "playwright-core";
import { blockWrites, describeStep, launchBrowser, performStep } from "./browser.js";
import type { ExecuteResult } from "./execute.js";
import { safeModeStop } from "./ui.js";

const require = createRequire(import.meta.url);
let axeSource: string | null = null;
function axe(): string {
  axeSource ??= readFileSync(require.resolve("axe-core/axe.min.js"), "utf8");
  return axeSource;
}

export type Impact = "minor" | "moderate" | "serious" | "critical";
const RANK: Record<Impact, number> = { minor: 0, moderate: 1, serious: 2, critical: 3 };

export interface A11yViolation {
  page: string;
  rule: string;
  impact: Impact;
  help: string;
  helpUrl: string;
  wcag: string[];
  /** CSS targets of affected elements (max 10). */
  targets: string[];
  /** Short HTML snippet of the first element. */
  example: string;
}

const TAGS = {
  wcag21aa: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"],
  wcag22aa: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"],
};

/** Runs axe-core on the current page. Page content is data; we only read axe's structured result. */
export async function axeScan(
  page: Page,
  standard: A11yTestDefinition["standard"] = "wcag22aa",
): Promise<A11yViolation[]> {
  await page.addScriptTag({ content: axe() });
  const res = (await page.evaluate(async (tags) => {
    // biome-ignore lint/suspicious/noExplicitAny: axe is injected at runtime
    const r = await (globalThis as any).axe.run((globalThis as any).document, {
      runOnly: { type: "tag", values: tags },
      resultTypes: ["violations"],
    });
    return r.violations.map(
      (v: {
        id: string;
        impact: string;
        help: string;
        helpUrl: string;
        tags: string[];
        nodes: { target: string[]; html: string }[];
      }) => ({
        rule: v.id,
        impact: v.impact,
        help: v.help,
        helpUrl: v.helpUrl,
        wcag: v.tags.filter((t) => /^wcag\d/.test(t)),
        targets: v.nodes.slice(0, 10).map((n) => n.target.join(" ")),
        example: (v.nodes[0]?.html ?? "").slice(0, 200),
      }),
    );
  }, TAGS[standard])) as Omit<A11yViolation, "page">[];
  const url = new URL(page.url());
  return res.map((v) => ({ ...v, page: url.pathname + url.search }));
}

/** WCAG success criterion from an axe tag, e.g. wcag143 -> 1.4.3. */
export function wcagCriteria(tags: string[]): string[] {
  return tags
    .map((t) => /^wcag(\d)(\d)(\d+)$/.exec(t))
    .filter((m): m is RegExpExecArray => !!m)
    .map((m) => `${m[1]}.${m[2]}.${m[3]}`);
}

export async function executeA11yTest(
  def: A11yTestDefinition,
  opts: { baseUrl: string; browser?: Browser; timeoutMs?: number; readOnly?: boolean },
): Promise<ExecuteResult & { violations: A11yViolation[] }> {
  const own = !opts.browser;
  const browser = opts.browser ?? (await launchBrowser());
  const context = await browser.newContext();
  const blocked = opts.readOnly ? await blockWrites(context) : null;
  const page = await context.newPage();
  const logs: StepLog[] = [];
  const violations: A11yViolation[] = [];
  const started = performance.now();
  let status: ExecuteResult["status"] = "passed";
  let signature: string | null = null;
  try {
    for (const s of def.setup) {
      try {
        await performStep(page, opts.baseUrl, s, opts.timeoutMs ?? 8000);
      } catch (e) {
        logs.push({
          step: `setup: ${describeStep(s)}`,
          request: { method: "UI", url: page.url(), headers: {}, body: s },
          response: null,
          assertions: [],
          error: `UiActionError: ${(e as Error).message.split("\n")[0]}`,
        });
        if (blocked?.length) return { ...safeModeStop(blocked, logs, started), violations };
        status = "error";
        signature = sha256(`a11y-setup:${describeStep(s)}`).slice(0, 16);
        return {
          status,
          durationMs: Math.round(performance.now() - started),
          logs,
          failureSignature: signature,
          violations,
        };
      }
    }
    const failing: string[] = [];
    for (const path of def.pages) {
      const t0 = performance.now();
      const url = new URL(path, opts.baseUrl).toString();
      const log: StepLog = {
        step: `check ${path} against ${def.standard.toUpperCase()}`,
        request: { method: "UI", url, headers: {} },
        response: null,
        assertions: [],
        error: null,
      };
      try {
        const res = await page.goto(url, { timeout: opts.timeoutMs ?? 8000 });
        log.response = {
          status: res?.status() ?? 0,
          headers: {},
          durationMs: Math.round(performance.now() - t0),
        };
        const found = (await axeScan(page, def.standard)).filter((v) => !def.ignoreRules.includes(v.rule));
        violations.push(...found);
        for (const v of found) {
          const blocking = RANK[v.impact] >= RANK[def.failOn];
          log.assertions.push({
            name: `${v.rule} (${v.impact}${wcagCriteria(v.wcag).length ? `, WCAG ${wcagCriteria(v.wcag).join(", ")}` : ""})`,
            ok: !blocking,
            expected: "no violations",
            actual: `${v.help}: ${v.targets.length} element(s), e.g. ${v.targets[0] ?? ""}`,
          });
          if (blocking) failing.push(`${path}:${v.rule}`);
        }
        if (found.length === 0)
          log.assertions.push({ name: "no WCAG violations", ok: true, expected: 0, actual: 0 });
      } catch (e) {
        log.error = `UiActionError: ${(e as Error).message.split("\n")[0]}`;
        status = "error";
      }
      logs.push(log);
    }
    if (status !== "error" && failing.length) {
      status = "failed";
      signature = sha256(`a11y:${failing.sort().join(",")}`).slice(0, 16);
    } else if (status === "error") signature = sha256(`a11y-error:${def.pages.join(",")}`).slice(0, 16);
  } finally {
    await context.close();
    if (own) await browser.close();
  }
  if (blocked?.length) return { ...safeModeStop(blocked, logs, started), violations };
  return {
    status,
    durationMs: Math.round(performance.now() - started),
    logs,
    failureSignature: signature,
    violations,
  };
}
