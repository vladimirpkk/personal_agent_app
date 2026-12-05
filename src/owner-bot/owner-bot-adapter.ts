import { randomUUID } from "node:crypto";
import * as lark from "@larksuiteoapi/node-sdk";
import type { AdminRouteHandler } from "agent-framework-acp/kernel";
import type {
  ControlActionEvent,
  OwnerNotification,
  OwnerNotifyPort,
} from "agent-framework-acp/presets/chat-proxy";
import type { InboxItem } from "agent-framework-acp/presets/cognitive-memory";
import {
  buildInboxReviewCard,
  buildOwnerBotCard,
  buildUpdatedStatusCard,
  parseCardCallbackToControlAction,
} from "./card-builder.js";

export interface OwnerBotConfig {
  appId?: string;
  appSecret?: string;
  /** Owner's Feishu open_id (target for private OwnerBot cards). */
  ownerOpenId?: string;
  /** Optional Feishu domain: `"feishu"` (default) or `"lark"`. */
  domain?: "feishu" | "lark";
}

export interface RecordedOwnerNotification {
  id: string;
  cardMsgId: string;
  notification: OwnerNotification;
  statusText?: string;
  createdAtMs: number;
  updatedAtMs: number;
}

/**
 * Dual-mode OwnerBot adapter implementing `OwnerNotifyPort`:
 * - Live Feishu Bot mode: sends interactive Schema 2.0 cards via `@larksuiteoapi/node-sdk`
 *   and listens for card button/form callbacks over long-connection `WSClient`, forwarding
 *   them straight into `ChatProxyOrchestrator` as `ControlActionEvent`.
 * - Console-only fallback mode: when Feishu Bot credentials are not configured, records all
 *   notifications in memory and exposes `GET /api/owner/notifications` for `agent-console`.
 */
export class OwnerBotAdapter implements OwnerNotifyPort {
  private readonly larkClient?: lark.Client;
  private wsClient?: lark.WSClient;
  private readonly ownerOpenId?: string;
  private readonly records = new Map<string, RecordedOwnerNotification>();
  private readonly maxRecords = 200;
  private onControlAction?: (event: ControlActionEvent) => void | Promise<void>;
  private onInboxResolve?: (args: {
    inboxId: string;
    chosenOptionId: string;
    respondedBy: string;
  }) => Promise<boolean> | boolean;
  private seq = 0;

  constructor(private readonly cfg: OwnerBotConfig = {}) {
    if (cfg.appId && cfg.appSecret && cfg.ownerOpenId) {
      const domain = cfg.domain === "lark" ? lark.Domain.Lark : lark.Domain.Feishu;
      this.larkClient = new lark.Client({
        appId: cfg.appId,
        appSecret: cfg.appSecret,
        domain,
      });
      this.ownerOpenId = cfg.ownerOpenId;
    }
  }

  isFeishuEnabled(): boolean {
    return Boolean(this.larkClient && this.ownerOpenId);
  }

  setInboxResolveHandler(
    handler: (args: {
      inboxId: string;
      chosenOptionId: string;
      respondedBy: string;
    }) => Promise<boolean> | boolean
  ): void {
    this.onInboxResolve = handler;
  }

  /** Sends a persistent Cognitive Inbox item card directly to Owner ONLY. */
  async notifyInboxItem(item: InboxItem): Promise<{ cardMsgId?: string }> {
    const id = `inbox_card_${randomUUID().slice(0, 10)}`;
    let cardMsgId = `local_card_${id}`;

    if (this.larkClient && this.ownerOpenId) {
      const card = buildInboxReviewCard(item);
      const resp = await this.larkClient.im.message.create({
        params: { receive_id_type: "open_id" },
        data: {
          receive_id: this.ownerOpenId,
          msg_type: "interactive",
          content: JSON.stringify(card),
        },
      });
      if (resp?.data?.message_id) {
        cardMsgId = resp.data.message_id;
      }
    }

    const now = Date.now();
    this.records.set(cardMsgId, {
      id,
      cardMsgId,
      notification: {
        kind: "alert",
        title: `📥 ${item.title}`,
        body: item.summary || item.title,
        traceId: item.id,
      },
      createdAtMs: now,
      updatedAtMs: now,
    });
    if (this.records.size > this.maxRecords) {
      const oldestKey = this.records.keys().next().value;
      if (oldestKey) this.records.delete(oldestKey);
    }
    return { cardMsgId };
  }

