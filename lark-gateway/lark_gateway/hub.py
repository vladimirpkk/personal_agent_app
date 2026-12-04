"""In-memory monotonic event ring buffer & WebSocket fanout with ACK replay."""

from __future__ import annotations

import asyncio
from collections import deque
from typing import Any


class GatewayEventHub:
    """Assigns monotonic `seq` numbers, buffers unacked events, and fans out to WS clients."""

    def __init__(self, max_buffer: int = 2000) -> None:
        self._seq = 0
        self._acked_seq = 0
        self._buffer: deque[dict[str, Any]] = deque(maxlen=max_buffer)
        self._subscribers: set[asyncio.Queue[dict[str, Any]]] = set()

    @property
    def current_seq(self) -> int:
        return self._seq

    @property
    def acked_seq(self) -> int:
        return self._acked_seq

    @property
    def subscriber_count(self) -> int:
        return len(self._subscribers)

    def next_seq(self) -> int:
        self._seq += 1
        return self._seq

    def publish(self, event: dict[str, Any]) -> dict[str, Any]:
        """Publish an event (assigning `seq` if not already set) and push to all WS subscribers."""
        if "seq" not in event or not isinstance(event["seq"], int) or event["seq"] <= 0:
            event["seq"] = self.next_seq()
        elif event["seq"] > self._seq:
            self._seq = event["seq"]
        self._buffer.append(event)
        for q in list(self._subscribers):
            try:
                q.put_nowait(event)
            except asyncio.QueueFull:
                pass
        return event

    def ack(self, seq: int) -> None:
        if seq > self._acked_seq:
            self._acked_seq = seq
        # Drop acked items from front of buffer
        while self._buffer and int(self._buffer[0].get("seq", 0)) <= self._acked_seq:
            self._buffer.popleft()

    def pending_events(self, after_seq: int | None = None) -> list[dict[str, Any]]:
        floor = self._acked_seq if after_seq is None else max(after_seq, self._acked_seq)
        return [ev for ev in self._buffer if int(ev.get("seq", 0)) > floor]

    def subscribe(self, *, replay: bool = True) -> asyncio.Queue[dict[str, Any]]:
        q: asyncio.Queue[dict[str, Any]] = asyncio.Queue(maxsize=4096)
        if replay:
            for ev in self.pending_events():
                try:
                    q.put_nowait(ev)
                except asyncio.QueueFull:
                    break
        self._subscribers.add(q)
        return q

    def unsubscribe(self, q: asyncio.Queue[dict[str, Any]]) -> None:
        self._subscribers.discard(q)
