import { randomUUID } from "node:crypto";
import {
  mcpError,
  mcpOkJson,
  type SessionRuntime,
  type SessionTool,
} from "agent-framework-acp/kernel";
import type {
  SourceFetcher,
  TaskPriority,
  TaskRecord,
  TaskStatus,
  TaskStore,
  VisibilityRing,
} from "agent-framework-acp/presets/cognitive-memory";
import { extractMrSignals, findReusableActiveTask } from "./task-strategies.js";

const ALLOWED_TODO_TOOL_RE =
  /(?:^|\b|_)(?:todo_list_active|todo_upsert|todo_fetch_feishu_doc)(?:\b|$)/i;

export interface TodoCuratorInput {
  /** Whether this came from foreground `brain` handoff or background unhandled chat observer. */
  origin: "brain_handoff" | "passive_chat";
  chatId: string;
  anchor: string;
  threadRef: string;
  sourceRef: string;
  ring: VisibilityRing;
  /** Factual summary (from `brain`) or raw conversation payload (from passive chat). */
  summary: string;
  titleHint?: string;
  category?: string;
  priority?: TaskPriority;
  statusHint?: "open" | "in_progress" | "waiting_external" | "done";
  mrUrl?: string;
  docUrls?: string[];
  senderName?: string;
}

export interface TodoCuratorResult {
  jobId: string;
  ok: boolean;
  workerId: string;
  actions: Array<{ action: "created" | "updated" | "closed"; taskId: string; title: string }>;
  assistantText?: string;
  error?: string;
}

export interface TodoCuratorOptions {
  runtime: SessionRuntime;
  tasks: TaskStore;
  /** Dedicated ACP worker ID (defaults to `"todo-worker"`). */
  workerId: string;
  /** Dedicated background lane (defaults to `"todo"`). */
  lane?: string;
  /** Isolated working directory for the worker. */
  cwd?: string;
  /** Optional Owner display name (so todo-worker knows who Owner is). */
  ownerDisplayName?: string;
  /** Optional read-only fetchers (e.g. FeishuDocFetcher) so todo-worker can read bare doc URLs instead of guessing. */
  fetchers?: SourceFetcher[];
}

function isNonMainThreadRef(threadRef?: string): threadRef is string {
  const trimmed = threadRef?.trim();
  return Boolean(trimmed && trimmed !== "main" && !trimmed.endsWith(":main"));
}

const TODO_CURATOR_SYSTEM_PROMPT = [
  "You are `todo-worker`, the dedicated Business Todo Curator for the Owner.",
  "Your ONLY responsibility is maintaining a clean, accurate, deduplicated business todo list.",
  "What counts as a todo: real business tickets (工单), ops/product feedback (运营/业务反馈), product requirements (需求), or explicit action requests directed at Owner.",
  "What is NOT a new todo: pure Q&A, casual chatter, polite acks, tasks owned by someone else, or CR rework/sub-steps that belong to an existing active MR/topic todo.",
  "Strict operating protocol:",
  "1. ALWAYS call `todo_list_active` FIRST to inspect all current active todos.",
  "2. If the input contains an unread Feishu/Lark doc/wiki URL and `brain` did NOT already summarize its contents, call `todo_fetch_feishu_doc` first. NEVER guess or copy an unrelated old topic from chat history onto a new link/image!",
  "3. Semantic & entity dedup: if this input is progress, follow-up, CR feedback, or closure for an EXISTING active todo (same topic, same MR, or same underlying business issue even with different wording), call `todo_upsert` WITH `task_id` to update that existing todo instead of creating a duplicate.",
  "4. Only call `todo_upsert` WITHOUT `task_id` when it is genuinely a NEW business todo for Owner.",
  "5. If the business issue is clearly resolved/closed, call `todo_upsert(task_id=..., status='done', progress_note=...)`.",
  "6. If nothing qualifies as a todo or update, make NO `todo_upsert` call and briefly explain why.",
  "7. You NEVER send chat messages and NEVER emit approval cards.",
].join("\n");

