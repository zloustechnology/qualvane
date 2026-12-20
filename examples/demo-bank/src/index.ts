import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * Demo Bank: a tiny banking API used for demos, integration tests and the platform's own self-test.
 * It has switchable seeded bugs so the platform has something real to find.
 */

export const DEMO_TOKEN = "demo-token";
/** A second customer (Omer Cohen), for access-control checks. */
export const DEMO_TOKEN_OTHER = "demo-token-omer";
const TOKENS: Record<string, string> = { [DEMO_TOKEN]: "Noa Levi", [DEMO_TOKEN_OTHER]: "Omer Cohen" };
export const SEED_ACCOUNTS = [
  { id: "acc-1001", owner: "Noa Levi", iban: "DE89370400440532013000", currency: "EUR", balance: 2500 },
  { id: "acc-1002", owner: "Noa Levi", iban: "DE02120300000000202051", currency: "EUR", balance: 150 },
  { id: "acc-2001", owner: "Omer Cohen", iban: "DE75512108001245126199", currency: "USD", balance: 9800 },
];

export interface DemoBankBugs {
  /** GET /accounts/{id} returns any customer's account (broken object-level authorization, OWASP API1). */
  idor?: boolean;
  /** Malformed JSON returns a stack trace. */
  leakyErrors?: boolean;
  /** GET /accounts takes ~250 ms extra per call (an N+1 query in a real app). */
  slowAccounts?: boolean;
  /** The web app's accounts page has accessibility barriers (image without alt text, unnamed button, low contrast). */
  a11yBarriers?: boolean;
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
    if (url.pathname === "/app" || url.pathname.startsWith("/app/"))
      return webApp(req, res, url, accounts, bugs);
    if (url.pathname === "/openapi.json") return send(200, demoBankOpenApi);
    const owner = TOKENS[(req.headers.authorization ?? "").replace(/^Bearer /, "")];
    if (!owner) return send(401, { error: "unauthorized" });

    const view = (a: (typeof SEED_ACCOUNTS)[number]) => {
      const { currency, ...rest } = a;
      return bugs.missingCurrency ? rest : { ...rest, currency };
    };

