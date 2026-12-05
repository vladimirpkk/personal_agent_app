import type { OwnerNotification } from "agent-framework-acp/presets/chat-proxy";
import type { InboxItem } from "agent-framework-acp/presets/cognitive-memory";

export interface FeishuCardPayload {
  schema: "2.0";
  config: { wide_screen_mode: boolean; update_multi: boolean };
  header: {
    template: string;
    title: { tag: "plain_text"; content: string };
  };
  body: {
    elements: Array<Record<string, unknown>>;
  };
}

/**
 * Builds a clean Feishu Schema 2.0 Interactive Card for OwnerBot:
 * - `draft_approval`: Approve / Reject buttons + optional jump link
 * - `permission_approval`: Exact ACP option buttons (Allow / Deny)
 * - `escalation` (`ask_human`): Quick option buttons + free-text input form
 * - `whisper` / `alert`: Clean informational card with jump link
 */
export function buildOwnerBotCard(notification: OwnerNotification): FeishuCardPayload {
  const headerTemplate =
    notification.kind === "permission_approval"
      ? "orange"
      : notification.kind === "escalation"
        ? "purple"
        : notification.kind === "alert"
          ? "red"
          : notification.kind === "draft_approval"
            ? "blue"
            : "indigo";

  const elements: Array<Record<string, unknown>> = [
    {
      tag: "markdown",
      content: notification.body,
    },
  ];

  if (notification.jumpUrl && /^https?:\/\//i.test(notification.jumpUrl)) {
    elements.push({
      tag: "markdown",
      content: `[↗ 查看原消息](${notification.jumpUrl})`,
    });
  }

  if (notification.kind === "draft_approval" && notification.draftId) {
    elements.push({
      tag: "column_set",
      flex_mode: "none",
      columns: [
        {
          tag: "column",
          width: "auto",
          elements: [
            {
              tag: "button",
              text: { tag: "plain_text", content: "直接发送" },
              type: "primary",
              behaviors: [
                {
                  type: "callback",
                  value: {
                    kind: "draft.approve",
                    draftId: notification.draftId,
                  },
                },
              ],
            },
          ],
        },
        {
          tag: "column",
          width: "auto",
          elements: [
            {
              tag: "button",
              text: { tag: "plain_text", content: "丢弃" },
              type: "danger",
              behaviors: [
                {
                  type: "callback",
                  value: {
                    kind: "draft.reject",
                    draftId: notification.draftId,
                  },
                },
              ],
            },
          ],
        },
      ],
    });
  }

  if (
    notification.kind === "permission_approval" &&
    notification.permissionRequestId &&
    notification.actions?.length
  ) {
    elements.push({
      tag: "column_set",
      flex_mode: "none",
      columns: notification.actions.map((act) => ({
        tag: "column",
        width: "auto",
        elements: [
          {
            tag: "button",
            text: { tag: "plain_text", content: act.label },
            type: act.style === "primary" ? "primary" : act.style === "danger" ? "danger" : "default",
            behaviors: [
              {
                type: "callback",
                value: {
                  kind: "permission.respond",
                  requestId: notification.permissionRequestId,
                  optionId: act.id,
                },
              },
            ],
          },
        ],
      })),
    });
  }

  if (notification.kind === "escalation" && notification.escalationId) {
    if (notification.actions?.length) {
      elements.push({
        tag: "column_set",
        flex_mode: "none",
        columns: notification.actions.map((act) => ({
          tag: "column",
          width: "auto",
          elements: [
            {
              tag: "button",
              text: { tag: "plain_text", content: act.label },
              type: "default",
              behaviors: [
                {
                  type: "callback",
                  value: {
                    kind: "escalation.respond",
                    escalationId: notification.escalationId,
                    chosenOptionId: act.id,
                    answer: act.label,
                  },
                },
              ],
            },
          ],
        })),
      });
    }

    elements.push({
      tag: "form",
      name: `esc_form_${notification.escalationId}`,
      elements: [
        {
          tag: "input",
          name: "owner_answer",
          placeholder: { tag: "plain_text", content: "输入给代理的指示，点提交后代理将继续处理..." },
          required: true,
        },
        {
          tag: "button",
          name: "submit_answer",
          text: { tag: "plain_text", content: "提交指示" },
          type: "primary",
          action_type: "form_submit",
          value: {
            kind: "escalation.respond",
            escalationId: notification.escalationId,
          },
        },
      ],
    });
  }

  if (notification.kind === "alert" && notification.actions?.length) {
    elements.push({
      tag: "column_set",
      flex_mode: "none",
      columns: notification.actions.map((act) => ({
        tag: "column",
        width: "auto",
        elements: [
          {
            tag: "button",
            text: { tag: "plain_text", content: act.label },
            type: act.style === "primary" ? "primary" : act.style === "danger" ? "danger" : "default",
            behaviors: [
              {
                type: "callback",
                value: {
                  kind: act.id,
                  traceId: notification.traceId,
                },
              },
            ],
          },
        ],
      })),
    });
  }

  elements.push({
    tag: "markdown",
    content: `<font color='grey'>Trace: ${notification.traceId}</font>`,
  });

  return {
    schema: "2.0",
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      template: headerTemplate,
      title: { tag: "plain_text", content: notification.title },
    },
    body: { elements },
  };
}

