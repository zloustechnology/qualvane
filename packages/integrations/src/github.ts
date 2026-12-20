import type { Defect, DefectStatus } from "@qualvane/core";
import {
  defectMarkdown,
  type ExternalIssueRef,
  type ExternalState,
  type ExternalTracker,
  type Fetch,
  http,
  IntegrationError,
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

  /** Title, body and unified diff of a pull request (for change review). */
  async pullRequest(
    num: number,
  ): Promise<{ title: string; body: string; diff: string; url: string; headSha: string }> {
    const meta = await http<{ title: string; body: string | null; html_url: string; head: { sha: string } }>(
      this.f,
      `${this.base}/pulls/${num}`,
      { headers: this.headers() },
    );
    const res = await this.f(`${this.base}/pulls/${num}`, {
      headers: { ...this.headers(), accept: "application/vnd.github.diff" },
    });
    if (!res.ok) throw new IntegrationError(`GitHub diff for #${num} failed: HTTP ${res.status}`, res.status);
    return {
      title: meta.title,
      body: meta.body ?? "",
      diff: await res.text(),
      url: meta.html_url,
      headSha: meta.head.sha,
    };
  }

  /** Posts (or updates, when a previous one carries the marker) a comment on a pull request. */
  async upsertPullComment(num: number, body: string, marker: string): Promise<string> {
    const existing = await http<{ id: number; body: string; html_url: string }[]>(
      this.f,
      `${this.base}/issues/${num}/comments?per_page=100`,
      { headers: this.headers() },
    );
    const mine = existing.find((c) => c.body.includes(marker));
    const text = `${body}\n\n${marker}`;
    const out = mine
      ? await http<{ html_url: string }>(this.f, `${this.base}/issues/comments/${mine.id}`, {
          method: "PATCH",
          headers: this.headers(),
          json: { body: text },
        })
      : await http<{ html_url: string }>(this.f, `${this.base}/issues/${num}/comments`, {
          method: "POST",
          headers: this.headers(),
          json: { body: text },
        });
    return out.html_url;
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
