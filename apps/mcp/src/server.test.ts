import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createOfflineLLM } from "@qualvane/agents";
import { DEMO_TOKEN, type DemoBank, demoBankOpenApi, startDemoBank } from "@qualvane/demo-bank";
import { Platform } from "@qualvane/platform";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createMcpServer } from "./server.js";

let platform: Platform;
let client: Client;
let bank: DemoBank;

beforeAll(async () => {
  platform = await Platform.create({ evidenceSigningKey: "k", llm: createOfflineLLM() });
  const org = await platform.core.orgs.createOrg("A");
  const server = createMcpServer(platform, { orgId: org.id, actor: "agent:test", scopes: ["admin"] });
  const [a, b] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: "test", version: "1" });
  await Promise.all([server.connect(a), client.connect(b)]);
  bank = await startDemoBank({ bugs: { negativeTransfer: true } });
});
afterAll(async () => {
  await client.close();
  await bank.close();
  await platform.close();
});

// biome-ignore lint/suspicious/noExplicitAny: test helper returns arbitrary tool JSON
async function tool<T = any>(name: string, args: Record<string, unknown> = {}): Promise<T> {
  const res = (await client.callTool({ name, arguments: args })) as {
    content: { text: string }[];
    isError?: boolean;
  };
  if (res.isError) throw new Error(res.content[0]!.text);
  return JSON.parse(res.content[0]!.text) as T;
}

it("exposes the core tools", async () => {
  const { tools } = await client.listTools();
  expect(tools.map((t) => t.name)).toEqual(
    expect.arrayContaining([
      "review_requirement",
      "generate_test_cases",
      "verify_change",
      "verify_defect",
      "generate_test_data",
      "start_mock",
    ]),
  );
});

it("lets an agent find and verify a defect end to end", async () => {
  const p = await tool("create_project", { name: "Bank", baseUrl: bank.url, openapi: demoBankOpenApi });
  const cases = await tool<{ id: string }[]>("generate_test_cases", { projectId: p.id });
  await tool("approve_test_cases", { ids: cases.map((c) => c.id) });
  const v = await tool("verify_change", { projectId: p.id, authHeader: `Bearer ${DEMO_TOKEN}` });
  expect(v.verdict).toBe("fail");
  expect(v.defects.length).toBeGreaterThan(0);
  bank.bugs.negativeTransfer = false;
  const fixed = await tool("verify_defect", { id: v.defects[0].key, authHeader: `Bearer ${DEMO_TOKEN}` });
  expect(fixed.status).toBe("closed");
  expect((await tool("verify_evidence")).valid).toBe(true);
});

it("returns tool errors instead of throwing", async () => {
  const res = (await client.callTool({ name: "get_defect", arguments: { id: "DEF-999" } })) as {
    isError?: boolean;
  };
  expect(res.isError).toBe(true);
  const data = await tool<unknown[]>("generate_test_data", {
    entity: "loan",
    count: 2,
    overrides: { status: "overdue" },
  });
  expect(data).toHaveLength(2);
});
