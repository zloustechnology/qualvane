import type { ApiStep, GherkinScenario, TestDefinition, UiStep } from "@qualvane/core";
import { parseCsv, readXlsx, type Table, tableToRecords } from "./tabular.js";

/**
 * Test migration: turns existing tests (automation code, Postman collections, test-management exports,
 * Excel test plans, Gherkin features) into Qualvane test cases, keeping a pointer to where each came from.
 */

export type ImportFormat =
  "postman" | "playwright" | "cypress" | "selenium" | "gherkin" | "testrail" | "xray" | "spreadsheet";

export interface ImportedTest {
  title: string;
  intent: string;
  type: "api" | "ui" | "functional";
  priority: "p0" | "p1" | "p2" | "p3";
  tags: string[];
  definition: TestDefinition;
  source: { format: ImportFormat; file: string; ref: string };
  /** Story or requirement keys the test says it covers (e.g. PAY-12). */
  references: string[];
  fingerprint: string;
}

const KEY_RE = /\b[A-Z][A-Z0-9]{1,9}-\d+\b/g;

export function fingerprint(title: string, steps: string[] = []): string {
  const norm = (s: string) =>
    s
      .toLowerCase()
      .replace(/\b(test|tests|verify|verifies|check|checks|should|that|the|a|an|tc|case)\b/g, " ")
      .replace(/[^a-z0-9]+/g, " ")
      .trim();
  return [norm(title), ...steps.slice(0, 3).map(norm)].join("|");
}

function priorityOf(v: string | undefined): ImportedTest["priority"] {
  const s = (v ?? "").toLowerCase();
  if (/critical|highest|blocker|p0|^1\b|urgent/.test(s)) return "p0";
  if (/high|major|p1|^2\b/.test(s)) return "p1";
  if (/low|minor|trivial|p3|^4\b/.test(s)) return "p3";
  return "p2";
}

function splitSteps(text: string): string[] {
  return text
    .split(/\r?\n|(?=\s\d+[.)]\s)/)
    .map((s) => s.replace(/^\s*(?:\d+[.)]|[-*•])\s*/, "").trim())
    .filter(Boolean);
}

function manual(title: string, given: string[], when: string[], then: string[]): TestDefinition {
  const scenario: GherkinScenario = {
    title,
    given: given.length ? given : ["the application is available"],
    when: when.length ? when : [title],
    then: then.length ? then : ["the outcome matches the original test"],
  };
  return { kind: "manual", scenario };
}

// ---------------- Postman ----------------

interface PmItem {
  name?: string;
  item?: PmItem[];
  request?: {
    method?: string;
    url?: string | { raw?: string; path?: string[]; query?: { key: string; value: string }[] };
    header?: { key: string; value: string; disabled?: boolean }[];
    body?: { mode?: string; raw?: string };
  };
  event?: { listen?: string; script?: { exec?: string[] | string } }[];
}

function pmPath(url: NonNullable<PmItem["request"]>["url"]): { path: string; query: Record<string, string> } {
  const raw = typeof url === "string" ? url : (url?.raw ?? `/${(url?.path ?? []).join("/")}`);
  const noHost = raw.replace(/^\{\{[^}]+\}\}/, "").replace(/^https?:\/\/[^/]+/, "");
  const [p, q] = noHost.split("?");
  const query: Record<string, string> = {};
  for (const kv of (q ?? "").split("&").filter(Boolean)) {
    const [k, v] = kv.split("=");
    if (k) query[decodeURIComponent(k)] = decodeURIComponent(v ?? "");
  }
  return { path: (p || "/").replace(/:(\w+)/g, "{{$1}}"), query };
}

