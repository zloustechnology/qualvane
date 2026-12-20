import { existsSync } from "node:fs";
import { allowRequestInSafeMode, type UiStep } from "@qualvane/core";
import { type Browser, type BrowserContext, chromium, type Locator, type Page } from "playwright-core";

/** Finds a Chrome/Chromium binary: CHROME_PATH, then common install locations. */
export function findChrome(): string | null {
  const candidates = [
    process.env.CHROME_PATH,
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "C:\\\\Program Files\\\\Google\\\\Chrome\\\\Application\\\\chrome.exe",
  ];
  return candidates.find((p): p is string => !!p && existsSync(p)) ?? null;
}

export async function launchBrowser(): Promise<Browser> {
  const executablePath = findChrome();
  if (!executablePath) throw new Error("No Chrome found. Install Chrome or set CHROME_PATH.");
  return chromium.launch({ executablePath, headless: true, args: ["--no-sandbox"] });
}

/**
 * Safe mode backstop: aborts every request from the page that could change data (anything but
 * GET/HEAD/OPTIONS, except sign-in calls), including calls to other hosts such as Supabase or Firebase.
 * Returns the live list of blocked requests ("POST https://…").
 */
export async function blockWrites(context: BrowserContext): Promise<string[]> {
  const blocked: string[] = [];
  await context.route("**/*", (route) => {
    const req = route.request();
    if (allowRequestInSafeMode(req.method(), req.url())) return route.continue();
    const u = new URL(req.url());
    blocked.push(`${req.method()} ${u.origin}${u.pathname}`);
    return route.abort("blockedbyclient");
  });
  return blocked;
}

type Role = Parameters<Page["getByRole"]>[0];

/** Resolves a step to a Playwright locator, preferring accessible role+name, then label, then text. */
export function locate(page: Page, s: UiStep): Locator {
  if (s.role) return page.getByRole(s.role as Role, s.name ? { name: s.name, exact: false } : {}).first();
  if (s.label) return page.getByLabel(s.label, { exact: false }).first();
  if (s.text) return page.getByText(s.text, { exact: false }).first();
  throw new Error(`step "${s.action}" needs role, label or text`);
}

export function describeStep(s: UiStep): string {
  const target = s.role
    ? `${s.role}${s.name ? ` "${s.name}"` : ""}`
    : s.label
      ? `field "${s.label}"`
      : s.text
        ? `text "${s.text}"`
        : "";
  switch (s.action) {
    case "goto":
      return `open ${s.value ?? "/"}`;
    case "fill":
      return `fill ${target} with "${s.value ?? ""}"`;
    case "select":
      return `select "${s.value ?? ""}" in ${target}`;
    case "press":
      return `press ${s.value ?? "Enter"}${target ? ` in ${target}` : ""}`;
    case "expectText":
      return `expect ${target || "page"} to contain "${s.text ?? s.value ?? ""}"`;
    case "expectUrl":
      return `expect URL to contain "${s.value ?? ""}"`;
    case "expectNotVisible":
      return `expect ${target} not visible`;
    default:
      return `${s.action} ${target}`.trim();
  }
}

/** Executes one step. Throws on failure with a readable message. */
export async function performStep(page: Page, baseUrl: string, s: UiStep, timeout = 8000): Promise<void> {
  switch (s.action) {
    case "goto":
      await page.goto(new URL(s.value ?? "/", baseUrl).toString(), { timeout });
      return;
    case "click":
      await locate(page, s).click({ timeout });
      return;
    case "fill":
      await locate(page, s).fill(s.value ?? "", { timeout });
      return;
    case "select": {
      const loc = locate(page, s);
      try {
        await loc.selectOption({ label: s.value ?? "" }, { timeout: Math.min(timeout, 2000) });
      } catch {
        await loc.selectOption(s.value ?? "", { timeout });
      }
      return;
    }
    case "check":
      await locate(page, s).check({ timeout });
      return;
    case "press":
      if (s.role || s.label || s.text) await locate(page, s).press(s.value ?? "Enter", { timeout });
      else await page.keyboard.press(s.value ?? "Enter");
      return;
    case "expectVisible":
      await locate(page, s).waitFor({ state: "visible", timeout });
      return;
    case "expectNotVisible":
      await locate(page, s).waitFor({ state: "hidden", timeout });
      return;
    case "expectText": {
      const want = s.text ?? s.value ?? "";
      const scope = s.role || s.label ? locate(page, s) : page.locator("body");
      const deadline = Date.now() + timeout;
      let got = "";
      while (Date.now() < deadline) {
        got = (await scope.innerText({ timeout }).catch(() => "")) ?? "";
        if (got.includes(want)) return;
        await page.waitForTimeout(150);
      }
      throw new Error(`expected text "${want}", page shows: ${got.replace(/\s+/g, " ").slice(0, 300)}`);
    }
    case "expectUrl": {
      const want = s.value ?? "";
      await page.waitForURL((u) => u.toString().includes(want), { timeout });
      return;
    }
  }
}

/** Accessibility snapshot of the current page, the input the UI agent reasons over. */
export async function snapshot(page: Page): Promise<string> {
  const aria = await page.locator("body").ariaSnapshot({ timeout: 5000 });
  return `URL: ${page.url()}\nTitle: ${await page.title()}\n${aria}`;
}
