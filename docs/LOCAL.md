# Run Qualvane privately on your own computer

Free, private and complete: every feature runs on your Mac with no cloud account. The database is embedded (stored in the repo folder under `.data/`), the AI uses the built-in offline engine, and the app only accepts connections from your own computer.

## One-time setup (about 10 minutes)

1. Install **Node.js 22 LTS** from https://nodejs.org (the macOS installer).
2. Install **GitHub Desktop** (https://desktop.github.com), sign in, and clone `zloustechnology/qualvane` (File, Clone repository). Note the folder, e.g. `~/Documents/GitHub/qualvane`.
3. Open **Terminal** and run, one line at a time:

   ```bash
   cd ~/Documents/GitHub/qualvane
   corepack enable
   pnpm install
   ```

## Start it

```bash
cd ~/Documents/GitHub/qualvane
pnpm local
```

- **Website:** http://localhost:4000 (the public site, exactly as it will look on qualvane.com, but only on your computer).
- **App:** http://localhost:4000/console. The first time, click **Create the first owner account** and choose your email and password. The terminal also prints an admin API key once, for the CLI and AI agents; keep it in your password manager.

Stop it with `Ctrl+C`. Your data stays in `.data/` and is there next time. To start completely fresh, stop the app and delete the `.data` folder.

## Get the latest version

In GitHub Desktop click **Fetch origin**, then **Pull**. Then in Terminal: `pnpm install` and `pnpm local`.

## Optional

- **Real AI output** instead of the offline engine: put `ANTHROPIC_API_KEY=...` in a file named `.env` in the repo folder (see `.env.example`). This is billed by Anthropic per use; set a monthly AI budget on the Team page.
- **Try it with the demo bank:** `pnpm demo` runs the end-to-end demo against the built-in fake bank.
- **Show it to someone on your network:** `HOST=0.0.0.0 pnpm local`. Only do this on a network you trust.

## Testing an app that uses real data (safe mode)

If the app you test is connected to real data (for example a live Supabase project), turn on **safe mode** for its project: tick "Safe mode: read-only" when you create the project, or open the project and click **Turn safe mode on**.

With safe mode on:

- Only tests that open pages, read data or sign in run. Tests that would create, change or delete data (API calls other than GET, browser clicks on buttons like Save, Delete, Send or Book) are **skipped** and the run page says why.
- The browser blocks every request that could change data, on any host (your app, Supabase, Firebase). Sign-in calls such as Supabase `/auth/v1/token` are allowed; sign-up and account changes are not. If a test still tries to write, it stops and is marked skipped.
- "Write a browser test with AI" will not click anything that changes data, load tests only replay reads, and the security scan only probes read endpoints.
- Turning it on or off is recorded in the audit trail.

Limits: safe mode cannot stop a GET request that changes data on the server (a badly designed endpoint), and reads made with POST (for example Supabase `rpc` calls) are blocked, so pages that rely on them may show less. For full peace of mind, test against a copy of your data when you can.

## Privacy

- Nothing is published: the repository is private and no website points at this app. The domains stay unused until you decide to go live.
- The app listens on `127.0.0.1` only, so other machines cannot reach it.
- Without `ANTHROPIC_API_KEY` no data leaves your computer.

## Going live later

When you have a paying customer, follow `docs/DEPLOYMENT.md` ("Go-live, step by step"). Your local data can be moved to the hosted server with the tenant export/import commands described there.