  async start(onControlAction: (event: ControlActionEvent) => void | Promise<void>): Promise<void> {
    this.onControlAction = onControlAction;

    if (!this.cfg.appId || !this.cfg.appSecret || !this.ownerOpenId) {
      return;
    }

    const domain = this.cfg.domain === "lark" ? lark.Domain.Lark : lark.Domain.Feishu;
    const dispatcher = new lark.EventDispatcher({}).register({
      "card.action.trigger": async (data: Record<string, unknown>) => {
        const actionObj = ((data.action ?? data) as Record<string, unknown>) || {};
        const value = ((actionObj.value ?? {}) as Record<string, unknown>) || {};
        const ctxObj = (data.context ?? {}) as Record<string, unknown>;
        const msgId = String(ctxObj.open_message_id ?? data.open_message_id ?? "");
        console.log(
          `[owner-bot] card.action.trigger received: kind=${String(value.kind ?? "")} msgId=${msgId} traceId=${String(value.traceId ?? "")}`
        );

        if (value.kind === "owner.test_ping") {
          let rec = msgId ? this.records.get(msgId) : undefined;
          if (!rec && typeof value.traceId === "string") {
            rec = [...this.records.values()].find((r) => r.notification.traceId === value.traceId);
          }
          const statusText = "✅ 手机端卡片回调验证通过！";
          if (rec) {
            rec.statusText = statusText;
            rec.updatedAtMs = Date.now();
            const updatedCard = buildUpdatedStatusCard(rec.notification, statusText);
            return {
              toast: { type: "success", content: "✅ 回调链路验证通过！" },
              card: { type: "raw", data: updatedCard },
            };
          }
          const fallbackCard = buildUpdatedStatusCard(
            {
              kind: "alert",
              title: "🔔 OwnerBot 审批卡片链路测试",
              body: "手机端卡片回调验证已收到！",
              traceId: String(value.traceId ?? "test_card"),
            },
            statusText
          );
          return {
            toast: { type: "success", content: "✅ 回调链路验证通过！" },
            card: { type: "raw", data: fallbackCard },
          };
        }

        if (value.kind === "inbox.resolve" && typeof value.inboxId === "string") {
          const inboxId = value.inboxId;
          const chosenOptionId = String(value.chosenOptionId ?? "approve");
          const optionLabel = String(value.optionLabel ?? chosenOptionId);
          const operator = (data.operator as Record<string, unknown> | undefined) ?? {};
          const respondedBy = String(operator.open_id ?? this.ownerOpenId ?? "owner");

          let resolved = false;
          if (this.onInboxResolve) {
            try {
              resolved = Boolean(
                await this.onInboxResolve({ inboxId, chosenOptionId, respondedBy })
              );
            } catch (err) {
              console.error("[owner-bot] inbox.resolve error:", err);
            }
          }

          const statusText = resolved
            ? `✅ 已处理：${optionLabel}`
            : `ℹ️ 该收件箱条目已处理或不存在（${optionLabel}）`;
          const rec = msgId ? this.records.get(msgId) : undefined;
          const origNotif: OwnerNotification = rec?.notification ?? {
            kind: "alert",
            title: `📥 ${String(value.title ?? "收件箱处理")}`,
            body: String(value.summary ?? ""),
            traceId: inboxId,
          };
          if (rec) {
            rec.statusText = statusText;
            rec.updatedAtMs = Date.now();
          }
          return {
            toast: { type: resolved ? "success" : "info", content: statusText },
            card: { type: "raw", data: buildUpdatedStatusCard(origNotif, statusText) },
          };
        }

        const parsed = parseCardCallbackToControlAction(data);
        if (!parsed) {
          return { toast: { type: "info", content: "未识别的卡片操作" } };
        }
        // Dispatch asynchronously so Feishu's 3s callback deadline never times out during outbound sends
        void Promise.resolve(this.dispatchControlAction(parsed.action, parsed.payload)).catch((err) => {
          console.error("[owner-bot] control action error:", err);
        });
        return { toast: { type: "success", content: "已收到指令，正在执行..." } };
      },
    } as Record<string, (data: unknown) => Promise<unknown>>);

    this.wsClient = new lark.WSClient({
      appId: this.cfg.appId,
      appSecret: this.cfg.appSecret,
      domain,
      loggerLevel: lark.LoggerLevel.info,
    });
    this.installWsFrameBridge(this.wsClient);
    await this.wsClient.start({ eventDispatcher: dispatcher });
  }

