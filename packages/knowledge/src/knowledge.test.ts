import { crc32, deflateRawSync, gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  coverageGaps,
  dedupeTests,
  extractStories,
  importTestFile,
  indexRepo,
  integrationImpact,
  linkRepos,
  normPath,
  parseCsv,
  readTar,
  readXlsx,
  storiesFromFile,
} from "./index.js";

/** Minimal zip writer for fixtures (deflate). */
function zip(files: Record<string, string>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const data = Buffer.from(text, "utf8");
    const comp = deflateRawSync(data);
    const n = Buffer.from(name);
    const l = Buffer.alloc(30);
    l.writeUInt32LE(0x04034b50, 0);
    l.writeUInt16LE(20, 4);
    l.writeUInt16LE(8, 8);
    l.writeUInt32LE(crc32(data), 14);
    l.writeUInt32LE(comp.length, 18);
    l.writeUInt32LE(data.length, 22);
    l.writeUInt16LE(n.length, 26);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0);
    c.writeUInt16LE(20, 6);
    c.writeUInt16LE(8, 10);
    c.writeUInt32LE(crc32(data), 16);
    c.writeUInt32LE(comp.length, 20);
    c.writeUInt32LE(data.length, 24);
    c.writeUInt16LE(n.length, 28);
    c.writeUInt32LE(offset, 42);
    locals.push(l, n, comp);
    centrals.push(c, n);
    offset += 30 + n.length + comp.length;
  }
  const cd = Buffer.concat(centrals);
  const e = Buffer.alloc(22);
  e.writeUInt32LE(0x06054b50, 0);
  e.writeUInt16LE(Object.keys(files).length, 8);
  e.writeUInt16LE(Object.keys(files).length, 10);
  e.writeUInt32LE(cd.length, 12);
  e.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, e]);
}

