import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  mapSecLabelToRing,
  type FetchSourceOptions,
  type RawSourceItem,
  type SourceFetcher,
} from "agent-framework-acp/presets/cognitive-memory";

const execFileAsync = promisify(execFile);

export type CommandExecutor = (
  command: string,
  env: Record<string, string>,
  timeoutMs: number
) => Promise<{ stdout: string; stderr: string }>;

const defaultCommandExecutor: CommandExecutor = async (command, env, timeoutMs) => {
  const { stdout, stderr } = await execFileAsync("/bin/bash", ["-lc", command], {
    env: { ...process.env, ...env },
    timeout: timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
  });
  return { stdout, stderr };
};

export interface FeishuFetcherOptions {
  /** Shell command executed with `TARGET_URL` and `TARGET_TOKEN` in env (safe from shell injection). */
  fetchCommand?: string;
  /** Optional extra hostnames (comma-separated or array) treated as Feishu/Lark domains. */
  extraHosts?: string[];
  timeoutMs?: number;
  execFn?: CommandExecutor;
}

const DEFAULT_FEISHU_HOSTS = ["feishu.cn", "larksuite.com", "larkoffice.com"];

function parseFeishuUrl(
  uri: string,
  kind: "doc" | "minute",
  extraHosts: string[] = []
): { url: string; token: string; pathKind: string } | null {
  let parsed: URL;
  try {
    parsed = new URL(uri.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;

  const host = parsed.hostname.toLowerCase();
  const allowedHosts = [...DEFAULT_FEISHU_HOSTS, ...extraHosts.map((h) => h.toLowerCase().trim()).filter(Boolean)];
  const hostOk = allowedHosts.some((h) => host === h || host.endsWith(`.${h}`));
  if (!hostOk) return null;

  const segs = parsed.pathname.split("/").filter(Boolean);
  if (kind === "doc") {
    const idx = segs.findIndex((s) => s === "docx" || s === "wiki" || s === "docs" || s === "doc");
    if (idx === -1 || !segs[idx + 1]) return null;
    return { url: parsed.toString(), token: segs[idx + 1]!, pathKind: segs[idx]! };
  }

  const mIdx = segs.findIndex((s) => s === "minutes");
  if (mIdx === -1 || !segs[mIdx + 1]) return null;
  return { url: parsed.toString(), token: segs[mIdx + 1]!, pathKind: "minutes" };
}

/**
 * Unwraps common CLI JSON envelopes (including MCP bridge `{ data: { response: { content: [{ text }] } } }`)
 * into normalized document/transcript fields.
 */
export function parseFetchedPayload(rawStdout: string, fallbackToken: string): {
  docId: string;
  title: string;
  markdown: string;
  revision?: string;
  secLabel?: string;
} {
  const trimmed = rawStdout.trim();
  if (!trimmed) {
    throw new Error("fetch_command_returned_empty_output");
  }

  try {
    // Strip any leading non-JSON warning lines emitted on stdout before the JSON object
    const jsonStart = trimmed.indexOf("{");
    if (jsonStart >= 0) {
      let obj = JSON.parse(trimmed.slice(jsonStart)) as Record<string, unknown>;

      // Unwrap `{ status, data: { response: { content: [{ type: "text", text: "{...}" }] } } }`
      const dataObj = obj.data as Record<string, unknown> | undefined;
      const respObj = dataObj?.response as Record<string, unknown> | undefined;
      const contentArr = respObj?.content as Array<Record<string, unknown>> | undefined;
      if (Array.isArray(contentArr) && typeof contentArr[0]?.text === "string") {
        const innerText = contentArr[0].text.trim();
        if (innerText.startsWith("{")) {
          obj = JSON.parse(innerText) as Record<string, unknown>;
        } else {
          return { docId: fallbackToken, title: fallbackToken, markdown: innerText };
        }
      } else if (dataObj && typeof dataObj === "object" && ("markdown" in dataObj || "content" in dataObj || "transcript" in dataObj)) {
        obj = dataObj;
      }

      const markdown = String(
        obj.markdown ?? obj.transcript ?? obj.content ?? obj.text ?? ""
      ).trim();
      if (markdown) {
        const docId = String(obj.doc_id ?? obj.minute_token ?? obj.token ?? fallbackToken);
        const title = String(obj.title ?? obj.topic ?? docId).trim() || docId;
        const revisionRaw = obj.revision_id ?? obj.revision ?? obj.updated_at;
        const secLabelRaw = obj.sec_label ?? obj.sec_label_name ?? obj.security_level;
        return {
          docId,
          title,
          markdown,
          revision: revisionRaw !== undefined && revisionRaw !== null ? String(revisionRaw) : undefined,
          secLabel: typeof secLabelRaw === "string" && secLabelRaw.trim() ? secLabelRaw.trim() : undefined,
        };
      }
    }
  } catch {
    // Fall back to treating raw output as plain markdown text
  }

  return {
    docId: fallbackToken,
    title: fallbackToken,
    markdown: trimmed,
  };
}

/**
 * Thin configurable Feishu/Lark Doc & Wiki `SourceFetcher`.
 * Passes `TARGET_URL` and `TARGET_TOKEN` via environment variables (zero shell injection).
 */
export class FeishuDocFetcher implements SourceFetcher {
  readonly name = "feishu-doc";
  private readonly extraHosts: string[];
  private readonly timeoutMs: number;
  private readonly execFn: CommandExecutor;

  constructor(private readonly opts: FeishuFetcherOptions) {
    this.extraHosts = opts.extraHosts ?? [];
    this.timeoutMs = opts.timeoutMs ?? 25_000;
    this.execFn = opts.execFn ?? defaultCommandExecutor;
  }

  canHandle(uri: string): boolean {
    return Boolean(this.opts.fetchCommand && parseFeishuUrl(uri, "doc", this.extraHosts));
  }

  async fetch(uri: string, opts: FetchSourceOptions = {}): Promise<RawSourceItem> {
    if (!this.opts.fetchCommand) {
      throw new Error("FEISHU_DOC_FETCH_CMD is not configured");
    }
    const parsed = parseFeishuUrl(uri, "doc", this.extraHosts);
    if (!parsed) throw new Error(`Unsupported Feishu doc URL: ${uri}`);

    const { stdout } = await this.execFn(
      this.opts.fetchCommand,
      { TARGET_URL: parsed.url, TARGET_TOKEN: parsed.token },
      this.timeoutMs
    );
    const doc = parseFetchedPayload(stdout, parsed.token);

    // Fail-closed security ring: explicit secLabel wins; otherwise defaultRing or owner_private
    const ring = doc.secLabel
      ? mapSecLabelToRing(doc.secLabel, opts.chatId)
      : (opts.defaultRing ?? "owner_private");

    return {
      sourceType: "document",
      sourceId: `feishu:doc:${doc.docId}`,
      revision: doc.revision,
      sourceRef: parsed.url,
      ring,
      secLabel: doc.secLabel,
      chatId: opts.chatId,
      author: opts.author,
      title: doc.title,
      text: doc.markdown,
      metadata: {
        provider: "feishu",
        docId: doc.docId,
        pathKind: parsed.pathKind,
        slug: `docs/${doc.docId}`,
      },
    };
  }
}

/**
 * Thin configurable Feishu/Lark Minute transcript `SourceFetcher`.
 */
export class FeishuMinuteFetcher implements SourceFetcher {
  readonly name = "feishu-minute";
  private readonly extraHosts: string[];
  private readonly timeoutMs: number;
  private readonly execFn: CommandExecutor;

  constructor(private readonly opts: FeishuFetcherOptions) {
    this.extraHosts = opts.extraHosts ?? [];
    this.timeoutMs = opts.timeoutMs ?? 30_000;
    this.execFn = opts.execFn ?? defaultCommandExecutor;
  }

  canHandle(uri: string): boolean {
    return Boolean(this.opts.fetchCommand && parseFeishuUrl(uri, "minute", this.extraHosts));
  }

  async fetch(uri: string, opts: FetchSourceOptions = {}): Promise<RawSourceItem> {
    if (!this.opts.fetchCommand) {
      throw new Error("FEISHU_MINUTE_FETCH_CMD is not configured");
    }
    const parsed = parseFeishuUrl(uri, "minute", this.extraHosts);
    if (!parsed) throw new Error(`Unsupported Feishu minute URL: ${uri}`);

    const { stdout } = await this.execFn(
      this.opts.fetchCommand,
      { TARGET_URL: parsed.url, TARGET_TOKEN: parsed.token },
      this.timeoutMs
    );
    const minute = parseFetchedPayload(stdout, parsed.token);

    const ring = minute.secLabel
      ? mapSecLabelToRing(minute.secLabel, opts.chatId)
      : (opts.defaultRing ?? "owner_private");

    return {
      sourceType: "transcript",
      sourceId: `feishu:minute:${minute.docId}`,
      revision: minute.revision,
      sourceRef: parsed.url,
      ring,
      secLabel: minute.secLabel,
      chatId: opts.chatId,
      author: opts.author,
      title: minute.title,
      text: minute.markdown,
      metadata: {
        provider: "feishu",
        minuteToken: minute.docId,
        slug: `minutes/${minute.docId}`,
      },
    };
  }
}
