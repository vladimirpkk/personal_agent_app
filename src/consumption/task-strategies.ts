import { randomUUID } from "node:crypto";
import type { SessionRuntime } from "agent-framework-acp/kernel";
import type {
  InboxStore,
  TaskExecutionStrategy,
  TaskPriority,
  TaskRecord,
  TaskRunner,
  TaskStore,
  VisibilityRing,
} from "agent-framework-acp/presets/cognitive-memory";

export interface AgentStrategyOptions {
  runtime: SessionRuntime;
  workerId: string;
  lane?: string;
  onTaskCompleted?: (task: TaskRecord, summary: string) => Promise<void> | void;
}

/**
 * Built-in generic `agent_prep` strategy (works for PRD review, architecture research,
 * incident pre-investigation): runs a read-only ACP turn to prepare a concise draft/findings
 * report, attaches it to `task.artifacts`, and hands off cleanly to `human_only` on the SAME task.
 */
export function createAgentPrepStrategy(opts: AgentStrategyOptions): TaskExecutionStrategy {
  const lane = opts.lane ?? "autonomous";
  return {
    name: "agent_prep",
    defaultExecutor: "agent",
    async execute(task) {
      const sessionKey = `task_prep:${task.id}:${randomUUID().slice(0, 6)}`;
      try {
        const res = await opts.runtime.runTurn({
          session: {
            sessionKey,
            agent: opts.workerId,
            lane,
            systemPrompt: {
              text: "You are preparing a concise structured analysis draft for the Owner. Do NOT mutate code or send external messages. Output key findings, risks, and recommended next actions.",
              mode: "append",
            },
            metadata: { taskId: task.id, strategy: "agent_prep" },
          },
          prompt: [
            `Work Task: ${task.title}`,
            `Category: ${task.category} | Priority: ${task.priority}`,
            task.detail ? `Details:\n${task.detail}` : "",
            task.sourceRef ? `Source: ${task.sourceRef}` : "",
          ]
            .filter(Boolean)
            .join("\n\n"),
          tools: [],
          permissionEvaluator: () => "auto_deny",
        });

        const draft = res.assistantText?.trim() || "(Agent produced no prep summary)";
        return {
          kind: "handoff",
          targetStrategy: "human_only",
          targetExecutor: "human",
          reason: "prep_draft_completed",
          artifacts: { prepDraft: draft },
          notifyInbox: {
            kind: "task_handoff",
            title: `初审/调研底稿已完成：${task.title}`,
            summary: draft.slice(0, 600),
            options: [{ id: "ack", label: "收到，我来接手" }],
          },
        };
      } finally {
        try {
          opts.runtime.store.deleteSession(sessionKey);
        } catch {
          // ignore
        }
      }
    },
  };
}

/**
 * Built-in generic `agent_workflow` strategy (e.g. R&D bugfix in isolated worktree -> test -> MR -> CR):
 * 1. Executes autonomous ACP turn on `autonomous` lane
 * 2. Moves task to `waiting_external` awaiting CR approval (from thread_reply OR external MR event)
 * 3. On `cr_approved`, emits a `merge_ready` Inbox card for Owner manual Merge (never auto-merges!)
 * 4. On `merged` (via Inbox card OR thread_reply), closes Task cleanly & triggers `onTaskCompleted`
 */
export function createAgentWorkflowStrategy(opts: AgentStrategyOptions): TaskExecutionStrategy {
  const lane = opts.lane ?? "autonomous";
  return {
    name: "agent_workflow",
    defaultExecutor: "agent",
    async execute(task) {
      const sessionKey = `task_exec:${task.id}`;
      const res = await opts.runtime.runTurn({
        session: {
          sessionKey,
          agent: opts.workerId,
          lane,
          systemPrompt: {
            text: [
              "You are executing an authorized background work task.",
              "Safety rules: use an isolated git worktree + feature branch; NEVER push to default branches; NEVER auto-merge; report root cause, test evidence, and MR URL concisely.",
              "If you determine this task cannot be completed safely or lacks required info, explicitly start your reply with `CANNOT_DO:` followed by your partial findings.",
            ].join("\n"),
            mode: "append",
          },
          metadata: { taskId: task.id, strategy: "agent_workflow" },
        },
        prompt: [
          `Task: ${task.title}`,
          `Category: ${task.category} | Priority: ${task.priority}`,
          task.detail ? `Details:\n${task.detail}` : "",
          Object.keys(task.artifacts).length > 0
            ? `Prior Artifacts:\n${JSON.stringify(task.artifacts)}`
            : "",
        ]
          .filter(Boolean)
          .join("\n\n"),
      });

      const out = res.assistantText?.trim() ?? "";
      if (res.status !== "completed") {
        return { kind: "failed", error: res.error ?? `turn_${res.status}` };
      }

      if (/^CANNOT_DO:/i.test(out)) {
        const findings = out.replace(/^CANNOT_DO:\s*/i, "").trim();
        return {
          kind: "handoff",
          targetStrategy: "human_only",
          targetExecutor: "human",
          reason: "agent_reported_cannot_do",
          artifacts: { partialFindings: findings },
          notifyInbox: {
            kind: "task_handoff",
            title: `Agent 无法独立完成，需你介入：${task.title}`,
            summary: findings.slice(0, 600),
            options: [{ id: "takeover", label: "我来接手" }],
          },
        };
      }

      const mrMatch = out.match(/https?:\/\/\S+(?:merge_requests|pull|mr)\S*/i);
      return {
        kind: "waiting_external",
        waitReason: "awaiting_cr_or_external_confirmation",
        artifacts: {
          executionSummary: out.slice(0, 1500),
          ...(mrMatch ? { mrUrl: mrMatch[0] } : {}),
        },
      };
    },

    async onEvent(task, event) {
      if (event.kind === "cr_approved") {
        const mrUrl = typeof task.artifacts.mrUrl === "string" ? task.artifacts.mrUrl : "";
        return {
          kind: "waiting_inbox",
          inboxRequest: {
            kind: "merge_ready",
            title: `CR 已通过，请你确认 Merge：${task.title}`,
            summary: [
              `唤醒来源: ${event.source}`,
              mrUrl ? `MR 链接: ${mrUrl}` : "",
              typeof task.artifacts.executionSummary === "string"
                ? `执行摘要: ${task.artifacts.executionSummary.slice(0, 350)}`
                : "",
            ]
              .filter(Boolean)
              .join("\n"),
            options: [
              { id: "merged", label: "✅ 我已完成 Merge（关闭待办）" },
              { id: "hold", label: "暂缓合并" },
            ],
          },
        };
      }

      if (event.kind === "cr_changes_requested") {
        const feedback = String(event.payload?.text ?? "Reviewer requested changes");
        return {
          kind: "handoff",
          targetStrategy: "agent_workflow",
          targetExecutor: "agent",
          reason: "cr_changes_requested",
          artifacts: { lastCrFeedback: feedback },
        };
      }

      if (event.kind === "merged" || event.kind === "owner_completed") {
        const summary =
          typeof task.artifacts.executionSummary === "string"
            ? task.artifacts.executionSummary
            : `Closed via ${event.source}:${event.kind}`;
        if (opts.onTaskCompleted) {
          await opts.onTaskCompleted(task, summary);
        }
        return { kind: "completed", summary };
      }

      return { kind: "waiting_external", waitReason: `ignored_event:${event.kind}` };
    },
  };
}

