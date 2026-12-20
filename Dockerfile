# One image for the web app (API, console, public site) and the background worker.
#   web:    docker run -p 4000:4000 --env-file .env qualvane
#   worker: docker run --env-file .env qualvane node --import tsx apps/api/src/worker.ts
FROM node:22-bookworm-slim

# Chromium runs UI and accessibility tests. Fonts keep screenshots readable.
# WITH_CHROMIUM=0 skips it (smaller image, API tests only; also for builders without Debian mirrors).
ARG WITH_CHROMIUM=1
RUN if [ "$WITH_CHROMIUM" = "1" ]; then apt-get update \
  && apt-get install -y --no-install-recommends chromium fonts-dejavu-core ca-certificates \
  && rm -rf /var/lib/apt/lists/*; fi
ENV CHROME_PATH=/usr/bin/chromium \
    NODE_ENV=production \
    PORT=4000 \
    QUALVANE_DATA_DIR=/data/db

RUN --mount=type=secret,id=ca,required=false \
  if [ -f /run/secrets/ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/ca; fi; \
  corepack enable && corepack prepare pnpm@10.28.0 --activate
WORKDIR /app

# Install dependencies first so code changes don't bust the cache.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/api/package.json apps/api/
COPY apps/cli/package.json apps/cli/
COPY apps/mcp/package.json apps/mcp/
COPY packages/agents/package.json packages/agents/
COPY packages/core/package.json packages/core/
COPY packages/integrations/package.json packages/integrations/
COPY packages/knowledge/package.json packages/knowledge/
COPY packages/mock/package.json packages/mock/
COPY packages/platform/package.json packages/platform/
COPY packages/runner/package.json packages/runner/
COPY packages/scanners/package.json packages/scanners/
COPY examples/demo-bank/package.json examples/demo-bank/
# The optional "ca" build secret is only for builders behind a TLS-inspecting proxy; it is not kept in the image.
RUN --mount=type=secret,id=ca,required=false \
  if [ -f /run/secrets/ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/ca; fi; \
  pnpm install --frozen-lockfile

COPY tsconfig.json ./
COPY apps apps
COPY packages packages
COPY examples examples

# Amazon RDS certificate bundle, so the app can verify the database's TLS certificate (DATABASE_CA_FILE).
ADD https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem /opt/rds/global-bundle.pem

RUN chmod 755 /opt/rds && chmod 644 /opt/rds/global-bundle.pem && mkdir -p /data && chown node:node /data
USER node
EXPOSE 4000
HEALTHCHECK --interval=30s --timeout=3s --start-period=20s CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||4000)+'/ready').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
# --init-less: node forwards SIGTERM itself (main.ts stops the worker and closes the DB).
CMD ["node", "--import", "tsx", "apps/api/src/main.ts"]
