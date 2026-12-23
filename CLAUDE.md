# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Build & Run Commands

Runtime and package manager: **Bun 1.5** (`bun.lock`; there is no `package-lock.json`).

```bash
bun install
bun run dev          # bun --watch src/app.ts
bun start            # bun src/app.ts (what the container runs; no build step)
bun run typecheck    # tsc --noEmit
bun run build        # tsc to ./dist/ (only for Node: bun run start:node)
bun run build:host   # dormant HomeBase adapter bundle (keep it compiling)
```

### Tests

```bash
bun run test           # Vitest under the Bun runtime (tests/, src/host/__tests__/)
bun run test:node      # the same suite on Node
bun run test:coverage
```

Integration scripts (require a running server and reachable Ollama servers):

```bash
bun run test:routes           # Test route endpoints
bun run test:route:any        # Test /api/generate/any
bun run test:route:transcribe # Test transcription summarization agent
bun run test:chat             # Test chat completion endpoints
```

## Deployment

- **Docker** is the deployment: `docker compose up -d --build` (`bun run docker:up`). One
  container, `lmapi`, published on `0.0.0.0:17100` so the LAN can reach it. The image build runs
  the typecheck and the test suite as a gate.
- **Mutable state** goes on the `./docker-data:/data` bind mount through `LMAPI_DATA_DIR` and
  `LMAPI_SERVERS_CONFIG_PATH` (read in `start()` in `src/app.ts`, applied through
  `AppPaths.configure()`). Every path must resolve through `AppPaths`.
- **Tailnet:** the host (`tag:dev-service-host`) advertises `svc:lmapi` with
  `tailscale serve --service=svc:lmapi --https=443 http://127.0.0.1:17100`. README "Running
  LMApi" has the policy snippet.
- **Portability:** no Bun-only APIs (`Bun.*`, `bun:sqlite`, `bun:test`) in `src/`. The code must
  keep running on Node, and the HomeBase adapter in `src/host/` is dormant but kept compiling.
- Plan and measurements: `docs/plans/2026-12-22-standalone-bun-docker-tailscale-service.md`.

## Architecture

LMApi is a TypeScript/Express intelligent request router and load balancer for multiple Ollama LLM servers, with cloud fallback via OpenRouter.

### Service Layer (`src/services/`)

Services are stateless singletons with static methods. Key services and their roles:

- **AppService** — Orchestrates startup: loads config, initializes DB, starts server pool health checks
- **ConfigService** — Loads `.env` + JSON config files (`servers.json`, `providers.json`)
- **ServerPoolService** — Tracks server status, model availability, and handles server reservation for requests (atomic to prevent race conditions)
- **QueueService** — FIFO priority queue; dispatches to servers or enqueues when all are busy
- **ChatCompletionService** — Forwards chat requests to Ollama or OpenRouter; handles SSE streaming
- **ProviderService** — Manages cloud providers (currently OpenRouter) as fallback
- **ModelCacheService** — Caches per-server model lists (30-min TTL)
- **DbService** — SQLite (better-sqlite3, WAL mode) for prompt history persistence
- **LogService** — Pino-based structured logging with daily file rotation
- **SocketService** — Socket.IO for real-time dashboard updates

### Route Layer (`src/routes/`)

| Route file | Endpoints | Purpose |
|---|---|---|
| chatCompletionRoutes | `/v1/chat/completions`, `/api/chat/completions/*` | OpenAI-compatible chat + LMAPI variants |
| promptRoutes | `/api/generate/*`, `/api/embed` | Prompt generation and embeddings |
| serverRoutes | `/api/servers*` | Server status and refresh |
| modelRoutes | `/api/models*` | Model discovery across servers |
| historyRoutes | `/api/prompt-history` | Paginated history queries |
| agentRoutes | `/api/agents/*` | Domain-specific prompts (summarization) |

### Routing Strategy (Priority-Fill, VRAM-Aware)

Implemented in `ServerPoolService.reserveServerForModel()`. Designed to minimize Ollama VRAM model swaps when multiple agents use different large models across a pool of machines.

