import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { describe, it } from "node:test";
import type { AcpBackend } from "agent-framework-acp/kernel";
import type { PolicyConfig } from "agent-framework-acp/presets/chat-proxy";
import { PersonalAgentApp } from "../src/app.js";

function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close(() => reject(new Error("failed_to_bind_ephemeral_port")));
        return;
      }
      const { port } = addr;
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

const PY_BRIDGE_SERVER_SCRIPT = `
import asyncio, json, os, sys
from pathlib import Path
from types import SimpleNamespace
import uvicorn
from fastapi import Request
from lark_gateway.backend import LarkxTransportBackend
from lark_gateway.hub import GatewayEventHub
from lark_gateway.server import create_gateway_app
from lark_gateway.store import GatewayStore

class MockLarkClient:
    def __init__(self):
        self.sends = []
        self.forwards = []
        self.reactions = []

    def send(self, chat_id, **kwargs):
        self.sends.append({"chat_id": chat_id, **kwargs})
        return f"lark_out_{len(self.sends)}"

    def forward(self, msg_ids, chat_id, merge=False):
        self.forwards.append({"msg_ids": msg_ids, "chat_id": chat_id, "merge": merge})
        return [f"lark_fwd_{len(self.forwards)}"]

    def create_chat(self, user_id):
        return f"dm_{user_id}"

    def add_reaction(self, msg_id, emoji):
        self.reactions.append(("add", msg_id, emoji))

    def remove_reaction(self, msg_id, emoji):
        self.reactions.append(("remove", msg_id, emoji))

    def message_link(self, chat_id, msg_id):
        return f"https://applink.feishu.cn/client/message/link/open?chat={chat_id}&msg={msg_id}"

    def get_user_name(self, user_id, chat_id):
        return {"ou_owner": "Owner", "u_alice": "Alice"}.get(str(user_id), str(user_id))

    def get_group_name(self, chat_id):
        return "Bridge Group"

    def get_chat_info(self, chat_id):
        return {"id": chat_id, "name": "Bridge Group", "type": 2, "memberCount": 4, "isCrossTenant": False, "chatMode": 1}

    def is_thread_chat(self, chat_id):
        return False

    def is_bot(self, user_id):
        return False

    def search(self, query):
        return [{"type": "user", "id": "u_charlie", "title": "<em>Charlie</em>", "summary": "Platform"}]

    def api(self, req_type, data):
        if req_type == "chats.PullChatChattersRequest":
            return {
                "chatters": {"u_alice": {"id": "u_alice", "name": "Alice", "type": 1}},
                "groupNicknames": {"u_alice": "Alice (Team)"},
                "nextCursor": 0,
                "nextOffset": "",
            }
        return {}

    def close(self):
        pass

port = int(os.environ["TEST_GW_PORT"])
token = os.environ["TEST_GW_TOKEN"]
store = GatewayStore(":memory:")
hub = GatewayEventHub()
fake_auth = SimpleNamespace(cookies={"session": "ok"}, user_id="ou_owner", region=SimpleNamespace(name="feishu", locale="zh_CN"), transient_error=False)
mock_client = MockLarkClient()
backend = LarkxTransportBackend(
    account_id="bridge_acc",
    credentials_path=Path("/tmp/unused-bridge-cred.json"),
    store=store,
    hub=hub,
    catchup_enabled=False,
    auth_factory=lambda _p: fake_auth,
    client_factory=lambda _a: mock_client,
)
backend.SELF_ECHO_WAIT = 0.01
backend._auth = fake_auth
backend._client = mock_client
backend._state = "running"

app = create_gateway_app(backend=backend, hub=hub, auth_token=token, auto_start_backend=False)

@app.post("/_test/inject")
async def test_inject(request: Request):
    raw = await request.json()
    await backend.handle_raw_message(raw, source="live")
    return {"ok": True}

@app.get("/_test/state")
async def test_state():
    return {
        "sends": mock_client.sends,
        "forwards": mock_client.forwards,
        "reactions": mock_client.reactions,
        "ackedSeq": hub.acked_seq,
    }

uvicorn.run(app, host="127.0.0.1", port=port, log_level="error")
`;

