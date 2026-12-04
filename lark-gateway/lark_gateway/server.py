"""FastAPI HTTP + WebSocket server for `lark-gateway` (bound to loopback with Bearer auth)."""

from __future__ import annotations

import asyncio
import hmac
import json
from contextlib import asynccontextmanager
from typing import Any, Protocol

from fastapi import Depends, FastAPI, Header, HTTPException, Query, WebSocket, WebSocketDisconnect
from pydantic import BaseModel, Field

from .hub import GatewayEventHub


class MentionInput(BaseModel):
    userId: str
    name: str | None = None


class SendMessageBody(BaseModel):
    chatId: str
    anchor: str | None = None
    rootId: str | None = None
    quoteId: str | None = None
    replyMode: str | None = None
    format: str | None = "text"
    text: str = ""
    mentions: list[MentionInput] | None = None
    imagePath: str | None = None
    filePath: str | None = None
    idempotencyKey: str = ""
    markAgentSent: bool = True


class ForwardMessagesBody(BaseModel):
    messageIds: list[str] = Field(min_length=1)
    targetChatId: str | None = None
    targetUserId: str | None = None
    merge: bool = False
    idempotencyKey: str = ""


class ReactionBody(BaseModel):
    msgId: str
    emoji: str


class ContextQueryBody(BaseModel):
    chatId: str
    anchor: str | None = None
    cursor: str | None = None
    messageId: str | None = None
    limit: int = 20


class QrStartBody(BaseModel):
    region: str | None = None


class CookieImportBody(BaseModel):
    cookie: str
    region: str | None = None


class TransportBackend(Protocol):
    """Abstract transport interface implemented by `LarkxTransportBackend` and test doubles."""

    @property
    def state(self) -> str: ...

    def auth_status(self) -> dict[str, Any]: ...

    async def start(self) -> None: ...

    async def stop(self) -> None: ...

    async def send_message(self, payload: dict[str, Any]) -> dict[str, Any]: ...

    async def forward_messages(self, payload: dict[str, Any]) -> dict[str, Any]: ...

    async def add_reaction(self, msg_id: str, emoji: str) -> None: ...

    async def remove_reaction(self, msg_id: str, emoji: str) -> None: ...

    async def get_message_link(self, chat_id: str, msg_id: str) -> str | None: ...

    async def query_context(self, query: dict[str, Any]) -> dict[str, Any]: ...

    async def get_chat_meta(self, chat_id: str) -> dict[str, Any]: ...

    async def list_chat_members(
        self, chat_id: str, query: str | None = None, limit: int = 50
    ) -> list[dict[str, Any]]: ...

    async def search_directory(self, query: str, limit: int = 10) -> list[dict[str, Any]]: ...


def _check_bearer(expected_token: str | None, header_val: str | None) -> bool:
    if not expected_token:
        return True
    if not header_val or not header_val.startswith("Bearer "):
        return False
    provided = header_val[7:]
    return hmac.compare_digest(provided, expected_token)


