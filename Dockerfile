# syntax=docker/dockerfile:1
# Standalone LMApi on Bun. See
# docs/plans/2026-12-22-standalone-bun-docker-tailscale-service.md.
#
# Bun runs the TypeScript sources directly (no dist/ build). The build stage
# only exists to typecheck and run the Vitest suite as a gate.

ARG BUN_VERSION=1.5

# ---- build: all dependencies, typecheck, tests ----
FROM oven/bun:${BUN_VERSION} AS build
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile
COPY tsconfig.json tsconfig.host.json vitest.config.mts ./
COPY src ./src
COPY scripts ./scripts
COPY tests ./tests
# The marker file is copied into runtime below: without it BuildKit would skip
# this stage entirely when building `--target runtime`.
RUN bun run typecheck && bun run test && touch /app/.verified

# ---- runtime: production dependencies and sources only ----
FROM oven/bun:${BUN_VERSION} AS runtime
RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
ENV NODE_ENV=production \
    PORT=17100 \
    LMAPI_DATA_DIR=/data \
    LMAPI_SERVERS_CONFIG_PATH=/data/config/servers.json
COPY --from=build /app/.verified ./.verified
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production
COPY tsconfig.json ./
COPY src ./src
COPY scripts ./scripts
# The app only writes under /data. src/config/servers.json is a read-only
# template there; the live copy is LMAPI_SERVERS_CONFIG_PATH.
RUN mkdir -p /data && chown bun:bun /data
USER bun
EXPOSE 17100
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
    CMD curl -fsS http://127.0.0.1:17100/health || exit 1
STOPSIGNAL SIGTERM
CMD ["bun", "src/app.ts"]