/**
 * Dedicated Brain-Mode Todo Curator Worker (`todo-worker`):
 * - Runs asynchronously on its own `todo` lane with minimal-privilege MCP tools
 * - Can read active todos + fetch Feishu doc titles/content read-only (never hallucinates from stale history)
 * - Strictly isolated: auto_deny on every non-allowlisted tool; never sends messages or approval cards.
 */
export class TodoCuratorWorker {
  private readonly lane: string;
  private readonly inflight = new Set<Promise<TodoCuratorResult>>();

  constructor(private readonly opts: TodoCuratorOptions) {
    this.lane = opts.lane ?? "todo";
  }

  get workerId(): string {
    return this.opts.workerId;
  }

  /** Enqueues an asynchronous todo curation job without blocking the foreground `brain` turn. */
  enqueue(input: TodoCuratorInput): { jobId: string; promise: Promise<TodoCuratorResult> } {
    const jobId = `todo_${randomUUID().slice(0, 8)}`;
    const p = this.process(input, jobId)
      .catch((err): TodoCuratorResult => ({
        jobId,
        ok: false,
        workerId: this.opts.workerId,
        actions: [],
        error: err instanceof Error ? err.message : String(err),
      }))
      .finally(() => {
        this.inflight.delete(p);
      });
    this.inflight.add(p);
    return { jobId, promise: p };
  }

  /** Waits for all currently queued/running todo-worker jobs (useful in tests & graceful shutdown). */
  async drain(): Promise<void> {
    while (this.inflight.size > 0) {
      await Promise.all([...this.inflight]);
    }
  }

