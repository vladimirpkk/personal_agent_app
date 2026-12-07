import { randomUUID } from "node:crypto";
import {
  mcpError,
  mcpOkJson,
  type SessionRuntime,
  type SessionTool,
} from "agent-framework-acp/kernel";
import {
  resolveOutboundFormat,
  type ChannelGatewayPort,
  type OwnerNotifyPort,
} from "agent-framework-acp/presets/chat-proxy";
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
  gateway?: ChannelGatewayPort;
  ownerNotify?: OwnerNotifyPort;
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
      const chatId = task.chatId;
      const anchor =
        task.threadRef && task.threadRef.includes(":")
          ? task.threadRef.slice(task.threadRef.indexOf(":") + 1) || "main"
          : "main";
      let sentToChatCount = 0;

      const tools: SessionTool[] = [];
      if (opts.gateway && chatId) {
        const gw = opts.gateway;
        tools.push({
          definition: {
            name: "send_message",
            description:
              "Post your progress or MR / test report back to the original authorized chat/thread. Supports real @mentions via `mentions`.",
            inputSchema: {
              type: "object",
              properties: {
                text: { type: "string", description: "Message text to send." },
                mentions: {
                  type: "array",
                  items: {
                    type: "object",
                    properties: {
                      user_id: { type: "string" },
                      name: { type: "string" },
                    },
                    required: ["user_id"],
                  },
                },
              },
              required: ["text"],
            },
          },
          handler: async (args) => {
            const text = typeof args.text === "string" ? args.text.trim() : "";
            if (!text) return mcpError("text_required");
            const rawMentions = Array.isArray(args.mentions) ? args.mentions : [];
            const mentions = rawMentions
              .filter((m): m is Record<string, unknown> => Boolean(m && typeof m === "object"))
              .map((m) => ({
                userId: String(m.user_id ?? m.userId ?? "").trim(),
                name: typeof m.name === "string" ? m.name.trim() : undefined,
              }))
              .filter((m) => m.userId.length > 0);
            sentToChatCount += 1;
            const res = await gw.sendMessage({
              chatId,
              anchor,
              replyMode: anchor !== "main" ? "thread" : "plain",
              format: resolveOutboundFormat(text),
              text,
              mentions: mentions.length > 0 ? mentions : undefined,
              idempotencyKey: `task:${task.id}:send:${sentToChatCount}`,
              markAgentSent: true,
            });
            return res.delivered
              ? mcpOkJson({ ok: true, msgId: res.msgId })
              : mcpError(res.errorCode ?? "send_failed");
          },
        });
        if (gw.listChatMembers) {
          tools.push({
            definition: {
              name: "list_chat_members",
              description: "Look up member user_ids in the original chat for @mentions.",
              inputSchema: {
                type: "object",
                properties: {
                  query: { type: "string" },
                  limit: { type: "number" },
                },
              },
            },
            handler: async (args) => {
              const members = await gw.listChatMembers!(
                chatId,
                typeof args.query === "string" ? args.query : undefined,
                typeof args.limit === "number" ? args.limit : 20
              );
              return mcpOkJson({ members });
            },
          });
        }
      }

      const res = await opts.runtime.runTurn({
        session: {
          sessionKey,
          agent: opts.workerId,
          lane,
          systemPrompt: {
            text: [
              "You are executing an Owner-approved background engineering work task.",
              "Safety rules: use an isolated git worktree + feature branch; NEVER push to default branches; NEVER auto-merge; run relevant unit tests (and isolated test-host E2E if applicable); create the MR and report root cause, test evidence, and MR URL concisely.",
              tools.length > 0
                ? "When your MR and verification are ready, call `send_message` (and `list_chat_members` for real @mentions if reviewers are specified) to sync the result back to the original chat thread."
                : "",
              "If you determine this task cannot be completed safely or lacks required info, explicitly start your reply with `CANNOT_DO:` followed by your partial findings.",
            ]
              .filter(Boolean)
              .join("\n"),
            mode: "append",
          },
          metadata: { taskId: task.id, strategy: "agent_workflow", chatId },
        },
        prompt: [
          `Task: ${task.title}`,
          `Category: ${task.category} | Priority: ${task.priority}`,
          task.project ? `Project/Repo: ${task.project}` : "",
          task.detail ? `Details:\n${task.detail}` : "",
          Object.keys(task.artifacts).length > 0
            ? `Prior Artifacts:\n${JSON.stringify(task.artifacts)}`
            : "",
        ]
          .filter(Boolean)
          .join("\n\n"),
        tools,
        permissionEvaluator: () => "auto_allow",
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
      if (opts.ownerNotify) {
        void opts.ownerNotify
          .notify({
            kind: "whisper",
            title: `后台开发任务已执行完毕：${task.title}`,
            body: [
              mrMatch ? `MR: ${mrMatch[0]}` : "",
              sentToChatCount > 0 ? `已同步回原会话（${sentToChatCount} 条消息）` : "尚未向原会话发消息，请核对下方摘要：",
              out.slice(0, 600),
            ]
              .filter(Boolean)
              .join("\n"),
            traceId: `task:${task.id}`,
          })
          .catch(() => {});
      }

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
      exit: "create_and_ask_approval";
      title: string;
      detail?: string;
      category?: string;
      priority?: TaskPriority;
      project?: string;
      chatId?: string;
      threadRef?: string;
      sourceRef?: string;
      ring: VisibilityRing;
      findingsSummary: string;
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

  if (input.exit === "create_and_ask_approval") {
    const { task } = deps.tasks.upsert({
      title: input.title,
      detail: input.detail ?? input.findingsSummary,
      category: input.category ?? "bugfix",
      priority: input.priority ?? "p1",
      project: input.project,
      executor: "human",
      strategy: "ask_owner",
      chatId: input.chatId,
      threadRef: input.threadRef,
      sourceRef: input.sourceRef,
      ring: input.ring,
      artifacts: { ...(input.artifacts ?? {}), proposedPlan: input.findingsSummary },
    });
    if (!task) return { task: null };

    const inb = deps.inbox.create({
      kind: "ask_decision",
      title: `请审批是否由 Agent 开发提 MR：${task.title}`,
      summary: input.findingsSummary,
      parentTaskId: task.id,
      chatId: input.chatId,
      ring: "owner_private",
      options: [
        { id: "agent_workflow", label: "🤖 批准 Agent 开发提 MR" },
        { id: "human_only", label: "👀 我自己处理" },
        { id: "cancel_task", label: "关闭忽略" },
      ],
    });
    deps.tasks.update(task.id, {
      status: "waiting_inbox",
      strategy: "ask_owner",
      artifactsMerge: { pendingInboxId: inb.id },
      logEntry: { event: "waiting_inbox", strategy: "ask_owner", detail: `approval_inbox=${inb.id}` },
    });
    if (deps.onInboxCreated) await deps.onInboxCreated([inb.id]);
    return { task: deps.tasks.getByIdInternal(task.id) ?? task, inboxId: inb.id };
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
