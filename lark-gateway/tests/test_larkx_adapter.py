import asyncio
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest
from larkx.proto import compose

from lark_gateway.backend import LarkxTransportBackend
from lark_gateway.hub import GatewayEventHub
from lark_gateway.store import GatewayStore


class MockLarkClient:
    def __init__(self) -> None:
        self.send_calls: list[dict[str, Any]] = []
        self.forward_calls: list[dict[str, Any]] = []
        self.api_calls: list[tuple[str, dict[str, Any]]] = []
        self.search_calls: list[str] = []
        self.created_dm_for: list[str] = []

    def send(self, chat_id: str, **kwargs: Any) -> str:
        self.send_calls.append({"chat_id": chat_id, **kwargs})
        return f"lark_msg_{len(self.send_calls)}"

    def forward(self, msg_ids: list[str], chat_id: str, merge: bool = False) -> list[str]:
        self.forward_calls.append({"msg_ids": msg_ids, "chat_id": chat_id, "merge": merge})
        return [f"lark_fwd_{len(self.forward_calls)}"]

    def create_chat(self, user_id: str) -> str:
        self.created_dm_for.append(user_id)
        return f"chat_dm_{user_id}"

    def get_user_name(self, user_id: str, chat_id: str) -> str:
        return {"u_alice": "Alice", "u_owner": "Owner"}.get(str(user_id), str(user_id))

    def get_group_name(self, chat_id: str) -> str:
        return "Team Chat"

    def get_chat_info(self, chat_id: str) -> dict[str, Any]:
        return {
            "id": chat_id,
            "name": "Team Chat",
            "type": 2,
            "memberCount": 5,
            "isCrossTenant": False,
            "chatMode": 1,
        }

    def is_thread_chat(self, chat_id: str) -> bool:
        return False

    def is_bot(self, user_id: str) -> bool:
        return False

    def search(self, query: str) -> list[dict[str, Any]]:
        self.search_calls.append(query)
        return [
            {"type": "user", "id": "u_charlie", "title": "<em>Charlie</em> Lin", "summary": "<em>Core</em> Eng"},
            {"type": "group", "id": "c_ops", "title": "<em>Ops</em> Alert", "summary": "20 members"},
        ]

    def api(self, req_type: str, data: dict[str, Any]) -> dict[str, Any]:
        self.api_calls.append((req_type, data))
        if req_type == "chats.PullChatChattersRequest":
            return {
                "chatters": {
                    "u_alice": {"id": "u_alice", "name": "Alice Real", "type": 1},
                    "u_bot1": {"id": "u_bot1", "name": "AlertBot", "type": 2},
                },
                "groupNicknames": {"u_alice": "Alice (Group)"},
                "nextCursor": 0,
                "nextOffset": "",
            }
        return {}

    def feed_chats(self, since: float) -> list[str]:
        return ["c_team"]

    def last_positions(self, chats: list[str]) -> dict[str, int]:
        return {"c_team": 12}

    def pull_history(self, chat_id: str, positions: list[int]) -> list[dict[str, Any]]:
        return [
            {
                "msg_id": f"missed_{p}",
                "chat_id": chat_id,
                "chat_type": 2,
                "scope": "chat",
                "anchor": "",
                "position": p,
                "msg_type": 4,
                "msg_type_name": "TEXT",
                "from_id": "u_alice",
                "at_me": False,
                "create_time": 1700000100 + p,
                "content": f"catchup msg {p}",
            }
            for p in positions[-2:]
        ]

    def close(self) -> None:
        pass


def test_real_larkx_compose_mentions_protobuf():
    """Verify real `larkx.proto.compose.message_request` produces real Feishu AT tags."""
    req_plain = compose.message_request(
        "c_team",
        text="Hi @Alice please check",
        mentions=[{"user_id": "70001", "name": "Alice"}],
    )
    assert list(req_plain.content.richText.atIds)
    assert "@Alice" in req_plain.content.richText.innerText

    req_md = compose.message_request(
        "c_team",
        markdown="**Update** for @Alice\n- item 1",
        mentions=[{"user_id": "70001", "name": "Alice"}],
    )
    assert list(req_md.content.richText.atIds)
    assert "@Alice" in req_md.content.richText.innerText


