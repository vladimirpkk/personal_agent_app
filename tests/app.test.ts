import assert from "node:assert/strict";
import http from "node:http";
import { describe, it } from "node:test";
import { WebSocketServer } from "ws";
import type { AcpBackend } from "agent-framework-acp/kernel";
import type { GatewayEvent, PolicyConfig } from "agent-framework-acp/presets/chat-proxy";
import { PersonalAgentApp } from "../src/app.js";
import { HttpWsGatewayClient } from "../src/gateways/http-ws-gateway.js";
import {
  buildOwnerBotCard,
  parseCardCallbackToControlAction,
} from "../src/owner-bot/card-builder.js";

function makeTestPolicy(): PolicyConfig {
  return {
    ownerIds: ["ou_owner"],
    scopes: {
      open_dms: ["oc_dm_alice"],
      watch_groups: ["oc_watch_1"],
    },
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
        ports: ["submit_draft", "whisper_owner", "silent"],
        memoryScopes: ["shared"],
      },
    },
    rules: [
      {
        name: "owner_g",
        who: ["owner"],
        where: ["*"],
        trigger: "command:/g",
        mode: "interactive",
        agent: "agy",
        profile: "owner",
        ports: ["direct_reply", "whisper_owner"],
        memoryScopes: ["personal", "shared"],
      },
      {
        name: "open_dm",
        who: ["*"],
        where: ["#open_dms"],
        trigger: "any",
        mode: "interactive",
        agent: "codex",
        profile: "collab_ro",
        ports: ["direct_reply", "submit_draft", "whisper_owner"],
      },
      {
        name: "watch_obs",
        who: ["*"],
        where: ["#watch_groups"],
        trigger: "unmentioned",
        mode: "observation",
        agent: "codex",
        profile: "observer_ro",
        ports: ["submit_draft", "whisper_owner", "silent"],
      },
    ],
  };
}

describe("OwnerBot Card Builder & Callback Parser", () => {
  it("builds valid Feishu Schema 2.0 cards and parses button/form callbacks cleanly", () => {
    const draftCard = buildOwnerBotCard({
      kind: "draft_approval",
      title: "草稿审批",
      body: "建议回复内容",
      traceId: "tr_1",
      draftId: "draft_123",
      jumpUrl: "https://feishu.cn/chat/1",
    });
    assert.equal(draftCard.schema, "2.0");
    assert.ok(JSON.stringify(draftCard).includes("draft.approve"));

    const parsedApprove = parseCardCallbackToControlAction({
      action: { value: { kind: "draft.approve", draftId: "draft_123" } },
    });
    assert.deepEqual(parsedApprove, {
      action: "draft.approve",
      payload: { draftId: "draft_123" },
    });

    const escCard = buildOwnerBotCard({
      kind: "escalation",
      title: "需要介入",
      body: "是否同意改期？",
      traceId: "tr_2",
      escalationId: "esc_99",
      actions: [{ id: "yes", label: "同意" }],
    });
    assert.ok(JSON.stringify(escCard).includes("owner_answer"));

    const parsedForm = parseCardCallbackToControlAction({
      action: {
        value: { kind: "escalation.respond", escalationId: "esc_99" },
        form_value: { owner_answer: "可以，改到周四下午两点" },
      },
    });
    assert.deepEqual(parsedForm, {
      action: "escalation.respond",
      payload: {
        escalationId: "esc_99",
        answer: "可以，改到周四下午两点",
        chosenOptionId: undefined,
      },
    });
  });
});