  async process(input: TodoCuratorInput, jobId = `todo_${randomUUID().slice(0, 8)}`): Promise<TodoCuratorResult> {
    const sessionKey = `todo_curator:${jobId}`;
    const actions: TodoCuratorResult["actions"] = [];

    const tools: SessionTool[] = [
      {
        definition: {
          name: "todo_list_active",
          description:
            "List all currently active work todos (id, title, status, priority, category, threadRef, mrUrl, detail) for deduplication before creating or updating.",
          inputSchema: {
            type: "object",
            properties: {
              limit: { type: "number", description: "Max active todos to return (default 50)." },
            },
          },
        },
        handler: async (args) => {
          const limit = typeof args.limit === "number" ? Math.min(200, Math.max(1, args.limit)) : 50;
          const active = this.opts.tasks.listActiveInternal({ limit });
          return mcpOkJson({
            count: active.length,
            tasks: active.map((t) => ({
              id: t.id,
              title: t.title,
              status: t.status,
              priority: t.priority,
              category: t.category,
              executor: t.executor,
              threadRef: t.threadRef ?? null,
              mrUrl: typeof t.artifacts.mrUrl === "string" ? t.artifacts.mrUrl : null,
              detail: (t.detail ?? "").slice(0, 320),
            })),
          });
        },
      },
      {
        definition: {
          name: "todo_upsert",
          description:
            "Create a new business todo OR update/close an existing active todo (never sends approval cards). Pass `task_id` to update an existing todo; omit `task_id` ONLY for genuinely new todos.",
          inputSchema: {
            type: "object",
            properties: {
              task_id: {
                type: "string",
                description: "Existing active task ID to update/merge progress into (from todo_list_active).",
              },
              title: {
                type: "string",
                description: "Concise, concrete business todo title (required when creating a new todo).",
              },
              detail: {
                type: "string",
                description: "Concrete problem context, requester, doc URLs, or findings.",
              },
              category: {
                type: "string",
                description: "Category: ticket, ops_feedback, requirement, explicit_request, bugfix, general.",
              },
              priority: {
                type: "string",
                enum: ["p0", "p1", "p2", "p3"],
                description: "Urgency priority (default p1 for tickets/ops_feedback, p2 otherwise).",
              },
              status: {
                type: "string",
                enum: ["open", "in_progress", "waiting_external", "done"],
                description: "Optional status update (default keeps existing or 'open' for new human todos).",
              },
              mr_url: {
                type: "string",
                description: "Optional MR/PR URL associated with this todo.",
              },
              progress_note: {
                type: "string",
                description: "Short progress note to append to the task's run log.",
              },
            },
          },
        },
        handler: async (args) => {
          const explicitTaskId =
            typeof args.task_id === "string" && args.task_id.trim() ? args.task_id.trim() : undefined;
          const title = typeof args.title === "string" ? args.title.trim() : "";
          const detail = typeof args.detail === "string" ? args.detail.trim() : undefined;
          const category = typeof args.category === "string" && args.category.trim() ? args.category.trim() : undefined;
          const priority =
            args.priority === "p0" || args.priority === "p1" || args.priority === "p2" || args.priority === "p3"
              ? (args.priority as TaskPriority)
              : undefined;
          const reqStatus =
            args.status === "open" ||
            args.status === "in_progress" ||
            args.status === "waiting_external" ||
            args.status === "done"
              ? (args.status as TaskStatus)
              : undefined;
          const mrUrl =
            typeof args.mr_url === "string" && args.mr_url.trim()
              ? args.mr_url.trim()
              : input.mrUrl;
          const progressNote =
            typeof args.progress_note === "string" && args.progress_note.trim()
              ? args.progress_note.trim()
              : undefined;

          // Deterministic safety net: even if worker omits task_id, reuse active task on same threadRef or MR!
          let target: TaskRecord | null = explicitTaskId
            ? this.opts.tasks.getByIdInternal(explicitTaskId)
            : null;
          if (!target) {
            const reusable = findReusableActiveTask(this.opts.tasks, {
              threadRef: input.threadRef,
              mrUrl,
              title: title || input.titleHint,
              detail: detail ?? input.summary,
            });
            if (reusable) target = reusable.task;
          }

          if (target) {
            const nextStatus: TaskStatus =
              reqStatus ??
              (target.status === "waiting_inbox" || target.status === "waiting_external"
                ? target.status
                : target.status);
            const mergedDetail =
              detail && detail !== target.detail
                ? target.detail && !detail.includes(target.detail.slice(0, 60))
                  ? `${target.detail}\n\n[更新] ${detail}`.slice(0, 2000)
                  : detail
                : undefined;
            const updated = this.opts.tasks.update(target.id, {
              ...(nextStatus !== target.status ? { status: nextStatus } : {}),
              ...(mergedDetail ? { detail: mergedDetail } : {}),
              ...(isNonMainThreadRef(input.threadRef) && !isNonMainThreadRef(target.threadRef)
                ? { threadRef: input.threadRef }
                : {}),
              artifactsMerge: {
                ...(mrUrl ? { mrUrl } : {}),
                ...(input.docUrls?.length ? { docUrls: input.docUrls } : {}),
                lastCuratedBy: this.opts.workerId,
              },
              logEntry: {
                event: nextStatus === "done" ? "todo_closed_by_curator" : "todo_updated_by_curator",
                strategy: target.strategy,
                detail: progressNote ?? detail?.slice(0, 200) ?? `Updated by ${this.opts.workerId}`,
              },
            });
            const finalTask = updated ?? target;
            actions.push({
              action: finalTask.status === "done" ? "closed" : "updated",
              taskId: finalTask.id,
              title: finalTask.title,
            });
            return mcpOkJson({
              ok: true,
              action: finalTask.status === "done" ? "closed" : "updated",
              taskId: finalTask.id,
              status: finalTask.status,
              title: finalTask.title,
            });
          }

          if (!title) {
            return mcpError("title_required_for_new_todo");
          }
          const extractedMr =
            mrUrl ?? [...extractMrSignals([title, detail, input.summary]).urls][0];
          const upsertRes = this.opts.tasks.upsert({
            title,
            detail: detail ?? input.summary.slice(0, 1500),
            category: category ?? input.category ?? "ops_feedback",
            priority: priority ?? input.priority ?? "p1",
            executor: "human",
            strategy: "human_only",
            chatId: input.chatId,
            threadRef: input.threadRef,
            sourceRef: input.sourceRef,
            ring: input.ring,
            artifacts: {
              origin: input.origin,
              curatedBy: this.opts.workerId,
              ...(extractedMr ? { mrUrl: extractedMr } : {}),
              ...(input.docUrls?.length ? { docUrls: input.docUrls } : {}),
            },
          });
          if (!upsertRes.task) {
            return mcpOkJson({
              ok: true,
              action: "skipped",
              reason: upsertRes.skippedReason ?? "suppressed",
            });
          }
          if (reqStatus && reqStatus !== "open") {
            this.opts.tasks.update(upsertRes.task.id, {
              status: reqStatus,
              logEntry: {
                event: "todo_created_by_curator",
                strategy: "human_only",
                detail: progressNote ?? `Created with status=${reqStatus}`,
              },
            });
          }
          actions.push({
            action: "created",
            taskId: upsertRes.task.id,
            title: upsertRes.task.title,
          });
          return mcpOkJson({
            ok: true,
            action: "created",
            taskId: upsertRes.task.id,
            status: reqStatus ?? upsertRes.task.status,
            title: upsertRes.task.title,
          });
        },
      },
    ];

    if (this.opts.fetchers && this.opts.fetchers.length > 0) {
      const fetchers = this.opts.fetchers;
      tools.push({
        definition: {
          name: "todo_fetch_feishu_doc",
          description:
            "Read-only fetch of a Feishu/Lark document or wiki URL to inspect its actual title and content before recording a todo (prevents guessing from unrelated chat history).",
          inputSchema: {
            type: "object",
            properties: {
              url: { type: "string", description: "The Feishu/Lark doc, wiki, or minutes URL." },
            },
            required: ["url"],
          },
        },
        handler: async (args) => {
          const url = typeof args.url === "string" ? args.url.trim() : "";
          if (!url) return mcpError("url_required");
          const fetcher = fetchers.find((f) => f.canHandle(url));
          if (!fetcher) return mcpError("unsupported_url_for_read_only_fetch");
          try {
            const fetched = await fetcher.fetch(url);
            return mcpOkJson({
              ok: true,
              url,
              title: fetched.title ?? null,
              excerpt: (fetched.text ?? "").slice(0, 2000),
            });
          } catch (err) {
            return mcpError(
              `fetch_failed:${err instanceof Error ? err.message : String(err)}`.slice(0, 200)
            );
          }
        },
      });
    }

    const promptSections = [
      `Origin: ${input.origin}`,
      this.opts.ownerDisplayName ? `Owner: ${this.opts.ownerDisplayName}` : "",
      `Chat: ${input.chatId} | ThreadRef: ${input.threadRef} | SourceRef: ${input.sourceRef}`,
      input.senderName ? `Sender: ${input.senderName}` : "",
      input.titleHint ? `Title Hint: ${input.titleHint}` : "",
      input.category ? `Category Hint: ${input.category}` : "",
      input.priority ? `Priority Hint: ${input.priority}` : "",
      input.statusHint ? `Status Hint: ${input.statusHint}` : "",
      input.mrUrl ? `MR URL: ${input.mrUrl}` : "",
      input.docUrls?.length ? `Related Doc URLs:\n${input.docUrls.join("\n")}` : "",
      `Content / Findings:\n${input.summary}`,
    ]
      .filter(Boolean)
      .join("\n\n");

    try {
      const res = await this.opts.runtime.runTurn({
        traceId: `tr_${jobId}`,
        session: {
          sessionKey,
          agent: this.opts.workerId,
          lane: this.lane,
          cwd: this.opts.cwd,
          systemPrompt: { text: TODO_CURATOR_SYSTEM_PROMPT, mode: "append" },
          metadata: {
            ephemeralIngest: true,
            todoCurator: true,
            origin: input.origin,
            chatId: input.chatId,
            threadRef: input.threadRef,
          },
        },
        prompt: promptSections,
        tools,
        extraMcpServers: [],
        permissionEvaluator: (ctx) =>
          ALLOWED_TODO_TOOL_RE.test(ctx.toolTitle ?? "") ? "auto_allow" : "auto_deny",
      });

      this.opts.runtime.audit.recordAction({
        traceId: `tr_${jobId}`,
        sessionKey,
        category: "todo_curator",
        action: actions.length > 0 ? `todo_curator.${actions[0]!.action}` : "todo_curator.noop",
        actorId: this.opts.workerId,
        target: input.chatId,
        outcome: res.status === "completed" ? "ok" : "error",
        summary:
          actions.length > 0
            ? actions.map((a) => `${a.action}:${a.taskId} (${a.title})`).join("; ").slice(0, 200)
            : `No todo change (${res.assistantText?.slice(0, 120) ?? res.status})`,
        details: { origin: input.origin, actions, status: res.status },
      });

      return {
        jobId,
        ok: res.status === "completed",
        workerId: this.opts.workerId,
        actions,
        assistantText: res.assistantText,
        error: res.error,
      };
    } finally {
      try {
        this.opts.runtime.store.deleteSession(sessionKey);
      } catch {
        // Ignore cleanup failure
      }
    }
  }
}

