import crypto from "node:crypto";
import http from "node:http";
import os from "node:os";
import { OrcaTeamError } from "../core/errors.mjs";
import { DEFAULT_KEEPALIVE_UI_PORT } from "../config/keepalive.mjs";
import { saveGlobalKeepaliveConfig } from "../setup/keepalive.mjs";
import {
  setKeepalivePaused,
  setMemberKeepaliveOverride,
  setWorkspaceKeepaliveOverride
} from "./keepalive-overrides.mjs";
import {
  runKeepaliveTick,
  triggerKeepalivePingNow
} from "./keepalive.mjs";
import {
  buildManagementSnapshot,
  cleanupGhostTeamAsOperator,
  joinSessionAsOperator,
  leaveLiveMemberAsOperator,
  pruneStaleWorktreeLinksAsOperator,
  reclaimSessionAsOperator,
  retireDeadMembersAsOperator
} from "./management.mjs";
import { renderKeepaliveUiHtml } from "./keepalive-ui-page.mjs";

const MAX_BODY_BYTES = 256 * 1024;
const PORT_SCAN_SPAN = 20;
const SNAPSHOT_CACHE_TTL_MS = 3000;
// WHATWG Fetch bad ports that browsers and Node's fetch refuse to connect to.
const FETCH_BAD_PORTS = new Set([1719, 1720, 1723, 2049, 3659, 4045, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6697, 10080]);

function readRequestJson(req) {
  return new Promise((resolve, reject) => {
    let bytes = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      bytes += chunk.length;
      if (bytes > MAX_BODY_BYTES) {
        req.destroy();
        reject(new OrcaTeamError("ERR_PAYLOAD_TOO_LARGE", "Request body exceeds 256 KiB limit."));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) return resolve({});
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          reject(new OrcaTeamError("ERR_INVALID_JSON", "Request body must be a JSON object."));
          return;
        }
        resolve(parsed);
      } catch (err) {
        reject(new OrcaTeamError("ERR_INVALID_JSON", `Malformed JSON body: ${err.message}`));
      }
    });
    req.on("error", reject);
  });
}

function safeTokenMatch(provided, expected) {
  const a = Buffer.from(String(provided || ""), "utf8");
  const b = Buffer.from(String(expected || ""), "utf8");
  if (a.length !== b.length || a.length === 0) return false;
  return crypto.timingSafeEqual(a, b);
}

function isAllowedLoopbackHost(hostHeader, port) {
  if (!hostHeader) return false;
  const normalized = String(hostHeader).trim().toLowerCase();
  return normalized === `127.0.0.1:${port}` || normalized === `localhost:${port}`;
}

function isAllowedOrigin(originHeader, port) {
  if (!originHeader) return true;
  const normalized = String(originHeader).trim().toLowerCase();
  return normalized === `http://127.0.0.1:${port}` || normalized === `http://localhost:${port}`;
}

function listenOnPort(server, port) {
  return new Promise((resolve, reject) => {
    const onError = (err) => {
      server.removeListener("listening", onListening);
      reject(err);
    };
    const onListening = () => {
      server.removeListener("error", onError);
      resolve(server.address().port);
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, "127.0.0.1");
  });
}

async function bindPreferredLoopbackPort(server, preferredPort) {
  const candidates = [];
  if (Number.isInteger(preferredPort) && preferredPort >= 1024 && preferredPort <= 65535) {
    const maxPort = Math.min(65535, preferredPort + PORT_SCAN_SPAN);
    for (let p = preferredPort; p <= maxPort; p++) {
      candidates.push(p);
    }
  }
  candidates.push(0);

  let lastErr = null;
  for (const candidate of candidates) {
    if (candidate !== 0 && FETCH_BAD_PORTS.has(candidate)) continue;
    try {
      const actual = await listenOnPort(server, candidate);
      if (candidate === 0 && FETCH_BAD_PORTS.has(actual)) {
        await new Promise((r) => server.close(() => r()));
        continue;
      }
      return actual;
    } catch (err) {
      lastErr = err;
      if (err?.code === "EADDRINUSE" || err?.code === "EACCES") {
        continue;
      }
      throw err;
    }
  }
  throw lastErr || new Error("Failed to bind keepalive UI server on 127.0.0.1.");
}

