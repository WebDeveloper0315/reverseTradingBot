import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import { dashboardState } from "./state.js";
import type { BotController, ConfigPatch } from "../bot-controller.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = join(__dirname, "public");

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
};

function extOf(path: string): string {
  const dot = path.lastIndexOf(".");
  return dot === -1 ? "" : path.slice(dot);
}

async function serveStatic(res: ServerResponse, file: string): Promise<void> {
  try {
    const safe = file.replace(/\.\.+/g, "").replace(/^\/+/, "");
    const full = join(PUBLIC_DIR, safe || "index.html");
    const body = await readFile(full);
    res.writeHead(200, { "Content-Type": CONTENT_TYPES[extOf(full)] ?? "application/octet-stream" });
    res.end(body);
  } catch {
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("Not found");
  }
}

function handleSse(req: IncomingMessage, res: ServerResponse): void {
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });

  const send = (snapshot: unknown): void => {
    res.write(`data: ${JSON.stringify(snapshot)}\n\n`);
  };

  // Prime the connection with the current snapshot.
  send(dashboardState.snapshot());

  const onChange = (snapshot: unknown): void => send(snapshot);
  dashboardState.on("change", onChange);

  // Heartbeat keeps proxies and the EventSource from timing out.
  const heartbeat = setInterval(() => res.write(": ping\n\n"), 15000);

  const cleanup = (): void => {
    clearInterval(heartbeat);
    dashboardState.off("change", onChange);
  };
  req.on("close", cleanup);
  res.on("error", cleanup);
}

export interface DashboardServerHandle {
  port: number;
  close: () => void;
}

function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 1_000_000) reject(new Error("Body too large"));
    });
    req.on("end", () => {
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw) as Record<string, unknown>);
      } catch {
        reject(new Error("Invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(payload));
}

export function startDashboardServer(
  port: number,
  controller?: BotController,
): Promise<DashboardServerHandle> {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const method = req.method ?? "GET";

    if (url.pathname === "/events") {
      handleSse(req, res);
      return;
    }

    if (url.pathname === "/api/state") {
      sendJson(res, 200, dashboardState.snapshot());
      return;
    }

    if (method === "POST" && url.pathname.startsWith("/api/control/")) {
      const action = url.pathname.slice("/api/control/".length);
      void (async () => {
        if (!controller) return sendJson(res, 503, { ok: false, error: "No controller" });
        try {
          if (action === "start") await controller.start();
          else if (action === "stop") controller.stop();
          else if (action === "reset") controller.resetSession();
          else return sendJson(res, 404, { ok: false, error: `Unknown action: ${action}` });
          sendJson(res, 200, { ok: true, running: controller.isRunning() });
        } catch (error) {
          sendJson(res, 400, {
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      })();
      return;
    }

    if (method === "POST" && url.pathname === "/api/config") {
      void (async () => {
        if (!controller) return sendJson(res, 503, { ok: false, error: "No controller" });
        try {
          const body = await readJsonBody(req);
          await controller.applyConfig(body as ConfigPatch);
          sendJson(res, 200, { ok: true });
        } catch (error) {
          sendJson(res, 400, {
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      })();
      return;
    }

    if (url.pathname === "/" || url.pathname === "") {
      void serveStatic(res, "index.html");
      return;
    }

    void serveStatic(res, url.pathname);
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, () => {
      resolve({
        port,
        close: () => server.close(),
      });
    });
  });
}
