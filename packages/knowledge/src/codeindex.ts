import { parse as parseYaml } from "yaml";

/**
 * Static code knowledge: what a repository exposes, calls, stores and enforces, and which tests cover it.
 * Only these facts are kept, never the source code itself. Heuristic and language-aware rather than a
 * full compiler front end, so it works on any repo without building it.
 */

export interface SourceFile {
  path: string;
  content: string;
}

export interface Loc {
  file: string;
  line: number;
}

export interface Endpoint extends Loc {
  method: string;
  path: string;
  framework: string;
}
export interface OutboundCall extends Loc {
  method: string | null;
  /** Path part of the URL (host and template prefix removed), e.g. /accounts/{}. */
  path: string;
  /** Host or env/base variable the URL was built from, when visible. */
  target: string | null;
}
export interface Entity extends Loc {
  name: string;
  fields: string[];
  kind: "table" | "model";
}
export interface Topic extends Loc {
  name: string;
  role: "produce" | "consume";
}
export interface Rule extends Loc {
  text: string;
}
export interface TestRef extends Loc {
  name: string;
  framework: string;
  /** Endpoints (METHOD /path) this test exercises, matched by path text. */
  covers: string[];
}

export interface RepoIndex {
  repo: string;
  files: number;
  languages: Record<string, number>;
  frameworks: string[];
  endpoints: Endpoint[];
  calls: OutboundCall[];
  entities: Entity[];
  topics: Topic[];
  rules: Rule[];
  tests: TestRef[];
}

const LANG: Record<string, string> = {
  ts: "TypeScript",
  tsx: "TypeScript",
  js: "JavaScript",
  jsx: "JavaScript",
  mjs: "JavaScript",
  cjs: "JavaScript",
  py: "Python",
  java: "Java",
  kt: "Kotlin",
  cs: "C#",
  go: "Go",
  rb: "Ruby",
  php: "PHP",
  sql: "SQL",
  prisma: "Prisma",
  yaml: "YAML",
  yml: "YAML",
  json: "JSON",
  feature: "Gherkin",
  scala: "Scala",
};

const SKIP_DIR =
  /(^|\/)(node_modules|\.git|dist|build|out|target|vendor|\.next|coverage|__pycache__|\.venv|venv|bin|obj|\.gradle|\.idea)(\/|$)/;

/** Whether a path is worth reading (source, schema or API spec, not generated or binary). */
export function isIndexable(path: string, size = 0): boolean {
  if (SKIP_DIR.test(path) || size > 512 * 1024) return false;
  if (/\.(min\.js|map|lock)$|package-lock\.json$|pnpm-lock\.yaml$|yarn\.lock$/.test(path)) return false;
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  return ext in LANG;
}

export function isTestFile(path: string): boolean {
  return (
    /(^|\/)(tests?|__tests__|spec|e2e|cypress|playwright|integration-tests?)\//i.test(path) ||
    /[._-](test|spec|e2e|cy)\.[a-z]+$/i.test(path) ||
    /(^|\/)test_[^/]+\.py$|_test\.(go|py)$|Tests?\.(java|cs|kt)$/.test(path)
  );
}

/** Normalises a route or URL path for matching: params become {}, trailing slash and query dropped. */
export function normPath(p: string): string {
  let s = p.trim().replace(/[?#].*$/, "");
  s = s.replace(/\$\{[^}]*\}|\{\{[^}]*\}\}|\{[^}]*\}|<[^>]*>|:[A-Za-z_]\w*|\[[^\]]*\]|%[sd]|\*\*?/g, "{}");
  s = s.replace(/\/\d+(?=\/|$)/g, "/{}").replace(/\/[0-9a-f]{8}-[0-9a-f-]{27,}(?=\/|$)/gi, "/{}");
  s = s.replace(/\/{2,}/g, "/").replace(/\/$/, "");
  if (!s.startsWith("/")) s = `/${s}`;
  return s.toLowerCase() || "/";
}

function joinPaths(a: string, b: string): string {
  return normPath(`${a.replace(/\/$/, "")}/${b.replace(/^\//, "")}`);
}

function lineOf(src: string, index: number): number {
  let n = 1;
  for (let i = 0; i < index && i < src.length; i++) if (src.charCodeAt(i) === 10) n++;
  return n;
}

const HTTP = ["get", "post", "put", "patch", "delete", "head", "options"];