def create_gateway_app(
    *,
    backend: TransportBackend,
    hub: GatewayEventHub,
    auth_token: str | None = None,
    auto_start_backend: bool = True,
) -> FastAPI:
    """Create the FastAPI app exposing the local `lark-gateway` HTTP + WS API."""

    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        if auto_start_backend:
            await backend.start()
        try:
            yield
        finally:
            if auto_start_backend:
                await backend.stop()

    app = FastAPI(title="lark-gateway", version="0.1.0", lifespan=lifespan)

    def require_auth(authorization: str | None = Header(default=None)) -> None:
        if not _check_bearer(auth_token, authorization):
            raise HTTPException(status_code=401, detail="unauthorized")

    @app.get("/health")
    async def health() -> dict[str, Any]:
        return {
            "ok": True,
            "provider": "larkx-gateway",
            "state": backend.state,
            "wsSubscribers": hub.subscriber_count,
            "currentSeq": hub.current_seq,
            "ackedSeq": hub.acked_seq,
        }

    @app.get("/v1/auth/status", dependencies=[Depends(require_auth)])
    async def auth_status() -> dict[str, Any]:
        return backend.auth_status()

    @app.post("/v1/auth/qr/start", dependencies=[Depends(require_auth)])
    async def auth_qr_start(body: QrStartBody | None = None) -> dict[str, Any]:
        fn = getattr(backend, "start_qr_login", None)
        if fn is None:
            raise HTTPException(status_code=501, detail="qr_login_not_supported")
        return await fn(region=body.region if body else None)

    @app.get("/v1/auth/qr/status", dependencies=[Depends(require_auth)])
    async def auth_qr_status(sessionId: str = Query(...)) -> dict[str, Any]:
        fn = getattr(backend, "get_qr_status", None)
        if fn is None:
            raise HTTPException(status_code=501, detail="qr_login_not_supported")
        st = fn(sessionId)
        if st is None:
            raise HTTPException(status_code=404, detail="qr_session_not_found")
        return st

    @app.post("/v1/auth/cookie", dependencies=[Depends(require_auth)])
    async def auth_cookie_import(body: CookieImportBody) -> dict[str, Any]:
        fn = getattr(backend, "import_cookie", None)
        if fn is None:
            raise HTTPException(status_code=501, detail="cookie_import_not_supported")
        try:
            return await fn(body.cookie, region=body.region)
        except Exception as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @app.post("/v1/messages/send", dependencies=[Depends(require_auth)])
    async def send_message(body: SendMessageBody) -> dict[str, Any]:
        return await backend.send_message(body.model_dump(exclude_none=True))

    @app.post("/v1/messages/forward", dependencies=[Depends(require_auth)])
    async def forward_messages(body: ForwardMessagesBody) -> dict[str, Any]:
        if not body.targetChatId and not body.targetUserId:
            raise HTTPException(
                status_code=400, detail="targetChatId_or_targetUserId_required"
            )
        return await backend.forward_messages(body.model_dump(exclude_none=True))

    @app.post("/v1/reactions/add", dependencies=[Depends(require_auth)])
    async def add_reaction(body: ReactionBody) -> dict[str, Any]:
        await backend.add_reaction(body.msgId, body.emoji)
        return {"ok": True}

    @app.post("/v1/reactions/remove", dependencies=[Depends(require_auth)])
    async def remove_reaction(body: ReactionBody) -> dict[str, Any]:
        await backend.remove_reaction(body.msgId, body.emoji)
        return {"ok": True}

    @app.get("/v1/messages/link", dependencies=[Depends(require_auth)])
    async def get_message_link(
        chatId: str = Query(...), msgId: str = Query(...)
    ) -> dict[str, Any]:
        url = await backend.get_message_link(chatId, msgId)
        return {"url": url or ""}

    @app.post("/v1/context/query", dependencies=[Depends(require_auth)])
    async def query_context(body: ContextQueryBody) -> dict[str, Any]:
        return await backend.query_context(body.model_dump(exclude_none=True))

    @app.get("/v1/chats/{chat_id}", dependencies=[Depends(require_auth)])
    async def get_chat_meta(chat_id: str) -> dict[str, Any]:
        return await backend.get_chat_meta(chat_id)

    @app.get("/v1/chats/{chat_id}/members", dependencies=[Depends(require_auth)])
    async def list_chat_members(
        chat_id: str,
        query: str | None = Query(default=None),
        limit: int = Query(default=50, ge=1, le=200),
    ) -> dict[str, Any]:
        members = await backend.list_chat_members(chat_id, query=query, limit=limit)
        return {"members": members}

    @app.get("/v1/directory/search", dependencies=[Depends(require_auth)])
    async def search_directory(
        query: str = Query(..., min_length=1),
        limit: int = Query(default=10, ge=1, le=30),
    ) -> dict[str, Any]:
        results = await backend.search_directory(query=query, limit=limit)
        return {"results": results}

    @app.websocket("/ws/events")
    async def ws_events(websocket: WebSocket) -> None:
        auth_header = websocket.headers.get("authorization")
        if not _check_bearer(auth_token, auth_header):
            await websocket.close(code=4401)
            return

        await websocket.accept()
        queue = hub.subscribe(replay=True)

        async def sender_loop() -> None:
            while True:
                event = await queue.get()
                await websocket.send_text(json.dumps(event, ensure_ascii=False))

        async def receiver_loop() -> None:
            while True:
                raw = await websocket.receive_text()
                try:
                    msg = json.loads(raw)
                except Exception:
                    continue
                if isinstance(msg, dict) and msg.get("type") == "ack":
                    try:
                        seq = int(msg.get("seq") or 0)
                    except (TypeError, ValueError):
                        seq = 0
                    if seq > 0:
                        hub.ack(seq)

        send_task = asyncio.create_task(sender_loop())
        recv_task = asyncio.create_task(receiver_loop())
        try:
            done, pending = await asyncio.wait(
                {send_task, recv_task}, return_when=asyncio.FIRST_COMPLETED
            )
            for t in pending:
                t.cancel()
            for t in done:
                exc = t.exception()
                if exc and not isinstance(exc, (WebSocketDisconnect, asyncio.CancelledError)):
                    raise exc
        except WebSocketDisconnect:
            pass
        finally:
            send_task.cancel()
            recv_task.cancel()
            hub.unsubscribe(queue)

    return app
