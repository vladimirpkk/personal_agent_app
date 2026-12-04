import fs from "node:fs";
import path from "node:path";
import {
  AcpClientManager,
  AdminHttpServer,
  HumanEscalationBroker,
  KernelStore,
  ObservabilityBus,
  PermissionBroker,
  SessionRuntime,
  type AcpBackend,
  type AcpWorkerConfig,
  type AdminRouteHandler,
} from "agent-framework-acp/kernel";
import {
  ChatProxyOrchestrator,
  createChatProxyAdminRoutes,
  createOwnerNotifyApprover,
  createOwnerNotifyEscalationBridge,
  loadPolicyFile,
  loadWorkersFile,
  PolicyEngine,
  PolicyHotReloader,
  type ChannelGatewayPort,
  type PolicyConfig,
} from "agent-framework-acp/presets/chat-proxy";
import { CapabilitiesInventory } from "./console/capabilities.js";
import { ConsoleWebServer } from "./console/static-routes.js";
import { HttpWsGatewayClient, type HttpWsGatewayClientOptions } from "./gateways/http-ws-gateway.js";
import { LocalDevGateway } from "./gateways/local-dev-gateway.js";
import { OwnerBotAdapter, type OwnerBotConfig } from "./owner-bot/owner-bot-adapter.js";

export interface PersonalAgentAppOptions {
  /** SQLite WAL path (defaults to `:memory:` when omitted in tests). */
  dbPath: string;
  /** Either pass PolicyConfig directly or load from `policyFile`. */
  policy?: PolicyConfig;
  policyFile?: string;
  /** Enable fs.watch hot reload when `policyFile` is provided. Default true. */
  watchPolicy?: boolean;
  /** Either pass a custom AcpBackend (tests), `workers`, or `workersFile`. */
  acpBackend?: AcpBackend;
  workers?: AcpWorkerConfig[];
  workersFile?: string;
  /** Gateway mode: `"local-dev"` (default) or `"http-ws"` pointing to isolated lark-gateway. */
  gatewayMode?: "local-dev" | "http-ws";
  httpWsGateway?: HttpWsGatewayClientOptions;
  /** OwnerBot configuration (optional; falls back to console-only mode when unset). */
  ownerBot?: OwnerBotConfig;
  /** Console & Admin HTTP configuration. */
  consoleHost?: string;
  consolePort?: number;
  adminAuthToken?: string;
  /** Coalescer timing overrides (handy for fast tests). */
  interactiveWindowMs?: number;
  observationDebounceMs?: number;
  /** Public directory for `agent-console` UI assets. */
  publicDir?: string;
}

/**
 * Top-level runnable Personal Proxy Agent application wiring:
 * - Layer 1: `KernelStore`, `ObservabilityBus`, `PermissionBroker`, `HumanEscalationBroker`,
 *   `AcpClientManager`, `SessionRuntime`, `AdminHttpServer`
 * - Layer 2: `PolicyEngine` (+ `PolicyHotReloader`), `ChatProxyOrchestrator`
 * - App Adapters: `OwnerBotAdapter`, `LocalDevGateway` / `HttpWsGatewayClient`, `ConsoleWebServer`
 */
export class PersonalAgentApp {
  readonly store: KernelStore;
  readonly observability: ObservabilityBus;
  readonly ownerBot: OwnerBotAdapter;
  readonly permissionBroker: PermissionBroker;
  readonly escalationBroker: HumanEscalationBroker;
  readonly runtime: SessionRuntime;
  readonly policy: PolicyEngine;
  readonly policyReloader?: PolicyHotReloader;
  readonly gateway: ChannelGatewayPort;
  readonly localDevGateway?: LocalDevGateway;
  readonly httpWsGateway?: HttpWsGatewayClient;
  readonly orchestrator: ChatProxyOrchestrator;
  readonly capabilities: CapabilitiesInventory;
  readonly adminServer: AdminHttpServer;
  readonly consoleServer?: ConsoleWebServer;

  private readonly resolvedWorkers: AcpWorkerConfig[];
  private started = false;

