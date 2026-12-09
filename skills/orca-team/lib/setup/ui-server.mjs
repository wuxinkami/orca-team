import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { OrcaTeamError } from "../core/errors.mjs";
import { atomicWriteJson, defaultIsPidAlive, readJsonIfExists } from "../core/lock-store.mjs";
import { safeJoinUnder, safeRealpath, validateSafeId } from "../core/paths.mjs";
import {
  assertProjectWriteNotGlobal,
  getGlobalConfigDir,
  getProjectConfigDir,
  inspectAllPacks,
  isSameDir,
  resolveConfiguredActivePack
} from "../config/routing.mjs";
import { AGENT_CAPABILITIES, normalizeSurface, validateLaunchPreferences } from "../orca/capabilities.mjs";
import { BUILTIN_SKILL_ROOT, listBuiltinPacks, loadBuiltinPack } from "../packs/registry.mjs";
import { SECRETARY_ALLOWED_SKILLS, validateSkillName } from "../protocol/skills.mjs";
import { setupForm } from "./form.mjs";
import { scanLocalSkillCandidates } from "./skills.mjs";
import { renderSetupUiHtml } from "./ui-page.mjs";

const MAX_BODY_BYTES = 1024 * 1024;
const DEFAULT_TIMEOUT_SEC = 900;

export function getSetupDraftsDir(homeDir = os.homedir()) {
  return path.join(getGlobalConfigDir(homeDir), ".setup-drafts");
}

function getDraftFilePath(homeDir, sessionId) {
  const safeId = validateSafeId(sessionId, "session_id");
  return safeJoinUnder(getSetupDraftsDir(homeDir), `draft_${safeId}.json`);
}

function getServerMetaPath(homeDir, sessionId) {
  const safeId = validateSafeId(sessionId, "session_id");
  return safeJoinUnder(getSetupDraftsDir(homeDir), `server_${safeId}.json`);
}

function ensurePathInsideDrafts(homeDir, filePath) {
  const draftsDir = safeRealpath(getSetupDraftsDir(homeDir));
  const resolved = safeRealpath(filePath);
  const rel = path.relative(draftsDir, resolved);
  if (!rel || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new OrcaTeamError(
      "ERR_PATH_ESCAPE",
      `Draft path "${filePath}" must reside inside ~/.agents/orca-team/.setup-drafts/.`,
      { filePath, draftsDir }
    );
  }
  return resolved;
}

function levenshtein(a, b) {
  const s = String(a || "").toLowerCase();
  const t = String(b || "").toLowerCase();
  const m = s.length;
  const n = t.length;
  if (!m) return n;
  if (!n) return m;
  const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = s[i - 1] === t[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
    }
  }
  return dp[m][n];
}

function findClosestMatch(value, candidates) {
  const clean = String(value || "").trim().toLowerCase();
  if (!clean || !candidates || candidates.length === 0) return null;
  let best = null;
  let bestDist = Infinity;
  for (const cand of candidates) {
    const d = levenshtein(clean, cand);
    if (d < bestDist) {
      bestDist = d;
      best = cand;
    }
  }
  const threshold = Math.max(2, Math.floor(clean.length * 0.45));
  return bestDist <= threshold ? best : null;
}

