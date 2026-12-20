# Deploying Qualvane

One container image runs everything people and agents reach over HTTP: the public site (`/`), the console (`/console`), the REST API (`/v1`) and the OpenAPI document. The same image runs the background worker. Both domains, `qualvane.com` and `qualvane.ai`, point at the same app.

## What production needs

| Piece                | Why                                                                       | Notes                                                                                         |
| -------------------- | ------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| Container host       | Long-running Node 22 process with Chromium for UI and accessibility tests | Use the repo `Dockerfile`. 2 GB RAM minimum, 4 GB if UI tests run often                       |
| Postgres 15+         | All data, job queue, sessions                                             | Any managed Postgres (Neon, Supabase, RDS, Cloud SQL). Set `DATABASE_URL`. Daily backups on   |
| HTTPS + both domains | Public site and console                                                   | DNS for both domains is at Vercel (where they were bought)                                    |
| Anthropic API key    | Real AI output (`ANTHROPIC_API_KEY`)                                      | Without it the app runs on the offline rules engine. Set a monthly AI budget on the Team page |

## Environment variables

See `.env.example`. In production set at least:

- `NODE_ENV=production` (the image sets it): turns on strict webhook URLs and requires the setup token.
- `DATABASE_URL` for Postgres.
- `EVIDENCE_SIGNING_KEY` and `SECRETS_KEY`: two different long random strings (`openssl rand -base64 48`). Never change them after go-live: they sign the audit trail and encrypt stored credentials.
- `QUALVANE_SETUP_TOKEN`: one-time secret to create the first owner at `/console/setup`. Remove it after setup.
- `PUBLIC_URL=https://qualvane.com` (canonical address used in links and on the site).
- `ANTHROPIC_API_KEY` when you want real AI output.
- Optional: `QUALVANE_CONTACT_EMAIL` (early-access button on the site), `QUALVANE_WORKER=0` if you run the worker separately.

## Build and run

```bash
docker build -t qualvane .
docker run -p 4000:4000 --env-file .env qualvane                                          # web + worker
docker run --env-file .env -e QUALVANE_WORKER=0 qualvane                                  # web only
docker run --env-file .env qualvane node --import tsx apps/api/src/worker.ts              # worker only
```

Health checks: `GET /health` (process up, liveness) and `GET /ready` (database answers, readiness). The image has a Docker `HEALTHCHECK` on `/ready`. On `SIGTERM` the worker finishes its current job and the database closes cleanly.

First start prints a one-time admin API key for agents and CI. Then open `/console/setup`, enter the setup token and create the owner account. Invite the team from the Team page.

## Recommended hosting (decision pending)

**Option A, recommended: one container service + managed Postgres.** Run the image on a container platform such as Google Cloud Run (min instances 1, so the in-process worker keeps running), Fly.io, Render or Railway, with managed Postgres in the same region (EU if the first customers are European banks). Then in Vercel DNS for each domain:

- `qualvane.com`: apex `A`/`ALIAS` and `www` `CNAME` as the container platform instructs, plus its domain verification record.
- `qualvane.ai`: the same records. Both domains serve the same app; the page's canonical link points at `PUBLIC_URL`, so search engines treat `qualvane.com` as the main address.

**Option B: all on Vercel.** The web app as a Vercel Function (Hono runs there) with Postgres from the Vercel Marketplace (Neon), and the worker as a Vercel Daemon built from this `Dockerfile` (Daemons are in public beta, run only for production deployments and receive no inbound traffic). This needs work first: the API's in-process mocks and UI test runs must move into the daemon, because Functions are short-lived. Good later, once the product needs autoscaling.

Option A works with the code as it is today.

## Security checklist before go-live

- [ ] `NODE_ENV=production`, setup token set, then removed after the owner exists
- [ ] Separate `EVIDENCE_SIGNING_KEY` and `SECRETS_KEY`, stored in the host's secret manager
- [ ] Postgres not reachable from the internet except from the app; TLS on
- [ ] Monthly AI budget set on the Team page
- [ ] Run `qualvane app-security` and `qualvane scan` against the deployment (dogfooding)
- [ ] Bootstrap API key stored in a password manager; create narrower keys for CI and agents
