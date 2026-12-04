import { randomUUID } from "node:crypto";
import type { AdminRouteHandler } from "agent-framework-acp/kernel";
import type {
  ChannelGatewayPort,
  ChatMeta,
  ChatType,
  ContextMessageItem,
  ContextPage,
  ContextQuery,
  GatewayEvent,
  InboundMessageEvent,
  OutboundMessage,
  OutboundSendResult,
} from "agent-framework-acp/presets/chat-proxy";

export interface DevMessageRecord {
  msgId: string;
  chatId: string;
  anchor: string;
  senderId: string;
  senderName?: string;
  direction: "inbound" | "outbound";
  text: string;
  quoteId?: string;
  timestampMs: number;
  reactions: string[];
}

export interface LocalDevInboundInput {
  chatId: string;
  chatName?: string;
  chatType?: ChatType;
  anchor?: string;
  senderId: string;
  senderName?: string;
  isSelfAccount?: boolean;
  isSelfChat?: boolean;
  isExternal?: boolean;
  atMe?: boolean;
  content: string;
}

/**
 * In-memory interactive gateway for local testing and `agent-console` Dev Sandbox.
 * Implements the exact `ChannelGatewayPort` contract used by real Feishu `lark-gateway`.
 */
export class LocalDevGateway implements ChannelGatewayPort {
  readonly provider = "local-dev";

  private onEvent?: (event: GatewayEvent) => void | Promise<void>;
  private seq = 0;
  private readonly messages: DevMessageRecord[] = [];
  private readonly maxMessages = 500;

  async start(onEvent: (event: GatewayEvent) => void | Promise<void>): Promise<void> {
    this.onEvent = onEvent;
  }

  async stop(): Promise<void> {
    this.onEvent = undefined;
  }

  async injectInbound(input: LocalDevInboundInput): Promise<InboundMessageEvent> {
    const msgId = `dev_in_${randomUUID().slice(0, 8)}`;
    const now = Date.now();
    const anchor = input.anchor?.trim() || "main";
    const chatType: ChatType = input.isSelfChat ? "self" : (input.chatType ?? "group");

    this.pushRecord({
      msgId,
      chatId: input.chatId,
      anchor,
      senderId: input.senderId,
      senderName: input.senderName ?? input.senderId,
      direction: "inbound",
      text: input.content,
      timestampMs: now,
      reactions: [],
    });

    const event: InboundMessageEvent = {
      type: "message.received",
      seq: ++this.seq,
      traceId: `tr_dev_${randomUUID().slice(0, 8)}`,
      source: "live",
      accountId: "local",
      eventTimeMs: now,
      message: {
        msgId,
        chatId: input.chatId,
        chatType,
        scope: anchor === "main" ? "chat" : "topic",
        anchor,
        msgType: "text",
        content: input.content,
      },
      sender: {
        id: input.senderId,
        name: input.senderName ?? input.senderId,
        isSelfAccount: Boolean(input.isSelfAccount),
        isBot: false,
        isExternal: Boolean(input.isExternal),
      },
      conversation: {
        name: input.chatName ?? input.chatId,
        isExternal: Boolean(input.isExternal),
        isSelfChat: Boolean(input.isSelfChat),
      },
      flags: {
        atMe: Boolean(input.atMe),
        isGatewayEcho: false,
      },
    };

    await this.onEvent?.(event);
    return event;
  }

  async injectOwnerActivity(chatId: string, anchor = "main", content?: string): Promise<void> {
    await this.onEvent?.({
      type: "owner.activity",
      seq: ++this.seq,
      traceId: `tr_owner_${randomUUID().slice(0, 8)}`,
      accountId: "local",
      eventTimeMs: Date.now(),
      chatId,
      anchor,
      content,
    });
  }

  async sendMessage(msg: OutboundMessage): Promise<OutboundSendResult> {
    const msgId = `dev_out_${randomUUID().slice(0, 8)}`;
    this.pushRecord({
      msgId,
      chatId: msg.chatId,
      anchor: msg.anchor ?? "main",
      senderId: "agent",
      senderName: "Personal Agent",
      direction: "outbound",
      text: msg.text,
      quoteId: msg.quoteId,
      timestampMs: Date.now(),
      reactions: [],
    });
    return { delivered: true, msgId };
  }

  async addReaction(msgId: string, emoji: string): Promise<void> {
    const rec = this.messages.find((m) => m.msgId === msgId);
    if (rec && !rec.reactions.includes(emoji)) {
      rec.reactions.push(emoji);
    }
  }