def test_larkx_backend_mentions_forward_members_search_echo_and_catchup(tmp_path: Path):
    async def _run() -> None:
        store = GatewayStore(tmp_path / "gw.db")
        hub = GatewayEventHub()
        fake_auth = SimpleNamespace(
            cookies={"session": "ok"},
            user_id="u_owner",
            region=SimpleNamespace(name="feishu", locale="zh_CN"),
            transient_error=False,
        )
        mock_client = MockLarkClient()
        backend = LarkxTransportBackend(
            account_id="acc1",
            credentials_path=tmp_path / "cred.json",
            store=store,
            hub=hub,
            auth_factory=lambda _p: fake_auth,
            client_factory=lambda _a: mock_client,
        )
        backend.SELF_ECHO_WAIT = 0.01
        backend._auth = fake_auth
        backend._client = mock_client
        backend._state = "running"

        # 1. Send with @mention + idempotency
        res1 = await backend.send_message(
            {
                "chatId": "c_team",
                "text": "Hey @Alice look here",
                "format": "markdown",
                "replyMode": "quote",
                "quoteId": "m_orig",
                "mentions": [{"userId": "u_alice"}],  # name auto-resolved via get_user_name!
                "idempotencyKey": "k_send_1",
            }
        )
        assert res1 == {"delivered": True, "msgId": "lark_msg_1"}
        assert mock_client.send_calls[0]["mentions"] == [{"user_id": "u_alice", "name": "Alice"}]

        # Duplicate idempotencyKey returns cached result without re-sending
        res1_dup = await backend.send_message(
            {
                "chatId": "c_team",
                "text": "Hey @Alice look here",
                "idempotencyKey": "k_send_1",
            }
        )
        assert res1_dup == res1
        assert len(mock_client.send_calls) == 1

        # 2. Echo of our own sent message is flagged with isGatewayEcho=True
        await backend.handle_raw_message(
            {
                "msg_id": "lark_msg_1",
                "chat_id": "c_team",
                "chat_type": 2,
                "scope": "chat",
                "anchor": "",
                "position": 10,
                "msg_type": 2,
                "msg_type_name": "POST",
                "from_id": "u_owner",
                "content": "Hey @Alice look here",
                "create_time": 1700000050,
            }
        )
        echo_events = hub.pending_events()
        assert len(echo_events) == 1
        assert echo_events[0]["flags"]["isGatewayEcho"] is True

        # 3. Forward messages (merge-forward to targetUserId -> resolves DM via create_chat)
        fwd = await backend.forward_messages(
            {
                "messageIds": ["m_1", "m_2"],
                "targetUserId": "u_charlie",
                "merge": True,
                "idempotencyKey": "k_fwd_1",
            }
        )
        assert fwd == {"delivered": True, "targetChatId": "chat_dm_u_charlie", "msgIds": ["lark_fwd_1"]}
        assert mock_client.created_dm_for == ["u_charlie"]
        assert mock_client.forward_calls[0] == {
            "msg_ids": ["m_1", "m_2"],
            "chat_id": "chat_dm_u_charlie",
            "merge": True,
        }
        assert store.is_agent_sent("chat_dm_u_charlie", "lark_fwd_1") is True

        # 4. List chat members resolves group nicknames & filters
        members = await backend.list_chat_members("c_team", query="alice")
        assert members == [{"userId": "u_alice", "name": "Alice (Group)", "isBot": False}]

        all_members = await backend.list_chat_members("c_team")
        assert len(all_members) == 2
        assert any(m["userId"] == "u_bot1" and m["isBot"] is True for m in all_members)

        # 5. Directory search strips HTML highlight tags
        found = await backend.search_directory("Charlie")
        assert found == [
            {"kind": "user", "id": "u_charlie", "name": "Charlie Lin", "summary": "Core Eng"},
            {"kind": "group", "id": "c_ops", "name": "Ops Alert", "summary": "20 members"},
        ]

        # 6. Catchup pulls missing positions & publishes with source="catchup"
        recovered = await backend._run_catchup(1700000000.0)
        assert recovered == 2
        catchup_events = [e for e in hub.pending_events() if e.get("source") == "catchup"]
        assert len(catchup_events) == 2

        store.close()

    asyncio.run(_run())
