"""Thin transport backend wrapping ONLY `larkx.auth.LarkAuth` and `larkx.client.LarkClient`.

Zero Agent, Wiki, Memory, Plugin, or Web logic from LarkAgentX is loaded or started here.
"""

from __future__ import annotations

import asyncio
import base64
import io
import os
import re
import time
import uuid
from pathlib import Path
from typing import Any, Callable

from loguru import logger

from .hub import GatewayEventHub
from .normalizer import normalize_inbound_message, normalize_timestamp_ms
from .store import GatewayStore

_HIGHLIGHT_TAG_RE = re.compile(r"</?(?:em|b|mark|span)[^>]*>", re.IGNORECASE)


def strip_highlight(text: str) -> str:
    return _HIGHLIGHT_TAG_RE.sub("", text or "").strip()


def resolve_credentials_path(data_dir: Path, account_id: str) -> Path:
    safe = re.sub(r"[^a-zA-Z0-9_.-]+", "_", account_id or "default")
    return data_dir / f"{safe}.credentials.json"


def _chmod_secret(path: Path) -> None:
    try:
        if path.exists():
            os.chmod(path, 0o600)
    except OSError:
        pass


def run_cookie_import(cred_path: Path, cookie_str: str, *, region: str = "feishu") -> str:
    from larkx.auth import LarkAuth
    from larkx.region import get_region

    cred_path.parent.mkdir(parents=True, exist_ok=True)
    auth = LarkAuth(path=cred_path)
    msg = auth.import_cookie_string(cookie_str, region=get_region(region))
    _chmod_secret(cred_path)
    return msg


def run_qr_login(cred_path: Path, *, region: str = "feishu", timeout: int = 180) -> str:
    import qrcode
    from larkx.auth import QR_STATUS_NAMES, LarkAuth, QrLogin
    from larkx.region import get_region

    cred_path.parent.mkdir(parents=True, exist_ok=True)
    reg = get_region(region)
    qr = QrLogin(region=reg)
    code = qrcode.QRCode(border=1)
    code.add_data(qr.qr_content)
    code.make(fit=True)
    print(f"Scan with {reg.label} app to sign in ({cred_path}):")
    code.print_ascii(invert=True)

    def _on_status(status: Any, _step: Any) -> None:
        label = QR_STATUS_NAMES.get(status, str(status))
        print(f"QR login status: {label}", flush=True)

    ok, _data = qr.wait(timeout=timeout, on_status=_on_status)
    if not ok:
        raise RuntimeError("QR login cancelled, failed, or timed out")
    auth = LarkAuth(path=cred_path)
    msg = qr.finish(auth)
    _chmod_secret(cred_path)
    return msg


