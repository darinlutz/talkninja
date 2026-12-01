# AI Gateway: local AI on the Mac, cloud fallback, AI Management

Every LLM call in TalkNinja goes through one server-side AI Gateway (`src/lib/aiGateway/`). Per request it decides whether open-weight models in Ollama on the owner's Mac answer, or a cloud model (OpenAI, Anthropic), falls back automatically, logs every attempt with its tokens and cost, and enforces the cloud budget. Everything is run from **Admin → AI Management** (`/admin?tab=ai`).

The Mac design is RacingCoach's (`../racingcoach/docs/local-ai.md`), reused rather than reinvented: the same outbound-only Cloudflare Tunnel + Cloudflare Access + HMAC-signed gateway, heartbeats kept in the web server's memory, the same circuit breaker and "fall back before any output" rule, the same LaunchAgent pattern, and **the same Ollama with the same downloaded models**. RacingCoach's repository is unchanged.

## Architecture

```
Learner ─ talkninja.app (Render) ─ feature (translate, friend, tests...) ─ chatModel()/structuredModel()   [unchanged call sites]
                                                     │
                                          AI Gateway engine (src/lib/aiGateway/engine.ts)
                                 routing decision ── local attempt ──(fails / busy / offline / invalid)──▶ cloud model ─▶ cloud fallback model
                                                     │                                                       (OpenAI / Anthropic via LangChain)
        https://ai.talkninja.app ◀── HTTPS + CF Access service token + HMAC (talkninja-local-ai-v1) ──┘
                  │   (Cloudflare Access checks the token at Cloudflare's edge)
          cloudflared tunnel (outbound from the Mac, the one RacingCoach already runs; no open ports)
                  │
          127.0.0.1:8788  local-ai/gateway.ts (TalkNinja)        127.0.0.1:8787  RacingCoach's gateway
                  └──────────────┬──────────────────────────────────────┘
                          127.0.0.1:11434 Ollama (one install, one copy of qwen3:8b and gpt-oss:20b; never reachable from outside)

Mac ── POST https://talkninja.app/api/local-ai/heartbeat every 10 s (HMAC-signed) ──▶ Render's memory (+ "AIServers" once a minute)
```

- **One choke point.** All 11 LLM calls (10 features in `AI_FEATURES`) already used `chatModel()` / `structuredModel()` (`src/lib/aiModels.ts`). Those now return gateway runnables (`src/lib/aiGateway/langchain.ts`), so prompts, system messages, history, variables and zod schemas are untouched. Each call site passes the languages it reads or writes (`{ languages: [...] }`) so a local model is only used for languages it's trusted with.
- **Limits and access unchanged.** Routes still require a login and `aiRateLimit` before any AI work; the gateway runs inside `limit.track()`. Local inference never bypasses subscriptions, rate limits, the safety ceilings or the Emergency AI Stop (checked in `chatModel`/`structuredModel` and again by the engine). Learners can't choose where their request runs.
- **Cloud models** are built only in `src/lib/aiGateway/providers/cloud.ts`, with exactly the settings the features used before (Claude: no temperature, low effort; gpt-5+: Responses API, low reasoning effort). The SDKs' own retries are off; the gateway retries (`cloudRetries`, default 1) so each attempt is logged and limited.
- **Text-to-speech (ElevenLabs/OpenAI), image search (Tavily) and Google Sheets are not LLM calls and are unchanged.**

### Routing

| Mode | Behavior |
|---|---|
| **Auto (local preferred)**, default | Local model when it's available and suitable; otherwise the cloud model. |
| **Local only** | Only the local model. Never a paid call. Learners get "AI features are temporarily unavailable…" when it can't answer. |
| **Cloud only** | The cloud model; the local server is never used. |

Each feature inherits the global mode or sets its own (Feature Routing). By default **Grammar check** and **Reading Test** are Cloud only (they grade the learner); the rest inherit Auto.

A request goes local only when all hold: local inference enabled, a local model chosen and allowlisted, it has every capability the feature needs (`structuredOutput`, `multilingual`, …) and is trusted with every non-English language in the request, a server is registered and enabled, its last heartbeat arrived within the offline threshold (30 s), Ollama is up and the Mac is accepting, the model is installed, the circuit breaker allows it, the Mac's queue isn't full, this web server has a free slot or queue place, and the estimated input fits 75% of the model's served context. Otherwise Auto uses the cloud, recording why (`ROUTE_REASONS`).

### Fallback and reliability (`src/lib/aiGateway/engine.ts`)

