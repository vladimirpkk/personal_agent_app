"""Normalize raw Lark/Feishu transport messages into framework `GatewayEvent` payloads."""

from __future__ import annotations

import time
import uuid
from typing import Any


def normalize_timestamp_ms(raw_ts: Any) -> int:
    """Convert Feishu seconds or milliseconds timestamp into integer epoch ms."""
    if raw_ts is None:
        return int(time.time() * 1000)
    try:
        val = int(float(raw_ts))
    except (TypeError, ValueError):
        return int(time.time() * 1000)
    if val <= 0:
        return int(time.time() * 1000)
    # Seconds (< 1e11) vs milliseconds
    return val * 1000 if val < 100_000_000_000 else val


def extract_attachments(msg_type: int, content_data: dict[str, Any] | None) -> list[dict[str, Any]]:
    """Extract normalized attachment references from decoded Feishu message content."""
    if not content_data:
        return []

    if msg_type == 5:  # IMAGE
        v2 = content_data.get("imageV2") or {}
        key = v2.get("imageKey")
        if not key:
            img = content_data.get("image") or {}
            origin = img.get("origin") or {}
            key = origin.get("key") or img.get("key") or img.get("imageKey") or ""
        return [{"kind": "image", "resourceKey": str(key)}] if key else []

    if msg_type == 3:  # FILE
        key = content_data.get("key") or ""
        if not key:
            return []
        att: dict[str, Any] = {"kind": "file", "resourceKey": str(key)}
        if content_data.get("name"):
            att["name"] = str(content_data["name"])
        if content_data.get("mime"):
            att["mime"] = str(content_data["mime"])
        return [att]

    if msg_type == 7:  # AUDIO
        key = content_data.get("key") or ""
        return [{"kind": "audio", "resourceKey": str(key)}] if key else []

    if msg_type == 15:  # MEDIA / VIDEO
        key = content_data.get("key") or ""
        if not key:
            return []
        att = {"kind": "media", "resourceKey": str(key)}
        if content_data.get("name"):
            att["name"] = str(content_data["name"])
        return [att]

    if msg_type == 10:  # STICKER
        key = content_data.get("key") or content_data.get("stickerId") or ""
        return [{"kind": "sticker", "resourceKey": str(key)}] if key else []

    return []


def resolve_chat_type(raw_chat_type: Any, *, is_self_chat: bool, is_thread_chat: bool) -> str:
    if is_self_chat:
        return "self"
    try:
        ct = int(raw_chat_type)
    except (TypeError, ValueError):
        ct = 0
    if ct == 1:
        return "p2p"
    if ct == 3 or is_thread_chat:
        return "topic_group"
    return "group"


def normalize_inbound_message(
    raw: dict[str, Any],
    *,
    seq: int,
    account_id: str,
    owner_user_id: str,
    sender_name: str = "",
    chat_name: str = "",
    is_self_chat: bool = False,
    is_thread_chat: bool = False,
    is_external_chat: bool = False,
    is_external_sender: bool = False,
    is_bot: bool = False,
    is_gateway_echo: bool = False,
    source: str = "live",
) -> dict[str, Any]:
    """Build a strict framework `InboundMessageEvent` dict from a `larkx` message dict."""
    msg_id = str(raw.get("msg_id") or "")
    chat_id = str(raw.get("chat_id") or "")
    from_id = str(raw.get("from_id") or "")
    is_self_account = bool(owner_user_id and from_id == str(owner_user_id))
    chat_type = resolve_chat_type(
        raw.get("chat_type", 0),
        is_self_chat=is_self_chat,
        is_thread_chat=is_thread_chat,
    )
    scope = "topic" if raw.get("scope") == "topic" else "chat"
    anchor = str(raw.get("anchor") or "").strip() or "main"
    msg_type_num = int(raw.get("msg_type") or 0)
    msg_type_name = str(raw.get("msg_type_name") or "UNKNOWN").lower()
    content_data = raw.get("content_data") if isinstance(raw.get("content_data"), dict) else None
    attachments = extract_attachments(msg_type_num, content_data)
    ts_ms = normalize_timestamp_ms(raw.get("create_time"))

    msg_obj: dict[str, Any] = {
        "msgId": msg_id,
        "chatId": chat_id,
        "chatType": chat_type,
        "scope": scope,
        "anchor": anchor,
        "msgType": msg_type_name,
        "content": str(raw.get("content") or ""),
    }
    if raw.get("root_id"):
        msg_obj["rootId"] = str(raw["root_id"])
    if raw.get("parent_id"):
        msg_obj["parentId"] = str(raw["parent_id"])
    if raw.get("position") is not None:
        try:
            msg_obj["position"] = int(raw["position"])
        except (TypeError, ValueError):
            pass
    if attachments:
        msg_obj["attachments"] = attachments

    return {
        "type": "message.received",
        "seq": seq,
        "traceId": f"tr_lark_{uuid.uuid4().hex[:12]}",
        "source": "catchup" if source == "catchup" else "live",
        "accountId": account_id,
        "eventTimeMs": ts_ms,
        "message": msg_obj,
        "sender": {
            "id": from_id,
            "name": sender_name or from_id,
            "isSelfAccount": is_self_account,
            "isBot": bool(is_bot),
            "isExternal": bool(is_external_sender or is_external_chat),
        },
        "conversation": {
            "name": chat_name or chat_id,
            "isExternal": bool(is_external_chat),
            "isSelfChat": bool(is_self_chat),
        },
        "flags": {
            "atMe": bool(raw.get("at_me")),
            "isGatewayEcho": bool(is_gateway_echo),
        },
    }


def build_owner_activity_event(
    *,
    seq: int,
    account_id: str,
    chat_id: str,
    anchor: str = "main",
    msg_id: str | None = None,
    content: str | None = None,
) -> dict[str, Any]:
    ev: dict[str, Any] = {
        "type": "owner.activity",
        "seq": seq,
        "traceId": f"tr_owner_{uuid.uuid4().hex[:12]}",
        "accountId": account_id,
        "eventTimeMs": int(time.time() * 1000),
        "chatId": str(chat_id),
        "anchor": anchor or "main",
    }
    if msg_id:
        ev["msgId"] = str(msg_id)
    if content is not None:
        ev["content"] = content
    return ev
