import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type {
  AcpBackend,
  AcpSessionHandle,
  AcpTurnInput,
  AcpTurnResult,
  SessionMcpEndpoint,
  TurnInputEnvelope,
} from "agent-framework-acp/kernel";
import { buildAccessScope, parseTaskPolicyYaml } from "agent-framework-acp/presets/cognitive-memory";
import { PolicyEngine, type ContextMessageItem, type InboundMessageEvent } from "agent-framework-acp/presets/chat-proxy";
import { PersonalAgentApp } from "../src/app.js";
import { createAgentWorkflowStrategy, triageWorkItem } from "../src/consumption/task-strategies.js";
import { ChatStreamIngestionObserver } from "../src/ingestion/chat-stream-observer.js";

class FullE2EMockAcp implements AcpBackend {
  turns: AcpTurnInput[] = [];
  endpoints = new Map<string, SessionMcpEndpoint>();
  extractorReply = "{}";
  workflowReply = "已修复并通过 E2E 测试，MR 链接：https://code.example.com/mr/888";
  prepReply = "PRD 初审意见：1) 接口需加限流 2) 建议分阶段灰度";

  async ensureSession(args: {
    session: { sessionKey: string; agent: string };
    sessionUuid: string;
    mcpEndpoint: SessionMcpEndpoint;
  }): Promise<AcpSessionHandle> {
    this.endpoints.set(args.session.sessionKey, args.mcpEndpoint);
    return {
      workerId: args.session.agent,
      sessionKey: args.session.sessionKey,
      sessionUuid: args.sessionUuid,
      acpSessionId: `acp_${args.sessionUuid.slice(0, 8)}`,
      resumed: false,
      rebuilt: false,
    };
  }

  async runTurn(input: AcpTurnInput): Promise<AcpTurnResult> {
    this.turns.push(input);
    const meta = input.session.metadata ?? {};
    if (input.session.agent === "codex-extractor") {
      return { stopReason: "end_turn", assistantText: this.extractorReply, cancelled: false };
    }
    if (meta.strategy === "agent_prep") {
      return { stopReason: "end_turn", assistantText: this.prepReply, cancelled: false };
    }
    if (meta.strategy === "agent_workflow") {
      return { stopReason: "end_turn", assistantText: this.workflowReply, cancelled: false };
    }
    return { stopReason: "end_turn", assistantText: "normal reply", cancelled: false };
  }

  async shutdown(): Promise<void> {}
}

