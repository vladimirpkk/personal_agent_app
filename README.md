# `personal_agent_app`

Runnable Personal Proxy Agent application built on `agent_framework_acp` (`v0.3.0`).

## Modules

- **`src/app.ts` / `src/main.ts`**: `PersonalAgentApp` bootstrap loading `config/policy.yaml` (with safe hot-reload) and `config/workers.yaml` (`codex-acp` + `agy acp`), wiring `SessionRuntime`, `ChatProxyOrchestrator`, `OwnerBotAdapter`, gateway client, and `AdminHttpServer`.
- **`src/owner-bot/`**: `OwnerBotAdapter` (`@larksuiteoapi/node-sdk` Feishu Schema 2.0 interactive cards + long-connection callbacks for Draft Approval, ACP Permission Approval, and `ask_human` Escalation; falls back cleanly to Console-only mode when Feishu bot env vars are omitted).
- **`src/gateways/`**:
  - `LocalDevGateway` (`GATEWAY_MODE=local-dev`): in-memory gateway + Dev Sandbox endpoints for testing real ACP workers locally from `agent-console`.
  - `HttpWsGatewayClient` (`GATEWAY_MODE=http-ws`): isolated HTTP + WebSocket client ready to connect to Step 2's standalone `lark-gateway`.
- **`public/` + `src/console/static-routes.ts`**: Zero-build-overhead `agent-console` Web UI (Overview & Live SSE, Approvals & Escalations, Sessions & Past Attach, Policy Simulator & Hot-Reload, and Local Dev Sandbox).

## Quick Start

```bash
cp config/policy.example.yaml config/policy.yaml
cp config/workers.example.yaml config/workers.yaml
npm run typecheck
npm test
# Start locally on http://127.0.0.1:8780
CONSOLE_PORT=8780 npm run dev
```
