import fs from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface ConsoleGatewayServerOptions {
  /** Upstream loopback `AdminHttpServer` port to proxy `/api/*` (including SSE) to. */
  adminPort: number;
  host?: string;
  port?: number;
  /** Directory containing static `index.html`, `app.js`, `styles.css`. */
  publicDir?: string;
}

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
};

/**
 * Lightweight single-port entrypoint serving the `agent-console` static Web UI
 * at `/` while transparently reverse-proxying all `/api/*` requests (including
 * long-lived SSE `/api/events`) to the framework's `AdminHttpServer`.
 */
export class ConsoleWebServer {
  private server: http.Server | null = null;
  private boundPort = 0;
  private readonly publicDir: string;

  constructor(private readonly opts: ConsoleGatewayServerOptions) {
    this.publicDir =
      opts.publicDir ??
      path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../public");
  }

  getPort(): number {
    return this.boundPort;
  }

  getUrl(): string {
    const host = this.opts.host ?? "127.0.0.1";
    return `http://${host}:${this.boundPort}`;
  }

  async start(): Promise<number> {
    if (this.server) return this.boundPort;
    const server = http.createServer((req, res) => {
      this.handleRequest(req, res);
    });
    const host = this.opts.host ?? "127.0.0.1";
    const port = this.opts.port ?? 0;

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, host, () => {
        server.off("error", reject);
        resolve();
      });
    });

    const addr = server.address();
    if (!addr || typeof addr === "string") {
      throw new Error("ConsoleWebServer failed to resolve port");
    }
    this.server = server;
    this.boundPort = addr.port;
    return this.boundPort;
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    const srv = this.server;
    this.server = null;
    this.boundPort = 0;
    const closed = new Promise<void>((resolve) => srv.close(() => resolve()));
    srv.closeAllConnections?.();
    await closed;
  }

  private handleRequest(req: IncomingMessage, res: ServerResponse): void {
    const rawUrl = req.url ?? "/";
    if (rawUrl.startsWith("/api/")) {
      this.proxyToAdmin(req, res);
      return;
    }

    const pathname = new URL(rawUrl, "http://127.0.0.1").pathname;
    const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
    const resolved = path.resolve(this.publicDir, rel);
    if (!resolved.startsWith(this.publicDir) || !fs.existsSync(resolved) || fs.statSync(resolved).isDirectory()) {
      const fallback = path.join(this.publicDir, "index.html");
      if (fs.existsSync(fallback)) {
        const html = fs.readFileSync(fallback);
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(html);
        return;
      }
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("Not Found");
      return;
    }

    const ext = path.extname(resolved).toLowerCase();
    const content = fs.readFileSync(resolved);
    res.writeHead(200, {
      "content-type": MIME_TYPES[ext] ?? "application/octet-stream",
      "cache-control": "no-cache",
    });
    res.end(content);
  }

  private proxyToAdmin(req: IncomingMessage, res: ServerResponse): void {
    const proxyReq = http.request(
      {
        hostname: "127.0.0.1",
        port: this.opts.adminPort,
        path: req.url,
        method: req.method,
        headers: req.headers,
      },
      (proxyRes) => {
        res.writeHead(proxyRes.statusCode ?? 502, proxyRes.headers);
        proxyRes.pipe(res, { end: true });
      }
    );

    proxyReq.on("error", (err) => {
      if (!res.headersSent) {
        res.writeHead(502, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: `admin_proxy_error: ${err.message}` }));
      }
    });

    res.once("close", () => {
      if (!res.writableEnded) {
        proxyReq.destroy();
      }
    });
    req.pipe(proxyReq, { end: true });
  }
}