function xlsx(rows: string[][]): Buffer {
  const strings: string[] = [];
  const sheet = rows
    .map(
      (r, i) =>
        `<row r="${i + 1}">${r
          .map((v, j) => {
            strings.push(v);
            return `<c r="${String.fromCharCode(65 + j)}${i + 1}" t="s"><v>${strings.length - 1}</v></c>`;
          })
          .join("")}</row>`,
    )
    .join("");
  return zip({
    "xl/workbook.xml": `<workbook><sheets><sheet name="Stories" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    "xl/_rels/workbook.xml.rels": `<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>`,
    "xl/sharedStrings.xml": `<sst>${strings.map((s) => `<si><t>${s.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</t></si>`).join("")}</sst>`,
    "xl/worksheets/sheet1.xml": `<worksheet><sheetData>${sheet}</sheetData></worksheet>`,
  });
}

function tar(files: Record<string, string>): Buffer {
  const parts: Buffer[] = [];
  for (const [name, text] of Object.entries(files)) {
    const data = Buffer.from(text);
    const h = Buffer.alloc(512);
    h.write(name, 0);
    h.write(`${data.length.toString(8).padStart(11, "0")}\0`, 124);
    h.write("0", 156);
    parts.push(h, data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  return gzipSync(Buffer.concat([...parts, Buffer.alloc(1024)]));
}

describe("story intake without a tracker", () => {
  it("reads CSV exports with quoted multi-line cells and semicolons", () => {
    expect(parseCsv('a;b\n"x;1";"line1\nline2"\n')).toEqual([
      ["a", "b"],
      ["x;1", "line1\nline2"],
    ]);
    const stories = storiesFromFile(
      "jira-export.csv",
      Buffer.from(
        'Issue key,Summary,Description,Acceptance Criteria\nPAY-1,Transfer money,"As a customer I want to transfer money",Given a balance\nPAY-2,Close account,,\n',
      ),
    );
    expect(stories).toHaveLength(2);
    expect(stories[0]).toMatchObject({
      externalKey: "PAY-1",
      title: "Transfer money",
      acceptanceCriteria: "Given a balance",
    });
  });

  it("reads Excel workbooks, finding the header row below a title", () => {
    const buf = xlsx([
      ["Release 4 backlog"],
      ["ID", "User Story", "Details"],
      ["US-7", "Freeze a card", "Customer can freeze & unfreeze"],
    ]);
    expect(readXlsx(buf)[0]?.rows[2]).toEqual(["US-7", "Freeze a card", "Customer can freeze & unfreeze"]);
    expect(storiesFromFile("backlog.xlsx", buf)).toEqual([
      {
        title: "Freeze a card",
        description: "Customer can freeze & unfreeze",
        acceptanceCriteria: null,
        externalKey: "US-7",
        section: "",
      },
    ]);
  });

  it("extracts stories, numbered requirements and criteria from documents", () => {
    const doc = [
      "# Payments BRD",
      "## Introduction",
      "This document describes the payments programme for 2027 and its goals in detail for all teams.",
      "## Transfers",
      "As a retail customer, I want to transfer money between my accounts so that I can manage my cash.",
      "Acceptance criteria:",
      "- Given I have 100 EUR",
      "- When I transfer 50 EUR",
      "- Then my balance is 50 EUR",
      "REQ-12: The daily transfer limit is 10,000 EUR per customer.",
      "## Statements",
      "Customers download monthly statements as PDF from the documents area of online banking.",
    ].join("\n");
    const s = extractStories(doc);
    expect(s.map((x) => x.title)).toEqual([
      "Transfer money between my accounts",
      "The daily transfer limit is 10,000 EUR per customer",
      "Statements",
    ]);
    expect(s[0]?.acceptanceCriteria).toContain("Then my balance is 50 EUR");
    expect(s[1]?.externalKey).toBe("REQ-12");
    expect(s[0]?.section).toBe("Payments BRD > Transfers");
  });

  it("reads Word documents with heading styles", () => {
    const p = (t: string, style?: string) =>
      `<w:p>${style ? `<w:pPr><w:pStyle w:val="${style}"/></w:pPr>` : ""}<w:r><w:t>${t}</w:t></w:r></w:p>`;
    const docx = zip({
      "word/document.xml": `<w:document><w:body>${p("Cards", "Heading1")}${p("As a customer I want to freeze my card so that nobody can use it.")}${p("Given my card is active")}</w:body></w:document>`,
    });
    const s = storiesFromFile("spec.docx", docx);
    expect(s[0]).toMatchObject({
      title: "Freeze my card",
      acceptanceCriteria: "Given my card is active",
      section: "Cards",
    });
  });

  it("refuses PDF and old Office formats with a clear message", () => {
    expect(() => storiesFromFile("spec.pdf", Buffer.from(""))).toThrow(/Word/);
    expect(() => storiesFromFile("plan.xls", Buffer.from(""))).toThrow(/xlsx/);
  });
});

const paymentsApi = [
  {
    path: "src/routes/transfers.ts",
    content: `import { z } from "zod";
const Transfer = z.object({ amount: z.number().positive(), currency: z.string().length(3) });
router.post("/transfers", async (req, res) => {
  if (req.body.amount > limit) throw new LimitError("Daily transfer limit exceeded");
  await producer.send({ topic: "transfer.created", messages: [] });
});
router.get("/accounts/:id", handler);`,
  },
  {
    path: "db/schema.sql",
    content: "CREATE TABLE transfers (\n  id TEXT PRIMARY KEY,\n  amount NUMERIC,\n  currency TEXT\n);\n",
  },
  {
    path: "test/transfers.test.ts",
    content: `it("rejects a transfer over the limit", async () => { await request(app).post("/transfers").send({}); });`,
  },
  { path: "node_modules/x/index.js", content: `router.get("/ignored", h)` },
];
const webApp = [
  {
    path: "src/api.ts",
    content:
      "export const getAccount = (id: string) => fetch(`${API_URL}/accounts/${id}`);\nexport const send = (b: unknown) => axios.post(`${API_URL}/api/transfers`, b);",
  },
];
const notifications = [
  {
    path: "src/main/java/Notify.java",
    content: `@KafkaListener(topics = "transfer.created")\npublic void on(String m) {}\n@Entity\npublic class Transfers {}`,
  },
];

describe("code base learning", () => {
  it("normalises route and URL paths", () => {
    expect(normPath("/accounts/:id/")).toBe("/accounts/{}");
    expect(normPath("/accounts/{accountId}?x=1")).toBe("/accounts/{}");
    expect(normPath("/accounts/123")).toBe("/accounts/{}");
  });

  it("indexes endpoints, rules, models, events and tests, skipping vendored code", () => {
    const ix = indexRepo("payments-api", paymentsApi);
    expect(ix.endpoints.map((e) => `${e.method} ${e.path}`)).toEqual(["POST /transfers", "GET /accounts/{}"]);
    expect(ix.rules.map((r) => r.text)).toEqual(
      expect.arrayContaining([
        expect.stringContaining("Daily transfer limit exceeded"),
        "amount must be positive",
        "currency must be length 3",
      ]),
    );
    expect(ix.entities.map((e) => e.name)).toEqual(["transfers"]);
    expect(ix.entities[0]?.fields).toEqual(["id", "amount", "currency"]);
    expect(ix.topics).toMatchObject([{ name: "transfer.created", role: "produce" }]);
    expect(ix.tests[0]).toMatchObject({
      name: "rejects a transfer over the limit",
      covers: ["POST /transfers"],
    });
    expect(coverageGaps(ix).untestedEndpoints.map((e) => e.path)).toEqual(["/accounts/{}"]);
  });

  it("reads GitHub tarballs", () => {
    const files = readTar(tar({ "org-repo-abc/src/a.ts": "x", "org-repo-abc/README.md": "y" }), (n) =>
      n.endsWith(".ts"),
    );
    expect([...files.keys()]).toEqual(["org-repo-abc/src/a.ts"]);
  });
});

describe("multiple repositories", () => {
  const ixs = [
    indexRepo("payments-api", paymentsApi),
    indexRepo("web-app", webApp),
    indexRepo("notifications", notifications),
  ];
  const links = linkRepos(ixs);

  it("links HTTP calls, events and shared models across repos", () => {
    expect(links.map((l) => `${l.kind} ${l.from} -> ${l.to}: ${l.detail}`).sort()).toEqual([
      "event notifications -> payments-api: transfer.created",
      "http web-app -> payments-api: GET /accounts/{}",
      "http web-app -> payments-api: POST /transfers",
      "shared_model payments-api -> notifications: transfers",
    ]);
  });

  it("says when a change needs an integration or contract test", () => {
    const impact = integrationImpact(
      "payments-api",
      [{ path: "src/routes/transfers.ts", lines: [3] }],
      ixs,
      links,
    );
    expect(impact.map((i) => `${i.level} ${i.otherRepo}`).sort()).toEqual([
      "contract web-app",
      "integration notifications",
    ]);
    expect(integrationImpact("payments-api", [{ path: "README.md", lines: [] }], ixs, links)).toEqual([]);
  });
});

describe("test migration", () => {
  it("converts a Postman collection into API tests", () => {
    const col = {
      info: { name: "Bank" },
      item: [
        {
          name: "Transfers",
          item: [
            {
              name: "Create transfer PAY-1",
              request: {
                method: "POST",
                url: { raw: "{{baseUrl}}/transfers?dryRun=true" },
                header: [
                  { key: "Authorization", value: "Bearer secret" },
                  { key: "X-Channel", value: "web" },
                ],
                body: { mode: "raw", raw: '{"amount":10}' },
              },
              event: [
                {
                  listen: "test",
                  script: {
                    exec: ["pm.response.to.have.status(201);", "pm.expect(jsonData.currency).to.eql('EUR');"],
                  },
                },
              ],
            },
          ],
        },
      ],
    };
    const [t] = importTestFile("bank.postman_collection.json", Buffer.from(JSON.stringify(col)));
    expect(t?.references).toEqual(["PAY-1"]);
    expect(t?.tags).toContain("transfers");
    expect(t?.definition).toMatchObject({
      kind: "api",
      steps: [
        {
          method: "POST",
          path: "/transfers",
          query: { dryRun: "true" },
          headers: { "X-Channel": "web" },
          body: { amount: 10 },
          expect: { status: 201, bodyEquals: { "$.currency": "EUR" } },
        },
      ],
    });
    expect(JSON.stringify(t)).not.toContain("Bearer secret");
  });

  it("converts Playwright, Cypress and Selenium tests into browser steps", () => {
    const pw = `test.describe("x"); describe("Login", () => {
      test("signs in", async ({ page }) => {
        await page.goto("https://bank.test/login");
        await page.getByLabel("Email").fill("dana@example.com");
        await page.getByRole("button", { name: "Sign in" }).click();
        await expect(page).toHaveURL(/dashboard/);
      });
    });`;
    const [p] = importTestFile("login.spec.ts", Buffer.from(pw));
    expect(p?.source.format).toBe("playwright");
    expect(p?.definition).toEqual({
      kind: "ui",
      steps: [
        { action: "goto", value: "/login" },
        { action: "fill", label: "Email", value: "dana@example.com" },
        { action: "click", role: "button", name: "Sign in" },
        { action: "expectUrl", value: "dashboard" },
      ],
    });
    const cy = `it("transfers money", () => { cy.visit("/transfers"); cy.get("#amount").type("50"); cy.contains("Send").click(); cy.contains("Done").should("be.visible"); });`;
    expect(importTestFile("t.cy.js", Buffer.from(cy))[0]?.definition).toMatchObject({
      kind: "ui",
      steps: [
        { action: "goto" },
        { action: "fill", label: "amount", value: "50" },
        { action: "click", text: "Send" },
        { action: "expectVisible", text: "Done" },
      ],
    });
    const se = `def test_login(driver):\n    driver.get("https://bank.test/login")\n    driver.find_element(By.ID, "user").send_keys("dana")\n    driver.find_element(By.ID, "submit").click()\n`;
    expect(importTestFile("test_login.py", Buffer.from(se))[0]).toMatchObject({
      title: "login",
      source: { format: "selenium" },
      definition: {
        kind: "ui",
        steps: [{ action: "goto" }, { action: "fill", label: "user" }, { action: "click", text: "submit" }],
      },
    });
  });

  it("converts Gherkin features and test-management exports, merging step rows", () => {
    const g = importTestFile(
      "t.feature",
      Buffer.from(
        "@smoke\nFeature: Cards\n  Scenario: Freeze\n    Given an active card\n    When I freeze it\n    Then payments are declined\n",
      ),
    );
    expect(g[0]).toMatchObject({
      title: "Cards: Freeze",
      priority: "p0",
      definition: { scenario: { when: ["I freeze it"] } },
    });
    const xray =
      "Issue Key,Summary,Step Action,Expected Result,Priority\nT-1,Login works,Open login,Form shown,High\n,,Submit valid user,Dashboard shown,\nT-2,Logout,Click logout,Login page,Low\n";
    const x = importTestFile("xray.csv", Buffer.from(xray));
    expect(x).toHaveLength(2);
    expect(x[0]).toMatchObject({
      priority: "p1",
      definition: {
        scenario: { when: ["Open login", "Submit valid user"], then: ["Form shown", "Dashboard shown"] },
      },
    });
    const tr = importTestFile(
      "plan.xlsx",
      xlsx([
        ["Title", "Steps", "Expected Result", "References"],
        ["Refund a card payment", "1. Open payment 2. Click refund", "Refund issued", "PAY-9"],
      ]),
    );
    expect(tr[0]).toMatchObject({
      references: ["PAY-9"],
      definition: { scenario: { when: ["Open payment", "Click refund"] } },
    });
  });

  it("removes duplicates within the batch and against existing tests", () => {
    const a = importTestFile(
      "a.feature",
      Buffer.from("Feature: F\n Scenario: Verify login\n  When I log in\n  Then ok\n"),
    );
    const b = importTestFile(
      "b.feature",
      Buffer.from("Feature: F\n Scenario: Verify login\n  When I log in\n  Then ok\n"),
    );
    const r = dedupeTests([...a, ...b], new Set());
    expect(r.unique).toHaveLength(1);
    expect(r.duplicates).toHaveLength(1);
    expect(dedupeTests(a, new Set([a[0]?.fingerprint ?? ""])).unique).toHaveLength(0);
  });
});
