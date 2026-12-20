import { BRAND } from "@qualvane/core";

/** Escapes text for HTML. Every dynamic value in the console goes through this (or raw() for trusted markup). */
export function esc(v: unknown): string {
  return String(v ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export class Raw {
  constructor(readonly html: string) {}
}
export const raw = (html: string) => new Raw(html);

/** Tagged template that escapes interpolations unless they are Raw (or arrays of Raw). */
export function html(strings: TemplateStringsArray, ...values: unknown[]): Raw {
  let out = strings[0]!;
  values.forEach((v, i) => {
    out += render(v) + strings[i + 1]!;
  });
  return new Raw(out);
}

function render(v: unknown): string {
  if (v instanceof Raw) return v.html;
  if (Array.isArray(v)) return v.map(render).join("");
  if (v === null || v === undefined || v === false) return "";
  return esc(v);
}

const c = BRAND.colors;
const CSS = `
:root{--paper:${c.paper};--surface:${c.surface};--ink:${c.ink};--muted:${c.muted};--line:${c.line};--teal:${c.teal};--on-teal:${c.onTeal};--amber:${c.amber};--ink-deep:${c.inkDeep};--mist:${c.mist};--pass:${c.pass};--fail:${c.fail};--warn:${c.warn};--info:${c.info}}
*{box-sizing:border-box}body{margin:0;background:var(--paper);color:var(--ink);font:16px/1.55 "IBM Plex Sans",system-ui,sans-serif}
a{color:var(--teal)}header{background:var(--ink-deep);color:var(--paper);display:flex;align-items:center;gap:32px;padding:12px 32px}
header img{height:44px;display:block}header nav a{color:var(--paper);text-decoration:none;margin-right:20px;font-weight:500}header nav a:hover{text-decoration:underline}
header .tag{margin-left:auto;color:#9DB0AE;font-size:13px}
main{max-width:1200px;margin:0 auto;padding:32px}h1{font-size:40px;line-height:1.1;font-weight:600;margin:0 0 8px}h2{font-size:28px;font-weight:600;margin:32px 0 12px}
.eyebrow{font:500 12px "IBM Plex Mono",monospace;text-transform:uppercase;letter-spacing:.08em;color:var(--muted)}
.muted{color:var(--muted)}.card{background:var(--surface);border-radius:12px;padding:16px;margin:12px 0}
table{width:100%;border-collapse:collapse;margin:8px 0}th,td{text-align:left;padding:8px 10px;border-bottom:1px solid var(--line);vertical-align:top}th{background:var(--surface);font-size:13px}
code,pre{font:14px/1.5 "IBM Plex Mono",monospace}pre{background:var(--surface);padding:12px;border-radius:6px;overflow:auto;white-space:pre-wrap;word-break:break-word}
.badge{display:inline-block;padding:2px 8px;border-radius:6px;font-size:13px;font-weight:500;background:var(--surface);border:1px solid var(--line)}
.pass{color:var(--pass);border-color:var(--pass)}.fail{color:var(--fail);border-color:var(--fail)}.warn{color:var(--warn);border-color:var(--warn)}.info{color:var(--info);border-color:var(--info)}
button,.btn{background:var(--teal);color:var(--on-teal);border:0;border-radius:12px;padding:8px 16px;font:inherit;font-weight:500;cursor:pointer;text-decoration:none;display:inline-block}
button.secondary{background:transparent;color:var(--teal);border:1px solid var(--teal)}
input,textarea,select{font:inherit;padding:8px;border:1px solid var(--line);border-radius:6px;background:#fff;width:100%}
form.inline{display:inline}label{display:block;font-size:13px;font-weight:500;margin:8px 0 4px}
.grid{display:grid;gap:16px}.g2{grid-template-columns:1fr 1fr}.g4{grid-template-columns:repeat(4,1fr)}.g7{grid-template-columns:repeat(7,minmax(140px,1fr));overflow:auto}
.stat{font-size:40px;font-weight:600}.amber{background:var(--amber);color:var(--ink-deep);padding:0 8px;border-radius:6px}
.col{background:var(--surface);border-radius:12px;padding:8px;min-height:120px}.col .card{background:var(--paper);margin:8px 0}
.flash{background:var(--mist);padding:12px 16px;border-radius:12px;margin-bottom:16px}
details summary{cursor:pointer}
`;

export function layout(
  title: string,
  body: Raw,
  opts: { nav?: boolean; flash?: string | undefined } = {},
): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} · ${esc(BRAND.name)}</title><link rel="icon" href="/console/assets/qualvane-app-icon.svg">
<style>${CSS}</style></head><body>
<header><a href="/console"><img src="/console/assets/qualvane-lockup-reverse.svg" alt="${esc(BRAND.name)}"></a>
${opts.nav === false ? "" : `<nav><a href="/console">Projects</a><a href="/console/defects">Defects</a><a href="/console/evidence">Audit trail</a><a href="/console/team">Team</a><a href="/console/logout">Sign out</a></nav>`}
<span class="tag">${esc(BRAND.tagline)}.</span></header>
<main>${opts.flash ? `<div class="flash" role="status">${esc(opts.flash)}</div>` : ""}${body.html}</main></body></html>`;
}

export function statusBadge(status: string): Raw {
  const cls: Record<string, string> = {
    passed: "pass",
    pass: "pass",
    approved: "pass",
    closed: "pass",
    verified: "pass",
    failed: "fail",
    fail: "fail",
    error: "fail",
    new: "fail",
    reopened: "fail",
    critical: "fail",
    high: "fail",
    rejected: "warn",
    flaky: "warn",
    draft: "warn",
    blocked: "warn",
    medium: "warn",
    triaged: "info",
    in_progress: "info",
    fixed: "info",
    running: "info",
    low: "info",
  };
  const icon: Record<string, string> = { pass: "✓ ", fail: "✗ ", warn: "! ", info: "• " };
  const k = cls[status] ?? "";
  return html`<span class="badge ${k}">${icon[k] ?? ""}${status.replace("_", " ")}</span>`;
}

export function scoreBadge(score: number | null): Raw {
  if (score === null) return html`<span class="badge">not reviewed</span>`;
  const k = score >= 85 ? "pass" : score >= 60 ? "info" : score >= 40 ? "warn" : "fail";
  return html`<span class="badge ${k}">${score}/100</span>`;
}
