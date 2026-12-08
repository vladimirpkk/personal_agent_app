import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  AcpWorkerConfig,
  AcpWorkerStatus,
  AdminRouteHandler,
  AuditStore,
  AuditToolStat,
} from "agent-framework-acp/kernel";

export interface DiscoveredSkill {
  name: string;
  description: string;
  path: string;
  sourceRoot: string;
  workerIds: string[];
}

export interface RedactedExternalMcp {
  workerId: string;
  name: string;
  transport: string;
  target: string;
  envKeys: string[];
}

export interface BuiltinMcpToolInfo {
  name: string;
  scope: "all_authorized" | "owner_only" | "port_gated";
  scopeLabel: string;
  description: string;
  totalCalls: number;
  errorCalls: number;
  avgDurationMs: number;
  lastCalledMs: number;
}

export interface WorkerCapabilitySummary {
  id: string;
  command: string;
  args: string[];
  cwd: string;
  homeDir: string;
  codexHome: string;
  defaultModel?: string;
  hasSystemPrompt: boolean;
  runtimeStatus?: AcpWorkerStatus;
  skillCount: number;
  externalMcpCount: number;
}

export interface CapabilitiesSnapshot {
  scannedAtMs: number;
  workers: WorkerCapabilitySummary[];
  skills: DiscoveredSkill[];
  builtinMcpTools: BuiltinMcpToolInfo[];
  externalMcpServers: RedactedExternalMcp[];
}

const BUILTIN_MCP_CATALOG: Array<{
  name: string;
  scope: BuiltinMcpToolInfo["scope"];
  scopeLabel: string;
  description: string;
}> = [
  {
    name: "send_message",
    scope: "port_gated",
    scopeLabel: "需 direct_reply 权限",
    description: "向当前授权会话/话题直接发消息，支持 Markdown、引用、图片/文件及真 @人（mentions）",
  },
  {
    name: "list_chat_members",
    scope: "all_authorized",
    scopeLabel: "仅限当前群",
    description: "查询当前群成员列表（userId 与群昵称/姓名），用于精准 @人",
  },
  {
    name: "search_directory",
    scope: "owner_only",
    scopeLabel: "仅主人本人",
    description: "按名字/关键词全局搜索飞书同事（userId）与群聊（chatId），非主人会话不可见",
  },
  {
    name: "forward_message",
    scope: "owner_only",
    scopeLabel: "仅主人 + direct_reply",
    description: "将指定消息单条或合并转发给指定同事/群聊（单轮最多 5 次），非主人会话不可见",
  },
  {
    name: "submit_draft",
    scope: "port_gated",
    scopeLabel: "需 submit_draft 权限",
    description: "提交建议回复草稿到 OwnerBot / 控制台审批箱，不直接外发到群里",
  },
  {
    name: "whisper_owner",
    scope: "port_gated",
    scopeLabel: "需 whisper_owner 权限",
    description: "通过 OwnerBot 私信提醒主人本人，不惊动原群",
  },
  {
    name: "record_state",
    scope: "port_gated",
    scopeLabel: "需 record_state 权限",
    description: "记录结构化观察或旁路任务状态（静默，不外发消息）",
  },
  {
    name: "get_context",
    scope: "all_authorized",
    scopeLabel: "仅限当前会话",
    description: "分页读取当前会话/话题的历史上下文消息",
  },
  {
    name: "ask_human",
    scope: "port_gated",
    scopeLabel: "需 whisper_owner 权限",
    description: "挂起当前轮次并向主人发起人工决策提问，收到回复后继续执行",
  },
  {
    name: "delegate_to_worker",
    scope: "port_gated",
    scopeLabel: "需规则配置 delegateTargets",
    description: "按白名单将子任务委派给指定专家 Worker（含防递归与预算控制）",
  },
  {
    name: "handoff_to_todo_worker",
    scope: "all_authorized",
    scopeLabel: "内部/主人交互会话",
    description: "将已读懂的工单/业务反馈/需求异步转交专职 todo-worker 做去重记账（不阻塞回复、不弹审批卡）",
  },
];

