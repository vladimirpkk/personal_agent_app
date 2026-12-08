from lark_gateway.normalizer import (
    extract_attachments,
    extract_markdown_content,
    extract_mentioned_user_ids,
    normalize_inbound_message,
    normalize_timestamp_ms,
)


def test_normalize_timestamp_ms():
    assert normalize_timestamp_ms(1700000000) == 1700000000000
    assert normalize_timestamp_ms(1700000000123) == 1700000000123
    assert normalize_timestamp_ms("1700000000") == 1700000000000


def test_normalize_group_mention_and_self_chat():
    raw_group = {
        "msg_id": "m_1",
        "chat_id": "c_group",
        "chat_type": 2,
        "scope": "topic",
        "anchor": "root_9",
        "root_id": "root_9",
        "parent_id": "m_0",
        "position": 42,
        "msg_type": 4,
        "msg_type_name": "TEXT",
        "from_id": "u_bob",
        "at_me": True,
        "create_time": 1700000001,
        "content": "@me hello",
        "content_data": {},
    }
    ev = normalize_inbound_message(
        raw_group,
        seq=7,
        account_id="acc1",
        owner_user_id="u_owner",
        sender_name="Bob",
        chat_name="Dev Group",
        is_self_chat=False,
        is_thread_chat=True,
        is_external_chat=True,
        is_bot=False,
        is_gateway_echo=False,
    )
    assert ev["type"] == "message.received"
    assert ev["seq"] == 7
    assert ev["message"]["chatType"] == "topic_group"
    assert ev["message"]["scope"] == "topic"
    assert ev["message"]["anchor"] == "root_9"
    assert ev["message"]["position"] == 42
    assert ev["sender"]["id"] == "u_bob"
    assert ev["sender"]["isSelfAccount"] is False
    assert ev["sender"]["isExternal"] is True
    assert ev["conversation"]["isExternal"] is True
    assert ev["flags"] == {"atMe": True, "isGatewayEcho": False}

    raw_self = {
        "msg_id": "m_2",
        "chat_id": "c_self",
        "chat_type": 1,
        "scope": "chat",
        "anchor": "",
        "msg_type": 4,
        "msg_type_name": "TEXT",
        "from_id": "u_owner",
        "at_me": False,
        "create_time": 1700000002,
        "content": "note to self",
    }
    ev_self = normalize_inbound_message(
        raw_self,
        seq=8,
        account_id="acc1",
        owner_user_id="u_owner",
        sender_name="Owner",
        chat_name="Self",
        is_self_chat=True,
        is_gateway_echo=True,
    )
    assert ev_self["message"]["chatType"] == "self"
    assert ev_self["message"]["anchor"] == "main"
    assert ev_self["sender"]["isSelfAccount"] is True
    assert ev_self["conversation"]["isSelfChat"] is True
    assert ev_self["flags"]["isGatewayEcho"] is True


def test_extract_attachments():
    img = extract_attachments(5, {"imageV2": {"imageKey": "img_v2_key"}})
    assert img == [{"kind": "image", "resourceKey": "img_v2_key"}]

    file_att = extract_attachments(3, {"key": "file_k1", "name": "spec.pdf", "mime": "application/pdf"})
    assert file_att == [
        {"kind": "file", "resourceKey": "file_k1", "name": "spec.pdf", "mime": "application/pdf"}
    ]


def _encode_at_prop(user_id: str, label: str = "@User") -> bytes:
    uid_b = user_id.encode("utf-8")
    lbl_b = label.encode("utf-8")
    return bytes([0x0A, len(uid_b)]) + uid_b + bytes([0x12, len(lbl_b)]) + lbl_b


def test_self_mention_detected_from_richtext_even_when_push_at_me_false():
    owner_id = "u_owner_12345"
    content_data = {
        "richText": {
            "elementIds": ["1"],
            "elements": {
                "dictionary": {
                    "1": {"tag": 5, "property": _encode_at_prop(owner_id, "@Owner")},
                    "2": {"tag": 5, "property": _encode_at_prop("all", "@All")},
                }
            },
        }
    }
    assert extract_mentioned_user_ids(content_data) == [owner_id]

    ev_self_at = normalize_inbound_message(
        {
            "msg_id": "m_self_at",
            "chat_id": "c_rd",
            "chat_type": 2,
            "scope": "topic",
            "anchor": "root_1",
            "msg_type": 4,
            "msg_type_name": "TEXT",
            "from_id": owner_id,
            "at_me": False,
            "create_time": 1700000010,
            "content": "@Owner 继续改一下",
            "content_data": content_data,
        },
        seq=9,
        account_id="acc1",
        owner_user_id=owner_id,
    )
    assert ev_self_at["sender"]["isSelfAccount"] is True
    assert ev_self_at["flags"]["atMe"] is True

    # Mentioning another user or @all must NOT set atMe=True
    other_data = {
        "richText": {
            "elementIds": ["1", "2"],
            "elements": {
                "dictionary": {
                    "1": {"tag": 5, "property": _encode_at_prop("u_other", "@Other")},
                    "2": {"tag": 5, "property": _encode_at_prop("all", "@All")},
                }
            },
        }
    }
    ev_other_at = normalize_inbound_message(
        {
            "msg_id": "m_other_at",
            "chat_id": "c_rd",
            "chat_type": 2,
            "scope": "topic",
            "anchor": "root_1",
            "msg_type": 4,
            "msg_type_name": "TEXT",
            "from_id": owner_id,
            "at_me": False,
            "create_time": 1700000011,
            "content": "@Other @All 请看下",
            "content_data": other_data,
        },
        seq=10,
        account_id="acc1",
        owner_user_id=owner_id,
    )
    assert ev_other_at["flags"]["atMe"] is False


def test_markdown_tag49_post_content_is_decoded_and_at_users_extracted():
    md_text = "@Owner **结论：暂不同意。**\n- 请补齐回归验证"
    md_bytes = md_text.encode("utf-8")
    # Encode protobuf field 1 (string) with varint length
    prop = bytes([0x0A, len(md_bytes)]) + md_bytes
    content_data = {
        "title": "",
        "richText": {
            "elementIds": ["1"],
            "elements": {
                "dictionary": {
                    "1": {"tag": 49, "property": prop},
                }
            },
        },
    }
    assert extract_markdown_content(content_data) == md_text

    ev = normalize_inbound_message(
        {
            "msg_id": "m_md49",
            "chat_id": "c_rd",
            "chat_type": 2,
            "scope": "topic",
            "anchor": "root_1",
            "msg_type": 2,
            "msg_type_name": "POST",
            "from_id": "u_rev",
            "at_me": False,
            "create_time": 1700000012,
            "content": "[富文本]",
            "content_data": content_data,
        },
        seq=11,
        account_id="acc1",
        owner_user_id="u_owner_12345",
    )
    assert "结论：暂不同意" in ev["message"]["content"]
    assert "请补齐回归验证" in ev["message"]["content"]
