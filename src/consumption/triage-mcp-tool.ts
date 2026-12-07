import {
  mcpError,
  mcpOkJson,
  type SessionTool,
} from "agent-framework-acp/kernel";
import type {
  InboxStore,
  TaskPriority,
  TaskRunner,
  TaskStore,
  VisibilityRing,
} from "agent-framework-acp/presets/cognitive-memory";
import { triageWorkItem } from "./task-strategies.js";

export interface TriageMcpToolOptions {
  tasks: TaskStore;
  inbox: InboxStore;
  taskRunner: TaskRunner;
  chatId: string;
  anchor: string;
  ring: VisibilityRing;
  /** Default sourceRef for the current turn (e.g. `msg:${chatId}:${anchor}`). */
  defaultSourceRef: string;
  onInboxCreated?: (ids: string[]) => Promise<void> | void;
}

/**
 * Controlled write MCP tool (`cog_triage_work`) mounted ONLY for authorized
 * internal/owner interactive turns (NEVER external chats or stealth observation).
 *
 * Exposes the 3 clean triage exits so the conversational Agent can seamlessly
 * hand work to Block 3 (`Task`) & Block 4 (`Inbox`):
 * 1. `create_and_run`: record 1 work task -> route via todo-policy.yaml & dynamic assessor
 * 2. `create_and_handoff`: record 1 human work task with partial findings + notify Inbox
 * 3. `redirect_no_todo`: mark sourceRef as `triaged_ignored` (0 tasks created)
 */
