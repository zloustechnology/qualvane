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

In development, first start prints a one-time admin API key. In production nothing is printed: open `/console/setup`, enter the setup token and create the owner account. Invite the team from the Team page.

## Hosting: AWS (chosen)

Decision (2026-12-20): one container service plus managed Postgres, on AWS from day one so the same setup grows to enterprise scale. Everything is code in `infra/aws`:

- `modules/host`: one complete host. VPC over two zones, Application Load Balancer with HTTPS (ACM certificate for every domain, TLS 1.3 policy, HTTP redirects to HTTPS), ECS Fargate services `web` (2 tasks) and `worker` (1 task) from the same image, RDS Postgres 16 (encrypted, TLS forced, 14-day backups, deletion protection), Secrets Manager for the keys, CloudWatch logs (90 days).
- `envs/shared`: the multi-tenant host for `qualvane.com`, `www.qualvane.com`, `qualvane.ai` and `www.qualvane.ai`, plus the ECR image registry and the `qualvane-github-deploy` role that GitHub Actions assumes with OIDC (no AWS keys stored in GitHub).
- `envs/private-example`: a single-tenant host for one customer (see below).
- `.github/workflows/deploy.yml`: after CI passes on `main`, builds the image, pushes it to ECR tagged with the commit SHA and rolls out `web` and `worker`. It is skipped until the repository variables exist.

Rough cost of the shared host at launch: about $150 to $250 a month (2+1 Fargate tasks, `db.t4g.small`, load balancer, logs). For enterprise customers move the database to Multi-AZ and a larger class (`db_multi_az`, `db_instance_class`), raise `web_count`/`worker_count`, and later split the worker fleet into its own autoscaled service per region.

### Go-live, step by step

You need an AWS account and about an hour. Commands run in **AWS CloudShell** (the `>_` icon in the AWS console), so nothing has to be installed on your computer.

1. **Create the AWS account** at aws.amazon.com, turn on MFA for the root user, and create an admin user in IAM Identity Center. Sign in as that admin, pick region **us-east-1** (top right).
2. **Open CloudShell and install Terraform:**

   ```bash
   sudo yum install -y yum-utils && sudo yum-config-manager --add-repo https://rpm.releases.hashicorp.com/AmazonLinux/hashicorp.repo && sudo yum -y install terraform git
   ```
3. **Get the code** (a GitHub personal access token with read access to the repo works as the password):

   ```bash
   git clone https://github.com/zloustechnology/qualvane.git && cd qualvane/infra/aws/envs/shared
   ```
4. **Create the state bucket and initialise:**

   ```bash
   ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
   aws s3api create-bucket --bucket qualvane-tfstate-$ACCOUNT --region us-east-1
   aws s3api put-bucket-versioning --bucket qualvane-tfstate-$ACCOUNT --versioning-configuration Status=Enabled
   terraform init -backend-config="bucket=qualvane-tfstate-$ACCOUNT" -backend-config="region=us-east-1"
   ```
5. **First apply** (creates network, database, registry, deploy role; no app tasks yet):

   ```bash
   terraform apply
   terraform output
   ```
6. **DNS at Vercel** (team Z-lous, Domains). For each record in `certificate_validation_records` add a `CNAME` with that name and value (one per domain). Then point the sites at the load balancer (`load_balancer_dns`):
   - `qualvane.com` and `qualvane.ai`: `ALIAS` record at the apex, value = `load_balancer_dns`
   - `www.qualvane.com` and `www.qualvane.ai`: `CNAME`, value = `load_balancer_dns`
7. **GitHub**: repo Settings, Environments, create `production` (optionally require your approval). Then Settings, Secrets and variables, Actions, **Variables**: `AWS_DEPLOY_ROLE_ARN` = `deploy_role_arn`, `AWS_REGION` = `us-east-1`, `ECR_REPOSITORY_URL` = `ecr_repository_url`, `ECS_CLUSTER` = `cluster_name`. Run the **deploy** workflow once by hand (Actions, deploy, Run workflow) to push the first image.
8. **Second apply**, once the certificate shows "Issued" in ACM (usually minutes after step 6):

   ```bash
   terraform apply -var certificate_validated=true -var web_count=2 -var worker_count=1
   ```
