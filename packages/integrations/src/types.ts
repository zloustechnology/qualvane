import type { Defect, DefectStatus } from "@qualvane/core";

export type Fetch = typeof fetch;

export interface ExternalIssueRef {
  system: "github" | "jira";
  key: string;
  url: string;
}

/** Coarse external state; trackers differ, so we only rely on open vs done. */
export type ExternalState = "open" | "in_progress" | "done";

/** A two-way defect tracker adapter. The built-in tracker stays the source of truth for evidence. */
export interface ExternalTracker {
  readonly system: ExternalIssueRef["system"];
  createIssue(defect: Defect, consoleUrl?: string): Promise<ExternalIssueRef>;
  /** Mirror our status change to the external issue (close, reopen, comment). */
  pushStatus(ref: ExternalIssueRef, status: DefectStatus, note?: string): Promise<void>;
  comment(ref: ExternalIssueRef, body: string): Promise<void>;
  fetchState(ref: ExternalIssueRef): Promise<ExternalState>;
}

export class IntegrationError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

export async function http<T>(
  f: Fetch,
  url: string,
  init: RequestInit & { json?: unknown } = {},
): Promise<T> {
  const { json, ...rest } = init;
  const res = await f(url, {
    ...rest,
    headers: {
      accept: "application/json",
      ...(json !== undefined ? { "content-type": "application/json" } : {}),
      ...(rest.headers ?? {}),
    },
    ...(json !== undefined ? { body: JSON.stringify(json) } : {}),
  });
  const text = await res.text();
  if (!res.ok)
    throw new IntegrationError(
      `${init.method ?? "GET"} ${new URL(url).pathname} failed: ${res.status} ${text.slice(0, 300)}`,
      res.status,
    );
  return (text ? JSON.parse(text) : undefined) as T;
}

/** Markdown body used for external issues. Evidence stays in our tracker; only masked summaries go out. */
export function defectMarkdown(d: Defect, consoleUrl?: string): string {
  return [
    `**${d.key}** · severity **${d.severity}** · found by automated regression`,
    "",
    "### Steps to reproduce",
    ...d.stepsToReproduce.map((s) => `- \`${s.replace(/^\d+\.\s*/, "").slice(0, 500)}\``),
    "",
    "### Expected",
    d.expected,
    "",
    "### Actual",
    d.actual,
    "",
    consoleUrl
      ? `Full evidence (masked logs, runs, audit trail): ${consoleUrl}/console/defects/${d.key}`
      : "Full evidence is in the built-in tracker.",
  ].join("\n");
}