    if (req.method === "GET" && url.pathname === "/accounts") {
      if (bugs.slowAccounts) await new Promise((r) => setTimeout(r, 250));
      return send(200, [...accounts.values()].filter((a) => a.owner === owner).map(view));
    }
    const accM = /^\/accounts\/([^/]+)$/.exec(url.pathname);
    if (req.method === "GET" && accM) {
      const a = accounts.get(decodeURIComponent(accM[1]!));
      return a && (a.owner === owner || bugs.idor)
        ? send(200, view(a))
        : send(404, { error: "account not found" });
    }
    if (req.method === "POST" && url.pathname === "/transfers") {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      let b: Record<string, unknown>;
      try {
        b = JSON.parse(Buffer.concat(chunks).toString() || "{}");
      } catch (e) {
        if (bugs.leakyErrors) return send(500, { error: String((e as Error).stack) });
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
      if (!from || !to || from.owner !== owner) return send(400, { error: "unknown account" });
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

// ---------------------------------------------------------------------------
// Minimal web UI (server-rendered) so UI tests have something real to drive.
// ---------------------------------------------------------------------------

type Acc = (typeof SEED_ACCOUNTS)[number];
const escHtml = (v: unknown) =>
  String(v).replace(
    /[&<>"']/g,
    (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!,
  );

function page(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${escHtml(title)} - Demo Bank</title>
<style>body{font-family:system-ui;margin:40px;max-width:720px}label{display:block;margin-top:12px}input,select{padding:6px;font-size:16px}
button{margin-top:16px;padding:8px 16px;font-size:16px}table{border-collapse:collapse}td,th{border:1px solid #ccc;padding:6px 10px}
[role=alert]{color:#a00}</style></head><body><nav><a href="/app/accounts">Accounts</a> · <a href="/app/transfer">New transfer</a> · <a href="/app/logout">Sign out</a></nav>${body}</body></html>`;
}

async function readForm(req: import("node:http").IncomingMessage): Promise<URLSearchParams> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return new URLSearchParams(Buffer.concat(chunks).toString());
}

async function webApp(
  req: import("node:http").IncomingMessage,
  res: import("node:http").ServerResponse,
  url: URL,
  accounts: Map<string, Acc>,
  bugs: DemoBankBugs,
): Promise<void> {
  const htmlRes = (status: number, body: string, headers: Record<string, string> = {}) => {
    res.writeHead(status, { "content-type": "text/html; charset=utf-8", ...headers });
    res.end(body);
  };
  const redirect = (to: string, headers: Record<string, string> = {}) => {
    res.writeHead(303, { location: to, ...headers });
    res.end();
  };
  const signedIn = /(?:^|; )bank_session=ok(?:;|$)/.test(req.headers.cookie ?? "");

  if (url.pathname === "/app/login") {
    if (req.method === "POST") {
      const f = await readForm(req);
      if (f.get("username") === "noa" && f.get("password") === "demo") {
        return redirect("/app/accounts", {
          "set-cookie": "bank_session=ok; Path=/app; HttpOnly; SameSite=Lax",
        });
      }
      return htmlRes(
        401,
        page("Sign in", `<h1>Sign in</h1><p role="alert">Wrong username or password.</p>${loginForm()}`),
      );
    }
    return htmlRes(200, page("Sign in", `<h1>Sign in</h1>${loginForm()}`));
  }
  if (url.pathname === "/app/logout")
    return redirect("/app/login", { "set-cookie": "bank_session=; Path=/app; Max-Age=0" });
  if (!signedIn) return redirect("/app/login");

  if (url.pathname === "/app" || url.pathname === "/app/accounts") {
    const rows = [...accounts.values()]
      .filter((a) => a.owner === "Noa Levi")
      .map(
        (a) =>
          `<tr><td>${escHtml(a.id)}</td><td>${escHtml(a.iban)}</td><td>${a.balance.toFixed(2)} ${escHtml(a.currency)}</td></tr>`,
      )
      .join("");
    const barriers = bugs.a11yBarriers
      ? `<img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" width="200" height="40"><button type="button"><svg width="16" height="16" aria-hidden="true"></svg></button><p style="color:#c8c8c8;background:#fff">Rates may change without notice.</p>`
      : "";
    return htmlRes(
      200,
      page(
        "Accounts",
        `<h1>Your accounts</h1>${barriers}<table><thead><tr><th>Account</th><th>IBAN</th><th>Balance</th></tr></thead><tbody>${rows}</tbody></table>`,
      ),
    );
  }
  if (url.pathname === "/app/transfer") {
    const mine = [...accounts.values()].filter((a) => a.owner === "Noa Levi");
    const opts = mine
      .map(
        (a) =>
          `<option value="${escHtml(a.id)}">${escHtml(a.id)} (${a.balance.toFixed(2)} ${escHtml(a.currency)})</option>`,
      )
      .join("");
    const form = (msg = "") =>
      `<h1>New transfer</h1>${msg}<form method="post"><label>From account <select name="from">${opts}</select></label>
<label>To account <select name="to">${opts}</select></label><label>Amount <input name="amount" inputmode="decimal"></label>
<label>Reference <input name="reference"></label><button type="submit">Send transfer</button></form>`;
    if (req.method === "POST") {
      const f = await readForm(req);
      const amount = Number(f.get("amount"));
      const from = accounts.get(f.get("from") ?? "");
      const to = accounts.get(f.get("to") ?? "");
      const fail = (m: string) =>
        htmlRes(400, page("New transfer", form(`<p role="alert">${escHtml(m)}</p>`)));
      if (!Number.isFinite(amount) || (amount <= 0 && !bugs.negativeTransfer))
        return fail("Enter an amount greater than 0.");
      if (!from || !to || from.id === to.id) return fail("Choose two different accounts.");
      if (from.balance < amount) return fail("Insufficient funds.");
      from.balance = Math.round((from.balance - amount) * 100) / 100;
      to.balance = Math.round((to.balance + amount) * 100) / 100;
      return htmlRes(
        200,
        page(
          "Transfer booked",
          `<h1>Transfer booked</h1><p>${amount.toFixed(2)} ${escHtml(from.currency)} sent from ${escHtml(from.id)} to ${escHtml(to.id)}.</p><a href="/app/accounts">Back to accounts</a>`,
        ),
      );
    }
    return htmlRes(200, page("New transfer", form()));
  }
  return htmlRes(404, page("Not found", "<h1>Page not found</h1>"));
}

function loginForm(): string {
  return `<form method="post" action="/app/login"><label>Username <input name="username" autocomplete="username"></label>
<label>Password <input name="password" type="password" autocomplete="current-password"></label><button type="submit">Sign in</button></form>
<p><small>Demo user: noa / demo</small></p>`;
}
