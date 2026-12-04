from lark_gateway.normalizer import (
    extract_attachments,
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