export function importPostman(file: string, json: string): ImportedTest[] {
  const col = JSON.parse(json) as { info?: { name?: string }; item?: PmItem[] };
  if (!col.item) throw new Error(`${file}: not a Postman collection (v2.x)`);
  const out: ImportedTest[] = [];
  const walk = (items: PmItem[], folder: string[]) => {
    for (const it of items) {
      if (it.item) {
        walk(it.item, [...folder, it.name ?? ""]);
        continue;
      }
      if (!it.request) continue;
      const method = (it.request.method ?? "GET").toUpperCase() as ApiStep["method"];
      const { path, query } = pmPath(it.request.url);
      const script = (it.event ?? [])
        .filter((e) => e.listen === "test")
        .flatMap((e) => (Array.isArray(e.script?.exec) ? e.script.exec : [e.script?.exec ?? ""]))
        .join("\n");
      const statuses = [
        ...script.matchAll(
          /to\.have\.status\((\d{3})\)|response\.code\)\.to\.(?:eql|equal)\((\d{3})\)|responseCode\.code\s*===?\s*(\d{3})/g,
        ),
      ].map((m) => Number(m[1] ?? m[2] ?? m[3]));
      const bodyEquals: Record<string, unknown> = {};
      for (const m of script.matchAll(
        /jsonData\.(\w+(?:\.\w+)*)\)\.to\.(?:eql|equal)\(\s*(["']?)([^"')]+)\2\s*\)/g,
      ))
        bodyEquals[`$.${m[1]}`] = m[2] ? m[3] : Number.isNaN(Number(m[3])) ? m[3] : Number(m[3]);
      let body: unknown;
      if (it.request.body?.mode === "raw" && it.request.body.raw) {
        try {
          body = JSON.parse(it.request.body.raw);
        } catch {
          body = it.request.body.raw;
        }
      }
      const headers: Record<string, string> = {};
      for (const h of it.request.header ?? [])
        if (!h.disabled && !/^authorization$/i.test(h.key)) headers[h.key] = h.value;
      const name = it.name ?? `${method} ${path}`;
      const step: ApiStep = {
        name,
        method,
        path,
        headers,
        query,
        ...(body !== undefined ? { body } : {}),
        expect: {
          status: statuses.length
            ? statuses.length === 1
              ? (statuses[0] ?? 200)
              : statuses
            : [200, 201, 204],
          bodyEquals,
        },
        capture: {},
      };
      out.push({
        title: name,
        intent: `Migrated from Postman${folder.length ? ` (${folder.filter(Boolean).join(" / ")})` : ""}: ${method} ${path}`,
        type: "api",
        priority: "p2",
        tags: [
          "imported",
          "postman",
          ...folder.filter(Boolean).map((f) => f.toLowerCase().replace(/\s+/g, "-")),
        ],
        definition: { kind: "api", steps: [step] },
        source: { format: "postman", file, ref: [...folder, name].filter(Boolean).join(" / ") },
        references: [...new Set(`${name} ${folder.join(" ")}`.match(KEY_RE) ?? [])],
        fingerprint: fingerprint(name, [`${method} ${path}`]),
      });
    }
  };
  walk(col.item, []);
  return out;
}

// ---------------- automation code ----------------

function blockAfter(src: string, from: number): string {
  // The body starts after "=>" or ")" (not at a destructured parameter like ({ page })).
  const m = /=>\s*\{|\)\s*(?:throws [\w, ]+)?\{/.exec(src.slice(from));
  if (!m) return "";
  const open = from + m.index + m[0].length - 1;
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}" && --depth === 0) return src.slice(open + 1, i);
  }
  return src.slice(open + 1);
}

function pyBlockAfter(src: string, from: number): string {
  const lines = src.slice(from).split("\n").slice(1);
  const body: string[] = [];
  for (const l of lines) {
    if (l.trim() && !/^\s/.test(l)) break;
    body.push(l);
  }
  return body.join("\n");
}

