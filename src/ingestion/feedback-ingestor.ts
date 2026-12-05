import { randomUUID } from "node:crypto";
import type {
  IngestionPipeline,
  IngestionReport,
  TaskRecord,
  VisibilityRing,
} from "agent-framework-acp/presets/cognitive-memory";

export interface FeedbackIngestorOptions {
  ingestion: IngestionPipeline;
  onInboxItemsCreated?: (inboxIds: string[]) => Promise<void> | void;
}

/**
 * Stage 2B Self-Learning Feedback Plug:
 * Translates human-in-the-loop feedback into standard `RawSourceItem`s fed into `IngestionPipeline`:
 * 1. Draft Edit Diff (Agent drafted A -> Owner rewrote as B) -> proposes preference rule in Inbox
 * 2. `ask_human` / Escalation Answer -> preserves Owner decision so same question isn't asked twice
 * 3. Closed Work Task Outcome -> feeds root cause & resolution back into Wiki/Memory
 */
export class FeedbackIngestor {
  constructor(private readonly opts: FeedbackIngestorOptions) {}

  async recordDraftEditDiff(args: {
    draftId: string;
    chatId: string;
    originalText: string;
    finalText: string;
  }): Promise<IngestionReport | null> {
    const orig = args.originalText.trim();
    const fin = args.finalText.trim();
    if (!orig || !fin || orig === fin) return null;

    const text = [
      "Owner edited an agent draft reply before sending. Extract any durable communication preference or style rule as a `preference` memory.",
      "",
      `Original Agent Draft:\n${orig}`,
      "",
      `Owner Final Sent Reply:\n${fin}`,
    ].join("\n");

    const report = await this.opts.ingestion.ingest({
      sourceType: "feedback",
      sourceId: `feedback:draft_diff:${args.draftId}`,
      sourceRef: `draft:${args.draftId}`,
      ring: `chat_local:${args.chatId}`,
      chatId: args.chatId,
      title: "Draft Edit Diff Feedback",
      text,
    });
    if (report.inboxCreated.length > 0 && this.opts.onInboxItemsCreated) {
      await this.opts.onInboxItemsCreated(report.inboxCreated);
    }
    return report;
  }

  async recordEscalationAnswer(args: {
    escalationId: string;
    chatId?: string;
    question: string;
    answer: string;
    ring?: VisibilityRing;
  }): Promise<IngestionReport | null> {
    if (!args.answer.trim()) return null;
    const ring: VisibilityRing =
      args.ring ?? (args.chatId ? `chat_local:${args.chatId}` : "owner_private");

    const text = [
      "Owner answered an agent escalation (`ask_human`). Extract the durable decision or rule so the agent does not ask again.",
      `Question: ${args.question}`,
      `Owner Answer: ${args.answer}`,
    ].join("\n");

    const report = await this.opts.ingestion.ingest({
      sourceType: "feedback",
      sourceId: `feedback:escalation:${args.escalationId}`,
      sourceRef: `escalation:${args.escalationId}`,
      ring,
      chatId: args.chatId,
      title: "Owner Escalation Decision",
      text,
    });
    if (report.inboxCreated.length > 0 && this.opts.onInboxItemsCreated) {
      await this.opts.onInboxItemsCreated(report.inboxCreated);
    }
    return report;
  }

  async recordTaskOutcome(args: {
    task: TaskRecord;
    summary: string;
  }): Promise<IngestionReport | null> {
    if (!args.summary.trim()) return null;
    const text = [
      `Completed Work Task: ${args.task.title} (category=${args.task.category})`,
      args.task.detail ? `Original Detail: ${args.task.detail}` : "",
      `Resolution & Learnings:\n${args.summary}`,
      Object.keys(args.task.artifacts).length > 0
        ? `Artifacts: ${JSON.stringify(args.task.artifacts).slice(0, 1000)}`
        : "",
    ]
      .filter(Boolean)
      .join("\n");

    const report = await this.opts.ingestion.ingest({
      sourceType: "task_outcome",
      sourceId: `task_outcome:${args.task.id}:${randomUUID().slice(0, 6)}`,
      sourceRef: args.task.sourceRef ?? `task:${args.task.id}`,
      ring: args.task.ring,
      chatId: args.task.chatId,
      title: `Task Resolution: ${args.task.title}`,
      text,
    });
    if (report.inboxCreated.length > 0 && this.opts.onInboxItemsCreated) {
      await this.opts.onInboxItemsCreated(report.inboxCreated);
    }
    return report;
  }
}