// -------------------- 3-Exit Triage Contract Helper --------------------

export type TriageDecisionInput =
  | {
      exit: "create_and_run";
      title: string;
      detail?: string;
      category?: string;
      priority?: TaskPriority;
      project?: string;
      chatId?: string;
      threadRef?: string;
      sourceRef?: string;
      ring: VisibilityRing;
      artifacts?: Record<string, unknown>;
    }
  | {
      exit: "create_and_handoff";
      title: string;
      detail?: string;
      category?: string;
      priority?: TaskPriority;
      chatId?: string;
      threadRef?: string;
      sourceRef?: string;
      ring: VisibilityRing;
      findingsSummary: string;
      artifacts?: Record<string, unknown>;
    }
  | {
      exit: "redirect_no_todo";
      sourceRef: string;
      redirectedTo: string;
      reason: string;
    };

/**
 * Clean 3-exit work triage entry point unifying the 3 verified real-world scenarios:
 * 1. `create_and_run`: record Task -> route & execute via Strategy Pattern
 * 2. `create_and_handoff`: record 1 human Task with partial findings + emit 1 Inbox card
 * 3. `redirect_no_todo`: write `triaged_ignored` suppression marker (0 tasks created)
 */
export async function triageWorkItem(
  deps: {
    tasks: TaskStore;
    inbox: InboxStore;
    taskRunner: TaskRunner;
    onInboxCreated?: (ids: string[]) => Promise<void> | void;
  },
  input: TriageDecisionInput
): Promise<{ task?: TaskRecord | null; inboxId?: string; suppressed?: boolean }> {
  if (input.exit === "redirect_no_todo") {
    deps.tasks.markSourceIgnored(input.sourceRef, `redirected_to:${input.redirectedTo}:${input.reason}`);
    return { suppressed: true };
  }

  if (input.exit === "create_and_handoff") {
    const { task } = deps.tasks.upsert({
      title: input.title,
      detail: input.detail,
      category: input.category ?? "general",
      priority: input.priority ?? "p1",
      executor: "human",
      strategy: "human_only",
      chatId: input.chatId,
      threadRef: input.threadRef,
      sourceRef: input.sourceRef,
      ring: input.ring,
      artifacts: { ...(input.artifacts ?? {}), partialFindings: input.findingsSummary },
    });
    if (!task) return { task: null };

    const inb = deps.inbox.create({
      kind: "task_handoff",
      title: `需你直接介入：${task.title}`,
      summary: input.findingsSummary,
      parentTaskId: task.id,
      chatId: input.chatId,
      ring: "owner_private",
      options: [
        { id: "takeover", label: "👀 我来接手" },
        { id: "dismiss", label: "关闭忽略" },
      ],
    });
    if (deps.onInboxCreated) await deps.onInboxCreated([inb.id]);
    return { task, inboxId: inb.id };
  }

  // create_and_run
  const { task } = deps.tasks.upsert({
    title: input.title,
    detail: input.detail,
    category: input.category ?? "general",
    priority: input.priority ?? "p2",
    project: input.project,
    chatId: input.chatId,
    threadRef: input.threadRef,
    sourceRef: input.sourceRef,
    ring: input.ring,
    artifacts: input.artifacts,
  });
  if (!task) return { task: null };

  const after = await deps.taskRunner.runTask(task.id);
  const pendingInboxId =
    typeof after?.artifacts.pendingInboxId === "string" ? after.artifacts.pendingInboxId : undefined;
  if (pendingInboxId && deps.onInboxCreated) {
    await deps.onInboxCreated([pendingInboxId]);
  }
  return { task: after, inboxId: pendingInboxId };
}