export function validateSetupDraft(payload, {
  homeDir = os.homedir(),
  workspaceRoot = null,
  skillRoot = BUILTIN_SKILL_ROOT,
  installedAgents = null,
  localSkills = null
} = {}) {
  const errors = [];
  const warnings = [];
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return {
      valid: false,
      errors: [{ severity: "error", code: "ERR_INVALID_DRAFT", message: "草稿内容必须是 JSON 对象。" }],
      warnings: []
    };
  }

  const scope = payload.scope || "global";
  const effWorkspace = payload.workspace_root || workspaceRoot || null;
  if (scope !== "global" && scope !== "workspace") {
    errors.push({ severity: "error", code: "ERR_INVALID_SCOPE", field: "scope", value: scope, message: `保存范围 "${scope}" 无效，应为 "global" 或 "workspace"。` });
  } else if (scope === "workspace") {
    if (!effWorkspace) {
      errors.push({ severity: "error", code: "ERR_MISSING_WORKSPACE", field: "workspace_root", message: "选择当前项目范围时必须提供有效工作区路径。" });
    } else {
      try {
        assertProjectWriteNotGlobal({ homeDir, workspaceRoot: effWorkspace });
        if (!fs.statSync(effWorkspace, { throwIfNoEntry: false })?.isDirectory()) {
          errors.push({ severity: "error", code: "ERR_WORKSPACE_NOT_FOUND", field: "workspace_root", value: effWorkspace, message: `工作区目录不存在："${effWorkspace}"。` });
        }
      } catch (err) {
        errors.push({ severity: "error", code: err.code || "ERR_INVALID_SCOPE", field: "workspace_root", message: err.message });
      }
    }
  }

  const installedIds = Array.isArray(installedAgents)
    ? installedAgents.map((a) => (typeof a === "string" ? a : a.id)).filter(Boolean)
    : null;
  const installedSet = installedIds ? new Set(installedIds) : null;
  const officialIds = Object.keys(AGENT_CAPABILITIES);
  const agentSuggestPool = installedIds && installedIds.length > 0 ? Array.from(new Set([...installedIds, ...officialIds])) : officialIds;

  const localSkillSet = new Set(
    Array.isArray(localSkills)
      ? localSkills
      : Object.keys(scanLocalSkillCandidates(homeDir, effWorkspace))
  );
  const localSkillPool = Array.from(localSkillSet);

  const packsObj = payload.packs && typeof payload.packs === "object" ? payload.packs : {};
  const availablePackIds = new Set(listBuiltinPacks({ skillRoot }).map((p) => p.pack_id));
  const selectedPacks = [];

  for (const [packId, packDraft] of Object.entries(packsObj)) {
    if (!availablePackIds.has(packId)) {
      errors.push({ severity: "error", code: "ERR_UNKNOWN_PACK", pack_id: packId, message: `未知蜂群策略 "${packId}"。` });
      continue;
    }
    if (!packDraft || typeof packDraft !== "object" || !packDraft.configure) continue;
    selectedPacks.push(packId);
    const pack = loadBuiltinPack(packId, { skillRoot });
    const rolesArr = Array.isArray(packDraft.roles) ? packDraft.roles : [];
    let enabledRoleCount = 0;

    for (const r of rolesArr) {
      const roleName = String(r?.role || "").trim();
      if (!roleName) continue;
      const enabled = r.enabled !== false;
      if (enabled) enabledRoleCount++;

      // Skills check
      const skills = Array.isArray(r.default_skills) ? r.default_skills : [];
      for (const rawSkill of skills) {
        const sk = String(rawSkill || "").trim();
        if (!sk) continue;
        try {
          validateSkillName(sk);
        } catch (err) {
          errors.push({ severity: "error", code: err.code || "ERR_INVALID_SKILL", pack_id: packId, role: roleName, field: "default_skills", value: sk, message: `[${packId}/${roleName}] 技能名 "${sk}" 格式非法。` });
          continue;
        }
        if (roleName === "secretary" && !SECRETARY_ALLOWED_SKILLS.has(sk)) {
          errors.push({ severity: "error", code: "ERR_SECRETARY_FORBIDDEN_SKILL", pack_id: packId, role: roleName, field: "default_skills", value: sk, message: `[${packId}/secretary] 秘书只允许绑定 orca-team / orca-team-setup，不允许绑定 "${sk}"。` });
        } else if (localSkillPool.length > 0 && !localSkillSet.has(sk)) {
          const suggestion = findClosestMatch(sk, localSkillPool);
          warnings.push({
            severity: "warning",
            code: "WARN_SKILL_NOT_FOUND_LOCALLY",
            pack_id: packId,
            role: roleName,
            field: "default_skills",
            value: sk,
            suggestion,
            message: `[${packId}/${roleName}] 技能 "${sk}" 未在本机目录发现${suggestion ? `（是否应为 "${suggestion}"？）` : "，请确认拼写或先安装该技能"}。`
          });
        }
      }

      const cands = Array.isArray(r.candidates) ? r.candidates : [];
      if (enabled && cands.length === 0) {
        errors.push({ severity: "error", code: "ERR_MISSING_CANDIDATE", pack_id: packId, role: roleName, message: `[${packId}/${roleName}] 已启用的岗位至少需要 1 个主角色配置。` });
        continue;
      }

      cands.forEach((c, idx) => {
        const tierLabel = (pack.roles[roleName]?.primary_deputy_mode || ["pm", "reviewer", "grill"].includes(roleName))
          ? (idx === 0 ? `${roleName}(主)` : `${roleName}(副)`)
          : roleName;
        const agent = String(c?.agent || "").trim();
        const model = c?.model ? String(c.model).trim() : null;
        const effort = c?.effort ? String(c.effort).trim() : null;
        const rawSurface = c?.surface ?? null;

        if (!agent) {
          if (enabled) {
            errors.push({ severity: "error", code: "ERR_MISSING_AGENT", pack_id: packId, role: roleName, tier: idx === 0 ? "primary" : "deputy", field: "agent", message: `[${packId}/${tierLabel}] Agent 不能为空。` });
          }
          return;
        }

        if (!Object.hasOwn(AGENT_CAPABILITIES, agent)) {
          const suggestion = findClosestMatch(agent, agentSuggestPool);
          errors.push({
            severity: "error",
            code: "ERR_UNKNOWN_AGENT",
            pack_id: packId,
            role: roleName,
            tier: idx === 0 ? "primary" : "deputy",
            field: "agent",
            value: agent,
            suggestion,
            message: `[${packId}/${tierLabel}] Agent "${agent}" 不在官方支持列表中${suggestion ? `，是否拼写错误，应为 "${suggestion}"？` : "。"}`
          });
          return;
        }

        if (installedSet && !installedSet.has(agent)) {
          warnings.push({
            severity: "warning",
            code: "WARN_AGENT_NOT_INSTALLED",
            pack_id: packId,
            role: roleName,
            tier: idx === 0 ? "primary" : "deputy",
            field: "agent",
            value: agent,
            message: `[${packId}/${tierLabel}] Agent "${agent}" 当前未在本机 Orca 已装列表中，开窗前请确认已安装。`
          });
        }

        let normalizedSurface = null;
        try {
          normalizedSurface = normalizeSurface(rawSurface);
        } catch (err) {
          errors.push({ severity: "error", code: err.code || "ERR_INVALID_SURFACE", pack_id: packId, role: roleName, field: "surface", value: rawSurface, message: `[${packId}/${tierLabel}] 载体 "${rawSurface}" 无效（仅支持 auto/chat/terminal）。` });
        }

        try {
          validateLaunchPreferences({
            agent,
            surface: normalizedSurface,
            model: model || undefined,
            effort: effort || undefined
          });
        } catch (err) {
          errors.push({
            severity: "error",
            code: err.code || "ERR_INVALID_LAUNCH_PREFS",
            pack_id: packId,
            role: roleName,
            tier: idx === 0 ? "primary" : "deputy",
            field: err.code === "ERR_UNSUPPORTED_EFFORT" ? "effort" : "model",
            value: { agent, model, effort, surface: normalizedSurface },
            message: `[${packId}/${tierLabel}] ${err.message}`
          });
        }
      });
    }

    if (enabledRoleCount === 0) {
      errors.push({ severity: "error", code: "ERR_EMPTY_PACK_ROLES", pack_id: packId, message: `[${packId}] 至少需要保留一个启用的岗位。` });
    }
  }

  if (selectedPacks.length === 0) {
    errors.push({ severity: "error", code: "ERR_NO_PACK_SELECTED", field: "packs", message: "未勾选任何要配置的蜂群策略；至少勾选一个策略（如 default 或 mattpocock）。" });
  }

  const activePack = String(payload.active_pack || "").trim();
  if (!activePack) {
    errors.push({ severity: "error", code: "ERR_MISSING_ACTIVE_PACK", field: "active_pack", message: "必须指定默认激活的蜂群策略（active_pack）。" });
  } else if (!availablePackIds.has(activePack)) {
    errors.push({ severity: "error", code: "ERR_UNKNOWN_PACK", field: "active_pack", value: activePack, message: `默认激活策略 "${activePack}" 不存在。` });
  } else {
    const existingConfigured = new Set(
      inspectAllPacks({ homeDir, workspaceRoot: scope === "workspace" ? effWorkspace : null, skillRoot })
        .filter((p) => p.configured)
        .map((p) => p.pack_id)
    );
    if (!selectedPacks.includes(activePack) && !existingConfigured.has(activePack)) {
      errors.push({
        severity: "error",
        code: "ERR_PACK_NOT_CONFIGURED",
        field: "active_pack",
        value: activePack,
        message: `默认激活策略 "${activePack}" 既不在本次勾选配置中，也尚未在磁盘独立配置；请先勾选配置该策略。`
      });
    }
  }

  return {
    valid: errors.length === 0,
    selected_packs: selectedPacks,
    errors,
    warnings
  };
}