export interface TodoHandoffToolOptions {
  todoCurator: TodoCuratorWorker;
  chatId: string;
  anchor: string;
  ring: VisibilityRing;
  defaultSourceRef: string;
  senderName?: string;
}

/**
 * Lightweight non-blocking MCP tool mounted on `brain`:
 * when `brain` recognizes a business ticket, ops/product feedback, requirement, or explicit request,
 * it hands the understood facts off asynchronously to `todo-worker` without blocking the reply.
 */
export function buildTodoHandoffMcpTool(opts: TodoHandoffToolOptions): SessionTool {
  return {
    definition: {
      name: "handoff_to_todo_worker",
      description:
        "Asynchronously hand a real business todo (工单 / 运营或业务反馈 / 需求 / 他人明确要求) or progress/closure update to the dedicated `todo-worker` for deduplicated recording. Returns immediately without blocking your reply and NEVER sends an approval card. Do NOT call for pure Q&A, casual chatter, or tasks belonging to someone else.",
      inputSchema: {
        type: "object",
        properties: {
          summary: {
            type: "string",
            description:
              "Concrete factual summary of what you understood (requester, problem/request, doc title/findings, next action or resolution).",
          },
          title_hint: {
            type: "string",
            description: "Optional concise business todo title.",
          },
          category: {
            type: "string",
            description: "Optional category: ticket, ops_feedback, requirement, explicit_request, bugfix, general.",
          },
          priority: {
            type: "string",
            enum: ["p0", "p1", "p2", "p3"],
            description: "Optional priority (default p1 for tickets/ops_feedback, p2 otherwise).",
          },
          status_hint: {
            type: "string",
            enum: ["open", "in_progress", "waiting_external", "done"],
            description: "Optional status hint (e.g. 'done' if already resolved, 'waiting_external' if awaiting CR/others).",
          },
          mr_url: {
            type: "string",
            description: "Optional MR/PR URL if already created.",
          },
          doc_urls: {
            type: "array",
            items: { type: "string" },
            description: "Optional list of related Feishu/Lark doc/wiki URLs.",
          },
        },
        required: ["summary"],
      },
    },
    handler: async (args) => {
      const summary = typeof args.summary === "string" ? args.summary.trim() : "";
      if (!summary) return mcpError("summary_required");
      const priority =
        args.priority === "p0" ||
        args.priority === "p1" ||
        args.priority === "p2" ||
        args.priority === "p3"
          ? (args.priority as TaskPriority)
          : undefined;
      const statusHint =
        args.status_hint === "open" ||
        args.status_hint === "in_progress" ||
        args.status_hint === "waiting_external" ||
        args.status_hint === "done"
          ? args.status_hint
          : undefined;
      const docUrls = Array.isArray(args.doc_urls)
        ? args.doc_urls.map((u) => String(u ?? "").trim()).filter(Boolean)
        : undefined;

      const { jobId } = opts.todoCurator.enqueue({
        origin: "brain_handoff",
        chatId: opts.chatId,
        anchor: opts.anchor,
        threadRef: `${opts.chatId}:${opts.anchor}`,
        sourceRef: opts.defaultSourceRef,
        ring: opts.ring,
        summary,
        titleHint: typeof args.title_hint === "string" ? args.title_hint.trim() || undefined : undefined,
        category: typeof args.category === "string" ? args.category.trim() || undefined : undefined,
        priority,
        statusHint,
        mrUrl: typeof args.mr_url === "string" ? args.mr_url.trim() || undefined : undefined,
        docUrls,
        senderName: opts.senderName,
      });

      return mcpOkJson({
        ok: true,
        queued: true,
        jobId,
        worker: opts.todoCurator.workerId,
      });
    },
  };
}
