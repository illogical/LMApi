# LMApi

## Overview
LMApi is an intelligent request router and load balancer for Ollama servers. The system provides:
- **Smart routing** across multiple Ollama servers with priority-based selection and availability awareness.
- **Intelligent queueing** that respects model availability per server and dispatches requests when resources become available.
- **Parallel model execution** to compare speed and quality across different models and servers simultaneously.
- **Dynamic model caching** with short timeouts for fast detection of model availability changes.
- **OpenAI-compatible completions endpoints** via `/v1/chat/completions` and LMAPI routing variants under `/api/chat/completions/*`.
- **Tool/function-calling pass-through** for completions (`tools`, `tool_choice`, and response `tool_calls`).
- **Cloud fallback via OpenRouter** for testing models not hosted on local Ollama servers.
- **SSE streaming support for completions** on `/v1/chat/completions`, `/api/chat/completions/any`, and `/api/chat/completions/server`.
- **Complete metrics persistence** in SQLite, recording duration, token counts, temperature, and model details for every request.
- **Structured logging** with daily rotation, request/response tracing, and multiple severity levels.
- **Live dashboard interface** with real-time server status monitoring, interactive prompt history, filtering, sorting, and detailed record inspection via WebSocket integration.
- **Real-time server management** — disable/enable servers on the fly and drag-and-drop reorder them directly from the live dashboard; changes persist to `servers.json` instantly.
- **Model Evaluator** for side-by-side comparison of multiple models on the same prompt, with live per-lane timers, metrics, and an automatically generated markdown report.
- **Observability endpoints** (`/api/requests/active`, `/api/queue`, `/api/groups/:groupId`) that expose in-flight request state and queue depth in real time, making evals agent-observable.
- **Health endpoint** (`/health`) for liveness checks and infrastructure monitoring.

## Running LMApi