- Falls back from local to cloud on: offline/stale heartbeat, model missing or incompatible, queue full / `local_busy`, local timeout, local error, and structured output that doesn't match the schema after safe repair (only removing `<think>` blocks, code fences, or text around one JSON object; values are never guessed).
- **Cloud fallback model**: if the primary cloud model fails, the configured fallback model is tried.
- **Retries**: only for connection errors, 429 and 5xx; exponential backoff (`retryBackoffMs`, doubled each time); within the request's total time limit. 4xx, invalid output and timeouts aren't retried.
- **Circuit breaker**: `circuitFailures` consecutive local failures (not busy, not canceled) open a server's circuit for `circuitOpenMs`; then one trial request tests recovery and a success closes it. Reset it from AI Management.
- **Streaming**: the gateway streams (`GatewayChatModel._streamResponseChunks`, SSE through the Mac gateway) and falls back only before the first token. After partial delivery an interruption ends with `AiGatewayError('streamInterrupted')` carrying the delivered text, so nothing is duplicated. (No TalkNinja feature streams today; the AI Friend still returns whole replies.)
- When the learner's request is aborted, nothing falls back or retries.
- Every logical request has one **request ID**; every provider attempt is its own row.

### Sharing the Mac with RacingCoach (`local-ai/capacity.ts`)

Both gateways use one Ollama. Ollama runs at most `OLLAMA_NUM_PARALLEL` generations (2, set by RacingCoach's `app.racingcoach.ollama-env` LaunchAgent) and queues the rest: that's the machine-wide ceiling. TalkNinja's gateway takes `min(its own limit, LOCAL_AI_SHARED_MAX_CONCURRENCY − RacingCoach's running requests)`. It learns RacingCoach's live count by calling RacingCoach's gateway `/health` on `127.0.0.1:8787`, signed RacingCoach's way with RacingCoach's secret read from its `.env` on the Mac (the secret never leaves the Mac). If that probe isn't configured or fails, it reserves `LOCAL_AI_PEER_RESERVED` slots for RacingCoach. A short bounded wait line (`LOCAL_AI_MAX_QUEUE`, `LOCAL_AI_QUEUE_WAIT_MS`) absorbs bursts; beyond it the gateway answers `local_busy` and TalkNinja uses the cloud. RacingCoach's gateway is untouched and keeps its own limit, so at the moment both start together Ollama may briefly queue one request (latency, never overload).

App isolation: TalkNinja has its **own** shared secret, signature scheme (`talkninja-local-ai-v1`, `x-tn-*` headers), Cloudflare Access application and service token, tunnel hostname, gateway process and port, server registration and logs. A RacingCoach signature can't pass TalkNinja's checks and vice versa (tested). No conversation data is shared: neither gateway stores prompts.

## Data (PostgreSQL, `talkninja` schema; `src/lib/aiGateway/schema.ts`)

Created on first use by `ensureAiGatewaySchema()` (additive `CREATE … IF NOT EXISTS` under an advisory lock, like the rest of TalkNinja), so no manual migration is needed.

| Table | Holds |
|---|---|
| `AIConfiguration` | Global routing settings (one JSON row, versioned) |
| `AIFeatureConfiguration` | Per-feature overrides (no row = defaults) |
| `AIModels` | Local model allowlist: capabilities, trusted languages, served context, reasoning effort |
| `AIModelPricing` | Cloud prices per model and effective date (history kept) |
| `AIServers` | Local servers (auto-registered by signed heartbeat or added by an Admin); last heartbeat once a minute |
| `AIRequestLogs` | One row per logical request: user ID (`ON DELETE SET NULL`), feature, languages, mode, models, location, status, attempts, fallback + reason, tokens (reported or estimated), latency, TTFT, cost, avoided cost, running budget reservation, routing decision |
| `AIRequestAttempts` | Every provider attempt (`ON DELETE CASCADE` with its request), with the price snapshot it was costed at |
| `AIUsageDaily` | Daily totals per feature/provider/model/location/source, no user; outlives the detailed logs |
| `AIBudgetConfiguration` | Daily/monthly budget, thresholds, warn/block, alerts sent |
| `AIConfigurationAuditLog` | Every AI Management change: who, what, before, after |

Indexes on request logs: time, user, feature, provider, model, status, running reservations. **Never stored**: prompts, answers, system prompts, API keys, IP addresses (tested).

Privacy integration: `AIRequestLogs` is in Download My Data; Delete My Account unlinks it (FK `SET NULL`); retention deletes request logs after `RETENTION_AI_REQUEST_LOGS_DAYS` (90, min 7) and audit records after `RETENTION_AI_CONFIG_AUDIT_DAYS` (1095) via the daily retention job. The Privacy Policy (version 2026-12-01) now lists Cloudflare as a provider, describes "our own AI server" and the AI request records, and their retention. Admin-settings tables are in `NOT_EXPORTED` with reasons.

## Costs and budgets (`src/lib/aiGateway/costs.ts`, `logging.ts`)

- Cloud cost = uncached input × input rate + cached input × cached rate + output × output rate (+ reasoning at its own rate if a price sets one), using the provider's reported tokens. Without reported usage, tokens are estimated (≈4 chars/token) and flagged `usage_estimated`.
- Each attempt stores the price row it used, so history is stable after price changes. Prices start from `src/lib/aiModelPrices.ts` and are edited on Cost Analysis (a new effective date adds a row).
- Local cost is 0 (optionally an Admin's own $/M-token estimate, shown separately). **Avoided cost** = a successful local answer's tokens at the cloud model it replaced: labeled an estimate everywhere.
- Failed attempts with no usage cost nothing; billable ones (e.g. a cloud answer in the wrong shape) are included. Savings count only answers that were used.
- **Budgets**: daily and monthly (UTC), warnings at 50/75/90/100% emailed to the owner once per threshold per period. With **block**, each cloud attempt reserves its likely cost (estimated input + max output) under a site-wide advisory lock before calling; spending = settled cost + reservations of requests still running (stale after 15 min). Requests that can run locally still do; the rest get "AI features are paused…".

## Setup

Do these in order; each stage can be checked before the next. Commands are for the Mac unless marked.

### 1. The Mac: get the TalkNinja gateway (no npm install needed)

Ollama, `qwen3:8b`, `gpt-oss:20b` and cloudflared are already there from RacingCoach (`ollama list` shows both models). Node 22.18+ (`node -v`).

```bash
cd ~ && git clone <your TalkNinja repository URL> talkninja   # or git pull in an existing clone
cd ~/talkninja
node local-ai/gateway.ts secret          # prints a new secret: TalkNinja's own, never RacingCoach's
cp local-ai/.env.example local-ai/.env
open -e local-ai/.env                    # paste the secret into LOCAL_AI_SHARED_SECRET; set LOCAL_AI_PEER_ENV_FILE to
                                         # the full path of RacingCoach's local-ai/.env, e.g. /Users/<you>/racingcoach/local-ai/.env
