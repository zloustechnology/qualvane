import { gunzipSync, inflateRawSync } from "node:zlib";

/** Limits that keep a hostile archive (zip bomb, huge tarball) from exhausting memory. */
export const ARCHIVE_LIMITS = {
  maxEntries: 20_000,
  maxEntryBytes: 8 * 1024 * 1024,
  maxTotalBytes: 256 * 1024 * 1024,
};

export class ArchiveError extends Error {}

/**
 * Minimal ZIP reader (stored and deflate entries), enough for .xlsx and .docx files.
 * Reads the central directory, so data descriptors and streaming zips are handled.
 */
export function readZip(buf: Buffer, wanted?: (name: string) => boolean): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65_557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new ArchiveError("not a zip file");
  const count = buf.readUInt16LE(eocd + 10);
  if (count > ARCHIVE_LIMITS.maxEntries) throw new ArchiveError("zip has too many entries");
  let p = buf.readUInt32LE(eocd + 16);
  let total = 0;
  for (let n = 0; n < count; n++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50)
      throw new ArchiveError("corrupt zip directory");
    const method = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const size = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.toString("utf8", p + 46, p + 46 + nameLen);
    p += 46 + nameLen + extraLen + commentLen;
    if (name.endsWith("/") || (wanted && !wanted(name))) continue;
    if (size > ARCHIVE_LIMITS.maxEntryBytes) throw new ArchiveError(`zip entry ${name} is too large`);
    total += size;
    if (total > ARCHIVE_LIMITS.maxTotalBytes) throw new ArchiveError("zip expands too large");
    if (local + 30 > buf.length || buf.readUInt32LE(local) !== 0x04034b50)
      throw new ArchiveError("corrupt zip entry");
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const data = buf.subarray(start, start + compSize);
    if (method === 0) out.set(name, Buffer.from(data));
    else if (method === 8)
      out.set(name, inflateRawSync(data, { maxOutputLength: ARCHIVE_LIMITS.maxEntryBytes }));
    else throw new ArchiveError(`unsupported zip compression ${method} in ${name}`);
  }
  return out;
}

/** Reads a .tar or .tar.gz (as served by GitHub's tarball endpoint). Regular files only. */
export function readTar(input: Buffer, wanted?: (name: string) => boolean): Map<string, Buffer> {
  const buf =
    input[0] === 0x1f && input[1] === 0x8b
      ? gunzipSync(input, { maxOutputLength: ARCHIVE_LIMITS.maxTotalBytes })
      : input;
  const out = new Map<string, Buffer>();
  let p = 0;
  let longName: string | null = null;
  let paxPath: string | null = null;
  let entries = 0;
  while (p + 512 <= buf.length) {
    const header = buf.subarray(p, p + 512);
    if (header.every((b) => b === 0)) break;
    const field = (o: number, l: number) => header.toString("utf8", o, o + l).replace(/\0.*$/s, "");
    const size = Number.parseInt(field(124, 12).trim() || "0", 8);
    const type = String.fromCharCode(header[156] ?? 48);
    const prefix = field(345, 155);
    let name = prefix ? `${prefix}/${field(0, 100)}` : field(0, 100);
    const body = buf.subarray(p + 512, p + 512 + size);
    p += 512 + Math.ceil(size / 512) * 512;
    if (++entries > ARCHIVE_LIMITS.maxEntries) throw new ArchiveError("archive has too many entries");
    if (type === "L") {
      longName = body.toString("utf8").replace(/\0.*$/s, "");
      continue;
    }
    if (type === "x") {
      const m = /\d+ path=([^\n]*)\n/.exec(body.toString("utf8"));
      paxPath = m?.[1] ?? null;
      continue;
    }
    if (type === "g") continue;
    if (longName) name = longName;
    if (paxPath) name = paxPath;
    longName = null;
    paxPath = null;
    if (type !== "0" && type !== "\0") continue;
    if (size > ARCHIVE_LIMITS.maxEntryBytes) continue;
    if (wanted && !wanted(name)) continue;
    out.set(name, Buffer.from(body));
  }
  return out;
}

/** Decodes the XML entities used in Office files. */
export function xmlText(s: string): string {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(Number.parseInt(h, 16)))
    .replace(/&amp;/g, "&");
}