async function buildInitialUiState({
  homeDir,
  workspaceRoot,
  skillRoot,
  orcaClient,
  requestedPack = null,
  draftFile = null,
  seedDraftPath = null,
  expiresAt = null
}) {
  const index = resolveConfiguredActivePack({ homeDir, workspaceRoot });
  const inspected = inspectAllPacks({ homeDir, workspaceRoot, skillRoot, resolvedIndex: index });
  const inspectedMap = new Map(inspected.map((p) => [p.pack_id, p]));
  const builtinPacks = listBuiltinPacks({ skillRoot });

  let installedAgents = null;
  const packForms = [];
  for (const meta of builtinPacks) {
    const form = await setupForm({
      skillRoot,
      homeDir,
      workspaceRoot,
      orcaClient: installedAgents === null ? orcaClient : null,
      packId: meta.pack_id
    });
    if (installedAgents === null && form.installed_agents) {
      installedAgents = form.installed_agents;
    }
    const info = inspectedMap.get(meta.pack_id);
    const anyConfigured = inspected.some((x) => x.configured);
    const configureSelected = Boolean(
      info?.configured ||
      (requestedPack && requestedPack === meta.pack_id) ||
      (!anyConfigured && !requestedPack && meta.pack_id === "default")
    );
    packForms.push({
      pack_id: meta.pack_id,
      title: meta.title,
      description: meta.description,
      configured: Boolean(info?.configured),
      configured_scopes: info?.configured_scopes || [],
      configure_selected: configureSelected,
      fresh_worker_per_task: Boolean(form.fresh_worker_per_task),
      roles: form.roles
    });
  }

  // Optionally overlay a prior draft when re-opening for correction
  let initialScope = "global";
  let activePack = requestedPack || index.active_pack || "default";
  if (seedDraftPath && fs.existsSync(seedDraftPath)) {
    const prior = readJsonIfExists(seedDraftPath, null);
    const priorPayload = prior?.payload || prior;
    if (priorPayload && typeof priorPayload === "object") {
      if (priorPayload.scope === "global" || priorPayload.scope === "workspace") initialScope = priorPayload.scope;
      if (priorPayload.active_pack) activePack = priorPayload.active_pack;
      for (const pf of packForms) {
        const dp = priorPayload.packs?.[pf.pack_id];
        if (!dp || typeof dp !== "object") continue;
        pf.configure_selected = Boolean(dp.configure);
        if (typeof dp.fresh_worker_per_task === "boolean") pf.fresh_worker_per_task = dp.fresh_worker_per_task;
        if (Array.isArray(dp.roles)) {
          const byRole = new Map(dp.roles.map((r) => [r.role, r]));
          pf.roles = pf.roles.map((r) => {
            const dr = byRole.get(r.role);
            if (!dr) return r;
            return {
              ...r,
              enabled: dr.enabled !== false,
              default_active: Boolean(dr.default_active),
              default_skills: Array.isArray(dr.default_skills) ? [...dr.default_skills] : r.default_skills,
              candidates: Array.isArray(dr.candidates) && dr.candidates.length > 0 ? dr.candidates : r.candidates
            };
          });
        }
      }
    }
  }

  const workspaceAllowed = Boolean(workspaceRoot && !isSameDir(homeDir, workspaceRoot));
  const localSkills = Object.keys(scanLocalSkillCandidates(homeDir, workspaceRoot)).sort();
  return {
    initial_scope: initialScope === "workspace" && workspaceAllowed ? "workspace" : "global",
    workspace_root: workspaceAllowed ? workspaceRoot : null,
    storage_dirs: {
      global: getGlobalConfigDir(homeDir),
      workspace: workspaceAllowed ? getProjectConfigDir(workspaceRoot) : null
    },
    active_pack: activePack,
    initial_tab: requestedPack || activePack || "default",
    installed_agents: installedAgents,
    known_agents: AGENT_CAPABILITIES,
    local_skills: localSkills,
    packs: packForms,
    draft_file: draftFile,
    expires_at: expiresAt
  };
}

function readRequestJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        req.destroy();
        reject(new OrcaTeamError("ERR_PAYLOAD_TOO_LARGE", "Request body exceeds 1 MiB limit."));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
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

export async function openSetupUrl({ url, noOpen = false, platform = process.platform, spawnFn = spawn } = {}) {
  if (noOpen) return { opened_via: "manual_url", tab_page_id: null };

  // Open in the user's system default browser (Edge/Chrome/Safari/etc.) so interactive
  // controls work reliably without Orca embedded webview quirks.
  try {
    let cmd;
    let args;
    if (platform === "darwin") {
      cmd = "open";
      args = [url];
    } else if (platform === "win32") {
      cmd = "cmd";
      args = ["/c", "start", "", url];
    } else {
      cmd = "xdg-open";
      args = [url];
    }
    const child = spawnFn(cmd, args, { detached: true, stdio: "ignore" });
    const spawned = await new Promise((resolve) => {
      let settled = false;
      const done = (ok) => {
        if (settled) return;
        settled = true;
        resolve(ok);
      };
      if (child && typeof child.once === "function") {
        child.once("error", () => done(false));
        child.once("spawn", () => done(true));
        setTimeout(() => done(true), 120).unref();
      } else {
        done(true);
      }
    });
    if (!spawned) return { opened_via: "manual_url", tab_page_id: null };
    if (child && typeof child.unref === "function") child.unref();
    return { opened_via: "system_browser", tab_page_id: null };
  } catch {
    return { opened_via: "manual_url", tab_page_id: null };
  }
}