  constructor(private readonly opts: PersonalAgentAppOptions) {
    this.store = new KernelStore(opts.dbPath);
    this.observability = new ObservabilityBus();
    this.ownerBot = new OwnerBotAdapter(opts.ownerBot);

    this.permissionBroker = new PermissionBroker({
      approver: createOwnerNotifyApprover(this.ownerBot),
      observability: this.observability,
    });
    this.escalationBroker = new HumanEscalationBroker({
      notifier: createOwnerNotifyEscalationBridge(this.ownerBot),
      observability: this.observability,
    });

    this.resolvedWorkers = this.loadWorkersConfig(opts);
    const acp = this.resolveAcpBackend(opts, this.resolvedWorkers);
    this.runtime = new SessionRuntime({
      acp,
      store: this.store,
      observability: this.observability,
      lanes: { interactive: 4, observe: 2, schedule: 2 },
    });

    const policyConfig = this.resolvePolicyConfig(opts);
    this.policy = new PolicyEngine(policyConfig);
    if (opts.policyFile && fs.existsSync(opts.policyFile)) {
      this.policyReloader = new PolicyHotReloader(opts.policyFile, this.policy);
    }

    if (opts.gatewayMode === "http-ws") {
      if (!opts.httpWsGateway) {
        throw new Error('gatewayMode="http-ws" requires httpWsGateway configuration');
      }
      this.httpWsGateway = new HttpWsGatewayClient(opts.httpWsGateway);
      this.gateway = this.httpWsGateway;
    } else {
      this.localDevGateway = new LocalDevGateway();
      this.gateway = this.localDevGateway;
    }

    this.orchestrator = new ChatProxyOrchestrator({
      runtime: this.runtime,
      gateway: this.gateway,
      policy: this.policy,
      ownerNotify: this.ownerBot,
      permissionBroker: this.permissionBroker,
      escalationBroker: this.escalationBroker,
      coalescerConfig: {
        interactiveWindowMs: opts.interactiveWindowMs ?? 250,
        observationDebounceMs: opts.observationDebounceMs ?? 15_000,
      },
      schedulePollIntervalMs: 5_000,
      fallbackReplyText: "抱歉，本次处理出现异常，请稍后再试或查看后台 Trace。",
    });

    this.capabilities = new CapabilitiesInventory({
      getWorkersConfig: () => this.resolvedWorkers,
      getRuntimeWorkerStatuses: () => this.runtime.getSnapshot().workers,
      audit: this.runtime.audit,
    });

    const extraRoutes: AdminRouteHandler[] = [
      ...createChatProxyAdminRoutes(this.orchestrator),
      ...this.capabilities.createAdminRoutes(),
      ...this.ownerBot.createAdminRoutes(),
      ...(this.localDevGateway ? this.localDevGateway.createAdminRoutes() : []),
      async (ctx) => {
        if (ctx.method === "GET" && ctx.pathname === "/api/app/info") {
          ctx.sendJson(200, {
            gatewayMode: this.localDevGateway ? "local-dev" : "http-ws",
            gatewayProvider: this.gateway.provider,
            ownerBotFeishuEnabled: this.ownerBot.isFeishuEnabled(),
            policyRevision: this.policy.getPolicyRevision(),
            policyFile: opts.policyFile ?? null,
          });
          return true;
        }
        if (ctx.method === "GET" && ctx.pathname === "/api/gateway/auth/status") {
          if (!this.httpWsGateway) {
            ctx.sendJson(200, {
              mode: "local-dev",
              authenticated: false,
              state: "local_dev",
            });
            return true;
          }
          try {
            const st = await this.httpWsGateway.getAuthStatus();
            ctx.sendJson(200, { mode: "http-ws", ...st });
          } catch (err) {
            ctx.sendJson(200, {
              mode: "http-ws",
              authenticated: false,
              state: "unreachable",
              error: err instanceof Error ? err.message : String(err),
            });
          }
          return true;
        }
        if (ctx.method === "POST" && ctx.pathname === "/api/gateway/auth/qr/start") {
          if (!this.httpWsGateway) {
            ctx.sendJson(400, { error: "gateway_not_in_http_ws_mode" });
            return true;
          }
          const body = await ctx.readJson();
          const region = typeof body.region === "string" ? body.region : undefined;
          const res = await this.httpWsGateway.startQrLogin(region);
          ctx.sendJson(200, res);
          return true;
        }
        if (ctx.method === "GET" && ctx.pathname === "/api/gateway/auth/qr/status") {
          if (!this.httpWsGateway) {
            ctx.sendJson(400, { error: "gateway_not_in_http_ws_mode" });
            return true;
          }
          const sessionId = ctx.url.searchParams.get("sessionId") ?? "";
          if (!sessionId) {
            ctx.sendJson(400, { error: "sessionId_required" });
            return true;
          }
          const res = await this.httpWsGateway.getQrStatus(sessionId);
          ctx.sendJson(200, res);
          return true;
        }
        if (ctx.method === "POST" && ctx.pathname === "/api/gateway/auth/cookie") {
          if (!this.httpWsGateway) {
            ctx.sendJson(400, { error: "gateway_not_in_http_ws_mode" });
            return true;
          }
          const body = await ctx.readJson();
          const cookie = String(body.cookie ?? "").trim();
          const region = typeof body.region === "string" ? body.region : undefined;
          if (!cookie) {
            ctx.sendJson(400, { error: "cookie_required" });
            return true;
          }
          const res = await this.httpWsGateway.importCookie(cookie, region);
          ctx.sendJson(200, res);
          return true;
        }
        return false;
      },
    ];

    this.adminServer = new AdminHttpServer({
      runtime: this.runtime,
      permissionBroker: this.permissionBroker,
      escalationBroker: this.escalationBroker,
      host: "127.0.0.1",
      port: 0,
      authToken: opts.adminAuthToken,
      extraRoutes,
    });
  }

