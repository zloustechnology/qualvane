import { ArchiveError } from "./archive.js";
import { docxToText, type ExtractedStory, extractStories, htmlToText } from "./documents.js";
import { parseCsv, readXlsx, type Table, tableToRecords } from "./tabular.js";

export const REQUIREMENT_COLUMNS: Record<string, string[]> = {
  title: ["title", "summary", "name", "story", "user story", "requirement", "feature", "subject"],
  description: ["description", "details", "detail", "body", "narrative", "requirement text", "story text"],
  acceptanceCriteria: ["acceptance criteria", "acceptance", "criteria", "ac", "acceptance criterion"],
  externalKey: [
    "issue key",
    "key",
    "id",
    "issue id",
    "work item id",
    "story id",
    "requirement id",
    "ref",
    "reference",
  ],
  section: [
    "epic",
    "epic link",
    "feature area",
    "area",
    "area path",
    "module",
    "component",
    "components",
    "section",
  ],
};

export type FileKind = "table" | "document";

/** Supported story file types. PDF is not read: ask for Word, text or the tracker export instead. */
export function fileKind(filename: string): FileKind {
  const ext = filename.toLowerCase().split(".").pop() ?? "";
  if (["csv", "tsv", "xlsx"].includes(ext)) return "table";
  if (["docx", "md", "markdown", "txt", "html", "htm", "feature"].includes(ext)) return "document";
  if (ext === "pdf")
    throw new ArchiveError("PDF is not supported yet: save the document as Word (.docx) or text");
  if (ext === "xls" || ext === "doc")
    throw new ArchiveError(`old .${ext} format: save as ${ext === "xls" ? ".xlsx or .csv" : ".docx"}`);
  throw new ArchiveError(`unsupported file type .${ext}`);
}

export function readTables(filename: string, buf: Buffer): Table[] {
  return filename.toLowerCase().endsWith(".xlsx")
    ? readXlsx(buf).map((s) => s.rows)
    : [parseCsv(buf.toString("utf8"))];
}

export function readDocument(filename: string, buf: Buffer): string {
  const f = filename.toLowerCase();
  if (f.endsWith(".docx")) return docxToText(buf);
  if (f.endsWith(".html") || f.endsWith(".htm")) return htmlToText(buf.toString("utf8"));
  if (f.endsWith(".feature")) return gherkinFeatureToText(buf.toString("utf8"));
  return buf.toString("utf8");
}

/** A Gherkin .feature file: each Scenario becomes a story with its steps as acceptance criteria. */
function gherkinFeatureToText(src: string): string {
  return src
    .split("\n")
    .map((l) => {
      const t = l.trim();
      if (/^Feature:/i.test(t)) return `# ${t.replace(/^Feature:\s*/i, "")}`;
      if (/^Scenario( Outline)?:/i.test(t)) return `## ${t.replace(/^Scenario( Outline)?:\s*/i, "")}`;
      return t;
    })
    .join("\n");
}

/** Stories from a tracker export, spreadsheet or requirements document. */
export function storiesFromFile(filename: string, buf: Buffer): ExtractedStory[] {
  if (fileKind(filename) === "document") return extractStories(readDocument(filename, buf));
  const out: ExtractedStory[] = [];
  for (const rows of readTables(filename, buf)) {
    const { records } = tableToRecords(rows, REQUIREMENT_COLUMNS);
    for (const r of records) {
      const title = (r.title || r.description || "").split("\n")[0]?.trim() ?? "";
      if (!title) continue;
      out.push({
        title: title.slice(0, 500),
        description: r.title ? (r.description ?? "") : "",
        acceptanceCriteria: r.acceptanceCriteria || null,
        externalKey: r.externalKey || null,
        section: r.section ?? "",
      });
    }
  }
  return out;
}
