import json
from typing import Any

from fastapi.testclient import TestClient

from lark_gateway.hub import GatewayEventHub
from lark_gateway.server import create_gateway_app


class FakeBackend:
    def __init__(self) -> None:
        self.state = "running"
        self.sent: list[dict[str, Any]] = []
        self.forwarded: list[dict[str, Any]] = []
        self.reactions: list[tuple[str, str, str]] = []

    def auth_status(self) -> dict[str, Any]:
        return {
            "authenticated": True,
            "accountId": "acc_test",
            "userId": "u_owner",
            "region": "feishu",
            "state": self.state,
        }

    async def start(self) -> None:
        self.state = "running"

    async def stop(self) -> None:
        self.state = "stopped"

    async def send_message(self, payload: dict[str, Any]) -> dict[str, Any]:
        self.sent.append(payload)
        return {"delivered": True, "msgId": f"sent_{len(self.sent)}"}

    async def forward_messages(self, payload: dict[str, Any]) -> dict[str, Any]:
        self.forwarded.append(payload)
        target = payload.get("targetChatId") or f"dm_{payload.get('targetUserId')}"
        return {"delivered": True, "targetChatId": target, "msgIds": ["fwd_1"]}

    async def add_reaction(self, msg_id: str, emoji: str) -> None:
        self.reactions.append(("add", msg_id, emoji))

    async def remove_reaction(self, msg_id: str, emoji: str) -> None:
        self.reactions.append(("remove", msg_id, emoji))

    async def get_message_link(self, chat_id: str, msg_id: str) -> str | None:
        return f"https://applink.feishu.cn/client/message/link/open?chat={chat_id}&msg={msg_id}"

    async def query_context(self, query: dict[str, Any]) -> dict[str, Any]:
        return {
            "messages": [
                {
                    "msgId": "m_hist_1",
                    "senderId": "u_alice",
                    "senderName": "Alice",
                    "timestampMs": 1700000000000,
                    "text": "Earlier context",
                }
            ],
            "complete": True,
        }

    async def get_chat_meta(self, chat_id: str) -> dict[str, Any]:
        return {
            "chatId": chat_id,
            "name": "Engineering",
            "exists": True,
            "isExternal": False,
            "isSelfChat": False,
        }

    async def list_chat_members(
        self, chat_id: str, query: str | None = None, limit: int = 50
    ) -> list[dict[str, Any]]:
        members = [
            {"userId": "u_alice", "name": "Alice", "isBot": False},
            {"userId": "u_bob", "name": "Bob", "isBot": False},
        ]
        if query:
            members = [m for m in members if query.lower() in m["name"].lower()]
        return members[:limit]

    async def search_directory(self, query: str, limit: int = 10) -> list[dict[str, Any]]:
        return [{"kind": "user", "id": "u_charlie", "name": "Charlie", "summary": "Platform"}][:limit]

    async def start_qr_login(self, *, region: str | None = None) -> dict[str, Any]:
        return {
            "sessionId": "qr_test_1",
            "region": region or "feishu",
            "status": "waiting",
            "statusLabel": "等待扫码",
            "qrImageDataUrl": "data:image/png;base64,iVBORw0KGgo=",
        }

    def get_qr_status(self, session_id: str) -> dict[str, Any] | None:
        if session_id != "qr_test_1":
            return None
        return {
            "sessionId": "qr_test_1",
            "region": "feishu",
            "status": "success",
            "statusLabel": "登录成功",
            "userId": "u_owner",
            "error": "",
            "gatewayState": "running",
        }