test("Stage 2B + 3A/3B/3D Full E2E: Hot Context, 5 Read-Only MCPs, Chat Observer, Draft Diff, 3 Task Scenarios & Module 7 UI", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-full-e2e-"));
  const acp = new FullE2EMockAcp();

  const taskPolicy = parseTaskPolicyYaml(`
defaultStrategyChain: [ask_owner, human_only]
rules:
  - name: prd_prep
    match:
      categories: [prd_review]
    strategyChain: [agent_prep, human_only]
  - name: knowledge_bug_auto
    match:
      categories: [knowledge_bug]
      priorities: [p0, p1]
    strategyChain: [agent_workflow, agent_prep, human_only]
`);

  const app = new PersonalAgentApp({
    dbPath: ":memory:",
    acpBackend: acp,
    gatewayMode: "local-dev",
    interactiveWindowMs: 20,
    observationDebounceMs: 30,
    policy: {
      ownerIds: ["ou_owner"],
      modeDefaults: {
        interactive: {
          agent: "codex",
          profile: "collab_ro",
          stealth: false,
          requireReply: true,
          ports: ["direct_reply"],
          memoryScopes: ["shared"],
        },
        observation: {
          agent: "codex",
          profile: "observer_ro",
          stealth: true,
          requireReply: false,
          ports: ["submit_draft", "silent"],
          memoryScopes: ["shared"],
        },
      },
      rules: [
        {
          name: "rd_group_mention",
          who: ["*"],
          where: ["oc_rd"],
          trigger: "mention",
          mode: "interactive",
          agent: "codex",
          profile: "collab_ro",
          ports: ["direct_reply"],
          memoryScopes: ["shared"],
        },
      ],
    },
    cognitive: {
      wikiDir: path.join(tmpDir, "wiki"),
      extractorWorkerId: "codex-extractor",
      taskWorkerId: "codex",
      taskPolicy,
      watchChatIds: ["oc_rd"],
      chatIngestDebounceMs: 25,
    },
  });

  try {
    const { consoleUrl } = await app.start();
    const gw = app.localDevGateway!;
    const ownerScope = buildAccessScope({ audience: "owner_dm", chatId: "oc_rd" });

    // Seed 4-Ring data: 1 private secret + 1 team preference + 1 team fact + 1 Wiki page
    app.memories.add({
      kind: "fact",
      subject: "绩效",
      content: "老王年终绩效 S 级绝密信息",
      ring: "owner_private",
      sourceRef: "manual:hr",
    });
    app.memories.add({
      kind: "preference",
      content: "研发群回复先给根因结论再贴链接",
      ring: "team_shared",
      verification: "owner_verified",
      sourceRef: "manual:owner",
    });
    app.wikiVault!.writeManualPage({
      slug: "systems/retrieval",
      markdown: "---\ntitle: 检索系统\nring: team_shared\n---\n\n## 负责人\n检索负责人张三，网关负责人李四。",
      store: app.wiki,
    });

    // ---- 1. Stage 3A: Mode A Hot Context + 5 Read-Only MCP tools mounted & Ring-enforced ----
    await gw.injectInbound({
      chatId: "oc_rd",
      chatType: "group",
      senderId: "ou_colleague",
      senderName: "同事甲",
      atMe: true,
      content: "帮我看下检索问题",
    });
    await waitFor(() => acp.turns.some((t) => t.session.metadata?.chatId === "oc_rd"));

    const rdTurn = acp.turns.find((t) => t.session.metadata?.chatId === "oc_rd")!;
    const envPrompt = rdTurn.prompt as TurnInputEnvelope;
    const ctxItem = envPrompt.items.find((i) => i.relation === "context_provider:cognitive-context");
    assert.ok(ctxItem, "Expected Mode A hot context injected");
    assert.equal(ctxItem.instructionScope, "context_only");
    assert.match(ctxItem.text, /先给根因结论/);
    assert.doesNotMatch(ctxItem.text, /年终绩效 S 级/);

    // Verify all 5 read-only cognitive MCP tools + controlled `cog_triage_work` are mounted on internal interactive turn!
    const ep = acp.endpoints.get(rdTurn.session.sessionKey)!;
    const toolNames = ep.tools.map((t) => t.name);
    for (const expected of [
      "cog_recall",
      "cog_wiki_list",
      "cog_wiki_read",
      "cog_evidence_get",
      "cog_tasks_list",
      "cog_triage_work",
    ]) {
      assert.ok(toolNames.includes(expected), `Missing cognitive MCP tool: ${expected}`);
    }

    // ---- 2. Stage 3B Scenario 1: Triage Bug -> agent_workflow -> thread LGTM -> Inbox Merge -> Done ----
    const triage1 = await fetch(`${consoleUrl}/api/cognitive/tasks/triage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        exit: "create_and_run",
        title: "修复知识检索漏图 Bug",
        detail: "LogID=abc123 已复现，单测可验证",
        category: "knowledge_bug",
        priority: "p1",
        chatId: "oc_rd",
        threadRef: "oc_rd:root_bug_1",
        sourceRef: "msg:oc_rd:bug1",
        ring: "chat_local:oc_rd",
      }),
    });
    assert.equal(triage1.status, 200);
    const { task: bugTask } = (await triage1.json()) as { task: { id: string; status: string; artifacts: Record<string, unknown> } };
    assert.equal(bugTask.status, "waiting_external");
    assert.equal(bugTask.artifacts.mrUrl, "https://code.example.com/mr/888");

    // Reviewer replies "LGTM，可以合了" directly in original thread -> wakes task immediately -> merge_ready Inbox!
    await gw.injectInbound({
      chatId: "oc_rd",
      chatType: "group",
      anchor: "root_bug_1",
      senderId: "ou_reviewer",
      senderName: "张三",
      content: "看了 MR，LGTM 可以合了",
    });
    const mergeInbox = app.inbox
      .list({ status: "pending", parentTaskId: bugTask.id }, ownerScope)
      .find((i) => i.kind === "merge_ready");
    assert.ok(mergeInbox, "Expected merge_ready Inbox card after thread LGTM");

    // Owner clicks "已完成 Merge" on mobile card -> closes Task & runs FeedbackIngestor.recordTaskOutcome!
    acp.extractorReply = JSON.stringify({
      memories: [{ kind: "fact", subject: "检索漏图", content: "检索漏图根因是图片片段被截断，已在 MR 888 修复" }],
    });
    await app.ownerBot.handleRawCardCallback({
      action: { value: { kind: "inbox.resolve", inboxId: mergeInbox.id, chosenOptionId: "merged" } },
    });
    assert.equal(app.tasks.get(bugTask.id, ownerScope)?.status, "done");

    // ---- 3. Stage 3B Scenario 2: Redirect non-knowledge issue -> triaged_ignored, 0 tasks ----
    const triage2 = await fetch(`${consoleUrl}/api/cognitive/tasks/triage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        exit: "redirect_no_todo",
        sourceRef: "msg:oc_rd:gw_err_2",
        redirectedTo: "李四",
        reason: "gateway_timeout_not_knowledge",
      }),
    });
    assert.equal(triage2.status, 200);
    assert.equal(app.tasks.isSourceIgnored("msg:oc_rd:gw_err_2"), true);

    // ---- 4. Stage 3B Non-R&D Scenario: PRD review -> agent_prep -> handoff to human_only on SAME task ----
    const triage3 = await fetch(`${consoleUrl}/api/cognitive/tasks/triage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        exit: "create_and_run",
        title: "评审搜索改版 PRD",
        detail: "产品已附完整文档，请给技术评审意见",
        category: "prd_review",
        priority: "p1",
        chatId: "oc_rd",
        ring: "chat_local:oc_rd",
      }),
    });
    assert.equal(triage3.status, 200);
    const { task: prdTask } = (await triage3.json()) as { task: { id: string; executor: string; artifacts: Record<string, unknown> } };
    assert.equal(prdTask.executor, "human");
    assert.match(String(prdTask.artifacts.prepDraft ?? ""), /接口需加限流/);

    // ---- 5. Stage 2B: Passive Chat Observer & Draft Edit Diff Learning ----
    acp.extractorReply = JSON.stringify({
      memories: [{ kind: "preference", content: "群里回复要简洁，不要写客套开场白" }],
    });
    const diffRes = await app.feedbackIngestor.recordDraftEditDiff({
      draftId: "dr_1",
      chatId: "oc_rd",
      originalText: "您好，非常感谢您的反馈，我这边已经仔细查看了这个问题...",
      finalText: "已查到原因，是缓存过期，10分钟内修复。",
    });
    assert.equal(diffRes?.inboxCreated.length, 1);

    // Flush passive chat stream observer cleanly
    await app.chatStreamObserver.flushAll();

    // ---- 6. Stage 3D: Console Module 7 HTML & JS served cleanly ----
    const htmlResp = await fetch(`${consoleUrl}/`);
    assert.equal(htmlResp.status, 200);
    const html = await htmlResp.text();
    assert.match(html, /id="tab-cognitive"/);
    assert.match(html, /4 环 Recall 沙箱模拟器/);

    const retAudit = await fetch(`${consoleUrl}/api/audit/retrievals?limit=20`);
    assert.equal(retAudit.status, 200);
    const { retrievals } = (await retAudit.json()) as { retrievals: unknown[] };
    assert.ok(retrievals.length >= 1, "Expected retrieval funnel audit records");

    // ---- 7. CognitiveScheduler: 3-column Morning Digest preview (dryRun) ----
    const digestResp = await fetch(`${consoleUrl}/api/cognitive/digest/send`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ dryRun: true }),
    });
    assert.equal(digestResp.status, 200);
    const digestJson = (await digestResp.json()) as {
      sent: boolean;
      digest: { markdown: string; humanTasksCount: number; pendingInboxCount: number };
    };
    assert.equal(digestJson.sent, false);
    assert.match(digestJson.digest.markdown, /今日我的真实待办/);
    assert.match(digestJson.digest.markdown, /待我 3 秒拍板/);
    assert.ok(digestJson.digest.humanTasksCount >= 1);
  } finally {
    await app.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("ChatStreamIngestionObserver enriches follow-up bursts with recent chat history and quoted parent messages", async () => {
  const ingestedPayloads: string[] = [];
  const now = Date.now();
  const earlierMessages: ContextMessageItem[] = [
    {
      msgId: "m_prev_1",
      senderId: "u_alice",
      senderName: "Alice",
      timestampMs: now - 2 * 60 * 60_000,
      text: "@Bob 新同事今天入职",
    },
    {
      msgId: "m_prev_2",
      senderId: "u_alice",
      senderName: "Alice",
      timestampMs: now - 2 * 60 * 60_000 + 5_000,
      text: "可以帮忙开通后台 QA 和知识库权限吗",
    },
  ];
  const olderQuoted: ContextMessageItem = {
    msgId: "m_quoted_old",
    senderId: "u_alice",
    senderName: "Alice",
    timestampMs: now - 24 * 60 * 60_000,
    text: "工单 #402 需要审批开通权限",
  };

  const policy = new PolicyEngine({
    ownerIds: ["u_owner"],
    modeDefaults: {},
    rules: [],
  });

  const observer = new ChatStreamIngestionObserver({
    policy,
    tasks: {
      findActiveByThreadRef: () => [],
      isSourceIgnored: () => false,
    } as never,
    taskRunner: {
      dispatchEvent: async () => [],
    } as never,
    ingestion: {
      ingest: async (input: { text: string }) => {
        ingestedPayloads.push(input.text);
        return {
          sourceId: "s1",
          ring: "chat_local:dm_alice",
          memoriesAdded: [],
          memoriesSuperseded: [],
          memoriesRetracted: [],
          tasksCreated: [],
          inboxCreated: [],
        };
      },
    } as never,
    gateway: {
      queryContext: async (q) => {
        if (q.messageId === "m_quoted_old") {
          return { messages: [olderQuoted], complete: true };
        }
        return { messages: earlierMessages, complete: true };
      },
    },
    watchInternalDms: true,
    batchDebounceMs: 60_000,
  });

  const makeDm = (
    msgId: string,
    senderId: string,
    senderName: string,
    content: string,
    extra: { parentId?: string; rootId?: string } = {}
  ): InboundMessageEvent => ({
    type: "message.received",
    seq: 1,
    traceId: `tr_${msgId}`,
    source: "live",
    accountId: "acc1",
    eventTimeMs: now,
    message: {
      msgId,
      chatId: "dm_alice",
      chatType: "p2p",
      scope: "chat",
      anchor: "main",
      parentId: extra.parentId,
      rootId: extra.rootId,
      msgType: "text",
      content,
    },
    sender: {
      id: senderId,
      name: senderName,
      isSelfAccount: senderId === "u_owner",
      isBot: false,
      isExternal: false,
    },
    conversation: { name: "Alice", isExternal: false, isSelfChat: false },
    flags: { atMe: false, isGatewayEcho: false },
  });

  // Quote-reply inside main DM + immediate owner reply MUST coalesce into ONE bucket with history + quoted lookup
  await observer.handleEvent(
    makeDm("m_new_1", "u_alice", "Alice", "这个辛苦帮忙开一下～", {
      parentId: "m_quoted_old",
      rootId: "m_quoted_old",
    })
  );
  await observer.handleEvent(makeDm("m_new_2", "u_owner", "Owner", "来了，马上处理"));
  await observer.flushAll();
  observer.stop();

  assert.equal(ingestedPayloads.length, 1);
  const payload = ingestedPayloads[0]!;
  assert.match(payload, /\[Recent Conversation Context/);
  assert.match(payload, /可以帮忙开通后台 QA 和知识库权限吗/);
  assert.match(payload, /\[Quoted Message\(s\) Referenced Below\]/);
  assert.match(payload, /工单 #402 需要审批开通权限/);
  assert.match(payload, /\[New Messages/);
  assert.match(payload, /Alice \(replying to msgId=m_quoted_old\): 这个辛苦帮忙开一下～/);
  assert.match(payload, /Owner: 来了，马上处理/);

  // Short acknowledgement burst ("我看一下") MUST NOT trigger ingestion, and appends progress to active task in chat!
  let updatedTaskLog: { id: string; detail: string } | null = null;
  const ackObserver = new ChatStreamIngestionObserver({
    policy,
    tasks: {
      findActiveByThreadRef: () => [],
      isSourceIgnored: () => false,
      listActiveInternal: () => [{ id: "tsk_active_1", title: "更新排查文档" }],
      update: (id: string, patch: { logEntry?: { detail: string } }) => {
        updatedTaskLog = { id, detail: patch.logEntry?.detail ?? "" };
        return null;
      },
    } as never,
    taskRunner: { dispatchEvent: async () => [] } as never,
    ingestion: {
      ingest: async () => {
        throw new Error("Short ack should NEVER invoke ingestion LLM");
      },
    } as never,
    watchInternalDms: true,
    batchDebounceMs: 60_000,
  });
  await ackObserver.handleEvent(makeDm("m_ack_1", "u_owner", "Owner", "我看一下"));
  await ackObserver.flushAll();
  ackObserver.stop();
  assert.ok(updatedTaskLog);
  assert.equal((updatedTaskLog as { id: string; detail: string }).id, "tsk_active_1");
  assert.match((updatedTaskLog as { id: string; detail: string }).detail, /Owner: 我看一下/);
});

test("End-to-end Bugfix Chain: DM ask -> approve -> cross-chat CR topic + topicPresence -> LGTM -> Merge -> 1-click Follow-up Draft to original requester", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-cr-loop-"));
  let runtimeRef!: PersonalAgentApp;

  const acp: AcpBackend = {
    async ensureSession(args) {
      return {
        workerId: args.session.agent,
        sessionKey: args.session.sessionKey,
        sessionUuid: args.sessionUuid,
        acpSessionId: `acp_${args.sessionUuid.slice(0, 8)}`,
        resumed: false,
        rebuilt: false,
      };
    },
    async runTurn(input) {
      if (input.session.agent === "codex-extractor") {
        return { stopReason: "end_turn", assistantText: "{}", cancelled: false };
      }
      if (input.session.metadata?.strategy === "agent_workflow") {
        // 1. Verify unallowlisted target_chat_id is blocked
        const badRes = await runtimeRef.runtime.mcpHub.invokeTool(
          input.handle.sessionUuid,
          "send_message",
          { target_chat_id: "oc_unauthorized", text: "nope" }
        );
        assert.equal(badRes.isError, true);
        assert.match(badRes.content[0]?.text ?? "", /target_chat_not_allowed/);

        // 2. Open a NEW top-level CR topic in allowlisted CR group (oc_rd)
        const crRes = await runtimeRef.runtime.mcpHub.invokeTool(
          input.handle.sessionUuid,
          "send_message",
          {
            target_chat_id: "oc_rd",
            reply_mode: "plain",
            text: "请 @Reviewer 帮忙深度 CR：https://code.example.com/mr/909",
            mentions: [{ user_id: "ou_reviewer", name: "Reviewer" }],
          }
        );
        assert.equal(crRes.isError, undefined);
        return {
          stopReason: "end_turn",
          assistantText: "已修复并在研发群新开 CR 话题，MR：https://code.example.com/mr/909",
          cancelled: false,
        };
      }
      return { stopReason: "end_turn", assistantText: "ok", cancelled: false };
    },
    async shutdown() {},
  };

  const taskPolicy = parseTaskPolicyYaml(`
defaultStrategyChain: [ask_owner, human_only]
rules:
  - name: bug_auto
    match:
      categories: [knowledge_bug]
    strategyChain: [agent_workflow, human_only]
`);

  const app = new PersonalAgentApp({
    dbPath: ":memory:",
    acpBackend: acp,
    gatewayMode: "local-dev",
    interactiveWindowMs: 20,
    observationDebounceMs: 30,
    policy: {
      ownerIds: ["ou_owner"],
      scopes: {
        copa_rd_groups: ["oc_rd"],
      },
      modeDefaults: {
        interactive: {
          agent: "codex",
          profile: "collab_ro",
          stealth: false,
          requireReply: false,
          ports: ["direct_reply"],
          memoryScopes: ["shared"],
        },
      },
      rules: [
        {
          name: "rd_group_mention",
          who: ["*"],
          where: ["#copa_rd_groups"],
          trigger: "mention_only",
          mode: "interactive",
          agent: "codex",
          profile: "collab_ro",
          ports: ["direct_reply"],
          memoryScopes: ["shared"],
        },
      ],
    },
    cognitive: {
      wikiDir: path.join(tmpDir, "wiki"),
      extractorWorkerId: "codex-extractor",
      taskWorkerId: "codex",
      taskPolicy,
      watchChatIds: ["oc_rd"],
      chatIngestDebounceMs: 25,
    },
  });
  runtimeRef = app;

  try {
    const { consoleUrl } = await app.start();
    const gw = app.localDevGateway!;
    const ownerScope = buildAccessScope({ audience: "owner_dm", chatId: "dm_requester_wang" });

    // 1. Colleague asks in DM -> triage creates task + 3-option approval card
    const triageRes = await fetch(`${consoleUrl}/api/cognitive/tasks/triage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        exit: "create_and_ask_approval",
        title: "修复优惠券查询超时 Bug",
        detail: "同事小王私聊反馈优惠券查询 504，已定位为空指针",
        findingsSummary: "根因：优惠券查询接口空指针；拟修复并提 MR 到研发群 CR",
        category: "knowledge_bug",
        priority: "p1",
        chatId: "dm_requester_wang",
        threadRef: "dm_requester_wang:main",
        sourceRef: "msg:dm_requester_wang:m1",
        ring: "chat_local:dm_requester_wang",
      }),
    });
    assert.equal(triageRes.status, 200);
    const { task: createdTask } = (await triageRes.json()) as { task: { id: string } };
    const approvalCard = app.inbox
      .list({ status: "pending", parentTaskId: createdTask.id }, ownerScope)
      .find((i) => i.kind === "ask_decision");
    assert.ok(approvalCard, "Expected pending ask_decision approval Inbox card");

    // 2. Owner approves Agent dev via card callback
    await app.ownerBot.handleRawCardCallback({
      action: { value: { kind: "inbox.resolve", inboxId: approvalCard.id, chosenOptionId: "agent_workflow" } },
    });
    await waitFor(() => {
      const t = app.tasks.get(createdTask.id, ownerScope);
      return Boolean(t && t.status === "waiting_external" && typeof t.artifacts.crThreadRef === "string");
    });

    const runningTask = app.tasks.get(createdTask.id, ownerScope)!;
    const crThreadRef = String(runningTask.artifacts.crThreadRef);
    const [crChatId, crMsgId] = crThreadRef.split(":");
    assert.equal(crChatId, "oc_rd");
    assert.ok(crMsgId && crMsgId.length > 0);
    assert.equal(runningTask.threadRef, crThreadRef, "Task threadRef must rebind to the new CR topic");
    assert.equal(runningTask.artifacts.originChatId, "dm_requester_wang");
    assert.equal(
      app.orchestrator.chatStore.hasTopicPresence("default", "oc_rd", crMsgId),
      true,
      "topicPresence must be activated on the new CR topic"
    );

    // 3. Reviewer replies LGTM inside the new CR topic -> wakes task -> creates merge_ready Inbox card
    await gw.injectInbound({
      chatId: "oc_rd",
      chatType: "group",
      anchor: crMsgId,
      senderId: "ou_reviewer",
      senderName: "Reviewer",
      content: "看了 MR，LGTM 可以合了",
    });
    const mergeInbox = app.inbox
      .list({ status: "pending", parentTaskId: createdTask.id }, ownerScope)
      .find((i) => i.kind === "merge_ready");
    assert.ok(mergeInbox, "Expected merge_ready Inbox card after LGTM in CR topic");

    // 4. Owner clicks Merged -> closes task AND creates 1-click follow-up draft addressed to original DM requester!
    await app.ownerBot.handleRawCardCallback({
      action: { value: { kind: "inbox.resolve", inboxId: mergeInbox.id, chosenOptionId: "merged" } },
    });
    assert.equal(app.tasks.get(createdTask.id, ownerScope)?.status, "done");

    const pendingDrafts = app.orchestrator.chatStore.listDrafts("pending");
    const followUp = pendingDrafts.find((d) => d.chatId === "dm_requester_wang");
    assert.ok(followUp, "Expected 1-click follow-up draft back to original requester DM");
    assert.match(followUp.text, /修复优惠券查询超时 Bug/);
    assert.match(followUp.text, /https:\/\/code\.example\.com\/mr\/909/);

    // 5. Verify `record_in_progress` exit logs & updates MR without spawning duplicate background workflow, and wakes on LGTM
    const recRes = await fetch(`${consoleUrl}/api/cognitive/tasks/triage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        exit: "record_in_progress",
        title: "保留政策日期表格修复",
        detail: "在独立 worktree 修改 knowledge-search-v2",
        category: "bugfix",
        priority: "p1",
        project: "multi_config",
        chatId: "oc_rd",
        threadRef: "oc_rd:topic_policy_1",
        sourceRef: "msg:oc_rd:topic_policy_1",
        ring: "chat_local:oc_rd",
      }),
    });
    assert.equal(recRes.status, 200);
    const { task: inProgTask } = (await recRes.json()) as {
      task: { id: string; status: string; executor: string; threadRef: string };
    };
    assert.equal(inProgTask.status, "in_progress");
    assert.equal(inProgTask.executor, "agent");
    assert.equal(inProgTask.threadRef, "oc_rd:topic_policy_1");

    // Update same task with mrUrl -> waiting_external
    const updRes = await fetch(`${consoleUrl}/api/cognitive/tasks/triage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        exit: "record_in_progress",
        title: "保留政策日期表格修复",
        project: "multi_config",
        chatId: "oc_rd",
        threadRef: "oc_rd:topic_policy_1",
        sourceRef: "msg:oc_rd:topic_policy_1",
        ring: "chat_local:oc_rd",
        mrUrl: "https://code.example.com/mr/910",
      }),
    });
    assert.equal(updRes.status, 200);
    const { task: waitCrTask } = (await updRes.json()) as {
      task: { id: string; status: string; artifacts: Record<string, unknown> };
    };
    assert.equal(waitCrTask.id, inProgTask.id, "Must upsert the exact same task");
    assert.equal(waitCrTask.status, "waiting_external");
    assert.equal(waitCrTask.artifacts.mrUrl, "https://code.example.com/mr/910");

    // LGTM in that topic wakes it into merge_ready Inbox card
    await gw.injectInbound({
      chatId: "oc_rd",
      chatType: "group",
      anchor: "topic_policy_1",
      senderId: "ou_reviewer",
      senderName: "Reviewer",
      content: "LGTM 可以合了",
    });
    const mergeInbox2 = app.inbox
      .list({ status: "pending", parentTaskId: inProgTask.id }, ownerScope)
      .find((i) => i.kind === "merge_ready");
    assert.ok(mergeInbox2, "Expected merge_ready Inbox card for record_in_progress task after LGTM");
  } finally {
    await app.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("ChatStreamIngestionObserver skips group messages handled by foreground interactive agent, ignores unrelated peer chatter, and captures manual owner replies", async () => {
  const ingestedPayloads: string[] = [];
  const policy = new PolicyEngine({
    ownerIds: ["u_owner"],
    modeDefaults: {},
    rules: [
      {
        name: "rd_cmd",
        who: ["*"],
        where: ["oc_rd"],
        trigger: "command:/g",
        mode: "interactive",
        agent: "agy",
        profile: "collab_ro",
        ports: ["direct_reply"],
      },
      {
        name: "rd_mention",
        who: ["*"],
        where: ["oc_rd"],
        trigger: "mention_only",
        mode: "interactive",
        agent: "agy",
        profile: "collab_ro",
        ports: ["direct_reply"],
      },
      {
        name: "dm_auto",
        who: ["u_colleague_dm"],
        where: ["dm"],
        trigger: "any",
        mode: "interactive",
        agent: "agy",
        profile: "collab_ro",
        ports: ["direct_reply"],
      },
      {
        name: "owner_self",
        who: ["owner"],
        where: ["self"],
        trigger: "any",
        mode: "interactive",
        agent: "agy",
        profile: "owner",
        ports: ["direct_reply"],
      },
    ],
  });

  const observer = new ChatStreamIngestionObserver({
    policy,
    tasks: {
      findActiveByThreadRef: () => [],
      isSourceIgnored: () => false,
      listActiveInternal: () => [],
    } as never,
    taskRunner: { dispatchEvent: async () => [] } as never,
    ingestion: {
      ingest: async (input: { text: string }) => {
        ingestedPayloads.push(input.text);
        return { inboxCreated: [] };
      },
    } as never,
    watchChatIds: ["oc_rd"],
    watchInternalDms: true,
    batchDebounceMs: 60_000,
  });

  const now = Date.now();
  const makeGroupMsg = (
    msgId: string,
    anchor: string,
    senderId: string,
    content: string,
    atMe: boolean
  ): InboundMessageEvent => ({
    type: "message.received",
    seq: 1,
    traceId: `tr_${msgId}`,
    source: "live",
    accountId: "acc1",
    eventTimeMs: now,
    message: {
      msgId,
      chatId: "oc_rd",
      chatType: "group",
      scope: "topic",
      anchor,
      rootId: anchor,
      msgType: "text",
      content,
    },
    sender: {
      id: senderId,
      name: senderId,
      isSelfAccount: senderId === "u_owner",
      isBot: false,
      isExternal: false,
    },
    conversation: { name: "RD Group", isExternal: false, isSelfChat: false },
    flags: { atMe, isGatewayEcho: false },
  });

  // 1. Unrelated teammate CR chatter -> MUST BE IGNORED
  await observer.handleEvent(makeGroupMsg("m_peer", "t_other", "u_peer_a", "@PeerB 请复核 !1038", false));
  // 2. Colleague /g command -> handled by foreground interactive agent -> MUST NOT double-fire passive extractor
  await observer.handleEvent(makeGroupMsg("m_cmd", "t_bug_1", "u_peer_b", "/g 看下这个线上 bug", false));
  // 3. Owner @self -> handled by foreground interactive agent -> MUST NOT double-fire passive extractor
  await observer.handleEvent(makeGroupMsg("m_at", "t_bug_2", "u_owner", "@Owner 看下这个问题", true));
  // 4. Owner manual reply (no @self, no /g -> OwnerYield path) -> MUST BE CAPTURED passively
  await observer.handleEvent(makeGroupMsg("m_manual", "t_bug_3", "u_owner", "这个我下午自己修完同步你", false));
  // 5. Configured interactive 1v1 DM -> handled by foreground interactive agent (which can open docs/images) -> MUST NOT double-fire blind passive extractor
  await observer.handleEvent({
    ...makeGroupMsg("m_dm_fg", "main", "u_colleague_dm", "https://example.com/docx/abc 这个放量到什么进度了？", false),
    message: {
      msgId: "m_dm_fg",
      chatId: "dm_colleague",
      chatType: "p2p",
      scope: "chat",
      anchor: "main",
      msgType: "text",
      content: "https://example.com/docx/abc 这个放量到什么进度了？",
    },
    conversation: { name: "Colleague DM", isExternal: false, isSelfChat: false },
  });
  // 6. Owner self-chat -> handled by foreground interactive agent -> MUST NOT double-fire blind passive extractor
  await observer.handleEvent({
    ...makeGroupMsg("m_self_fg", "main", "u_owner", "帮我看下这个链接为什么漏吐", false),
    message: {
      msgId: "m_self_fg",
      chatId: "dm_self",
      chatType: "p2p",
      scope: "chat",
      anchor: "main",
      msgType: "text",
      content: "帮我看下这个链接为什么漏吐",
    },
    conversation: { name: "Self Chat", isExternal: false, isSelfChat: true },
  });
  // 7. Unconfigured internal DM (not handled by foreground) -> MUST BE CAPTURED passively
  await observer.handleEvent({
    ...makeGroupMsg("m_dm_bg", "main", "u_other_dm", "麻烦帮忙确认下下周上线排期", false),
    message: {
      msgId: "m_dm_bg",
      chatId: "dm_other",
      chatType: "p2p",
      scope: "chat",
      anchor: "main",
      msgType: "text",
      content: "麻烦帮忙确认下下周上线排期",
    },
    conversation: { name: "Other DM", isExternal: false, isSelfChat: false },
  });

  await observer.flushAll();
  observer.stop();

  assert.equal(ingestedPayloads.length, 2, "Only Owner manual group reply + unhandled DM should be passively ingested");
  assert.ok(ingestedPayloads.some((p) => p.includes("这个我下午自己修完同步你")));
  assert.ok(ingestedPayloads.some((p) => p.includes("麻烦帮忙确认下下周上线排期")));
});

test("agent_workflow stays silent on normal delivered completion and alerts only on unsent/failure/mid-text CANNOT_DO", async () => {
  const notifications: Array<{ kind: string; title: string; body: string }> = [];
  const ownerNotify = {
    notify: async (n: { kind: string; title: string; body: string }) => {
      notifications.push(n);
      return {};
    },
  };
  const sentIdempotencyKeys: string[] = [];
  const gateway = {
    sendMessage: async (msg: { idempotencyKey?: string }) => {
      if (msg.idempotencyKey) sentIdempotencyKeys.push(msg.idempotencyKey);
      return { delivered: true, msgId: `m_cr_${sentIdempotencyKeys.length}` };
    },
  } as never;
  const dummyCtx = {} as never;

  const makeTask = (id: string) =>
    ({
      id,
      title: `Task ${id}`,
      category: "knowledge_bug",
      priority: "p1",
      chatId: "oc_rd",
      threadRef: "oc_rd:root_1",
      artifacts: {},
    }) as never;

  // Case 1: Delivered to chat + no CANNOT_DO -> 0 OwnerBot whisper cards
  const stratSilent = createAgentWorkflowStrategy({
    workerId: "codex",
    gateway,
    ownerNotify,
    runtime: {
      runTurn: async (req: { tools?: Array<{ definition: { name: string }; handler: (a: Record<string, unknown>) => Promise<unknown> }> }) => {
        const sendTool = req.tools?.find((t) => t.definition.name === "send_message");
        assert.ok(sendTool, "Expected send_message tool");
        await sendTool.handler({ text: "CR ready https://code.example.com/mr/1" });
        return { status: "completed", assistantText: "已完成并同步群里，MR: https://code.example.com/mr/1" };
      },
    } as never,
  });
  const r1 = await stratSilent.execute(makeTask("t_ok"), dummyCtx);
  assert.equal(r1.kind, "waiting_external");
  assert.equal(notifications.length, 0, "Normal delivered completion must NOT emit whisper card");
  // Re-running agent_workflow on the SAME task.id (e.g. CR round 2) MUST produce a distinct idempotencyKey
  const r1b = await stratSilent.execute(makeTask("t_ok"), dummyCtx);
  assert.equal(r1b.kind, "waiting_external");
  assert.equal(sentIdempotencyKeys.length, 2);
  assert.notEqual(
    sentIdempotencyKeys[0],
    sentIdempotencyKeys[1],
    "Repeated executions on the same task.id must not collide on gateway idempotencyKey"
  );

  // Case 2: Mid-text CANNOT_DO without MR -> handoff to human_only
  const stratCannotDoNoMr = createAgentWorkflowStrategy({
    workerId: "codex",
    gateway,
    ownerNotify,
    runtime: {
      runTurn: async () => ({
        status: "completed",
        assistantText: "已核对仓库并定位问题。 CANNOT_DO: 缺少生产权限无法继续，请主人接手。",
      }),
    } as never,
  });
  const r2 = await stratCannotDoNoMr.execute(makeTask("t_blocked"), dummyCtx);
  assert.equal(r2.kind, "handoff");
  assert.equal(r2.targetStrategy, "human_only");
  assert.equal(notifications.length, 0);

  // Case 3: Mid-text CANNOT_DO with MR created -> waiting_external + 1 blocker alert card
  const stratCannotDoWithMr = createAgentWorkflowStrategy({
    workerId: "codex",
    gateway,
    ownerNotify,
    runtime: {
      runTurn: async () => ({
        status: "completed",
        assistantText: "静态检查通过。 CANNOT_DO: MR https://code.example.com/mr/2 已推送，但测试机 E2E 未完成。",
      }),
    } as never,
  });
  const r3 = await stratCannotDoWithMr.execute(makeTask("t_partial"), dummyCtx);
  assert.equal(r3.kind, "waiting_external");
  assert.equal(notifications.length, 1);
  assert.match(notifications[0]!.title, /有阻断需核对/);

  // Case 4: Completed without calling send_message -> 1 unsent alert card
  const stratUnsent = createAgentWorkflowStrategy({
    workerId: "codex",
    gateway,
    ownerNotify,
    runtime: {
      runTurn: async () => ({
        status: "completed",
        assistantText: "已提 MR https://code.example.com/mr/3 但忘记调 send_message",
      }),
    } as never,
  });
  const r4 = await stratUnsent.execute(makeTask("t_unsent"), dummyCtx);
  assert.equal(r4.kind, "waiting_external");
  assert.equal(notifications.length, 2);
  assert.match(notifications[1]!.title, /尚未同步群聊/);
});

test("triageWorkItem deduplicates active tasks & pending Inbox cards by threadRef and mrUrl across all exits", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-dedup-"));
  const acp = new FullE2EMockAcp();
  const app = new PersonalAgentApp({
    dbPath: ":memory:",
    acpBackend: acp,
    gatewayMode: "local-dev",
    policy: { ownerIds: ["ou_owner"], modeDefaults: {}, rules: [] },
    cognitive: {
      wikiDir: path.join(tmpDir, "wiki"),
      extractorWorkerId: "codex-extractor",
      taskWorkerId: "codex",
      watchChatIds: ["oc_rd"],
    },
  });

  try {
    await app.start();
    const pushedInboxIds: string[] = [];
    const deps = {
      tasks: app.tasks,
      inbox: app.inbox,
      taskRunner: app.taskRunner,
      onInboxCreated: async (ids: string[]) => {
        pushedInboxIds.push(...ids);
      },
    };

    // 1. Original task created for MR !1058 on CR thread oc_rd:t_1058
    const t1 = await triageWorkItem(deps, {
      exit: "record_in_progress",
      title: "修复首轮回复漏附链接的问题",
      chatId: "oc_rd",
      threadRef: "oc_rd:t_1058",
      sourceRef: "msg:self:main",
      ring: "chat_local:oc_rd",
      mrUrl: "https://code.example.com/org/repo/merge_requests/1058",
      status: "waiting_external",
    });
    assert.ok(t1.task);
    const primaryId = t1.task!.id;

    // 2. Follow-up CR suggestion calls create_and_ask_approval with DIFFERENT title & sourceRef on same thread/MR
    const t2 = await triageWorkItem(deps, {
      exit: "create_and_ask_approval",
      title: "跟进 MR !1058 评审意见",
      findingsSummary: "同步 14 份提示词并重跑回放",
      chatId: "oc_rd",
      threadRef: "oc_rd:t_1058",
      sourceRef: "msg:oc_rd:cr_comment_1",
      ring: "chat_local:oc_rd",
    });
    assert.equal(t2.task?.id, primaryId, "Must reuse same Task instead of creating a 2nd Task");
    assert.equal(app.tasks.listActiveInternal({ limit: 50 }).length, 1);
    assert.equal(pushedInboxIds.length, 1);
    const askCard = app.inbox.listPendingInternal({ limit: 50 }).find((i) => i.id === t2.inboxId)!;
    assert.deepEqual(
      askCard.options.map((o) => o.id),
      ["agent_workflow", "human_only"],
      "Approval card must ONLY govern Agent execution and never include cancel_task"
    );

    // 3. Repeated create_and_ask_approval while ask_decision is still pending -> updates in place, 0 extra pushes
    const t2b = await triageWorkItem(deps, {
      exit: "create_and_ask_approval",
      title: "补充跟进 MR !1058 评审意见",
      findingsSummary: "更新后的方案摘要",
      chatId: "oc_rd",
      threadRef: "oc_rd:t_1058",
      sourceRef: "msg:oc_rd:cr_comment_2",
      ring: "chat_local:oc_rd",
    });
    assert.equal(t2b.task?.id, primaryId);
    assert.equal(t2b.inboxId, t2.inboxId);
    assert.equal(pushedInboxIds.length, 1, "Must NOT push a 2nd ask_decision card");

    // 4. Simulate merge_ready card pending on primaryId, then Agent calls create_and_handoff for !1058
    app.inbox.dismiss(t2.inboxId!, "superseded");
    const mergeCard = app.inbox.create({
      kind: "merge_ready",
      title: "CR 已通过，请你确认 Merge",
      summary: "MR !1058 已通过",
      parentTaskId: primaryId,
      chatId: "oc_rd",
      ring: "owner_private",
      options: [{ id: "merged", label: "已完成 Merge" }],
    });
    app.tasks.update(primaryId, { status: "waiting_inbox", artifactsMerge: { pendingInboxId: mergeCard.id } });

    const t3 = await triageWorkItem(deps, {
      exit: "create_and_handoff",
      title: "合入并发布 !1058",
      findingsSummary: "上线后复测 C3",
      chatId: "oc_rd",
      threadRef: "oc_rd:t_1058",
      sourceRef: "msg:oc_rd:cr_lgtm",
      ring: "chat_local:oc_rd",
    });
    assert.equal(t3.task?.id, primaryId, "Handoff must reuse primary MR task");
    assert.equal(t3.inboxId, mergeCard.id, "Must reuse existing merge_ready card instead of creating handoff card");
    assert.equal(app.tasks.listActiveInternal({ limit: 50 }).length, 1);
    assert.equal(pushedInboxIds.length, 1, "Must NOT push a duplicate handoff card when merge_ready is pending");

    // 5. Brand-new ops feedback / explicit request recorded via create_and_handoff -> silently creates todo, 0 approval cards!
    const tOps = await triageWorkItem(deps, {
      exit: "create_and_handoff",
      title: "处理运营反馈的 cb-el 知识调整",
      findingsSummary: "无需改代码，直接调整知识库分层归属",
      chatId: "oc_rd",
      threadRef: "oc_rd:t_ops_99",
      sourceRef: "msg:oc_rd:ops_99",
      ring: "chat_local:oc_rd",
    });
    assert.ok(tOps.task, "Ops feedback must be recorded directly as a todo");
    assert.equal(tOps.inboxId, undefined, "Recording a human todo must NOT push an approval card");
    assert.equal(pushedInboxIds.length, 1, "No approval card pushed for human todo recording");
    assert.equal(app.tasks.listActiveInternal({ limit: 50 }).length, 2);
  } finally {
    await app.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Brain Mode 4-Worker E2E: brain hands off to todo-worker asynchronously, todo-worker reads docs & deduplicates with strict permissions, memory-worker stays memory-only", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-brain-mode-"));
  let appRef!: PersonalAgentApp;
  const todoPermChecks: Record<string, string> = {};
  const workerTurns: Array<{ agent: string; lane?: string }> = [];

  const acp: AcpBackend = {
    async ensureSession(args) {
      return {
        workerId: args.session.agent,
        sessionKey: args.session.sessionKey,
        sessionUuid: args.sessionUuid,
        acpSessionId: `acp_${args.session.agent}_${args.sessionUuid.slice(0, 6)}`,
        resumed: false,
        rebuilt: false,
      };
    },
    async runTurn(input) {
      workerTurns.push({ agent: input.session.agent, lane: input.session.lane });
      const runtime = appRef.runtime;
      const sid = input.handle.sessionUuid;

      if (input.session.agent === "brain") {
        // Brain receives colleague feedback, hands off to todo-worker asynchronously, and replies
        const handoff = await runtime.mcpHub.invokeTool(sid, "handoff_to_todo_worker", {
          title_hint: "核实纯决策检索灰度放量进度",
          summary: "同事询问纯决策知识检索灰度放量进度，已读文档并同步现状，需持续跟进全量。",
          category: "ops_feedback",
          priority: "p1",
          doc_urls: ["https://example.com/docx/rollout123"],
        });
        assert.equal(handoff.isError, undefined, "handoff_to_todo_worker must succeed");
        const handoffJson = JSON.parse(handoff.content.map((c) => c.text ?? "").join(""));
        assert.equal(handoffJson.queued, true);
        assert.equal(handoffJson.worker, "todo-worker");
        await runtime.mcpHub.invokeTool(sid, "send_message", { text: "已核实进度回你" });
        return { stopReason: "end_turn", assistantText: "done", cancelled: false };
      }

      if (input.session.agent === "todo-worker") {
        // Verify strict permission allowlist on todo-worker!
        if (input.permissionEvaluator) {
          const baseCtx = {
            workerId: "todo-worker",
            acpSessionId: input.handle.acpSessionId,
            sessionKey: input.session.sessionKey,
            traceId: input.traceId,
            session: input.session,
            options: [],
          };
          todoPermChecks.list = input.permissionEvaluator({
            ...baseCtx,
            toolTitle: "Run mcp_acp_session_hub_1234_todo_list_active",
          });
          todoPermChecks.upsert = input.permissionEvaluator({
            ...baseCtx,
            toolTitle: "Run mcp_acp_session_hub_1234_todo_upsert",
          });
          todoPermChecks.fetchDoc = input.permissionEvaluator({
            ...baseCtx,
            toolTitle: "Run mcp_acp_session_hub_1234_todo_fetch_feishu_doc",
          });
          todoPermChecks.shell = input.permissionEvaluator({
            ...baseCtx,
            toolTitle: "run_command rm -rf /tmp/foo",
          });
          todoPermChecks.send = input.permissionEvaluator({
            ...baseCtx,
            toolTitle: "Run mcp_acp_session_hub_1234_send_message",
          });
        }

        const activeRes = await runtime.mcpHub.invokeTool(sid, "todo_list_active", {});
        assert.equal(activeRes.isError, undefined);
        const activeList = JSON.parse(activeRes.content.map((c) => c.text ?? "").join("")).tasks as Array<{
          id: string;
          title: string;
        }>;
        const promptText = typeof input.prompt === "string" ? input.prompt : "";

        if (promptText.includes("passive_chat") && promptText.includes("https://example.com/docx/rollout123")) {
          // Passive unhandled DM with bare URL -> fetch actual doc title first!
          const docRes = await runtime.mcpHub.invokeTool(sid, "todo_fetch_feishu_doc", {
            url: "https://example.com/docx/rollout123",
          });
          assert.equal(docRes.isError, undefined);
          const docData = JSON.parse(docRes.content.map((c) => c.text ?? "").join(""));
          assert.equal(docData.title, "纯决策知识检索灰度放量计划");

          // Deduplicate against existing active todo instead of creating a 2nd todo!
          const existing = activeList.find((t) => t.title.includes("灰度放量"));
          assert.ok(existing, "todo-worker must see existing active todo from brain handoff");
          await runtime.mcpHub.invokeTool(sid, "todo_upsert", {
            task_id: existing.id,
            progress_note: "未接管私聊追加询问灰度文档进度，已合并到原待办",
          });
          return { stopReason: "end_turn", assistantText: "updated existing todo", cancelled: false };
        }

        await runtime.mcpHub.invokeTool(sid, "todo_upsert", {
          title: "核实纯决策检索灰度放量进度",
          detail: "来自 brain 转交：跟进纯决策知识检索灰度放量至全量",
          category: "ops_feedback",
          priority: "p1",
        });
        return { stopReason: "end_turn", assistantText: "created todo", cancelled: false };
      }

      if (input.session.agent === "memory-worker") {
        // Even if memory-worker emits a task candidate, autoTasks: ignore ensures it NEVER writes tasks!
        return {
          stopReason: "end_turn",
          assistantText: JSON.stringify({
            memories: [{ kind: "fact", subject: "灰度放量", content: "Batch 1 为泰国华商实例" }],
            tasks: [{ title: "不应由 memory-worker 创建的重复待办", detail: "ignored" }],
          }),
          cancelled: false,
        };
      }

      return { stopReason: "end_turn", assistantText: "ok", cancelled: false };
    },
    async shutdown() {},
  };

  const mockDocFetcher = {
    name: "mock-feishu-doc",
    canHandle: (url: string) => url.includes("example.com/docx/"),
    fetch: async (url: string) => ({
      sourceType: "document" as const,
      sourceId: "rollout123",
      sourceRef: url,
      title: "纯决策知识检索灰度放量计划",
      text: "Batch 1 泰国华商已开启灰度，Batch 2 计划下周全量。",
    }),
  };

  const app = new PersonalAgentApp({
    dbPath: ":memory:",
    acpBackend: acp,
    gatewayMode: "local-dev",
    interactiveWindowMs: 15,
    policy: {
      ownerIds: ["ou_owner"],
      modeDefaults: {
        interactive: {
          agent: "brain",
          profile: "collab_ro",
          stealth: false,
          requireReply: false,
          ports: ["direct_reply"],
          memoryScopes: ["shared"],
        },
      },
      rules: [
        {
          name: "rd_group_brain",
          who: ["*"],
          where: ["oc_rd"],
          trigger: "mention",
          mode: "interactive",
          agent: "brain",
          profile: "collab_ro",
          ports: ["direct_reply"],
          delegateTargets: ["coding-worker"],
        },
      ],
    },
    cognitive: {
      wikiDir: path.join(tmpDir, "wiki"),
      extractorWorkerId: "memory-worker",
      taskWorkerId: "coding-worker",
      todoWorkerId: "todo-worker",
      ingestionPolicy: { autoTasks: "ignore", autoFacts: "auto_commit" },
      extraFetchers: [mockDocFetcher],
      watchChatIds: ["oc_rd"],
      watchInternalDms: true,
      chatIngestDebounceMs: 20,
    },
  });
  appRef = app;

  try {
    await app.start();
    const gw = app.localDevGateway!;

    // 1. Mention in group -> brain replies AND asynchronously hands off to todo-worker (0 approval cards!)
    await gw.injectInbound({
      chatId: "oc_rd",
      chatType: "group",
      anchor: "t_rollout",
      senderId: "ou_colleague",
      senderName: "同事甲",
      atMe: true,
      content: "帮我看下纯决策灰度放量进度",
    });
    await waitFor(() => workerTurns.some((t) => t.agent === "todo-worker"));
    await app.todoCurator!.drain();

    assert.equal(app.tasks.listActiveInternal({ limit: 50 }).length, 1);
    assert.equal(app.inbox.listPendingInternal({ limit: 50 }).length, 0, "todo-worker must emit 0 approval cards");
    assert.equal(todoPermChecks.list, "auto_allow");
    assert.equal(todoPermChecks.upsert, "auto_allow");
    assert.equal(todoPermChecks.fetchDoc, "auto_allow");
    assert.equal(todoPermChecks.shell, "auto_deny");
    assert.equal(todoPermChecks.send, "auto_deny");

    // 2. Unhandled internal DM with bare doc URL -> memory-worker writes memory only (autoTasks=ignore),
    //    todo-worker reads real doc title via todo_fetch_feishu_doc & merges into the SAME existing todo!
    await gw.injectInbound({
      chatId: "dm_unhandled_colleague",
      chatType: "p2p",
      senderId: "ou_other",
      senderName: "同事乙",
      atMe: false,
      content: "https://example.com/docx/rollout123 这个放量到什么进度了？",
    });
    await new Promise((r) => setTimeout(r, 60));
    await app.chatStreamObserver.flushAll();
    await app.todoCurator!.drain();

    assert.equal(
      app.tasks.listActiveInternal({ limit: 50 }).length,
      1,
      "Must still be 1 deduplicated todo (merged by todo-worker, and memory-worker did not create a duplicate)"
    );
    assert.equal(app.inbox.listPendingInternal({ limit: 50 }).length, 0);
    assert.ok(workerTurns.some((t) => t.agent === "todo-worker" && t.lane === "todo"));
    assert.ok(workerTurns.some((t) => t.agent === "memory-worker" && t.lane === "ingest"));
  } finally {
    await app.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

async function waitFor(fn: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("Timed out waiting for condition");
}
