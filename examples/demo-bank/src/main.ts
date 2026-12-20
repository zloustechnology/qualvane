import { startDemoBank } from "./index.js";

const bank = await startDemoBank({
  port: Number(process.env.PORT ?? 4100),
  bugs: {
    negativeTransfer: process.env.BUG_NEGATIVE === "1",
    missingCurrency: process.env.BUG_CURRENCY === "1",
  },
});
console.log(`Demo Bank listening on ${bank.url} (token: demo-token)`);
