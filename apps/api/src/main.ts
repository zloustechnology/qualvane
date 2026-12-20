import { serve } from "@hono/node-server";
import { BRAND } from "@qualvane/core";
import { createApp } from "./app.js";
import { bootstrapIfEmpty, platformFromEnv } from "./config.js";

const platform = await platformFromEnv();
const key = await bootstrapIfEmpty(platform);
const port = Number(process.env.PORT ?? 4000);
serve(
  { fetch: createApp(platform, { setupToken: process.env.QUALVANE_SETUP_TOKEN }).fetch, port },
  (info) => {
    console.log(`${BRAND.name} API on http://localhost:${info.port} (LLM: ${platform.llm.llm.name})`);
    if (key) console.log(`First start: admin API key (shown once, store it safely):\n  ${key}`);
  },
);
