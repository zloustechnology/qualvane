/** Thin HTTP client for the REST API, used by the CLI (and usable by scripts). */
export class ApiClient {
  constructor(
    private readonly baseUrl: string,
    private readonly apiKey: string,
  ) {}

  // biome-ignore lint/suspicious/noExplicitAny: callers type the response
  async call<T = any>(method: string, path: string, body?: unknown, raw?: string): Promise<T> {
    const res = await fetch(new URL(path, this.baseUrl), {
      method,
      headers: {
        authorization: `Bearer ${this.apiKey}`,
        ...(raw !== undefined
          ? { "content-type": "text/plain" }
          : body !== undefined
            ? { "content-type": "application/json" }
            : {}),
      },
      body: raw ?? (body === undefined ? undefined : JSON.stringify(body)),
    });
    const text = await res.text();
    const isJson = (res.headers.get("content-type") ?? "").includes("json");
    const data = text && isJson ? JSON.parse(text) : text || undefined;
    if (!res.ok) throw new Error(`${method} ${path} -> ${res.status}: ${text}`);
    return data as T;
  }
}