/**
 * Scans configured ACP workers, their isolated Skills directories, built-in MCP Hub tools
 * (merged with persisted call stats), and redacted external MCP Server definitions.
 */
export class CapabilitiesInventory {
  private cachedSkills: {
    scannedAtMs: number;
    skills: DiscoveredSkill[];
    skillCountByWorker: Map<string, number>;
  } | null = null;

  constructor(
    private readonly opts: {
      getWorkersConfig: () => AcpWorkerConfig[];
      getRuntimeWorkerStatuses: () => AcpWorkerStatus[];
      audit: AuditStore;
    }
  ) {}

  rescan(): CapabilitiesSnapshot {
    this.cachedSkills = null;
    return this.getSnapshot();
  }

  getSnapshot(): CapabilitiesSnapshot {
    const workersCfg = this.opts.getWorkersConfig();
    const runtimeStatuses = new Map(
      this.opts.getRuntimeWorkerStatuses().map((s) => [s.id, s])
    );

    if (!this.cachedSkills) {
      this.cachedSkills = scanWorkerSkills(workersCfg);
    }

    const externalMcpServers: RedactedExternalMcp[] = [];
    const workers: WorkerCapabilitySummary[] = workersCfg.map((w) => {
      const homeDir = resolveEffectiveHome(w);
      const codexHome = resolveEffectiveCodexHome(w, homeDir);
      const extServers: RedactedExternalMcp[] = [];

      // 1. Dynamic extraMcpServersProvider (if configured)
      if (w.extraMcpServersProvider) {
        try {
          const provided = w.extraMcpServersProvider({
            sessionKey: `probe:${w.id}`,
            agent: w.id,
            lane: "probe",
          }) as unknown as Array<Record<string, unknown>>;
          for (const srv of provided ?? []) {
            extServers.push(redactExternalMcp(w.id, srv));
          }
        } catch {
          // Ignore probe errors
        }
      }

      // 2. Discover MCP servers from worker HOME / CODEX_HOME config files (redacted)
      for (const discovered of discoverDiskMcpServers(w.id, homeDir, codexHome)) {
        if (!extServers.some((e) => e.name === discovered.name)) {
          extServers.push(discovered);
        }
      }

      externalMcpServers.push(...extServers);

      return {
        id: w.id,
        command: w.command,
        args: [...(w.args ?? [])],
        cwd: w.cwd ?? process.cwd(),
        homeDir,
        codexHome,
        defaultModel: w.defaultModel,
        hasSystemPrompt: Boolean(w.systemPrompt?.trim()),
        runtimeStatus: runtimeStatuses.get(w.id),
        skillCount: this.cachedSkills?.skillCountByWorker.get(w.id) ?? 0,
        externalMcpCount: extServers.length,
      };
    });

    // If no workers configured yet, still scan host disk MCP configs for visibility
    if (workersCfg.length === 0) {
      const hostHome = os.homedir();
      externalMcpServers.push(
        ...discoverDiskMcpServers("host", hostHome, path.join(hostHome, ".codex"))
      );
    }

    const statsByName = new Map<string, AuditToolStat>(
      this.opts.audit.getToolStats(0).map((s) => [s.toolName, s])
    );

    const builtinMcpTools: BuiltinMcpToolInfo[] = BUILTIN_MCP_CATALOG.map((item) => {
      const st = statsByName.get(item.name);
      return {
        ...item,
        totalCalls: st?.totalCalls ?? 0,
        errorCalls: st?.errorCalls ?? 0,
        avgDurationMs: st?.avgDurationMs ?? 0,
        lastCalledMs: st?.lastCalledMs ?? 0,
      };
    });

    return {
      scannedAtMs: this.cachedSkills.scannedAtMs,
      workers,
      skills: this.cachedSkills.skills,
      builtinMcpTools,
      externalMcpServers,
    };
  }

