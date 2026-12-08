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
import {
  AcpTextCompleter,
  CognitiveContextCompiler,
  GitWikiVault,
  HeuristicDecisionEngine,
  InboxStore,
  IngestionPipeline,
  LlmSignalExtractor,
  LocalMarkdownFetcher,
  MemoryStore,
  OpenAIDecisionsEngine,
  TaskRunner,
  TaskStore,
  WikiStore,
  buildAccessScope,
  createCognitiveAdminRoutes,
  parseIngestionPolicyYaml,
  parseTaskPolicyYaml,
  type DecisionEngine,
  type IngestionPolicyConfig,
  type SourceFetcher,
  type TaskExecutionStrategy,
  type TaskPolicyConfig,
} from "agent-framework-acp/presets/cognitive-memory";
import { CapabilitiesInventory } from "./console/capabilities.js";
import { ConsoleWebServer } from "./console/static-routes.js";
import {
  buildReadOnlyCognitiveMcpTools,
  resolveAccessScopeFromPrincipal,
} from "./consumption/cognitive-mcp-tools.js";
import { CognitiveScheduler } from "./consumption/cognitive-scheduler.js";
import {
  createAgentPrepStrategy,
  createAgentWorkflowStrategy,
  triageWorkItem,
  type TriageDecisionInput,
} from "./consumption/task-strategies.js";
import { buildControlledTriageMcpTool } from "./consumption/triage-mcp-tool.js";
import {
  buildTodoHandoffMcpTool,
  TodoCuratorWorker,
} from "./consumption/todo-curator.js";
import { HttpWsGatewayClient, type HttpWsGatewayClientOptions } from "./gateways/http-ws-gateway.js";
import { LocalDevGateway } from "./gateways/local-dev-gateway.js";
import { ChatStreamIngestionObserver } from "./ingestion/chat-stream-observer.js";
import { FeishuDocFetcher, FeishuMinuteFetcher } from "./ingestion/feishu-fetchers.js";
import { FeedbackIngestor } from "./ingestion/feedback-ingestor.js";
import { createOwnerCognitiveCommandInterceptor } from "./ingestion/owner-command-interceptor.js";
import { OwnerBotAdapter, type OwnerBotConfig } from "./owner-bot/owner-bot-adapter.js";