9. **Create the owner account.** Read the setup token, then open `https://qualvane.com/console/setup`:

   ```bash
   aws secretsmanager get-secret-value --secret-id qualvane-shared/app --query SecretString --output text | jq -r .QUALVANE_SETUP_TOKEN
   ```
10. **Optional, real AI output:** put the Anthropic key into the same secret (`ANTHROPIC_API_KEY` field, AWS console, Secrets Manager, `qualvane-shared/app`, Edit), then run the deploy workflow again so tasks restart with it. Set a monthly AI budget on the Team page.

After that every merge to `main` deploys itself once CI is green.

## Restricting access to a customer's network (IP allowlist)

Two levels, both optional:

- **Per organization, on any host.** An admin opens Team, Network access, and lists the organization's egress IPs or CIDR ranges (one per line, e.g. `203.0.113.0/24`). From then on the API, MCP calls with the org's keys and the console refuse other addresses (`403 ip_not_allowed`), including stolen session cookies or keys. The page shows your current IP and refuses a list that would lock you out. Also over the API: `GET`/`PUT /v1/org/ip-allowlist`. Every change is in the evidence trail. Ranges wider than /8 (IPv4) or /16 (IPv6) are refused.
- **Whole host.** `QUALVANE_IP_ALLOWLIST` (comma-separated) makes the app refuse everything else except `/health` and `/ready`. On AWS, `allowed_cidrs` also closes the load balancer itself to other networks. Use both for a private host.

The app reads the client address from the socket, and from `X-Forwarded-For` only for the number of proxies set in `QUALVANE_TRUSTED_PROXY_HOPS` (1 behind the AWS load balancer, 0 when exposed directly), so the header cannot be spoofed.

## Moving a customer to a private host

For a customer (for example a bank, insurer or healthcare company) that needs its own infrastructure, network restrictions or data residency:

1. Copy `infra/aws/envs/private-example` to `envs/<customer>`, set `customer`, `customer_cidrs`, `region` and `image` (the current image from ECR), and the state key. `terraform init` and `apply` as in the go-live steps, add the DNS records for `<customer>.qualvane.com`, apply again with `certificate_validated=true`. The new host has its own database and its own keys.
2. Export from the shared host. In an ECS task on the shared cluster (or any machine with database access), with a strong passphrase of 16+ characters:

   ```bash
   QUALVANE_TENANT_PASSPHRASE='...' node --import tsx apps/api/src/admin.ts tenant-list
   QUALVANE_TENANT_PASSPHRASE='...' node --import tsx apps/api/src/admin.ts tenant-export --org <org-id> --out acme.qvt
   ```

   The bundle is encrypted (AES-256-GCM, key from the passphrase with scrypt) and holds every row of the organization: users, keys, projects, cases, runs, defects, evidence, schedules, webhooks. Stored credentials are decrypted and carried inside the encrypted bundle only. The export first verifies the evidence chain.
3. Import on the private host with the same passphrase:

   ```bash
   QUALVANE_TENANT_PASSPHRASE='...' node --import tsx apps/api/src/admin.ts tenant-import --in acme.qvt
   ```

   Stored credentials are re-encrypted with the new host's `SECRETS_KEY`, the evidence chain is checked record by record and re-signed with the new host's key, its head hash must match the export, and a `tenant.imported` evidence record notes the move. Passwords, API keys and the IP allowlist keep working, so users just switch to the new address.
4. Check the customer can sign in on the new host, then remove the tenant from the shared host:

   ```bash
   node --import tsx apps/api/src/admin.ts tenant-purge --org <org-id> --confirm <org-id>
   ```

   Delete the bundle file afterwards. Moving back, or between private hosts, is the same procedure.

## Security checklist before go-live

- [ ] `NODE_ENV=production`, setup token set, then removed after the owner exists
- [ ] Separate `EVIDENCE_SIGNING_KEY` and `SECRETS_KEY`, stored in the host's secret manager
- [ ] Postgres not reachable from the internet except from the app; TLS on
- [ ] Monthly AI budget set on the Team page
- [ ] Run `qualvane app-security` and `qualvane scan` against the deployment (dogfooding)
- [ ] API keys created on the Team page with the narrowest access (run/read) for CI and agents
- [ ] GitHub environment `production` requires approval if you want to gate deploys