export function buildControlledTriageMcpTool(opts: TriageMcpToolOptions): SessionTool {
  return {
    definition: {
      name: "cog_triage_work",
      description:
        "Record the triage outcome of an investigated work request in this chat. Use ONLY when a real work issue/requirement has been diagnosed: (1) `record_in_progress` to log (or update with mrUrl) a task that THIS active conversation turn is already executing directly (e.g. Owner issued /g, /o, or @self to fix a bug / open an MR — records to 工作待办 and binds CR/merge tracking WITHOUT launching a duplicate background runner); (2) `create_and_ask_approval` to log a dev/fix task and send a 3-option approval card (Approve Agent Dev+MR / Owner Handles / Ignore) when code/MR needs Owner approval; (3) `create_and_run` to log and execute a task in the background; (4) `create_and_handoff` to hand a human-only task directly to the Owner; (5) `redirect_no_todo` when the issue belongs to another owner.",
      inputSchema: {
        type: "object",
        properties: {
          exit: {
            type: "string",
            enum: [
              "record_in_progress",
              "create_and_ask_approval",
              "create_and_run",
              "create_and_handoff",
              "redirect_no_todo",
            ],
            description: "Which of the 5 triage exits to execute.",
          },
          title: {
            type: "string",
            description: "Concise work task title (required for all task-creating exits).",
          },
          detail: {
            type: "string",
            description: "Concrete problem context, LogID, repro steps, or doc link.",
          },
          category: {
            type: "string",
            description: "Work category (e.g. knowledge_bug, bugfix, prd_review, ops, general).",
          },
          priority: {
            type: "string",
            enum: ["p0", "p1", "p2", "p3"],
            description: "Urgency priority (default p2; p1 for bugfix/approval/handoff).",
          },
          project: { type: "string", description: "Optional project or repo name." },
          mrUrl: {
            type: "string",
            description: "Optional MR/PR URL when recording or updating an in-progress dev task (for record_in_progress).",
          },
          status: {
            type: "string",
            enum: ["in_progress", "waiting_external"],
            description: "Optional task status for record_in_progress ('in_progress' while coding, 'waiting_external' once MR is posted for CR).",
          },
          findingsSummary: {
            type: "string",
            description: "Investigation findings & proposed plan/blocker (required for create_and_ask_approval / create_and_handoff).",
          },
          redirectedTo: {
            type: "string",
            description: "Person/team redirected to (required for redirect_no_todo).",
          },
          reason: {
            type: "string",
            description: "Short reason why this is not Owner's task (for redirect_no_todo).",
          },
          sourceRef: {
            type: "string",
            description: "Optional message/link source reference (defaults to current thread).",
          },
        },
        required: ["exit"],
      },
    },
    handler: async (args) => {
      const exit = String(args.exit ?? "").trim();
      const sourceRef =
        typeof args.sourceRef === "string" && args.sourceRef.trim()
          ? args.sourceRef.trim()
          : opts.defaultSourceRef;
      const threadRef = `${opts.chatId}:${opts.anchor}`;
      const priority =
        args.priority === "p0" ||
        args.priority === "p1" ||
        args.priority === "p2" ||
        args.priority === "p3"
          ? (args.priority as TaskPriority)
          : undefined;

      if (exit === "redirect_no_todo") {
        const redirectedTo = String(args.redirectedTo ?? "").trim();
        if (!redirectedTo) return mcpError("redirectedTo is required for redirect_no_todo");
        const res = await triageWorkItem(
          {
            tasks: opts.tasks,
            inbox: opts.inbox,
            taskRunner: opts.taskRunner,
            onInboxCreated: opts.onInboxCreated,
          },
          {
            exit: "redirect_no_todo",
            sourceRef,
            redirectedTo,
            reason: String(args.reason ?? "redirected_to_owner"),
          }
        );
        return mcpOkJson({ ok: true, exit, sourceRef, ...res });
      }

      const title = String(args.title ?? "").trim();
      if (!title) {
        return mcpError("title is required for record_in_progress / create_and_ask_approval / create_and_run / create_and_handoff");
      }

      if (exit === "record_in_progress") {
        const mrUrl =
          typeof args.mrUrl === "string" && args.mrUrl.trim() ? args.mrUrl.trim() : undefined;
        const status =
          args.status === "in_progress" || args.status === "waiting_external"
            ? args.status
            : undefined;
        const res = await triageWorkItem(
          {
            tasks: opts.tasks,
            inbox: opts.inbox,
            taskRunner: opts.taskRunner,
            onInboxCreated: opts.onInboxCreated,
          },
          {
            exit: "record_in_progress",
            title,
            detail: typeof args.detail === "string" ? args.detail : undefined,
            category: typeof args.category === "string" ? args.category : "bugfix",
            priority: priority ?? "p1",
            project: typeof args.project === "string" ? args.project : undefined,
            chatId: opts.chatId,
            threadRef,
            sourceRef,
            ring: opts.ring,
            mrUrl,
            status,
          }
        );
        return mcpOkJson({
          ok: true,
          exit,
          taskId: res.task?.id ?? null,
          status: res.task?.status ?? null,
          threadRef: res.task?.threadRef ?? threadRef,
        });
      }

      if (exit === "create_and_ask_approval") {
        const findingsSummary = String(args.findingsSummary ?? args.detail ?? "").trim();
        if (!findingsSummary) {
          return mcpError("findingsSummary is required for create_and_ask_approval");
        }
        const res = await triageWorkItem(
          {
            tasks: opts.tasks,
            inbox: opts.inbox,
            taskRunner: opts.taskRunner,
            onInboxCreated: opts.onInboxCreated,
          },
          {
            exit: "create_and_ask_approval",
            title,
            detail: typeof args.detail === "string" ? args.detail : undefined,
            category: typeof args.category === "string" ? args.category : "bugfix",
            priority: priority ?? "p1",
            project: typeof args.project === "string" ? args.project : undefined,
            chatId: opts.chatId,
            threadRef,
            sourceRef,
            ring: opts.ring,
            findingsSummary,
          }
        );
        return mcpOkJson({
          ok: true,
          exit,
          taskId: res.task?.id ?? null,
          executor: res.task?.executor ?? "human",
          inboxId: res.inboxId ?? null,
        });
      }

      if (exit === "create_and_handoff") {
        const findingsSummary = String(args.findingsSummary ?? args.detail ?? "").trim();
        if (!findingsSummary) {
          return mcpError("findingsSummary is required for create_and_handoff");
        }
        const res = await triageWorkItem(
          {
            tasks: opts.tasks,
            inbox: opts.inbox,
            taskRunner: opts.taskRunner,
            onInboxCreated: opts.onInboxCreated,
          },
          {
            exit: "create_and_handoff",
            title,
            detail: typeof args.detail === "string" ? args.detail : undefined,
            category: typeof args.category === "string" ? args.category : "general",
            priority: priority ?? "p1",
            chatId: opts.chatId,
            threadRef,
            sourceRef,
            ring: opts.ring,
            findingsSummary,
          }
        );
        return mcpOkJson({
          ok: true,
          exit,
          taskId: res.task?.id ?? null,
          executor: res.task?.executor ?? "human",
          inboxId: res.inboxId ?? null,
        });
      }

      if (exit === "create_and_run") {
        const res = await triageWorkItem(
          {
            tasks: opts.tasks,
            inbox: opts.inbox,
            taskRunner: opts.taskRunner,
            onInboxCreated: opts.onInboxCreated,
          },
          {
            exit: "create_and_run",
            title,
            detail: typeof args.detail === "string" ? args.detail : undefined,
            category: typeof args.category === "string" ? args.category : "general",
            priority: priority ?? "p2",
            project: typeof args.project === "string" ? args.project : undefined,
            chatId: opts.chatId,
            threadRef,
            sourceRef,
            ring: opts.ring,
          }
        );
        return mcpOkJson({
          ok: true,
          exit,
          taskId: res.task?.id ?? null,
          status: res.task?.status ?? null,
          strategy: res.task?.strategy ?? null,
          executor: res.task?.executor ?? null,
          inboxId: res.inboxId ?? null,
        });
      }

      return mcpError(`Unsupported exit: ${exit}`);
    },
  };
}