function endpointsIn(f: SourceFile, frameworks: Set<string>): Endpoint[] {
  const out: Endpoint[] = [];
  const src = f.content;
  const add = (method: string, path: string, idx: number, fw: string) => {
    frameworks.add(fw);
    out.push({
      method: method.toUpperCase(),
      path: normPath(path),
      framework: fw,
      file: f.path,
      line: lineOf(src, idx),
    });
  };
  const ext = f.path.split(".").pop() ?? "";
  if (["ts", "tsx", "js", "jsx", "mjs", "cjs"].includes(ext)) {
    // Express, Hono, Fastify, Koa router: app.get("/x", ...), router.post('/x')
    for (const m of src.matchAll(
      /\b(?:app|router|server|api|routes|r|fastify|hono)\s*\.\s*(get|post|put|patch|delete|head|options|all)\s*\(\s*["'`]([^"'`]+)["'`]/gi,
    ))
      add(m[1] === "all" ? "ANY" : (m[1] ?? "GET"), m[2] ?? "/", m.index ?? 0, "node-http");
    // Plain node:http routing: req.method === "POST" && url.pathname === "/transfers"
    for (const m of src.matchAll(
      /(?:method\s*===?\s*["'](GET|POST|PUT|PATCH|DELETE)["']\s*&&\s*)?(?:url\.)?pathname\s*===?\s*["'`](\/[^"'`]*)["'`]/g,
    ))
      add(m[1] ?? "ANY", m[2] ?? "/", m.index ?? 0, "node-http");
    // NestJS
    const ctrl = /@Controller\(\s*["'`]?([^"'`)]*)["'`]?\s*\)/.exec(src)?.[1] ?? "";
    for (const m of src.matchAll(
      /@(Get|Post|Put|Patch|Delete|Head|Options|All)\(\s*(?:["'`]([^"'`]*)["'`])?\s*\)/g,
    ))
      add(m[1] === "All" ? "ANY" : (m[1] ?? "GET"), joinPaths(ctrl, m[2] ?? ""), m.index ?? 0, "nestjs");
    // Next.js route handlers: app/api/x/route.ts exporting GET/POST
    const next = /(?:^|\/)app\/(.*)\/route\.[jt]sx?$/.exec(f.path);
    if (next)
      for (const m of src.matchAll(
        /export\s+(?:async\s+)?(?:function|const)\s+(GET|POST|PUT|PATCH|DELETE)\b/g,
      ))
        add(m[1] ?? "GET", `/${(next[1] ?? "").replace(/\([^)]*\)\/?/g, "")}`, m.index ?? 0, "nextjs");
  }
  if (ext === "py") {
    for (const m of src.matchAll(/@(?:\w+)\.(get|post|put|patch|delete)\(\s*[rf]?["']([^"']+)["']/g))
      add(m[1] ?? "GET", m[2] ?? "/", m.index ?? 0, "fastapi");
    for (const m of src.matchAll(
      /@(?:\w+)\.route\(\s*["']([^"']+)["'](?:[^)]*methods\s*=\s*\[([^\]]*)\])?/g,
    )) {
      const methods = (m[2] ?? "'GET'").match(/[A-Za-z]+/g) ?? ["GET"];
      for (const meth of methods) add(meth, m[1] ?? "/", m.index ?? 0, "flask");
    }
    for (const m of src.matchAll(/\b(?:re_)?path\(\s*r?["']\^?([^"'$]*)\$?["']\s*,/g))
      add("ANY", m[1] ?? "/", m.index ?? 0, "django");
  }
  if (["java", "kt", "scala"].includes(ext)) {
    const base = /@RequestMapping\(\s*(?:value\s*=\s*|path\s*=\s*)?\{?\s*"([^"]*)"/.exec(src);
    const prefix = base && /class\s/.test(src.slice(base.index, base.index + 400)) ? (base[1] ?? "") : "";
    for (const m of src.matchAll(
      /@(Get|Post|Put|Patch|Delete)Mapping(?:\(\s*(?:value\s*=\s*|path\s*=\s*)?\{?\s*"([^"]*)")?/g,
    ))
      add(m[1] ?? "GET", joinPaths(prefix, m[2] ?? ""), m.index ?? 0, "spring");
    for (const m of src.matchAll(/@(GET|POST|PUT|PATCH|DELETE)\s*(?:@Path\(\s*"([^"]*)"\))?/g))
      add(m[1] ?? "GET", m[2] ?? "/", m.index ?? 0, "jax-rs");
  }
  if (ext === "cs") {
    const route =
      /\[Route\(\s*"([^"]*)"\s*\)\]\s*(?:\[[^\]]*\]\s*)*(?:public\s+)?(?:sealed\s+)?(?:partial\s+)?class\s+(\w+?)(?:Controller)?\b/.exec(
        src,
      );
    const prefix = (route?.[1] ?? "").replace(/\[controller\]/i, (route?.[2] ?? "").toLowerCase());
    for (const m of src.matchAll(/\[Http(Get|Post|Put|Patch|Delete)(?:\(\s*"([^"]*)"\s*\))?\]/g))
      add(m[1] ?? "GET", joinPaths(prefix, m[2] ?? ""), m.index ?? 0, "aspnet");
    for (const m of src.matchAll(/\.Map(Get|Post|Put|Patch|Delete)\(\s*"([^"]+)"/g))
      add(m[1] ?? "GET", m[2] ?? "/", m.index ?? 0, "aspnet-minimal");
  }
  if (ext === "go") {
    for (const m of src.matchAll(/\.\s*(GET|POST|PUT|PATCH|DELETE)\(\s*"([^"]+)"/g))
      add(m[1] ?? "GET", m[2] ?? "/", m.index ?? 0, "gin/echo");
    for (const m of src.matchAll(/HandleFunc\(\s*"(?:(GET|POST|PUT|PATCH|DELETE)\s+)?([^"]+)"/g))
      add(m[1] ?? "ANY", m[2] ?? "/", m.index ?? 0, "net/http");
  }
  return out;
}

function openApiEndpoints(f: SourceFile): Endpoint[] {
  if (!/openapi|swagger/i.test(f.content.slice(0, 2000))) return [];
  let doc: unknown;
  try {
    doc = f.path.endsWith(".json") ? JSON.parse(f.content) : parseYaml(f.content);
  } catch {
    return [];
  }
  const paths = (doc as { paths?: Record<string, Record<string, unknown>> } | null)?.paths;
  if (!paths || typeof paths !== "object") return [];
  const out: Endpoint[] = [];
  for (const [p, ops] of Object.entries(paths))
    for (const m of Object.keys(ops ?? {}))
      if (HTTP.includes(m.toLowerCase()))
        out.push({ method: m.toUpperCase(), path: normPath(p), framework: "openapi", file: f.path, line: 1 });
  return out;
}

function callsIn(f: SourceFile): OutboundCall[] {
  const out: OutboundCall[] = [];
  const src = f.content;
  const push = (method: string | null, url: string, idx: number) => {
    const raw = url.trim();
    let target: string | null = null;
    let path = raw;
    const abs = /^https?:\/\/([^/"'`]+)(\/.*)?$/.exec(raw);
    if (abs) {
      target = abs[1] ?? null;
      path = abs[2] ?? "/";
    } else {
      const tmpl = /^(\$\{[^}]+\}|\{[A-Za-z_][\w.]*\}|\{\{[^}]+\}\}|%s|[A-Z_]+_URL)(\/.*)?$/.exec(raw);
      if (tmpl) {
        target = (tmpl[1] ?? "").replace(/^\$?\{+|\}+$/g, "");
        path = tmpl[2] ?? "/";
      } else if (!raw.startsWith("/")) return;
    }
    if (/\.(png|jpe?g|svg|css|js|ico|html?)$/i.test(path)) return;
    out.push({
      method: method ? method.toUpperCase() : null,
      path: normPath(path),
      target,
      file: f.path,
      line: lineOf(src, idx),
    });
  };
  const q = `["'\`]([^"'\`]+)["'\`]`;
  // fetch(url, { method: "POST" })
  for (const m of src.matchAll(
    new RegExp(`\\bfetch\\(\\s*${q}(?:\\s*,\\s*\\{[^}]*?method\\s*:\\s*["'](\\w+)["'])?`, "g"),
  ))
    push(m[2] ?? "GET", m[1] ?? "", m.index ?? 0);
  // axios.get / http.post / client.put / requests.get / httpx.post / restTemplate.getForObject
  for (const m of src.matchAll(
    new RegExp(
      `\\b(?:axios|http|https|client|api|httpClient|requests|httpx|session|ky|got|superagent|\\w+Client)\\s*\\.\\s*(get|post|put|patch|delete)(?:ForObject|ForEntity|Async)?\\(\\s*[fr]?${q}`,
      "gi",
    ),
  ))
    push(m[1] ?? null, m[2] ?? "", m.index ?? 0);
  // Generic clients: client.call("POST", "/v1/x"), this.request('GET', `/x/${id}`)
  for (const m of src.matchAll(
    new RegExp(
      `\\.(?:call|request|send|fetchJson|api)\\(\\s*["'](GET|POST|PUT|PATCH|DELETE)["']\\s*,\\s*${q}`,
      "g",
    ),
  ))
    push(m[1] ?? null, m[2] ?? "", m.index ?? 0);
  // Go http.Get / http.NewRequest("POST", url)
  for (const m of src.matchAll(
    new RegExp(
      `http\\.NewRequest(?:WithContext)?\\([^,]*?,?\\s*"(GET|POST|PUT|PATCH|DELETE)"\\s*,\\s*${q}`,
      "g",
    ),
  ))
    push(m[1] ?? null, m[2] ?? "", m.index ?? 0);
  // Spring WebClient / RestClient .uri("/x")
  for (const m of src.matchAll(/\.(get|post|put|patch|delete)\(\)\s*\.uri\(\s*"([^"]+)"/gi))
    push(m[1] ?? null, m[2] ?? "", m.index ?? 0);
  // .NET HttpClient GetAsync("...")
  for (const m of src.matchAll(/\.(Get|Post|Put|Patch|Delete)(?:FromJson|AsJson)?Async\(\s*\$?"([^"]+)"/g))
    push(m[1] ?? null, m[2] ?? "", m.index ?? 0);
  return out;
}

function entitiesIn(f: SourceFile): Entity[] {
  const out: Entity[] = [];
  const src = f.content;
  for (const m of src.matchAll(
    /CREATE TABLE(?: IF NOT EXISTS)?\s+["`[]?(?:\w+\.)?(\w+)["`\]]?\s*\(([\s\S]*?)\n\s*\)\s*;/gi,
  )) {
    const fields = (m[2] ?? "")
      .split(/,\s*\n/)
      .map((l) => /^\s*["`[]?(\w+)/.exec(l)?.[1] ?? "")
      .filter((n) => n && !/^(primary|foreign|unique|constraint|check|key|index)$/i.test(n));
    out.push({ name: m[1] ?? "", fields, kind: "table", file: f.path, line: lineOf(src, m.index ?? 0) });
  }
  for (const m of src.matchAll(/^model\s+(\w+)\s*\{([\s\S]*?)^\}/gm))
    out.push({
      name: m[1] ?? "",
      fields: [...(m[2] ?? "").matchAll(/^\s+(\w+)\s+\w/gm)].map((x) => x[1] ?? ""),
      kind: "model",
      file: f.path,
      line: lineOf(src, m.index ?? 0),
    });
  for (const m of src.matchAll(/@Entity\b[\s\S]{0,300}?class\s+(\w+)/g))
    out.push({ name: m[1] ?? "", fields: [], kind: "model", file: f.path, line: lineOf(src, m.index ?? 0) });
  for (const m of src.matchAll(/class\s+(\w+)\((?:[\w.]*Base|db\.Model|models\.Model)\)/g))
    out.push({ name: m[1] ?? "", fields: [], kind: "model", file: f.path, line: lineOf(src, m.index ?? 0) });
  return out;
}

function topicsIn(f: SourceFile): Topic[] {
  const out: Topic[] = [];
  const src = f.content;
  const add = (name: string, role: Topic["role"], idx: number) =>
    out.push({ name, role, file: f.path, line: lineOf(src, idx) });
  for (const m of src.matchAll(
    /\b(?:send|produce|publish|emit|sendMessage)\(\s*\{?\s*(?:topic\s*:\s*)?["'`]([\w.-]+)["'`]/g,
  ))
    add(m[1] ?? "", "produce", m.index ?? 0);
  for (const m of src.matchAll(/kafkaTemplate\.send\(\s*"([\w.-]+)"/g))
    add(m[1] ?? "", "produce", m.index ?? 0);
  for (const m of src.matchAll(
    /\b(?:subscribe|consume)\(\s*\{?\s*(?:topics?\s*:\s*\[?\s*)?["'`]([\w.-]+)["'`]/g,
  ))
    add(m[1] ?? "", "consume", m.index ?? 0);
  for (const m of src.matchAll(
    /@(?:KafkaListener|RabbitListener|SqsListener|JmsListener)\(\s*(?:topics|queues|destination|value)?\s*=?\s*\{?\s*"([\w.-]+)"/g,
  ))
    add(m[1] ?? "", "consume", m.index ?? 0);
  return out.filter(
    (t) => t.name.length > 2 && !/^(click|change|input|data|error|message|close|open|end)$/i.test(t.name),
  );
}

function rulesIn(f: SourceFile): Rule[] {
  const out: Rule[] = [];
  const src = f.content;
  const add = (text: string, idx: number) => {
    const t = text.replace(/\s+/g, " ").trim();
    if (t.length >= 8 && t.length <= 300) out.push({ text: t, file: f.path, line: lineOf(src, idx) });
  };
  // if (cond) throw new XError("message") / raise XError("message")
  for (const m of src.matchAll(
    /if\s*\(?([^\n{:]{3,160}?)\)?\s*[:{]?\s*\n?\s*(?:throw new|raise|return\s+(?:res\.status\(\s*4\d\d\s*\)|c\.json\([^,]+,\s*4\d\d|Response\(|BadRequest|HttpResponse\w*\())\s*\w*\(?\s*[f]?["'`]([^"'`]{6,200})["'`]/g,
  ))
    add(`${m[2]} (when ${(m[1] ?? "").trim()})`, m.index ?? 0);
  // if (cond) return send(422, { error: "..." }) and similar status-code responses
  for (const m of src.matchAll(
    /if\s*\(([^\n{]{3,160})\)\s*\{?\s*\n?\s*return\s+[\w.]+\(\s*(4\d\d)\s*,[^;\n]{0,200}?["'`]([^"'`]{6,200})["'`]/g,
  ))
    add(`${m[3]} (when ${(m[1] ?? "").trim()}; HTTP ${m[2]})`, m.index ?? 0);
  // zod / joi / class-validator / bean validation limits on named fields
  for (const m of src.matchAll(
    /(\w+)\s*:\s*z\.[\w.()]*?\.(min|max|positive|nonnegative|int|email|uuid|regex|length)\(([^)]*)\)/g,
  ))
    add(`${m[1]} must be ${m[2]}${m[3] ? ` ${m[3]}` : ""}`, m.index ?? 0);
  for (const m of src.matchAll(
    /@(Min|Max|Positive|PositiveOrZero|NotNull|NotBlank|Size|Pattern|DecimalMin|DecimalMax|Email)(?:\(([^)]*)\))?\s*(?:private|public|protected)?\s*[\w<>]+\s+(\w+)/g,
  ))
    add(`${m[3]} must be ${m[1]}${m[2] ? ` ${m[2]}` : ""}`, m.index ?? 0);
  return out;
}

const TEST_FW: [RegExp, string][] = [
  [/@playwright\/test|page\.goto\(/, "playwright"],
  [/\bcy\.(visit|get|request)\(/, "cypress"],
  [/selenium|WebDriver|driver\.(get|findElement)/, "selenium"],
  [/from ["']vitest["']|vi\.fn\(/, "vitest"],
  [/@jest|jest\.fn\(|describe\(/, "jest"],
  [/import pytest|def test_/, "pytest"],
  [/@Test\b|org\.junit/, "junit"],
  [/\[Fact\]|\[Test\]|\[TestMethod\]/, "dotnet-test"],
  [/func Test\w+\(t \*testing\.T\)/, "go-test"],
  [/RestAssured|given\(\)\s*\./, "rest-assured"],
];

function testsIn(f: SourceFile, endpoints: Endpoint[]): TestRef[] {
  if (!isTestFile(f.path)) return [];
  const src = f.content;
  const framework = TEST_FW.find(([re]) => re.test(src))?.[1] ?? "unknown";
  const names: { name: string; idx: number }[] = [];
  for (const m of src.matchAll(/\b(?:it|test|scenario)(?:\.only|\.skip)?\(\s*["'`]([^"'`]+)["'`]/g))
    names.push({ name: m[1] ?? "", idx: m.index ?? 0 });
  for (const m of src.matchAll(/def (test_\w+)\(/g)) names.push({ name: m[1] ?? "", idx: m.index ?? 0 });
  for (const m of src.matchAll(/@Test[\s\S]{0,120}?void\s+(\w+)\s*\(/g))
    names.push({ name: m[1] ?? "", idx: m.index ?? 0 });
  for (const m of src.matchAll(/\[(?:Fact|Test|TestMethod)\][\s\S]{0,120}?(?:void|Task)\s+(\w+)\s*\(/g))
    names.push({ name: m[1] ?? "", idx: m.index ?? 0 });
  for (const m of src.matchAll(/func (Test\w+)\(t \*testing\.T\)/g))
    names.push({ name: m[1] ?? "", idx: m.index ?? 0 });
  if (!names.length) return [];
  const mentioned = new Set(
    [...src.matchAll(/["'`](\/[\w\-./{}:$]*)["'`]/g)].map((m) => normPath(m[1] ?? "")),
  );
  for (const c of callsIn(f)) mentioned.add(c.path);
  const covers = endpoints
    .filter((e) => [...mentioned].some((p) => pathsMatch(p, e.path)))
    .map((e) => `${e.method} ${e.path}`);
  return names.map((n) => ({
    name: n.name,
    framework,
    covers: [...new Set(covers)],
    file: f.path,
    line: lineOf(src, n.idx),
  }));
}

/** Segment-wise match where {} matches any one segment. */
export function pathsMatch(a: string, b: string): boolean {
  if (a === b) return true;
  const x = a.split("/");
  const y = b.split("/");
  if (x.length !== y.length) return false;
  return x.every((s, i) => s === y[i] || s === "{}" || y[i] === "{}");
}

export function indexRepo(repo: string, files: SourceFile[]): RepoIndex {
  const languages: Record<string, number> = {};
  const frameworks = new Set<string>();
  const endpoints: Endpoint[] = [];
  const calls: OutboundCall[] = [];
  const entities: Entity[] = [];
  const topics: Topic[] = [];
  const rules: Rule[] = [];
  const read = files.filter((f) => isIndexable(f.path, f.content.length));
  for (const f of read) {
    const lang = LANG[f.path.split(".").pop()?.toLowerCase() ?? ""] ?? "Other";
    languages[lang] = (languages[lang] ?? 0) + 1;
    const test = isTestFile(f.path);
    if (/\.(ya?ml|json)$/.test(f.path)) endpoints.push(...openApiEndpoints(f));
    else if (!test) {
      endpoints.push(...endpointsIn(f, frameworks));
      calls.push(...callsIn(f));
      topics.push(...topicsIn(f));
      rules.push(...rulesIn(f));
    }
    if (/\.(sql|prisma|java|kt|py|ts|cs)$/.test(f.path) && !test) entities.push(...entitiesIn(f));
  }
  const uniqEndpoints = [...new Map(endpoints.map((e) => [`${e.method} ${e.path}`, e])).values()];
  const tests = read.flatMap((f) => testsIn(f, uniqEndpoints));
  for (const t of tests) frameworks.add(t.framework);
  frameworks.delete("unknown");
  const ownPaths = uniqEndpoints.map((e) => e.path);
  return {
    repo,
    files: read.length,
    languages,
    frameworks: [...frameworks].sort(),
    endpoints: uniqEndpoints,
    // Calls to the repo's own routes (e.g. a frontend in the same repo) are internal, not integrations.
    calls: calls
      .filter((c) => c.target !== null || !ownPaths.some((p) => pathsMatch(p, c.path)))
      .slice(0, 2000),
    entities: [...new Map(entities.map((e) => [e.name.toLowerCase(), e])).values()].slice(0, 1000),
    topics: [...new Map(topics.map((t) => [`${t.role}:${t.name}`, t])).values()],
    rules: rules.slice(0, 1000),
    tests: tests.slice(0, 5000),
  };
}

/** Endpoints and rules that no test in the repo exercises. */
export function coverageGaps(ix: RepoIndex): { untestedEndpoints: Endpoint[]; coveredEndpoints: number } {
  const covered = new Set(ix.tests.flatMap((t) => t.covers));
  const untested = ix.endpoints.filter((e) => !covered.has(`${e.method} ${e.path}`));
  return { untestedEndpoints: untested, coveredEndpoints: ix.endpoints.length - untested.length };
}
