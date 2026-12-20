import { fakeIban, generateTestData, rng } from "./synth.js";

type Rec = Record<string, unknown>;
type Rand = () => number;

const int = (r: Rand, min: number, max: number) => Math.floor(r() * (max - min + 1)) + min;
const money = (n: number) => Math.round(n * 100) / 100;
const addDays = (iso: string, days: number) => new Date(Date.parse(iso) + days * 86_400_000).toISOString();

const CITIES_BY_COUNTRY: Record<string, string[]> = {
  IL: ["Tel Aviv", "Jerusalem", "Haifa"],
  DE: ["Berlin", "Munich", "Frankfurt"],
  FR: ["Paris", "Lyon", "Toulouse"],
  ES: ["Madrid", "Barcelona", "Valencia"],
  GB: ["London", "Manchester", "Leeds"],
  US: ["New York", "Austin", "Chicago"],
};
const CURRENCY_BY_COUNTRY: Record<string, string> = {
  IL: "ILS",
  DE: "EUR",
  FR: "EUR",
  ES: "EUR",
  GB: "GBP",
  US: "USD",
};
const IBAN_PREFIX: Record<string, string> = { DE: "DE", FR: "FR", ES: "ES", GB: "GB", IL: "IL" };

/**
 * Business rules that make generated records internally consistent. A field the caller fixed (override)
 * is never changed; dependent fields follow it (e.g. status "defaulted" -> daysOverdue >= 90).
 */
export const CONSISTENCY: Record<string, (rec: Rec, r: Rand, fixed: Set<string>) => Rec> = {
  customer(rec, r, fixed) {
    const out = { ...rec };
    const country = String(out.country ?? "DE");
    if (!fixed.has("city") && CITIES_BY_COUNTRY[country])
      out.city = CITIES_BY_COUNTRY[country]![int(r, 0, 2)];
    if (!fixed.has("email") && out.firstName && out.lastName) {
      out.email =
        `${String(out.firstName).toLowerCase()}.${String(out.lastName).toLowerCase()}${int(r, 1, 99)}@example.test`.replace(
          /[^a-z0-9.@-]/g,
          "",
        );
    }
    return out;
  },
  account(rec, r, fixed) {
    const out = { ...rec };
    if (out.status === "closed" && !fixed.has("balance")) out.balance = 0;
    if (typeof out.balance === "number") out.balance = money(out.balance);
    const cur = String(out.currency ?? "EUR");
    if (!fixed.has("iban") && cur === "EUR") out.iban = fakeIban(r);
    return out;
  },
  loan(rec, r, fixed) {
    const out = { ...rec };
    if (!fixed.has("daysOverdue")) {
      out.daysOverdue =
        out.status === "overdue" ? int(r, 1, 89) : out.status === "defaulted" ? int(r, 90, 180) : 0;
    }
    if (!fixed.has("outstanding")) {
      const p = Number(out.principal ?? 0);
      out.outstanding = out.status === "repaid" ? 0 : money(p * (0.2 + r() * 0.8));
    }
    return out;
  },
  policy(rec, r, fixed) {
    const out = { ...rec };
    const today = new Date().toISOString().slice(0, 10);
    if (out.status === "quoted" && !fixed.has("startDate"))
      out.startDate = addDays(today, int(r, 1, 30)).slice(0, 10);
    if (out.status === "lapsed" && !fixed.has("startDate"))
      out.startDate = addDays(today, -int(r, 400, 900)).slice(0, 10);
    if (!fixed.has("endDate") && typeof out.startDate === "string") {
      out.endDate = addDays(`${out.startDate}T00:00:00Z`, 365).slice(0, 10);
    }
    return out;
  },
};

export function makeConsistent(
  entity: string,
  records: unknown[],
  seed: number,
  overrides: Rec = {},
): unknown[] {
  const rule = CONSISTENCY[entity];
  if (!rule) return records;
  const r = rng(seed + 7);
  const fixed = new Set(Object.keys(overrides));
  return records.map((x) => (x && typeof x === "object" ? rule(x as Rec, r, fixed) : x));
}

