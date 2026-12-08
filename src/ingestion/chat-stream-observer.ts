import type {
  ChannelGatewayPort,
  ChatEventObserver,
  ContextMessageItem,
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
import type { TodoCuratorWorker } from "../consumption/todo-curator.js";

export interface ChatStreamObserverOptions {
  policy: PolicyEngine;
  tasks: TaskStore;
  taskRunner: TaskRunner;
  ingestion: IngestionPipeline;
  /** Dedicated Brain-Mode Todo Curator Worker (`todo-worker`) for unhandled internal DMs & manual replies. */
  todoCurator?: TodoCuratorWorker;
  /** Optional channel gateway used to fetch preceding messages / quoted parents for pronoun disambiguation. */
  gateway?: Pick<ChannelGatewayPort, "queryContext">;
  /** Max preceding messages fetched from chat history when flushing a batch (default 12; 0 disables lookback). */
  contextLookbackLimit?: number;
  /** Explicit allowlist of chatIds for passive observation (empty => self-chat + bound task threads only). */
  watchChatIds?: string[];
  /** If true, silently watch internal 1v1 DMs (`chatType === "p2p"` and `!isExternal`) to capture candidate tasks/memories into Owner Inbox without replying to the sender. */
  watchInternalDms?: boolean;
  /** If true, also passively observe any chat listed in policy.yaml chatGroups. Default false (strict opt-in). */
  includePolicyGroups?: boolean;
  /** Batch debounce window in ms for aggregating burst chat messages (default 20_000). */
  batchDebounceMs?: number;
  /** Optional callback to check whether the Owner's agent already has active topicPresence in a group thread. */
  isTopicActive?: (accountId: string, chatId: string, anchor: string) => boolean;
  /** Callback invoked when background ingestion produces new Inbox cards for Owner. */
  onInboxItemsCreated?: (inboxIds: string[]) => Promise<void> | void;
}

const URL_RE = /https?:\/\/[^\s<>()]+/gi;
const CR_APPROVED_RE = /\b(?:lgtm|approved|ship it)\b|批准|审批通过|已\s*approve|可以合|同意合并/i;
const CR_CHANGES_RE = /修改意见|改一下|没判空|边界条件|request changes|please fix|建议修改/i;
const COMPLETED_RE = /\b(?:merged|resolved|done)\b|已合并|已合|已修复|已发|搞定了|已完成/i;
const SHORT_ACK_RE =
  /^(?:好的?|收到|明白(?:了)?|知道了?|了解(?:了)?|没问题|行|嗯+|ok|okay|got it|sure|我看一下|我看看|稍等(?:一下)?|等一下|马上看|来了来了(?:[，,]?\s*稍等)?|辛苦了?|谢谢|感谢|thx|thanks)[！!。.~～，,\s]*$/i;

interface PendingChatMessage {
  msgId: string;
  sender: string;
  text: string;
  tsMs: number;
  parentId?: string;
  rootId?: string;
}

interface PendingChatBucket {
  chatId: string;
  anchor: string;
  ring: VisibilityRing;
  threadRef: string;
  messages: PendingChatMessage[];
  timer?: ReturnType<typeof setTimeout>;
}

function formatShortTs(tsMs: number): string {
  if (!Number.isFinite(tsMs) || tsMs <= 0) return "";
  const d = new Date(tsMs);
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mi = String(d.getMinutes()).padStart(2, "0");
  return `${mm}-${dd} ${hh}:${mi}`;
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
  private readonly contextLookbackLimit: number;
  private readonly buckets = new Map<string, PendingChatBucket>();
  private readonly seenUrls = new Map<string, number>();

  constructor(private readonly opts: ChatStreamObserverOptions) {
    this.watchSet = new Set((opts.watchChatIds ?? []).map((s) => s.trim()).filter(Boolean));
    this.batchDebounceMs = opts.batchDebounceMs ?? 25_000;
    this.contextLookbackLimit = Math.max(0, opts.contextLookbackLimit ?? 12);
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
    const anchor = event.message.anchor || "main";
    const threadKey = event.message.rootId || anchor;
    const threadRef = `${chatId}:${threadKey}`;
    const sourceRef = `msg:${chatId}:${event.message.msgId}`;

    // 1. Real-time thread wakeup for any active Task bound to this thread (0 debounce!)
    await this.checkThreadWakeup(event, threadRef, text);
    if (anchor !== threadKey) {
      await this.checkThreadWakeup(event, `${chatId}:${anchor}`, text);
    }

    // 2. Check chat allowlist for passive ingestion
    if (!this.isChatWatched(event)) return;
    if (this.opts.tasks.isSourceIgnored(sourceRef)) return;

    // 2b. Never run blind passive extraction (`codex-extractor`, which cannot open Feishu docs/images)
    // on messages ALREADY handled by a live foreground interactive Agent turn (group @me/topic,
    // configured 1v1 DMs, or Owner self-chat). The foreground Agent owns reading docs/images/logs
    // and calling `cog_triage_work` accurately — preventing premature or hallucinated todos!
    // In watched group chats, also ignore teammates' unrelated chatter/CRs; only passively capture
    // Owner's own manual replies (OwnerYield path).
    const isGroupChat =
      event.message.chatType === "group" || event.message.chatType === "topic_group";
    const ownerIds = this.opts.policy.getConfig().ownerIds ?? [];
    const isOwnerSender = event.sender.isSelfAccount || ownerIds.includes(event.sender.id);
    const hasCommand = Boolean(
      this.opts.policy.extractMatchingCommand(text, Boolean(event.flags.atMe))
    );
    const hasTopicPresence = Boolean(
      this.opts.isTopicActive?.(event.accountId, chatId, anchor) ||
        (threadKey !== anchor && this.opts.isTopicActive?.(event.accountId, chatId, threadKey))
    );
    const triggersOwnerInteractive =
      isOwnerSender && (Boolean(event.conversation.isSelfChat) || hasCommand || Boolean(event.flags.atMe));
    const evalRes = this.opts.policy.evaluate(event, { topicPresence: hasTopicPresence });
    const handledByForeground =
      evalRes.grant.verdict === "allow" &&
      evalRes.grant.executionMode === "interactive" &&
      !evalRes.grant.stealth &&
      (!isOwnerSender || triggersOwnerInteractive);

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

    if (handledByForeground) {
      return;
    }
    if (isGroupChat && !isOwnerSender) {
      return;
    }

    // 4. Coalesce conversation burst by actual conversation anchor (so quote-replies inside main stay with main context)
    const bucketKey = `${chatId}:${anchor}`;
    let bucket = this.buckets.get(bucketKey);
    if (!bucket) {
      bucket = { chatId, anchor, ring, threadRef: `${chatId}:${anchor}`, messages: [] };
      this.buckets.set(bucketKey, bucket);
    }
    bucket.messages.push({
      msgId: event.message.msgId,
      sender: event.sender.name || event.sender.id,
      text,
      tsMs: event.eventTimeMs,
      parentId: event.message.parentId,
      rootId: event.message.rootId,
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

    // Safety net: if historical duplicate active tasks share the exact same threadRef + mrUrl,
    // close duplicates before `cr_approved` fires so Owner never receives 2 merge_ready cards for 1 MR.
    if (kind === "cr_approved" && bound.length > 1) {
      const seenKeys = new Map<string, string>();
      for (const t of bound) {
        const rawMr = typeof t.artifacts.mrUrl === "string" ? t.artifacts.mrUrl.trim() : "";
        const dedupeKey = rawMr ? rawMr.replace(/\/+$/, "").toLowerCase() : `__thread__:${threadRef}`;
        const primaryId = seenKeys.get(dedupeKey);
        if (!primaryId) {
          seenKeys.set(dedupeKey, t.id);
        } else {
          this.opts.tasks.update(t.id, {
            status: "done",
            logEntry: {
              event: "deduplicated_on_cr_approved",
              strategy: t.strategy,
              detail: `Collapsed duplicate task into primary task ${primaryId} for ${dedupeKey}`,
            },
          });
        }
      }
    }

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

  private async buildConversationPayload(bucket: PendingChatBucket): Promise<string> {
    const newLines = bucket.messages.map((m) => {
      const replyTag = m.parentId ? ` (replying to msgId=${m.parentId})` : "";
      return `${m.sender}${replyTag}: ${m.text}`;
    });

    const queryContext = this.opts.gateway?.queryContext?.bind(this.opts.gateway);
    if (!queryContext || this.contextLookbackLimit <= 0) {
      return newLines.join("\n");
    }

    const batchIds = new Set(bucket.messages.map((m) => m.msgId));
    const quotedIds = new Set<string>();
    for (const m of bucket.messages) {
      if (m.parentId && !batchIds.has(m.parentId)) quotedIds.add(m.parentId);
      if (bucket.anchor === "main" && m.rootId && !batchIds.has(m.rootId)) {
        quotedIds.add(m.rootId);
      }
    }

    let historyItems: ContextMessageItem[] = [];
    try {
      const page = await queryContext({
        chatId: bucket.chatId,
        anchor: bucket.anchor,
        limit: Math.min(50, this.contextLookbackLimit + bucket.messages.length + 4),
      });
      const lastBatchTs = bucket.messages.reduce(
        (acc, m) => (m.tsMs > acc ? m.tsMs : acc),
        0
      );
      historyItems = (page.messages ?? [])
        .filter((m) => {
          if (!m.msgId || batchIds.has(m.msgId)) return false;
          if (!String(m.text ?? "").trim()) return false;
          if (lastBatchTs > 0 && m.timestampMs > lastBatchTs) return false;
          return true;
        })
        .sort((a, b) => (a.timestampMs ?? 0) - (b.timestampMs ?? 0))
        .slice(-this.contextLookbackLimit);
    } catch {
      // Best-effort history enrichment; never block ingestion on gateway query error
    }

    const historyIds = new Set(historyItems.map((m) => m.msgId));
    const extraQuoted: ContextMessageItem[] = [];
    let fetchedQuoted = 0;
    for (const refId of quotedIds) {
      if (historyIds.has(refId) || fetchedQuoted >= 3) continue;
      fetchedQuoted += 1;
      try {
        const page = await queryContext({
          chatId: bucket.chatId,
          messageId: refId,
          limit: 1,
        });
        const hit = page.messages?.[0];
        if (hit && String(hit.text ?? "").trim()) {
          extraQuoted.push(hit);
        }
      } catch {
        // Best-effort quoted message lookup
      }
    }

    if (historyItems.length === 0 && extraQuoted.length === 0) {
      return newLines.join("\n");
    }

    const formatCtxLine = (m: ContextMessageItem): string => {
      const ts = formatShortTs(m.timestampMs);
      const who = m.senderName || m.senderId || "unknown";
      const idTag = quotedIds.has(m.msgId) ? ` msgId=${m.msgId}` : "";
      const prefix = ts ? `[${ts}${idTag}] ` : idTag ? `[${idTag.trim()}] ` : "";
      const snippet = String(m.text ?? "").trim().replace(/\s+/g, " ").slice(0, 400);
      return `${prefix}${who}: ${snippet}`;
    };

    const sections: string[] = [];
    if (historyItems.length > 0) {
      sections.push(
        [
          "[Recent Conversation Context — reference ONLY to resolve pronouns/references; do NOT re-extract old unrelated tasks]",
          ...historyItems.map(formatCtxLine),
        ].join("\n")
      );
    }
    if (extraQuoted.length > 0) {
      sections.push(
        [
          "[Quoted Message(s) Referenced Below]",
          ...extraQuoted.map(formatCtxLine),
        ].join("\n")
      );
    }
    sections.push(
      [
        "[New Messages — extract durable memories/tasks ONLY from here, using the context above to make titles and details concrete]",
        ...newLines,
      ].join("\n")
    );
    return sections.join("\n\n");
  }

  private async flushBucket(bucketKey: string): Promise<void> {
    const bucket = this.buckets.get(bucketKey);
    if (!bucket) return;
    if (bucket.timer) clearTimeout(bucket.timer);
    this.buckets.delete(bucketKey);
    if (bucket.messages.length === 0) return;

    const firstId = bucket.messages[0]!.msgId;
    const lastId = bucket.messages[bucket.messages.length - 1]!.msgId;

    // Content-based gate: if the entire new burst consists solely of short acknowledgements (e.g. "我看一下", "好的", "收到"),
    // never spawn a duplicate task card — quietly append a progress log entry to the latest active task in this chat if one exists.
    const allShortAcks = bucket.messages.every(
      (m) => m.text.length <= 24 && !/https?:\/\//i.test(m.text) && SHORT_ACK_RE.test(m.text)
    );
    if (allShortAcks) {
      const activeInChat = this.opts.tasks.listActiveInternal?.({ chatId: bucket.chatId, limit: 1 }) ?? [];
      if (activeInChat.length > 0) {
        const latest = activeInChat[0]!;
        const ackSummary = bucket.messages.map((m) => `${m.sender}: ${m.text}`).join(" / ");
        this.opts.tasks.update(latest.id, {
          logEntry: {
            event: "progress_update",
            detail: `${ackSummary} (msg:${bucket.chatId}:${lastId})`,
          },
        });
      }
      return;
    }

    const combined = await this.buildConversationPayload(bucket);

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

    // Route unhandled internal DM / manual reply bursts to dedicated `todo-worker` (with real doc-reading & active-todo dedup)
    if (this.opts.todoCurator) {
      const docUrls = Array.from(
        new Set(
          bucket.messages
            .flatMap((m) => m.text.match(URL_RE) ?? [])
            .map((u) => u.replace(/[),.;!?]+$/, ""))
        )
      );
      this.opts.todoCurator.enqueue({
        origin: "passive_chat",
        chatId: bucket.chatId,
        anchor: bucket.anchor,
        threadRef: bucket.threadRef,
        sourceRef: `msg:${bucket.chatId}:${lastId}`,
        ring: bucket.ring,
        summary: combined,
        docUrls: docUrls.length > 0 ? docUrls : undefined,
        senderName: bucket.messages[bucket.messages.length - 1]?.sender,
      });
    }
  }
}