export async function runSetupUiServer({
  homeDir = os.homedir(),
  workspaceRoot = null,
  skillRoot = BUILTIN_SKILL_ROOT,
  orcaClient = null,
  worktree = null,
  packId = null,
  seedDraftPath = null,
  sessionId = null,
  timeoutSec = DEFAULT_TIMEOUT_SEC,
  noOpen = false,
  onReady = null
} = {}) {
  const sid = sessionId ? validateSafeId(sessionId, "session_id") : `ui_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
  const token = crypto.randomBytes(24).toString("hex");
  const tokenSha256 = crypto.createHash("sha256").update(token, "utf8").digest("hex");
  const draftsDir = getSetupDraftsDir(homeDir);
  fs.mkdirSync(draftsDir, { recursive: true, mode: 0o700 });
  const draftFile = getDraftFilePath(homeDir, sid);
  const serverMetaFile = getServerMetaPath(homeDir, sid);
  const ttlMs = Math.max(5, Number(timeoutSec) || DEFAULT_TIMEOUT_SEC) * 1000;
  const startedAt = new Date();
  const expiresAt = new Date(startedAt.getTime() + ttlMs).toISOString();

  const safeSeed = seedDraftPath ? ensurePathInsideDrafts(homeDir, seedDraftPath) : null;
  const initialState = await buildInitialUiState({
    homeDir,
    workspaceRoot,
    skillRoot,
    orcaClient,
    requestedPack: packId,
    draftFile,
    seedDraftPath: safeSeed,
    expiresAt
  });

  const html = renderSetupUiHtml({ token });
  let boundPort = 0;
  let closing = false;
  let finalOutcome = { status: "timeout", draft_file: draftFile, session_id: sid };

  let resolveDone;
  const donePromise = new Promise((resolve) => {
    resolveDone = resolve;
  });

  const server = http.createServer(async (req, res) => {
    const sendJson = (status, body) => {
      res.writeHead(status, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store"
      });
      res.end(JSON.stringify(body));
    };

    try {
      if (!isAllowedLoopbackHost(req.headers.host, boundPort)) {
        return sendJson(403, { ok: false, error: { code: "ERR_FORBIDDEN_HOST", message: "Host header rejected." } });
      }
      const reqUrl = new URL(req.url || "/", `http://127.0.0.1:${boundPort}`);
      const origin = req.headers.origin;
      if (req.method !== "GET" && origin && origin !== `http://127.0.0.1:${boundPort}` && origin !== `http://localhost:${boundPort}`) {
        return sendJson(403, { ok: false, error: { code: "ERR_FORBIDDEN_ORIGIN", message: "Cross-origin POST rejected." } });
      }

      if (req.method === "GET" && reqUrl.pathname === "/") {
        if (!safeTokenMatch(reqUrl.searchParams.get("token"), token)) {
          res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("Forbidden: invalid or missing session token.");
          return;
        }
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'"
        });
        res.end(html);
        return;
      }

      if (!safeTokenMatch(req.headers["x-orca-setup-token"], token)) {
        return sendJson(403, { ok: false, error: { code: "ERR_INVALID_TOKEN", message: "Missing or invalid X-Orca-Setup-Token." } });
      }

      if (req.method === "GET" && reqUrl.pathname === "/api/state") {
        return sendJson(200, { ok: true, ...initialState });
      }

      if (req.method === "GET" && reqUrl.pathname === "/api/models") {
        const agentId = String(reqUrl.searchParams.get("agent") || "").trim();
        if (!agentId) {
          return sendJson(400, { ok: false, error: { code: "ERR_MISSING_AGENT", message: "Missing agent parameter." } });
        }
        if (!orcaClient || typeof orcaClient.agentModels !== "function") {
          return sendJson(200, { ok: true, agent: agentId, models: [], warning: "Orca CLI 不可用，无法在线查询模型。" });
        }
        const mRes = await orcaClient.agentModels(agentId, { worktree }, { allowErrorEnvelope: true });
        if (mRes?.ok !== true) {
          return sendJson(200, { ok: true, agent: agentId, models: [], warning: mRes?.error?.message || "查询模型失败" });
        }
        const models = (mRes.result?.models || [])
          .map((m) => (typeof m === "string" ? m : m?.id))
          .filter(Boolean);
        return sendJson(200, { ok: true, agent: agentId, models });
      }

      if (req.method === "POST" && reqUrl.pathname === "/api/validate") {
        const body = await readRequestJson(req);
        const validation = validateSetupDraft(body, {
          homeDir,
          workspaceRoot,
          skillRoot,
          installedAgents: initialState.installed_agents,
          localSkills: initialState.local_skills
        });
        return sendJson(200, { ok: true, validation });
      }

      if (req.method === "POST" && reqUrl.pathname === "/api/submit") {
        const body = await readRequestJson(req);
        const validation = validateSetupDraft(body, {
          homeDir,
          workspaceRoot,
          skillRoot,
          installedAgents: initialState.installed_agents,
          localSkills: initialState.local_skills
        });
        const record = {
          schema_version: 1,
          session_id: sid,
          status: "submitted",
          submitted_at: new Date().toISOString(),
          draft_file: draftFile,
          payload: body,
          validation
        };
        atomicWriteJson(draftFile, record);
        finalOutcome = { status: "submitted", session_id: sid, draft_file: draftFile, validation };
        sendJson(200, { ok: true, draft_file: draftFile, validation });
        shutdownSoon(finalOutcome);
        return;
      }

      if (req.method === "POST" && reqUrl.pathname === "/api/cancel") {
        finalOutcome = { status: "cancelled", session_id: sid, draft_file: draftFile };
        sendJson(200, { ok: true, status: "cancelled" });
        shutdownSoon(finalOutcome);
        return;
      }

      return sendJson(404, { ok: false, error: { code: "ERR_NOT_FOUND", message: "Not found." } });
    } catch (err) {
      return sendJson(err.code === "ERR_PAYLOAD_TOO_LARGE" ? 413 : 400, {
        ok: false,
        error: { code: err.code || "ERR_SETUP_UI", message: err.message }
      });
    }
  });

  let timer = null;
  function cleanupServerMeta() {
    try { fs.rmSync(serverMetaFile, { force: true }); } catch { /* ignore */ }
  }
  function shutdownNow(outcome) {
    if (closing) return;
    closing = true;
    if (timer) clearTimeout(timer);
    cleanupServerMeta();
    server.close(() => resolveDone(outcome));
    if (typeof server.closeAllConnections === "function") {
      setTimeout(() => { try { server.closeAllConnections(); } catch { /* ignore */ } }, 150).unref();
    }
  }
  function shutdownSoon(outcome) {
    setTimeout(() => shutdownNow(outcome), 120).unref();
  }

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      boundPort = server.address().port;
      resolve();
    });
  });

  const url = `http://127.0.0.1:${boundPort}/?token=${token}`;
  atomicWriteJson(serverMetaFile, {
    schema_version: 1,
    session_id: sid,
    pid: process.pid,
    port: boundPort,
    token_sha256: tokenSha256,
    draft_file: draftFile,
    workspace_root: workspaceRoot || null,
    started_at: startedAt.toISOString(),
    expires_at: expiresAt
  });

  const onSignal = () => shutdownNow({ status: "stopped", session_id: sid, draft_file: draftFile });
  process.once("SIGTERM", onSignal);
  process.once("SIGINT", onSignal);

  timer = setTimeout(() => {
    shutdownNow({ status: "timeout", session_id: sid, draft_file: draftFile });
  }, ttlMs);
  timer.unref();

  const opened = await openSetupUrl({ url, orcaClient, worktree, noOpen });
  const readyInfo = {
    session_id: sid,
    url,
    port: boundPort,
    pid: process.pid,
    draft_file: draftFile,
    server_meta_file: serverMetaFile,
    opened_via: opened.opened_via,
    tab_page_id: opened.tab_page_id,
    timeout_seconds: Math.round(ttlMs / 1000),
    expires_at: expiresAt
  };
  if (typeof onReady === "function") {
    onReady(readyInfo);
  }

  const outcome = await donePromise;
  process.removeListener("SIGTERM", onSignal);
  process.removeListener("SIGINT", onSignal);
  return { ...readyInfo, ...outcome };
}