  /**
   * Logs every inbound WS data frame (event/card) and bridges `type === "card"`
   * frames through the same EventDispatcher + response encoding path in case
   * Feishu delivers card callbacks with `type=card` (which `@larksuiteoapi/node-sdk`
   * otherwise drops via `if (type !== MessageType.event) return`).
   */
  private installWsFrameBridge(wsClient: lark.WSClient): void {
    type WsHeader = { key: string; value: string };
    type WsFrame = {
      headers?: WsHeader[];
      payload?: Uint8Array;
      [key: string]: unknown;
    };
    const wsAny = wsClient as unknown as {
      handleEventData?: (data: WsFrame) => Promise<void>;
      dataCache?: {
        mergeData: (p: {
          message_id: string;
          sum: number;
          seq: number;
          trace_id: string;
          data?: Uint8Array;
        }) => unknown;
      };
      eventDispatcher?: {
        invoke: (data: unknown, opts: { needCheck: boolean }) => Promise<unknown>;
      };
      sendMessage?: (frame: WsFrame) => void;
    };
    const origHandleEventData = wsAny.handleEventData?.bind(wsClient);
    if (!origHandleEventData) {
      return;
    }
    wsAny.handleEventData = async (data: WsFrame) => {
      const hdrList = Array.isArray(data?.headers) ? data.headers : [];
      const headers: Record<string, string> = {};
      for (const h of hdrList) {
        headers[h.key] = h.value;
      }
      const { message_id = "", sum = "1", seq = "0", type = "", trace_id = "" } = headers;
      console.log(
        `[owner-bot][ws-frame] type=${type} message_id=${message_id} trace_id=${trace_id}`
      );
      if (type === "card" && wsAny.dataCache && wsAny.eventDispatcher && wsAny.sendMessage) {
        let mergedData: unknown;
        try {
          mergedData = wsAny.dataCache.mergeData({
            message_id,
            sum: Number(sum),
            seq: Number(seq),
            trace_id,
            data: data.payload,
          });
        } catch (err) {
          console.error(`[owner-bot][ws-frame] failed to merge card frame:`, err);
          return;
        }
        if (!mergedData) {
          return;
        }
        const respPayload: { code: number; data?: string } = { code: 200 };
        const startTime = Date.now();
        try {
          const result = await wsAny.eventDispatcher.invoke(mergedData, { needCheck: false });
          if (result !== undefined && result !== null) {
            respPayload.data = Buffer.from(JSON.stringify(result)).toString("base64");
          }
        } catch (err) {
          respPayload.code = 500;
          console.error(`[owner-bot][ws-frame] invoke card frame failed:`, err);
        }
        const endTime = Date.now();
        wsAny.sendMessage({
          ...data,
          headers: [...hdrList, { key: "biz_rt", value: String(endTime - startTime) }],
          payload: new TextEncoder().encode(JSON.stringify(respPayload)),
        });
        return;
      }
      return origHandleEventData(data);
    };
  }

  async stop(): Promise<void> {
    this.onControlAction = undefined;
    if (this.wsClient) {
      try {
        (this.wsClient as unknown as { close?: () => void }).close?.();
      } catch {
        // Ignore SDK close differences
      }
      this.wsClient = undefined;
    }
  }

