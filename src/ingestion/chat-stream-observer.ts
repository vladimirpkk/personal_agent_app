import type {
  ChatEventObserver,
  InboundMessageEvent,
  PolicyEngine,
} from "agent-framework-acp/presets/chat-proxy";
import {
  parseManualCommand,
  type IngestionPipeline,
  type TaskRunner,
  type TaskStore,
  type VisibilityRing,
} from "agent-framework-acp/presets/cognitive-memory";

export interface ChatStreamObserverOptions {
  policy: PolicyEngine;
  tasks: TaskStore;
  taskRunner: TaskRunner;
  ingestion: IngestionPipeline;
  /** Explicit allowlist of chatIds for passive observation (empty => self-chat + bound task threads only). */
  watchChatIds?: string[];
  /** If true, silently watch internal 1v1 DMs (`chatType === "p2p"` and `!isExternal`) to capture candidate tasks/memories into Owner Inbox without replying to the sender. */
  watchInternalDms?: boolean;
  /** If true, also passively observe any chat listed in policy.yaml chatGroups. Default false (strict opt-in). */
  includePolicyGroups?: boolean;
  /** Batch debounce window in ms for aggregating burst chat messages (default 20_000). */
  batchDebounceMs?: number;
  /** Callback invoked when background ingestion produces new Inbox cards for Owner. */
  onInboxItemsCreated?: (inboxIds: string[]) => Promise<void> | void;
}

const URL_RE = /https?:\/\/[^\s<>()]+/gi;
const CR_APPROVED_RE = /\b(?:lgtm|approved|ship it)\b|批准|审批通过|已\s*approve|可以合|同意合并/i;
const CR_CHANGES_RE = /修改意见|改一下|没判空|边界条件|request changes|please fix|建议修改/i;
const COMPLETED_RE = /\b(?:merged|resolved|done)\b|已合并|已合|已修复|已发|搞定了|已完成/i;

interface PendingChatBucket {
  chatId: string;
  anchor: string;
  ring: VisibilityRing;
  threadRef: string;
  messages: Array<{ msgId: string; sender: string; text: string; tsMs: number }>;
  timer?: ReturnType<typeof setTimeout>;
}

/**
 * Stage 2B Side-Channel Chat Observer:
 * 1. Real-time thread wakeup: immediately wakes active Tasks bound to `chatId:rootId/anchor`
 *    when a reviewer replies LGTM/changes or Owner replies merged/done in the original thread.
 * 2. Shared URL auto-ingest: extracts document/minute URLs shared in watched chats (deduped).
 * 3. Debounced conversation batching: coalesces burst messages from allowlisted chats into
 *    `IngestionPipeline` (always strictly scoped to `chat_local:<chatId>` or `owner_private`).
 */
export class ChatStreamIngestionObserver {
  private readonly watchSet: Set<string>;
  private readonly batchDebounceMs: number;
  private readonly buckets = new Map<string, PendingChatBucket>();
  private readonly seenUrls = new Map<string, number>();

  constructor(private readonly opts: ChatStreamObserverOptions) {
    this.watchSet = new Set((opts.watchChatIds ?? []).map((s) => s.trim()).filter(Boolean));
    this.batchDebounceMs = opts.batchDebounceMs ?? 20_000;
  }

  asObserver(): ChatEventObserver {
    return async (event) => {
      await this.handleEvent(event);
    };
  }

  async handleEvent(event: InboundMessageEvent): Promise<void> {
    if (event.flags.isGatewayEcho || event.sender.isBot) return;
    // Never ingest historical `catchup` backfills or stale messages (> 10 minutes old) as live todos/docs
    if (event.source === "catchup") return;
    if (event.eventTimeMs > 0 && Date.now() - event.eventTimeMs > 10 * 60_000) return;

    const text = (event.message.content ?? "").trim();
    if (!text) return;

    // Skip manual cognitive commands (already handled synchronously by OwnerCommandInterceptor)
    if (parseManualCommand(text)) return;

    const chatId = event.message.chatId;
    const threadKey = event.message.rootId || event.message.anchor || "main";
    const threadRef = `${chatId}:${threadKey}`;
    const sourceRef = `msg:${chatId}:${event.message.msgId}`;

    // 1. Real-time thread wakeup for any active Task bound to this thread (0 debounce!)
    await this.checkThreadWakeup(event, threadRef, text);

    // 2. Check chat allowlist for passive ingestion
    if (!this.isChatWatched(event)) return;
    if (this.opts.tasks.isSourceIgnored(sourceRef)) return;

    const ring: VisibilityRing = event.conversation.isSelfChat
      ? "owner_private"
      : `chat_local:${chatId}`;

    // 3. Auto-ingest shared URLs ONLY in Owner self-chat (avoid auto-ingesting random third-party links shared in colleague DMs)
    if (event.conversation.isSelfChat) {
      const urls = text.match(URL_RE) ?? [];
      for (const rawUrl of urls) {
        const cleanUrl = rawUrl.replace(/[),.;!?]+$/, "");
        const dedupeKey = `${chatId}:${cleanUrl}`;
        const lastTs = this.seenUrls.get(dedupeKey) ?? 0;
        if (Date.now() - lastTs < 60_000) continue;
        this.seenUrls.set(dedupeKey, Date.now());
        void this.tryIngestUrl(cleanUrl, ring, chatId, event.sender.name || event.sender.id);
      }
    }

