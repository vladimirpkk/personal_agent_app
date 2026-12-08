import path from "node:path";
import { PersonalAgentApp, resolveDefaultConfigPath } from "./app.js";

async function main(): Promise<void> {
  const dataDir = process.env.DATA_DIR ?? path.resolve(process.cwd(), "data");
  const dbPath = path.join(dataDir, "runtime.db");

  const policyFile = process.env.POLICY_FILE ?? resolveDefaultConfigPath("policy.yaml");
  const workersFile = process.env.WORKERS_FILE ?? resolveDefaultConfigPath("workers.yaml");
  const gatewayMode = process.env.GATEWAY_MODE === "http-ws" ? "http-ws" : "local-dev";
  const consoleHost = process.env.CONSOLE_HOST ?? "127.0.0.1";
  const consolePort = Number.parseInt(process.env.CONSOLE_PORT ?? "8780", 10) || 8780;
  const adminAuthToken = process.env.ADMIN_TOKEN?.trim() || undefined;

  const app = new PersonalAgentApp({
    dbPath,
    policyFile,
    workersFile,
    gatewayMode,
    httpWsGateway:
      gatewayMode === "http-ws"
        ? {
            httpBaseUrl: process.env.LARK_GATEWAY_HTTP_URL ?? "http://127.0.0.1:8781",
            wsUrl: process.env.LARK_GATEWAY_WS_URL ?? "ws://127.0.0.1:8781/ws/events",
            authToken: process.env.LARK_GATEWAY_TOKEN?.trim() || undefined,
          }
        : undefined,
    ownerBot: {
      appId: process.env.OWNER_BOT_APP_ID?.trim() || undefined,
      appSecret: process.env.OWNER_BOT_APP_SECRET?.trim() || undefined,
      ownerOpenId: process.env.OWNER_BOT_OPEN_ID?.trim() || undefined,
      domain: process.env.OWNER_BOT_DOMAIN === "lark" ? "lark" : "feishu",
    },
    consoleHost,
    consolePort,
    adminAuthToken,
    permissionMode:
      process.env.PERMISSION_MODE === "profile_strict" ? "profile_strict" : "no_permission",
    cognitive: {
      wikiDir: path.join(dataDir, "wiki"),
      openAiApiKey: process.env.OPENAI_API_KEY?.trim() || undefined,
      decisionModel: process.env.OPENAI_DECISION_MODEL?.trim() || "gpt-6-luna",
      extractorWorkerId: process.env.EXTRACTOR_WORKER_ID?.trim() || undefined,
      ownerDisplayName: process.env.OWNER_DISPLAY_NAME?.trim() || undefined,
      extractorCwd: path.join(dataDir, "workers", "extractor-empty-cwd"),
      taskWorkerId: process.env.TASK_WORKER_ID?.trim() || undefined,
      todoWorkerId: process.env.TODO_WORKER_ID?.trim() || undefined,
      todoWorkerCwd: path.join(dataDir, "workers", "todo-empty-cwd"),
      todoPolicyFile: process.env.TODO_POLICY_FILE ?? resolveDefaultConfigPath("todo-policy.yaml"),
      ingestionPolicyFile:
        process.env.INGESTION_POLICY_FILE ?? resolveDefaultConfigPath("ingestion-policy.yaml"),
      feishuDocFetchCmd: process.env.FEISHU_DOC_FETCH_CMD?.trim() || undefined,
      feishuMinuteFetchCmd: process.env.FEISHU_MINUTE_FETCH_CMD?.trim() || undefined,
      feishuExtraHosts: (process.env.FEISHU_EXTRA_HOSTS ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
      watchChatIds: (process.env.INGEST_WATCH_CHAT_IDS ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
      watchInternalDms: process.env.WATCH_INTERNAL_DMS !== "0",
      enableTaskQueueLoop: process.env.TASK_AUTO_RUN !== "0",
      taskPollIntervalMs: Number.parseInt(process.env.TASK_POLL_INTERVAL_MS ?? "60000", 10) || 60_000,
      enableMorningDigest: process.env.MORNING_DIGEST_ENABLED !== "0",
      digestHour: Number.parseInt(process.env.MORNING_DIGEST_HOUR ?? "9", 10) || 9,
    },
  });

  const { consoleUrl } = await app.start();
  console.log(`[personal-agent-app] started`);
  console.log(`  Console URL : ${consoleUrl}`);
  console.log(`  Gateway Mode: ${gatewayMode}`);
  console.log(`  OwnerBot    : ${app.ownerBot.isFeishuEnabled() ? "Feishu WS active" : "Console-only mode"}`);
  console.log(`  Cognitive   : DecisionEngine=${app.decisionEngine.modelName}, Wiki=${path.join(dataDir, "wiki")}`);
  console.log(`  Policy File : ${policyFile ?? "(built-in default-deny)"}`);
  console.log(`  Workers File: ${workersFile ?? "(none)"}`);
  console.log(`  Auth Token  : ${adminAuthToken ? "enabled" : "disabled (loopback)"}`);

  const shutdown = async (sig: string) => {
    console.log(`\n[personal-agent-app] received ${sig}, shutting down...`);
    await app.stop();
    process.exit(0);
  };
  process.once("SIGINT", () => void shutdown("SIGINT"));
  process.once("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((err) => {
  console.error("[personal-agent-app] fatal startup error:", err);
  process.exit(1);
});
