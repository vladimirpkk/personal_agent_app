import {
  mcpError,
  mcpOkJson,
  type AuditStore,
  type SessionTool,
} from "agent-framework-acp/kernel";
import type { PersonalPrincipal } from "agent-framework-acp/presets/chat-proxy";
import {
  buildAccessScope,
  type AccessScope,
  type DecisionEngine,
  type MemoryKind,
  type MemoryStore,
  type TaskExecutor,
  type TaskStatus,
  type TaskStore,
  type WikiStore,
} from "agent-framework-acp/presets/cognitive-memory";

/**
 * Derives an immutable, fail-closed 4-Ring `AccessScope` from the verified `PersonalPrincipal`.
 * The model NEVER supplies or widens `allowedRings`.
 */
export function resolveAccessScopeFromPrincipal(
  principal: Pick<PersonalPrincipal, "isSelfChat" | "isExternalChat" | "isOwner" | "actorId">,
  chatId?: string
): AccessScope {
  if (principal.isSelfChat && principal.isOwner) {
    return buildAccessScope({
      audience: "owner_dm",
      chatId,
      actorId: principal.actorId,
    });
  }
  if (principal.isExternalChat) {
    return buildAccessScope({
      audience: "external",
      chatId,
      actorId: principal.actorId,
    });
  }
  return buildAccessScope({
    audience: "internal_group",
    chatId,
    actorId: principal.actorId,
  });
}

export interface CognitiveMcpToolsOptions {
  wiki: WikiStore;
  memories: MemoryStore;
  tasks: TaskStore;
  decisionEngine: DecisionEngine;
  auditStore?: AuditStore;
  scope: AccessScope;
}

/**
 * Stage 3A · 100% Read-Only Cognitive Consumption MCP Tools (5 tools):
 * 1. `cog_recall`       - Hybrid FTS5 + DecisionEngine semantic recall over memories
 * 2. `cog_wiki_list`    - L0 index of visible Wiki knowledge pages
 * 3. `cog_wiki_read`    - Selective L1->L2 Wiki section deep read
 * 4. `cog_evidence_get` - Exact provenance (sourceRef & excerpt) for a memory ID
 * 5. `cog_tasks_list`   - Read-only query of active/recent real work tasks
 */
