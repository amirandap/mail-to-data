# syntax=docker/dockerfile:1

# ──────────────────────────────────────────────────────────────────────────────
# Stage 1 — build dependencies
#
# python3/make/g++ are only needed as the node-gyp fallback when no prebuilt
# better-sqlite3 binary matches this image's arch/glibc. They are a large
# attack surface (a full C toolchain) and are NOT copied into the final image.
# ──────────────────────────────────────────────────────────────────────────────
FROM node:20-slim AS deps

RUN apt-get update && apt-get install -y --no-install-recommends \
      python3 \
      make \
      g++ \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# No glob on package-lock.json: `npm ci` requires the lockfile, and the old
# `package-lock.json*` silently succeeded when the lock was missing.
# `npm ci` (not `npm install`) is what verifies the lockfile integrity hashes —
# essential here because `xlsx` is fetched from cdn.sheetjs.com, outside the
# npm registry, so the lockfile hash is the only thing pinning its contents.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

# ──────────────────────────────────────────────────────────────────────────────
# Stage 2 — runtime
# ──────────────────────────────────────────────────────────────────────────────
FROM node:20-slim AS runtime

# poppler-utils → pdftotext (PDF text extraction), pdftoppm (PDF→PNG for QR scanning)
# qpdf          → decrypt password-protected bank PDFs
# tzdata        → so TZ below actually resolves
RUN apt-get update && apt-get install -y --no-install-recommends \
      poppler-utils \
      qpdf \
      tzdata \
    && rm -rf /var/lib/apt/lists/*

# Containers default to UTC. The Dominican Republic is AST (UTC−4) year-round,
# so a transaction posted at 21:30 local would otherwise be dated the next day.
ENV TZ=America/Santo_Domingo
ENV NODE_ENV=production

WORKDIR /app

# Left root-owned: the app runs as `node` and only needs to READ its own code,
# so a parsing bug can never rewrite the service's own source.
COPY --from=deps /app/node_modules ./node_modules
COPY . .

# SQLite audit DB lives on a volume so it survives image upgrades and is never
# baked into the image. config.js reads PARSING_DATA_DIR.
ENV DATA_DIR=/data
ENV PARSING_DATA_DIR=/data
# /app/data is symlinked onto the volume so the DB lands there either way —
# db.js still resolves its own path relative to __dirname. Once db.js reads
# config.DATA_DIR, the symlink can be dropped.
RUN mkdir -p /data \
    && chown -R node:node /data \
    && ln -sfn /data /app/data
VOLUME ["/data"]

ENV PORT=3002
# NOTE: BIND_ADDR is deliberately NOT set here. server.js refuses to start on a
# non-loopback address without API_KEY, and a Dockerfile default of 0.0.0.0
# would push every deployment into exactly that combination. Set both at run
# time: `-e BIND_ADDR=0.0.0.0 -e API_KEY=$(openssl rand -hex 32)`.
EXPOSE 3002

# The base image already ships an unprivileged `node` user (uid 1000); running
# as root was giving a PDF-parsing service full write access to its own image.
USER node

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "require('http').get({host:process.env.BIND_ADDR&&process.env.BIND_ADDR!=='0.0.0.0'?process.env.BIND_ADDR:'127.0.0.1',port:process.env.PORT||3002,path:'/health',timeout:4000},r=>process.exit(r.statusCode===200?0:1)).on('error',()=>process.exit(1))"

CMD ["node", "server.js"]