export interface CognitiveAppConfig {
  /** Directory for Git Markdown Wiki vault (optional; omitted in `:memory:` tests unless supplied). */
  wikiDir?: string;
  /** OpenAI API key dedicated to `/v1/decisions` (`gpt-6-luna`). */
  openAiApiKey?: string;
  decisionModel?: string;
  /** Optional override DecisionEngine (e.g. deterministic engine in tests). */
  decisionEngine?: DecisionEngine;
  /** Dedicated stateless ACP worker id for memory/wiki extraction (defaults to `"memory-worker"` or `"codex-extractor"`). */
  extractorWorkerId?: string;
  /** Human-readable Owner display name/aliases used to filter extracted tasks strictly to Owner-owned actions. */
  ownerDisplayName?: string;
  /** Isolated empty working directory for memory extraction worker. */
  extractorCwd?: string;
  /** Default worker id used by autonomous coding/task strategies (`agent_prep` / `agent_workflow`). Defaults to `"coding-worker"` (or `"codex"`). */
  taskWorkerId?: string;
  /** Dedicated Brain-Mode Todo Curator worker id (defaults to `"todo-worker"` when configured in workers). */
  todoWorkerId?: string;
  /** Isolated working directory for `todo-worker`. */
  todoWorkerCwd?: string;
  /** Path to optional declarative `todo-policy.yaml` file (or pass `taskPolicy` directly). */
  todoPolicyFile?: string;
  taskPolicy?: TaskPolicyConfig;
  /** Extra pluggable TaskExecutionStrategy implementations. */
  extraTaskStrategies?: TaskExecutionStrategy[];
  /** Shell command templates for Feishu doc & minute fetchers (receive `TARGET_URL` & `TARGET_TOKEN`). */
  feishuDocFetchCmd?: string;
  feishuMinuteFetchCmd?: string;
  feishuExtraHosts?: string[];
  /** Extra custom SourceFetchers (e.g. tests or additional platforms). */
  extraFetchers?: SourceFetcher[];
  /** Path to optional declarative `ingestion-policy.yaml` file (controls `documentTaskAllowlist`, etc.). */
  ingestionPolicyFile?: string;
  /** Optional overrides for ingestion policy. */
  ingestionPolicy?: Partial<IngestionPolicyConfig>;
  /** Explicit allowlist of chatIds for passive background observation (Stage 2B). */
  watchChatIds?: string[];
  /** Silently watch internal 1v1 DMs to propose candidate work tasks into Owner Inbox without replying to sender. */
  watchInternalDms?: boolean;
  /** Batch debounce window in ms for passive chat ingestion (default 20_000). */
  chatIngestDebounceMs?: number;
  /** Enable Mode A hot context injection & 5 read-only cognitive MCP tools. Default true. */
  enableConsumption?: boolean;
  /** Enable automatic background priority task queue polling (default false until opted in). */
  enableTaskQueueLoop?: boolean;
  taskPollIntervalMs?: number;
  /** Enable daily 09:00 3-column morning digest card to OwnerBot (default true). */
  enableMorningDigest?: boolean;
  digestHour?: number;
}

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
  /**
   * Permission mode for interactive/chat ACP turns:
   * - `"no_permission"` (default): auto-allows all ACP tool/bash requests (governed by Skills + systemPrompt instead of approval popups or bash denials)
   * - `"profile_strict"`: uses profile-based `createChatPermissionEvaluator` (owner asks approval, `*_ro` denies destructive tools)
   */
  permissionMode?: "no_permission" | "profile_strict";
  /** Cognitive 4-block substrate & production ingestion options. */
  cognitive?: CognitiveAppConfig;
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
  readonly wiki: WikiStore;
  readonly wikiVault?: GitWikiVault;
  readonly memories: MemoryStore;
  readonly tasks: TaskStore;
  readonly inbox: InboxStore;
  readonly taskRunner: TaskRunner;
  readonly decisionEngine: DecisionEngine;
  readonly contextCompiler: CognitiveContextCompiler;
  readonly ingestion: IngestionPipeline;
  readonly feedbackIngestor: FeedbackIngestor;
  readonly todoCurator?: TodoCuratorWorker;
  readonly chatStreamObserver: ChatStreamIngestionObserver;
  readonly cognitiveScheduler: CognitiveScheduler;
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

    // ---- 4-Block Cognitive Infrastructure (initialized before SessionRuntime for ContextProvider) ----
    const db = this.store.getDatabase();
    const cogCfg = opts.cognitive ?? {};
    const consumptionEnabled = cogCfg.enableConsumption !== false;
    this.wiki = new WikiStore(db);
    if (cogCfg.wikiDir) {
      this.wikiVault = new GitWikiVault({ rootDir: cogCfg.wikiDir });
      this.wikiVault.syncDiskToStore(this.wiki);
    }
    this.memories = new MemoryStore(db);
    this.tasks = new TaskStore(db);
    this.inbox = new InboxStore(db);

    this.decisionEngine =
      cogCfg.decisionEngine ??
      (cogCfg.openAiApiKey
        ? new OpenAIDecisionsEngine({
            apiKey: cogCfg.openAiApiKey,
            model: cogCfg.decisionModel ?? "gpt-6-luna",
          })
        : new HeuristicDecisionEngine());

    this.contextCompiler = new CognitiveContextCompiler({
      wiki: this.wiki,
      memories: this.memories,
      tasks: this.tasks,
      inbox: this.inbox,
    });

    this.resolvedWorkers = this.loadWorkersConfig(opts);
    const acp = this.resolveAcpBackend(opts, this.resolvedWorkers);
    this.runtime = new SessionRuntime({
      acp,
      store: this.store,
      observability: this.observability,
      lanes: {
        interactive: 4,
        observe: 2,
        schedule: 2,
        ingest: 1,
        autonomous: 1,
        delegate: 2,
        todo: 2,
      },
      contextProviders: consumptionEnabled
        ? [
            this.contextCompiler.asContextProvider((req) => {
              const meta = req.session.metadata ?? {};
              if (meta.ephemeralIngest) return null;
              const chatId = typeof meta.chatId === "string" ? meta.chatId : undefined;
              if (!chatId) return null;
              const scope = resolveAccessScopeFromPrincipal(
                {
                  isSelfChat: Boolean(meta.isSelfChat),
                  isExternalChat: Boolean(meta.isExternalChat),
                  isOwner: Boolean(meta.isOwner),
                  actorId: typeof meta.actorId === "string" ? meta.actorId : "unknown",
                },
                chatId
              );
              return { scope, chatId };
            }),
          ]
        : [],
    });

    const resolvedTaskPolicy: TaskPolicyConfig | undefined =
      cogCfg.taskPolicy ??
      (cogCfg.todoPolicyFile && fs.existsSync(cogCfg.todoPolicyFile)
        ? parseTaskPolicyYaml(fs.readFileSync(cogCfg.todoPolicyFile, "utf8"))
        : undefined);

    this.taskRunner = new TaskRunner({
      tasks: this.tasks,
      inbox: this.inbox,
      policy: resolvedTaskPolicy,
      decisionEngine: this.decisionEngine,
    });

    const hasWorker = (id: string) => this.resolvedWorkers.some((w) => w.id === id);
    const extractorWorkerId =
      cogCfg.extractorWorkerId ??
      (hasWorker("memory-worker") ? "memory-worker" : "codex-extractor");
    const hasExtractorWorker = Boolean(opts.acpBackend) || hasWorker(extractorWorkerId);
    const extractor = hasExtractorWorker
      ? new LlmSignalExtractor(
          new AcpTextCompleter({
            runtime: this.runtime,
            workerId: extractorWorkerId,
            lane: "ingest",
            cwd: cogCfg.extractorCwd,
          }),
          { ownerLabel: cogCfg.ownerDisplayName }
        )
      : undefined;

    const fetchers: SourceFetcher[] = [
      ...(cogCfg.extraFetchers ?? []),
      new FeishuDocFetcher({
        fetchCommand: cogCfg.feishuDocFetchCmd,
        extraHosts: cogCfg.feishuExtraHosts,
      }),
      new FeishuMinuteFetcher({
        fetchCommand: cogCfg.feishuMinuteFetchCmd,
        extraHosts: cogCfg.feishuExtraHosts,
      }),
      new LocalMarkdownFetcher({
        allowedRoots: cogCfg.wikiDir ? [path.dirname(cogCfg.wikiDir), cogCfg.wikiDir] : undefined,
      }),
    ];

    const resolvedTodoWorkerId =
      cogCfg.todoWorkerId ?? (hasWorker("todo-worker") ? "todo-worker" : undefined);
    const hasTodoWorker =
      Boolean(resolvedTodoWorkerId) &&
      (Boolean(opts.acpBackend) || hasWorker(resolvedTodoWorkerId!));
    if (hasTodoWorker && resolvedTodoWorkerId) {
      this.todoCurator = new TodoCuratorWorker({
        runtime: this.runtime,
        tasks: this.tasks,
        workerId: resolvedTodoWorkerId,
        lane: "todo",
        cwd: cogCfg.todoWorkerCwd,
        ownerDisplayName: cogCfg.ownerDisplayName,
        fetchers,
      });
    }

    const resolvedIngestionPolicy: Partial<IngestionPolicyConfig> | undefined =
      cogCfg.ingestionPolicyFile && fs.existsSync(cogCfg.ingestionPolicyFile)
        ? {
            ...parseIngestionPolicyYaml(fs.readFileSync(cogCfg.ingestionPolicyFile, "utf8")),
            ...(cogCfg.ingestionPolicy ?? {}),
          }
        : cogCfg.ingestionPolicy;

    this.ingestion = new IngestionPipeline({
      db,
      wiki: this.wiki,
      wikiVault: this.wikiVault,
      memories: this.memories,
      tasks: this.tasks,
      inbox: this.inbox,
      decisionEngine: this.decisionEngine,
      extractor,
      fetchers,
      policy: resolvedIngestionPolicy,
      auditStore: this.runtime.audit,
      onTaskApprovedForAgent: async (taskId) => {
        const after = await this.taskRunner.runTask(taskId);
        const pendingInboxId =
          typeof after?.artifacts.pendingInboxId === "string"
            ? after.artifacts.pendingInboxId
            : "";
        if (pendingInboxId) await this.notifyNewInboxItems([pendingInboxId]);
      },
    });

    this.feedbackIngestor = new FeedbackIngestor({
      ingestion: this.ingestion,
      onInboxItemsCreated: async (inboxIds) => {
        await this.notifyNewInboxItems(inboxIds);
      },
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

    // Resolve allowlisted internal CR group chatIds from policy scopes (e.g. `copa_rd_groups`)
    const allowedCrossChatTargetIds = [
      ...(policyConfig.scopes?.copa_rd_groups ?? []),
    ]
      .map((s) => String(s ?? "").trim())
      .filter(Boolean);

    // Register pluggable Consumption B Task Execution Strategies (generic prep + autonomous coding workflow)
    const taskWorkerId =
      cogCfg.taskWorkerId ??
      (hasWorker("coding-worker")
        ? "coding-worker"
        : hasWorker("codex")
          ? "codex"
          : hasWorker("brain")
            ? "brain"
            : "agy");
    this.taskRunner.registerStrategy(
      createAgentPrepStrategy({
        runtime: this.runtime,
        workerId: taskWorkerId,
        lane: "autonomous",
      })
    );
    this.taskRunner.registerStrategy(
      createAgentWorkflowStrategy({
        runtime: this.runtime,
        workerId: taskWorkerId,
        lane: "autonomous",
        gateway: this.gateway,
        ownerNotify: this.ownerBot,
        tasks: this.tasks,
        crGroupChatIds: allowedCrossChatTargetIds,
        onTopicCreated: (chatId, msgId) => {
          this.orchestrator?.chatStore.setTopicPresence("default", chatId, msgId, true);
        },
        onCreateFollowUpDraft: async ({ chatId, anchor, text, reason, traceId }) => {
          if (!this.orchestrator) return;
          const draft = this.orchestrator.chatStore.createDraft({
            traceId,
            chatId,
            anchor,
            policyRevision: this.policy.getPolicyRevision(),
            text,
            reason,
            ttlMs: 24 * 60 * 60 * 1000,
          });
          let chatName = chatId;
          try {
            const meta = await this.gateway.getChatMeta?.(chatId);
            if (meta?.name) chatName = meta.name;
          } catch {
            // ignore
          }
          const notifyRes = await this.ownerBot.notify({
            kind: "draft_approval",
            title: `已合入闭环 · 待回复原提问方 (${chatName})`,
            body: `${reason}\n\n${text}`,
            traceId,
            draftId: draft.draftId,
            actions: [
              { id: "approve", label: "直接发送给对方", style: "primary" },
              { id: "edit", label: "编辑后发送", style: "default" },
              { id: "reject", label: "暂不发送", style: "danger" },
            ],
          });
          if (notifyRes.cardMsgId) {
            this.orchestrator.chatStore.setDraftOwnerCard(draft.draftId, notifyRes.cardMsgId);
          }
        },
        onTaskCompleted: async (task, summary) => {
          await this.feedbackIngestor.recordTaskOutcome({ task, summary });
        },
      })
    );
    for (const s of cogCfg.extraTaskStrategies ?? []) {
      this.taskRunner.registerStrategy(s);
    }

    // Wire OwnerBot mobile Inbox card resolution directly into Block 4 InboxStore
    this.ownerBot.setInboxResolveHandler(async ({ inboxId, chosenOptionId, respondedBy }) => {
      if (
        chosenOptionId === "agent_workflow" ||
        chosenOptionId === "agent" ||
        chosenOptionId === "approve_task_agent"
      ) {
        // Resolve asynchronously so Feishu's 3s card callback ACK returns immediately while background dev runs
        const item = this.inbox.get(inboxId, buildAccessScope({ audience: "owner_dm" }));
        if (!item || item.status !== "pending") return false;
        void this.inbox.resolve(inboxId, { chosenOptionId, respondedBy }).catch((err) => {
          console.error(`[owner-bot] async inbox resolve failed (${inboxId}):`, err);
        });
        return true;
      }
      const resolved = await this.inbox.resolve(inboxId, { chosenOptionId, respondedBy });
      return Boolean(resolved);
    });

    const resolvedWatchChatIds = Array.from(
      new Set([...(cogCfg.watchChatIds ?? []), ...allowedCrossChatTargetIds])
    );

    this.chatStreamObserver = new ChatStreamIngestionObserver({
      policy: this.policy,
      tasks: this.tasks,
      taskRunner: this.taskRunner,
      ingestion: this.ingestion,
      todoCurator: this.todoCurator,
      gateway: this.gateway,
      watchChatIds: resolvedWatchChatIds,
      watchInternalDms: cogCfg.watchInternalDms,
      batchDebounceMs: cogCfg.chatIngestDebounceMs,
      isTopicActive: (accountId, chatId, anchor) =>
        Boolean(this.orchestrator?.chatStore.hasTopicPresence(accountId, chatId, anchor)),
      onInboxItemsCreated: async (inboxIds) => {
        await this.notifyNewInboxItems(inboxIds);
      },
    });

    this.cognitiveScheduler = new CognitiveScheduler({
      db,
      tasks: this.tasks,
      taskRunner: this.taskRunner,
      inbox: this.inbox,
      ownerBot: this.ownerBot,
      enableTaskQueueLoop: Boolean(cogCfg.enableTaskQueueLoop),
      taskPollIntervalMs: cogCfg.taskPollIntervalMs,
      enableMorningDigest: cogCfg.enableMorningDigest !== false,
      digestHour: cogCfg.digestHour ?? 9,
      onInboxItemsCreated: async (inboxIds) => {
        await this.notifyNewInboxItems(inboxIds);
      },
    });

    const permissionMode = opts.permissionMode ?? "no_permission";

    this.orchestrator = new ChatProxyOrchestrator({
      runtime: this.runtime,
      gateway: this.gateway,
      policy: this.policy,
      ownerNotify: this.ownerBot,
      permissionBroker: this.permissionBroker,
      permissionEvaluatorFactory:
        permissionMode === "no_permission" ? () => () => "auto_allow" : undefined,
      allowPeerDirectoryAndForward: true,
      allowedCrossChatTargetIds,
      delegateTargetSpecs: (() => {
        const codingAgentId = hasWorker("coding-worker") ? "coding-worker" : "codex";
        const codingPrompt = {
          mode: "append" as const,
          text: [
            "You are `coding-worker`, the dedicated software engineering implementation worker invoked by `brain`.",
            "Follow `brain`'s design plan precisely: work in an isolated git worktree + feature/fix branch based on the remote default branch, never push directly to default branches, never merge or auto-merge, never commit untracked build artifacts/binaries, and never echo secrets/tokens.",
            "Run relevant unit tests and verification checks for your changes, then return a concise structured report covering: worktree path, branch, modified files, exact test results, commit SHA / MR URL (if requested), and any open risks.",
          ].join("\n"),
        };
        const codingSpec = {
          agent: codingAgentId,
          lane: "delegate",
          reuseTargetSession: true,
          description:
            "Dedicated engineering coding worker (`coding-worker`) for implementing code changes, writing/running unit tests, managing isolated git worktrees/branches, and fixing CR feedback.",
          systemPrompt: codingPrompt,
        };
        return {
          "coding-worker": { name: "coding-worker", ...codingSpec },
          codex: { name: "codex", ...codingSpec },
        };
      })(),
      topicPresenceThreadsOnly: true,
      escalationBroker: this.escalationBroker,
      interceptors: [
        createOwnerCognitiveCommandInterceptor({
          policy: this.policy,
          gateway: this.gateway,
          ingestion: this.ingestion,
          onInboxItemsCreated: async (inboxIds) => {
            await this.notifyNewInboxItems(inboxIds);
          },
        }),
      ],
      observers: [this.chatStreamObserver.asObserver()],
      extraToolsProvider: consumptionEnabled
        ? (grant, turnCtx) => {
            if (!turnCtx) return [];
            const scope = resolveAccessScopeFromPrincipal(turnCtx.principal, turnCtx.chatId);
            const readOnlyTools = buildReadOnlyCognitiveMcpTools({
              wiki: this.wiki,
              memories: this.memories,
              tasks: this.tasks,
              decisionEngine: this.decisionEngine,
              auditStore: this.runtime.audit,
              scope,
            });
            // Controlled `cog_triage_work` ONLY mounted on authorized non-external interactive turns!
            const allowTriage =
              grant.executionMode === "interactive" &&
              !grant.stealth &&
              !turnCtx.principal.isExternalChat;
            if (!allowTriage) return readOnlyTools;

            const ring = turnCtx.principal.isSelfChat
              ? "owner_private"
              : (`chat_local:${turnCtx.chatId}` as const);
            const extraInteractiveTools = [
              ...readOnlyTools,
              buildControlledTriageMcpTool({
                tasks: this.tasks,
                inbox: this.inbox,
                taskRunner: this.taskRunner,
                chatId: turnCtx.chatId,
                anchor: turnCtx.anchor,
                ring,
                defaultSourceRef: `msg:${turnCtx.chatId}:${turnCtx.anchor}`,
                onInboxCreated: (ids) => this.notifyNewInboxItems(ids),
              }),
            ];
            if (this.todoCurator) {
              extraInteractiveTools.push(
                buildTodoHandoffMcpTool({
                  todoCurator: this.todoCurator,
                  chatId: turnCtx.chatId,
                  anchor: turnCtx.anchor,
                  ring,
                  defaultSourceRef: `msg:${turnCtx.chatId}:${turnCtx.anchor}`,
                  senderName: turnCtx.principal.actorName ?? turnCtx.principal.actorId,
                })
              );
            }
            return extraInteractiveTools;
          }
        : undefined,
      onDraftSent: async ({ draft, originalText, finalText, edited }) => {
        if (!edited) return;
        await this.feedbackIngestor.recordDraftEditDiff({
          draftId: draft.draftId,
          chatId: draft.chatId,
          originalText,
          finalText,
        });
      },
      coalescerConfig: {
        interactiveWindowMs: opts.interactiveWindowMs ?? 250,
        observationDebounceMs: opts.observationDebounceMs ?? 15_000,
      },
      schedulePollIntervalMs: 2_000,
      fallbackReplyText: "抱歉，本次处理出现异常，请稍后再试或查看后台 Trace。",
    });

    this.capabilities = new CapabilitiesInventory({
      getWorkersConfig: () => this.resolvedWorkers,
      getRuntimeWorkerStatuses: () => this.runtime.getSnapshot().workers,
      audit: this.runtime.audit,
    });

    const extraRoutes: AdminRouteHandler[] = [
      ...createChatProxyAdminRoutes(this.orchestrator),
      createCognitiveAdminRoutes({
        wiki: this.wiki,
        wikiVault: this.wikiVault,
        memories: this.memories,
        tasks: this.tasks,
        taskRunner: this.taskRunner,
        inbox: this.inbox,
        ingestion: this.ingestion,
        decisionEngine: this.decisionEngine,
        auditStore: this.runtime.audit,
      }),
      async (ctx) => {
        if (ctx.method === "POST" && ctx.pathname === "/api/cognitive/tasks/run-next") {
          const ran = await this.taskRunner.runNextQueued();
          const newInboxIds = ran
            .map((t) => (typeof t.artifacts.pendingInboxId === "string" ? t.artifacts.pendingInboxId : ""))
            .filter(Boolean);
          if (newInboxIds.length > 0) await this.notifyNewInboxItems(newInboxIds);
          ctx.sendJson(200, { tasks: ran });
          return true;
        }
        if (ctx.method === "POST" && ctx.pathname === "/api/cognitive/tasks/triage") {
          const body = (await ctx.readJson()) as unknown as TriageDecisionInput;
          const res = await triageWorkItem(
            {
              tasks: this.tasks,
              inbox: this.inbox,
              taskRunner: this.taskRunner,
              onInboxCreated: (ids) => this.notifyNewInboxItems(ids),
            },
            body
          );
          ctx.sendJson(200, res);
          return true;
        }
        if (ctx.method === "POST" && ctx.pathname === "/api/cognitive/digest/send") {
          const body = await ctx.readJson();
          const res = await this.cognitiveScheduler.sendMorningDigest({
            dryRun: Boolean(body.dryRun),
          });
          ctx.sendJson(200, res);
          return true;
        }
        return false;
      },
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
    this.cognitiveScheduler.start();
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
    this.cognitiveScheduler.stop();
    this.chatStreamObserver.stop();
    await this.ownerBot.stop();
    await this.orchestrator.stop();
    await this.consoleServer?.stop();
    await this.adminServer.stop();
    this.store.close();
  }

  /** Pushes newly created pending Inbox items to OwnerBot mobile cards (Owner ONLY). */
  async notifyNewInboxItems(inboxIds: string[]): Promise<void> {
    const ownerScope = buildAccessScope({ audience: "owner_dm", actorId: "owner" });
    for (const id of inboxIds) {
      const item = this.inbox.get(id, ownerScope);
      if (item && item.status === "pending") {
        try {
          await this.ownerBot.notifyInboxItem(item);
        } catch (err) {
          console.error(`[personal-agent-app] failed to push inbox card ${id}:`, err);
        }
      }
    }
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
