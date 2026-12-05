import type { DatabaseSync } from "node:sqlite";
import {
  buildAccessScope,
  type InboxStore,
  type TaskRunner,
  type TaskStore,
  type VisibilityRing,
} from "agent-framework-acp/presets/cognitive-memory";
import type { OwnerBotAdapter } from "../owner-bot/owner-bot-adapter.js";

export interface CognitiveSchedulerOptions {
  db?: DatabaseSync;
  tasks: TaskStore;
  taskRunner: TaskRunner;
  inbox: InboxStore;
  ownerBot: OwnerBotAdapter;
  /** Automatically poll open priority tasks on an interval (default true when enabled). */
  enableTaskQueueLoop?: boolean;
  /** Interval in ms between priority queue polls (default 60_000). */
  taskPollIntervalMs?: number;
  /** Enable daily morning digest card sent ONLY to OwnerBot (default true). */
  enableMorningDigest?: boolean;
  /** Local hour (0-23) to send morning digest (default 9 = 09:00). */
  digestHour?: number;
  /** Callback when auto-run tasks emit new Inbox items. */
  onInboxItemsCreated?: (ids: string[]) => Promise<void> | void;
}

export interface MorningDigestSnapshot {
  dateKey: string;
  humanTasksCount: number;
  agentTasksCount: number;
  pendingInboxCount: number;
  markdown: string;
}

/**
 * Lightweight background alarm scheduler for Consumption B & D:
 * 1. Priority Work Task Queue loop (`taskRunner.runNextQueued()`)
 * 2. Daily 09:00 3-column Morning Digest card pushed ONLY to OwnerBot (`潘凯凯`)
 */
export class CognitiveScheduler {
  private taskTimer?: ReturnType<typeof setInterval>;
  private digestTimer?: ReturnType<typeof setInterval>;
  private lastDigestDateKey = "";
  private runningQueueTick = false;

  constructor(private readonly opts: CognitiveSchedulerOptions) {}

  start(): void {
    if (this.opts.enableTaskQueueLoop) {
      const intervalMs = Math.max(5_000, this.opts.taskPollIntervalMs ?? 60_000);
      this.taskTimer = setInterval(() => {
        void this.tickTaskQueue();
      }, intervalMs);
      this.taskTimer.unref?.();
    }

    if (this.opts.enableMorningDigest !== false) {
      // Check every 60s if local clock has reached the configured digest hour (sent once/day)
      this.digestTimer = setInterval(() => {
        void this.checkMorningDigest();
      }, 60_000);
      this.digestTimer.unref?.();
    }
  }

  stop(): void {
    if (this.taskTimer) {
      clearInterval(this.taskTimer);
      this.taskTimer = undefined;
    }
    if (this.digestTimer) {
      clearInterval(this.digestTimer);
      this.digestTimer = undefined;
    }
  }

  async tickTaskQueue(): Promise<number> {
    if (this.runningQueueTick) return 0;
    this.runningQueueTick = true;
    try {
      const ran = await this.opts.taskRunner.runNextQueued();
      const newInboxIds = ran
        .map((t) => (typeof t.artifacts.pendingInboxId === "string" ? t.artifacts.pendingInboxId : ""))
        .filter(Boolean);
      if (newInboxIds.length > 0 && this.opts.onInboxItemsCreated) {
        await this.opts.onInboxItemsCreated(newInboxIds);
      }
      return ran.length;
    } catch (err) {
      console.error("[cognitive-scheduler] queue tick error:", err);
      return 0;
    } finally {
      this.runningQueueTick = false;
    }
  }

