import type {
  ChannelGatewayPort,
  ChatEventInterceptor,
  InboundMessageEvent,
  PolicyEngine,
} from "agent-framework-acp/presets/chat-proxy";
import {
  parseManualCommand,
  type IngestionPipeline,
  type IngestionReport,
  type VisibilityRing,
} from "agent-framework-acp/presets/cognitive-memory";

export interface OwnerCommandInterceptorOptions {
  policy: PolicyEngine;
  gateway: ChannelGatewayPort;
  ingestion: IngestionPipeline;
  /** Optional callback notified whenever an ingestion creates pending Inbox items. */
  onInboxItemsCreated?: (inboxIds: string[]) => Promise<void> | void;
}

const LEADING_MENTION_RE = /^(?:@_user_\d+\s+|@\S+\s+)+/;

/**
 * Owner-only ChatEventInterceptor for manual cognitive production commands:
 * `/remember`, `/rule`, `/todo`, `/forget`, `/ingest <url|path>`.
 *
 * Non-owners are strictly ignored (returns `false`) to prevent memory poisoning.
 */
export function createOwnerCognitiveCommandInterceptor(
  opts: OwnerCommandInterceptorOptions
): ChatEventInterceptor {
  return async (event: InboundMessageEvent): Promise<boolean> => {
    if (event.flags.isGatewayEcho || event.sender.isBot) return false;

    const ownerIds = opts.policy.getConfig().ownerIds ?? [];
    if (!ownerIds.includes(event.sender.id)) return false;

    const normalizedText = (event.message.content ?? "")
      .trim()
      .replace(LEADING_MENTION_RE, "")
      .trim();
    const parsed = parseManualCommand(normalizedText);
    if (!parsed) return false;

    const chatId = event.message.chatId;
    const defaultRing: VisibilityRing = event.conversation.isSelfChat
      ? "owner_private"
      : `chat_local:${chatId}`;

    try {
      const report = await opts.ingestion.ingestCommand(normalizedText, {
        ring: parsed.ringOverride ?? defaultRing,
        chatId,
        author: event.sender.name || event.sender.id,
        sourceRef: `msg:${chatId}:${event.message.msgId}`,
      });

      if (!report) return false;
      if (report.inboxCreated.length > 0 && opts.onInboxItemsCreated) {
        await opts.onInboxItemsCreated(report.inboxCreated);
      }

      const replyText = formatIngestionReply(parsed.command, report);
      await opts.gateway.sendMessage({
        chatId,
        anchor: event.message.anchor,
        quoteId: event.message.msgId,
        format: "markdown",
        text: replyText,
        idempotencyKey: `cog_cmd_${event.message.msgId}`,
      });
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await opts.gateway.sendMessage({
        chatId,
        anchor: event.message.anchor,
        quoteId: event.message.msgId,
        text: `❌ 执行 /${parsed.command} 失败：${msg.slice(0, 200)}`,
        idempotencyKey: `cog_cmd_err_${event.message.msgId}`,
      });
      return true;
    }
  };
}

function formatIngestionReply(command: string, report: IngestionReport): string {
  if (report.skippedReason === "unchanged") {
    return `ℹ️ 内容未变化，已跳过重复入库（${report.sourceId}）。`;
  }
  const parts: string[] = [];
  if (report.memoriesAdded.length > 0) parts.push(`新增记忆 ${report.memoriesAdded.length} 条`);
  if (report.memoriesSuperseded.length > 0) parts.push(`更新替代旧记忆 ${report.memoriesSuperseded.length} 条`);
  if (report.memoriesRetracted.length > 0) parts.push(`已遗忘/撤回 ${report.memoriesRetracted.length} 条`);
  if (report.tasksCreated.length > 0) parts.push(`新增工作待办 ${report.tasksCreated.length} 条`);
  if (report.wikiUpdatedSlug) parts.push(`入库 Wiki：\`${report.wikiUpdatedSlug}\``);
  if (report.wikiSkippedReason === "page_human_locked") {
    parts.push("Wiki 已人工锁定（human_locked），保留原稿未覆盖");
  }
  if (report.inboxCreated.length > 0) {
    parts.push(`产生 ${report.inboxCreated.length} 条收件箱确认项（已推送手机卡片）`);
  }

  if (parts.length === 0) {
    return command === "forget"
      ? "ℹ️ 未找到匹配的活跃记忆。"
      : `ℹ️ /${command} 已处理，未产生新变更（ring: ${report.ring}）。`;
  }
  return `✅ /${command} 完成（ring: \`${report.ring}\`）：${parts.join("；")}`;
}
