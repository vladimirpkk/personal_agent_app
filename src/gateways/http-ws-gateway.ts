import WebSocket from "ws";
import type {
  ChannelGatewayPort,
  ChatMemberItem,
  ChatMeta,
  ContextPage,
  ContextQuery,
  DirectorySearchItem,
  ForwardMessagesRequest,
  ForwardMessagesResult,
  GatewayEvent,
  OutboundMessage,
  OutboundSendResult,
} from "agent-framework-acp/presets/chat-proxy";

export interface HttpWsGatewayClientOptions {
  /** Base HTTP URL of the isolated `lark-gateway`, e.g. `http://127.0.0.1:8781`. */
  httpBaseUrl: string;
  /** WebSocket URL for inbound events, e.g. `ws://127.0.0.1:8781/ws/events`. */
  wsUrl: string;
  /** Shared secret Bearer token between `agent-core` and `lark-gateway`. */
  authToken?: string;
  /** Reconnect delay in ms. Default 2000ms. */
  reconnectDelayMs?: number;
}

/**
 * Isolated HTTP + WS gateway client connecting `agent-core` to the separate
 * `lark-gateway` container/process (zero IM cookies/tokens inside `agent-core`).
 */
export class HttpWsGatewayClient implements ChannelGatewayPort {
  readonly provider = "lark-http-ws";

  private ws: WebSocket | null = null;
  private onEvent?: (event: GatewayEvent) => void | Promise<void>;
  private stopped = true;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private readonly baseUrl: string;
  private readonly reconnectDelayMs: number;

  constructor(private readonly opts: HttpWsGatewayClientOptions) {
    this.baseUrl = opts.httpBaseUrl.replace(/\/+$/, "");
    this.reconnectDelayMs = opts.reconnectDelayMs ?? 2_000;
  }

  async start(onEvent: (event: GatewayEvent) => void | Promise<void>): Promise<void> {
    this.onEvent = onEvent;
    this.stopped = false;
    this.connectWs();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // Ignore
      }
      this.ws = null;
    }
  }

  async ackEvent(seq: number): Promise<void> {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type: "ack", seq }));
    }
  }

  async sendMessage(msg: OutboundMessage, signal?: AbortSignal): Promise<OutboundSendResult> {
    const resp = await this.fetchJson("/v1/messages/send", "POST", msg, signal);
    return resp as OutboundSendResult;
  }

  async forwardMessages(
    req: ForwardMessagesRequest,
    signal?: AbortSignal
  ): Promise<ForwardMessagesResult> {
    const resp = await this.fetchJson("/v1/messages/forward", "POST", req, signal);
    return resp as ForwardMessagesResult;
  }

  async addReaction(msgId: string, emoji: string): Promise<void> {
    await this.fetchJson("/v1/reactions/add", "POST", { msgId, emoji });
  }

  async removeReaction(msgId: string, emoji: string): Promise<void> {
    await this.fetchJson("/v1/reactions/remove", "POST", { msgId, emoji });
  }

  async getMessageLink(chatId: string, msgId: string): Promise<string | undefined> {
    const resp = (await this.fetchJson(
      `/v1/messages/link?chatId=${encodeURIComponent(chatId)}&msgId=${encodeURIComponent(msgId)}`,
      "GET"
    )) as { url?: string };
    return resp.url || undefined;
  }

  async queryContext(query: ContextQuery, signal?: AbortSignal): Promise<ContextPage> {
    const resp = await this.fetchJson("/v1/context/query", "POST", query, signal);
    return resp as ContextPage;
  }

  async getChatMeta(chatId: string): Promise<ChatMeta> {
    const resp = await this.fetchJson(`/v1/chats/${encodeURIComponent(chatId)}`, "GET");
    return resp as ChatMeta;
  }

  async listChatMembers(
    chatId: string,
    query?: string,
    limit?: number
  ): Promise<ChatMemberItem[]> {
    const qs = new URLSearchParams();
    if (query) qs.set("query", query);
    if (limit !== undefined) qs.set("limit", String(limit));
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    const resp = (await this.fetchJson(
      `/v1/chats/${encodeURIComponent(chatId)}/members${suffix}`,
      "GET"
    )) as { members?: ChatMemberItem[] };
    return Array.isArray(resp.members) ? resp.members : [];
  }

  async searchDirectory(query: string, limit?: number): Promise<DirectorySearchItem[]> {
    const qs = new URLSearchParams({ query });
    if (limit !== undefined) qs.set("limit", String(limit));
    const resp = (await this.fetchJson(`/v1/directory/search?${qs.toString()}`, "GET")) as {
      results?: DirectorySearchItem[];
    };
    return Array.isArray(resp.results) ? resp.results : [];
  }

  async getAuthStatus(): Promise<Record<string, unknown>> {
    return (await this.fetchJson("/v1/auth/status", "GET")) as Record<string, unknown>;
  }

  async startQrLogin(region?: string): Promise<Record<string, unknown>> {
    return (await this.fetchJson(
      "/v1/auth/qr/start",
      "POST",
      region ? { region } : {}
    )) as Record<string, unknown>;
  }

  async getQrStatus(sessionId: string): Promise<Record<string, unknown>> {
    return (await this.fetchJson(
      `/v1/auth/qr/status?sessionId=${encodeURIComponent(sessionId)}`,
      "GET"
    )) as Record<string, unknown>;
  }

  async importCookie(cookie: string, region?: string): Promise<Record<string, unknown>> {
    return (await this.fetchJson("/v1/auth/cookie", "POST", {
      cookie,
      ...(region ? { region } : {}),
    })) as Record<string, unknown>;
  }

  private connectWs(): void {
    if (this.stopped) return;
    const headers: Record<string, string> = {};
    if (this.opts.authToken) {
      headers.Authorization = `Bearer ${this.opts.authToken}`;
    }

    const ws = new WebSocket(this.opts.wsUrl, { headers });
    this.ws = ws;

    ws.on("message", (raw) => {
      try {
        const parsed = JSON.parse(raw.toString("utf8")) as GatewayEvent;
        if (parsed && typeof parsed.type === "string") {
          void Promise.resolve(this.onEvent?.(parsed)).catch(() => undefined);
        }
      } catch {
        // Ignore malformed frames
      }
    });

    const scheduleReconnect = () => {
      if (this.stopped) return;
      if (this.ws === ws) this.ws = null;
      if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
      this.reconnectTimer = setTimeout(() => this.connectWs(), this.reconnectDelayMs);
      this.reconnectTimer.unref();
    };

    ws.once("close", scheduleReconnect);
    ws.once("error", scheduleReconnect);
  }

  private async fetchJson(
    pathname: string,
    method: "GET" | "POST",
    body?: unknown,
    signal?: AbortSignal
  ): Promise<unknown> {
    const headers: Record<string, string> = {};
    if (this.opts.authToken) {
      headers.Authorization = `Bearer ${this.opts.authToken}`;
    }
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
    }
    const resp = await fetch(`${this.baseUrl}${pathname}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal,
    });
    const text = await resp.text();
    if (!resp.ok) {
      throw new Error(`lark-gateway ${method} ${pathname} failed (${resp.status}): ${text.slice(0, 200)}`);
    }
    return text.trim() ? JSON.parse(text) : {};
  }
}
