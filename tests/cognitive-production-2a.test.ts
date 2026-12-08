import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { AcpBackend, AcpSessionHandle, AcpTurnInput, AcpTurnResult } from "agent-framework-acp/kernel";
import { buildAccessScope } from "agent-framework-acp/presets/cognitive-memory";
import { PersonalAgentApp } from "../src/app.js";
import { FeishuDocFetcher, FeishuMinuteFetcher, parseFetchedPayload } from "../src/ingestion/feishu-fetchers.js";
import { buildInboxReviewCard } from "../src/owner-bot/card-builder.js";

class MockExtractorAcpBackend implements AcpBackend {
  turns: AcpTurnInput[] = [];
  nextExtractorReply = "{}";

  async ensureSession(args: {
    session: { sessionKey: string; agent: string };
    sessionUuid: string;
  }): Promise<AcpSessionHandle> {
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
    const isExtractor = input.session.agent === "codex-extractor";
    return {
      stopReason: "end_turn",
      assistantText: isExtractor ? this.nextExtractorReply : "normal chat reply",
      cancelled: false,
    };
  }

  async shutdown(): Promise<void> {}
}

test("Stage 2A: FeishuDocFetcher & FeishuMinuteFetcher unwrap CLI JSON and enforce sec_label -> Ring", async () => {
  const mcpEnvelope = JSON.stringify({
    status: "success",
    data: {
      response: {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              doc_id: "DocTokenXYZ",
              title: "核心架构机密方案",
              markdown: "## 方案\n包含内部阈值",
              revision_id: 42,
              sec_label: "L3",
            }),
          },
        ],
      },
    },
  });

  const parsed = parseFetchedPayload(mcpEnvelope, "fallback");
  assert.equal(parsed.docId, "DocTokenXYZ");
  assert.equal(parsed.title, "核心架构机密方案");
  assert.equal(parsed.revision, "42");
  assert.equal(parsed.secLabel, "L3");

  let capturedEnv: Record<string, string> = {};
  const docFetcher = new FeishuDocFetcher({
    fetchCommand: "mock-doc-cmd",
    execFn: async (_cmd, env) => {
      capturedEnv = env;
      return { stdout: mcpEnvelope, stderr: "" };
    },
  });

  assert.equal(docFetcher.canHandle("https://www.feishu.cn/docx/DocTokenXYZ"), true);
  assert.equal(docFetcher.canHandle("https://example.com/docx/DocTokenXYZ"), false);

  // Even if caller passes defaultRing=team_shared, L3 sec_label MUST lock ring to owner_private!
  const raw = await docFetcher.fetch("https://www.feishu.cn/docx/DocTokenXYZ", {
    defaultRing: "team_shared",
    chatId: "oc_pub",
  });
  assert.equal(capturedEnv.TARGET_TOKEN, "DocTokenXYZ");
  assert.equal(raw.ring, "owner_private");
  assert.equal(raw.sourceId, "feishu:doc:DocTokenXYZ");
  assert.equal(raw.revision, "42");

  const minFetcher = new FeishuMinuteFetcher({
    fetchCommand: "mock-min-cmd",
    execFn: async () => ({
      stdout: JSON.stringify({ minute_token: "obcn123", title: "周会妙记", transcript: "张三: 周五上线" }),
      stderr: "",
    }),
  });
  assert.equal(minFetcher.canHandle("https://www.feishu.cn/minutes/obcn123"), true);
  const rawMin = await minFetcher.fetch("https://www.feishu.cn/minutes/obcn123");
  assert.equal(rawMin.sourceType, "transcript");
  assert.equal(rawMin.ring, "owner_private");
});