export async function launchSetupUiBackground({
  cliScriptPath,
  homeDir = os.homedir(),
  workspaceRoot = null,
  orcaClient = null,
  worktree = null,
  packId = null,
  seedDraftPath = null,
  timeoutSec = DEFAULT_TIMEOUT_SEC,
  noOpen = false
} = {}) {
  const args = [cliScriptPath, "setup", "ui", "--foreground", "--no-open", "--handshake-stdout"];
  if (workspaceRoot) args.push("--workspace", workspaceRoot);
  if (packId) args.push("--pack", packId);
  if (seedDraftPath) args.push("--draft", seedDraftPath);
  if (timeoutSec) args.push("--timeout-sec", String(timeoutSec));

  const childEnv = { ...process.env, HOME: homeDir };
  if (process.platform === "win32") childEnv.USERPROFILE = homeDir;
  const child = spawn(process.execPath, args, {
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
    env: childEnv
  });

  const ready = await new Promise((resolve, reject) => {
    let stdoutBuf = "";
    let stderrBuf = "";
    const bootTimer = setTimeout(() => {
      try { child.kill("SIGTERM"); } catch { /* ignore */ }
      reject(new OrcaTeamError("ERR_SETUP_UI_START_TIMEOUT", `Timed out waiting for temporary setup UI server to bind port. ${stderrBuf}`));
    }, 8000);

    child.stdout.on("data", (chunk) => {
      stdoutBuf += chunk.toString("utf8");
      const lines = stdoutBuf.split(/\r?\n/);
      for (const line of lines) {
        if (line.startsWith("ORCA_SETUP_UI_READY ")) {
          clearTimeout(bootTimer);
          try {
            const info = JSON.parse(line.slice("ORCA_SETUP_UI_READY ".length));
            resolve(info);
          } catch (err) {
            reject(new OrcaTeamError("ERR_SETUP_UI_HANDSHAKE", `Invalid UI handshake: ${err.message}`));
          }
          return;
        }
      }
    });
    child.stderr.on("data", (chunk) => { stderrBuf += chunk.toString("utf8"); });
    child.once("error", (err) => { clearTimeout(bootTimer); reject(err); });
    child.once("exit", (code) => {
      clearTimeout(bootTimer);
      reject(new OrcaTeamError("ERR_SETUP_UI_EXITED", `Temporary setup UI server exited early (code ${code}): ${stderrBuf.trim() || stdoutBuf.trim()}`));
    });
  });

  // Disconnect pipes and let the temporary child run independently until submit/cancel/timeout
  child.stdout.destroy();
  child.stderr.destroy();
  child.unref();

  const opened = await openSetupUrl({ url: ready.url, orcaClient, worktree, noOpen });
  return {
    ...ready,
    opened_via: opened.opened_via,
    tab_page_id: opened.tab_page_id,
    next_step: `请在浏览器完成修改并点击「暂存草稿并关闭服务」，随后回到会话回复；再由 Agent 运行 setup ui-draft --draft "${ready.draft_file}" --json 检验草稿并正式落盘到 .agents/orca-team/。`
  };
}

