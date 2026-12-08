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


def _decode_at_property_user_id(prop: Any) -> str:
    """Decode `userId` from a Feishu RichText `AT` element property (dict or protobuf bytes)."""
    if isinstance(prop, dict):
        return str(prop.get("userId") or prop.get("user_id") or "").strip()
    if not isinstance(prop, (bytes, bytearray)) or not prop:
        return ""
    try:
        from larkx.proto import proto_pb2 as P  # type: ignore

        return str(P.AtProperty.FromString(bytes(prop)).userId or "").strip()
    except Exception:
        pass
    # Dependency-free fallback: decode protobuf field 1 (wire type 2 = length-delimited UTF-8 string)
    data = bytes(prop)
    idx = 0
    n = len(data)
    while idx < n:
        key = data[idx]
        idx += 1
        field_num = key >> 3
        wire_type = key & 0x07
        if wire_type == 2:
            # Read varint length
            length = 0
            shift = 0
            while idx < n:
                b = data[idx]
                idx += 1
                length |= (b & 0x7F) << shift
                if not (b & 0x80):
                    break
                shift += 7
            end = idx + length
            if end > n:
                break
            if field_num == 1:
                return data[idx:end].decode("utf-8", errors="ignore").strip()
            idx = end
        elif wire_type == 0:
            while idx < n and (data[idx] & 0x80):
                idx += 1
            idx += 1
        else:
            break
    return ""


def _decode_markdown_property(prop: Any) -> tuple[str, list[str]]:
    """Decode `(content, atUserIds)` from a Feishu RichText `MARKDOWN` (tag=49) element property."""
    if isinstance(prop, dict):
        content = str(prop.get("content") or "")
        raw_ids = prop.get("atUserIds") or prop.get("at_user_ids") or []
        at_ids = [str(x).strip() for x in raw_ids if str(x).strip()]
        return content, at_ids
    if not isinstance(prop, (bytes, bytearray)) or not prop:
        return "", []
    try:
        from larkx.proto.gateway import _lark_all  # type: ignore

        mp = _lark_all().entities.RichTextElement.MarkdownProperty.FromString(bytes(prop))
        return str(mp.content or ""), [str(uid) for uid in mp.atUserIds if uid]
    except Exception:
        pass
    # Dependency-free fallback: decode field 1 (content, UTF-8 string)
    return _decode_at_property_user_id(prop), []


def extract_markdown_content(content_data: dict[str, Any] | None) -> str:
    """Extract markdown body from `tag=49` (`MARKDOWN`) RichText elements (used by Feishu Markdown posts)."""
    if not isinstance(content_data, dict):
        return ""
    rich_text = content_data.get("richText")
    if not isinstance(rich_text, dict):
        return ""
    elements = rich_text.get("elements")
    if not isinstance(elements, dict):
        return ""
    dictionary = elements.get("dictionary")
    if not isinstance(dictionary, dict):
        return ""
    parts: list[str] = []
    for elem in dictionary.values():
        if not isinstance(elem, dict):
            continue
        if elem.get("tag") in (49, "49", "MARKDOWN"):
            md_text, _ = _decode_markdown_property(elem.get("property"))
            if md_text.strip():
                parts.append(md_text.strip())
    return "\n".join(parts).strip()


def extract_mentioned_user_ids(content_data: dict[str, Any] | None) -> list[str]:
    """Extract explicitly @-mentioned userIds from decoded Feishu RichText content (AT & MARKDOWN)."""
    if not isinstance(content_data, dict):
        return []
    rich_text = content_data.get("richText")
    if not isinstance(rich_text, dict):
        return []
    elements = rich_text.get("elements")
    if not isinstance(elements, dict):
        return []
    dictionary = elements.get("dictionary")
    if not isinstance(dictionary, dict):
        return []
    user_ids: list[str] = []
    for elem in dictionary.values():
        if not isinstance(elem, dict):
            continue
        tag = elem.get("tag")
        if tag in (5, "5", "AT"):
            uid = _decode_at_property_user_id(elem.get("property"))
            if uid and uid.lower() != "all" and uid not in user_ids:
                user_ids.append(uid)
        elif tag in (49, "49", "MARKDOWN"):
            _, md_uids = _decode_markdown_property(elem.get("property"))
            for uid in md_uids:
                if uid and uid.lower() != "all" and uid not in user_ids:
                    user_ids.append(uid)
    return user_ids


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
    mentioned_user_ids = extract_mentioned_user_ids(content_data)
    is_at_me = bool(raw.get("at_me")) or bool(
        owner_user_id and str(owner_user_id) in mentioned_user_ids
    )
    ts_ms = normalize_timestamp_ms(raw.get("create_time"))

    raw_content = str(raw.get("content") or "")
    if raw_content.strip() in ("", "[富文本]") and content_data:
        md_fallback = extract_markdown_content(content_data)
        if md_fallback:
            title = str(content_data.get("title") or "").strip()
            raw_content = f"[富文本] {title}\n{md_fallback}".strip() if title else f"[富文本] {md_fallback}"

    msg_obj: dict[str, Any] = {
        "msgId": msg_id,
        "chatId": chat_id,
        "chatType": chat_type,
        "scope": scope,
        "anchor": anchor,
        "msgType": msg_type_name,
        "content": raw_content,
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
            "atMe": is_at_me,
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