1. **Sticky**: Reuse a server *actively processing* the requested model (if below parallel limit)
2. **Warm Idle**: Pick an idle server whose `lastModel` matches and is within `OLLAMA_KEEP_ALIVE_MS` (model likely still in VRAM)
3. **Cold Idle**: Pick any idle server (servers.json order = priority)
4. **Warm Overflow**: Assign to a busy server whose `lastModel` matches and is within `OLLAMA_KEEP_ALIVE_MS` (avoids a model swap)
5. **Cold Overflow**: Assign to any busy server still below `MAX_PARALLEL_PER_SERVER` (last resort; may force a VRAM swap)
6. **Queue**: Enqueue if all servers at capacity; dispatch when a slot opens

`lastModel` and `lastModelAt` are tracked per server and updated on request completion. The keep-alive window is configurable via `OLLAMA_KEEP_ALIVE_MS`.

### Request Validation

All request bodies are validated with Zod schemas defined alongside routes and types. Core schemas: `ChatCompletionSchema`, `PromptSchema`, `BatchPromptSchema`, `AllPromptSchema`.

## Configuration

### `.env` variables

| Variable | Default | Description |
|---|---|---|
| `PORT` | `3000` (`.env` uses `17100`) | HTTP server port |
| `LOG_LEVEL` | `trace` | Pino log level (`trace`, `debug`, `info`, `warn`, `error`, `fatal`) |
| `MAX_PARALLEL_PER_SERVER` | `4` | Max concurrent requests per Ollama server |
| `SERVER_CHECK_INTERVAL_MS` | `300000` | Background health check interval (ms) |
| `OLLAMA_KEEP_ALIVE_MS` | `300000` | How long Ollama keeps a model in VRAM after last use (ms). Should match `OLLAMA_KEEP_ALIVE` on your Ollama servers (default 5 min). Used by the warm-routing steps to avoid stale VRAM assumptions. If servers have different keep-alive settings, use the shortest. |
| `OPENROUTER_API_KEY` | — | API key for OpenRouter cloud fallback |
| `LMAPI_BASE_URL` | — | Public base URL of this LMApi instance |
| `LMAPI_DATA_DIR` | repo root | Directory holding `data/history.db`, `logs/` and `reports/`. Set to `/data` in the container. |
| `LMAPI_SERVERS_CONFIG_PATH` | `src/config/servers.json` | Live, dashboard-edited servers.json. Seeded from the template if missing. Set to `/data/config/servers.json` in the container. |

### Ollama Server Configuration

To control how long Ollama keeps models in VRAM after last use, set `OLLAMA_KEEP_ALIVE` on each Ollama server before starting it:

```bash
OLLAMA_KEEP_ALIVE=30m ollama serve   # keep models warm for 30 minutes
OLLAMA_KEEP_ALIVE=-1 ollama serve    # keep indefinitely
OLLAMA_KEEP_ALIVE=0 ollama serve     # unload immediately after each request
```

To manually unload a model from VRAM:
```bash
ollama stop <model-name>             # CLI
# or via API:
curl -X POST http://<server>/api/chat -d '{"model":"<name>","keep_alive":0,"messages":[]}'
```

- **`src/config/servers.json`** — Ollama server pool (array ordered by priority)
- **`src/config/providers.json`** — Cloud provider config (OpenRouter models, routing, headers)

## Key Conventions

- **TypeScript strict mode** with CommonJS modules targeting ES2020
- Core type definitions live in `src/types.ts`; Socket.IO event constants in `src/constants.ts`
- Model names follow Ollama tag format (`modelname` or `modelname:tag`, implicit `:latest`)
- Database at `<LMAPI_DATA_DIR>/data/history.db`; logs at `<LMAPI_DATA_DIR>/logs/` (pino-roll, daily)
- Dashboard served from `src/public/` at `/log-dashboard` and `/history`
- SSE streaming uses `text/event-stream` with `data: [DONE]` sentinel