class LarkxTransportBackend:
    """Pure Feishu/Lark ingress + egress transport built on `larkx` `LarkAuth` + `LarkClient`."""

    CLOSED_WAIT = 2.0
    ERROR_WAIT = 10.0
    CATCHUP_EVERY = 900.0
    CATCHUP_SLACK = 300.0
    CATCHUP_PER_CHAT = 100
    CATCHUP_MAX = 300
    SELF_ECHO_WAIT = 0.8

    def __init__(
        self,
        *,
        account_id: str,
        credentials_path: Path,
        store: GatewayStore,
        hub: GatewayEventHub,
        region: str = "feishu",
        catchup_enabled: bool = True,
        client_factory: Callable[[Any], Any] | None = None,
        auth_factory: Callable[[Path], Any] | None = None,
    ) -> None:
        self.account_id = account_id
        self.credentials_path = Path(credentials_path)
        self.store = store
        self.hub = hub
        self.region = region
        self.catchup_enabled = catchup_enabled
        self._client_factory = client_factory
        self._auth_factory = auth_factory

        self._state = "idle"
        self._error = ""
        self._auth: Any = None
        self._client: Any = None
        self._ws_task: asyncio.Task[None] | None = None
        self._catchup_task: asyncio.Task[None] | None = None
        self._catchup_from: float | None = None
        self._stopping = False

        # Lightweight in-memory metadata caches
        self._user_names: dict[tuple[str, str], str] = {}
        self._chat_meta_cache: dict[str, dict[str, Any]] = {}
        self._topic_display_cache: dict[str, bool] = {}
        self._dm_chat_by_user: dict[str, str] = {}
        self._qr_sessions: dict[str, dict[str, Any]] = {}
        self._qr_tasks: dict[str, asyncio.Task[None]] = {}

    @property
    def state(self) -> str:
        return self._state

    @property
    def owner_user_id(self) -> str:
        return str(getattr(self._auth, "user_id", "") or "")

    def _load_auth(self) -> Any:
        if self._auth is not None:
            return self._auth
        if self._auth_factory is not None:
            self._auth = self._auth_factory(self.credentials_path)
        else:
            from larkx.auth import LarkAuth

            self._auth = LarkAuth(path=self.credentials_path)
        return self._auth

    def auth_status(self) -> dict[str, Any]:
        auth = self._load_auth()
        has_creds = bool(getattr(auth, "cookies", None))
        region_obj = getattr(auth, "region", None)
        region_name = getattr(region_obj, "name", self.region)
        out: dict[str, Any] = {
            "authenticated": has_creds and self._state != "login_required",
            "accountId": self.account_id,
            "userId": str(getattr(auth, "user_id", "") or ""),
            "region": region_name,
            "state": self._state,
        }
        if self._error:
            out["error"] = self._error
        return out

    async def start_qr_login(self, *, region: str | None = None) -> dict[str, Any]:
        """Initialize a Feishu/Lark QR login flow and return a PNG data URL for Web Console display."""
        import qrcode
        from larkx.auth import QR_STATUS_NAMES, LarkAuth, QrLogin
        from larkx.region import get_region

        target_region = region or self.region
        reg = get_region(target_region)
        qr = await asyncio.to_thread(QrLogin, reg)

        img = qrcode.make(qr.qr_content)
        buf = io.BytesIO()
        img.save(buf, format="PNG")
        b64 = base64.b64encode(buf.getvalue()).decode("ascii")

        session_id = f"qr_{uuid.uuid4().hex[:12]}"
        state_entry: dict[str, Any] = {
            "sessionId": session_id,
            "region": reg.name,
            "status": "waiting",
            "statusLabel": QR_STATUS_NAMES.get(1, "等待扫码"),
            "qrImageDataUrl": f"data:image/png;base64,{b64}",
            "createdAtMs": int(time.time() * 1000),
            "userId": "",
            "error": "",
        }
        self._qr_sessions[session_id] = state_entry

        def _on_status(code: Any, _step: Any) -> None:
            status_map = {
                0: "success",
                1: "waiting",
                2: "scanned",
                3: "cancelled",
                4: "error",
                5: "expired",
            }
            state_entry["status"] = status_map.get(code, "waiting")
            state_entry["statusLabel"] = QR_STATUS_NAMES.get(code, str(code))

        async def _poll_and_connect() -> None:
            try:
                ok, _data = await asyncio.to_thread(qr.wait, 180, 2, _on_status)
                if not ok:
                    if state_entry["status"] in ("waiting", "scanned"):
                        state_entry["status"] = "expired"
                        state_entry["statusLabel"] = "二维码已过期，请重新生成"
                    return
                self.credentials_path.parent.mkdir(parents=True, exist_ok=True)
                auth = LarkAuth(path=self.credentials_path)
                await asyncio.to_thread(qr.finish, auth)
                _chmod_secret(self.credentials_path)
                self._auth = auth
                state_entry["userId"] = str(getattr(auth, "user_id", "") or "")
                state_entry["status"] = "success"
                state_entry["statusLabel"] = "登录成功，正在连接飞书长连..."
                # Hot-restart live WS listener immediately with fresh credentials
                await self.stop()
                await self.start()
                state_entry["statusLabel"] = f"登录成功并已连接 (userId={state_entry['userId']})"
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                state_entry["status"] = "error"
                state_entry["error"] = str(exc)
                state_entry["statusLabel"] = f"登录失败: {exc}"
                logger.error(f"Web QR login failed: {exc}")

        task = asyncio.create_task(_poll_and_connect())
        self._qr_tasks[session_id] = task
        return {
            "sessionId": session_id,
            "region": reg.name,
            "status": state_entry["status"],
            "statusLabel": state_entry["statusLabel"],
            "qrImageDataUrl": state_entry["qrImageDataUrl"],
        }

    def get_qr_status(self, session_id: str) -> dict[str, Any] | None:
        entry = self._qr_sessions.get(session_id)
        if not entry:
            return None
        return {
            "sessionId": entry["sessionId"],
            "region": entry["region"],
            "status": entry["status"],
            "statusLabel": entry["statusLabel"],
            "userId": entry["userId"],
            "error": entry["error"],
            "gatewayState": self._state,
        }

    async def import_cookie(self, cookie_str: str, *, region: str | None = None) -> dict[str, Any]:
        target_region = region or self.region
        msg = await asyncio.to_thread(run_cookie_import, self.credentials_path, cookie_str, region=target_region)
        self._auth = None
        await self.stop()
        await self.start()
        return {"ok": True, "message": msg, "authStatus": self.auth_status()}

    async def start(self) -> None:
        self._stopping = False
        self._state = "starting"
        self._error = ""

        auth = self._load_auth()
        if not getattr(auth, "cookies", None):
            self._state = "login_required"
            self._error = "No credentials found; run `lark-gateway login` first."
            logger.warning(self._error)
            return

        try:
            self._client = await asyncio.to_thread(self._create_client, auth)
        except Exception as exc:
            self._state = "login_required" if exc.__class__.__name__ == "AuthExpired" else "error"
            self._error = str(exc)
            logger.error(f"Failed to initialize LarkClient: {exc}")
            return

        if not self.owner_user_id:
            self._state = "login_required"
            self._error = "Unable to resolve owner user_id; refusing to start listener to avoid echo loops."
            logger.error(self._error)
            return

        latest_ms = self.store.latest_message_time_ms()
        if latest_ms > 0:
            self._catchup_from = max(latest_ms / 1000.0, time.time() - 86400.0)

        self._ws_task = asyncio.create_task(self._ws_loop())
        if self.catchup_enabled:
            self._catchup_task = asyncio.create_task(self._catchup_loop())

    async def stop(self) -> None:
        self._stopping = True
        for task in (self._ws_task, self._catchup_task):
            if task and not task.done():
                task.cancel()
                try:
                    await task
                except asyncio.CancelledError:
                    pass
        self._ws_task = None
        self._catchup_task = None
        if self._client is not None:
            try:
                self._client.close()
            except Exception:
                pass
            self._client = None
        self._state = "stopped"

    def _create_client(self, auth: Any) -> Any:
        if self._client_factory is not None:
            return self._client_factory(auth)
        from larkx.client import LarkClient

        return LarkClient(auth)

    def _require_client(self) -> Any:
        if self._client is None:
            raise RuntimeError(f"lark_client_unavailable:{self._state}:{self._error or 'not_connected'}")
        return self._client

    # -------------------- Inbound WS + Catchup --------------------

    async def _ws_loop(self) -> None:
        down_at: float | None = None
        while not self._stopping:
            self._state = "reconnecting" if down_at is not None else "connecting"

            def _on_connected() -> None:
                self._state = "running"
                self._error = ""
                if down_at is not None and self._catchup_from is None:
                    self._catchup_from = down_at

            wait = self.CLOSED_WAIT
            try:
                await self._client.connect_websocket(self.handle_raw_message, on_connected=_on_connected)
                reason = "WebSocket closed by server"
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                if exc.__class__.__name__ == "AuthExpired":
                    transient = bool(getattr(self._auth, "transient_error", False))
                    self._state = "error" if transient else "login_required"
                    self._error = str(exc)
                    logger.error(f"Lark auth expired: {exc}")
                    return
                reason = f"WebSocket error: {exc}"
                wait = self.ERROR_WAIT

            if self._stopping:
                break
            down_at = down_at if down_at is not None else time.time()
            self._state = "reconnecting"
            self._error = reason
            logger.warning(f"{reason}; reconnecting in {wait}s")
            await asyncio.sleep(wait)

    async def _catchup_loop(self) -> None:
        last_check = time.time()
        while not self._stopping:
            await asyncio.sleep(10.0)
            if self._state != "running" or self._client is None:
                continue
            try:
                if self._catchup_from is not None:
                    since = self._catchup_from
                    self._catchup_from = None
                    await self._run_catchup(since)
                    last_check = time.time()
                elif time.time() - last_check >= self.CATCHUP_EVERY:
                    await self._run_catchup(last_check - 60.0)
                    last_check = time.time()
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                logger.warning(f"Catchup cycle failed (non-fatal): {exc}")

    async def _run_catchup(self, since_sec: float) -> int:
        client = self._client
        if client is None:
            return 0
        chats = await asyncio.to_thread(client.feed_chats, since_sec - 60.0)
        if not chats:
            return 0
        latest = await asyncio.to_thread(client.last_positions, chats)
        todo: list[tuple[str, list[int]]] = []
        since_ms = int((since_sec - self.CATCHUP_SLACK) * 1000)
        for chat_id, server_pos in latest.items():
            base, have = self.store.catchup_range(chat_id, since_ms)
            start = max(base + 1 if base else server_pos - 19, server_pos - self.CATCHUP_PER_CHAT + 1, 1)
            missing = [p for p in range(start, server_pos + 1) if p not in have]
            if missing:
                todo.append((chat_id, missing))
        budget = self.CATCHUP_MAX
        recovered = 0
        for chat_id, missing in sorted(todo, key=lambda item: len(item[1])):
            missing = missing[-budget:]
            for i in range(0, len(missing), 50):
                msgs = await asyncio.to_thread(client.pull_history, chat_id, missing[i : i + 50])
                for m in msgs:
                    if m.get("from_id"):
                        published = await self.handle_raw_message(m, source="catchup")
                        if published:
                            recovered += 1
            budget -= len(missing)
            if budget <= 0:
                break
        if recovered:
            logger.info(f"Recovered {recovered} missed messages via catchup")
        return recovered

    async def handle_raw_message(self, raw: dict[str, Any], *, source: str = "live") -> bool:
        """Normalize, archive, detect echo, and publish an inbound message onto the WS hub."""
        msg_id = str(raw.get("msg_id") or "")
        chat_id = str(raw.get("chat_id") or "")
        from_id = str(raw.get("from_id") or "")
        if not msg_id or not chat_id or not from_id:
            return False

        is_own = bool(self.owner_user_id and from_id == self.owner_user_id)
        if is_own and not self.store.is_agent_sent(chat_id, msg_id):
            # Brief yield so concurrent send_message / forward_messages finishes recording msg_id
            await asyncio.sleep(self.SELF_ECHO_WAIT)

        is_echo = self.store.is_agent_sent(chat_id, msg_id)
        ts_ms = normalize_timestamp_ms(raw.get("create_time"))

        meta = await self.get_chat_meta(chat_id)
        sender_name = await self._resolve_user_name(from_id, chat_id)
        is_bot = False
        if self._client is not None and not is_own:
            try:
                is_bot = bool(await asyncio.to_thread(self._client.is_bot, from_id))
            except Exception:
                is_bot = False

        is_thread_chat = False
        if self._client is not None:
            try:
                is_thread_chat = bool(await asyncio.to_thread(self._client.is_thread_chat, chat_id))
            except Exception:
                is_thread_chat = False

        inserted = self.store.save_message(
            chat_id=chat_id,
            msg_id=msg_id,
            anchor=str(raw.get("anchor") or "main"),
            root_id=str(raw.get("root_id") or ""),
            parent_id=str(raw.get("parent_id") or ""),
            position=int(raw.get("position") or 0),
            sender_id=from_id,
            sender_name=sender_name,
            direction="out" if is_own else "in",
            msg_type=str(raw.get("msg_type_name") or "TEXT"),
            content=str(raw.get("content") or ""),
            create_time_ms=ts_ms,
            is_agent_sent=is_echo,
        )
        if not inserted and not is_echo:
            return False

        event = normalize_inbound_message(
            raw,
            seq=self.hub.next_seq(),
            account_id=self.account_id,
            owner_user_id=self.owner_user_id,
            sender_name=sender_name,
            chat_name=meta.get("name") or chat_id,
            is_self_chat=bool(meta.get("isSelfChat")),
            is_thread_chat=is_thread_chat,
            is_external_chat=bool(meta.get("isExternal")),
            is_bot=is_bot,
            is_gateway_echo=is_echo,
            source=source,
        )
        self.hub.publish(event)
        return True

    async def _resolve_user_name(self, user_id: str, chat_id: str) -> str:
        key = (str(user_id), str(chat_id))
        if key in self._user_names:
            return self._user_names[key]
        if self._client is None:
            return str(user_id)
        try:
            name = await asyncio.to_thread(self._client.get_user_name, str(user_id), str(chat_id))
        except Exception:
            name = None
        resolved = str(name or user_id)
        self._user_names[key] = resolved
        return resolved

    async def _is_topic_display_chat(self, chat_id: str) -> bool:
        """Detect Feishu topic-mode groups, including newer groups where chatMode=1
        but chatEntitySetting.chatDisplayModeSetting=2 (THREAD)."""
        cid = str(chat_id)
        if cid in self._topic_display_cache:
            return self._topic_display_cache[cid]
        is_topic = False
        if self._client is not None:
            try:
                from larkx.proto import decoders

                info = await asyncio.to_thread(self._client.get_chat_info, cid)
                if isinstance(info, dict):
                    setting = info.get("chatEntitySetting")
                    display_mode = (
                        setting.get("chatDisplayModeSetting") if isinstance(setting, dict) else None
                    )
                    is_topic = bool(
                        display_mode in (2, "2", "THREAD") or decoders.is_thread_chat(info)
                    )
            except Exception as exc:
                logger.debug(f"_is_topic_display_chat({cid}) lookup failed: {exc}")
        self._topic_display_cache[cid] = is_topic
        return is_topic

    def _send_topic_root_sync(
        self,
        client: Any,
        chat_id: str,
        *,
        text: str | None = None,
        markdown: str | None = None,
        mentions: list[dict[str, str]] | None = None,
        image_key: str | None = None,
        file: dict[str, Any] | None = None,
    ) -> str | None:
        """Create a new top-level topic in a Feishu topic-display group (`isThreadGroupTopic=True`, client version >= 6.10)."""
        import requests
        from larkx.proto import builders, compose
        from larkx.proto.ids import generate_long_request_id

        req = compose.message_request(
            str(chat_id),
            text=text,
            markdown=markdown,
            mentions=mentions or (),
            image_key=image_key,
            file=file,
            root_id=None,
            thread_chat=True,
            quote=False,
        )
        req.isThreadGroupTopic = True
        pkt = builders.wrap_packet(5, req, generate_long_request_id())
        headers = {
            "content-type": "application/x-protobuf",
            "accept": "*/*",
            "origin": client.auth.region.web_origin,
            "referer": client.auth.region.web_origin + "/",
            "user-agent": (
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
                "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36"
            ),
            "x-appid": client.auth.gateway_app_id,
            "x-command": str(pkt.cmd),
            "x-command-version": "7.36.0",
            "x-lgw-os-type": "1",
            "x-lgw-terminal-type": "2",
            "x-source": "web",
            "x-web-version": "4.18.0",
            "x-request-id": generate_long_request_id(),
        }
        try:
            resp = requests.post(
                client.auth.region.gateway_url,
                headers=headers,
                cookies=client.auth.cookies,
                data=pkt.SerializeToString(),
                timeout=15,
            )
            resp.raise_for_status()
            content = resp.content
        except Exception as exc:
            resp = getattr(exc, "response", None)
            body_preview = ""
            if resp is not None:
                try:
                    raw_body = resp.content or b""
                    body_preview = f" status={resp.status_code} body={raw_body[:200]!r}"
                except Exception:
                    pass
            logger.error(f"topic-root send failed chat={chat_id}: {exc}{body_preview}")
            return None
        try:
            msg_id = builders.decode_put_message_response(content)
        except Exception as exc:
            logger.error(f"topic-root response decode failed chat={chat_id}: {exc}")
            return None
        if not msg_id or str(msg_id).startswith("-"):
            logger.error(f"topic-root send rejected chat={chat_id}: msg_id={msg_id!r}")
            return None
        return str(msg_id)

    # -------------------- Outbound & Query Operations --------------------

    async def send_message(self, payload: dict[str, Any]) -> dict[str, Any]:
        idem_key = str(payload.get("idempotencyKey") or "")
        cached = self.store.get_idempotent(idem_key)
        if cached is not None:
            return cached

        client = self._require_client()
        chat_id = str(payload["chatId"])
        text = str(payload.get("text") or "")
        reply_mode = str(payload.get("replyMode") or "plain")
        anchor = str(payload.get("anchor") or "")
        root_id = payload.get("rootId")
        quote_id = payload.get("quoteId")

        if reply_mode == "thread":
            if not root_id and anchor and anchor != "main":
                root_id = anchor
            quote_id = None
        elif reply_mode == "quote":
            root_id = None
        else:
            root_id = root_id or None
            quote_id = None

        # Normalize mentions into larkx format: [{'user_id': ..., 'name': ...}]
        raw_mentions = payload.get("mentions") or []
        mentions: list[dict[str, str]] = []
        for m in raw_mentions:
            uid = str(m.get("userId") or m.get("user_id") or "").strip()
            if not uid:
                continue
            name = str(m.get("name") or "").strip()
            if not name:
                name = await self._resolve_user_name(uid, chat_id)
            mentions.append({"user_id": uid, "name": name})

        use_markdown = str(payload.get("format") or "text") == "markdown"
        image_path = payload.get("imagePath")
        file_path = payload.get("filePath")
        mark_agent = payload.get("markAgentSent", True) is not False
        use_topic_root = (
            not root_id and not quote_id and await self._is_topic_display_chat(chat_id)
        )

        msg_id: str | None = None
        try:
            if image_path:
                from larkx.media import upload_image

                image_key = await asyncio.to_thread(upload_image, self._auth, str(image_path))
                if use_topic_root:
                    msg_id = await asyncio.to_thread(
                        self._send_topic_root_sync, client, chat_id, image_key=image_key
                    )
                else:
                    msg_id = await asyncio.to_thread(
                        client.send,
                        chat_id,
                        image_key=image_key,
                        root_id=root_id,
                        quote_id=quote_id,
                    )
            elif file_path:
                from larkx.media import upload_file

                file_meta = await asyncio.to_thread(upload_file, self._auth, str(file_path))
                if use_topic_root:
                    msg_id = await asyncio.to_thread(
                        self._send_topic_root_sync, client, chat_id, file=file_meta
                    )
                else:
                    msg_id = await asyncio.to_thread(
                        client.send,
                        chat_id,
                        file=file_meta,
                        root_id=root_id,
                        quote_id=quote_id,
                    )
            else:
                if use_markdown:
                    if use_topic_root:
                        msg_id = await asyncio.to_thread(
                            self._send_topic_root_sync,
                            client,
                            chat_id,
                            markdown=text,
                            mentions=mentions,
                        )
                    else:
                        msg_id = await asyncio.to_thread(
                            client.send,
                            chat_id,
                            markdown=text,
                            mentions=mentions,
                            root_id=root_id,
                            quote_id=quote_id,
                        )
                    if not msg_id:
                        logger.warning(f"Markdown send failed for chat={chat_id}; falling back to plain text")
                        if use_topic_root:
                            msg_id = await asyncio.to_thread(
                                self._send_topic_root_sync,
                                client,
                                chat_id,
                                text=text,
                                mentions=mentions,
                            )
                        else:
                            msg_id = await asyncio.to_thread(
                                client.send,
                                chat_id,
                                text=text,
                                mentions=mentions,
                                root_id=root_id,
                                quote_id=quote_id,
                            )
                else:
                    if use_topic_root:
                        msg_id = await asyncio.to_thread(
                            self._send_topic_root_sync,
                            client,
                            chat_id,
                            text=text,
                            mentions=mentions,
                        )
                    else:
                        msg_id = await asyncio.to_thread(
                            client.send,
                            chat_id,
                            text=text,
                            mentions=mentions,
                            root_id=root_id,
                            quote_id=quote_id,
                        )
        except Exception as exc:
            logger.error(f"send_message error chat={chat_id}: {exc}")
            return {"delivered": False, "notDelivered": False, "errorCode": str(exc)}

        if not msg_id:
            return {"delivered": False, "notDelivered": True, "errorCode": "lark_send_rejected"}

        if mark_agent:
            self.store.mark_agent_sent(
                chat_id,
                str(msg_id),
                anchor=anchor or (str(root_id) if root_id else "main"),
                sender_id=self.owner_user_id,
                content=text or ("[图片]" if image_path else "[文件]"),
                msg_type="POST" if use_markdown else "TEXT",
            )

        result = {"delivered": True, "msgId": str(msg_id)}
        if idem_key:
            self.store.set_idempotent(idem_key, "send", result)
        return result

    async def forward_messages(self, payload: dict[str, Any]) -> dict[str, Any]:
        idem_key = str(payload.get("idempotencyKey") or "")
        cached = self.store.get_idempotent(idem_key)
        if cached is not None:
            return cached

        client = self._require_client()
        msg_ids = [str(m).strip() for m in (payload.get("messageIds") or []) if str(m).strip()]
        if not msg_ids:
            return {"delivered": False, "notDelivered": True, "errorCode": "message_ids_required"}

        target_chat_id = str(payload.get("targetChatId") or "").strip()
        target_user_id = str(payload.get("targetUserId") or "").strip()
        merge = bool(payload.get("merge", False))

        try:
            if not target_chat_id:
                if not target_user_id:
                    return {"delivered": False, "notDelivered": True, "errorCode": "target_required"}
                target_chat_id = self._dm_chat_by_user.get(target_user_id, "")
                if not target_chat_id:
                    created = await asyncio.to_thread(client.create_chat, target_user_id)
                    if not created:
                        return {
                            "delivered": False,
                            "notDelivered": True,
                            "errorCode": "resolve_dm_chat_failed",
                        }
                    target_chat_id = str(created)
                    self._dm_chat_by_user[target_user_id] = target_chat_id

            new_ids = await asyncio.to_thread(client.forward, msg_ids, target_chat_id, merge=merge)
        except Exception as exc:
            logger.error(f"forward_messages failed: {exc}")
            return {"delivered": False, "notDelivered": False, "errorCode": str(exc)}

        if not new_ids:
            return {"delivered": False, "notDelivered": True, "errorCode": "lark_forward_rejected"}

        clean_ids = [str(mid) for mid in new_ids if mid]
        for mid in clean_ids:
            self.store.mark_agent_sent(
                target_chat_id,
                mid,
                anchor="main",
                sender_id=self.owner_user_id,
                content="[转发的消息]",
                msg_type="MERGE_FORWARD" if merge else "TEXT",
            )

        result = {"delivered": True, "targetChatId": target_chat_id, "msgIds": clean_ids}
        if idem_key:
            self.store.set_idempotent(idem_key, "forward", result)
        return result

    async def add_reaction(self, msg_id: str, emoji: str) -> None:
        client = self._require_client()
        await asyncio.to_thread(client.add_reaction, str(msg_id), str(emoji))

    async def remove_reaction(self, msg_id: str, emoji: str) -> None:
        client = self._require_client()
        await asyncio.to_thread(client.remove_reaction, str(msg_id), str(emoji))

    async def get_message_link(self, chat_id: str, msg_id: str) -> str | None:
        client = self._require_client()
        url = await asyncio.to_thread(client.message_link, str(chat_id), str(msg_id))
        return str(url or "") or None

    async def query_context(self, query: dict[str, Any]) -> dict[str, Any]:
        chat_id = str(query["chatId"])
        message_id = query.get("messageId")
        page = self.store.query_context(
            chat_id=chat_id,
            anchor=query.get("anchor"),
            cursor=query.get("cursor"),
            message_id=message_id,
            limit=int(query.get("limit") or 20),
        )
        # Fallback to live pull when a specific messageId isn't cached locally yet
        if message_id and not page["messages"] and self._client is not None:
            try:
                fetched = await asyncio.to_thread(self._client.messages_by_ids, [str(message_id)])
                for m in fetched or []:
                    if str(m.get("chat_id") or "") == chat_id or not m.get("chat_id"):
                        sname = await self._resolve_user_name(str(m.get("from_id") or ""), chat_id)
                        ts_ms = normalize_timestamp_ms(m.get("create_time"))
                        self.store.save_message(
                            chat_id=chat_id,
                            msg_id=str(m.get("msg_id") or message_id),
                            anchor=str(m.get("anchor") or "main"),
                            root_id=str(m.get("root_id") or ""),
                            parent_id=str(m.get("parent_id") or ""),
                            position=int(m.get("position") or 0),
                            sender_id=str(m.get("from_id") or ""),
                            sender_name=sname,
                            msg_type=str(m.get("msg_type_name") or "TEXT"),
                            content=str(m.get("content") or ""),
                            create_time_ms=ts_ms,
                        )
                page = self.store.query_context(chat_id=chat_id, message_id=message_id, limit=1)
            except Exception as exc:
                logger.debug(f"Live messages_by_ids fallback failed: {exc}")
        return page

    async def get_chat_meta(self, chat_id: str) -> dict[str, Any]:
        cid = str(chat_id)
        if cid in self._chat_meta_cache:
            return self._chat_meta_cache[cid]
        cached = self.store.get_chat(cid)
        if cached is not None and self._client is None:
            return cached

        meta: dict[str, Any] = {
            "chatId": cid,
            "name": (cached or {}).get("name") or cid,
            "exists": True,
            "isExternal": bool((cached or {}).get("isExternal", False)),
            "isSelfChat": bool((cached or {}).get("isSelfChat", False)),
        }
        if self._client is not None:
            try:
                from larkx.proto import decoders

                info = await asyncio.to_thread(self._client.get_chat_info, cid)
                if info:
                    name = str(info.get("name") or "").strip()
                    if not name:
                        gname = await asyncio.to_thread(self._client.get_group_name, cid)
                        name = str(gname or cid)
                    is_self = decoders.is_self_chat(info)
                    is_ext = bool(info.get("isCrossTenant") or info.get("isCrossTenantV1"))
                    meta = {
                        "chatId": cid,
                        "name": name or cid,
                        "exists": True,
                        "isExternal": is_ext,
                        "isSelfChat": is_self,
                    }
                    chat_type = "self" if is_self else (
                        "topic_group" if decoders.is_thread_chat(info) else (
                            "p2p" if decoders.enum_to_int(info.get("type", 0)) == 1 else "group"
                        )
                    )
                    self.store.upsert_chat(
                        chat_id=cid,
                        name=meta["name"],
                        chat_type=chat_type,
                        is_external=is_ext,
                        is_self_chat=is_self,
                    )
                else:
                    meta["exists"] = False
            except Exception as exc:
                logger.debug(f"get_chat_meta({cid}) lookup failed: {exc}")

        self._chat_meta_cache[cid] = meta
        return meta

    async def list_chat_members(
        self, chat_id: str, query: str | None = None, limit: int = 50
    ) -> list[dict[str, Any]]:
        client = self._require_client()
        cid = str(chat_id)
        cap = max(1, min(200, int(limit or 50)))
        needle = (query or "").strip().lower()

        collected: dict[str, dict[str, Any]] = {}
        cursor = 0
        offset = ""
        # Pull up to 3 pages (up to ~600 members) so name filtering works well on larger groups
        for _ in range(3):
            req: dict[str, Any] = {"chatId": cid, "needChatters": True, "limit": 200}
            if cursor:
                req["cursor"] = cursor
            if offset:
                req["offset"] = offset
            resp = await asyncio.to_thread(client.api, "chats.PullChatChattersRequest", req)
            resp = resp or {}
            chatters = resp.get("chatters") or {}
            nicknames = resp.get("groupNicknames") or {}
            for uid_key, info in chatters.items():
                if not isinstance(info, dict):
                    continue
                uid = str(info.get("id") or uid_key or "").strip()
                if not uid:
                    continue
                display = (
                    str(nicknames.get(uid) or "").strip()
                    or str(info.get("name") or "").strip()
                    or str(info.get("enUsName") or "").strip()
                    or str(info.get("alias") or "").strip()
                    or uid
                )
                ctype = info.get("type")
                is_bot = ctype in (2, 3, "BOT", "AI")
                collected[uid] = {"userId": uid, "name": display, "isBot": is_bot}
                self._user_names[(uid, cid)] = display

            next_cursor = int(resp.get("nextCursor") or 0)
            next_offset = str(resp.get("nextOffset") or "")
            if not chatters or (not next_cursor and not next_offset) or (next_cursor == cursor and next_offset == offset):
                break
            cursor, offset = next_cursor, next_offset
            if not needle and len(collected) >= cap:
                break

        members = list(collected.values())
        if needle:
            members = [
                m
                for m in members
                if needle in m["name"].lower() or needle in m["userId"].lower()
            ]
        return members[:cap]

    async def search_directory(self, query: str, limit: int = 10) -> list[dict[str, Any]]:
        client = self._require_client()
        cap = max(1, min(30, int(limit or 10)))
        raw_results = await asyncio.to_thread(client.search, query.strip())
        out: list[dict[str, Any]] = []
        for item in raw_results or []:
            kind = "user" if item.get("type") == "user" else "group"
            item_id = str(item.get("id") or "").strip()
            if not item_id:
                continue
            name = strip_highlight(str(item.get("title") or "")) or item_id
            summary = strip_highlight(str(item.get("summary") or ""))
            entry: dict[str, Any] = {"kind": kind, "id": item_id, "name": name}
            if summary:
                entry["summary"] = summary
            out.append(entry)
            if len(out) >= cap:
                break
        return out