function stopTrackedServerFile(metaPath) {
  const meta = readJsonIfExists(metaPath, null);
  let killed = false;
  if (meta && Number.isSafeInteger(meta.pid) && meta.pid > 1 && meta.pid !== process.pid) {
    if (defaultIsPidAlive(meta.pid)) {
      try {
        process.kill(meta.pid, "SIGTERM");
        killed = true;
      } catch {
        // already dead or EPERM
      }
    }
  }
  try { fs.rmSync(metaPath, { force: true }); } catch { /* ignore */ }
  return { session_id: meta?.session_id || null, pid: meta?.pid || null, killed };
}

export function setupUiStop({ homeDir = os.homedir(), sessionId = null, draftPath = null, cleanDraft = false } = {}) {
  const draftsDir = getSetupDraftsDir(homeDir);
  const stopped = [];
  const cleanedDrafts = [];

  if (fs.existsSync(draftsDir)) {
    if (sessionId) {
      const metaPath = getServerMetaPath(homeDir, sessionId);
      if (fs.existsSync(metaPath)) stopped.push(stopTrackedServerFile(metaPath));
    } else {
      for (const name of fs.readdirSync(draftsDir)) {
        if (name.startsWith("server_") && name.endsWith(".json")) {
          stopped.push(stopTrackedServerFile(path.join(draftsDir, name)));
        }
      }
    }
  }

  if (cleanDraft) {
    if (draftPath) {
      const safe = ensurePathInsideDrafts(homeDir, draftPath);
      if (fs.existsSync(safe)) {
        fs.rmSync(safe, { force: true });
        cleanedDrafts.push(safe);
      }
    } else if (sessionId) {
      const safe = getDraftFilePath(homeDir, sessionId);
      if (fs.existsSync(safe)) {
        fs.rmSync(safe, { force: true });
        cleanedDrafts.push(safe);
      }
    } else if (fs.existsSync(draftsDir)) {
      for (const name of fs.readdirSync(draftsDir)) {
        if (name.startsWith("draft_") && name.endsWith(".json")) {
          const full = path.join(draftsDir, name);
          fs.rmSync(full, { force: true });
          cleanedDrafts.push(full);
        }
      }
    }
  }

  // Clean up empty .setup-drafts directory if no files remain
  if (fs.existsSync(draftsDir) && fs.readdirSync(draftsDir).length === 0) {
    try { fs.rmdirSync(draftsDir); } catch { /* ignore */ }
  }

  return { stopped_servers: stopped, cleaned_drafts: cleanedDrafts };
}