```

### 2. Local end-to-end test without Cloudflare (optional, with `npm run dev` on the Mac)

1. In TalkNinja's `.env.local`: `LOCAL_AI_SHARED_SECRET=<the same secret>`; restart `npm run dev`.
2. In `local-ai/.env`: `LOCAL_AI_HEARTBEAT_URL=http://localhost:3000/api/local-ai/heartbeat` and `LOCAL_AI_PUBLIC_URL=http://127.0.0.1:8788`.
3. `npm run local-ai`. The log shows `Heartbeat: HTTP 200 {"ok":true,...}`; Admin → AI Management → Local AI Server shows **Online** within 10 s.
4. Model Configuration → **Test Local Connection**, then **Test Local Inference**: "Answered by the local server", model `qwen3:8b`.

### 3. Cloudflare (dashboard)

The talkninja.app zone must be in the same Cloudflare account as the tunnel. (If it isn't, add it, or use a hostname in a zone that is, such as `ai-talkninja.racingcoach.app`; then put that hostname in `LOCAL_AI_PUBLIC_URL` and `LOCAL_AI_ALLOWED_HOSTS`.)

1. **Zero Trust → Networks → Tunnels →** RacingCoach's existing tunnel (`racingcoach-mac`) **→ Public hostnames → Add**: subdomain `ai`, domain `talkninja.app`, service **HTTP** `127.0.0.1:8788`. This adds the proxied CNAME; nothing to install on the Mac, no ports to open.
   - If the tunnel was made with `cloudflared tunnel create` and a local `config.yml` instead of the dashboard, add an ingress rule above the catch-all and restart cloudflared:
     ```yaml
     - hostname: ai.talkninja.app
       service: http://127.0.0.1:8788
     ```
     then `cloudflared tunnel route dns <tunnel name> ai.talkninja.app` and `launchctl kickstart -k gui/$(id -u)/com.cloudflare.cloudflared`.
2. Check (any computer): `curl -i https://ai.talkninja.app/health` → **401** from the gateway (`unauthorized`).
3. **Access → Service auth → Service Tokens → Create**: name `talkninja-render` (separate from RacingCoach's). Copy the Client ID and Client Secret now.
4. **Access → Applications → Add → Self-hosted**: name `TalkNinja Local AI`, domain `ai.talkninja.app`. Policy: **Action: Service Auth**, Include → Service Token → `talkninja-render`. No other policy.
5. Check: `curl -i https://ai.talkninja.app/health` → **403** (Cloudflare). With `-H "CF-Access-Client-Id: <id>" -H "CF-Access-Client-Secret: <secret>"` → **401** (the gateway: unsigned). Both locks work.
6. If talkninja.app has Bot Fight Mode or a WAF challenge, add a skip rule for `/api/local-ai/heartbeat` (the route checks its own signature).

### 4. Render (TalkNinja web service → Environment; as secrets)

| Key | Value |
|---|---|
| `LOCAL_AI_SHARED_SECRET` | the secret from step 1 (same as the Mac's) |
| `LOCAL_AI_CF_ACCESS_CLIENT_ID` | `talkninja-render` Client ID |
| `LOCAL_AI_CF_ACCESS_CLIENT_SECRET` | `talkninja-render` Client Secret |
| `LOCAL_AI_ALLOWED_HOSTS` | `ai.talkninja.app` (recommended: the only host a gateway URL may name) |

Optional: `RETENTION_AI_REQUEST_LOGS_DAYS` (default 90), `RETENTION_AI_CONFIG_AUDIT_DAYS` (default 1095). No other hosting change: no new service, disk or cron job (the existing retention cron covers the new tables). Deploy.

### 5. The Mac: point at the live site and start automatically

```bash
cd ~/talkninja
# in local-ai/.env:
#   LOCAL_AI_HEARTBEAT_URL=https://talkninja.app/api/local-ai/heartbeat
#   LOCAL_AI_PUBLIC_URL=https://ai.talkninja.app
node local-ai/gateway.ts heartbeat       # { status: 200, body: '{"ok":true,...}' }
#   401 badSignature: secrets differ · 401 stale: fix the Mac's clock · 403: server disabled on the Admin page · 503: Render lacks the secret

which node                               # e.g. /opt/homebrew/bin/node
sed -e "s#NODE#$(which node)#" -e "s#REPO#$HOME/talkninja#g" local-ai/launchd/app.talkninja.local-ai.plist > ~/Library/LaunchAgents/app.talkninja.local-ai.plist
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/app.talkninja.local-ai.plist
tail -f /tmp/talkninja-local-ai.log      # "TalkNinja local AI gateway 1.0.0 on http://127.0.0.1:8788 ..." then "Heartbeat: HTTP 200"
```

It now starts at every login and restarts if it stops (`KeepAlive`). Stop: `launchctl bootout gui/$(id -u)/app.talkninja.local-ai`. Restart: `launchctl kickstart -k gui/$(id -u)/app.talkninja.local-ai`. Ollama and cloudflared already start at login via RacingCoach's setup (`brew services list`, `launchctl list | grep -i cloudflare`). To keep serving while the display sleeps: System Settings → Battery → Options → *Prevent automatic sleeping on power adapter when the display is off*. Availability never depends on it: a sleeping Mac is offline and everything uses the cloud.

During development on the Mac: `node local-ai/gateway.ts dev on` (refuse new requests; site goes to the cloud within 10 s), `dev off` to resume.

### 6. Choose models (Admin → AI Management)

1. **Local AI Server**: the Mac appears by itself (signed heartbeat), Online, with its installed and loaded models, Ollama version, memory, GPU, and RacingCoach's live load.
2. **Model Configuration**: routing mode (Auto), Local inference on, **Preferred local model** (`qwen3:8b` recommended for TalkNinja's languages), optionally a **Primary cloud model** (blank = each feature's AI Model Control choice on the Site settings tab) and a **Cloud fallback model**. **Refresh Available Models** lists what's installed; anything new can be added to the allowlist under *Local models* with its capabilities and trusted languages. **Save Configuration**: applies within 5 s.
3. **Feature Routing**: per feature, routing mode, local/cloud model, temperature, max tokens, timeout and required capabilities. Keep assessment features on the cloud until you've compared quality in the Activity Log.
4. **Cost Analysis**: set daily/monthly budgets and warn vs block; correct prices when providers change them.

## Verification: automatic fallback by stopping and restarting Ollama

With the routing mode **Auto** and a feature such as the Translator inheriting it:

1. Use the Translator (or **Test Local Inference**). Activity Log: *Local*, `qwen3:8b`, no fallback; Overview's local count +1, "cost avoided" grows.
2. Stop Ollama: `brew services stop ollama` (or quit the Ollama app). This also stops RacingCoach's local AI, which falls back to its cloud too.
3. Within one heartbeat (≤10 s) the Local AI Server panel shows **Offline** (Ollama down). Use the Translator: it still answers. Activity Log: *Cloud*, fallback ↪ *Local server offline*. (A request in the instant before the heartbeat goes to the Mac, fails fast, and falls back: two attempts in its detail panel, *Local attempt failed* then the cloud.)
4. Repeat 3 failures quickly to see the **circuit breaker** open (Degraded); it tests recovery after 60 s or use **Reset Circuit Breaker**.
5. Start Ollama: `brew services start ollama`. Within 10 s the panel is **Online**; the next request is *Local* again.
6. Stopping the gateway itself (`launchctl bootout gui/$(id -u)/app.talkninja.local-ai`) sends a last "not accepting" heartbeat: routing moves to the cloud at once. Start it again with `launchctl bootstrap …`.
7. **Local only**: switch the mode, stop Ollama, use the Translator: the learner sees "AI features are temporarily unavailable…", the Activity Log shows *Failed*, and Cost Analysis shows no new cloud cost.

Automated: `npm run test:ai-gateway` (57 tests, no database or Mac: every scenario above with fake providers, plus the real `local-ai/gateway.ts` against stand-ins for Ollama and RacingCoach's gateway, proving the shared ceiling, signatures, streaming pass-through and model allowlist).

## Rotating the shared secret

1. `node local-ai/gateway.ts secret` → new secret.
2. Render: set `LOCAL_AI_SHARED_SECRET_PREVIOUS` = old, `LOCAL_AI_SHARED_SECRET` = new; deploy. (The site signs with the new one and still accepts heartbeats signed with the old.)
3. Mac `local-ai/.env`: `LOCAL_AI_SHARED_SECRET_PREVIOUS` = old, `LOCAL_AI_SHARED_SECRET` = new; `launchctl kickstart -k gui/$(id -u)/app.talkninja.local-ai`.
4. Remove `LOCAL_AI_SHARED_SECRET_PREVIOUS` on both sides. Rotate the Cloudflare service token from Zero Trust the same way (create new, update Render, delete old).

## Security summary

- Admin-only everything: `/admin?tab=ai` and every `/api/admin/ai-gateway/*` handler start with `checkAdminAccess()` (404 for anyone else; unused methods are `adminNotFound`). Tested.
- Ollama on loopback only; the gateway exposes only signed `GET /health` and `POST /v1/chat/completions` for allowlisted models (both this Mac's `LOCAL_AI_MODELS` and the Admin page's allowlist), 4 MB bodies, no model management. Replay-proof signatures (timestamp ±60 s, single-use nonce, purpose-bound).
- Heartbeats: signed, 16 KB, one per server per second, validated with zod; first signed heartbeat registers, disabled servers are refused.
- SSRF: gateway URLs must be `https://` to a public host name in production (no IP literals, localhost, internal suffixes, paths or credentials), optionally restricted by `LOCAL_AI_ALLOWED_HOSTS`; redirects refused.
- No key, secret or token reaches a browser (the monitor shows only whether each is set). Admin test prompts are capped at 500 characters and 10 tests a minute; the paid cloud test asks for confirmation.
- Every configuration change is audited.

## Limitations and manual steps

- **Manual**: the Cloudflare hostname, Access app and service token; the four Render variables; the Mac's `local-ai/.env` and LaunchAgent (steps 3–5). Nothing routes locally until a Mac sends a signed heartbeat, so deploying this changes nothing for learners until then (all requests use the cloud as before, with reason *No local server*).
- Live server state (heartbeats, slots, circuits) is per web server instance, as in RacingCoach; with more than one Render instance, move it to Render Key Value.
- The site's AI features don't stream to the browser today; streaming is supported by the gateway for future use.
- Local and cloud tokenizers differ, so "cost avoided" is an estimate. Local answers' tokens are added to the learner's own My AI Usage like cloud ones.
- GPU utilization comes from `ioreg` on Apple silicon and may be blank on some macOS versions. The uptime shown is the gateway process's.
- The cloud SDKs' retry count changed from LangChain's default (6, silent) to the gateway's `cloudRetries` (1, logged), configurable on Model Configuration.
- Proficiency of small local models varies by language: the trusted-language lists are conservative starting points (Qwen3 8B: 18 widely used languages; GPT-OSS 20B: English and 5 European languages, not marked multilingual). Widen them only after checking quality in the Activity Log.
- Open WebUI isn't used: TalkNinja needs only Ollama's OpenAI-compatible API.