    // 4. Coalesce conversation burst for background extraction
    const bucketKey = `${chatId}:${threadKey}`;
    let bucket = this.buckets.get(bucketKey);
    if (!bucket) {
      bucket = { chatId, anchor: threadKey, ring, threadRef, messages: [] };
      this.buckets.set(bucketKey, bucket);
    }
    bucket.messages.push({
      msgId: event.message.msgId,
      sender: event.sender.name || event.sender.id,
      text,
      tsMs: event.eventTimeMs,
    });

    if (bucket.timer) clearTimeout(bucket.timer);
    bucket.timer = setTimeout(() => {
      void this.flushBucket(bucketKey);
    }, this.batchDebounceMs);
    bucket.timer.unref?.();
  }

  /** Flushes all pending debounced chat buckets immediately (useful in tests & graceful shutdown). */
  async flushAll(): Promise<void> {
    const keys = [...this.buckets.keys()];
    for (const key of keys) {
      await this.flushBucket(key);
    }
  }

  stop(): void {
    for (const b of this.buckets.values()) {
      if (b.timer) clearTimeout(b.timer);
    }
    this.buckets.clear();
  }

  private async checkThreadWakeup(
    event: InboundMessageEvent,
    threadRef: string,
    text: string
  ): Promise<void> {
    const bound = this.opts.tasks.findActiveByThreadRef(threadRef);
    if (bound.length === 0) return;

    const ownerIds = this.opts.policy.getConfig().ownerIds ?? [];
    const isOwner = ownerIds.includes(event.sender.id);

    let kind: string | null = null;
    if (CR_APPROVED_RE.test(text)) {
      kind = "cr_approved";
    } else if (CR_CHANGES_RE.test(text)) {
      kind = "cr_changes_requested";
    } else if (isOwner && COMPLETED_RE.test(text)) {
      kind = "owner_completed";
    } else {
      kind = "thread_message";
    }

    const beforePending = new Set(
      bound.map((t) => String(t.artifacts.pendingInboxId ?? "")).filter(Boolean)
    );
    const woken = await this.opts.taskRunner.dispatchEvent({
      eventId: `msg:${event.message.msgId}`,
      source: "thread_reply",
      threadRef,
      kind,
      payload: {
        msgId: event.message.msgId,
        senderId: event.sender.id,
        senderName: event.sender.name,
        text,
      },
    });

    // Notify OwnerBot if thread wakeup produced a new Inbox item (e.g. merge_ready!)
    const newInboxIds: string[] = [];
    for (const t of woken) {
      const pendingId = typeof t.artifacts.pendingInboxId === "string" ? t.artifacts.pendingInboxId : "";
      if (pendingId && !beforePending.has(pendingId)) {
        newInboxIds.push(pendingId);
      }
    }
    if (newInboxIds.length > 0 && this.opts.onInboxItemsCreated) {
      await this.opts.onInboxItemsCreated(newInboxIds);
    }
  }

  private isChatWatched(event: InboundMessageEvent): boolean {
    if (event.conversation.isSelfChat) return true;
    if (
      this.opts.watchInternalDms &&
      event.message.chatType === "p2p" &&
      !event.conversation.isExternal
    ) {
      return true;
    }
    const chatId = event.message.chatId;
    if (this.watchSet.has("*") || this.watchSet.has(chatId)) return true;
    if (this.opts.includePolicyGroups) {
      const scopes = this.opts.policy.getConfig().scopes ?? {};
      for (const ids of Object.values(scopes)) {
        if (Array.isArray(ids) && ids.includes(chatId)) return true;
      }
    }
    return false;
  }

  private async tryIngestUrl(
    url: string,
    ring: VisibilityRing,
    chatId: string,
    author: string
  ): Promise<void> {
    try {
      const report = await this.opts.ingestion.ingestUri(url, {
        defaultRing: ring,
        chatId,
        author,
      });
      if (report.inboxCreated.length > 0 && this.opts.onInboxItemsCreated) {
        await this.opts.onInboxItemsCreated(report.inboxCreated);
      }
    } catch {
      // Unsupported URLs (e.g. random links without a matching SourceFetcher) are silently skipped
    }
  }

  private async flushBucket(bucketKey: string): Promise<void> {
    const bucket = this.buckets.get(bucketKey);
    if (!bucket) return;
    if (bucket.timer) clearTimeout(bucket.timer);
    this.buckets.delete(bucketKey);
    if (bucket.messages.length === 0) return;

    const firstId = bucket.messages[0]!.msgId;
    const lastId = bucket.messages[bucket.messages.length - 1]!.msgId;
    const combined = bucket.messages.map((m) => `${m.sender}: ${m.text}`).join("\n");

    try {
      const report = await this.opts.ingestion.ingest({
        sourceType: "conversation",
        sourceId: `chat:${bucket.chatId}:${firstId}..${lastId}`,
        sourceRef: `msg:${bucket.chatId}:${lastId}`,
        ring: bucket.ring,
        chatId: bucket.chatId,
        threadRef: bucket.threadRef,
        text: combined,
      });
      if (report.inboxCreated.length > 0 && this.opts.onInboxItemsCreated) {
        await this.opts.onInboxItemsCreated(report.inboxCreated);
      }
    } catch (err) {
      console.error(`[chat-stream-observer] flush failed for ${bucketKey}:`, err);
    }
  }
}
