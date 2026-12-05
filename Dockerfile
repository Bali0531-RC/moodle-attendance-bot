FROM node:22-bookworm-slim

# zbar-tools = optional QR fallback decoder, tzdata/fonts for correct local time & text rendering
RUN apt-get update && apt-get install -y --no-install-recommends \
    zbar-tools \
    ca-certificates \
    tzdata \
    fonts-liberation \
    && rm -rf /var/lib/apt/lists/*

ENV TZ=Europe/Budapest \
    HEADLESS=true \
    NODE_ENV=production \
    DATA_DIR=/data \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright

WORKDIR /app

# Dependencies first (cached layer). The lockfile must match - no silent fallback to a fresh resolve.
RUN corepack enable
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile

# Chromium + OS libraries, readable by the unprivileged runtime user
RUN pnpm exec playwright install --with-deps chromium \
    && chmod -R a+rX /ms-playwright \
    && rm -rf /var/lib/apt/lists/*

COPY . .

# Everything mutable / secret lives in /data (mount a volume there). Run as the unprivileged "node" user.
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME /data

HEALTHCHECK --interval=60s --timeout=10s --start-period=90s --retries=3 \
    CMD ["node", "healthcheck.js"]

CMD ["node", "index.js"]