  async notify(notification: OwnerNotification): Promise<{ cardMsgId?: string }> {
    const id = `notif_${randomUUID().slice(0, 10)}`;
    let cardMsgId = `local_card_${id}`;

    if (this.larkClient && this.ownerOpenId) {
      const card = buildOwnerBotCard(notification);
      const resp = await this.larkClient.im.message.create({
        params: { receive_id_type: "open_id" },
        data: {
          receive_id: this.ownerOpenId,
          msg_type: "interactive",
          content: JSON.stringify(card),
        },
      });
      if (resp?.data?.message_id) {
        cardMsgId = resp.data.message_id;
      }
    }

    const now = Date.now();
    this.records.set(cardMsgId, {
      id,
      cardMsgId,
      notification,
      createdAtMs: now,
      updatedAtMs: now,
    });
    if (this.records.size > this.maxRecords) {
      const oldestKey = this.records.keys().next().value;
      if (oldestKey) this.records.delete(oldestKey);
    }

    return { cardMsgId };
  }

  async updateCard(cardMsgId: string, statusText: string): Promise<void> {
    const rec = this.records.get(cardMsgId);
    if (rec) {
      rec.statusText = statusText;
      rec.updatedAtMs = Date.now();
    }

    if (this.larkClient && rec && !cardMsgId.startsWith("local_card_")) {
      try {
        const updatedCard = buildUpdatedStatusCard(rec.notification, statusText);
        await this.larkClient.im.message.patch({
          path: { message_id: cardMsgId },
          data: { content: JSON.stringify(updatedCard) },
        });
      } catch {
        // Best-effort card refresh
      }
    }
  }

  listNotifications(limit = 50): RecordedOwnerNotification[] {
    return [...this.records.values()].slice(-limit).reverse();
  }

  /**
   * Simulates or dispatches a Feishu card callback directly (also used in tests).
   */
  async handleRawCardCallback(callbackData: Record<string, unknown>): Promise<boolean> {
    const actionObj = ((callbackData.action ?? callbackData) as Record<string, unknown>) || {};
    const value = ((actionObj.value ?? {}) as Record<string, unknown>) || {};
    if (value.kind === "inbox.resolve" && typeof value.inboxId === "string" && this.onInboxResolve) {
      return Boolean(
        await this.onInboxResolve({
          inboxId: value.inboxId,
          chosenOptionId: String(value.chosenOptionId ?? "approve"),
          respondedBy: "owner",
        })
      );
    }
    const parsed = parseCardCallbackToControlAction(callbackData);
    if (!parsed) return false;
    await this.dispatchControlAction(parsed.action, parsed.payload);
    return true;
  }

  createAdminRoutes(): AdminRouteHandler[] {
    const handler: AdminRouteHandler = async (ctx) => {
      if (ctx.method === "GET" && ctx.pathname === "/api/owner/notifications") {
        const limit = Number.parseInt(ctx.url.searchParams.get("limit") ?? "50", 10) || 50;
        ctx.sendJson(200, {
          feishuEnabled: this.isFeishuEnabled(),
          notifications: this.listNotifications(limit),
        });
        return true;
      }
      if (ctx.method === "POST" && ctx.pathname === "/api/owner/test-card") {
        if (!this.isFeishuEnabled()) {
          ctx.sendJson(400, { error: "owner_bot_feishu_not_configured" });
          return true;
        }
        const traceId = `test_card_${randomUUID().slice(0, 8)}`;
        const res = await this.notify({
          kind: "alert",
          title: "🔔 KK Bot 审批卡片链路测试",
          body: "如果你在手机飞书看到了这张卡片，说明 **OwnerBot 推送** 已通！\n\n请点击下方按钮验证 **手机端回调** 是否畅通。",
          traceId,
          actions: [
            { id: "owner.test_ping", label: "✅ 点击验证手机回调", style: "primary" },
          ],
        });
        ctx.sendJson(200, { ok: true, traceId, cardMsgId: res.cardMsgId });
        return true;
      }
      return false;
    };
    return [handler];
  }

  private async dispatchControlAction(
    action: ControlActionEvent["action"],
    payload: Record<string, unknown>
  ): Promise<void> {
    if (!this.onControlAction) return;
    await this.onControlAction({
      type: "control.action",
      seq: ++this.seq,
      traceId: `ownerbot_${randomUUID().slice(0, 8)}`,
      accountId: "ownerbot",
      eventTimeMs: Date.now(),
      action,
      payload,
    });
  }
}