  async start(): Promise<{ consoleUrl: string; adminPort: number }> {
    if (this.started) {
      return {
        consoleUrl: this.consoleServer?.getUrl() ?? this.adminServer.getBaseUrl(),
        adminPort: this.adminServer.getPort(),
      };
    }
    this.started = true;

    const adminPort = await this.adminServer.start();
    const consoleServer = new ConsoleWebServer({
      adminPort,
      host: this.opts.consoleHost ?? "127.0.0.1",
      port: this.opts.consolePort ?? 0,
      publicDir: this.opts.publicDir,
    });
    await consoleServer.start();
    (this as { consoleServer?: ConsoleWebServer }).consoleServer = consoleServer;

    await this.ownerBot.start((ev) => this.orchestrator.handleGatewayEvent(ev));
    await this.orchestrator.start();
    if (this.policyReloader && this.opts.watchPolicy !== false) {
      this.policyReloader.startWatching();
    }

    return {
      consoleUrl: consoleServer.getUrl(),
      adminPort,
    };
  }

  async stop(): Promise<void> {
    if (!this.started) return;
    this.started = false;
    this.policyReloader?.stop();
    await this.ownerBot.stop();
    await this.orchestrator.stop();
    await this.consoleServer?.stop();
    await this.adminServer.stop();
    this.store.close();
  }

  private loadWorkersConfig(opts: PersonalAgentAppOptions): AcpWorkerConfig[] {
    if (opts.workers && opts.workers.length > 0) return opts.workers;
    if (opts.workersFile && fs.existsSync(opts.workersFile)) {
      return loadWorkersFile(opts.workersFile);
    }
    return [];
  }

  private resolveAcpBackend(
    opts: PersonalAgentAppOptions,
    workers: AcpWorkerConfig[]
  ): AcpBackend {
    if (opts.acpBackend) return opts.acpBackend;
    return new AcpClientManager({
      workers,
      observability: this.observability,
      permissionBroker: this.permissionBroker,
    });
  }

  private resolvePolicyConfig(opts: PersonalAgentAppOptions): PolicyConfig {
    if (opts.policy) return opts.policy;
    if (opts.policyFile && fs.existsSync(opts.policyFile)) {
      return loadPolicyFile(opts.policyFile);
    }
    // Safe Default-Deny bootstrap fallback if no YAML file has been created yet
    return {
      ownerIds: ["ou_owner_placeholder"],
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
          name: "owner_cmd_codex",
          who: ["owner"],
          where: ["*"],
          trigger: "command:/o",
          mode: "interactive",
          agent: "codex",
          profile: "owner",
          ports: ["direct_reply", "whisper_owner"],
          memoryScopes: ["personal", "shared"],
          browser: "full",
        },
        {
          name: "owner_cmd_agy",
          who: ["owner"],
          where: ["*"],
          trigger: "command:/g",
          mode: "interactive",
          agent: "agy",
          profile: "owner",
          ports: ["direct_reply", "whisper_owner"],
          memoryScopes: ["personal", "shared"],
          browser: "full",
        },
        {
          name: "owner_self_chat",
          who: ["owner"],
          where: ["self"],
          trigger: "any",
          mode: "interactive",
          agent: "codex",
          profile: "owner",
          ports: ["direct_reply", "whisper_owner"],
          memoryScopes: ["personal", "shared"],
          browser: "full",
        },
      ],
    };
  }
}

export function resolveDefaultConfigPath(filename: string): string | undefined {
  const cwdCandidate = path.resolve(process.cwd(), "config", filename);
  if (fs.existsSync(cwdCandidate)) return cwdCandidate;
  const exampleCandidate = path.resolve(process.cwd(), "config", filename.replace(/\.yaml$/, ".example.yaml"));
  if (fs.existsSync(exampleCandidate)) return exampleCandidate;
  return undefined;
}