  async removeReaction(msgId: string, emoji: string): Promise<void> {
    const rec = this.messages.find((m) => m.msgId === msgId);
    if (rec) {
      rec.reactions = rec.reactions.filter((r) => r !== emoji);
    }
  }

  async getMessageLink(chatId: string, msgId: string): Promise<string> {
    return `local-dev://chat/${encodeURIComponent(chatId)}/msg/${encodeURIComponent(msgId)}`;
  }

  async queryContext(query: ContextQuery): Promise<ContextPage> {
    const limit = Math.max(1, Math.min(50, query.limit ?? 20));
    const matching = this.messages.filter(
      (m) => m.chatId === query.chatId && (!query.anchor || m.anchor === query.anchor)
    );
    const slice = matching.slice(-limit);
    const items: ContextMessageItem[] = slice.map((m) => ({
      msgId: m.msgId,
      senderId: m.senderId,
      senderName: m.senderName,
      timestampMs: m.timestampMs,
      text: m.text,
    }));
    return { messages: items, complete: matching.length <= limit };
  }

  async getChatMeta(chatId: string): Promise<ChatMeta> {
    return {
      chatId,
      name: chatId,
      exists: true,
      isExternal: false,
      isSelfChat: chatId === "self",
    };
  }

  listMessages(chatId?: string, limit = 100): DevMessageRecord[] {
    const filtered = chatId ? this.messages.filter((m) => m.chatId === chatId) : this.messages;
    return filtered.slice(-limit);
  }

  /**
   * Mounts `/api/dev/inbound`, `/api/dev/owner-reply`, and `/api/dev/messages` onto `AdminHttpServer`.
   */
  createAdminRoutes(): AdminRouteHandler[] {
    const handler: AdminRouteHandler = async (ctx) => {
      if (ctx.method === "GET" && ctx.pathname === "/api/dev/messages") {
        const chatId = ctx.url.searchParams.get("chatId") ?? undefined;
        const limit = Number.parseInt(ctx.url.searchParams.get("limit") ?? "100", 10) || 100;
        ctx.sendJson(200, { messages: this.listMessages(chatId, limit) });
        return true;
      }

      if (ctx.method === "POST" && ctx.pathname === "/api/dev/inbound") {
        const body = await ctx.readJson();
        const chatId = String(body.chatId ?? "").trim();
        const senderId = String(body.senderId ?? "").trim();
        const content = String(body.content ?? "");
        if (!chatId || !senderId || !content.trim()) {
          ctx.sendJson(400, { error: "chatId_senderId_content_required" });
          return true;
        }
        const ev = await this.injectInbound({
          chatId,
          chatName: typeof body.chatName === "string" ? body.chatName : undefined,
          chatType: parseChatType(body.chatType),
          anchor: typeof body.anchor === "string" ? body.anchor : undefined,
          senderId,
          senderName: typeof body.senderName === "string" ? body.senderName : undefined,
          isSelfAccount: Boolean(body.isSelfAccount),
          isSelfChat: Boolean(body.isSelfChat),
          isExternal: Boolean(body.isExternal),
          atMe: Boolean(body.atMe),
          content,
        });
        ctx.sendJson(200, { ok: true, event: ev });
        return true;
      }

      if (ctx.method === "POST" && ctx.pathname === "/api/dev/owner-reply") {
        const body = await ctx.readJson();
        const chatId = String(body.chatId ?? "").trim();
        const anchor = String(body.anchor ?? "main").trim() || "main";
        const content = typeof body.content === "string" ? body.content : "Owner replied manually";
        if (!chatId) {
          ctx.sendJson(400, { error: "chatId_required" });
          return true;
        }
        this.pushRecord({
          msgId: `dev_owner_${randomUUID().slice(0, 8)}`,
          chatId,
          anchor,
          senderId: String(body.ownerId ?? "owner"),
          senderName: "Owner (Manual)",
          direction: "inbound",
          text: content,
          timestampMs: Date.now(),
          reactions: [],
        });
        await this.injectOwnerActivity(chatId, anchor, content);
        ctx.sendJson(200, { ok: true });
        return true;
      }

      return false;
    };
    return [handler];
  }

  private pushRecord(rec: DevMessageRecord): void {
    this.messages.push(rec);
    if (this.messages.length > this.maxMessages) {
      this.messages.splice(0, this.messages.length - this.maxMessages);
    }
  }
}

function parseChatType(val: unknown): ChatType {
  if (val === "self" || val === "p2p" || val === "group" || val === "topic_group") return val;
  return "group";
}