const labelFromSelector = (sel: string) =>
  sel
    .replace(/^[#.]/, "")
    .replace(/\[(?:name|id|data-test(?:id)?|aria-label)=["']?([^"'\]]+)["']?\]/, "$1")
    .replace(/[-_]+/g, " ")
    .trim();

/** Browser steps from Playwright, Cypress or Selenium code; null when nothing recognisable. */
function uiSteps(body: string): UiStep[] {
  const steps: { idx: number; step: UiStep }[] = [];
  const add = (idx: number | undefined, step: UiStep) => steps.push({ idx: idx ?? 0, step });
  const s = `["'\`]([^"'\`]*)["'\`]`;
  const R = (re: string) => new RegExp(re, "g");
  for (const m of body.matchAll(
    R(`(?:page\\.goto|cy\\.visit|driver\\.get|browser\\.url|driver\\.navigate\\(\\)\\.to)\\(\\s*${s}`),
  ))
    add(m.index, { action: "goto", value: (m[1] ?? "/").replace(/^https?:\/\/[^/]+/, "") || "/" });
  for (const m of body.matchAll(
    R(`getByRole\\(\\s*${s}\\s*,\\s*\\{\\s*name\\s*:\\s*${s}[^)]*\\)\\s*\\.(click|check)\\(`),
  ))
    add(m.index, { action: m[3] === "check" ? "check" : "click", role: m[1] ?? "button", name: m[2] ?? "" });
  for (const m of body.matchAll(
    R(`getByLabel\\(\\s*${s}[^)]*\\)\\s*\\.(fill|selectOption|check)\\(\\s*(?:${s})?`),
  ))
    add(m.index, {
      action: m[2] === "selectOption" ? "select" : m[2] === "check" ? "check" : "fill",
      label: m[1] ?? "",
      ...(m[3] !== undefined ? { value: m[3] } : {}),
    });
  for (const m of body.matchAll(R(`(?:getByText|cy\\.contains)\\(\\s*${s}[^)]*\\)\\s*\\.click\\(`)))
    add(m.index, { action: "click", text: m[1] ?? "" });
  for (const m of body.matchAll(
    R(`(?:page\\.fill|page\\.locator\\(\\s*${s}\\s*\\)\\.fill)\\(\\s*(?:${s}\\s*,\\s*)?${s}`),
  )) {
    const sel = m[1] ?? m[2] ?? "";
    add(m.index, {
      action: "fill",
      label: labelFromSelector(sel),
      value: m[3] ?? "",
      note: `selector ${sel}`,
    });
  }
  for (const m of body.matchAll(R(`cy\\.get\\(\\s*${s}\\s*\\)\\s*(?:\\.clear\\(\\)\\s*)?\\.type\\(\\s*${s}`)))
    add(m.index, {
      action: "fill",
      label: labelFromSelector(m[1] ?? ""),
      value: m[2] ?? "",
      note: `selector ${m[1]}`,
    });
  for (const m of body.matchAll(
    R(
      `(?:page\\.click|cy\\.get\\(\\s*${s}\\s*\\)\\.click|page\\.locator\\(\\s*${s}\\s*\\)\\.click)\\(\\s*(?:${s})?`,
    ),
  )) {
    const sel = m[1] ?? m[2] ?? m[3] ?? "";
    add(m.index, { action: "click", text: labelFromSelector(sel), note: `selector ${sel}` });
  }
  for (const m of body.matchAll(
    /find_?[eE]lement\(\s*By\.(?:id|ID|name|NAME|cssSelector|CSS_SELECTOR|xpath|XPATH)\s*[(,]\s*["']([^"']+)["']\s*\)?\s*\)\s*\.(sendKeys|send_keys|click)\(\s*(?:["']([^"']*)["'])?/g,
  )) {
    const sel = m[1] ?? "";
    if (m[2] === "click")
      add(m.index, { action: "click", text: labelFromSelector(sel), note: `selector ${sel}` });
    else
      add(m.index, {
        action: "fill",
        label: labelFromSelector(sel),
        value: m[3] ?? "",
        note: `selector ${sel}`,
      });
  }
  for (const m of body.matchAll(
    R(
      `(?:toHaveURL\\(\\s*(?:/([^/]+)/|${s})|cy\\.url\\(\\)\\.should\\(\\s*["'](?:include|contain|eq)["']\\s*,\\s*${s})`,
    ),
  ))
    add(m.index, { action: "expectUrl", value: (m[1] ?? m[2] ?? m[3] ?? "").replace(/\\\//g, "/") });
  for (const m of body.matchAll(
    R(
      `(?:getByText\\(\\s*${s}[^)]*\\)\\s*\\)\\.toBeVisible|cy\\.contains\\(\\s*${s}\\s*\\)\\.should\\(\\s*["']be\\.visible)`,
    ),
  ))
    add(m.index, { action: "expectVisible", text: m[1] ?? m[2] ?? "" });
  for (const m of body.matchAll(
    R(`(?:getByRole\\(\\s*${s}\\s*,\\s*\\{\\s*name\\s*:\\s*${s}[^)]*\\)\\s*\\)\\.toBeVisible)`),
  ))
    add(m.index, { action: "expectVisible", role: m[1] ?? "", name: m[2] ?? "" });
  for (const m of body.matchAll(
    R(
      `toHaveText\\(\\s*${s}|should\\(\\s*["']have\\.text["']\\s*,\\s*${s}|assert\\w*\\([^)]*${s}\\s*(?:,|in)\\s*driver\\.(?:title|page_source|getTitle\\(\\)|getPageSource\\(\\))`,
    ),
  ))
    add(m.index, { action: "expectText", text: m[1] ?? m[2] ?? m[3] ?? "" });
  return steps.sort((a, b) => a.idx - b.idx).map((x) => x.step);
}

/** API calls inside UI suites (cy.request, Playwright request fixture). */
function apiStepsFromCode(body: string): ApiStep[] {
  const out: ApiStep[] = [];
  for (const m of body.matchAll(
    /(?:cy\.request\(\s*["'](GET|POST|PUT|PATCH|DELETE)["']\s*,|request\.(get|post|put|patch|delete)\()\s*["'`]([^"'`]+)["'`]/gi,
  )) {
    const method = (m[1] ?? m[2] ?? "GET").toUpperCase() as ApiStep["method"];
    const status = /status\)?\.(?:to\.eq|toBe|equal)\(\s*(\d{3})/.exec(
      body.slice(m.index ?? 0, (m.index ?? 0) + 600),
    )?.[1];
    out.push({
      name: `${method} ${m[3]}`,
      method,
      path: (m[3] ?? "/").replace(/^https?:\/\/[^/]+/, ""),
      headers: {},
      query: {},
      expect: { status: status ? Number(status) : [200, 201, 204], bodyEquals: {} },
      capture: {},
    });
  }
  return out;
}

export function importAutomationCode(file: string, src: string): ImportedTest[] {
  const format: ImportFormat = /cy\.\w+\(/.test(src)
    ? "cypress"
    : /selenium|WebDriver|driver\.get\(|find_element|findElement/.test(src)
      ? "selenium"
      : "playwright";
  const found: { name: string; body: string }[] = [];
  for (const m of src.matchAll(/\b(?:it|test|specify)(?:\.only)?\(\s*["'`]([^"'`]+)["'`]/g))
    found.push({ name: m[1] ?? "", body: blockAfter(src, m.index ?? 0) });
  for (const m of src.matchAll(/def (test_\w+)\s*\([^)]*\)\s*:/g))
    found.push({
      name: (m[1] ?? "").replace(/^test_/, "").replace(/_/g, " "),
      body: pyBlockAfter(src, m.index ?? 0),
    });
  for (const m of src.matchAll(/@Test[\s\S]{0,200}?void\s+(\w+)\s*\([^)]*\)[^{]*/g))
    found.push({
      name: (m[1] ?? "").replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase(),
      body: blockAfter(src, m.index ?? 0),
    });
  const suite = /describe\(\s*["'`]([^"'`]+)["'`]/.exec(src)?.[1] ?? /class\s+(\w+)/.exec(src)?.[1] ?? "";
  return found.map(({ name, body }) => {
    const ui = uiSteps(body);
    const api = apiStepsFromCode(body);
    const definition: TestDefinition = ui.length
      ? { kind: "ui", steps: ui }
      : api.length
        ? { kind: "api", steps: api }
        : manual(
            name,
            [],
            body
              .split("\n")
              .map((l) => l.trim())
              .filter((l) => l && !/^[{}]/.test(l))
              .slice(0, 12),
            [],
          );
    const title = suite ? `${suite}: ${name}` : name;
    return {
      title,
      intent: `Migrated from ${format} (${file})${definition.kind === "manual" ? "; steps could not be converted automatically, review them" : ""}.`,
      type: definition.kind === "ui" ? "ui" : definition.kind === "api" ? "api" : "functional",
      priority: /smoke|critical|@p0/i.test(`${name} ${body.slice(0, 200)}`) ? "p0" : "p2",
      tags: ["imported", format, ...(definition.kind === "manual" ? ["needs-review"] : [])],
      definition,
      source: { format, file, ref: name },
      references: [...new Set(`${name} ${suite}`.match(KEY_RE) ?? [])],
      fingerprint: fingerprint(
        name,
        ui.map((s) => `${s.action} ${s.label ?? s.text ?? s.name ?? s.value ?? ""}`),
      ),
    } satisfies ImportedTest;
  });
}

// ---------------- Gherkin ----------------

export function importGherkin(file: string, src: string): ImportedTest[] {
  const feature = /Feature:\s*(.+)/.exec(src)?.[1]?.trim() ?? "";
  const tags = (/^((?:\s*@\S+)+)\s*\n\s*Feature:/m.exec(src)?.[1] ?? "").match(/@\S+/g) ?? [];
  const out: ImportedTest[] = [];
  const background = /Background:\s*\n([\s\S]*?)(?=\n\s*(?:@|Scenario))/.exec(src)?.[1] ?? "";
  for (const m of src.matchAll(
    /(?:((?:@\S+\s*)+)\n\s*)?Scenario(?: Outline)?:\s*(.+)\n([\s\S]*?)(?=\n\s*(?:@\S+\s*\n\s*)?Scenario|$)/g,
  )) {
    const name = (m[2] ?? "").trim();
    const given: string[] = [];
    const when: string[] = [];
    const then: string[] = [];
    let cur = given;
    for (const raw of `${background}\n${m[3] ?? ""}`.split("\n")) {
      const l = raw.trim();
      const kw = /^(Given|When|Then|And|But|\*)\s+(.+)$/.exec(l);
      if (!kw) continue;
      if (kw[1] === "Given") cur = given;
      else if (kw[1] === "When") cur = when;
      else if (kw[1] === "Then") cur = then;
      cur.push(kw[2] ?? "");
    }
    const scTags = [...tags, ...((m[1] ?? "").match(/@\S+/g) ?? [])];
    out.push({
      title: feature ? `${feature}: ${name}` : name,
      intent: `Migrated from Gherkin (${file}).`,
      type: "functional",
      priority: scTags.some((t) => /smoke|critical|p0/i.test(t)) ? "p0" : "p2",
      tags: ["imported", "gherkin", ...scTags.map((t) => t.slice(1).toLowerCase())],
      definition: manual(name, given, when, then),
      source: { format: "gherkin", file, ref: name },
      references: [...new Set(`${name} ${scTags.join(" ")}`.match(KEY_RE) ?? [])],
      fingerprint: fingerprint(name, [...when]),
    });
  }
  return out;
}

// ---------------- spreadsheets and test-management exports ----------------

export const TEST_COLUMNS: Record<string, string[]> = {
  title: ["title", "test case", "test case name", "name", "summary", "test name", "test title", "scenario"],
  steps: ["steps", "test steps", "steps step", "step", "action", "steps action", "step action", "test step"],
  expected: [
    "expected result",
    "expected results",
    "expected",
    "steps expected result",
    "expected outcome",
    "step expected result",
  ],
  preconditions: ["preconditions", "precondition", "pre conditions", "prerequisites", "setup"],
  priority: ["priority", "severity", "importance"],
  section: ["section", "folder", "suite", "component", "module", "test set", "feature"],
  references: [
    "references",
    "refs",
    "requirement",
    "requirements",
    "story",
    "issue links",
    "covers",
    "linked issues",
    "jira",
  ],
  id: ["id", "test id", "case id", "key", "issue key"],
};

export function importTestTable(file: string, rows: Table): ImportedTest[] {
  const { records, columns } = tableToRecords(rows, TEST_COLUMNS);
  const header = Object.values(columns).join(" ").toLowerCase();
  const format: ImportFormat =
    /section|refs|references/.test(header) && /^c?\d+$|^C\d+/.test(records[0]?.id ?? "")
      ? "testrail"
      : /issue key|test set|step action/.test(header)
        ? "xray"
        : "spreadsheet";
  const tests: { rec: Record<string, string>; steps: string[]; expected: string[] }[] = [];
  for (const r of records) {
    const steps = splitSteps(r.steps ?? "");
    const expected = splitSteps(r.expected ?? "");
    const prev = tests[tests.length - 1];
    if (!r.title && prev) {
      // One row per step (Xray, Zephyr): continuation rows have no title.
      prev.steps.push(...steps);
      prev.expected.push(...expected);
      continue;
    }
    if (r.title) tests.push({ rec: r, steps, expected });
  }
  return tests.map(({ rec, steps, expected }) => {
    const title = rec.title ?? "";
    return {
      title,
      intent: `Migrated from ${format === "spreadsheet" ? "a spreadsheet" : format} (${file}${rec.id ? `, ${rec.id}` : ""}).`,
      type: "functional",
      priority: priorityOf(rec.priority),
      tags: [
        "imported",
        format,
        ...(rec.section ? [rec.section.toLowerCase().replace(/\s+/g, "-").slice(0, 40)] : []),
      ],
      definition: manual(title, splitSteps(rec.preconditions ?? ""), steps, expected),
      source: { format, file, ref: rec.id || title },
      references: [...new Set(`${rec.references ?? ""} ${title}`.match(KEY_RE) ?? [])],
      fingerprint: fingerprint(title, steps),
    };
  });
}

/** Picks the importer for a file by name and content. */
export function importTestFile(file: string, buf: Buffer): ImportedTest[] {
  const f = file.toLowerCase();
  if (f.endsWith(".xlsx")) return readXlsx(buf).flatMap((s) => importTestTable(file, s.rows));
  const text = buf.toString("utf8");
  if (f.endsWith(".csv") || f.endsWith(".tsv")) return importTestTable(file, parseCsv(text));
  if (f.endsWith(".feature")) return importGherkin(file, text);
  if (f.endsWith(".json")) return importPostman(file, text);
  if (/\.(ts|js|mjs|cjs|tsx|jsx|py|java|kt|cs)$/.test(f)) return importAutomationCode(file, text);
  throw new Error(`${file}: unsupported test file (use .xlsx, .csv, .feature, Postman .json, or test code)`);
}

/** Removes duplicates within the batch and against fingerprints already in the project. */
export function dedupeTests(
  tests: ImportedTest[],
  existing: Set<string>,
): { unique: ImportedTest[]; duplicates: ImportedTest[] } {
  const seen = new Set(existing);
  const unique: ImportedTest[] = [];
  const duplicates: ImportedTest[] = [];
  for (const t of tests) {
    if (seen.has(t.fingerprint)) duplicates.push(t);
    else {
      seen.add(t.fingerprint);
      unique.push(t);
    }
  }
  return { unique, duplicates };
}
