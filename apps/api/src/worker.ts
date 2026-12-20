import { BRAND } from "@qualvane/core";
import { platformFromEnv } from "./config.js";

/** Standalone background worker: schedules, queued runs, webhook deliveries. Scale by running more. */
const platform = await platformFromEnv();
const worker = platform.createWorker();
worker.start(Number(process.env.QUALVANE_WORKER_POLL_MS ?? 5000));
console.log(`${BRAND.name} worker ${worker.id} started`);
const shutdown = async () => {
  await worker.stop();
  await platform.close();
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
