"""Lightweight SQLite WAL store for gateway message cache, echo tracking, and idempotency."""

from __future__ import annotations

import json
import os
import sqlite3
import threading
import time
from pathlib import Path
from typing import Any


class GatewayStore:
    """Thread-safe local SQLite cache owned exclusively by `lark-gateway`."""

    def __init__(self, db_path: str | Path) -> None:
        self.db_path = str(db_path)
        if self.db_path != ":memory:":
            p = Path(self.db_path)
            p.parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.RLock()
        self._conn = sqlite3.connect(self.db_path, check_same_thread=False)
        self._conn.row_factory = sqlite3.Row
        with self._lock:
            self._conn.execute("PRAGMA journal_mode=WAL;")
            self._conn.execute("PRAGMA synchronous=NORMAL;")
            self._init_schema()
        if self.db_path != ":memory:":
            try:
                os.chmod(self.db_path, 0o600)
            except OSError:
                pass

    def _init_schema(self) -> None:
        self._conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS gateway_messages (
                chat_id TEXT NOT NULL,
                msg_id TEXT NOT NULL,
                anchor TEXT NOT NULL DEFAULT 'main',
                root_id TEXT NOT NULL DEFAULT '',
                parent_id TEXT NOT NULL DEFAULT '',
                position INTEGER NOT NULL DEFAULT 0,
                sender_id TEXT NOT NULL DEFAULT '',
                sender_name TEXT NOT NULL DEFAULT '',
                direction TEXT NOT NULL DEFAULT 'in',
                msg_type TEXT NOT NULL DEFAULT 'TEXT',
                content TEXT NOT NULL DEFAULT '',
                create_time_ms INTEGER NOT NULL DEFAULT 0,
                is_agent_sent INTEGER NOT NULL DEFAULT 0,
                PRIMARY KEY (chat_id, msg_id)
            );
            CREATE INDEX IF NOT EXISTS idx_gw_msg_chat_time
                ON gateway_messages (chat_id, create_time_ms DESC);
            CREATE INDEX IF NOT EXISTS idx_gw_msg_chat_pos
                ON gateway_messages (chat_id, position DESC);

            CREATE TABLE IF NOT EXISTS gateway_chats (
                chat_id TEXT PRIMARY KEY,
                name TEXT NOT NULL DEFAULT '',
                chat_type TEXT NOT NULL DEFAULT 'group',
                is_external INTEGER NOT NULL DEFAULT 0,
                is_self_chat INTEGER NOT NULL DEFAULT 0,
                updated_at_ms INTEGER NOT NULL DEFAULT 0
            );

            CREATE TABLE IF NOT EXISTS gateway_idempotency (
                idempotency_key TEXT PRIMARY KEY,
                kind TEXT NOT NULL,
                response_json TEXT NOT NULL,
                created_at_ms INTEGER NOT NULL
            );
            """
        )
        self._conn.commit()

    def close(self) -> None:
        with self._lock:
            self._conn.close()

    def save_message(
        self,
        *,
        chat_id: str,
        msg_id: str,
        anchor: str = "main",
        root_id: str = "",
        parent_id: str = "",
        position: int = 0,
        sender_id: str = "",
        sender_name: str = "",
        direction: str = "in",
        msg_type: str = "TEXT",
        content: str = "",
        create_time_ms: int | None = None,
        is_agent_sent: bool = False,
    ) -> bool:
        """Insert a message if unseen. Returns True if newly inserted, False if duplicate."""
        ts = int(create_time_ms if create_time_ms is not None else time.time() * 1000)
        with self._lock:
            cur = self._conn.execute(
                """
                INSERT OR IGNORE INTO gateway_messages (
                    chat_id, msg_id, anchor, root_id, parent_id, position,
                    sender_id, sender_name, direction, msg_type, content,
                    create_time_ms, is_agent_sent
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    str(chat_id),
                    str(msg_id),
                    anchor or "main",
                    root_id or "",
                    parent_id or "",
                    int(position or 0),
                    str(sender_id or ""),
                    sender_name or "",
                    direction or "in",
                    msg_type or "TEXT",
                    content or "",
                    ts,
                    1 if is_agent_sent else 0,
                ),
            )
            if cur.rowcount == 0 and (content or position):
                # Fill in position/content on echo of a pre-recorded agent-sent stub
                self._conn.execute(
                    """
                    UPDATE gateway_messages
                    SET position = CASE WHEN position = 0 THEN ? ELSE position END,
                        content = CASE WHEN content = '' OR content = '[转发的消息]' THEN ? ELSE content END
                    WHERE chat_id = ? AND msg_id = ?
                    """,
                    (int(position or 0), content or "", str(chat_id), str(msg_id)),
                )
            self._conn.commit()
            return cur.rowcount > 0

    def mark_agent_sent(
        self,
        chat_id: str,
        msg_id: str,
        *,
        anchor: str = "main",
        sender_id: str = "",
        content: str = "",
        msg_type: str = "TEXT",
    ) -> None:
        """Record an outbound message sent via the gateway so its WS echo is flagged."""
        with self._lock:
            now_ms = int(time.time() * 1000)
            self._conn.execute(
                """
                INSERT INTO gateway_messages (
                    chat_id, msg_id, anchor, sender_id, direction, msg_type,
                    content, create_time_ms, is_agent_sent
                ) VALUES (?, ?, ?, ?, 'out', ?, ?, ?, 1)
                ON CONFLICT(chat_id, msg_id) DO UPDATE SET is_agent_sent = 1
                """,
                (str(chat_id), str(msg_id), anchor or "main", str(sender_id), msg_type, content, now_ms),
            )
            self._conn.commit()

    def is_agent_sent(self, chat_id: str, msg_id: str) -> bool:
        with self._lock:
            row = self._conn.execute(
                "SELECT is_agent_sent FROM gateway_messages WHERE chat_id = ? AND msg_id = ?",
                (str(chat_id), str(msg_id)),
            ).fetchone()
            return bool(row and row["is_agent_sent"] == 1)

    def message_exists(self, chat_id: str, msg_id: str) -> bool:
        with self._lock:
            row = self._conn.execute(
                "SELECT 1 FROM gateway_messages WHERE chat_id = ? AND msg_id = ?",
                (str(chat_id), str(msg_id)),
            ).fetchone()
            return row is not None

    def upsert_chat(
        self,
        *,
        chat_id: str,
        name: str = "",
        chat_type: str = "group",
        is_external: bool = False,
        is_self_chat: bool = False,
    ) -> None:
        with self._lock:
            self._conn.execute(
                """
                INSERT INTO gateway_chats (chat_id, name, chat_type, is_external, is_self_chat, updated_at_ms)
                VALUES (?, ?, ?, ?, ?, ?)
                ON CONFLICT(chat_id) DO UPDATE SET
                    name = CASE WHEN excluded.name != '' THEN excluded.name ELSE gateway_chats.name END,
                    chat_type = excluded.chat_type,
                    is_external = excluded.is_external,
                    is_self_chat = excluded.is_self_chat,
                    updated_at_ms = excluded.updated_at_ms
                """,
                (
                    str(chat_id),
                    name or "",
                    chat_type,
                    1 if is_external else 0,
                    1 if is_self_chat else 0,
                    int(time.time() * 1000),
                ),
            )
            self._conn.commit()

    def get_chat(self, chat_id: str) -> dict[str, Any] | None:
        with self._lock:
            row = self._conn.execute(
                "SELECT * FROM gateway_chats WHERE chat_id = ?", (str(chat_id),)
            ).fetchone()
            if not row:
                return None
            return {
                "chatId": row["chat_id"],
                "name": row["name"] or row["chat_id"],
                "chatType": row["chat_type"],
                "exists": True,
                "isExternal": bool(row["is_external"]),
                "isSelfChat": bool(row["is_self_chat"]),
            }

    def query_context(
        self,
        *,
        chat_id: str,
        anchor: str | None = None,
        cursor: str | None = None,
        message_id: str | None = None,
        limit: int = 20,
    ) -> dict[str, Any]:
        limit = max(1, min(50, int(limit or 20)))
        with self._lock:
            if message_id:
                row = self._conn.execute(
                    "SELECT * FROM gateway_messages WHERE chat_id = ? AND msg_id = ?",
                    (str(chat_id), str(message_id)),
                ).fetchone()
                items = [self._row_to_context_item(row)] if row else []
                return {"messages": items, "complete": True}

            clauses = ["chat_id = ?"]
            params: list[Any] = [str(chat_id)]
            if anchor and anchor != "main":
                clauses.append("(anchor = ? OR msg_id = ? OR root_id = ?)")
                params.extend([anchor, anchor, anchor])
            if cursor:
                try:
                    before_ts = int(cursor)
                    clauses.append("create_time_ms < ?")
                    params.append(before_ts)
                except ValueError:
                    pass

            where_sql = " AND ".join(clauses)
            rows = self._conn.execute(
                f"""
                SELECT * FROM gateway_messages
                WHERE {where_sql}
                ORDER BY create_time_ms DESC, position DESC
                LIMIT ?
                """,
                (*params, limit + 1),
            ).fetchall()

            has_more = len(rows) > limit
            selected = list(reversed(rows[:limit]))
            items = [self._row_to_context_item(r) for r in selected]
            out: dict[str, Any] = {
                "messages": items,
                "complete": not has_more,
            }
            if has_more and selected:
                out["nextCursor"] = str(selected[0]["create_time_ms"])
            return out

    def catchup_range(self, chat_id: str, since_ms: int) -> tuple[int, set[int]]:
        """Return (max_position_before_since, set_of_positions_at_or_after_since)."""
        with self._lock:
            row = self._conn.execute(
                """
                SELECT COALESCE(MAX(position), 0) AS base_pos
                FROM gateway_messages
                WHERE chat_id = ? AND create_time_ms < ? AND position > 0
                """,
                (str(chat_id), int(since_ms)),
            ).fetchone()
            base_pos = int(row["base_pos"] or 0) if row else 0
            rows = self._conn.execute(
                """
                SELECT position FROM gateway_messages
                WHERE chat_id = ? AND create_time_ms >= ? AND position > 0
                """,
                (str(chat_id), int(since_ms)),
            ).fetchall()
            have = {int(r["position"]) for r in rows}
            return base_pos, have

    def latest_message_time_ms(self) -> int:
        with self._lock:
            row = self._conn.execute(
                "SELECT COALESCE(MAX(create_time_ms), 0) AS ts FROM gateway_messages"
            ).fetchone()
            return int(row["ts"] or 0) if row else 0

    def get_idempotent(self, key: str) -> dict[str, Any] | None:
        if not key:
            return None
        with self._lock:
            row = self._conn.execute(
                "SELECT response_json FROM gateway_idempotency WHERE idempotency_key = ?",
                (key,),
            ).fetchone()
            if not row:
                return None
            try:
                return json.loads(row["response_json"])
            except Exception:
                return None

    def set_idempotent(self, key: str, kind: str, response: dict[str, Any]) -> None:
        if not key:
            return
        with self._lock:
            self._conn.execute(
                """
                INSERT OR REPLACE INTO gateway_idempotency (
                    idempotency_key, kind, response_json, created_at_ms
                ) VALUES (?, ?, ?, ?)
                """,
                (key, kind, json.dumps(response, ensure_ascii=False), int(time.time() * 1000)),
            )
            self._conn.commit()

    @staticmethod
    def _row_to_context_item(row: sqlite3.Row) -> dict[str, Any]:
        item: dict[str, Any] = {
            "msgId": row["msg_id"],
            "senderId": row["sender_id"],
            "senderName": row["sender_name"] or row["sender_id"],
            "timestampMs": int(row["create_time_ms"] or 0),
            "text": row["content"] or "",
        }
        if row["root_id"]:
            item["rootId"] = row["root_id"]
        if row["parent_id"]:
            item["parentId"] = row["parent_id"]
        return item
