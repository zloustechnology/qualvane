import { ValidationError } from "./context.js";

/**
 * Five-field cron (minute hour day-of-month month day-of-week), evaluated in UTC.
 * Supports `*`, numbers, ranges `a-b`, lists `a,b` and steps `*\/n` / `a-b/n`. Sunday is 0 (7 also accepted).
 * When both day fields are restricted, a day matches if either does (classic cron rule).
 */
export interface Cron {
  minutes: Set<number>;
  hours: Set<number>;
  days: Set<number>;
  months: Set<number>;
  weekdays: Set<number>;
  dayRestricted: boolean;
  weekdayRestricted: boolean;
}

const RANGES: [number, number][] = [
  [0, 59],
  [0, 23],
  [1, 31],
  [1, 12],
  [0, 7],
];

function field(text: string, [min, max]: [number, number]): Set<number> {
  const out = new Set<number>();
  for (const part of text.split(",")) {
    const m = /^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/.exec(part);
    if (!m) throw new ValidationError(`bad cron field: ${text}`);
    const [lo, hi] =
      m[1] === "*"
        ? [min, max]
        : m[1]!.includes("-")
          ? (m[1]!.split("-").map(Number) as [number, number])
          : [Number(m[1]), m[2] ? max : Number(m[1])];
    const step = m[2] ? Number(m[2]) : 1;
    if (lo < min || hi > max || lo > hi || step < 1)
      throw new ValidationError(`cron value out of range: ${text}`);
    for (let v = lo; v <= hi; v += step) out.add(v);
  }
  return out;
}

export function parseCron(expr: string): Cron {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) throw new ValidationError("cron needs 5 fields: minute hour day month weekday");
  const [mi, h, d, mo, w] = parts.map((p, i) => field(p, RANGES[i]!));
  if (w!.has(7)) w!.add(0);
  return {
    minutes: mi!,
    hours: h!,
    days: d!,
    months: mo!,
    weekdays: w!,
    dayRestricted: parts[2] !== "*",
    weekdayRestricted: parts[4] !== "*",
  };
}

function dayMatches(c: Cron, t: Date): boolean {
  const dom = c.days.has(t.getUTCDate());
  const dow = c.weekdays.has(t.getUTCDay());
  if (c.dayRestricted && c.weekdayRestricted) return dom || dow;
  if (c.dayRestricted) return dom;
  if (c.weekdayRestricted) return dow;
  return true;
}

/** First matching minute strictly after `from`. Searches up to ~4 years ahead. */
export function nextCronTime(expr: string | Cron, from: Date): Date {
  const c = typeof expr === "string" ? parseCron(expr) : expr;
  const t = new Date(from.getTime());
  t.setUTCSeconds(0, 0);
  t.setUTCMinutes(t.getUTCMinutes() + 1);
  const limit = from.getTime() + 4 * 366 * 86400_000;
  while (t.getTime() < limit) {
    if (!c.months.has(t.getUTCMonth() + 1)) {
      t.setUTCMonth(t.getUTCMonth() + 1, 1);
      t.setUTCHours(0, 0);
      continue;
    }
    if (!dayMatches(c, t)) {
      t.setUTCDate(t.getUTCDate() + 1);
      t.setUTCHours(0, 0);
      continue;
    }
    if (!c.hours.has(t.getUTCHours())) {
      t.setUTCHours(t.getUTCHours() + 1, 0);
      continue;
    }
    if (!c.minutes.has(t.getUTCMinutes())) {
      t.setUTCMinutes(t.getUTCMinutes() + 1);
      continue;
    }
    return t;
  }
  throw new ValidationError(`cron never matches: ${typeof expr === "string" ? expr : "(parsed)"}`);
}