  createAdminRoutes(): AdminRouteHandler[] {
    const handler: AdminRouteHandler = async (ctx) => {
      if (ctx.method === "GET" && ctx.pathname === "/api/capabilities") {
        ctx.sendJson(200, this.getSnapshot());
        return true;
      }
      if (ctx.method === "POST" && ctx.pathname === "/api/capabilities/rescan") {
        ctx.sendJson(200, this.rescan());
        return true;
      }
      return false;
    };
    return [handler];
  }
}

function resolveEffectiveHome(w: AcpWorkerConfig): string {
  const raw = w.env?.HOME?.trim();
  return raw ? path.resolve(raw) : os.homedir();
}

function resolveEffectiveCodexHome(w: AcpWorkerConfig, homeDir: string): string {
  const raw = w.env?.CODEX_HOME?.trim();
  return raw ? path.resolve(raw) : path.join(homeDir, ".codex");
}

function scanWorkerSkills(workers: AcpWorkerConfig[]): {
  scannedAtMs: number;
  skills: DiscoveredSkill[];
  skillCountByWorker: Map<string, number>;
} {
  const byRealPath = new Map<string, DiscoveredSkill>();
  const skillCountByWorker = new Map<string, number>();

  const targets: Array<{ workerId: string; roots: string[] }> =
    workers.length > 0
      ? workers.map((w) => {
          const homeDir = resolveEffectiveHome(w);
          const codexHome = resolveEffectiveCodexHome(w, homeDir);
          return { workerId: w.id, roots: collectSkillRoots(homeDir, codexHome) };
        })
      : [{ workerId: "host", roots: collectSkillRoots(os.homedir(), path.join(os.homedir(), ".codex")) }];

  for (const target of targets) {
    const seenForWorker = new Set<string>();
    for (const root of target.roots) {
      for (const skillFile of findSkillMdFiles(root)) {
        let real = skillFile;
        try {
          real = fs.realpathSync(skillFile);
        } catch {
          // Keep original path
        }
        seenForWorker.add(real);
        const existing = byRealPath.get(real);
        if (existing) {
          if (!existing.workerIds.includes(target.workerId)) {
            existing.workerIds.push(target.workerId);
          }
          continue;
        }
        const parsed = parseSkillFrontmatter(skillFile);
        byRealPath.set(real, {
          name: parsed.name || path.basename(path.dirname(skillFile)),
          description: parsed.description || "",
          path: skillFile,
          sourceRoot: root,
          workerIds: [target.workerId],
        });
      }
    }
    skillCountByWorker.set(target.workerId, seenForWorker.size);
  }

  const skills = [...byRealPath.values()].sort((a, b) => a.name.localeCompare(b.name));
  return { scannedAtMs: Date.now(), skills, skillCountByWorker };
}

function collectSkillRoots(homeDir: string, codexHome: string): string[] {
  const roots = [
    path.join(homeDir, ".gemini", "config", "skills"),
    path.join(codexHome, "skills"),
    path.join(homeDir, ".agents", "skills"),
  ];

  // Also check installed plugins under ~/.gemini/config/plugins/*/skills
  const pluginsDir = path.join(homeDir, ".gemini", "config", "plugins");
  try {
    if (fs.existsSync(pluginsDir)) {
      for (const entry of fs.readdirSync(pluginsDir, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          roots.push(path.join(pluginsDir, entry.name, "skills"));
        }
      }
    }
  } catch {
    // Ignore permission errors
  }

  return [...new Set(roots)];
}

function findSkillMdFiles(rootDir: string): string[] {
  const out: string[] = [];
  try {
    if (!fs.existsSync(rootDir)) return out;
    for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      if (entry.name.startsWith(".")) continue;
      const candidate = path.join(rootDir, entry.name, "SKILL.md");
      if (fs.existsSync(candidate)) {
        out.push(candidate);
      }
    }
  } catch {
    // Ignore unreadable dirs
  }
  return out;
}

