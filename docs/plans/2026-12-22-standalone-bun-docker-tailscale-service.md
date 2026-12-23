---
type: implementation-plan
title: "LMApi: Bun runtime, standalone Docker container on the LAN, svc:lmapi Tailscale Service"
description: "Move LMApi off HomeBase onto Bun 1.5 in its own Docker container on port 17100, reachable on the LAN and advertised as svc:lmapi."
tags: [Plan, Deployment, Software]
status: done  # svc:lmapi live 2026-12-22; open: HomeBase lmapi entry, Hermes URL
owner: "Matt / Agent"
created: 2026-12-22
updated: 2026-12-22
---

# LMApi: standalone Bun container on the LAN + `svc:lmapi`

## Objective

Follow the fleet move away from HomeBase that VaultView (`svc:vault`) and MemoryApi
(`svc:memory`, `svc:memory-dev`) made on 2026-12-21/22. When this plan is done, LMApi:

1. runs on Bun 1.5 (runtime and package manager), with no Bun-only APIs in `src/`;
2. runs as its own Docker container (`restart: unless-stopped`) on **port 17100**, published on
   all interfaces so LAN machines can call it;
3. is reachable on the tailnet as `https://lmapi.<tailnet>.ts.net`, advertised by the host
   (`tag:dev-service-host`) with `tailscale serve`;
4. keeps the HomeBase adapter as **dormant** code, not deleted.

LMApi had never run on Bun before. The stray `bun.lock` noted in the HomeBase plan was unused.

## Decisions

| Question | Decision | Why |
|---|---|---|
| HomeBase | **Dormant.** `src/host/`, `tsconfig.host.json`, `build:host` and their tests stay. The docs no longer present HomeBase as a deployment path. The HomeBase plan has a "Dormant" banner. | Matt, 2026-12-22: keep it instead of deleting it as MemoryApi did. |
| Runtime | Bun 1.5 (`oven/bun:1.5`). Bun runs `src/app.ts` directly. `tsc --noEmit` is the typecheck. `ts-node` and `package-lock.json` are removed, and `bun.lock` replaces the npm lockfile. `build` (tsc → `dist/`) stays for Node. | The probe (below) passed without code changes. |
| SQLite | **Keep `better-sqlite3`.** It loads under Bun on Windows and in the Linux image. | Matt's fallback was "go Bun-only with `bun:sqlite`", but the probe made it unnecessary. Keeping `better-sqlite3` also keeps the dormant adapter runnable on Node. |
| Logging | Unchanged. `pino.transport` (pino-pretty + pino-roll worker threads) works under Bun. | Probe. |
| Tests | `bun run test` = `bun --bun vitest run`. `test:node` = Vitest on Node. | Vitest 5 runs unchanged under the Bun runtime. |
| Port / bind | Container and host port **17100**, `0.0.0.0:17100:17100`. | 17100 is LMApi's port in Matt's notes and in every caller (DevPlanner, MemoryApi, SourceManager). It is published on all interfaces because LAN callers are a requirement, unlike the loopback-only siblings. **LMApi has no auth.** |
| Outbound to Ollama | Ollama servers are reached by LAN IP from inside the container with no extra setup. `extra_hosts: host.docker.internal:host-gateway` is set. In the container's `servers.json`, `Localhost` is `http://host.docker.internal:11434`. | Verified: the container reached the host's Ollama and M5 Max (`192.168.7.50`). |
| Mutable state | `LMAPI_DATA_DIR=/data` and `LMAPI_SERVERS_CONFIG_PATH=/data/config/servers.json`, applied through the existing `AppPaths.configure()` in `start()`. One bind mount, `./docker-data:/data` (gitignored). | This reuses the path seam built for HomeBase. It was the only source change needed for Docker. |
| servers.json | The container's copy is seeded from `src/config/servers.json` on first start (existing `getServersConfigPath()` behavior), then edited by the dashboard. | The template stays read-only in the image. The live copy survives rebuilds. |
| Health | Existing `GET /health` backs the Dockerfile `HEALTHCHECK`. | It already reports DB and online-server state. |
| Image gate | The build stage runs `tsc --noEmit` and the Vitest suite. The runtime stage copies a marker from it. | Without the marker, BuildKit skips the build stage entirely for `--target runtime`. This was observed on the first build. |
| Container user | `bun` (non-root). Only `/data` is writable. | Every write in `src/` resolves through `AppPaths` under the data dir. |
| Timezone | `TZ=${TZ:-America/New_York}` in compose. | The container defaults to UTC, which named the daily log file a day ahead in the evening. |
| Service name | `svc:lmapi` | Already reserved in the SourceManager SO-6C policy draft. |
| Tailnet access | `autogroup:admin` + `tag:hermes` on 443. | Matt: Hermes must call LMApi. LAN machines don't need the tailnet. |
| TypeScript 7 | Deferred, stay on 5.9.x. | The dependencies were updated in `69f3338` the same day. TS 7 is the native-compiler rewrite and needs its own evaluation. |

