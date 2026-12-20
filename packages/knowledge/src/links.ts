import { type Endpoint, normPath, pathsMatch, type RepoIndex } from "./codeindex.js";

export interface RepoLink {
  kind: "http" | "event" | "shared_model";
  /** Repo that depends on the other (the caller or consumer). */
  from: string;
  /** Repo that provides the endpoint, publishes the event, or also owns the model. */
  to: string;
  detail: string;
  fromFile: string;
  toFile: string;
}

/**
 * Connects repositories: HTTP calls in one repo matched to endpoints in another, events published in one
 * and consumed in another, and data models that exist in more than one repo (a shared contract).
 */
export function linkRepos(indexes: RepoIndex[]): RepoLink[] {
  const links: RepoLink[] = [];
  for (const a of indexes) {
    for (const call of a.calls) {
      for (const b of indexes) {
        if (b.repo === a.repo) continue;
        const ep = bestEndpoint(b.endpoints, call.method, call.path, call.target, b.repo);
        if (ep)
          links.push({
            kind: "http",
            from: a.repo,
            to: b.repo,
            detail: `${ep.method} ${ep.path}`,
            fromFile: `${call.file}:${call.line}`,
            toFile: `${ep.file}:${ep.line}`,
          });
      }
    }
    for (const t of a.topics.filter((x) => x.role === "consume"))
      for (const b of indexes)
        for (const p of b.topics)
          if (b.repo !== a.repo && p.role === "produce" && p.name === t.name)
            links.push({
              kind: "event",
              from: a.repo,
              to: b.repo,
              detail: t.name,
              fromFile: `${t.file}:${t.line}`,
              toFile: `${p.file}:${p.line}`,
            });
  }
  for (let i = 0; i < indexes.length; i++)
    for (let j = i + 1; j < indexes.length; j++) {
      const a = indexes[i];
      const b = indexes[j];
      if (!a || !b) continue;
      for (const ea of a.entities) {
        const eb = b.entities.find((x) => x.name.toLowerCase() === ea.name.toLowerCase());
        if (eb && ea.name.length > 3)
          links.push({
            kind: "shared_model",
            from: a.repo,
            to: b.repo,
            detail: ea.name,
            fromFile: `${ea.file}:${ea.line}`,
            toFile: `${eb.file}:${eb.line}`,
          });
      }
    }
  return [...new Map(links.map((l) => [`${l.kind}|${l.from}|${l.to}|${l.detail}`, l])).values()];
}

function bestEndpoint(
  eps: Endpoint[],
  method: string | null,
  path: string,
  target: string | null,
  repo: string,
): Endpoint | null {
  const candidates = eps.filter(
    (e) => (!method || e.method === method || e.method === "ANY") && pathsMatch(path, e.path),
  );
  if (candidates.length) {
    // Prefer exact paths over wildcard matches.
    return candidates.find((e) => e.path === path) ?? candidates[0] ?? null;
  }
  // Calls often go through a gateway prefix (/api, /v1) the service does not declare; try without it.
  const stripped = normPath(path.replace(/^\/(api|v\d+)(?=\/)/, ""));
  if (stripped !== path) return bestEndpoint(eps, method, stripped, target, repo);
  return null;
}

export interface ChangedFileLines {
  path: string;
  /** New-side line numbers touched by the change. Empty means the whole file. */
  lines: number[];
}

export interface IntegrationImpact {
  level: "contract" | "integration";
  repo: string;
  otherRepo: string;
  reason: string;
  suggestedTest: string;
}

/**
 * Given the files a change touches in one repo, says which other repos are affected and whether an
 * integration or contract test is needed before merging.
 */
export function integrationImpact(
  repo: string,
  changed: ChangedFileLines[],
  indexes: RepoIndex[],
  links: RepoLink[],
): IntegrationImpact[] {
  const ix = indexes.find((i) => i.repo === repo);
  if (!ix) return [];
  const touches = (file: string, line: number, end = line + 10) =>
    changed.some(
      (c) => c.path === file && (c.lines.length === 0 || c.lines.some((l) => l >= line - 2 && l <= end)),
    );
  // A route's handler runs from its declaration to the next declaration in the same file (max 80 lines).
  const endOf = (e: { file: string; line: number }) =>
    Math.min(
      e.line + 80,
      ...ix.endpoints.filter((x) => x.file === e.file && x.line > e.line).map((x) => x.line - 1),
    );
  const out: IntegrationImpact[] = [];
  // 1. This repo's endpoints changed and other repos call them.
  for (const ep of ix.endpoints.filter((e) => touches(e.file, e.line, endOf(e)))) {
    const key = `${ep.method} ${ep.path}`;
    for (const l of links.filter((x) => x.kind === "http" && x.to === repo && x.detail === key))
      out.push({
        level: "contract",
        repo,
        otherRepo: l.from,
        reason: `${key} changed in ${repo} (${ep.file}) and ${l.from} calls it (${l.fromFile}).`,
        suggestedTest: `Contract test: ${l.from} -> ${key}; check request and response shapes and error codes still match.`,
      });
  }
  // 2. This repo's outbound calls changed: re-verify against the provider.
  for (const c of ix.calls.filter((x) => touches(x.file, x.line)))
    for (const l of links.filter(
      (x) => x.kind === "http" && x.from === repo && x.fromFile === `${c.file}:${c.line}`,
    ))
      out.push({
        level: "integration",
        repo,
        otherRepo: l.to,
        reason: `${repo} changed how it calls ${l.detail} on ${l.to} (${c.file}:${c.line}).`,
        suggestedTest: `Integration test: ${repo} -> ${l.to} ${l.detail} against a running ${l.to} (or its contract mock).`,
      });
  // 3. Events published or consumed in changed code.
  for (const t of ix.topics.filter((x) => touches(x.file, x.line)))
    for (const l of links.filter(
      (x) => x.kind === "event" && x.detail === t.name && (x.to === repo || x.from === repo),
    ))
      out.push({
        level: "integration",
        repo,
        otherRepo: l.to === repo ? l.from : l.to,
        reason: `Event "${t.name}" is ${t.role === "produce" ? "published" : "consumed"} in changed code (${t.file}:${t.line}).`,
        suggestedTest: `Event contract test for "${t.name}": publish a sample from the producer and assert the consumer accepts it.`,
      });
  // 4. Shared data models changed.
  for (const e of ix.entities.filter((x) => touches(x.file, x.line)))
    for (const l of links.filter(
      (x) => x.kind === "shared_model" && x.detail === e.name && (x.from === repo || x.to === repo),
    ))
      out.push({
        level: "contract",
        repo,
        otherRepo: l.from === repo ? l.to : l.from,
        reason: `Model "${e.name}" changed in ${repo} and also exists in ${l.from === repo ? l.to : l.from}.`,
        suggestedTest: `Schema compatibility test for "${e.name}" across both repos (fields, types, nullability).`,
      });
  return [...new Map(out.map((o) => [`${o.otherRepo}|${o.reason}`, o])).values()];
}