describe("PersonalAgentApp end-to-end (Console UI + API + SSE + OwnerBot + LocalDevGateway)", () => {
  it("serves Console UI, enforces API Bearer auth, runs /g, observation draft approval, and open-DM ask_human", async () => {
    let app!: PersonalAgentApp;

    const mockAcp: AcpBackend = {
      async ensureSession(args) {
        return {
          workerId: args.session.agent,
          sessionKey: args.session.sessionKey,
          sessionUuid: args.sessionUuid,
          acpSessionId: `acp_${args.session.agent}_1`,
          resumed: false,
          rebuilt: false,
        };
      },
      async runTurn(input) {
        const mode = input.session.metadata?.executionMode;
        const chatId = String(input.session.metadata?.chatId ?? "");

        if (mode === "observation") {
          await app.runtime.mcpHub.invokeTool(input.handle.sessionUuid, "submit_draft", {
            text: "Watch group suggested answer",
            reason: "Helpful draft",
          });
          return { stopReason: "end_turn", assistantText: "drafted", cancelled: false };
        }

        if (chatId === "oc_dm_alice") {
          const escRes = await app.runtime.mcpHub.invokeTool(input.handle.sessionUuid, "ask_human", {
            question: "Alice asks to reschedule review to Friday?",
            context: "Open DM escalation",
          });
          const parsed = JSON.parse(escRes.content[0]!.text) as { answered: boolean; answer?: string };
          await app.runtime.mcpHub.invokeTool(input.handle.sessionUuid, "send_message", {
            text: `Owner confirmed: ${parsed.answer}`,
          });
          return { stopReason: "end_turn", assistantText: "replied", cancelled: false };
        }

        await app.runtime.mcpHub.invokeTool(input.handle.sessionUuid, "send_message", {
          text: `Hello from ${input.handle.workerId}`,
        });
        return { stopReason: "end_turn", assistantText: "done", cancelled: false };
      },
      async shutdown() {},
    };

    const token = "console-secret-123";
    app = new PersonalAgentApp({
      dbPath: ":memory:",
      policy: makeTestPolicy(),
      acpBackend: mockAcp,
      gatewayMode: "local-dev",
      adminAuthToken: token,
      interactiveWindowMs: 10,
      observationDebounceMs: 10,
    });

    const { consoleUrl } = await app.start();
    const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };

    try {
      // 1. Static agent-console HTML loads cleanly without auth header (UI prompts for token)
      const htmlResp = await fetch(`${consoleUrl}/`);
      assert.equal(htmlResp.status, 200);
      const html = await htmlResp.text();
      assert.ok(html.includes("Agent Console"));

      // 2. Proxied /api/* enforces Bearer auth
      const unauth = await fetch(`${consoleUrl}/api/app/info`);
      assert.equal(unauth.status, 401);

      const infoResp = await fetch(`${consoleUrl}/api/app/info`, { headers });
      assert.equal(infoResp.status, 200);
      const info = (await infoResp.json()) as { gatewayMode: string };
      assert.equal(info.gatewayMode, "local-dev");

      // 3. `/g` command in ignore group -> agy direct reply
      await fetch(`${consoleUrl}/api/dev/inbound`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          chatId: "oc_ignore_99",
          chatType: "group",
          senderId: "ou_owner",
          isSelfAccount: true,
          content: "/g ping",
        }),
      });
      await waitFor(() => app.localDevGateway!.listMessages("oc_ignore_99").length >= 2);
      const msgs = app.localDevGateway!.listMessages("oc_ignore_99");
      assert.equal(msgs[1]?.text, "Hello from agy");

      // 4. Watch group observation -> draft card -> approve via OwnerBot card callback -> delivered
      await fetch(`${consoleUrl}/api/dev/inbound`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          chatId: "oc_watch_1",
          chatType: "group",
          senderId: "ou_peer",
          content: "Any update on the release?",
        }),
      });
      await waitFor(() => app.orchestrator.listDrafts("pending").length === 1);
      const draftId = app.orchestrator.listDrafts("pending")[0]!.draftId;

      const handled = await app.ownerBot.handleRawCardCallback({
        action: { value: { kind: "draft.approve", draftId } },
      });
      assert.equal(handled, true);
      assert.equal(app.orchestrator.chatStore.getDraft(draftId)?.status, "sent");
      assert.ok(
        app.localDevGateway!
          .listMessages("oc_watch_1")
          .some((m) => m.direction === "outbound" && m.text === "Watch group suggested answer")
      );

      // 5. Open DM -> ask_human -> OwnerBot card form submission -> replies to Alice
      await fetch(`${consoleUrl}/api/dev/inbound`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          chatId: "oc_dm_alice",
          chatType: "p2p",
          senderId: "ou_alice",
          content: "Can we move Friday review?",
        }),
      });
      await waitFor(() => app.escalationBroker.listPending().length === 1);
      const escId = app.escalationBroker.listPending()[0]!.escalationId;

      await app.ownerBot.handleRawCardCallback({
        action: {
          value: { kind: "escalation.respond", escalationId: escId },
          form_value: { owner_answer: "Yes, Friday 3pm" },
        },
      });
      await waitFor(() =>
        app.localDevGateway!
          .listMessages("oc_dm_alice")
          .some((m) => m.direction === "outbound" && m.text.includes("Yes, Friday 3pm"))
      );
    } finally {
      await app.stop();
    }
  });
});

describe("HttpWsGatewayClient (Step 2 isolated lark-gateway contract)", () => {
  it("receives WS events, sends ACKs, and calls HTTP sendMessage / getChatMeta", async () => {
    const receivedAcks: number[] = [];
    const sentPayloads: unknown[] = [];

    const httpSrv = http.createServer(async (req, res) => {
      if (req.url === "/v1/messages/send" && req.method === "POST") {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(Buffer.from(c));
        sentPayloads.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ delivered: true, msgId: "om_gw_1" }));
        return;
      }
      if (req.url?.startsWith("/v1/chats/") && req.method === "GET") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ chatId: "oc_1", exists: true, isExternal: false, isSelfChat: false }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const wss = new WebSocketServer({ server: httpSrv, path: "/ws/events" });
    await new Promise<void>((r) => httpSrv.listen(0, "127.0.0.1", r));
    const addr = httpSrv.address();
    assert.ok(addr && typeof addr !== "string");

    wss.on("connection", (ws) => {
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString("utf8")) as { type?: string; seq?: number };
        if (msg.type === "ack" && typeof msg.seq === "number") receivedAcks.push(msg.seq);
      });
      ws.send(
        JSON.stringify({
          type: "owner.activity",
          seq: 42,
          traceId: "tr_ws",
          accountId: "acc",
          eventTimeMs: Date.now(),
          chatId: "oc_1",
          anchor: "main",
        })
      );
    });

    const client = new HttpWsGatewayClient({
      httpBaseUrl: `http://127.0.0.1:${addr.port}`,
      wsUrl: `ws://127.0.0.1:${addr.port}/ws/events`,
      authToken: "gw-secret",
    });

    const inbound: GatewayEvent[] = [];
    try {
      await client.start(async (ev) => {
        inbound.push(ev);
        await client.ackEvent(ev.seq);
      });
      await waitFor(() => inbound.length === 1 && receivedAcks.includes(42));

      const sendRes = await client.sendMessage({
        chatId: "oc_1",
        text: "hello via gateway",
        idempotencyKey: "k_1",
      });
      assert.equal(sendRes.delivered, true);
      assert.equal(sendRes.msgId, "om_gw_1");
      assert.equal(sentPayloads.length, 1);

      const meta = await client.getChatMeta("oc_1");
      assert.equal(meta.exists, true);
    } finally {
      await client.stop();
      wss.close();
      await new Promise<void>((r) => httpSrv.close(() => r()));
    }
  });
});

async function waitFor(predicate: () => boolean, timeoutMs = 2500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.ok(predicate(), "Timed out waiting for condition");
}
