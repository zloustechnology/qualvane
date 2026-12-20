import type { Defect, DefectStatus } from "@qualvane/core";
import {
  defectMarkdown,
  type ExternalIssueRef,
  type ExternalState,
  type ExternalTracker,
  type Fetch,
  http,
} from "./types.js";

export interface JiraConfig {
  /** e.g. https://acme.atlassian.net */
  baseUrl: string;
  email: string;
  apiToken: string;
  /** Project key for new bugs, e.g. PAY */
  projectKey: string;
  issueType?: string;
}

/** Minimal Atlassian Document Format: one paragraph per line, so text renders in Jira Cloud. */
export function adf(text: string) {
  return {
    type: "doc",
    version: 1,
    content: text
      .split("\n")
      .map((line) =>
        line.trim()
          ? { type: "paragraph", content: [{ type: "text", text: line }] }
          : { type: "paragraph", content: [] },
      ),
  };
}

/** Flattens ADF (or a plain string) into text. */
export function adfToText(node: unknown): string {
  if (typeof node === "string") return node;
  if (!node || typeof node !== "object") return "";
  const n = node as { type?: string; text?: string; content?: unknown[] };
  if (n.type === "text") return n.text ?? "";
  const inner = (n.content ?? []).map(adfToText).join("");
  return ["paragraph", "heading", "listItem", "codeBlock"].includes(n.type ?? "") ? `${inner}\n` : inner;
}

export interface JiraStory {
  key: string;
  summary: string;
  description: string;
  url: string;
}

/** Jira Cloud adapter (REST v3): bugs two-way, and story import for requirement reviews. */
export class JiraTracker implements ExternalTracker {
  readonly system = "jira" as const;
  private readonly api: string;

  constructor(
    private readonly cfg: JiraConfig,
    private readonly f: Fetch = fetch,
  ) {
    this.api = `${cfg.baseUrl.replace(/\/$/, "")}/rest/api/3`;
  }

  private headers() {
    return {
      authorization: `Basic ${Buffer.from(`${this.cfg.email}:${this.cfg.apiToken}`).toString("base64")}`,
    };
  }

  private browse(key: string) {
    return `${this.cfg.baseUrl.replace(/\/$/, "")}/browse/${key}`;
  }

  async createIssue(d: Defect, consoleUrl?: string): Promise<ExternalIssueRef> {
    const res = await http<{ key: string }>(this.f, `${this.api}/issue`, {
      method: "POST",
      headers: this.headers(),
      json: {
        fields: {
          project: { key: this.cfg.projectKey },
          issuetype: { name: this.cfg.issueType ?? "Bug" },
          summary: `[${d.key}] ${d.title}`.slice(0, 250),
          description: adf(defectMarkdown(d, consoleUrl)),
          labels: ["qualvane", `severity-${d.severity}`],
        },
      },
    });
    return { system: "jira", key: res.key, url: this.browse(res.key) };
  }

  async comment(ref: ExternalIssueRef, body: string): Promise<void> {
    await http(this.f, `${this.api}/issue/${ref.key}/comment`, {
      method: "POST",
      headers: this.headers(),
      json: { body: adf(body) },
    });
  }

  /** Moves the issue to a status in the target category, using whatever transition the workflow offers. */
  private async transitionTo(key: string, category: "done" | "new" | "indeterminate"): Promise<boolean> {
    const res = await http<{
      transitions: { id: string; name: string; to: { statusCategory: { key: string } } }[];
    }>(this.f, `${this.api}/issue/${key}/transitions`, { headers: this.headers() });
    const t = res.transitions.find((x) => x.to.statusCategory.key === category);
    if (!t) return false;
    await http(this.f, `${this.api}/issue/${key}/transitions`, {
      method: "POST",
      headers: this.headers(),
      json: { transition: { id: t.id } },
    });
    return true;
  }

  async pushStatus(ref: ExternalIssueRef, status: DefectStatus, note?: string): Promise<void> {
    if (note) await this.comment(ref, note);
    if (status === "closed" || status === "verified") await this.transitionTo(ref.key, "done");
    else if (status === "reopened") await this.transitionTo(ref.key, "new");
  }

  async fetchState(ref: ExternalIssueRef): Promise<ExternalState> {
    const res = await http<{ fields: { status: { statusCategory: { key: string } } } }>(
      this.f,
      `${this.api}/issue/${ref.key}?fields=status`,
      { headers: this.headers() },
    );
    const k = res.fields.status.statusCategory.key;
    return k === "done" ? "done" : k === "indeterminate" ? "in_progress" : "open";
  }

  /** Imports stories with a JQL query, e.g. `project = PAY AND issuetype = Story AND updated >= -7d`. */
  async searchStories(jql: string, max = 50): Promise<JiraStory[]> {
    const res = await http<{ issues: { key: string; fields: { summary: string; description: unknown } }[] }>(
      this.f,
      `${this.api}/search/jql`,
      {
        method: "POST",
        headers: this.headers(),
        json: { jql, fields: ["summary", "description"], maxResults: max },
      },
    );
    return res.issues.map((i) => ({
      key: i.key,
      summary: i.fields.summary,
      description: adfToText(i.fields.description).trim(),
      url: this.browse(i.key),
    }));
  }
}
