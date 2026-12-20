import { serve } from "@hono/node-server";
import { BRAND } from "@qualvane/core";
import { createApp } from "./app.js";
import { bootstrapIfEmpty, listenHost, platformFromEnv } from "./config.js";

const platform = await platformFromEnv();
const key = await bootstrapIfEmpty(platform);
const port = Number(process.env.PORT ?? 4000);
const hostname = listenHost();
// The API process also runs a background worker unless QUALVANE_WORKER=0 (then run `pnpm --filter @qualvane/api worker`).
const worker = process.env.QUALVANE_WORKER === "0" ? null : platform.createWorker();
worker?.start(Number(process.env.QUALVANE_WORKER_POLL_MS ?? 5000));
serve(
  {
    fetch: createApp(platform, {
      setupToken: process.env.QUALVANE_SETUP_TOKEN || undefined,
      publicUrl: process.env.PUBLIC_URL || undefined,
      contactEmail: process.env.QUALVANE_CONTACT_EMAIL || undefined,
      trustedProxyHops: Number(process.env.QUALVANE_TRUSTED_PROXY_HOPS ?? 0),
      hostIpAllowlist: (process.env.QUALVANE_IP_ALLOWLIST ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
    }).fetch,
    port,
    hostname,
  },
  (info) => {
    console.log(
      `${BRAND.name} on http://localhost:${info.port} (${hostname === "127.0.0.1" ? "only this computer" : `listening on ${hostname}`}; LLM: ${platform.llm.llm.name})`,
    );
    if (key) console.log(`First start: admin API key (shown once, store it safely):\n  ${key}`);
  },
);

const shutdown = async () => {
  await worker?.stop();
  await platform.close();
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
