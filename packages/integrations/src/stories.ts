import { type Fetch, http } from "./types.js";

/** A story pulled from a tracker, before it becomes a requirement. */
export interface SourceStory {
  key: string;
  title: string;
  description: string;
  acceptanceCriteria: string | null;
  url: string;
}

const stripHtml = (s: string | null | undefined) =>
  (s ?? "")
    .replace(/<(br|\/p|\/div|\/li)[^>]*>/gi, "\n")
    .replace(/<li[^>]*>/gi, "- ")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

export interface AzureDevOpsConfig {
  /** https://dev.azure.com/<org> */
  orgUrl: string;
  project: string;
  /** Personal access token with Work Items (Read) scope. */
  token: string;
}

/** Azure DevOps Boards: user stories, PBIs and requirements via WIQL (REST 7.1). */
export class AzureDevOpsStories {
  constructor(
    private readonly cfg: AzureDevOpsConfig,
    private readonly f: Fetch = fetch,
  ) {}

  private get headers() {
    return { authorization: `Basic ${Buffer.from(`:${this.cfg.token}`).toString("base64")}` };
  }

  async search(wiql?: string, limit = 200): Promise<SourceStory[]> {
    const base = `${this.cfg.orgUrl.replace(/\/$/, "")}/${encodeURIComponent(this.cfg.project)}`;
    const query =
      wiql ??
      `SELECT [System.Id] FROM WorkItems WHERE [System.TeamProject] = @project AND [System.WorkItemType] IN ('User Story','Product Backlog Item','Requirement','Feature') AND [System.State] <> 'Removed' ORDER BY [System.ChangedDate] DESC`;
    const res = await http<{ workItems: { id: number }[] }>(
      this.f,
      `${base}/_apis/wit/wiql?api-version=7.1&$top=${limit}`,
      {
        method: "POST",
        headers: this.headers,
        json: { query },
      },
    );
    const ids = res.workItems.slice(0, limit).map((w) => w.id);
    const out: SourceStory[] = [];
    for (let i = 0; i < ids.length; i += 200) {
      const batch = ids.slice(i, i + 200).join(",");
      const items = await http<{ value: { id: number; fields: Record<string, string | undefined> }[] }>(
        this.f,
        `${base}/_apis/wit/workitems?ids=${batch}&fields=System.Title,System.Description,Microsoft.VSTS.Common.AcceptanceCriteria&api-version=7.1`,
        { headers: this.headers },
      );
      for (const w of items.value) {
        out.push({
          key: `ADO-${w.id}`,
          title: w.fields["System.Title"] ?? `Work item ${w.id}`,
          description: stripHtml(w.fields["System.Description"]),
          acceptanceCriteria: stripHtml(w.fields["Microsoft.VSTS.Common.AcceptanceCriteria"]) || null,
          url: `${base}/_workitems/edit/${w.id}`,
        });
      }
    }
    return out;
  }
}

export interface LinearConfig {
  apiKey: string;
  /** Team key, e.g. PAY. */
  teamKey: string;
  apiUrl?: string;
}

/** Linear issues of a team (GraphQL API). */
export class LinearStories {
  constructor(
    private readonly cfg: LinearConfig,
    private readonly f: Fetch = fetch,
  ) {}

  async search(opts: { label?: string; limit?: number } = {}): Promise<SourceStory[]> {
    const filter: Record<string, unknown> = { team: { key: { eq: this.cfg.teamKey } } };
    if (opts.label) filter.labels = { name: { eq: opts.label } };
    const res = await http<{
      data?: {
        issues: { nodes: { identifier: string; title: string; description: string | null; url: string }[] };
      };
      errors?: { message: string }[];
    }>(this.f, this.cfg.apiUrl ?? "https://api.linear.app/graphql", {
      method: "POST",
      headers: { authorization: this.cfg.apiKey },
      json: {
        query:
          "query($filter: IssueFilter, $first: Int) { issues(filter: $filter, first: $first) { nodes { identifier title description url } } }",
        variables: { filter, first: Math.min(opts.limit ?? 100, 250) },
      },
    });
    if (res.errors?.length) throw new Error(`Linear: ${res.errors[0]?.message}`);
    return (res.data?.issues.nodes ?? []).map((n) => {
      const desc = n.description ?? "";
      const m = /(?:^|\n)#+\s*acceptance criteria\s*\n([\s\S]*?)(?=\n#+\s|$)/i.exec(desc);
      return {
        key: n.identifier,
        title: n.title,
        description: m ? desc.replace(m[0], "").trim() : desc,
        acceptanceCriteria: m?.[1]?.trim() || null,
        url: n.url,
      };
    });
  }
}

/** A Confluence Cloud page body (storage format HTML), using the same Atlassian credentials as Jira. */
export async function fetchConfluencePage(
  cfg: { baseUrl: string; email: string; apiToken: string },
  pageUrlOrId: string,
  f: Fetch = fetch,
): Promise<{ title: string; html: string; url: string }> {
  const id = /pages\/(\d+)/.exec(pageUrlOrId)?.[1] ?? (/^\d+$/.test(pageUrlOrId) ? pageUrlOrId : null);
  if (!id) throw new Error("expected a Confluence page URL (.../pages/<id>/...) or page id");
  const base = cfg.baseUrl.replace(/\/$/, "");
  const page = await http<{
    title: string;
    body?: { storage?: { value: string } };
    _links?: { webui?: string };
  }>(f, `${base}/wiki/api/v2/pages/${id}?body-format=storage`, {
    headers: { authorization: `Basic ${Buffer.from(`${cfg.email}:${cfg.apiToken}`).toString("base64")}` },
  });
  return {
    title: page.title,
    html: page.body?.storage?.value ?? "",
    url: `${base}/wiki${page._links?.webui ?? `/pages/${id}`}`,
  };
}