LMApi runs on [Bun](https://bun.sh) 1.5 and is deployed as its own Docker container on port
**17100**. The code uses no Bun-only APIs, so Node still works (`bun run build && bun run start:node`).
The HomeBase hosted adapter (`src/host/`) is kept but **dormant**: HomeBase is no longer how
LMApi is deployed. Background and measurements:
[docs/plans/2026-12-22-standalone-bun-docker-tailscale-service.md](docs/plans/2026-12-22-standalone-bun-docker-tailscale-service.md).

### With Docker (the deployment)

```bash
cp .env.example .env        # then fill in OPENROUTER_API_KEY, etc.
docker compose up -d --build    # or: bun run docker:up
docker compose ps               # lmapi should show (healthy)
```

- **LAN:** `http://<host-lan-ip>:17100`. The port is published on all interfaces. LMApi has
  **no authentication**, so anyone who can reach the port can use it.
- **Tailnet:** `https://lmapi.<tailnet>.ts.net`, through the `svc:lmapi` Tailscale Service
  (see below).
- **State** is bind-mounted at `./docker-data` (gitignored):

  | Path | Contents |
  |---|---|
  | `docker-data/config/servers.json` | Live server list. Seeded from `src/config/servers.json` on first start, then edited by the dashboard (enable/disable/reorder). Edit this copy, not the template, to change the container's servers. |
  | `docker-data/data/history.db` | Prompt history (SQLite, WAL) |
  | `docker-data/logs/` | Daily log files |
  | `docker-data/reports/` | Evaluator reports |

- **Ollama servers** are reached by LAN IP from inside the container with no extra setup.
  `localhost` inside the container means the container itself, so a server on the Docker host
  must use `http://host.docker.internal:11434` (or the host's LAN IP) in
  `docker-data/config/servers.json`.
- The image build runs `tsc --noEmit` and the Vitest suite. A failing test fails the build.
- Compose sets `TZ` (default `America/New_York`) so log timestamps and the daily log rollover
  match the host.

### As a Tailscale Service (`svc:lmapi`)

Tailscale runs on the **host**, not in the container. The host is tagged `tag:dev-service-host`
and advertises the service with `tailscale serve`, the same way as `svc:vault` and `svc:memory`.

1. **Tailnet policy** (one-time). Older policy drafts (the SourceManager SO-6C work) may already
   list `svc:lmapi` in the `autogroup:admin`, `tag:client` and `tag:monitoring` grants, with a
   header comment pointing at the old port 3111. Check before adding anything:
   ```jsonc
   // svc:lmapi -> http://127.0.0.1:17100        (fix the port if the comment says 3111)
   "grants": [
     // "svc:lmapi" in the dst of the autogroup:admin grant on 443 (add it if missing), and:
     { "src": ["tag:hermes"], "dst": ["svc:lmapi"], "ip": ["443"] }
   ],
   "autoApprovers": {
     "services": { "svc:lmapi": ["tag:dev-service-host"] }
   }
   ```
   `tag:hermes` must exist in `tagOwners`. Keep or drop the `tag:client` and `tag:monitoring`
   entries deliberately: LMApi has no auth, so every principal in a grant gets full access.
2. **Admin console** → Services → define `lmapi` with endpoint `tcp:443`. It may already exist
   from the SO-6C work. If it does, reuse it.
3. **On the host:**
   ```bash
   tailscale serve --service=svc:lmapi --https=443 http://127.0.0.1:17100
   tailscale serve status --json
   ```
4. Check from another tailnet device: `curl -I https://lmapi.<tailnet>.ts.net/health`.

Grants control only who reaches the **tailnet** name. LAN callers use `<host-lan-ip>:17100`
directly. LMApi's own calls out to Ollama on LAN IPs don't involve Tailscale.

To remove the service: `tailscale serve drain svc:lmapi`, then `tailscale serve clear svc:lmapi`.

### Local development (Bun)

```bash
bun install
bun run dev          # bun --watch src/app.ts, reads .env, state in the repo (data/, logs/)
bun run test         # Vitest under the Bun runtime (bun run test:node for Node)
bun run typecheck    # tsc --noEmit
```

Stop the container first, or set a different `PORT` in `.env`, because both use 17100.

### Server Pool Configuration (JSON)
- Sorted array in priority order (index 0 is highest priority).
- Schema example:
```json
[
	{ "name": "alpha", "baseUrl": "http://192.168.1.10:11434" },
	{ "name": "beta",  "baseUrl": "http://192.168.1.20:11434", "disabled": true }
]
```
- Priority: earlier entries are preferred; use next available server when higher priority is busy/unavailable.
- **`disabled`** (optional boolean): When `true`, the server is completely excluded from all routing and health checks. Can be toggled at runtime via the API or the dashboard's per-card toggle switch — changes are persisted to `servers.json` immediately without restarting the server.

### Queue Model
- Fields: `id`, `prompt`, `serverName` (or `"any"`), `model`, `createdAt` timestamp.
- Behavior: enqueue when no suitable server is free; dispatcher pops next item respecting priority and model availability.

### PromptResponse Schema
Responses from generation and embedding endpoints contain the following fields:
- `response`: Generated text output for prompts, or embedding vector for embedding requests.
- `responseDurationMs`: Time in milliseconds to complete the request.
- `serverName`: Name of the server that processed the request.
- `model`: Model name used for generation.
- `estimatedTokens`: Estimated count of input (prompt) tokens processed.
- `estimatedOutputTokens`: Estimated count of generated (response) tokens (for generation endpoints).
- `temperature`: Temperature parameter used for sampling (if applicable).
- `createdAt`: ISO 8601 timestamp of when the request was created.

### Model Cache
- On `/api/tags` per server: apply short timeout; cache available models with timestamp.
- Refresh cache whenever `/api/tags` is called. Cache powers “next available server by model” lookups.

### Prompt History Dashboard
A lightweight, real-time web dashboard is included for monitoring and analysis. Access it at `/log-dashboard` (served from [src/public/log-dashboard.html](src/public/log-dashboard.html)).

#### Dashboard Features
- **Live Server Status Grid**: Displays all configured servers with current connectivity, model availability, and active request count. Click individual servers to view detailed model list or manually refresh a single server. Disabled servers are visually marked with a `DISABLED` badge.
- **Inline Server Management**: Each server card in the live dashboard has an enable/disable toggle switch and a drag handle. Drag a card to a new position to change routing priority; the order is saved to `servers.json` immediately. Smooth FLIP animations show cards sliding to their new slots. Disabled cards show a `DISABLED` badge and are greyed out.
- **Interactive Prompt History Table**: Browse the most recent 50 prompt records with sortable/filterable columns including model, server, response duration, and creation date.
- **Flexible Filtering & Sorting**: 
  - Filter by model name or server name
  - Sort by duration (fastest/slowest), creation date (newest/oldest), server name, or model name
  - Pagination with configurable page size (up to 200 records per page)
- **Detailed Record Inspection**: Click any prompt record to open a slide panel showing:
  - Full prompt text
  - Complete response/generated text
  - Model name and target server
  - Response duration in milliseconds
  - Token estimates (input and output)
  - Temperature parameter used
  - Exact timestamp (UTC)
- **Real-Time Updates**: All data updates in real-time via WebSocket connection—server status changes, new prompts, and request counts update immediately without page refresh.
- **Refresh Controls**: One-click refresh of all servers or individual servers to revalidate status and model availability.

### Logging & Persistence
- **LogService**: Structured logging with levels (trace/debug/info/warn/error), request/response tracing, and daily rotating log files.
- **SQLite Persistence**: Every successful prompt request is recorded in the `PromptHistory` table for analytics and historical review.

### Database Schema
The `PromptHistory` table stores metrics for every successful prompt request.

| Column | Type | Description |
| :--- | :--- | :--- |
| `id` | INTEGER | Primary key, autoincrement. |
| `serverName` | TEXT | Name of the server that handled the request. |
| `modelName` | TEXT | Name of the model used. |
| `prompt` | TEXT | The input prompt text. |
| `responseText` | TEXT | The generated response text. |
| `responseDurationMs` | INTEGER | Time taken to generate the response in milliseconds. |
| `estimatedTokens` | INTEGER | Estimated number of input (prompt) tokens. |
| `estimatedOutputTokens` | INTEGER | Estimated number of output (response) tokens. |
| `temperature` | REAL | The temperature parameter used for the request. |
| `createdAt` | DATETIME | Timestamp of when the record was created (UTC). |

### API Endpoints

#### Server Management
- **`GET /servers`** – Retrieve full list of configured servers with current status, online state, model availability, and `disabled` flag.
- **`GET /servers/available`** – List only online, non-disabled servers currently available to handle requests.
- **`GET /servers/:name/status`** – Get detailed status for a specific server including models, active request count, and connectivity state.
- **`GET /servers/:name/models`** – Fetch available models for a specific server (refreshes cache from Ollama `/api/tags` endpoint).
- **`POST /servers/refresh`** – Trigger refresh of all servers in the pool; revalidates availability and model lists across all servers. Disabled servers are skipped.
- **`POST /servers/:name/refresh`** – Refresh status and model list for a single specific server.
- **`PATCH /servers/:name/disabled`** – Enable or disable a server in real time. Body: `{ "disabled": boolean }`. Persists to `servers.json` and broadcasts `servers_config_updated` to all dashboard clients immediately.
- **`PUT /servers/order`** – Reorder the server pool, which changes routing priority. Body: `{ "names": string[] }` — ordered list of all server names. Persists to `servers.json` and broadcasts the change live.

#### Model Queries
- **`GET /models/:model/servers`** – Get list of servers that currently have a specific model available.

#### Prompt Generation
- **`POST /generate/any`** – Queue or dispatch a prompt request. Automatically selects the highest-priority available server that hosts the requested model. Queues request if no server is currently free; errors if model is unavailable everywhere. Body: `{ prompt, model, params?, maxParallelPerServer? }`

  - **MAX_PARALLEL_PER_SERVER Override:** You can override the default per-server parallelism for a specific request by including the `maxParallelPerServer` property in the request body. This allows you to test or enforce stricter concurrency limits for a single call, regardless of the global configuration. This feature is leveraged in the test script ([scripts/testGenerateAny.ts](scripts/testGenerateAny.ts)), which demonstrates how to use the override to validate server distribution and queuing behavior under different parallelism constraints.
- **`POST /generate/server`** – Dispatch a prompt directly to a specific server, bypassing the queue system. Useful for parallel async requests when server is known. Returns error if server doesn't have the model. Body: `{ prompt, serverName, model, params? }`
- **`POST /generate/batch`** – Submit the same prompt to multiple models in parallel. Dispatches to all available servers that host each listed model. Returns array of results with server/model pairing for comparison. Body: `{ prompt, models: string[], params? }`
- **`POST /generate/all`** – Send a prompt to all currently available servers for a given model in parallel. As each server responds, the result is logged and broadcast to the dashboard. The endpoint returns all responses together, each including the server name, response, and response duration. Body: `{ prompt, model, params? }`
- **`POST /embed`** – Generate embeddings for input text using a specified model. Returns vector response with same metadata tracking. Body: `{ prompt, model, params? }`

#### Agent Routes
Agentic endpoints that build structured prompts from specialized input and route them through the standard dispatch system. These endpoints combine domain-specific prompt templating with intelligent server routing.

- **`POST /agents/summarize/transcript`** – Build and dispatch a summarization prompt from a transcription. Uses the PromptTemplateService to construct a summarize-optimized prompt, then routes through the intelligent queue system. Body: `{ transcript, model }`. Returns standard PromptResponse with generated summary text.
- **`POST /agents/summarize/transcript/title`** – Generate a concise title from a transcription summary. Takes a summary string and model name, builds a title-generation prompt, and dispatches it. Body: `{ summary, model }`. Returns standard PromptResponse with generated title text.

#### Prompt History & Analytics
- **`GET /prompt-history`** – Retrieve paginated prompt history with flexible filtering and sorting. Query parameters:
  - `limit` (1-200, default 50): number of records per page
  - `page` (default 1): page number for pagination
  - `sort` (createdAt|responseDurationMs|serverName|modelName, default createdAt): field to sort by
  - `dir` (asc|desc, default desc): sort direction
  - `model` (optional): filter by model name
  - `serverName` (optional): filter by server name
  - `provider` (optional): filter by provider name (alias for serverName)
  - `groupId` (optional): filter by eval group ID
  - `requestType` (optional): `generate`, `chat`, `embed`, `agent`
  - `isError` (optional): `true` or `false`
  - `createdAfter` / `createdBefore` (optional): ISO datetime range
  - `durationGt` / `durationLt` (optional): filter by `responseDurationMs` range (ms)
  
  Returns: `{ total, page, pageSize, records }`

#### Model Evaluator
- **`POST /api/evaluate`** – Dispatch a prompt to multiple models simultaneously. Returns aggregated `EvaluationResult[]`, a shared `group_id`, `duration_ms`, and optional `report_path`. Body: `{ prompt?, filePath?, models: string[], temperature?, max_tokens?, generateReport? }`
- **`GET /api/evaluate/file?path=<absolute-path>`** – Read a prompt file (`.md`, `.txt`, `.text`, `.prompt`) and return its contents.
- **`GET /evaluator`** – Model Evaluator web UI.

#### Observability
- **`GET /api/requests/active`** – All non-terminal requests currently in flight.
- **`GET /api/requests/:requestId`** – Single request by ID.
- **`GET /api/groups/:groupId`** – Aggregated group progress (total/queued/running/completed/failed, byModel, byServer).
- **`GET /api/queue`** – Currently queued (waiting) requests.
- **`GET /health`** – Server health: `{ ok, db, onlineServers, activeRequests, queueLength }`

#### Completions (OpenAI-Compatible)
- **`POST /v1/chat/completions`** – OpenAI-compatible endpoint. Auto-routes to the best local Ollama server and falls back to OpenRouter when configured and needed. Supports optional `provider` parameter to explicitly target a cloud provider. Returns standard OpenAI response format.
- **`POST /api/chat/completions/any`** – LMAPI auto-routing endpoint with LMAPI metadata in the response. Supports `provider` parameter for explicit cloud provider targeting.
- **`POST /api/chat/completions/server`** – Route to a specific server by `serverName`.
- **`POST /api/chat/completions/batch`** – Run the same messages against multiple models in parallel.
- **`POST /api/chat/completions/all`** – Broadcast to all available servers that host the requested model.
- **Tool/function calling** – `tools` and `tool_choice` are forwarded as-is; LMAPI does not execute tools.
- **Streaming (`stream: true`)** – Supported on `/v1/chat/completions`, `/api/chat/completions/any`, and `/api/chat/completions/server` for both local Ollama servers and cloud providers (e.g., OpenRouter).
- **Provider parameter** – Use `"provider": "openrouter"` to explicitly route requests to a cloud provider, bypassing local server routing. Works with both streaming and non-streaming requests.

### Request Routing Rules
The system uses a **Priority-Fill** routing algorithm for the `/api/generate/any` endpoint, designed to maximize throughput while minimizing model loading overhead:

1.  **Sticky Assignment**: The router first looks for a server already running the requested model that has not yet reached its parallel request limit (`MAX_PARALLEL_PER_SERVER`).
2.  **Idle Distribution**: If no "sticky" server is available, the router selects the first completely idle server (0 active requests) that supports the model. This ensures different models are distributed across separate hardware when possible.
3.  **Capacity Overflow**: If all servers are busy but some are below their parallel limit, the router selects the first available server in priority order, even if it is currently running a different model.
4.  **Queueing**: If all suitable servers are at maximum capacity, the request is placed in a priority queue and dispatched as soon as a slot becomes available.

### Configuration (.env)
Copy `.env.example` to `.env`. It documents every variable:
```env
PORT=17100
MAX_PARALLEL_PER_SERVER=4
SERVER_CHECK_INTERVAL_MS=300000
LOG_LEVEL=info
OLLAMA_KEEP_ALIVE_MS=300000
OPENROUTER_API_KEY=
LMAPI_BASE_URL=http://localhost:17100
# Optional path overrides (docker-compose.yml sets these in the container):
# LMAPI_DATA_DIR=              directory holding data/history.db, logs/, reports/
# LMAPI_SERVERS_CONFIG_PATH=   live servers.json, seeded from src/config/servers.json
```
* 300000 = 5 min (Ollama's default)

### WebSocket Integration
Real-time updates are broadcast to connected dashboard clients via Socket.IO. The system emits the following events:

#### Server Events
- **`SERVER_STATUS_CHANGED`** – Emitted when a server's availability status changes (online/offline). Includes server name and new status.
- **`SERVERS_UPDATED`** – Emitted after bulk server refresh operations. Provides updated list of all servers with current status and model availability.
- **`ACTIVE_REQUESTS_CHANGED`** – Emitted when the count of active requests on a server changes. Includes server name and current active request count.

#### History Events
- **`PROMPT_HISTORY_ADDED`** – Emitted immediately after a new prompt request completes and is recorded. Contains full record including response, duration, tokens, and timestamp.

#### Config Events
- **`SERVERS_CONFIG_UPDATED`** – Emitted when `servers.json` is modified at runtime (server disabled/enabled or reordered). Payload is the full updated server list. Both dashboard clients respond by re-rendering the server grid in real time.

#### Observability Events
- **`request_started`** – New request registered in the registry.
- **`request_completed`** – Request finished successfully.
- **`request_failed`** – Request errored.
- **`queue_updated`** – Any queue state change; payload: `{ queue: ActiveRequestState[], length: number }`.

#### Evaluator Events
- **`eval_lane_started`** – One lane's dispatch has begun; payload: `{ groupId, model, laneIndex }`.
- **`eval_lane_completed`** – One lane finished; payload: `{ groupId, model, result: EvaluationResult }`.
- **`eval_all_completed`** – All lanes finished; payload: `{ groupId, results, reportPath? }`.

The dashboard client automatically subscribes to these events and updates the UI in real-time without requiring manual refresh.

### Error Handling
- Clear message when requested model not present on targeted server.
- Clear message when model not present on any server in pool.
- Timeouts and unreachable servers degrade gracefully: mark unavailable, requeue job.

### Development Notes (TypeScript API)
- Stack: Bun 1.5 runtime (Node-compatible code), Express 5, SQLite via better-sqlite3, pino for logging, Socket.IO, Zod, Vitest.
- Services: `ServerPoolService`, `QueueService`, `ModelCacheService`, `PromptService`, `LogService`, `DbService`.
- Consider background job to refresh model caches periodically.

### Future Enhancements
- Display the queue count on the log dashboard interface.
- Use the streaming endpoint to report how long it takes to load the model vs. process the response
- Frontend dashboard: server status, prompt counts, error feed, latency averages per model/server.
