import type { Defect, DefectStatus } from "@qualvane/core";
import {
  defectMarkdown,
  type ExternalIssueRef,
  type ExternalState,
  type ExternalTracker,
  type Fetch,
  http,
} from "./types.js";

export interface GitHubConfig {
  owner: string;
  repo: string;
  token: string;
  labels?: string[];
  apiUrl?: string;
}

/** GitHub Issues adapter (REST v3). Needs a token with Issues read/write on the repository. */
export class GitHubIssuesTracker implements ExternalTracker {
  readonly system = "github" as const;
  private readonly base: string;

  constructor(
    private readonly cfg: GitHubConfig,
    private readonly f: Fetch = fetch,
  ) {
    this.base = `${cfg.apiUrl ?? "https://api.github.com"}/repos/${cfg.owner}/${cfg.repo}`;
  }

  private headers() {
    return { authorization: `Bearer ${this.cfg.token}`, "x-github-api-version": "2022-11-28" };
  }

  async createIssue(d: Defect, consoleUrl?: string): Promise<ExternalIssueRef> {
    const res = await http<{ number: number; html_url: string }>(this.f, `${this.base}/issues`, {
      method: "POST",
      headers: this.headers(),
      json: {
        title: `[${d.key}] ${d.title}`.slice(0, 250),
        body: defectMarkdown(d, consoleUrl),
        labels: this.cfg.labels ?? ["bug", `severity:${d.severity}`],
      },
    });
    return { system: "github", key: `#${res.number}`, url: res.html_url };
  }

  private num(ref: ExternalIssueRef) {
    return ref.key.replace(/^#/, "");
  }

  async pushStatus(ref: ExternalIssueRef, status: DefectStatus, note?: string): Promise<void> {
    if (note) await this.comment(ref, note);
    const state =
      status === "closed" || status === "verified" ? "closed" : status === "reopened" ? "open" : null;
    if (!state) return;
    await http(this.f, `${this.base}/issues/${this.num(ref)}`, {
      method: "PATCH",
      headers: this.headers(),
      json: state === "closed" ? { state, state_reason: "completed" } : { state },
    });
  }

  async comment(ref: ExternalIssueRef, body: string): Promise<void> {
    await http(this.f, `${this.base}/issues/${this.num(ref)}/comments`, {
      method: "POST",
      headers: this.headers(),
      json: { body },
    });
  }

  async fetchState(ref: ExternalIssueRef): Promise<ExternalState> {
    const res = await http<{ state: string }>(this.f, `${this.base}/issues/${this.num(ref)}`, {
      headers: this.headers(),
    });
    return res.state === "closed" ? "done" : "open";
  }
}