/**
 * Starts the persistent loopback-only Keepalive Dashboard HTTP server embedded inside
 * the keepalive daemon. Protected by strict 127.0.0.1 binding, Host/Origin/Sec-Fetch-Site
 * verification, CSP, and a per-daemon CSRF token injected into the served HTML.
 */
export async function startKeepaliveUiServer({
  homeDir = os.homedir(),
  orcaClient = null,
  preferredPort = DEFAULT_KEEPALIVE_UI_PORT,
  triggerTick = null
} = {}) {
  const csrfToken = crypto.randomBytes(24).toString("hex");
  const html = renderKeepaliveUiHtml({ csrfToken });
  let boundPort = 0;
  let cachedSnap = null;
  let cachedAt = 0;
  let inFlightSnap = null;

  function invalidateCache() {
    cachedSnap = null;
    cachedAt = 0;
  }

  async function getSnapshot({ force = false } = {}) {
    const now = Date.now();
    if (!force && cachedSnap && (now - cachedAt) < SNAPSHOT_CACHE_TTL_MS) {
      return cachedSnap;
    }
    if (inFlightSnap) return inFlightSnap;
    inFlightSnap = buildManagementSnapshot({ homeDir, orcaClient, now: Date.now(), includeHost: true })
      .then((snap) => {
        cachedSnap = snap;
        cachedAt = Date.now();
        return snap;
      })
      .finally(() => {
        inFlightSnap = null;
      });
    return inFlightSnap;
  }

  const server = http.createServer(async (req, res) => {
    const sendJson = (statusCode, obj) => {
      const body = JSON.stringify(obj);
      res.writeHead(statusCode, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer"
      });
      res.end(body);
    };

    try {
      if (!isAllowedLoopbackHost(req.headers.host, boundPort)) {
        return sendJson(403, { ok: false, error: { code: "ERR_FORBIDDEN_HOST", message: "Forbidden Host header." } });
      }
      if (!isAllowedOrigin(req.headers.origin, boundPort)) {
        return sendJson(403, { ok: false, error: { code: "ERR_FORBIDDEN_ORIGIN", message: "Cross-origin requests are rejected." } });
      }
      const fetchSite = req.headers["sec-fetch-site"];
      if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") {
        return sendJson(403, { ok: false, error: { code: "ERR_FORBIDDEN_FETCH_SITE", message: "Cross-site requests are rejected." } });
      }

      const reqUrl = new URL(req.url || "/", `http://127.0.0.1:${boundPort}`);

      if (req.method === "GET" && (reqUrl.pathname === "/" || reqUrl.pathname === "/index.html")) {
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
          "Referrer-Policy": "no-referrer",
          "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'"
        });
        res.end(html);
        return;
      }

      if (!reqUrl.pathname.startsWith("/api/")) {
        return sendJson(404, { ok: false, error: { code: "ERR_NOT_FOUND", message: "Not found." } });
      }

      const hdrToken = req.headers["x-orca-keepalive-token"];
      if (!safeTokenMatch(hdrToken, csrfToken)) {
        return sendJson(403, { ok: false, error: { code: "ERR_FORBIDDEN_TOKEN", message: "Invalid or missing keepalive CSRF token." } });
      }

      if (req.method === "GET" && reqUrl.pathname === "/api/snapshot") {
        const force = reqUrl.searchParams.get("refresh") === "1";
        const snapshot = await getSnapshot({ force });
        return sendJson(200, { ok: true, snapshot });
      }

      if (req.method === "POST" && reqUrl.pathname === "/api/pause") {
        const body = await readRequestJson(req);
        if (typeof body.paused !== "boolean") {
          return sendJson(400, { ok: false, error: { code: "ERR_INVALID_ARG", message: "paused must be a boolean." } });
        }
        await setKeepalivePaused({ homeDir, paused: body.paused });
        invalidateCache();
        const snapshot = await getSnapshot({ force: true });
        return sendJson(200, { ok: true, snapshot });
      }

      if (req.method === "POST" && reqUrl.pathname === "/api/override/workspace") {
        const body = await readRequestJson(req);
        await setWorkspaceKeepaliveOverride({
          homeDir,
          workspaceKey: body.workspace_key,
          enabled: body.enabled === undefined ? null : body.enabled
        });
        invalidateCache();
        const snapshot = await getSnapshot({ force: true });
        return sendJson(200, { ok: true, snapshot });
      }

      if (req.method === "POST" && reqUrl.pathname === "/api/override/member") {
        const body = await readRequestJson(req);
        await setMemberKeepaliveOverride({
          homeDir,
          overrideKey: body.override_key,
          enabled: body.enabled,
          minutes: body.minutes,
          reset: Boolean(body.reset)
        });
        invalidateCache();
        const snapshot = await getSnapshot({ force: true });
        return sendJson(200, { ok: true, snapshot });
      }

      if (req.method === "POST" && reqUrl.pathname === "/api/config") {
        const body = await readRequestJson(req);
        const keepalivePayload = body.keepalive && typeof body.keepalive === "object" ? body.keepalive : body;
        const saved = saveGlobalKeepaliveConfig({ homeDir, keepalive: keepalivePayload });
        invalidateCache();
        const snapshot = await getSnapshot({ force: true });
        const portChanged = saved.stored_keepalive.ui_port !== boundPort && saved.stored_keepalive.ui_port !== preferredPort;
        return sendJson(200, {
          ok: true,
          saved,
          snapshot,
          restart_hint: portChanged ? "已更新 ui_port，重启 keepalive 守护进程后端口变更生效；其余规则已立即生效。" : null
        });
      }

      if (req.method === "POST" && reqUrl.pathname === "/api/ping-now") {
        const body = await readRequestJson(req);
        const ping = await triggerKeepalivePingNow({
          homeDir,
          orcaClient,
          workspaceKey: body.workspace_key,
          memberId: body.member_id
        });
        invalidateCache();
        const snapshot = await getSnapshot({ force: true });
        return sendJson(200, { ok: true, ping, snapshot });
      }

      if (req.method === "POST" && reqUrl.pathname === "/api/tick") {
        const tick = typeof triggerTick === "function"
          ? await triggerTick()
          : await runKeepaliveTick({ homeDir, orcaClient, now: Date.now() });
        invalidateCache();
        const snapshot = await getSnapshot({ force: true });
        return sendJson(200, { ok: true, tick, snapshot });
      }

      if (req.method === "POST" && reqUrl.pathname === "/api/manage/retire-dead") {
        const body = await readRequestJson(req);
        const result = await retireDeadMembersAsOperator({
          homeDir,
          orcaClient,
          workspaceKey: body.workspace_key,
          memberIds: body.member_ids,
          discardUnfinished: Boolean(body.discard_unfinished),
          reason: typeof body.reason === "string" && body.reason.trim() ? body.reason.trim() : "cleaned_via_web_console"
        });
        invalidateCache();
        const snapshot = await getSnapshot({ force: true });
        return sendJson(200, { ok: true, result, snapshot });
      }

      if (req.method === "POST" && reqUrl.pathname === "/api/manage/leave-member") {
        const body = await readRequestJson(req);
        const result = await leaveLiveMemberAsOperator({
          homeDir,
          workspaceKey: body.workspace_key,
          memberId: body.member_id,
          discardUnfinished: Boolean(body.discard_unfinished),
          reason: typeof body.reason === "string" && body.reason.trim() ? body.reason.trim() : "left_via_web_console"
        });
        invalidateCache();
        const snapshot = await getSnapshot({ force: true });
        return sendJson(200, { ok: true, result, snapshot });
      }

      if (req.method === "POST" && reqUrl.pathname === "/api/manage/reclaim") {
        const body = await readRequestJson(req);
        const result = await reclaimSessionAsOperator({
          homeDir,
          orcaClient,
          workspaceKey: body.workspace_key,
          targetAddress: body.target_address,
          deadMemberId: body.dead_member_id
        });
        invalidateCache();
        const snapshot = await getSnapshot({ force: true });
        return sendJson(200, { ok: true, result, snapshot });
      }

      if (req.method === "POST" && reqUrl.pathname === "/api/manage/join") {
        const body = await readRequestJson(req);
        const result = await joinSessionAsOperator({
          homeDir,
          orcaClient,
          workspaceKey: body.workspace_key,
          targetAddress: body.target_address,
          role: body.role,
          taskId: body.task_id || null,
          displayName: body.display_name || null
        });
        invalidateCache();
        const snapshot = await getSnapshot({ force: true });
        return sendJson(200, { ok: true, result, snapshot });
      }

      if (req.method === "POST" && reqUrl.pathname === "/api/manage/cleanup-ghost-team") {
        const body = await readRequestJson(req);
        const result = await cleanupGhostTeamAsOperator({
          homeDir,
          orcaClient,
          workspaceKey: body.workspace_key
        });
        invalidateCache();
        const snapshot = await getSnapshot({ force: true });
        return sendJson(200, { ok: true, result, snapshot });
      }

      if (req.method === "POST" && reqUrl.pathname === "/api/manage/prune-worktree-links") {
        await readRequestJson(req);
        const result = await pruneStaleWorktreeLinksAsOperator({
          homeDir,
          orcaClient
        });
        invalidateCache();
        const snapshot = await getSnapshot({ force: true });
        return sendJson(200, { ok: true, result, snapshot });
      }

      return sendJson(404, { ok: false, error: { code: "ERR_NOT_FOUND", message: `Unknown API route: ${req.method} ${reqUrl.pathname}` } });
    } catch (err) {
      const code = err?.code || "ERR_INTERNAL";
      const status =
        code.startsWith("ERR_INVALID") ||
        code.startsWith("ERR_MISSING") ||
        code.startsWith("ERR_CONFIG") ||
        code === "ERR_UNKNOWN_ROLE" ||
        code === "ERR_HERMES_CHAT_UNSUPPORTED"
          ? 400
          : code === "ERR_WORKSPACE_NOT_FOUND" ||
              code === "ERR_MEMBER_NOT_FOUND" ||
              code === "ERR_SEAT_NOT_FOUND" ||
              code === "ERR_UNMANAGED_NOT_FOUND"
            ? 404
            : code === "ERR_HOST_UNAVAILABLE"
              ? 503
              : code === "ERR_MEMBER_BUSY" ||
                  code === "ERR_MEMBER_BLOCKED" ||
                  code === "ERR_MEMBER_NOT_LIVE" ||
                  code === "ERR_HANDOFF_IN_PROGRESS" ||
                  code === "ERR_UNFINISHED_TASKS" ||
                  code === "ERR_MEMBER_STILL_PRESENT" ||
                  code === "ERR_WORKSPACE_STILL_LIVE" ||
                  code === "ERR_ALREADY_IN_ROSTER" ||
                  code === "ERR_ROUTER_ALREADY_BOUND" ||
                  code === "ERR_MEMBER_ALREADY_RETIRED" ||
                  code === "ERR_SINGLE_PM_CONFLICT" ||
                  code === "ERR_TARGET_WRONG_WORKSPACE"
                ? 409
                : 500;
      return sendJson(status, {
        ok: false,
        error: {
          code,
          message: err?.message || String(err),
          ...(err?.details ? { details: err.details } : {})
        }
      });
    }
  });

  boundPort = await bindPreferredLoopbackPort(server, preferredPort);
  const url = `http://127.0.0.1:${boundPort}/`;

  return {
    server,
    port: boundPort,
    url,
    csrfToken,
    close() {
      return new Promise((resolve) => {
        server.close(() => resolve());
        if (typeof server.closeAllConnections === "function") {
          setTimeout(() => { try { server.closeAllConnections(); } catch { /* ignore */ } }, 120).unref();
        }
      });
    }
  };
}
