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
  tasks?: TaskStore;
  /** Allowlisted internal CR group chatIds (e.g. R&D CR group) where `agent_workflow` may open a new top-level CR topic. */
  crGroupChatIds?: string[];
  /** Called when `agent_workflow` opens a new top-level topic so `topicPresence` is activated for follow-up CR replies. */
  onTopicCreated?: (chatId: string, msgId: string) => void;
  /** Called on merge/completion when the task originated in another chat so Owner gets a 1-click closing reply draft for the original requester. */
  onCreateFollowUpDraft?: (args: {
    chatId: string;
    anchor: string;
    text: string;
    reason: string;
    traceId: string;
  }) => Promise<void> | void;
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
      const runNonce = randomUUID().slice(0, 8);
      const sessionKey = `task_exec:${task.id}`;
      const originChatId =
        typeof task.artifacts.originChatId === "string" && task.artifacts.originChatId
          ? task.artifacts.originChatId
          : task.chatId;
      const originThreadRef =
        typeof task.artifacts.originThreadRef === "string" && task.artifacts.originThreadRef
          ? task.artifacts.originThreadRef
          : task.threadRef;
      const crTargets = (opts.crGroupChatIds ?? []).map((s) => s.trim()).filter(Boolean);
      const primaryCrGroup = crTargets[0];
      const allowedTargetSet = new Set<string>([
        ...(originChatId ? [originChatId] : []),
        ...crTargets,
      ]);
      const defaultAnchor =
        task.threadRef && task.threadRef.includes(":")
          ? task.threadRef.slice(task.threadRef.indexOf(":") + 1) || "main"
          : "main";
      const alreadyInCrThread = Boolean(
        originChatId &&
          primaryCrGroup &&
          originChatId === primaryCrGroup &&
          defaultAnchor !== "main"
      );
      let sendAttemptCount = 0;
      let sentToChatCount = 0;
      let lastSendError = "";
      let createdCrThreadRef: string | undefined =
        typeof task.artifacts.crThreadRef === "string" ? task.artifacts.crThreadRef : undefined;

      const tools: SessionTool[] = [];
      if (opts.gateway && allowedTargetSet.size > 0) {
        const gw = opts.gateway;
        tools.push({
          definition: {
            name: "send_message",
            description: primaryCrGroup
              ? `Send a message to the current task chat OR open a new top-level CR topic in the authorized R&D CR group (target_chat_id="${primaryCrGroup}", reply_mode="plain"). Supports real @mentions via \`mentions\`.`
              : "Post your progress or MR / test report back to the original authorized chat/thread. Supports real @mentions via `mentions`.",
            inputSchema: {
              type: "object",
              properties: {
                text: { type: "string", description: "Message text to send." },
                target_chat_id: {
                  type: "string",
                  description: `Optional target chatId (allowed: ${[...allowedTargetSet].join(", ")}). Pass "${primaryCrGroup ?? originChatId ?? ""}" with reply_mode="plain" to open a new CR topic.`,
                },
                reply_mode: {
                  type: "string",
                  enum: ["plain", "thread"],
                  description: "Use 'plain' to create a new top-level topic in the CR group, or 'thread' to reply inside an existing thread.",
                },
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
            const requestedTarget =
              typeof args.target_chat_id === "string" && args.target_chat_id.trim()
                ? args.target_chat_id.trim()
                : undefined;
            const destChatId = requestedTarget ?? originChatId ?? primaryCrGroup;
            if (!destChatId || !allowedTargetSet.has(destChatId)) {
              return mcpError(`target_chat_not_allowed:${destChatId ?? "none"}`);
            }
            const isCrGroup = crTargets.includes(destChatId);
            const isCrossChat = Boolean(originChatId && destChatId !== originChatId);
            const existingCrAnchor =
              createdCrThreadRef && createdCrThreadRef.startsWith(`${destChatId}:`)
                ? createdCrThreadRef.slice(destChatId.length + 1)
                : "";
            // If this task ALREADY originated inside an active thread of the CR group, stay inside that thread
            // instead of splitting into a duplicate top-level topic.
            const replyMode: "plain" | "thread" =
              alreadyInCrThread && destChatId === originChatId
                ? "thread"
                : args.reply_mode === "plain"
                  ? "plain"
                  : existingCrAnchor
                    ? "thread"
                    : isCrossChat
                      ? "plain"
                      : args.reply_mode === "thread"
                        ? "thread"
                        : defaultAnchor !== "main"
                          ? "thread"
                          : "plain";
            const destAnchor =
              replyMode === "plain" ? "main" : existingCrAnchor || defaultAnchor;

            const rawMentions = Array.isArray(args.mentions) ? args.mentions : [];
            const mentions = rawMentions
              .filter((m): m is Record<string, unknown> => Boolean(m && typeof m === "object"))
              .map((m) => ({
                userId: String(m.user_id ?? m.userId ?? "").trim(),
                name: typeof m.name === "string" ? m.name.trim() : undefined,
              }))
              .filter((m) => m.userId.length > 0);
            sendAttemptCount += 1;
            const res = await gw.sendMessage({
              chatId: destChatId,
              anchor: destAnchor,
              replyMode,
              format: resolveOutboundFormat(text),
              text,
              mentions: mentions.length > 0 ? mentions : undefined,
              idempotencyKey: `task:${task.id}:${runNonce}:send:${sendAttemptCount}`,
              markAgentSent: true,
            });
            if (res.delivered) {
              sentToChatCount += 1;
              lastSendError = "";
            } else {
              lastSendError = res.errorCode ?? "send_failed";
            }
            if (res.delivered && res.msgId && replyMode === "plain" && isCrGroup) {
              opts.onTopicCreated?.(destChatId, res.msgId);
              createdCrThreadRef = `${destChatId}:${res.msgId}`;
              opts.tasks?.update(task.id, {
                threadRef: createdCrThreadRef,
                artifactsMerge: {
                  originChatId,
                  originThreadRef,
                  crThreadRef: createdCrThreadRef,
                },
                logEntry: {
                  event: "cr_topic_opened",
                  detail: `Opened CR topic ${createdCrThreadRef}`,
                },
              });
            }
            return res.delivered
              ? mcpOkJson({ ok: true, msgId: res.msgId, chatId: destChatId })
              : mcpError(res.errorCode ?? "send_failed");
          },
        });
        if (gw.listChatMembers) {
          tools.push({
            definition: {
              name: "list_chat_members",
              description: `Look up member user_ids for @mentions in allowed chats (${[...allowedTargetSet].join(", ")}).`,
              inputSchema: {
                type: "object",
                properties: {
                  chat_id: {
                    type: "string",
                    description: `Optional target chatId (allowed: ${[...allowedTargetSet].join(", ")}).`,
                  },
                  query: { type: "string" },
                  limit: { type: "number" },
                },
              },
            },
            handler: async (args) => {
              const reqChat =
                typeof args.chat_id === "string" && args.chat_id.trim()
                  ? args.chat_id.trim()
                  : undefined;
              const lookupChatId =
                reqChat && allowedTargetSet.has(reqChat)
                  ? reqChat
                  : primaryCrGroup ?? originChatId;
              if (!lookupChatId) return mcpError("chat_id_required");
              const members = await gw.listChatMembers!(
                lookupChatId,
                typeof args.query === "string" ? args.query : undefined,
                typeof args.limit === "number" ? args.limit : 20
              );
              return mcpOkJson({ chatId: lookupChatId, members });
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
              primaryCrGroup
                ? createdCrThreadRef
                  ? `CR follow-up workflow: an active CR topic already exists (${createdCrThreadRef}). After addressing reviewer feedback and pushing updates, reply inside that existing CR topic using \`send_message(target_chat_id="${primaryCrGroup}", reply_mode="thread", mentions=...)\` — do NOT open a duplicate CR topic.`
                  : alreadyInCrThread
                    ? `CR workflow: this task ALREADY lives in an active thread of the R&D CR group (${originThreadRef}). After tests pass and the MR is created, call \`list_chat_members(chat_id="${primaryCrGroup}")\` and \`send_message(target_chat_id="${primaryCrGroup}", reply_mode="thread", mentions=...)\` to post the MR link & summary directly inside THIS existing thread.`
                    : `CR workflow: after tests pass and the MR is created, call \`list_chat_members(chat_id="${primaryCrGroup}")\` to fetch reviewer user_ids and call \`send_message(target_chat_id="${primaryCrGroup}", reply_mode="plain", mentions=...)\` to open a dedicated CR topic in the R&D CR group. Do NOT send a premature "all done" message to the original requester before CR & merge complete.`
                : tools.length > 0
                  ? "When your MR and verification are ready, call `send_message` (and `list_chat_members` for real @mentions if reviewers are specified) to sync the result back to the original chat thread."
                  : "",
              "If you determine this task cannot be completed safely or lacks required info, explicitly start your reply with `CANNOT_DO:` followed by your partial findings.",
            ]
              .filter(Boolean)
              .join("\n"),
            mode: "append",
          },
          metadata: { taskId: task.id, strategy: "agent_workflow", chatId: originChatId },
        },
        prompt: [
          `Task: ${task.title}`,
          `Category: ${task.category} | Priority: ${task.priority}`,
          task.project ? `Project/Repo: ${task.project}` : "",
          originChatId ? `Origin Chat: ${originChatId}` : "",
          primaryCrGroup ? `Authorized CR Group: ${primaryCrGroup}` : "",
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

      const cannotDoMatch = out.match(/(?:^|[\r\n\s])CANNOT_DO:\s*([\s\S]*)/i);
      const mrMatch = out.match(
        /https?:\/\/[^\s<>()（）\[\]【】，。,;；"'`]+(?:merge_requests|pull|mr)[^\s<>()（）\[\]【】，。,;；"'`]*/i
      );

      if (cannotDoMatch && !mrMatch) {
        const findings = (cannotDoMatch[1] ?? out).trim();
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

      // Stay silent on normal completion when the CR / sync message was already delivered to chat.
      // Only whisper Owner on genuine exceptions: mid-text CANNOT_DO blocker, send failure, or unsent summary.
      const needsOwnerAlert = Boolean(cannotDoMatch) || sentToChatCount === 0;
      if (opts.ownerNotify && needsOwnerAlert) {
        const title = cannotDoMatch
          ? `后台开发任务有阻断需核对：${task.title}`
          : sendAttemptCount > 0
            ? `后台开发任务群同步发送失败：${task.title}`
            : `后台开发任务尚未同步群聊：${task.title}`;
        const deliveryLine =
          sentToChatCount > 0
            ? `已向群/话题发出 ${sentToChatCount} 条同步消息，但仍有未完成阻断项：`
            : sendAttemptCount > 0
              ? `⚠️ 尝试发群通知失败（${lastSendError || "send_failed"}），**尚未发到原话题/研发群**，请核对后补发：`
              : "尚未向群里发消息，请核对下方摘要：";
        const bodyExcerpt = cannotDoMatch
          ? (cannotDoMatch[1] ?? out).trim().slice(0, 600)
          : out.slice(0, 600);
        void opts.ownerNotify
          .notify({
            kind: "whisper",
            title,
            body: [
              mrMatch ? `MR: ${mrMatch[0]}` : "",
              createdCrThreadRef ? `已在研发群新开 CR 话题: ${createdCrThreadRef}` : "",
              deliveryLine,
              bodyExcerpt,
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
          originChatId,
          originThreadRef,
          ...(createdCrThreadRef ? { crThreadRef: createdCrThreadRef } : {}),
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
        // Closing loop: if the bug originated from another requester/chat (different from the CR group),
        // generate a 1-click Draft Approval card so Owner can reply back to the original requester cleanly!
        const originChatId =
          typeof task.artifacts.originChatId === "string" ? task.artifacts.originChatId : "";
        const crThreadRef =
          typeof task.artifacts.crThreadRef === "string" ? task.artifacts.crThreadRef : "";
        const crChatId = crThreadRef.includes(":")
          ? crThreadRef.slice(0, crThreadRef.indexOf(":"))
          : "";
        const originThreadRef =
          typeof task.artifacts.originThreadRef === "string" ? task.artifacts.originThreadRef : "";
        const originAnchor =
          originThreadRef.includes(":")
            ? originThreadRef.slice(originThreadRef.indexOf(":") + 1) || "main"
            : "main";
        const needsFollowUp =
          Boolean(originChatId && crChatId) &&
          (originChatId !== crChatId ||
            (originAnchor !== "main" && originThreadRef !== crThreadRef));
        if (needsFollowUp && opts.onCreateFollowUpDraft) {
          const mrUrl = typeof task.artifacts.mrUrl === "string" ? task.artifacts.mrUrl : "";
          const draftText = [
            `之前反馈的「${task.title}」已修复完成并通过 CR 合入${mrUrl ? `（MR：${mrUrl}）` : ""}。`,
            "如果这边有需要同步复测或确认的，随时跟我说～",
          ].join("");
          await opts.onCreateFollowUpDraft({
            chatId: originChatId,
            anchor: originAnchor,
            text: draftText,
            reason: `任务 ${task.id} 已合入关闭，待同步回原提问会话`,
            traceId: `task_close:${task.id}`,
          });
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
      exit: "record_in_progress";
      title: string;
      detail?: string;
      category?: string;
      priority?: TaskPriority;
      project?: string;
      chatId?: string;
      threadRef?: string;
      sourceRef?: string;
      ring: VisibilityRing;
      mrUrl?: string;
      status?: "in_progress" | "waiting_external";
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

const MR_URL_EXTRACT_RE =
  /https?:\/\/[^\s<>()（）\[\]【】，。,;；"'`]+(?:merge_requests|pull|mr)\/\d+/gi;
const MR_NUM_TOKEN_RE = /(?:^|[\s（(【\[`"'：:，,])!(\d{2,6})(?=$|[\s）)】\]`"'：:，,。.\/])/g;

function normalizeMrUrl(url: string): string {
  return url.trim().replace(/[),.;!?]+$/, "").replace(/\/+$/, "").toLowerCase();
}

function extractMrSignals(texts: Array<string | undefined>): {
  urls: Set<string>;
  numbers: Set<string>;
} {
  const urls = new Set<string>();
  const numbers = new Set<string>();
  for (const raw of texts) {
    if (!raw) continue;
    for (const m of raw.matchAll(MR_URL_EXTRACT_RE)) {
      const norm = normalizeMrUrl(m[0]);
      urls.add(norm);
      const numMatch = norm.match(/\/(\d+)$/);
      if (numMatch?.[1]) numbers.add(numMatch[1]);
    }
    for (const m of raw.matchAll(MR_NUM_TOKEN_RE)) {
      if (m[1]) numbers.add(m[1]);
    }
  }
  return { urls, numbers };
}

function isNonMainThreadRef(threadRef?: string): threadRef is string {
  const trimmed = threadRef?.trim();
  if (!trimmed) return false;
  if (trimmed === "main" || trimmed.endsWith(":main")) return false;
  return true;
}

/**
 * Finds an existing active Task that represents the same ongoing thread or MR/PR,
 * preventing duplicate tasks & duplicate Inbox cards across CR follow-ups and handoffs.
 */
function findReusableActiveTask(
  tasks: TaskStore,
  input: {
    threadRef?: string;
    mrUrl?: string;
    title?: string;
    detail?: string;
    findingsSummary?: string;
    artifacts?: Record<string, unknown>;
  }
): { task: TaskRecord; matchedBy: "thread_ref" | "mr_url" | "mr_number" } | undefined {
  // 1. Exact non-main threadRef match (same group topic / CR thread)
  if (isNonMainThreadRef(input.threadRef)) {
    const byThread = tasks.findActiveByThreadRef(input.threadRef);
    if (byThread.length > 0) {
      // Prefer the earliest / primary task that already carries an mrUrl
      const preferred =
        byThread.find((t) => typeof t.artifacts.mrUrl === "string" && t.artifacts.mrUrl) ??
        byThread[0]!;
      return { task: preferred, matchedBy: "thread_ref" };
    }
  }

  // 2. MR URL or `!NNNN` number match across active tasks
  const inputMrUrl =
    input.mrUrl ??
    (typeof input.artifacts?.mrUrl === "string" ? input.artifacts.mrUrl : undefined);
  const sig = extractMrSignals([
    inputMrUrl,
    input.title,
    input.detail,
    input.findingsSummary,
  ]);
  if (sig.urls.size === 0 && sig.numbers.size === 0) return undefined;

  const active = tasks.listActiveInternal({ limit: 200 });
  for (const cand of active) {
    const candMrUrl =
      typeof cand.artifacts.mrUrl === "string" ? cand.artifacts.mrUrl : undefined;
    const candSig = extractMrSignals([
      candMrUrl,
      cand.title,
      cand.detail,
      typeof cand.artifacts.executionSummary === "string"
        ? cand.artifacts.executionSummary
        : undefined,
    ]);
    for (const u of sig.urls) {
      if (candSig.urls.has(u)) return { task: cand, matchedBy: "mr_url" };
    }
    for (const n of sig.numbers) {
      if (candSig.numbers.has(n)) return { task: cand, matchedBy: "mr_number" };
    }
  }
  return undefined;
}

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

  const extractedInputMr = (() => {
    const explicit =
      ("mrUrl" in input ? input.mrUrl : undefined) ??
      (typeof input.artifacts?.mrUrl === "string" ? input.artifacts.mrUrl : undefined);
    if (explicit) return explicit;
    const sig = extractMrSignals([
      input.title,
      input.detail,
      "findingsSummary" in input ? input.findingsSummary : undefined,
    ]);
    return [...sig.urls][0];
  })();

  const reusable = findReusableActiveTask(deps.tasks, {
    threadRef: input.threadRef,
    mrUrl: extractedInputMr,
    title: input.title,
    detail: input.detail,
    findingsSummary: "findingsSummary" in input ? input.findingsSummary : undefined,
    artifacts: input.artifacts,
  });

  if (input.exit === "record_in_progress") {
    const nextStatus = input.status ?? (extractedInputMr ? "waiting_external" : "in_progress");
    const task =
      reusable?.task ??
      deps.tasks.upsert({
        title: input.title,
        detail: input.detail,
        category: input.category ?? "bugfix",
        priority: input.priority ?? "p1",
        project: input.project,
        executor: "agent",
        strategy: "agent_workflow",
        chatId: input.chatId,
        threadRef: input.threadRef,
        sourceRef: input.sourceRef,
        ring: input.ring,
        artifacts: {
          ...(input.chatId ? { originChatId: input.chatId } : {}),
          ...(input.threadRef ? { originThreadRef: input.threadRef } : {}),
          ...(extractedInputMr ? { mrUrl: extractedInputMr } : {}),
          ...(input.artifacts ?? {}),
        },
      }).task;
    if (!task) return { task: null };
    const updated = deps.tasks.update(task.id, {
      status: nextStatus,
      executor: "agent",
      strategy: "agent_workflow",
      ...(isNonMainThreadRef(input.threadRef) ? { threadRef: input.threadRef } : {}),
      artifactsMerge: {
        ...(extractedInputMr ? { mrUrl: extractedInputMr } : {}),
        ...(input.artifacts ?? {}),
      },
      logEntry: {
        event: nextStatus === "waiting_external" ? "waiting_external" : "in_progress",
        strategy: "agent_workflow",
        detail: extractedInputMr
          ? `Recorded in-progress task with MR ${extractedInputMr}`
          : `Recorded in-progress task from active chat turn`,
      },
    });
    return { task: updated ?? task };
  }

  if (input.exit === "create_and_ask_approval") {
    if (reusable) {
      const existing = reusable.task;
      const pendingForTask = deps.inbox
        .listPendingInternal({ limit: 200 })
        .filter((item) => item.parentTaskId === existing.id);

      // If this task already has a pending merge_ready card, do NOT downgrade/spam with an approval card
      const existingMerge = pendingForTask.find((i) => i.kind === "merge_ready");
      if (existingMerge) {
        const updated = deps.tasks.update(existing.id, {
          artifactsMerge: {
            ...(extractedInputMr ? { mrUrl: extractedInputMr } : {}),
            ...(input.artifacts ?? {}),
            latestNotes: input.findingsSummary,
          },
          logEntry: {
            event: "triage_deduplicated",
            strategy: existing.strategy,
            detail: `Reused existing merge_ready task (${reusable.matchedBy}); suppressed duplicate ask_decision`,
          },
        });
        return { task: updated ?? existing, inboxId: existingMerge.id };
      }

      // If this task already has a pending ask_decision card, update it in place without pushing a 2nd card
      const existingAsk = pendingForTask.find((i) => i.kind === "ask_decision");
      if (existingAsk) {
        deps.inbox.updatePending(existingAsk.id, { summary: input.findingsSummary });
        const updated = deps.tasks.update(existing.id, {
          artifactsMerge: {
            ...(extractedInputMr ? { mrUrl: extractedInputMr } : {}),
            ...(input.artifacts ?? {}),
            proposedPlan: input.findingsSummary,
          },
          logEntry: {
            event: "triage_deduplicated",
            strategy: existing.strategy,
            detail: `Updated existing pending ask_decision=${existingAsk.id} in place (${reusable.matchedBy})`,
          },
        });
        return { task: updated ?? existing, inboxId: existingAsk.id };
      }

      // Reuse the same task record (do NOT create a duplicate task for the same MR/thread)
      const inb = deps.inbox.create({
        kind: "ask_decision",
        title: `请审批后续修改：${input.title}`,
        summary: input.findingsSummary,
        parentTaskId: existing.id,
        chatId: input.chatId ?? existing.chatId,
        ring: "owner_private",
        options: [
          { id: "agent_workflow", label: "🤖 批准 Agent 继续修改" },
          { id: "human_only", label: "👀 我自己处理" },
          { id: "cancel_task", label: "关闭忽略" },
        ],
      });
      deps.tasks.update(existing.id, {
        status: "waiting_inbox",
        strategy: "ask_owner",
        ...(isNonMainThreadRef(input.threadRef) ? { threadRef: input.threadRef } : {}),
        artifactsMerge: {
          ...(extractedInputMr ? { mrUrl: extractedInputMr } : {}),
          ...(input.artifacts ?? {}),
          proposedPlan: input.findingsSummary,
          pendingInboxId: inb.id,
        },
        logEntry: {
          event: "waiting_inbox",
          strategy: "ask_owner",
          detail: `Reused active task (${reusable.matchedBy}); approval_inbox=${inb.id}`,
        },
      });
      if (deps.onInboxCreated) await deps.onInboxCreated([inb.id]);
      return { task: deps.tasks.getByIdInternal(existing.id) ?? existing, inboxId: inb.id };
    }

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
      artifacts: {
        ...(extractedInputMr ? { mrUrl: extractedInputMr } : {}),
        ...(input.artifacts ?? {}),
        proposedPlan: input.findingsSummary,
      },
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
    if (reusable) {
      const existing = reusable.task;
      const pendingForTask = deps.inbox
        .listPendingInternal({ limit: 200 })
        .filter((item) => item.parentTaskId === existing.id);
      const existingCard =
        pendingForTask.find((i) => i.kind === "merge_ready") ??
        pendingForTask.find((i) => i.kind === "task_handoff");

      if (existingCard) {
        const mergedSummary = existingCard.summary.includes(input.findingsSummary.slice(0, 60))
          ? existingCard.summary
          : `${existingCard.summary}\n\n补充交接说明：${input.findingsSummary}`.slice(0, 1400);
        deps.inbox.updatePending(existingCard.id, { summary: mergedSummary });
        const updated = deps.tasks.update(existing.id, {
          artifactsMerge: {
            ...(extractedInputMr ? { mrUrl: extractedInputMr } : {}),
            ...(input.artifacts ?? {}),
            partialFindings: input.findingsSummary,
          },
          logEntry: {
            event: "handoff_deduplicated",
            strategy: existing.strategy,
            detail: `Reused existing ${existingCard.kind}=${existingCard.id} (${reusable.matchedBy}); suppressed duplicate handoff card`,
          },
        });
        return { task: updated ?? existing, inboxId: existingCard.id };
      }

      const inb = deps.inbox.create({
        kind: "task_handoff",
        title: `需你直接介入：${input.title}`,
        summary: input.findingsSummary,
        parentTaskId: existing.id,
        chatId: input.chatId ?? existing.chatId,
        ring: "owner_private",
        options: [
          { id: "takeover", label: "👀 我来接手" },
          { id: "dismiss", label: "关闭忽略" },
        ],
      });
      const updated = deps.tasks.update(existing.id, {
        status: "waiting_inbox",
        executor: "human",
        strategy: "human_only",
        ...(isNonMainThreadRef(input.threadRef) ? { threadRef: input.threadRef } : {}),
        artifactsMerge: {
          ...(extractedInputMr ? { mrUrl: extractedInputMr } : {}),
          ...(input.artifacts ?? {}),
          partialFindings: input.findingsSummary,
          pendingInboxId: inb.id,
        },
        logEntry: {
          event: "handoff",
          strategy: "human_only",
          detail: `Reused active task (${reusable.matchedBy}); handoff_inbox=${inb.id}`,
        },
      });
      if (deps.onInboxCreated) await deps.onInboxCreated([inb.id]);
      return { task: updated ?? existing, inboxId: inb.id };
    }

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
      artifacts: {
        ...(extractedInputMr ? { mrUrl: extractedInputMr } : {}),
        ...(input.artifacts ?? {}),
        partialFindings: input.findingsSummary,
      },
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
  if (reusable) {
    const updated = deps.tasks.update(reusable.task.id, {
      ...(isNonMainThreadRef(input.threadRef) ? { threadRef: input.threadRef } : {}),
      artifactsMerge: {
        ...(extractedInputMr ? { mrUrl: extractedInputMr } : {}),
        ...(input.artifacts ?? {}),
      },
      logEntry: {
        event: "create_and_run_deduplicated",
        strategy: reusable.task.strategy,
        detail: `Reused active task (${reusable.matchedBy}) instead of spawning duplicate`,
      },
    });
    const pendingInboxId =
      typeof reusable.task.artifacts.pendingInboxId === "string"
        ? reusable.task.artifacts.pendingInboxId
        : undefined;
    return { task: updated ?? reusable.task, inboxId: pendingInboxId };
  }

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
    artifacts: {
      ...(extractedInputMr ? { mrUrl: extractedInputMr } : {}),
      ...(input.artifacts ?? {}),
    },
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
