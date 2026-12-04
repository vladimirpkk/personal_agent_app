# `personal_agent_app`

Runnable Personal Proxy Agent application built on `agent_framework_acp` (`v0.4.1`).

## Modules

- **`src/app.ts` / `src/main.ts`**: `PersonalAgentApp` bootstrap loading `config/policy.yaml` (with safe hot-reload) and `config/workers.yaml` (`codex-acp` + `agy acp`), wiring `SessionRuntime`, `ChatProxyOrchestrator`, `OwnerBotAdapter`, gateway client, and `AdminHttpServer`.
- **`src/owner-bot/`**: `OwnerBotAdapter` (`@larksuiteoapi/node-sdk` Feishu Schema 2.0 interactive cards + long-connection callbacks for Draft Approval, ACP Permission Approval, and `ask_human` Escalation; falls back cleanly to Console-only mode when Feishu bot env vars are omitted).
- **`src/gateways/`**:
  - `LocalDevGateway` (`GATEWAY_MODE=local-dev`): in-memory gateway + Dev Sandbox endpoints for testing real ACP workers locally from `agent-console`.
  - `HttpWsGatewayClient` (`GATEWAY_MODE=http-ws`): isolated HTTP + WebSocket client connecting to standalone `lark-gateway` (supports `@mentions`, `list_chat_members`, owner-only `search_directory`, and `forward_message`).
- **`lark-gateway/`**: Standalone credential-isolated Python FastAPI + WebSocket transport gateway wrapping only `LarkAgentX` (`larkx`) `LarkAuth` + `LarkClient` (zero legacy Agent/Wiki/Plugin/Web logic). See [lark-gateway/README.md](./lark-gateway/README.md).
- **`public/` + `src/console/static-routes.ts`**: Zero-build-overhead `agent-console` Web UI (Overview & Live SSE, Approvals & Escalations, Sessions & Past Attach, Policy Simulator & Hot-Reload, and Local Dev Sandbox).

## Quick Start

### 1. Local Dev Sandbox (no Feishu credentials required)

```bash
cp config/policy.example.yaml config/policy.yaml
cp config/workers.example.yaml config/workers.yaml
npm run typecheck
npm test
CONSOLE_PORT=8780 npm run dev
```

### 2. Connect Isolated `lark-gateway` (Feishu / Lark personal account)

```bash
# Terminal 1: start lark-gateway (credentials stay isolated under data/lark-gateway)
cd lark-gateway
.venv/bin/lark-gateway --data-dir ../data/lark-gateway login
export LARK_GATEWAY_TOKEN="replace-with-strong-random-secret"
.venv/bin/lark-gateway --data-dir ../data/lark-gateway serve --host 127.0.0.1 --port 8781

# Terminal 2: start personal_agent_app in http-ws mode
GATEWAY_MODE=http-ws \
LARK_GATEWAY_HTTP_URL=http://127.0.0.1:8781 \
LARK_GATEWAY_WS_URL=ws://127.0.0.1:8781/ws/events \
LARK_GATEWAY_TOKEN="replace-with-strong-random-secret" \
CONSOLE_PORT=8780 npm run dev
```