function parseSkillFrontmatter(filePath: string): { name?: string; description?: string } {
  try {
    const raw = fs.readFileSync(filePath, "utf8").slice(0, 4096);
    const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    if (!match) return {};
    const fm = match[1] ?? "";
    const nameMatch = fm.match(/^name:\s*["']?(.+?)["']?\s*$/m);
    const descMatch = fm.match(/^description:\s*["']?(.+?)["']?\s*$/m);
    return {
      name: nameMatch?.[1]?.trim(),
      description: descMatch?.[1]?.trim(),
    };
  } catch {
    return {};
  }
}

function redactExternalMcp(workerId: string, srv: Record<string, unknown>): RedactedExternalMcp {
  const name = String(srv.name ?? "unnamed");
  const isHttp = typeof srv.url === "string" && srv.url.length > 0;
  const transport = isHttp ? String(srv.type ?? "http") : "stdio";
  const target = isHttp
    ? String(srv.url)
    : `${String(srv.command ?? "")} ${Array.isArray(srv.args) ? srv.args.join(" ") : ""}`.trim();
  const envKeys = Array.isArray(srv.env)
    ? srv.env
        .map((e) => (e && typeof e === "object" ? String((e as { name?: unknown }).name ?? "") : ""))
        .filter(Boolean)
    : srv.env && typeof srv.env === "object"
      ? Object.keys(srv.env as Record<string, unknown>)
      : [];
  return { workerId, name, transport, target, envKeys };
}

function discoverDiskMcpServers(
  workerId: string,
  homeDir: string,
  codexHome: string
): RedactedExternalMcp[] {
  const out: RedactedExternalMcp[] = [];

  // Antigravity / Gemini mcp_config.json
  const jsonPaths = [
    path.join(homeDir, ".gemini", "antigravity", "mcp_config.json"),
    path.join(homeDir, ".gemini", "settings.json"),
  ];
  for (const p of jsonPaths) {
    try {
      if (!fs.existsSync(p)) continue;
      const parsed = JSON.parse(fs.readFileSync(p, "utf8")) as {
        mcpServers?: Record<string, Record<string, unknown>>;
      };
      for (const [name, cfg] of Object.entries(parsed.mcpServers ?? {})) {
        if (!cfg || typeof cfg !== "object") continue;
        out.push(redactExternalMcp(workerId, { name, ...cfg }));
      }
    } catch {
      // Ignore malformed/unreadable files
    }
  }

  // Codex config.toml [mcp_servers.<name>]
  const tomlPath = path.join(codexHome, "config.toml");
  try {
    if (fs.existsSync(tomlPath)) {
      const text = fs.readFileSync(tomlPath, "utf8");
      const sectionRe = /^\[mcp_servers\.([A-Za-z0-9_.-]+)\]\s*$/gm;
      let match: RegExpExecArray | null;
      const headers: Array<{ name: string; start: number }> = [];
      while ((match = sectionRe.exec(text)) !== null) {
        headers.push({ name: match[1]!, start: match.index + match[0].length });
      }
      for (let i = 0; i < headers.length; i++) {
        const cur = headers[i]!;
        const end = i + 1 < headers.length ? headers[i + 1]!.start : text.length;
        const body = text.slice(cur.start, end);
        const cmd = body.match(/^\s*command\s*=\s*"([^"]+)"/m)?.[1] ?? "";
        const url = body.match(/^\s*url\s*=\s*"([^"]+)"/m)?.[1] ?? "";
        if (!cmd && !url) continue;
        out.push({
          workerId,
          name: cur.name,
          transport: url ? "http" : "stdio",
          target: url || cmd,
          envKeys: [],
        });
      }
    }
  } catch {
    // Ignore unreadable config.toml
  }

  return out;
}