  /** Compiles the 3-column Morning Digest (Owner's Tasks / Agent Progress / Pending Inbox). */
  buildMorningDigest(now = new Date()): MorningDigestSnapshot {
    const dateKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
    const baseScope = buildAccessScope({ audience: "owner_dm", actorId: "digest" });
    const allRings = new Set<VisibilityRing>(baseScope.allowedRings);
    if (this.opts.db) {
      const rows = this.opts.db
        .prepare("SELECT DISTINCT ring FROM tasks WHERE status NOT IN ('done', 'cancelled')")
        .all() as Array<{ ring?: string }>;
      for (const r of rows) {
        if (r.ring) allRings.add(r.ring as VisibilityRing);
      }
    }
    const ownerScope = { ...baseScope, allowedRings: [...allRings] };

    const activeStatuses = ["open", "in_progress", "waiting_external", "waiting_inbox"] as const;
    const allActive = this.opts.tasks.list({ status: [...activeStatuses], limit: 50 }, ownerScope);
    const humanTasks = allActive.filter((t) => t.executor === "human");
    const agentTasks = allActive.filter((t) => t.executor === "agent");
    const pendingInbox = this.opts.inbox.list({ status: "pending", limit: 20 }, ownerScope);

    const lines: string[] = [];
    lines.push(`**1. 今日我的真实待办（${humanTasks.length}）**`);
    if (humanTasks.length === 0) {
      lines.push("- 暂无待你亲自推进的工作待办 🎉");
    } else {
      for (const t of humanTasks.slice(0, 8)) {
        lines.push(`- [${t.priority.toUpperCase()}] ${t.title}（${t.category} · ${t.status}）`);
      }
    }

    lines.push("");
    lines.push(`**2. Agent 后台执行与队列（${agentTasks.length}）**`);
    if (agentTasks.length === 0) {
      lines.push("- 当前无后台运行或等待外部 CR 的 Agent 任务");
    } else {
      for (const t of agentTasks.slice(0, 6)) {
        const mr = typeof t.artifacts.mrUrl === "string" ? ` · [MR](${t.artifacts.mrUrl})` : "";
        lines.push(`- [${t.priority.toUpperCase()}/${t.status}] ${t.title}${mr}`);
      }
    }

    lines.push("");
    lines.push(`**3. 待我 3 秒拍板（收件箱 ${pendingInbox.length} 条）**`);
    if (pendingInbox.length === 0) {
      lines.push("- 收件箱已清空 ✅");
    } else {
      for (const i of pendingInbox.slice(0, 6)) {
        lines.push(`- [${i.kind}] ${i.title}`);
      }
    }

    return {
      dateKey,
      humanTasksCount: humanTasks.length,
      agentTasksCount: agentTasks.length,
      pendingInboxCount: pendingInbox.length,
      markdown: lines.join("\n"),
    };
  }

  /** Sends the Morning Digest card directly to Owner ONLY (or returns preview when `dryRun: true`). */
  async sendMorningDigest(opts: { dryRun?: boolean; now?: Date } = {}): Promise<{
    sent: boolean;
    cardMsgId?: string;
    digest: MorningDigestSnapshot;
  }> {
    const digest = this.buildMorningDigest(opts.now);
    if (opts.dryRun) {
      return { sent: false, digest };
    }
    const res = await this.opts.ownerBot.notify({
      kind: "whisper",
      title: `☀️ 每日工作晨报 · ${digest.dateKey}`,
      body: digest.markdown,
      traceId: `digest_${digest.dateKey}`,
    });
    this.lastDigestDateKey = digest.dateKey;
    return { sent: true, cardMsgId: res.cardMsgId, digest };
  }

  private async checkMorningDigest(): Promise<void> {
    const now = new Date();
    const targetHour = this.opts.digestHour ?? 9;
    if (now.getHours() !== targetHour) return;
    const digest = this.buildMorningDigest(now);
    if (this.lastDigestDateKey === digest.dateKey) return;
    // Skip empty silent mornings only if literally everything is 0
    if (
      digest.humanTasksCount === 0 &&
      digest.agentTasksCount === 0 &&
      digest.pendingInboxCount === 0
    ) {
      this.lastDigestDateKey = digest.dateKey;
      return;
    }
    try {
      await this.sendMorningDigest({ now });
    } catch (err) {
      console.error("[cognitive-scheduler] morning digest failed:", err);
    }
  }
}