export function buildUpdatedStatusCard(
  original: OwnerNotification,
  statusText: string
): FeishuCardPayload {
  return {
    schema: "2.0",
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      template: "grey",
      title: { tag: "plain_text", content: original.title },
    },
    body: {
      elements: [
        { tag: "markdown", content: original.body },
        { tag: "hr" },
        { tag: "markdown", content: `**状态**: ${statusText}` },
      ],
    },
  };
}

/**
 * Builds a Feishu Schema 2.0 Interactive Card for a persistent Cognitive `InboxItem`
 * (memory conflict arbitration, rule/task confirmation, MR merge gate, handoff).
 */
export function buildInboxReviewCard(item: InboxItem): FeishuCardPayload {
  const headerTemplate =
    item.kind === "memory_conflict"
      ? "orange"
      : item.kind === "merge_ready"
        ? "green"
        : item.kind === "task_handoff"
          ? "red"
          : "purple";

  const elements: Array<Record<string, unknown>> = [
    {
      tag: "markdown",
      content: item.summary || item.title,
    },
  ];

  const options =
    item.options.length > 0
      ? item.options
      : [
          { id: "approve", label: "✅ 确认" },
          { id: "dismiss", label: "忽略" },
        ];

  elements.push({
    tag: "column_set",
    flex_mode: "none",
    columns: options.map((opt, idx) => ({
      tag: "column",
      width: "auto",
      elements: [
        {
          tag: "button",
          text: { tag: "plain_text", content: opt.label },
          type: idx === 0 ? "primary" : "default",
          behaviors: [
            {
              type: "callback",
              value: {
                kind: "inbox.resolve",
                inboxId: item.id,
                chosenOptionId: opt.id,
                optionLabel: opt.label,
                title: item.title,
                summary: item.summary,
              },
            },
          ],
        },
      ],
    })),
  });

  elements.push({
    tag: "markdown",
    content: `<font color='grey'>Inbox: ${item.id} · Kind: ${item.kind}</font>`,
  });

  return {
    schema: "2.0",
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      template: headerTemplate,
      title: { tag: "plain_text", content: `📥 ${item.title}` },
    },
    body: { elements },
  };
}

/**
 * Translates a Feishu `card.action.trigger` event payload into a framework `ControlActionEvent` payload.
 */
export function parseCardCallbackToControlAction(callbackData: Record<string, unknown>): {
  action:
    | "draft.approve"
    | "draft.reject"
    | "draft.edit_and_send"
    | "permission.respond"
    | "escalation.respond";
  payload: Record<string, unknown>;
} | null {
  const actionObj = (callbackData.action ?? callbackData) as Record<string, unknown>;
  const value = (actionObj.value ?? {}) as Record<string, unknown>;
  const formValue = (actionObj.form_value ?? {}) as Record<string, unknown>;
  const kind = String(value.kind ?? "");

  if (kind === "draft.approve" && typeof value.draftId === "string") {
    return { action: "draft.approve", payload: { draftId: value.draftId } };
  }
  if (kind === "draft.reject" && typeof value.draftId === "string") {
    return { action: "draft.reject", payload: { draftId: value.draftId } };
  }
  if (
    kind === "permission.respond" &&
    typeof value.requestId === "string" &&
    typeof value.optionId === "string"
  ) {
    return {
      action: "permission.respond",
      payload: { requestId: value.requestId, optionId: value.optionId },
    };
  }
  if (kind === "escalation.respond" && typeof value.escalationId === "string") {
    const answer =
      typeof formValue.owner_answer === "string"
        ? formValue.owner_answer
        : typeof value.answer === "string"
          ? value.answer
          : undefined;
    return {
      action: "escalation.respond",
      payload: {
        escalationId: value.escalationId,
        answer,
        chosenOptionId:
          typeof value.chosenOptionId === "string" ? value.chosenOptionId : undefined,
      },
    };
  }
  return null;
}