export function buildReadOnlyCognitiveMcpTools(opts: CognitiveMcpToolsOptions): SessionTool[] {
  const { wiki, memories, tasks, decisionEngine, auditStore, scope } = opts;

  const cogRecall: SessionTool = {
    definition: {
      name: "cog_recall",
      description:
        "Search personal/team memories (facts, decisions, preferences, module owners) strictly within the current chat's allowed security rings.",
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", description: "Keywords, entity name, alias, or question." },
          kind: {
            type: "string",
            enum: ["fact", "preference", "person_note"],
            description: "Optional filter by memory kind.",
          },
          limit: { type: "number", description: "Max items to return (1-15, default 6)." },
        },
        required: ["query"],
      },
    },
    handler: async (args, ctx) => {
      const query = String(args.query ?? "").trim();
      if (!query) return mcpError("query is required");
      const kind =
        args.kind === "fact" || args.kind === "preference" || args.kind === "person_note"
          ? (args.kind as MemoryKind)
          : undefined;
      const limit = typeof args.limit === "number" ? Math.max(1, Math.min(15, args.limit)) : 6;

      const res = await memories.recall({
        query,
        scope,
        kind,
        limit,
        decisionEngine,
        auditStore,
        traceId: ctx.traceId,
        sessionKey: ctx.sessionKey,
      });

      return mcpOkJson({
        allowedRings: scope.allowedRings,
        hasContested: res.hasContested,
        fallbackUsed: res.fallbackUsed,
        items: res.items.map((it) => ({
          id: it.memory.id,
          kind: it.memory.kind,
          subject: it.memory.subject,
          aliases: it.memory.aliases,
          content: it.memory.content,
          status: it.memory.status,
          verification: it.memory.verification,
          sourceRef: it.memory.sourceRef,
          score: it.finalScore,
          contestedWarning: it.contestedWarning,
        })),
      });
    },
  };

  const cogWikiList: SessionTool = {
    definition: {
      name: "cog_wiki_list",
      description: "List available structured Wiki knowledge page titles and summaries (L0 radar).",
      inputSchema: {
        type: "object",
        properties: {
          limit: { type: "number", description: "Max pages to return (default 20)." },
        },
      },
    },
    handler: async (args) => {
      const limit = typeof args.limit === "number" ? Math.max(1, Math.min(50, args.limit)) : 20;
      const pages = wiki.listPages(scope, limit);
      return mcpOkJson({
        pages: pages.map((p) => ({
          slug: p.slug,
          title: p.title,
          category: p.category,
          summary: p.summary,
          humanLocked: p.humanLocked,
        })),
      });
    },
  };

  const cogWikiRead: SessionTool = {
    definition: {
      name: "cog_wiki_read",
      description:
        "Read relevant sections from the Wiki knowledge base (by slug and/or semantic query) strictly within allowed security rings.",
      inputSchema: {
        type: "object",
        properties: {
          slug: { type: "string", description: "Optional Wiki page slug (e.g. 'systems/retrieval')." },
          query: { type: "string", description: "Optional question to select the most relevant sections." },
          maxSections: { type: "number", description: "Max sections to return (1-6, default 3)." },
        },
      },
    },
    handler: async (args, ctx) => {
      const slug = typeof args.slug === "string" && args.slug.trim() ? args.slug.trim() : undefined;
      const query = typeof args.query === "string" && args.query.trim() ? args.query.trim() : undefined;
      const maxSections =
        typeof args.maxSections === "number" ? Math.max(1, Math.min(6, args.maxSections)) : 3;

      if (!slug && !query) return mcpError("Provide at least one of slug or query");

      if (query) {
        const sel = await wiki.selectSections({
          query,
          pageSlug: slug,
          scope,
          maxSections,
          decisionEngine,
          auditStore,
          traceId: ctx.traceId,
          sessionKey: ctx.sessionKey,
        });
        return mcpOkJson({
          sections: sel.sections.map((s) => ({
            id: s.id,
            pageSlug: s.pageSlug,
            heading: s.heading,
            content: s.content,
            probability: sel.probabilities[s.id],
          })),
        });
      }

      const page = wiki.getPage(slug!, scope);
      if (!page.page) return mcpError(`Wiki page not found or not accessible: ${slug}`);
      return mcpOkJson({
        page: { slug: page.page.slug, title: page.page.title, summary: page.page.summary },
        sections: page.sections.slice(0, maxSections).map((s) => ({
          id: s.id,
          heading: s.heading,
          content: s.content,
        })),
      });
    },
  };

  const cogEvidenceGet: SessionTool = {
    definition: {
      name: "cog_evidence_get",
      description:
        "Inspect the exact original source reference, excerpt, and validity interval for a recalled memory ID.",
      inputSchema: {
        type: "object",
        properties: {
          memoryId: { type: "string", description: "Memory ID returned by cog_recall." },
        },
        required: ["memoryId"],
      },
    },
    handler: async (args) => {
      const memoryId = String(args.memoryId ?? "").trim();
      if (!memoryId) return mcpError("memoryId is required");
      const mem = memories.get(memoryId, scope);
      if (!mem) return mcpError(`Memory not found or outside allowed rings: ${memoryId}`);
      return mcpOkJson({
        id: mem.id,
        kind: mem.kind,
        subject: mem.subject,
        content: mem.content,
        status: mem.status,
        verification: mem.verification,
        sourceRef: mem.sourceRef,
        sourceExcerpt: mem.sourceExcerpt,
        validFromMs: mem.validFromMs,
        validToMs: mem.validToMs,
        supersededBy: mem.supersededBy,
      });
    },
  };

  const cogTasksList: SessionTool = {
    definition: {
      name: "cog_tasks_list",
      description: "Read-only query of real work tasks (issues, requirements, deliverables) visible in the current scope.",
      inputSchema: {
        type: "object",
        properties: {
          status: {
            type: "string",
            enum: ["open", "in_progress", "waiting_external", "waiting_inbox", "done", "cancelled"],
          },
          category: { type: "string" },
          executor: { type: "string", enum: ["human", "agent"] },
          limit: { type: "number", description: "Max tasks to return (1-30, default 10)." },
        },
      },
    },
    handler: async (args) => {
      const status = typeof args.status === "string" ? (args.status as TaskStatus) : undefined;
      const category = typeof args.category === "string" ? args.category : undefined;
      const executor =
        args.executor === "human" || args.executor === "agent"
          ? (args.executor as TaskExecutor)
          : undefined;
      const limit = typeof args.limit === "number" ? Math.max(1, Math.min(30, args.limit)) : 10;

      const list = tasks.list({ status, category, executor, limit }, scope);
      return mcpOkJson({
        tasks: list.map((t) => ({
          id: t.id,
          title: t.title,
          category: t.category,
          status: t.status,
          priority: t.priority,
          executor: t.executor,
          strategy: t.strategy,
          project: t.project,
          threadRef: t.threadRef,
          artifacts: t.artifacts,
        })),
      });
    },
  };

  return [cogRecall, cogWikiList, cogWikiRead, cogEvidenceGet, cogTasksList];
}