describe("Cross-process Node PersonalAgentApp <-> Python lark-gateway bridge", () => {
  const pythonBin = path.resolve(process.cwd(), "lark-gateway/.venv/bin/python");
  const hasVenv = fs.existsSync(pythonBin);

  it(
    "streams inbound WS events, executes @mentions + list_chat_members + search_directory + forward_message, and ACKs seq over real loopback HTTP/WS",
    { skip: !hasVenv ? "lark-gateway/.venv not installed" : false },
    async () => {
      const gwPort = await findFreePort();
      const gwToken = "bridge-test-token-123";
      const baseUrl = `http://127.0.0.1:${gwPort}`;

      const pyProc: ChildProcess = spawn(pythonBin, ["-c", PY_BRIDGE_SERVER_SCRIPT], {
        env: {
          ...process.env,
          TEST_GW_PORT: String(gwPort),
          TEST_GW_TOKEN: gwToken,
        },
        stdio: ["ignore", "pipe", "pipe"],
      });

      let pyStderr = "";
      pyProc.stderr?.on("data", (d) => {
        pyStderr += String(d);
      });

      // Wait for Python uvicorn health
      let healthy = false;
      for (let i = 0; i < 60; i++) {
        try {
          const r = await fetch(`${baseUrl}/health`);
          if (r.ok) {
            healthy = true;
            break;
          }
        } catch {
          // Not up yet
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.equal(healthy, true, `Python lark-gateway failed to start: ${pyStderr}`);

      const policy: PolicyConfig = {
        ownerIds: ["ou_owner"],
        modeDefaults: {
          interactive: {
            agent: "codex",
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
            agent: "codex",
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
          // 1. Lookup current group member via Python lark-gateway
          const memRes = await app.runtime.mcpHub.invokeTool(
            input.handle.sessionUuid,
            "list_chat_members",
            { query: "Alice" }
          );
          assert.equal(memRes.isError, undefined);
          assert.ok(memRes.content[0]?.text?.includes("Alice (Team)"));

          // 2. Search directory for Charlie via Python lark-gateway
          const dirRes = await app.runtime.mcpHub.invokeTool(
            input.handle.sessionUuid,
            "search_directory",
            { query: "Charlie" }
          );
          assert.equal(dirRes.isError, undefined);
          assert.ok(dirRes.content[0]?.text?.includes("u_charlie"));

          // 3. Merge-forward to Charlie via Python lark-gateway
          const fwdRes = await app.runtime.mcpHub.invokeTool(
            input.handle.sessionUuid,
            "forward_message",
            {
              message_ids: ["m_in_1"],
              target_user_id: "u_charlie",
              merge: true,
            }
          );
          assert.equal(fwdRes.isError, undefined);
          assert.ok(fwdRes.content[0]?.text?.includes("lark_fwd_1"));

          // 4. Send reply with real @mention via Python lark-gateway
          const sendRes = await app.runtime.mcpHub.invokeTool(
            input.handle.sessionUuid,
            "send_message",
            {
              text: "已转发给 Charlie，顺便 @Alice 同步一下",
              format: "markdown",
              mentions: [{ user_id: "u_alice", name: "Alice" }],
            }
          );
          assert.equal(sendRes.isError, undefined);
          return { stopReason: "end_turn", assistantText: "done", cancelled: false };
        },
        async shutdown() {},
      };

      app = new PersonalAgentApp({
        dbPath: ":memory:",
        policy,
        gatewayMode: "http-ws",
        httpWsGateway: {
          httpBaseUrl: baseUrl,
          wsUrl: `ws://127.0.0.1:${gwPort}/ws/events`,
          authToken: gwToken,
        },
        acpBackend: acp,
        consolePort: 0,
      });

      try {
        await app.start();

        // Wait until WS client connects to Python lark-gateway
        for (let i = 0; i < 40; i++) {
          const h = (await (await fetch(`${baseUrl}/health`)).json()) as { wsSubscribers: number };
          if (h.wsSubscribers >= 1) break;
          await new Promise((r) => setTimeout(r, 50));
        }

        // Inject inbound owner message into Python lark-gateway
        const injectRes = await fetch(`${baseUrl}/_test/inject`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            msg_id: "m_in_1",
            chat_id: "oc_bridge_1",
            chat_type: 2,
            scope: "chat",
            anchor: "",
            position: 1,
            msg_type: 4,
            msg_type_name: "TEXT",
            from_id: "ou_owner",
            at_me: false,
            create_time: Math.floor(Date.now() / 1000),
            content: "/o 转发给 Charlie 并 @Alice",
          }),
        });
        assert.equal(injectRes.status, 200);

        // Wait until Python gateway receives both forward and send
        let gwState: {
          sends: Array<Record<string, unknown>>;
          forwards: Array<Record<string, unknown>>;
          reactions: Array<[string, string, string]>;
          ackedSeq: number;
        } = { sends: [], forwards: [], reactions: [], ackedSeq: 0 };

        for (let i = 0; i < 80; i++) {
          gwState = (await (await fetch(`${baseUrl}/_test/state`)).json()) as typeof gwState;
          if (gwState.sends.length >= 1 && gwState.forwards.length >= 1 && gwState.ackedSeq >= 1) {
            break;
          }
          await new Promise((r) => setTimeout(r, 50));
        }

        assert.equal(gwState.sends.length, 1);
        assert.deepEqual(gwState.sends[0]?.mentions, [{ user_id: "u_alice", name: "Alice" }]);
        assert.equal(gwState.forwards.length, 1);
        assert.deepEqual(gwState.forwards[0], {
          msg_ids: ["m_in_1"],
          chat_id: "dm_u_charlie",
          merge: true,
        });
        assert.ok(gwState.ackedSeq >= 1, `Expected ackedSeq >= 1, got ${gwState.ackedSeq}`);
        assert.ok(
          gwState.reactions.some(([op, mid, emoji]) => op === "add" && mid === "m_in_1" && emoji === "THINKING"),
          "Expected THINKING ack reaction on inbound message"
        );
      } finally {
        await app.stop();
        pyProc.kill("SIGTERM");
        await new Promise((r) => pyProc.once("exit", () => r(undefined)));
      }
    }
  );
});