## Callers (inventory, 2026-12-22)

Port reference: Matt's port table. LMApi 17100, LMEval 17105, HomeBase 17110, MemoryApi 17112,
MemoryApi dev 17113, VaultView 17114, all on TINY-TOWER.

| Caller | Was | Now |
|---|---|---|
| DevPlanner `.env` | `OLLAMA_BASE_URL=http://localhost:17100` | Unchanged (already correct). |
| MemoryApi `.env` | `LLM_HOST=http://host.docker.internal:17100` | Unchanged (already correct). |
| MemoryApi `docker-compose.yml` comment | LMApi at `host.docker.internal:17114` (VaultView's port) | **Fixed** → 17100. |
| LMEval `.env` (local) | `LMAPI_BASE_URL=http://localhost:17110/lmapi` (the HomeBase route, now dead) | **Fixed** → `http://localhost:17100`. |
| LMEval `.example.env`, `server/config.ts`, `vite.config.ts`, `README.md`, `scripts/test-execution.ts` | LMApi default `localhost:3111` | **Fixed** → 17100. |
| SourceManager `data/projects.json` (local, untracked) | `svc:lmapi` target `:3111`; `svc:memory` target `:17107`; LMEval API `:3200` | **Fixed** → `:17100`, `:17112`, `:17105`. The MemoryApi managed dev service still runs on 17107 (MemoryApi's host `.env`). |
| SourceManager `docs/TailscalePolicyConfiguration.json` header | lmapi `3111`, memory `17107`, lmeval-api `3200` | **Fixed** → 17100, 17112 (+ `svc:memory-dev` → 17113), 17105. Only the comments changed; grants are untouched. |
| HomeBase config | `lmapi` app entry | Open: disable it so HomeBase and Docker don't both serve LMApi. |
| Hermes host | (outside these repos) | Open: set its LMApi URL to `https://lmapi.<tailnet>.ts.net` after phase 4. |

## Phases

### 1. Bun probe: done
`better-sqlite3`, the pino transports, Socket.IO (polling handshake and dashboard), SSE
streaming on `/v1/chat/completions`, `require.main === module`, and Vitest all work under
Bun 1.5.0 unchanged.

### 2. Bun migration: done
Scripts moved to `bun`, `ts-node` and `package-lock.json` removed, `bun.lock` added. The new
scripts are `typecheck`, `test:node`, `start:node` and `docker:{up,down,logs}`.

### 3. Container: done
`Dockerfile` (build gate + runtime), `.dockerignore`, `docker-compose.yml`, `.env.example`,
`docker-data/` gitignored, and the `AppPaths.configure()` hookup in `src/app.ts`.

### 4. Tailscale Service: done (2026-12-22)
The policy was applied with `svc:lmapi`, `svc:memory` and `svc:memory-dev` (admin), plus `tag:hermes` → `svc:lmapi`. TINY-TOWER advertises `svc:lmapi` → `http://127.0.0.1:17100`. Matt confirmed the dashboard over the tailnet. The steps as planned:
1. Policy. The July SO-6C draft may already list `svc:lmapi` in the `autogroup:admin`,
   `tag:client` and `tag:monitoring` grants. Check the live policy first:
   - Header comment: `// svc:lmapi -> http://127.0.0.1:17100`
   - `"svc:lmapi"` in the `dst` of the `autogroup:admin` grant on 443.
   - New grant `{"src": ["tag:hermes"], "dst": ["svc:lmapi"], "ip": ["443"]}`. `tag:hermes`
     must be in `tagOwners`.
   - `autoApprovers.services`: `"svc:lmapi": ["tag:dev-service-host"]`.
   - Decide deliberately whether `tag:client` and `tag:monitoring` keep access. LMApi has no auth.
2. Admin console → Services → `lmapi`, endpoint `tcp:443`. Reuse it if it already exists.
3. Host: `tailscale serve --service=svc:lmapi --https=443 http://127.0.0.1:17100`, then
   `tailscale serve status --json`.
4. Verify from another tailnet device: `curl -I https://lmapi.<tailnet>.ts.net/health` (no
   `-k`), a streaming completion, and the dashboard's live updates (WebSocket through `serve`).

### 5. Docs: done
README "Running LMApi" (Docker, Tailscale Service, local Bun dev), CLAUDE.md, AGENTS.md,
`.env.example`, and the dormant banner on the HomeBase plan.

## Done when
- `docker compose ps` shows `lmapi` as `(healthy)`. **Yes.**
- `/health` answers on `127.0.0.1:17100` and on the host's LAN IP. **Yes.**
- `https://lmapi.<tailnet>.ts.net` answers from another tailnet device. **Yes** (Matt, 2026-12-22).
- `bun run test` and `bun run test:node` pass. **Yes, 233/233 each** (235 after the `[DONE]` fix).

## Results

### Baseline (Node 24.22.1, before any change)
`vitest run`: 19 files, **233/233 pass**.

### After migration (Bun 1.5.0)
- `bun run test` (Bun runtime): **233/233**. `bun run test:node`: **233/233**. The same suite
  passes in the image build (Linux).
- `bun run typecheck`, `bun run build` and `bun run build:host` pass.
- Container: healthy. It reached `Localhost` (via `host.docker.internal`, 33 models) and
  M5 Max (LAN IP, 34 models). A streaming completion from a LAN address ended in `[DONE]`. The
  dashboard and Swagger UI return 200. Prompt history survived a container recreate.
- Bun's abort errors log as `{line, column}` rather than a message object. The log line text
  still names the error. This is cosmetic.

### Memory, Node 24.22.1 vs Bun 1.5.0
Windows 11, the same machine. Node ran `dist/app.js` and Bun ran `src/app.ts`, on loopback port
17190 with scratch data dirs. The load was 2,000 GETs at concurrency 20, cycling `/health`,
`/api/servers`, `/api/models` and `/api/prompt-history?limit=20`, all 2xx in every round.
Memory is the process Working Set: idle is 5 s after `/health` is ready, peak is sampled every
100 ms, and "after" is 5 s after load.

| | Node | Bun | Bun `--smol` |
|---|---|---|---|
| Idle | 96.3 / 97.3 MB | 84.0 / 83.3 MB (≈ −13%) | 83.1 / 84.7 MB |
| Peak under load | 109.7 / 109.7 MB | 147.7 / 146.7 MB (≈ +34%) | 159.0 / 149.4 MB |
| 5 s after load | 109.7 / 111.1 MB | 100.1 / 99.4 MB (≈ −10%) | 100.3 / 99.9 MB |
| Throughput | 5,215 / 5,276 rps | 7,285 / 7,752 rps (≈ 1.4×) | 7,793 / 7,793 rps |

In the Linux container (`docker stats`, cgroup memory, a different metric from Windows Working
Set), it used **61 MiB idle**, about **85 MiB under the same load**, and 74 MiB 5 s after.

The gain is smaller than MemoryApi's (−55% peak). LMApi's Node process was already lean, and
under burst load Bun's heap grows higher before collecting. `--smol` didn't help, so it isn't
used. Real traffic is dominated by Ollama latency, not by LMApi's own request handling.

## Follow-ups
- Phase 4, and the two open caller rows above (HomeBase entry, Hermes URL).
- The SourceManager LMEval frontend entry (5177) isn't in the port table. Confirm it.
- ~~Double `data: [DONE]` on streamed Ollama completions~~ **Fixed 2026-12-22.** `ChatCompletionService` now has the same `doneSent` guard as `ProviderService`, with a regression test in `tests/services/ChatCompletionService.test.ts`. The suite is now 235 tests.
- TypeScript 7 evaluation.
