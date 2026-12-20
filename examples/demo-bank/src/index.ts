import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * Demo Bank: a tiny banking API used for demos, integration tests and the platform's own self-test.
 * It has switchable seeded bugs so the platform has something real to find.
 */

export const DEMO_TOKEN = "demo-token";
export const SEED_ACCOUNTS = [
  { id: "acc-1001", owner: "Noa Levi", iban: "DE89370400440532013000", currency: "EUR", balance: 2500 },
  { id: "acc-1002", owner: "Noa Levi", iban: "DE02120300000000202051", currency: "EUR", balance: 150 },
  { id: "acc-2001", owner: "Omer Cohen", iban: "DE75512108001245126199", currency: "USD", balance: 9800 },
];

export interface DemoBankBugs {
  /** Transfers with amount <= 0 are accepted (and move money the wrong way). */
  negativeTransfer?: boolean;
  /** GET /accounts/{id} omits the currency field (contract break). */
  missingCurrency?: boolean;
}

export const demoBankOpenApi = {
  openapi: "3.0.3",
  info: { title: "Demo Bank API", version: "1.0.0" },
  security: [{ bearer: [] }],
  components: {
    securitySchemes: { bearer: { type: "http", scheme: "bearer" } },
    schemas: {
      Account: {
        type: "object",
        required: ["id", "iban", "currency", "balance"],
        properties: {
          id: { type: "string", example: "acc-1001" },
          owner: { type: "string" },
          iban: { type: "string" },
          currency: { type: "string", enum: ["EUR", "USD"] },
          balance: { type: "number", minimum: 0 },
        },
      },
      NewTransfer: {
        type: "object",
        required: ["fromAccountId", "toAccountId", "amount", "currency"],
        properties: {
          fromAccountId: { type: "string", example: "acc-1001" },
          toAccountId: { type: "string", example: "acc-1002" },
          amount: { type: "number", exclusiveMinimum: 0, maximum: 10000, example: 25.5 },
          currency: { type: "string", enum: ["EUR", "USD"], example: "EUR" },
          reference: { type: "string", maxLength: 140, example: "Rent" },
        },
      },
      Transfer: {
        type: "object",
        required: ["id", "fromAccountId", "toAccountId", "amount", "currency", "status"],
        properties: {
          id: { type: "string" },
          fromAccountId: { type: "string" },
          toAccountId: { type: "string" },
          amount: { type: "number" },
          currency: { type: "string" },
          reference: { type: "string" },
          status: { type: "string", enum: ["booked", "rejected"] },
          createdAt: { type: "string", format: "date-time" },
        },
      },
      Error: { type: "object", required: ["error"], properties: { error: { type: "string" } } },
    },
  },
  paths: {
    "/accounts": {
      get: {
        operationId: "listAccounts",
        summary: "List the customer's accounts",
        tags: ["accounts"],
        responses: {
          "200": {
            description: "ok",
            content: {
              "application/json": {
                schema: { type: "array", items: { $ref: "#/components/schemas/Account" } },
              },
            },
          },
        },
      },
    },
    "/accounts/{id}": {
      get: {
        operationId: "getAccount",
        summary: "Get one account",
        tags: ["accounts"],
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
        responses: {
          "200": {
            description: "ok",
            content: { "application/json": { schema: { $ref: "#/components/schemas/Account" } } },
          },
          "404": {
            description: "not found",
            content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } },
          },
        },
      },
    },
    "/transfers": {
      post: {
        operationId: "createTransfer",
        summary: "Transfer money between accounts",
        tags: ["transfers"],
        requestBody: {
          required: true,
          content: { "application/json": { schema: { $ref: "#/components/schemas/NewTransfer" } } },
        },
        responses: {
          "201": {
            description: "booked",
            content: { "application/json": { schema: { $ref: "#/components/schemas/Transfer" } } },
          },
          "400": {
            description: "invalid",
            content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } },
          },
          "422": {
            description: "insufficient funds",
            content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } },
          },
        },
      },
    },
  },
} as const;

export interface DemoBank {
  url: string;
  bugs: DemoBankBugs;
  close(): Promise<void>;
}

export async function startDemoBank(opts: { port?: number; bugs?: DemoBankBugs } = {}): Promise<DemoBank> {
  const bugs: DemoBankBugs = { ...(opts.bugs ?? {}) };
  const accounts = new Map(SEED_ACCOUNTS.map((a) => [a.id, { ...a }]));
  const transfers = new Map<string, Record<string, unknown>>();

  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://bank");
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (url.pathname === "/health") return send(200, { ok: true });
    if (url.pathname === "/openapi.json") return send(200, demoBankOpenApi);
    if (req.headers.authorization !== `Bearer ${DEMO_TOKEN}`) return send(401, { error: "unauthorized" });

    const view = (a: (typeof SEED_ACCOUNTS)[number]) => {
      const { currency, ...rest } = a;
      return bugs.missingCurrency ? rest : { ...rest, currency };
    };

    if (req.method === "GET" && url.pathname === "/accounts")
      return send(200, [...accounts.values()].map(view));
    const accM = /^\/accounts\/([^/]+)$/.exec(url.pathname);
    if (req.method === "GET" && accM) {
      const a = accounts.get(decodeURIComponent(accM[1]!));
      return a ? send(200, view(a)) : send(404, { error: "account not found" });
    }
    if (req.method === "POST" && url.pathname === "/transfers") {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      let b: Record<string, unknown>;
      try {
        b = JSON.parse(Buffer.concat(chunks).toString() || "{}");
      } catch {
        return send(400, { error: "invalid JSON" });
      }
      for (const f of ["fromAccountId", "toAccountId", "amount", "currency"]) {
        if (b[f] === undefined) return send(400, { error: `${f} is required` });
      }
      const amount = Number(b.amount);
      if (!Number.isFinite(amount)) return send(400, { error: "amount must be a number" });
      if (amount <= 0 && !bugs.negativeTransfer) return send(400, { error: "amount must be positive" });
      if (amount > 10000) return send(400, { error: "amount above per-transfer limit" });
      const from = accounts.get(String(b.fromAccountId));
      const to = accounts.get(String(b.toAccountId));
      if (!from || !to) return send(400, { error: "unknown account" });
      if (from.currency !== b.currency || to.currency !== b.currency)
        return send(400, { error: "currency mismatch" });
      if (from.balance < amount) return send(422, { error: "insufficient funds" });
      from.balance = Math.round((from.balance - amount) * 100) / 100;
      to.balance = Math.round((to.balance + amount) * 100) / 100;
      const t = {
        id: `trf-${randomUUID().slice(0, 8)}`,
        fromAccountId: from.id,
        toAccountId: to.id,
        amount,
        currency: b.currency,
        ...(b.reference ? { reference: String(b.reference) } : {}),
        status: "booked",
        createdAt: new Date().toISOString(),
      };
      transfers.set(t.id, t);
      return send(201, t);
    }
    return send(404, { error: "not found" });
  });
  await new Promise<void>((r) => server.listen(opts.port ?? 0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    bugs,
    close: () => new Promise((r, j) => server.close((e) => (e ? j(e) : r()))),
  };
}