export async function setupUiInspectDraft({
  homeDir = os.homedir(),
  workspaceRoot = null,
  draftPath = null,
  skillRoot = BUILTIN_SKILL_ROOT,
  orcaClient = null
} = {}) {
  const draftsDir = getSetupDraftsDir(homeDir);
  let targetFile = null;
  if (draftPath) {
    targetFile = ensurePathInsideDrafts(homeDir, draftPath);
  } else if (fs.existsSync(draftsDir)) {
    const drafts = fs.readdirSync(draftsDir)
      .filter((n) => n.startsWith("draft_") && n.endsWith(".json"))
      .map((n) => {
        const full = path.join(draftsDir, n);
        return { full, mtime: fs.statSync(full).mtimeMs };
      })
      .sort((a, b) => b.mtime - a.mtime);
    if (drafts.length > 0) targetFile = drafts[0].full;
  }

  if (!targetFile || !fs.existsSync(targetFile)) {
    throw new OrcaTeamError(
      "ERR_DRAFT_NOT_FOUND",
      "未找到已暂存的配置草稿；请确认用户在浏览器中点击了「暂存草稿并关闭服务」，或提供 --draft 路径。",
      { draftsDir, draftPath }
    );
  }

  const record = readJsonIfExists(targetFile, null);
  if (!record || typeof record !== "object") {
    throw new OrcaTeamError("ERR_INVALID_DRAFT", `草稿文件损坏：${targetFile}`, { draftFile: targetFile });
  }

  // Ensure the associated temporary server (if still running) is stopped cleanly
  let serverStopped = false;
  if (record.session_id) {
    const metaPath = getServerMetaPath(homeDir, record.session_id);
    if (fs.existsSync(metaPath)) {
      const st = stopTrackedServerFile(metaPath);
      serverStopped = Boolean(st.killed);
    }
  }

  let installedAgents = null;
  if (orcaClient && typeof orcaClient.agentInstalled === "function") {
    try {
      const res = await orcaClient.agentInstalled({ allowErrorEnvelope: true });
      if (res?.ok === true) installedAgents = res.result?.agents || [];
    } catch {
      installedAgents = null;
    }
  }

  const payload = record.payload || record;
  const effWs = payload.workspace_root || workspaceRoot || null;
  const validation = validateSetupDraft(payload, {
    homeDir,
    workspaceRoot: effWs,
    skillRoot,
    installedAgents
  });

  const normalizedPacks = {};
  for (const packId of validation.selected_packs || []) {
    const packDraft = payload.packs?.[packId];
    if (!packDraft || !packDraft.configure) continue;
    const rolesOut = {};
    for (const r of packDraft.roles || []) {
      const cands = Array.isArray(r.candidates) ? r.candidates : [];
      const candMap = {};
      const usedIds = new Set();
      const orderedIds = [];
      cands.forEach((c, idx) => {
        let cid = String(c.candidate_id || "").trim() || (idx === 0 ? (String(c.agent || "").trim() || "primary") : `deputy_${idx}`);
        while (usedIds.has(cid)) cid = `${cid}_${idx + 1}`;
        usedIds.add(cid);
        orderedIds.push(cid);
        const entry = {
          enabled: c.enabled !== false,
          agent: String(c.agent || "").trim()
        };
        if (c.model) entry.model = String(c.model).trim();
        else entry.model = null;
        if (c.effort) entry.effort = String(c.effort).trim();
        else entry.effort = null;
        if (c.surface) entry.surface = c.surface;
        else entry.surface = null;
        candMap[cid] = entry;
      });
      const roleObj = {
        enabled: r.enabled !== false,
        default_active: Boolean(r.default_active),
        default_candidate: orderedIds[0] || null,
        default_skills: Array.isArray(r.default_skills) ? Array.from(new Set(r.default_skills.map((s) => String(s).trim()).filter(Boolean))) : [],
        candidates: candMap
      };
      if (r.role === "reviewer" && orderedIds.length > 0) {
        roleObj.default_review = {
          lead: orderedIds[0],
          participants: orderedIds
        };
      }
      rolesOut[r.role] = roleObj;
    }
    normalizedPacks[packId] = {
      fresh_worker_per_task: Boolean(packDraft.fresh_worker_per_task),
      roles: rolesOut
    };
  }

  return {
    draft_file: targetFile,
    session_id: record.session_id || null,
    status: record.status || "submitted",
    submitted_at: record.submitted_at || null,
    server_stopped: serverStopped,
    valid: validation.valid,
    selected_packs: validation.selected_packs,
    errors: validation.errors,
    warnings: validation.warnings,
    draft: payload,
    normalized_packs: normalizedPacks
  };
}
