import { ArchiveError, readZip, xmlText } from "./archive.js";

export type Table = string[][];

/** RFC 4180 CSV with delimiter detection (comma, semicolon, tab), quoted fields, CRLF and a BOM. */
export function parseCsv(text: string): Table {
  const src = text.replace(/^\uFEFF/, "");
  const firstLine = src.slice(0, src.search(/\r?\n|$/));
  const counts = [",", ";", "\t"].map((d) => [d, firstLine.split(d).length] as const);
  const delim = counts.sort((a, b) => b[1] - a[1])[0]?.[0] ?? ",";
  const rows: Table = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"' && src[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"' && cell === "") quoted = true;
    else if (ch === delim) {
      row.push(cell);
      cell = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && src[i + 1] === "\n") i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else cell += ch;
  }
  if (cell !== "" || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows.filter((r) => r.some((c) => c.trim() !== ""));
}

function colIndex(ref: string): number {
  const letters = /^[A-Z]+/.exec(ref)?.[0] ?? "A";
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

/** Reads every worksheet of an .xlsx workbook as text cells (shared strings, inline strings, numbers). */
export function readXlsx(buf: Buffer): { name: string; rows: Table }[] {
  const files = readZip(buf, (n) => n.startsWith("xl/"));
  const shared: string[] = [];
  const sst = files.get("xl/sharedStrings.xml")?.toString("utf8") ?? "";
  for (const si of sst.matchAll(/<si>([\s\S]*?)<\/si>/g)) {
    shared.push(xmlText([...(si[1] ?? "").matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((m) => m[1]).join("")));
  }
  const wb = files.get("xl/workbook.xml")?.toString("utf8");
  if (!wb) throw new ArchiveError("not an Excel workbook (.xlsx)");
  const rels = files.get("xl/_rels/workbook.xml.rels")?.toString("utf8") ?? "";
  const target = new Map(
    [...rels.matchAll(/<Relationship\b[^>]*>/g)].map((m) => [
      /Id="([^"]+)"/.exec(m[0])?.[1] ?? "",
      /Target="([^"]+)"/.exec(m[0])?.[1] ?? "",
    ]),
  );
  const sheets: { name: string; rows: Table }[] = [];
  for (const s of wb.matchAll(/<sheet\b[^>]*>/g)) {
    const name = xmlText(/name="([^"]*)"/.exec(s[0])?.[1] ?? "Sheet");
    const rid = /r:id="([^"]+)"/.exec(s[0])?.[1] ?? "";
    const t = (target.get(rid) ?? "").replace(/^\/?(xl\/)?/, "");
    const xml = files.get(`xl/${t}`)?.toString("utf8");
    if (!xml) continue;
    const rows: Table = [];
    for (const r of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
      const row: string[] = [];
      for (const c of (r[1] ?? "").matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const attrs = c[1] ?? "";
        const inner = c[2] ?? "";
        const ref = /r="([A-Z]+\d+)"/.exec(attrs)?.[1];
        const type = /t="([^"]+)"/.exec(attrs)?.[1];
        let v = "";
        if (type === "s") v = shared[Number(/<v>([^<]*)<\/v>/.exec(inner)?.[1] ?? -1)] ?? "";
        else if (type === "inlineStr")
          v = xmlText([...inner.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((m) => m[1]).join(""));
        else v = xmlText(/<v>([^<]*)<\/v>/.exec(inner)?.[1] ?? "");
        const idx = ref ? colIndex(ref) : row.length;
        while (row.length < idx) row.push("");
        row[idx] = v;
      }
      if (row.some((x) => x.trim() !== "")) rows.push(row);
    }
    sheets.push({ name, rows });
  }
  return sheets;
}

/** Finds the header row (the first row with at least two known column names) and maps rows to objects. */
export function tableToRecords(
  rows: Table,
  aliases: Record<string, string[]>,
): { records: Record<string, string>[]; columns: Record<string, string> } {
  const norm = (s: string) =>
    s
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .trim();
  for (let h = 0; h < Math.min(rows.length, 10); h++) {
    const header = (rows[h] ?? []).map(norm);
    const map = new Map<string, number>();
    const columns: Record<string, string> = {};
    for (const [field, names] of Object.entries(aliases)) {
      const i = header.findIndex((c) => names.includes(c));
      const j = i >= 0 ? i : header.findIndex((c) => names.some((n) => n.length > 3 && c.includes(n)));
      if (j >= 0 && ![...map.values()].includes(j)) {
        map.set(field, j);
        columns[field] = rows[h]?.[j] ?? "";
      }
    }
    if (map.size >= 2 || (map.size === 1 && map.has("title"))) {
      const records = rows.slice(h + 1).map((r) => {
        const rec: Record<string, string> = {};
        for (const [field, i] of map) rec[field] = (r[i] ?? "").trim();
        return rec;
      });
      return { records: records.filter((r) => Object.values(r).some((v) => v)), columns };
    }
  }
  return { records: [], columns: {} };
}
