import { ArchiveError, readZip, xmlText } from "./archive.js";

/** Plain text of a Word .docx; headings become markdown "#" lines and list items "- " lines. */
export function docxToText(buf: Buffer): string {
  const doc = readZip(buf, (n) => n === "word/document.xml").get("word/document.xml");
  if (!doc) throw new ArchiveError("not a Word document (.docx)");
  const xml = doc.toString("utf8");
  const lines: string[] = [];
  for (const p of xml.matchAll(/<w:p\b[^>]*>([\s\S]*?)<\/w:p>/g)) {
    const inner = p[1] ?? "";
    const text = xmlText(
      [...inner.matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|<w:tab\/>|<w:br\/>/g)]
        .map((m) => (m[0].startsWith("<w:tab") ? "\t" : m[0].startsWith("<w:br") ? "\n" : (m[1] ?? "")))
        .join(""),
    ).trim();
    if (!text) {
      lines.push("");
      continue;
    }
    const style = /<w:pStyle w:val="([^"]+)"/.exec(inner)?.[1] ?? "";
    const level =
      /^(?:Heading|heading|Titre|berschrift)\s?(\d)/.exec(style)?.[1] ?? (style === "Title" ? "1" : null);
    if (level) lines.push(`${"#".repeat(Number(level))} ${text}`);
    else if (/<w:numPr>/.test(inner) || /List/.test(style)) lines.push(`- ${text}`);
    else lines.push(text);
  }
  return lines.join("\n");
}

/** Text from HTML (Confluence storage format, exported pages). Keeps headings and list items. */
export function htmlToText(html: string): string {
  return xmlText(
    html
      .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, "")
      .replace(/<h([1-6])[^>]*>/gi, (_, l) => `\n${"#".repeat(Number(l))} `)
      .replace(/<li[^>]*>/gi, "\n- ")
      .replace(/<(br|\/p|\/div|\/h[1-6]|\/tr|\/li)[^>]*>/gi, "\n")
      .replace(/<\/t[dh]>/gi, " | ")
      .replace(/<[^>]+>/g, "")
      .replace(/&nbsp;/g, " "),
  )
    .split("\n")
    .map((l) => l.replace(/[ \t]+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n");
}

export interface ExtractedStory {
  title: string;
  description: string;
  acceptanceCriteria: string | null;
  externalKey: string | null;
  /** Heading path the story was found under, e.g. "Payments > Transfers". */
  section: string;
}

const SKIP_SECTIONS =
  /^(introduction|overview|purpose|scope|glossary|definitions|table of contents|contents|revision history|document history|references|appendix|approvals?|sign[- ]?off)\b/i;
const STORY =
  /\bAs an? ([^,.\n]{2,80}?),?\s+I (?:want|need|would like|can|must be able)(?: to)? ([^.\n]{3,240}?)(?:,?\s+so that ([^.\n]{3,240}))?[.\n]/i;
const REQ_ID = /^\s*(?:[-*]\s*)?\[?((?:REQ|FR|BR|NFR|US|UC|SR|CR)[-_ ]?\d+(?:\.\d+)*)\]?\s*[:.)\-–]\s*(.+)$/i;
const SHALL =
  /^\s*(?:[-*]\s*)?(?:the )?(?:system|application|platform|app|service|user|customer)\s+(?:shall|must|should)\b.{10,400}$/i;
const AC_LINE = /^\s*(?:[-*]\s*)?(?:given|when|then|and|but)\b/i;
const AC_HEADER = /^\s*(?:#+\s*)?(?:acceptance criteria|acceptance tests?|criteria)\s*:?\s*$/i;

function shortTitle(s: string): string {
  const t = s
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[.:;]$/, "");
  const cap = t.charAt(0).toUpperCase() + t.slice(1);
  return cap.length > 120 ? `${cap.slice(0, 117)}...` : cap;
}

/**
 * Pulls user stories and requirements out of a requirements document (BRD, PRD, functional spec).
 * Recognises "As a ... I want ... so that ..." stories, numbered requirements (REQ-12: ...),
 * "The system shall ..." statements and Given/When/Then criteria. Deterministic, no AI needed;
 * the requirement review then scores and improves each one.
 */
export function extractStories(text: string): ExtractedStory[] {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const out: ExtractedStory[] = [];
  const headings: string[] = [];
  let current: (ExtractedStory & { ac: string[]; body: string[] }) | null = null;
  let inAc = false;
  let sectionBody: string[] = [];
  let sectionTitle = "";
  let sectionHadItems = false;

  const flushStory = () => {
    if (!current) return;
    out.push({
      title: current.title,
      description: current.body.join("\n").trim(),
      acceptanceCriteria: current.ac.length ? current.ac.join("\n") : null,
      externalKey: current.externalKey,
      section: current.section,
    });
    current = null;
    inAc = false;
  };
  const flushSection = () => {
    flushStory();
    const body = sectionBody.join("\n").trim();
    if (!sectionHadItems && sectionTitle && body.length >= 60 && !SKIP_SECTIONS.test(sectionTitle)) {
      const ac = sectionBody.filter((l) => AC_LINE.test(l)).map((l) => l.replace(/^\s*[-*]\s*/, ""));
      out.push({
        title: shortTitle(sectionTitle),
        description: sectionBody
          .filter((l) => !AC_LINE.test(l))
          .join("\n")
          .trim(),
        acceptanceCriteria: ac.length ? ac.join("\n") : null,
        externalKey: REQ_ID.exec(sectionTitle)?.[1]?.toUpperCase().replace(/[_ ]/, "-") ?? null,
        section: headings.slice(0, -1).join(" > "),
      });
    }
    sectionBody = [];
    sectionHadItems = false;
  };
  const section = () => headings.join(" > ");

  for (const raw of lines) {
    const line = raw.trimEnd();
    const h = /^(#{1,6})\s+(.+)$/.exec(line);
    if (h && !AC_HEADER.test(line)) {
      flushSection();
      const level = h[1]?.length ?? 1;
      headings.length = level - 1;
      headings[level - 1] = (h[2] ?? "").trim();
      sectionTitle = (h[2] ?? "").trim();
      continue;
    }
    if (AC_HEADER.test(line)) {
      inAc = true;
      if (!current) sectionBody.push(line);
      continue;
    }
    const story = STORY.exec(`${line}\n`);
    const id = REQ_ID.exec(line);
    if (story || id || (SHALL.test(line) && !current)) {
      flushStory();
      sectionHadItems = true;
      const key = id?.[1]?.toUpperCase().replace(/[_ ]/, "-") ?? null;
      const title = story
        ? shortTitle(story[2] ?? line)
        : shortTitle(id ? (id[2] ?? line) : line.replace(/^\s*[-*]\s*/, ""));
      current = {
        title,
        description: "",
        acceptanceCriteria: null,
        externalKey: key,
        section: section(),
        ac: [],
        body: [line.replace(/^\s*[-*]\s*/, "").trim()],
      };
      continue;
    }
    if (current) {
      if (!line.trim()) {
        if (current.ac.length) inAc = false;
        current.body.push("");
        continue;
      }
      if (inAc || AC_LINE.test(line)) current.ac.push(line.replace(/^\s*[-*]\s*/, "").trim());
      else current.body.push(line.trim());
    } else sectionBody.push(line);
  }
  flushSection();

  // Merge duplicates by key or title, keeping the longest description.
  const seen = new Map<string, ExtractedStory>();
  for (const s of out) {
    const k = s.externalKey ?? s.title.toLowerCase();
    const prev = seen.get(k);
    if (!prev || s.description.length > prev.description.length) seen.set(k, s);
  }
  return [...seen.values()];
}