test("Stage 2A: Owner /remember /todo /ingest commands, non-owner blocking, and OwnerBot Inbox card resolution", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-stage2a-"));
  const acp = new MockExtractorAcpBackend();
  const mockDocFetcher = new FeishuDocFetcher({
    fetchCommand: "mock-doc",
    execFn: async () => ({
      stdout: JSON.stringify({
        doc_id: "PrdDoc99",
        title: "搜索改版 PRD",
        markdown: "## 需求目标\n优化搜索排序，请周五前完成评审。",
        revision_id: 7,
        sec_label: "L2",
      }),
      stderr: "",
    }),
  });

  const app = new PersonalAgentApp({
    dbPath: ":memory:",
    acpBackend: acp,
    gatewayMode: "local-dev",
    interactiveWindowMs: 20,
    observationDebounceMs: 40,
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
          name: "owner_self",
          who: ["owner"],
          where: ["self"],
          trigger: "any",
          mode: "interactive",
          agent: "codex",
          profile: "owner",
          ports: ["direct_reply"],
          memoryScopes: ["personal", "shared"],
          browser: "full",
        },
      ],
    },
    cognitive: {
      wikiDir: path.join(tmpDir, "wiki"),
      extractorWorkerId: "codex-extractor",
      extraFetchers: [mockDocFetcher],
      ingestionPolicy: {
        documentTaskAllowlist: ["PrdDoc99"],
      },
    },
  });

  try {
    const { consoleUrl } = await app.start();
    const gw = app.localDevGateway!;

    // 1. Non-owner attempting /remember MUST NOT write into MemoryStore
    await gw.injectInbound({
      chatId: "oc_group_1",
      chatType: "group",
      senderId: "ou_stranger",
      content: "/remember --team 伪造数据",
    });
    assert.equal(app.memories.list({}, buildAccessScope({ audience: "owner_dm" })).length, 0);

    // 2. Owner runs /remember & /todo in self chat -> 0 ACP turns, instant confirmation!
    await gw.injectInbound({
      chatId: "oc_self",
      chatType: "self",
      isSelfChat: true,
      senderId: "ou_owner",
      content: "/remember --team [王小明|老王] 负责结算引擎",
    });
    await gw.injectInbound({
      chatId: "oc_self",
      chatType: "self",
      isSelfChat: true,
      senderId: "ou_owner",
      content: "/todo --p1 --cat=prd_review 评审 Q4 搜索改版",
    });
    assert.equal(acp.turns.length, 0);

    const ownerScope = buildAccessScope({ audience: "owner_dm" });
    assert.equal(app.memories.list({}, ownerScope).length, 1);
    assert.equal(app.tasks.list({}, ownerScope).length, 1);
    const replies = gw.listMessages("oc_self").filter((m) => m.direction === "outbound");
    assert.ok(replies.some((m) => m.text.includes("/remember 完成")));
    assert.ok(replies.some((m) => m.text.includes("/todo 完成")));

    // 3a. Unallowlisted Wiki/Doc MUST NOT extract tasks (default-deny), while Wiki & Memory still ingest
    acp.nextExtractorReply = JSON.stringify({
      memories: [{ kind: "fact", subject: "历史归档", content: "这是一份不提取待办的历史文档" }],
      tasks: [{ title: "不应进入待办的历史诉求", detail: "应被白名单拦截", category: "general" }],
    });
    const unallowlistedReport = await app.ingestion.ingest({
      sourceType: "document",
      sourceId: "feishu_doc:ArchiveDoc01",
      sourceRef: "https://www.feishu.cn/docx/ArchiveDoc01",
      title: "历史归档文档",
      secLabel: "L2",
      text: "需要跟进的历史事项",
    });
    assert.equal(unallowlistedReport.memoriesAdded.length, 1);
    assert.equal(unallowlistedReport.tasksCreated.length, 0);
    assert.equal(unallowlistedReport.inboxCreated.length, 0);

    // 3b. Owner runs /ingest <allowlisted-feishu-doc-url> -> invokes codex-extractor + indexes Wiki + sends Inbox card!
    acp.nextExtractorReply = JSON.stringify({
      memories: [{ kind: "fact", subject: "搜索改版", content: "搜索改版目标是优化排序相关性" }],
      tasks: [{ title: "周五前完成搜索改版 PRD 评审", detail: "请周五前给出评审意见", category: "prd_review" }],
    });
    await gw.injectInbound({
      chatId: "oc_self",
      chatType: "self",
      isSelfChat: true,
      senderId: "ou_owner",
      content: "/ingest https://www.feishu.cn/docx/PrdDoc99",
    });

    // Verify extractor ran on dedicated ingest lane with auto_deny
    const extTurn = acp.turns.find((t) => t.session.agent === "codex-extractor");
    assert.ok(extTurn, "Expected codex-extractor turn for document ingestion");
    assert.equal(extTurn.session.lane, "ingest");

    // Verify Wiki indexed under team_shared (from L2 sec_label!)
    const wikiPage = app.wiki.getPage("docs/PrdDoc99", buildAccessScope({ audience: "internal_group" }));
    assert.equal(wikiPage.page?.title, "搜索改版 PRD");
    assert.equal(wikiPage.page?.ring, "team_shared");

    // Verify passive task went to Inbox + OwnerBot notification recorded
    const pendingInbox = app.inbox.list({ status: "pending" }, ownerScope);
    assert.equal(pendingInbox.length, 1);
    const card = buildInboxReviewCard(pendingInbox[0]!);
    assert.equal(card.schema, "2.0");
    assert.ok(app.ownerBot.listNotifications(10).some((n) => n.notification.traceId === pendingInbox[0]!.id));

    // 4. Simulate Owner clicking "记入待办" on mobile OwnerBot card -> auto-creates Task!
    const handled = await app.ownerBot.handleRawCardCallback({
      action: {
        value: {
          kind: "inbox.resolve",
          inboxId: pendingInbox[0]!.id,
          chosenOptionId: "approve_task",
          optionLabel: "记入待办",
        },
      },
    });
    assert.equal(handled, true);
    assert.equal(app.inbox.list({ status: "pending" }, ownerScope).length, 0);
    assert.equal(app.tasks.list({}, ownerScope).length, 2);

    // 5. Verify Cognitive Admin API mounted on Console server
    const statsResp = await fetch(`${consoleUrl}/api/cognitive/stats`);
    assert.equal(statsResp.status, 200);
    const { stats } = (await statsResp.json()) as {
      stats: { wiki: { pages: number }; tasksByStatus: Record<string, number> };
    };
    assert.equal(stats.wiki.pages, 1);
    assert.equal(stats.tasksByStatus.open, 1);
    assert.equal(stats.tasksByStatus.waiting_external, 1);
  } finally {
    await app.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
