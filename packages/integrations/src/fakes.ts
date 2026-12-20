// biome-ignore-all lint/suspicious/noAssignInExpressions: compact route matching in a test fake
import type { Fetch } from "./types.js";

/** In-memory GitHub Issues + Jira Cloud fakes for tests and demos (only the endpoints the adapters use). */
export function createFakeTrackers() {
  const gh = new Map<
    number,
    { title: string; body: string; state: string; comments: string[]; labels: string[] }
  >();
  const jira = new Map<
    string,
    { summary: string; status: "new" | "indeterminate" | "done"; comments: string[]; type: string }
  >();
  const stories = [
    {
      key: "PAY-1",
      summary: "Customer can schedule a transfer",
      description: {
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [{ type: "text", text: "Schedule transfers for later. Should be easy." }],
          },
        ],
      },
    },
    { key: "PAY-2", summary: "Show transfer history", description: null },
  ];
  const requests: { method: string; url: string; auth: string | null }[] = [];
  const pulls = new Map<
    number,
    { title: string; body: string; diff: string; comments: { id: number; body: string }[] }
  >();
  let commentSeq = 1000;
  let ghSeq = 0;
  let jiraSeq = 100;

  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  const f: Fetch = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const method = (init?.method ?? "GET").toUpperCase();
    const headers = new Headers(init?.headers);
    requests.push({ method, url: url.href, auth: headers.get("authorization") });
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const p = url.pathname;
    let m: RegExpExecArray | null;

    if (url.hostname === "api.github.com") {
      if (!headers.get("authorization")?.startsWith("Bearer "))
        return json(401, { message: "Bad credentials" });
      if (method === "POST" && /\/issues$/.test(p)) {
        const n = ++ghSeq;
        gh.set(n, {
          title: body.title,
          body: body.body,
          state: "open",
          comments: [],
          labels: body.labels ?? [],
        });
        return json(201, { number: n, html_url: `https://github.com/acme/app/issues/${n}` });
      }
      if ((m = /\/pulls\/(\d+)$/.exec(p))) {
        const pr = pulls.get(Number(m[1]));
        if (!pr) return json(404, { message: "Not Found" });
        if (headers.get("accept") === "application/vnd.github.diff")
          return new Response(pr.diff, { status: 200 });
        return json(200, {
          title: pr.title,
          body: pr.body,
          html_url: `https://github.com/acme/app/pull/${m[1]}`,
          head: { sha: "abc123" },
        });
      }
      if ((m = /\/issues\/(\d+)\/comments$/.exec(p)) && pulls.has(Number(m[1]))) {
        const pr = pulls.get(Number(m[1]))!;
        if (method === "GET")
          return json(
            200,
            pr.comments.map((c) => ({ ...c, html_url: `https://github.com/c/${c.id}` })),
          );
        const c = { id: ++commentSeq, body: body.body as string };
        pr.comments.push(c);
        return json(201, { html_url: `https://github.com/c/${c.id}` });
      }
      if ((m = /\/issues\/comments\/(\d+)$/.exec(p)) && method === "PATCH") {
        for (const pr of pulls.values()) {
          const c = pr.comments.find((x) => x.id === Number(m![1]));
          if (c) c.body = body.body;
        }
        return json(200, { html_url: `https://github.com/c/${m[1]}` });
      }
      if ((m = /\/issues\/(\d+)\/comments$/.exec(p)) && method === "POST") {
        gh.get(Number(m[1]))!.comments.push(body.body);
        return json(201, { id: 1 });
      }
      if ((m = /\/issues\/(\d+)$/.exec(p))) {
        const issue = gh.get(Number(m[1]));
        if (!issue) return json(404, { message: "Not Found" });
        if (method === "PATCH") issue.state = body.state;
        return json(200, { number: Number(m[1]), state: issue.state });
      }
    }
    if (url.hostname === "acme.atlassian.net") {
      if (!headers.get("authorization")?.startsWith("Basic ")) return json(401, {});
      if (p === "/rest/api/3/issue" && method === "POST") {
        const key = `PAY-${++jiraSeq}`;
        jira.set(key, {
          summary: body.fields.summary,
          status: "new",
          comments: [],
          type: body.fields.issuetype.name,
        });
        return json(201, { key });
      }
      if (p === "/rest/api/3/search/jql" && method === "POST") {
        return json(200, {
          issues: stories.map((s) => ({
            key: s.key,
            fields: { summary: s.summary, description: s.description },
          })),
        });
      }
      if ((m = /^\/rest\/api\/3\/issue\/([A-Z]+-\d+)\/comment$/.exec(p))) {
        if (!jira.has(m[1]!)) jira.set(m[1]!, { summary: "", status: "new", comments: [], type: "Story" });
        const i = jira.get(m[1]!)!;
        i.comments.push(JSON.stringify(body.body));
        return json(201, {});
      }
      if ((m = /^\/rest\/api\/3\/issue\/([A-Z]+-\d+)\/transitions$/.exec(p))) {
        const i = jira.get(m[1]!)!;
        if (method === "GET") {
          return json(200, {
            transitions: [
              { id: "11", name: "To Do", to: { statusCategory: { key: "new" } } },
              { id: "21", name: "In Progress", to: { statusCategory: { key: "indeterminate" } } },
              { id: "31", name: "Done", to: { statusCategory: { key: "done" } } },
            ],
          });
        }
        i.status = ({ "11": "new", "21": "indeterminate", "31": "done" } as const)[
          body.transition.id as "11"
        ];
        return new Response(null, { status: 204 });
      }
      if ((m = /^\/rest\/api\/3\/issue\/([A-Z]+-\d+)$/.exec(p))) {
        const i = jira.get(m[1]!);
        if (!i) return json(404, {});
        return json(200, { key: m[1], fields: { status: { statusCategory: { key: i.status } } } });
      }
    }
    return json(404, { message: `fake: no route for ${method} ${url.href}` });
  };
  return { fetch: f, gh, jira, pulls, requests };
}
