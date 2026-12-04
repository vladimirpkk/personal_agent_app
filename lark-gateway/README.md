# `lark-gateway`

Thin, credential-isolated Feishu / Lark personal-account transport gateway for `personal_agent_app`.

## Design

- **Reuses `LarkAgentX` (`larkx`) transport only**: wraps `LarkAuth` + `LarkClient` for WebSocket listening, auto-reconnect, disconnect catchup (`feed_chats` + `pull_history`), sending (including real `@mentions` and Markdown/files/images), forwarding (single & merge-forward), reactions, group member lookup, and directory search.
- **Zero legacy business logic**: does NOT start `LarkAgentX`'s own Agent dispatcher, Wiki, Memory, Plugins, or Web UI.
- **Strict credential boundary**: Feishu cookies live exclusively in `LARK_GATEWAY_DATA_DIR` (`0600`). `agent-core` talks to `lark-gateway` strictly over `127.0.0.1` HTTP + WebSocket with a shared `Bearer` token (`LARK_GATEWAY_TOKEN`).

## Quick Start

```bash
cd lark-gateway
uv venv --python 3.11 .venv
uv pip install --python .venv/bin/python -e ".[dev]"

# 1. Authenticate (QR scan or --cookie)
.venv/bin/lark-gateway --data-dir ../data/lark-gateway login

# 2. Check status (never prints cookies/tokens)
.venv/bin/lark-gateway --data-dir ../data/lark-gateway status

# 3. Serve locally for agent-core
export LARK_GATEWAY_TOKEN="replace-with-strong-random-secret"
.venv/bin/lark-gateway --data-dir ../data/lark-gateway serve --host 127.0.0.1 --port 8781
```

## HTTP & WebSocket API

All `/v1/*` and `/ws/events` endpoints require `Authorization: Bearer <LARK_GATEWAY_TOKEN>`.

| Endpoint | Purpose |
| --- | --- |
| `GET /health` | Liveness + WS state + seq counters |
| `GET /v1/auth/status` | Auth validity (never leaks cookies/tokens) |
| `WS /ws/events` | Monotonic `seq` event stream (`message.received`, `owner.activity`) + `{ "type": "ack", "seq": N }` replay |
| `POST /v1/messages/send` | Send text/markdown/quote/thread/image/file with real `@mentions` |
| `POST /v1/messages/forward` | Forward messages (single or `merge=true`) to `targetChatId` or `targetUserId` |
| `POST /v1/reactions/add` & `/remove` | Add / remove message emoji reactions |
| `GET /v1/messages/link` | Native Feishu jump link |
| `POST /v1/context/query` | Paginated conversation/thread history |
| `GET /v1/chats/{chat_id}` | Chat metadata (`isExternal`, `isSelfChat`, `name`) |
| `GET /v1/chats/{chat_id}/members` | List/filter current group members (`userId`, `name`) for `@mentions` |
| `GET /v1/directory/search` | Search users (`userId`) and groups (`chatId`) across directory |
