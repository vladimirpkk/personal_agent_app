import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import type { AcpBackend, AcpWorkerConfig } from "agent-framework-acp/kernel";
import type { PolicyConfig } from "agent-framework-acp/presets/chat-proxy";
import { PersonalAgentApp } from "../src/app.js";

describe("Complete 6-Module Audit Console & Capabilities Inventory", () => {
  it("serves capabilities (Skills + redacted external MCP + built-in MCP stats), inbound audit, turn transcripts, sensitive actions, and exports", async () => {
    // Create an isolated synthetic HOME with a real SKILL.md
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "audit-cap-home-"));
    const skillDir = path.join(tmpHome, ".gemini", "config", "skills", "release-checker");
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, "SKILL.md"),
      `---\nname: release-checker\ndescription: Verify release checklist before deploy\n---\n# Release Checker\n`,
      "utf8"
    );

    const workers: AcpWorkerConfig[] = [
      {
        id: "agy_main",
        command: "agy",
        args: ["acp"],
        env: { HOME: tmpHome },
        defaultModel: "gemini-2.5-pro",
        systemPrompt: "Be concise.",
        extraMcpServersProvider: () => [
          {
            name: "internal_docs",
            transport: "stdio",
            command: "node",
            args: ["docs-mcp.js"],
            env: { DOCS_API_TOKEN: "SUPER_SECRET_DO_NOT_LEAK" },
          },
        ],
      },
    ];

    const policy: PolicyConfig = {
      ownerIds: ["ou_owner"],
      modeDefaults: {
        interactive: {
          agent: "agy_main",
          profile: "owner",
          stealth: false,
          requireReply: true,
          ports: ["direct_reply", "whisper_owner"],
          memoryScopes: ["personal", "shared"],
        },
      },
      rules: [
        {
          name: "owner_cmd",
          who: ["owner"],
          where: ["*"],
          trigger: "command:/o",
          mode: "interactive",
          agent: "agy_main",
          profile: "owner",
          ports: ["direct_reply", "whisper_owner"],
        },
      ],
    };

    let app!: PersonalAgentApp;
    const acp: AcpBackend = {
      async ensureSession(args) {
        return {
          workerId: args.session.agent,
          sessionKey: args.session.sessionKey,
          sessionUuid: args.sessionUuid,
          acpSessionId: `acp_${args.sessionUuid.slice(0, 6)}`,
          resumed: false,
          rebuilt: false,
        };
      },
      async runTurn(input) {
        await app.runtime.mcpHub.invokeTool(input.handle.sessionUuid, "send_message", {
          text: "Audit check complete!",
          mentions: [{ user_id: "u_alice", name: "Alice" }],
        });
        return { stopReason: "end_turn", assistantText: "Audit check complete!", cancelled: false };
      },
      async shutdown() {},
    };

    app = new PersonalAgentApp({
      dbPath: ":memory:",
      policy,
      workers,
      acpBackend: acp,
      gatewayMode: "local-dev",
      interactiveWindowMs: 5,
      consolePort: 0,
    });

    try {
      const { consoleUrl } = await app.start();

      // 1. Console UI serves upgraded Audit Console HTML
      const htmlRes = await fetch(consoleUrl);
      assert.equal(htmlRes.status, 200);
      const html = await htmlRes.text();
      assert.ok(html.includes("Agent Audit"));
      assert.ok(html.includes("Skills &amp; MCP 资产"));

      // 2. Inject an ignored message + an allowed /o command
      await app.localDevGateway!.injectInbound({
        chatId: "oc_noise",
        senderId: "u_other",
        senderName: "Other",
        content: "hello random",
      });
      const okEv = await app.localDevGateway!.injectInbound({
        chatId: "oc_team",
        chatName: "Team",
        senderId: "ou_owner",
        senderName: "Owner",
        isSelfAccount: true,
        content: "/o run audit check",
      });

      // Wait for persisted turn completion
      let detail: { turn: { status: string; toolCallCount: number } | null; events: unknown[] } = {
        turn: null,
        events: [],
      };
      for (let i = 0; i < 60; i++) {
        const r = await fetch(`${consoleUrl}/api/audit/turns/${encodeURIComponent(okEv.traceId)}`);
        if (r.ok) {
          detail = (await r.json()) as typeof detail;
          if (detail.turn?.status === "completed") break;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.equal(detail.turn?.status, "completed");
      assert.equal(detail.turn?.toolCallCount, 1);

      // 3. Verify Capabilities Inventory (Skill discovered + external MCP secret redacted + builtin tool stats updated!)
      const capRes = await fetch(`${consoleUrl}/api/capabilities`);
      assert.equal(capRes.status, 200);
      const capText = await capRes.text();
      assert.equal(capText.includes("SUPER_SECRET_DO_NOT_LEAK"), false, "External MCP secret leaked!");
      const cap = JSON.parse(capText) as {
        workers: Array<{ id: string; skillCount: number; externalMcpCount: number }>;
        skills: Array<{ name: string; description: string; workerIds: string[] }>;
        builtinMcpTools: Array<{ name: string; totalCalls: number }>;
        externalMcpServers: Array<{ name: string; envKeys: string[] }>;
      };
      assert.equal(cap.workers[0]?.id, "agy_main");
      assert.ok(cap.skills.some((s) => s.name === "release-checker" && s.workerIds.includes("agy_main")));
      assert.deepEqual(cap.externalMcpServers[0]?.envKeys, ["DOCS_API_TOKEN"]);
      const sendStat = cap.builtinMcpTools.find((t) => t.name === "send_message");
      assert.equal(sendStat?.totalCalls, 1);

      // 4. Verify inbound audit + actions ledger + analytics + exports
      const inbound = (await (await fetch(`${consoleUrl}/api/chat/audit/inbound`)).json()) as {
        records: Array<{ verdict: string }>;
      };
      assert.equal(inbound.records.length, 2);
      assert.ok(inbound.records.some((r) => r.verdict === "ignore"));
      assert.ok(inbound.records.some((r) => r.verdict === "allow"));

      const actions = (await (await fetch(`${consoleUrl}/api/audit/actions?category=outbound`)).json()) as {
        actions: Array<{ action: string; summary: string }>;
      };
      assert.equal(actions.actions.length, 1);
      assert.equal(actions.actions[0]?.action, "send_message");

      const exportCsv = await fetch(`${consoleUrl}/api/chat/audit/export?format=csv`);
      assert.equal(exportCsv.status, 200);
      assert.ok((await exportCsv.text()).includes("owner_cmd"));
    } finally {
      await app.stop();
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });
});