def test_http_and_ws_auth_replay_mentions_forward():
    backend = FakeBackend()
    hub = GatewayEventHub()
    token = "secret-gateway-token"
    app = create_gateway_app(backend=backend, hub=hub, auth_token=token, auto_start_backend=False)
    auth = {"Authorization": f"Bearer {token}"}

    with TestClient(app) as client:
        # Health is open (never exposes secrets)
        h = client.get("/health")
        assert h.status_code == 200
        assert h.json()["ok"] is True

        # Protected endpoints reject missing/wrong Bearer token
        assert client.get("/v1/auth/status").status_code == 401
        assert client.get("/v1/auth/status", headers={"Authorization": "Bearer wrong"}).status_code == 401

        # Auth status & Web QR login endpoints work with Bearer token
        st = client.get("/v1/auth/status", headers=auth)
        assert st.status_code == 200
        assert st.json()["userId"] == "u_owner"

        qr_start = client.post("/v1/auth/qr/start", headers=auth, json={"region": "feishu"})
        assert qr_start.status_code == 200
        assert qr_start.json()["qrImageDataUrl"].startswith("data:image/png;base64,")

        qr_st = client.get("/v1/auth/qr/status?sessionId=qr_test_1", headers=auth)
        assert qr_st.status_code == 200
        assert qr_st.json()["status"] == "success"

        # Send message with @mentions
        send_resp = client.post(
            "/v1/messages/send",
            headers=auth,
            json={
                "chatId": "c_1",
                "text": "Hi @Alice",
                "format": "markdown",
                "replyMode": "quote",
                "quoteId": "m_0",
                "mentions": [{"userId": "u_alice", "name": "Alice"}],
                "idempotencyKey": "idem_1",
            },
        )
        assert send_resp.status_code == 200
        assert send_resp.json() == {"delivered": True, "msgId": "sent_1"}
        assert backend.sent[0]["mentions"] == [{"userId": "u_alice", "name": "Alice"}]

        # Forward messages (merge-forward to targetUserId)
        fwd_resp = client.post(
            "/v1/messages/forward",
            headers=auth,
            json={
                "messageIds": ["m_10", "m_11"],
                "targetUserId": "u_charlie",
                "merge": True,
                "idempotencyKey": "idem_fwd_1",
            },
        )
        assert fwd_resp.status_code == 200
        assert fwd_resp.json() == {"delivered": True, "targetChatId": "dm_u_charlie", "msgIds": ["fwd_1"]}

        # List chat members & search directory
        mem_resp = client.get("/v1/chats/c_1/members?query=alice", headers=auth)
        assert mem_resp.status_code == 200
        assert mem_resp.json()["members"] == [{"userId": "u_alice", "name": "Alice", "isBot": False}]

        dir_resp = client.get("/v1/directory/search?query=Charlie", headers=auth)
        assert dir_resp.status_code == 200
        assert dir_resp.json()["results"][0]["id"] == "u_charlie"

        # Reactions, context, link, meta
        assert client.post("/v1/reactions/add", headers=auth, json={"msgId": "m_1", "emoji": "THINKING"}).status_code == 200
        assert client.post("/v1/reactions/remove", headers=auth, json={"msgId": "m_1", "emoji": "THINKING"}).status_code == 200
        assert backend.reactions == [("add", "m_1", "THINKING"), ("remove", "m_1", "THINKING")]

        ctx_resp = client.post("/v1/context/query", headers=auth, json={"chatId": "c_1", "limit": 10})
        assert ctx_resp.status_code == 200
        assert len(ctx_resp.json()["messages"]) == 1

        link_resp = client.get("/v1/messages/link?chatId=c_1&msgId=m_1", headers=auth)
        assert link_resp.status_code == 200
        assert "m_1" in link_resp.json()["url"]

        meta_resp = client.get("/v1/chats/c_1", headers=auth)
        assert meta_resp.status_code == 200
        assert meta_resp.json()["name"] == "Engineering"

        # WS events: publish before connect -> replayed; ack seq=1 -> only seq=2 replayed on reconnect
        hub.publish({"type": "message.received", "traceId": "t1"})
        hub.publish({"type": "message.received", "traceId": "t2"})

        with client.websocket_connect("/ws/events", headers=auth) as ws:
            ev1 = json.loads(ws.receive_text())
            ev2 = json.loads(ws.receive_text())
            assert ev1["seq"] == 1 and ev1["traceId"] == "t1"
            assert ev2["seq"] == 2 and ev2["traceId"] == "t2"
            ws.send_text(json.dumps({"type": "ack", "seq": 1}))

        # Give server loop a tick to process ack before reconnect
        with client.websocket_connect("/ws/events", headers=auth) as ws2:
            replayed = json.loads(ws2.receive_text())
            assert replayed["seq"] == 2 and replayed["traceId"] == "t2"