export interface BankDataSetSpec {
  customers: number;
  accountsPerCustomer?: number;
  transactionsPerAccount?: number;
  seed?: number;
  /** Fixed country for all customers (sets currency and IBAN country too). */
  country?: string;
}

export interface BankDataSet {
  customers: Rec[];
  accounts: Rec[];
  transactions: Rec[];
}

/**
 * Linked customers -> accounts -> transactions. Balances equal the opening balance plus the booked
 * transactions, never go below zero, and every transaction is after its account was opened.
 */
export function generateBankDataSet(spec: BankDataSetSpec): BankDataSet {
  const seed = spec.seed ?? 42;
  const r = rng(seed);
  const n = Math.min(spec.customers, 2000);
  const customers = makeConsistent(
    "customer",
    generateTestData({
      entity: "customer",
      count: n,
      seed,
      ...(spec.country ? { overrides: { country: spec.country } } : {}),
    }),
    seed,
    spec.country ? { country: spec.country } : {},
  ) as Rec[];
  const accounts: Rec[] = [];
  const transactions: Rec[] = [];
  let seq = 0;
  const id = (p: string) => `${p}-${seed}-${(++seq).toString(36).padStart(5, "0")}`;
  for (const c of customers) {
    c.id = id("cus");
    const country = String(c.country ?? "DE");
    const currency = CURRENCY_BY_COUNTRY[country] ?? "EUR";
    for (let a = 0; a < (spec.accountsPerCustomer ?? 2); a++) {
      const openedAt = addDays("2024-01-01T00:00:00Z", int(r, 0, 500));
      let balance = money(int(r, 0, 5000) + r());
      const opening = balance;
      const acc: Rec = {
        id: id("acc"),
        customerId: c.id,
        iban: IBAN_PREFIX[country] ? fakeIban(r).replace(/^DE/, IBAN_PREFIX[country]!) : fakeIban(r),
        currency,
        status: "active",
        openedAt: openedAt.slice(0, 10),
        openingBalance: opening,
      };
      let t = openedAt;
      for (let k = 0; k < (spec.transactionsPerAccount ?? 5); k++) {
        t = addDays(t, int(r, 1, 20));
        const credit = balance < 50 || r() < 0.45;
        const amount = money(credit ? int(r, 10, 3000) + r() : Math.min(balance, int(r, 1, 800) + r()));
        if (amount <= 0) continue;
        balance = money(balance + (credit ? amount : -amount));
        transactions.push({
          id: id("trx"),
          accountId: acc.id,
          amount,
          currency,
          direction: credit ? "credit" : "debit",
          counterpartyName: credit
            ? "Employer Ltd"
            : ["Grocer", "Utility Co", "Landlord", "Telecom"][int(r, 0, 3)],
          counterpartyIban: fakeIban(r),
          bookedAt: t,
          balanceAfter: balance,
        });
      }
      acc.balance = balance;
      accounts.push(acc);
    }
  }
  return { customers, accounts, transactions };
}

/** Checks the invariants above; used by tests and offered to users as a data quality report. */
export function checkBankDataSet(d: BankDataSet): string[] {
  const problems: string[] = [];
  const byAcc = new Map<string, Rec[]>();
  for (const t of d.transactions)
    byAcc.set(String(t.accountId), [...(byAcc.get(String(t.accountId)) ?? []), t]);
  const customerIds = new Set(d.customers.map((c) => c.id));
  for (const a of d.accounts) {
    if (!customerIds.has(a.customerId)) problems.push(`${a.id}: unknown customer`);
    let bal = Number(a.openingBalance);
    for (const t of byAcc.get(String(a.id)) ?? []) {
      bal = money(bal + (t.direction === "credit" ? 1 : -1) * Number(t.amount));
      if (bal < 0) problems.push(`${a.id}: negative balance after ${t.id}`);
      if (String(t.bookedAt) < String(a.openedAt)) problems.push(`${t.id}: booked before account opened`);
      if (t.currency !== a.currency) problems.push(`${t.id}: currency differs from account`);
    }
    if (money(bal) !== a.balance) problems.push(`${a.id}: balance ${a.balance} != ${money(bal)}`);
  }
  return problems;
}
