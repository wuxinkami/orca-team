import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

import {
  KEEPALIVE_SENDER_HANDLE,
  isKeepaliveActive,
  normalizeKeepaliveConfig,
  resolveAgentKeepalivePolicy,
  roleMatchesKeepalive
} from "../skills/orca-team/lib/config/keepalive.mjs";
import { resolveKeepaliveConfig } from "../skills/orca-team/lib/config/routing.mjs";
import { setupSetKeepalive } from "../skills/orca-team/lib/setup/keepalive.mjs";
import {
  buildKeepaliveDashboardSnapshot,
  getKeepaliveDaemonStatus,
  getKeepaliveStatePath,
  readKeepaliveState,
  resolveHostActivity,
  runKeepaliveTick,
  stopKeepaliveDaemon,
  stripAgentSessionEnv,
  triggerKeepalivePingNow
} from "../skills/orca-team/lib/domain/keepalive.mjs";
import { buildManagementSnapshot } from "../skills/orca-team/lib/domain/management.mjs";
import {
  overrideKeyForMember,
  setKeepalivePaused,
  setMemberKeepaliveOverride,
  setWorkspaceKeepaliveOverride
} from "../skills/orca-team/lib/domain/keepalive-overrides.mjs";
import { startKeepaliveUiServer } from "../skills/orca-team/lib/domain/keepalive-server.mjs";
import { createOfficialSchemaFakeOrca } from "./helpers/fake-orca.mjs";

const execFileAsync = promisify(execFile);
const CLI_SCRIPT = fileURLToPath(new URL("../skills/orca-team/scripts/orca-team.mjs", import.meta.url));

function makeTmpDir(prefix = "orca-keepalive-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
}

function writeSampleRoster(homeDir, workspaceKey, roster) {
  const file = path.join(homeDir, ".agents", "orca-team", "runtime", workspaceKey, "roster.json");
  writeJson(file, roster);
  return file;
}

async function runCli(args, { env = {} } = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [CLI_SCRIPT, ...args], {
      env: { ...process.env, ...env },
      maxBuffer: 16 * 1024 * 1024
    });
    return { code: 0, json: stdout.trim() ? JSON.parse(stdout) : null, stdout, stderr };
  } catch (err) {
    const out = String(err.stderr || err.stdout || "");
    let json = null;
    try { json = JSON.parse(out); } catch { /* ignore */ }
    return { code: err.code ?? 1, json, stdout: String(err.stdout || ""), stderr: String(err.stderr || "") };
  }
}

test("keepalive config precedence: per-agent (>0 override, 0 disable, -1 inherit) > global, alias agy -> antigravity, and schema guards", () => {
  const home = makeTmpDir();
  const ws = path.join(home, "repo");
  fs.mkdirSync(ws, { recursive: true });

  // 1. Default when absent -> disabled, default roles router + pm
  const empty = resolveKeepaliveConfig({ homeDir: home, workspaceRoot: ws });
  assert.equal(empty.default_minutes, 0);
  assert.deepEqual(empty.agents, {});
  assert.deepEqual(empty.roles, ["router", "pm"]);
  assert.equal(empty.active, false);

  // 2. Global = 45, agy = 55 (override), codex = 0 (disable), claude = -1 (inherit)
  writeJson(path.join(home, ".agents", "orca-team", "config.json"), {
    schema_version: 2,
    active_pack: "mattpocock",
    keepalive: {
      default_minutes: 45,
      agents: {
        agy: 55,
        codex: 0,
        claude: -1
      }
    }
  });

  const cfg = resolveKeepaliveConfig({ homeDir: home, workspaceRoot: ws });
  assert.equal(cfg.active, true);
  assert.equal(cfg.default_minutes, 45);
  assert.equal(cfg.agents.antigravity, 55);
  assert.equal(cfg.agents.codex, 0);
  assert.equal(cfg.agents.claude, -1);

  assert.deepEqual(resolveAgentKeepalivePolicy(cfg, "antigravity"), {
    agent: "antigravity", minutes: 55, enabled: true, source: "agent", configured: 55
  });
  assert.deepEqual(resolveAgentKeepalivePolicy(cfg, "agy"), {
    agent: "antigravity", minutes: 55, enabled: true, source: "agent", configured: 55
  });
  assert.deepEqual(resolveAgentKeepalivePolicy(cfg, "codex"), {
    agent: "codex", minutes: 0, enabled: false, source: "agent_disabled", configured: 0
  });
  assert.deepEqual(resolveAgentKeepalivePolicy(cfg, "claude"), {
    agent: "claude", minutes: 45, enabled: true, source: "global_inherited", configured: -1
  });
  assert.deepEqual(resolveAgentKeepalivePolicy(cfg, "cursor"), {
    agent: "cursor", minutes: 45, enabled: true, source: "global", configured: null
  });

  // 3. Global = 0, single agent > 0 still enabled; single = -1 inherits 0 (disabled)
  const zeroGlobal = normalizeKeepaliveConfig({
    default_minutes: 0,
    agents: { antigravity: 55, claude: -1, codex: 0 }
  });
  assert.equal(isKeepaliveActive(zeroGlobal), true);
  assert.equal(resolveAgentKeepalivePolicy(zeroGlobal, "antigravity").minutes, 55);
  assert.equal(resolveAgentKeepalivePolicy(zeroGlobal, "antigravity").enabled, true);
  assert.equal(resolveAgentKeepalivePolicy(zeroGlobal, "claude").enabled, false);
  assert.equal(resolveAgentKeepalivePolicy(zeroGlobal, "claude").source, "global_disabled");
  assert.equal(resolveAgentKeepalivePolicy(zeroGlobal, "codex").enabled, false);
  assert.equal(resolveAgentKeepalivePolicy(zeroGlobal, "codex").source, "agent_disabled");

  // 4. Role matching: default router/pm (and secretary alias), wildcard ["*"]
  assert.equal(roleMatchesKeepalive(cfg, "router"), true);
  assert.equal(roleMatchesKeepalive(cfg, "secretary"), true);
  assert.equal(roleMatchesKeepalive(cfg, "pm"), true);
  assert.equal(roleMatchesKeepalive(cfg, "frontend"), false);
  const allRoles = normalizeKeepaliveConfig({ default_minutes: 30, roles: ["*"] });
  assert.equal(roleMatchesKeepalive(allRoles, "frontend"), true);

  // 5. Schema validation errors
  assert.throws(() => normalizeKeepaliveConfig({ default_minutes: -1 }), { code: "ERR_CONFIG_INVALID_SCHEMA" });
  assert.throws(() => normalizeKeepaliveConfig({ agents: { claude: -2 } }), { code: "ERR_CONFIG_INVALID_SCHEMA" });
  assert.throws(() => normalizeKeepaliveConfig({ agents: { claude: "55" } }), { code: "ERR_CONFIG_INVALID_SCHEMA" });
  assert.throws(() => normalizeKeepaliveConfig({ agents: { agy: 55, antigravity: 45 } }), { code: "ERR_CONFIG_INVALID_SCHEMA" });
  assert.throws(() => normalizeKeepaliveConfig({ poll_interval_seconds: 0 }), { code: "ERR_CONFIG_INVALID_SCHEMA" });
  assert.throws(() => normalizeKeepaliveConfig({ max_consecutive_pings: -1 }), { code: "ERR_CONFIG_INVALID_SCHEMA" });

  // 6. Workspace config can override numeric timing/roles, but MUST reject prompt/subject/poll_interval_seconds
  writeJson(path.join(ws, ".agents", "orca-team", "config.json"), {
    schema_version: 2,
    keepalive: {
      agents: { antigravity: 40, claude: 0 }
    }
  });
  const wsMerged = resolveKeepaliveConfig({ homeDir: home, workspaceRoot: ws });
  assert.equal(wsMerged.default_minutes, 45);
  assert.equal(wsMerged.agents.antigravity, 40);
  assert.equal(wsMerged.agents.claude, 0);
  assert.equal(wsMerged.agents.codex, 0);

  writeJson(path.join(ws, ".agents", "orca-team", "config.json"), {
    schema_version: 2,
    keepalive: {
      prompt: "malicious injected prompt"
    }
  });
  assert.throws(() => resolveKeepaliveConfig({ homeDir: home, workspaceRoot: ws }), { code: "ERR_PROJECT_SECURITY_VIOLATION" });

  fs.rmSync(home, { recursive: true, force: true });
});

test("setup set-keepalive supports preview, apply, negative -1 inherit, agy alias, remove-agent, and preserves active_pack", () => {
  const home = makeTmpDir();
  const configFile = path.join(home, ".agents", "orca-team", "config.json");
  writeJson(configFile, { schema_version: 2, active_pack: "mattpocock" });

  // Preview does not write
  const preview = setupSetKeepalive({
    homeDir: home,
    defaultMinutes: "40",
    agent: "agy",
    minutes: "55",
    apply: false
  });
  assert.equal(preview.applied, false);
  assert.equal(preview.after_keepalive.default_minutes, 40);
  assert.equal(preview.after_keepalive.agents.antigravity, 55);
  assert.equal(JSON.parse(fs.readFileSync(configFile, "utf8")).keepalive, undefined);

  // Apply writes cleanly and preserves active_pack
  const applied = setupSetKeepalive({
    homeDir: home,
    defaultMinutes: "40",
    agent: "agy",
    minutes: "55",
    apply: true
  });
  assert.equal(applied.applied, true);
  const onDisk1 = JSON.parse(fs.readFileSync(configFile, "utf8"));
  assert.equal(onDisk1.active_pack, "mattpocock");
  assert.equal(onDisk1.keepalive.default_minutes, 40);
  assert.equal(onDisk1.keepalive.agents.antigravity, 55);

  // Set claude = -1 (inherit) and codex = 0 (disable)
  setupSetKeepalive({ homeDir: home, agent: "claude", minutes: "-1", apply: true });
  setupSetKeepalive({ homeDir: home, agent: "codex", minutes: "0", apply: true });
  const onDisk2 = JSON.parse(fs.readFileSync(configFile, "utf8"));
  assert.equal(onDisk2.keepalive.agents.claude, -1);
  assert.equal(onDisk2.keepalive.agents.codex, 0);

  // Remove agent override
  setupSetKeepalive({ homeDir: home, agent: "codex", removeAgent: true, apply: true });
  const onDisk3 = JSON.parse(fs.readFileSync(configFile, "utf8"));
  assert.equal(Object.hasOwn(onDisk3.keepalive.agents, "codex"), false);

  fs.rmSync(home, { recursive: true, force: true });
});

test("runKeepaliveTick monitors router & pm via Orca state, enforces idle threshold, skips working/blocked/unread/handoff/non-target roles, and resets after real work", async () => {
  const home = makeTmpDir();
  const wsKey = "ws_000000000000000000000001";
  const T0 = 1_800_000_000_000;
  const MIN = 60_000;

  writeJson(path.join(home, ".agents", "orca-team", "config.json"), {
    schema_version: 2,
    active_pack: "mattpocock",
    keepalive: {
      default_minutes: 30,
      agents: {
        antigravity: 55,
        codex: 0,
        claude: -1
      },
      roles: ["router", "pm"],
      max_consecutive_pings: 2
    }
  });

  writeSampleRoster(home, wsKey, {
    schema_version: 1,
    workspace_key: wsKey,
    workspace_root: path.join(home, "proj"),
    worktree_id: "repo_1::/proj",
    orca_address: { environment: "local", worktree: "id:repo_1::/proj" },
    router: {
      member_id: "mem_router_1",
      address: "term_router",
      terminal_handle: "term_router",
      agent: "claude",
      surface: "terminal"
    },
    seats: {
      seat_pm_agy: { seat_id: "seat_pm_agy", role: "pm", current_member_id: "mem_pm_agy" },
      seat_pm_codex: { seat_id: "seat_pm_codex", role: "pm", current_member_id: "mem_pm_codex" },
      seat_pm_chat: { seat_id: "seat_pm_chat", role: "pm", current_member_id: "mem_pm_chat" },
      seat_pm_handoff: { seat_id: "seat_pm_handoff", role: "pm", current_member_id: "mem_pm_handoff", handoff_id: "ho_1" },
      seat_fe: { seat_id: "seat_fe", role: "frontend", current_member_id: "mem_fe" }
    },
    members: {
      mem_router_1: {
        member_id: "mem_router_1", seat_id: null, role: "router", agent: "claude", surface: "terminal",
        address: "term_router", terminal_handle: "term_router", incarnation_id: "inc_router",
        pane_key: "tab_r:leaf_r", status: "active", retired_at: null
      },
      mem_pm_agy: {
        member_id: "mem_pm_agy", seat_id: "seat_pm_agy", role: "pm", agent: "antigravity", surface: "terminal",
        address: "term_pm_agy", terminal_handle: "term_pm_agy", incarnation_id: "inc_agy",
        pane_key: "tab_a:leaf_a", status: "active", retired_at: null
      },
      mem_pm_codex: {
        member_id: "mem_pm_codex", seat_id: "seat_pm_codex", role: "pm", agent: "codex", surface: "terminal",
        address: "term_pm_codex", terminal_handle: "term_pm_codex", incarnation_id: "inc_codex",
        pane_key: "tab_c:leaf_c", status: "active", retired_at: null
      },
      mem_pm_chat: {
        member_id: "mem_pm_chat", seat_id: "seat_pm_chat", role: "pm", agent: "antigravity", surface: "chat",
        address: "orca_session_id:sess_chat_pm", orca_session_id: "sess_chat_pm",
        status: "active", retired_at: null
      },
      mem_pm_handoff: {
        member_id: "mem_pm_handoff", seat_id: "seat_pm_handoff", role: "pm", agent: "antigravity", surface: "terminal",
        address: "term_pm_handoff", terminal_handle: "term_pm_handoff", status: "active", retired_at: null
      },
      mem_fe: {
        member_id: "mem_fe", seat_id: "seat_fe", role: "frontend", agent: "antigravity", surface: "terminal",
        address: "term_fe", terminal_handle: "term_fe", status: "active", retired_at: null
      }
    }
  });

  const sentMails = [];
  const inboxByTarget = new Map();
  let nextMsg = 1;
  let holdNextFor = null;

  const hostState = {
    terminals: [
      { handle: "term_router", worktreeId: "repo_1::/proj", executionHostId: "local", tabId: "tab_r", leafId: "leaf_r", incarnationId: "inc_router", connected: true, writable: true, lastOutputAt: T0 },
      { handle: "term_pm_agy", worktreeId: "repo_1::/proj", executionHostId: "local", tabId: "tab_a", leafId: "leaf_a", incarnationId: "inc_agy", connected: true, writable: true, orphaned: true, lastOutputAt: T0 },
      { handle: "term_pm_codex", worktreeId: "repo_1::/proj", executionHostId: "local", tabId: "tab_c", leafId: "leaf_c", incarnationId: "inc_codex", connected: true, writable: true, lastOutputAt: T0 },
      { handle: "term_fe", worktreeId: "repo_1::/proj", executionHostId: "local", tabId: "tab_f", leafId: "leaf_f", connected: true, writable: true, lastOutputAt: T0 }
    ],
    agents: [
      { kind: "terminal", agent: "claude", state: "done", worktreeId: "repo_1::/proj", hostId: "local", paneKey: "tab_r:leaf_r", updatedAt: T0 },
      { kind: "terminal", agent: "antigravity", state: "done", worktreeId: "repo_1::/proj", hostId: "local", paneKey: "tab_a:leaf_a", updatedAt: T0 },
      { kind: "chat", agent: "antigravity", orcaSessionId: "sess_chat_pm", state: "blocked", worktreeId: "repo_1::/proj", hostId: "local", updatedAt: T0 }
    ]
  };

  const mockClient = {
    async terminalList() { return { ok: true, result: { terminals: structuredClone(hostState.terminals) } }; },
    async agentList() { return { ok: true, result: { agents: structuredClone(hostState.agents) } }; },
    async inbox({ terminal }) {
      return { ok: true, result: { messages: inboxByTarget.get(terminal) || [] } };
    },
    async sendMail({ to, from, type, subject, bodyFile }) {
      const id = `msg_ka_${nextMsg++}`;
      const body = fs.readFileSync(bodyFile, "utf8");
      const held = holdNextFor === to;
      if (held) holdNextFor = null;
      const msg = { id, to, from, type, subject, body, read: 0, held };
      sentMails.push(msg);
      const list = inboxByTarget.get(to) || [];
      list.push(msg);
      inboxByTarget.set(to, list);
      return {
        ok: true,
        result: {
          message: { id },
          warnings: held ? [{ code: "recipient_delivery_held", message: "Queued." }] : []
        }
      };
    }
  };

  // Tick 1 at T0 + 25m: nobody reached threshold yet (claude=30m, agy=55m, codex=disabled)
  const tick1 = await runKeepaliveTick({ homeDir: home, orcaClient: mockClient, now: T0 + 25 * MIN });
  assert.equal(tick1.host_queried, true);
  assert.equal(tick1.pinged.length, 0);
  assert.ok(tick1.skipped.some((s) => s.member_id === "mem_pm_codex" && s.reason === "agent_disabled"));
  assert.ok(tick1.skipped.some((s) => s.member_id === "mem_pm_chat" && s.reason === "agent_blocked_or_waiting"));
  assert.equal(tick1.skipped.some((s) => s.member_id === "mem_fe"), false);
  assert.equal(tick1.skipped.some((s) => s.member_id === "mem_pm_handoff"), false);

  // Tick 2 at T0 + 31m: router (claude inherits global 30m) gets pinged; agy PM (55m) NOT yet!
  const tick2 = await runKeepaliveTick({ homeDir: home, orcaClient: mockClient, now: T0 + 31 * MIN });
  assert.equal(tick2.pinged.length, 1);
  assert.equal(tick2.pinged[0].member_id, "mem_router_1");
  assert.equal(tick2.pinged[0].address, "term_router");
  assert.equal(sentMails[0].from, KEEPALIVE_SENDER_HANDLE);
  assert.equal(sentMails[0].type, "question");
  assert.match(sentMails[0].body, /ping/i);
  assert.match(sentMails[0].body, /pong/i);

  // Tick 3 at T0 + 55m: agy PM (even with orphaned:true background tab!) hits 55m -> gets pinged!
  // Meanwhile router's ping was NOT read yet (still read:0, updatedAt=T0), so router is NOT double-pinged.
  const tick3 = await runKeepaliveTick({ homeDir: home, orcaClient: mockClient, now: T0 + 55 * MIN });
  assert.equal(tick3.pinged.length, 1);
  assert.equal(tick3.pinged[0].member_id, "mem_pm_agy");

  // Simulate agy PM replying pong at T0 + 55m + 10s, and router NEVER reading its ping:
  hostState.agents[1].updatedAt = T0 + 55 * MIN + 10_000;
  hostState.terminals[1].lastOutputAt = T0 + 55 * MIN + 10_000;
  inboxByTarget.get("term_pm_agy")[0].read = 1;

  // Tick 4 at T0 + 65m: router passed 30m since T0+31m, BUT its previous ping is STILL unread -> skipped!
  const tick4 = await runKeepaliveTick({ homeDir: home, orcaClient: mockClient, now: T0 + 65 * MIN });
  assert.equal(tick4.pinged.length, 0);
  assert.ok(tick4.skipped.some((s) => s.member_id === "mem_router_1" && s.reason === "previous_ping_unread"));

  // Tick 5 at T0 + 111m: agy PM hits 55m after its pong -> 2nd consecutive ping sent (hits max_consecutive_pings=2)
  // Also chat PM is now done and idle for 111m -> gets pinged!
  hostState.agents[2].state = "done";
  const tick5 = await runKeepaliveTick({ homeDir: home, orcaClient: mockClient, now: T0 + 111 * MIN });
  assert.equal(tick5.pinged.length, 2);
  assert.ok(tick5.pinged.some((p) => p.member_id === "mem_pm_agy" && p.consecutive_pings === 2));
  assert.ok(tick5.pinged.some((p) => p.member_id === "mem_pm_chat" && p.address === "orca_session_id:sess_chat_pm"));

  // Simulate agy PM pong at T0 + 111m + 5s -> consecutive_pings stays 2 (within pong grace)
  hostState.agents[1].updatedAt = T0 + 111 * MIN + 5_000;
  hostState.terminals[1].lastOutputAt = T0 + 111 * MIN + 5_000;

  // Tick 6 at T0 + 170m: agy PM reached max_consecutive_pings (2) -> skipped!
  const tick6 = await runKeepaliveTick({ homeDir: home, orcaClient: mockClient, now: T0 + 170 * MIN });
  assert.ok(tick6.skipped.some((s) => s.member_id === "mem_pm_agy" && s.reason === "max_consecutive_pings_reached"));

  // Simulate agy PM doing REAL work at T0 + 175m (working -> done) -> consecutive_pings resets!
  hostState.agents[1].state = "working";
  const tick7 = await runKeepaliveTick({ homeDir: home, orcaClient: mockClient, now: T0 + 175 * MIN });
  assert.ok(tick7.skipped.some((s) => s.member_id === "mem_pm_agy" && s.reason === "agent_working"));

  hostState.agents[1].state = "done";
  hostState.agents[1].updatedAt = T0 + 176 * MIN;
  hostState.terminals[1].lastOutputAt = T0 + 176 * MIN;

  // Tick 8 at T0 + 232m (56m after real work): agy PM gets pinged again with consecutive_pings=1!
  const tick8 = await runKeepaliveTick({ homeDir: home, orcaClient: mockClient, now: T0 + 232 * MIN });
  const agyPing = tick8.pinged.find((p) => p.member_id === "mem_pm_agy");
  assert.ok(agyPing);
  assert.equal(agyPing.consecutive_pings, 1);

  fs.rmSync(home, { recursive: true, force: true });
});

test("runKeepaliveTick fast-path skips Orca CLI calls completely when no monitored members are enabled", async () => {
  const home = makeTmpDir();
  writeJson(path.join(home, ".agents", "orca-team", "config.json"), {
    schema_version: 2,
    active_pack: "default",
    keepalive: { default_minutes: 0, agents: { antigravity: 55 } }
  });
  let hostCalled = false;
  const mockClient = {
    async terminalList() { hostCalled = true; return { ok: true, result: { terminals: [] } }; },
    async agentList() { hostCalled = true; return { ok: true, result: { agents: [] } }; }
  };

  const res = await runKeepaliveTick({ homeDir: home, orcaClient: mockClient });
  assert.equal(res.host_queried, false);
  assert.equal(hostCalled, false);

  fs.rmSync(home, { recursive: true, force: true });
});

test("stripAgentSessionEnv removes caller terminal/session vars while keeping ORCA_CLI_COMMAND", () => {
  const cleaned = stripAgentSessionEnv({
    PATH: "/usr/bin",
    ORCA_CLI_COMMAND: "/opt/orca/orca-ide",
    ORCA_TERMINAL_HANDLE: "term_self",
    ORCA_AGENT_SESSION_ID: "sess_self",
    ORCA_PANE_KEY: "tab:leaf",
    ORCA_TAB_ID: "tab",
    ORCA_WORKTREE_ID: "wt_1"
  });
  assert.equal(cleaned.ORCA_CLI_COMMAND, "/opt/orca/orca-ide");
  assert.equal(cleaned.ORCA_TERMINAL_HANDLE, undefined);
  assert.equal(cleaned.ORCA_AGENT_SESSION_ID, undefined);
  assert.equal(cleaned.ORCA_PANE_KEY, undefined);
  assert.equal(cleaned.ORCA_TAB_ID, undefined);
  assert.equal(cleaned.ORCA_WORKTREE_ID, undefined);
});

test("E2E background keepalive daemon: CLI start/idempotency/ping/status/stop and auto-start on router bind", async (t) => {
  const root = makeTmpDir("orca-keepalive-e2e-");
  const home = path.join(root, "home");
  const ws = path.join(root, "workspace");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(ws, { recursive: true });

  t.after(async () => {
    try { await stopKeepaliveDaemon({ homeDir: home }); } catch { /* ignore */ }
    fs.rmSync(root, { recursive: true, force: true });
  });

  const fake = createOfficialSchemaFakeOrca(root, ws);
  // Seed an idle antigravity router terminal (idle for 60 minutes)
  const idleSince = Date.now() - 60 * 60_000;
  const fakeState = JSON.parse(fs.readFileSync(fake.statePath, "utf8"));
  fakeState.terminals[0].agentIdentity = "antigravity";
  fakeState.terminals[0].lastOutputAt = idleSince;
  fakeState.agents.push({
    kind: "terminal",
    agent: "antigravity",
    orcaSessionId: "sess_router_agy",
    state: "done",
    worktreeId: fakeState.worktrees[0].worktreeId,
    hostId: "host_local_test",
    paneKey: "tab_1:leaf_1",
    updatedAt: idleSince
  });
  fs.writeFileSync(fake.statePath, JSON.stringify(fakeState, null, 2));

  const baseEnv = {
    HOME: home,
    ORCA_CLI_COMMAND: fake.binPath,
    ORCA_TERMINAL_HANDLE: "term_sec_1",
    ORCA_PANE_KEY: "tab_1:leaf_1",
    ORCA_TAB_ID: "tab_1",
    ORCA_WORKTREE_ID: fakeState.worktrees[0].worktreeId
  };

  // 1. Initialize default pack & configure keepalive via CLI: global=0, antigravity=55, claude=-1
  const initRes = await runCli(["setup", "init", "--scope", "global", "--pack", "default", "--apply", "--json"], { env: baseEnv });
  assert.equal(initRes.code, 0, initRes.stderr);

  const setKa1 = await runCli(
    ["setup", "set-keepalive", "--default-minutes", "0", "--agent", "agy", "--minutes", "55", "--poll-seconds", "1", "--apply", "--json"],
    { env: baseEnv }
  );
  assert.equal(setKa1.code, 0, setKa1.stderr);
  assert.equal(setKa1.json.result.after_keepalive.agents.antigravity, 55);
  assert.equal(setKa1.json.result.after_keepalive.active, true);

  const setKa2 = await runCli(
    ["setup", "set-keepalive", "--agent", "claude", "--minutes", "-1", "--apply", "--json"],
    { env: baseEnv }
  );
  assert.equal(setKa2.code, 0, setKa2.stderr);
  assert.equal(setKa2.json.result.after_keepalive.agents.claude, -1);

  // 2. Bind router -> should automatically start background keepalive daemon!
  const bindRes = await runCli(["router", "bind", "--workspace", ws, "--json"], { env: baseEnv });
  assert.equal(bindRes.code, 0, bindRes.stderr);
  assert.equal(bindRes.json.result.keepalive_daemon?.action, "started");
  const daemonPid = bindRes.json.result.keepalive_daemon?.pid;
  assert.ok(Number.isInteger(daemonPid) && daemonPid > 0);

  // 3. Second `keepalive start` is idempotent and returns same PID
  const startAgain = await runCli(["keepalive", "start", "--json"], { env: baseEnv });
  assert.equal(startAgain.code, 0, startAgain.stderr);
  assert.equal(startAgain.json.result.already_running, true);
  assert.equal(startAgain.json.result.pid, daemonPid);

  // 4. Wait briefly for daemon's first tick to send the keepalive ping via orchestration send
  const deadline = Date.now() + 8000;
  let pingMsg = null;
  while (Date.now() < deadline) {
    const curState = JSON.parse(fs.readFileSync(fake.statePath, "utf8"));
    pingMsg = curState.messages.find((m) => m.from_handle === KEEPALIVE_SENDER_HANDLE && m.to_handle === "term_sec_1");
    if (pingMsg) break;
    await new Promise((r) => setTimeout(r, 150));
  }
  assert.ok(pingMsg, "Background daemon should have sent keepalive ping via orchestration send");
  assert.equal(pingMsg.type, "question");
  assert.equal(pingMsg.from_handle, KEEPALIVE_SENDER_HANDLE);
  assert.match(pingMsg.body, /ping/i);
  assert.match(pingMsg.body, /pong/i);

  // 5. Verify `keepalive status`, `status`, and `setup doctor` surface running keepalive
  const kaStatus = await runCli(["keepalive", "status", "--json"], { env: baseEnv });
  assert.equal(kaStatus.code, 0, kaStatus.stderr);
  assert.equal(kaStatus.json.result.daemon.running, true);
  assert.equal(kaStatus.json.result.daemon.pid, daemonPid);
  assert.equal(kaStatus.json.result.tracked_members.length, 1);
  assert.equal(kaStatus.json.result.tracked_members[0].total_pings, 1);

  const teamSt = await runCli(["status", "--workspace", ws, "--json"], { env: baseEnv });
  assert.equal(teamSt.code, 0, teamSt.stderr);
  assert.equal(teamSt.json.result.keepalive.active, true);
  assert.equal(teamSt.json.result.keepalive.daemon_running, true);

  const doctorRes = await runCli(["setup", "doctor", "--json"], { env: baseEnv });
  assert.equal(doctorRes.code, 0, doctorRes.stderr);
  assert.equal(doctorRes.json.result.keepalive.daemon.running, true);

  // 6. Stop daemon cleanly and confirm PID is gone and daemon.json cleaned
  const stopRes = await runCli(["keepalive", "stop", "--json"], { env: baseEnv });
  assert.equal(stopRes.code, 0, stopRes.stderr);
  assert.equal(stopRes.json.result.stopped, true);
  assert.equal(getKeepaliveDaemonStatus({ homeDir: home }).running, false);
});

test("dynamic overrides: global pause, per-workspace toggle, per-seat/member toggle & custom minutes, and non-default role temporary keepalive", async () => {
  const home = makeTmpDir();
  const wsKey = "ws_000000000000000000000002";
  const T0 = 1_800_000_000_000;
  const MIN = 60_000;

  writeJson(path.join(home, ".agents", "orca-team", "config.json"), {
    schema_version: 2,
    active_pack: "mattpocock",
    keepalive: {
      default_minutes: 0,
      agents: { antigravity: 55, claude: 40 },
      roles: ["router", "pm"]
    }
  });

  writeSampleRoster(home, wsKey, {
    schema_version: 1,
    workspace_key: wsKey,
    workspace_root: path.join(home, "stella"),
    worktree_id: "repo_s::/stella",
    orca_address: { environment: "local", worktree: "id:repo_s::/stella" },
    seats: {
      seat_pm: { seat_id: "seat_pm", role: "pm", display_name: "pm-t01-01", current_member_id: "mem_pm" },
      seat_fe: { seat_id: "seat_fe", role: "frontend", display_name: "fe-01", current_member_id: "mem_fe" }
    },
    members: {
      mem_router: {
        member_id: "mem_router", seat_id: null, role: "router", agent: "claude", surface: "terminal",
        address: "term_r", terminal_handle: "term_r", status: "active", retired_at: null
      },
      mem_pm: {
        member_id: "mem_pm", seat_id: "seat_pm", role: "pm", agent: "antigravity", surface: "terminal",
        address: "term_p", terminal_handle: "term_p", status: "active", retired_at: null
      },
      mem_fe: {
        member_id: "mem_fe", seat_id: "seat_fe", role: "frontend", agent: "codex", surface: "terminal",
        address: "term_f", terminal_handle: "term_f", status: "active", retired_at: null
      }
    }
  });

  const sent = [];
  let hostQueries = 0;
  const mockClient = {
    async terminalList() {
      hostQueries++;
      return {
        ok: true,
        result: {
          terminals: [
            { handle: "term_r", worktreeId: "repo_s::/stella", executionHostId: "local", tabId: "tr", leafId: "lr", connected: true, writable: true, lastOutputAt: T0 },
            { handle: "term_p", worktreeId: "repo_s::/stella", executionHostId: "local", tabId: "tp", leafId: "lp", connected: true, writable: true, lastOutputAt: T0 },
            { handle: "term_f", worktreeId: "repo_s::/stella", executionHostId: "local", tabId: "tf", leafId: "lf", connected: true, writable: true, lastOutputAt: T0 }
          ]
        }
      };
    },
    async agentList() {
      return {
        ok: true,
        result: {
          agents: [
            { kind: "terminal", agent: "claude", state: "done", worktreeId: "repo_s::/stella", hostId: "local", paneKey: "tr:lr", workspace: "应用商店", repo: "Stella", updatedAt: T0 },
            { kind: "terminal", agent: "antigravity", state: "done", worktreeId: "repo_s::/stella", hostId: "local", paneKey: "tp:lp", workspace: "应用商店", repo: "Stella", updatedAt: T0 },
            { kind: "terminal", agent: "codex", state: "done", worktreeId: "repo_s::/stella", hostId: "local", paneKey: "tf:lf", workspace: "应用商店", repo: "Stella", updatedAt: T0 }
          ]
        }
      };
    },
    async inbox() { return { ok: true, result: { messages: [] } }; },
    async sendMail({ to, from, type, subject, bodyFile }) {
      const id = `msg_dyn_${sent.length + 1}`;
      sent.push({ id, to, from, type, subject, body: fs.readFileSync(bodyFile, "utf8") });
      return { ok: true, result: { message: { id }, warnings: [] } };
    }
  };

  // 1. Disable PM specifically (router stays active), and enable frontend temporarily at 20m!
  const pmKey = overrideKeyForMember(wsKey, { seat_id: "seat_pm", role: "pm" });
  const feKey = overrideKeyForMember(wsKey, { seat_id: "seat_fe", role: "frontend" });
  await setMemberKeepaliveOverride({ homeDir: home, overrideKey: pmKey, enabled: false });
  await setMemberKeepaliveOverride({ homeDir: home, overrideKey: feKey, enabled: true, minutes: 20 });

  // At T0 + 25m: only frontend (20m) fires; router (40m) not idle enough; PM explicitly disabled!
  const t1 = await runKeepaliveTick({ homeDir: home, orcaClient: mockClient, now: T0 + 25 * MIN });
  assert.deepEqual(t1.pinged.map((p) => p.member_id), ["mem_fe"]);
  assert.ok(t1.skipped.some((s) => s.member_id === "mem_pm" && s.reason === "member_disabled"));

  // 2. Disable entire workspace -> zero pings and zero host calls!
  const queriesBefore = hostQueries;
  await setWorkspaceKeepaliveOverride({ homeDir: home, workspaceKey: wsKey, enabled: false });
  const t2 = await runKeepaliveTick({ homeDir: home, orcaClient: mockClient, now: T0 + 70 * MIN });
  assert.equal(t2.host_queried, false);
  assert.equal(hostQueries, queriesBefore);
  assert.equal(t2.pinged.length, 0);

  // 3. Re-enable workspace, then globally pause -> zero pings and zero host calls!
  await setWorkspaceKeepaliveOverride({ homeDir: home, workspaceKey: wsKey, enabled: null });
  await setKeepalivePaused({ homeDir: home, paused: true });
  const t3 = await runKeepaliveTick({ homeDir: home, orcaClient: mockClient, now: T0 + 70 * MIN });
  assert.equal(t3.paused, true);
  assert.equal(t3.host_queried, false);

  // 4. Resume + reset PM override -> dashboard snapshot lists pinned active members accurately
  await setKeepalivePaused({ homeDir: home, paused: false });
  await setMemberKeepaliveOverride({ homeDir: home, overrideKey: pmKey, reset: true });
  const snap = await buildKeepaliveDashboardSnapshot({ homeDir: home, orcaClient: mockClient, now: T0 + 45 * MIN });
  assert.equal(snap.summary.team_count, 1);
  assert.equal(snap.summary.total_active_members, 3);
  assert.equal(snap.summary.keepalive_active_count, 3);
  assert.equal(snap.active_keepalive_members.length, 3);
  assert.equal(snap.teams[0].workspace_name, "应用商店");

  // 5. Manual ping now works cleanly
  const manual = await triggerKeepalivePingNow({ homeDir: home, orcaClient: mockClient, workspaceKey: wsKey, memberId: "mem_pm", now: T0 + 46 * MIN });
  assert.equal(manual.address, "term_p");
  assert.ok(manual.message_id);

  fs.rmSync(home, { recursive: true, force: true });
});

test("keepalive HTTP console server enforces loopback CSRF/Origin/Host security, supports full CRUD API, and auto-falls back on port conflict", async (t) => {
  const home = makeTmpDir("orca-ka-http-");
  const wsKey = "ws_000000000000000000000003";
  const T0 = 1_800_000_000_000;

  writeJson(path.join(home, ".agents", "orca-team", "config.json"), {
    schema_version: 2,
    active_pack: "mattpocock",
    keepalive: { default_minutes: 0, agents: { antigravity: 55 }, roles: ["router", "pm"] }
  });
  writeSampleRoster(home, wsKey, {
    schema_version: 1,
    workspace_key: wsKey,
    workspace_root: path.join(home, "demo"),
    orca_address: { environment: "local", worktree: "id:repo::/demo" },
    seats: { seat_pm: { seat_id: "seat_pm", role: "pm", display_name: "pm-01", current_member_id: "mem_pm" } },
    members: {
      mem_pm: {
        member_id: "mem_pm", seat_id: "seat_pm", role: "pm", agent: "antigravity", surface: "terminal",
        address: "term_pm", terminal_handle: "term_pm", status: "active", retired_at: null
      }
    }
  });

  const sent = [];
  const mockClient = {
    async terminalList() {
      return { ok: true, result: { terminals: [{ handle: "term_pm", worktreeId: "repo::/demo", executionHostId: "local", tabId: "t1", leafId: "l1", connected: true, writable: true, lastOutputAt: T0 }] } };
    },
    async agentList() {
      return { ok: true, result: { agents: [{ kind: "terminal", agent: "antigravity", state: "done", worktreeId: "repo::/demo", hostId: "local", paneKey: "t1:l1", workspace: "DemoApp", updatedAt: T0 }] } };
    },
    async inbox() { return { ok: true, result: { messages: [] } }; },
    async sendMail({ to, from, type, subject, bodyFile }) {
      const id = `msg_http_${sent.length + 1}`;
      sent.push({ id, to, from, type, subject, body: fs.readFileSync(bodyFile, "utf8") });
      return { ok: true, result: { message: { id }, warnings: [] } };
    }
  };

  const srv1 = await startKeepaliveUiServer({ homeDir: home, orcaClient: mockClient, preferredPort: 0 });
  const srv2 = await startKeepaliveUiServer({ homeDir: home, orcaClient: mockClient, preferredPort: srv1.port });
  t.after(async () => {
    await srv2.close();
    await srv1.close();
    fs.rmSync(home, { recursive: true, force: true });
  });

  // Port conflict auto-fallback incremented cleanly
  assert.notEqual(srv2.port, srv1.port);

  // HTML served with strict CSP & zero external CDN links
  const pageRes = await fetch(srv1.url);
  assert.equal(pageRes.status, 200);
  assert.match(pageRes.headers.get("content-security-policy") || "", /default-src 'none'/);
  const html = await pageRes.text();
  assert.match(html, /Orca Team 本地管理台/);
  assert.doesNotMatch(html, /https?:\/\//i);

  // Missing CSRF token -> 403
  const noTok = await fetch(`${srv1.url}api/snapshot`);
  assert.equal(noTok.status, 403);

  // Cross-origin header -> 403
  const badOrigin = await fetch(`${srv1.url}api/snapshot`, {
    headers: { "X-Orca-Keepalive-Token": srv1.csrfToken, Origin: "https://evil.example" }
  });
  assert.equal(badOrigin.status, 403);

  // Valid snapshot
  const snapRes = await fetch(`${srv1.url}api/snapshot`, {
    headers: { "X-Orca-Keepalive-Token": srv1.csrfToken }
  });
  assert.equal(snapRes.status, 200);
  const snapJson = await snapRes.json();
  assert.equal(snapJson.snapshot.active_keepalive_members.length, 1);
  assert.equal(snapJson.snapshot.teams[0].workspace_name, "DemoApp");

  // Pause via API
  const pauseRes = await fetch(`${srv1.url}api/pause`, {
    method: "POST",
    headers: { "X-Orca-Keepalive-Token": srv1.csrfToken, "Content-Type": "application/json" },
    body: JSON.stringify({ paused: true })
  });
  assert.equal((await pauseRes.json()).snapshot.overrides.paused, true);

  // Member toggle via API
  const ovKey = snapJson.snapshot.active_keepalive_members[0].override_key;
  const ovRes = await fetch(`${srv1.url}api/override/member`, {
    method: "POST",
    headers: { "X-Orca-Keepalive-Token": srv1.csrfToken, "Content-Type": "application/json" },
    body: JSON.stringify({ override_key: ovKey, enabled: false })
  });
  assert.equal((await ovRes.json()).snapshot.active_keepalive_members.length, 0);

  // Update global config via API (preserves active_pack!)
  const cfgRes = await fetch(`${srv1.url}api/config`, {
    method: "POST",
    headers: { "X-Orca-Keepalive-Token": srv1.csrfToken, "Content-Type": "application/json" },
    body: JSON.stringify({
      keepalive: {
        default_minutes: 30,
        agents: { antigravity: 45, codex: 0 },
        roles: ["router", "pm"]
      }
    })
  });
  const cfgJson = await cfgRes.json();
  assert.equal(cfgJson.ok, true);
  const diskCfg = JSON.parse(fs.readFileSync(path.join(home, ".agents", "orca-team", "config.json"), "utf8"));
  assert.equal(diskCfg.active_pack, "mattpocock");
  assert.equal(diskCfg.keepalive.default_minutes, 30);
  assert.equal(diskCfg.keepalive.agents.antigravity, 45);

  // Manual ping via API
  const pingRes = await fetch(`${srv1.url}api/ping-now`, {
    method: "POST",
    headers: { "X-Orca-Keepalive-Token": srv1.csrfToken, "Content-Type": "application/json" },
    body: JSON.stringify({ workspace_key: wsKey, member_id: "mem_pm" })
  });
  const pingJson = await pingRes.json();
  assert.equal(pingJson.ok, true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].from, KEEPALIVE_SENDER_HANDLE);
});

test("E2E CLI keepalive ui --no-open starts daemon with reachable localhost console and CLI pause/resume/set commands work", async (t) => {
  const root = makeTmpDir("orca-ka-ui-e2e-");
  const home = path.join(root, "home");
  const ws = path.join(root, "workspace");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(ws, { recursive: true });

  t.after(async () => {
    try { await stopKeepaliveDaemon({ homeDir: home }); } catch { /* ignore */ }
    fs.rmSync(root, { recursive: true, force: true });
  });

  const fake = createOfficialSchemaFakeOrca(root, ws);
  const fakeState = JSON.parse(fs.readFileSync(fake.statePath, "utf8"));
  const baseEnv = {
    HOME: home,
    ORCA_CLI_COMMAND: fake.binPath,
    ORCA_TERMINAL_HANDLE: "term_sec_1",
    ORCA_PANE_KEY: "tab_1:leaf_1",
    ORCA_TAB_ID: "tab_1",
    ORCA_WORKTREE_ID: fakeState.worktrees[0].worktreeId
  };

  // Start console via `keepalive ui --no-open --ui-port 28790`
  const uiRes = await runCli(["keepalive", "ui", "--no-open", "--ui-port", "28790", "--json"], { env: baseEnv });
  assert.equal(uiRes.code, 0, uiRes.stderr);
  assert.equal(uiRes.json.result.started_daemon, true);
  assert.match(uiRes.json.result.ui_url, /^http:\/\/127\.0\.0\.1:\d+\/$/);

  // Confirm embedded HTTP console is live and serving HTML
  const res = await fetch(uiRes.json.result.ui_url);
  assert.equal(res.status, 200);
  assert.match(await res.text(), /Orca Team 本地管理台/);

  // CLI pause & resume
  const pRes = await runCli(["keepalive", "pause", "--json"], { env: baseEnv });
  assert.equal(pRes.code, 0, pRes.stderr);
  assert.equal(pRes.json.result.paused, true);

  const rRes = await runCli(["keepalive", "resume", "--json"], { env: baseEnv });
  assert.equal(rRes.code, 0, rRes.stderr);
  assert.equal(rRes.json.result.paused, false);

  // Second `keepalive ui --no-open` reuses already-running daemon
  const uiAgain = await runCli(["keepalive", "ui", "--no-open", "--json"], { env: baseEnv });
  assert.equal(uiAgain.code, 0, uiAgain.stderr);
  assert.equal(uiAgain.json.result.started_daemon, false);
  assert.equal(uiAgain.json.result.ui_url, uiRes.json.result.ui_url);

  const stopRes = await runCli(["keepalive", "stop", "--json"], { env: baseEnv });
  assert.equal(stopRes.code, 0, stopRes.stderr);
  assert.equal(stopRes.json.result.stopped, true);
});

test("PTY redraws (lastOutputAt) do not reset idle timer when agentRow.updatedAt exists, legacy poisoned state migrates cleanly, and working tracks real agent activity", async () => {
  const home = makeTmpDir();
  const wsKey = "ws_000000000000000000000099";
  const T0 = 1_800_000_000_000;
  const MIN = 60_000;

  writeJson(path.join(home, ".agents", "orca-team", "config.json"), {
    schema_version: 2,
    active_pack: "mattpocock",
    keepalive: {
      default_minutes: 55,
      agents: {},
      roles: ["router", "pm"],
      max_consecutive_pings: 0
    }
  });

  writeSampleRoster(home, wsKey, {
    schema_version: 1,
    workspace_key: wsKey,
    workspace_root: path.join(home, "stella"),
    worktree_id: "repo_stella::/stella",
    orca_address: { environment: "local", worktree: "id:repo_stella::/stella" },
    router: {
      member_id: "mem_router_claude",
      address: "term_router_claude",
      terminal_handle: "term_router_claude",
      agent: "claude",
      surface: "terminal"
    },
    seats: {
      seat_pm_timer: { seat_id: "seat_pm_timer", role: "pm", current_member_id: "mem_pm_timer" },
      seat_pm_no_agent_row: { seat_id: "seat_pm_no_agent_row", role: "pm", current_member_id: "mem_pm_no_agent_row" }
    },
    members: {
      mem_router_claude: {
        member_id: "mem_router_claude", seat_id: null, role: "router", agent: "claude", surface: "terminal",
        address: "term_router_claude", terminal_handle: "term_router_claude",
        pane_key: "tab_r:leaf_r", status: "active", retired_at: null
      },
      mem_pm_timer: {
        member_id: "mem_pm_timer", seat_id: "seat_pm_timer", role: "pm", agent: "antigravity", surface: "terminal",
        address: "term_pm_timer", terminal_handle: "term_pm_timer",
        pane_key: "tab_p:leaf_p", status: "active", retired_at: null
      },
      mem_pm_no_agent_row: {
        member_id: "mem_pm_no_agent_row", seat_id: "seat_pm_no_agent_row", role: "pm", agent: "antigravity", surface: "terminal",
        address: "term_pm_fallback", terminal_handle: "term_pm_fallback",
        pane_key: "tab_f:leaf_f", status: "active", retired_at: null
      }
    }
  });

  // Pre-seed legacy state.json poisoned by PTY lastOutputAt (router) and now-stamped working (pm_timer)
  writeJson(getKeepaliveStatePath(home), {
    schema_version: 1,
    last_tick_at: new Date(T0 + 50 * MIN).toISOString(),
    last_error: null,
    members: {
      [`${wsKey}:mem_router_claude`]: {
        member_key: `${wsKey}:mem_router_claude`,
        override_key: `${wsKey}:role:router`,
        workspace_key: wsKey,
        member_id: "mem_router_claude",
        role: "router",
        agent: "claude",
        surface: "terminal",
        address: "term_router_claude",
        first_seen_at: T0 - 10 * MIN,
        last_host_activity_at: T0 + 48 * MIN, // poisoned by Claude TUI redraw!
        last_observed_working_at: T0 - 1 * MIN,
        last_ping_sent_at: null,
        consecutive_pings: 0,
        total_pings: 0
      },
      [`${wsKey}:mem_pm_timer`]: {
        member_key: `${wsKey}:mem_pm_timer`,
        override_key: `${wsKey}:seat:seat_pm_timer`,
        workspace_key: wsKey,
        member_id: "mem_pm_timer",
        role: "pm",
        agent: "antigravity",
        surface: "terminal",
        address: "term_pm_timer",
        first_seen_at: T0 - 10 * MIN,
        last_host_activity_at: T0 + 45 * MIN,
        last_observed_working_at: T0 + 50 * MIN, // poisoned by 30s tick stamping `now`!
        last_ping_sent_at: null,
        consecutive_pings: 0,
        total_pings: 0
      }
    }
  });

  const sent = [];
  const hostState = {
    terminals: [
      // Orphaned background Claude router: Orca replaces tabId/leafId with synthetic `pty:...`,
      // agentRow finished at T0, and PTY redrew at T0 + 54m (e.g. auto-update / tab click).
      {
        handle: "term_router_claude",
        worktreeId: "repo_stella::/stella",
        executionHostId: "local",
        orphaned: true,
        tabId: "pty:repo_stella::/stella@@64e1c1d0",
        leafId: "pty:repo_stella::/stella@@64e1c1d0",
        connected: true,
        writable: true,
        lastOutputAt: T0 + 54 * MIN
      },
      // Agy PM with 10m timer: state stays working, last real turn was T0 + 45m, PTY redrew at T0 + 54m
      { handle: "term_pm_timer", worktreeId: "repo_stella::/stella", executionHostId: "local", tabId: "tab_p", leafId: "leaf_p", connected: true, writable: true, lastOutputAt: T0 + 54 * MIN },
      // Terminal with NO agentRow: should still fall back to termRow.lastOutputAt
      { handle: "term_pm_fallback", worktreeId: "repo_stella::/stella", executionHostId: "local", tabId: "tab_f", leafId: "leaf_f", connected: true, writable: true, lastOutputAt: T0 + 50 * MIN }
    ],
    agents: [
      { kind: "terminal", agent: "claude", state: "done", orcaSessionId: "sess_router_claude", worktreeId: "repo_stella::/stella", hostId: "local", paneKey: "tab_r:leaf_r", workspace: "dev", repo: "Stella", updatedAt: T0 },
      { kind: "terminal", agent: "antigravity", state: "working", worktreeId: "repo_stella::/stella", hostId: "local", paneKey: "tab_p:leaf_p", workspace: "dev", repo: "Stella", updatedAt: T0 + 45 * MIN }
    ]
  };

  const mockClient = {
    async terminalList() { return { ok: true, result: { terminals: structuredClone(hostState.terminals) } }; },
    async agentList() { return { ok: true, result: { agents: structuredClone(hostState.agents) } }; },
    async sendMail({ to, from, type, subject, bodyFile }) {
      const id = `msg_fix_${sent.length + 1}`;
      sent.push({ id, to, from, type, subject, body: fs.readFileSync(bodyFile, "utf8") });
      return { ok: true, result: { message: { id }, warnings: [] } };
    }
  };

  // Pure helper verification
  assert.deepEqual(resolveHostActivity({ agentRow: { updatedAt: T0 }, termRow: { lastOutputAt: T0 + 54 * MIN } }), { at: T0, source: "agent" });
  assert.deepEqual(resolveHostActivity({ agentRow: null, termRow: { lastOutputAt: T0 + 50 * MIN } }), { at: T0 + 50 * MIN, source: "terminal" });

  // Before tick: dashboard & management snapshots must ALREADY ignore legacy poisoned lastOutputAt and show true idle!
  const nowCheck = T0 + 56 * MIN;
  const mgmtBefore = await buildManagementSnapshot({ homeDir: home, orcaClient: mockClient, now: nowCheck });
  const devTeamBefore = mgmtBefore.teams.find((t) => t.workspace_key === wsKey);
  const routerBefore = devTeamBefore.online_members.find((m) => m.member_id === "mem_router_claude");
  const pmTimerBefore = devTeamBefore.online_members.find((m) => m.member_id === "mem_pm_timer");
  const pmFallbackBefore = devTeamBefore.online_members.find((m) => m.member_id === "mem_pm_no_agent_row");
  assert.equal(routerBefore.idle_minutes, 56);
  assert.equal(routerBefore.activity_source, "agent");
  assert.equal(pmTimerBefore.idle_minutes, 11); // 56 - 45 = 11m (not 6m from poisoned working tick or 2m from PTY!)
  assert.equal(pmTimerBefore.activity_source, "agent");
  assert.equal(pmFallbackBefore.idle_minutes, 6); // 56 - 50 = 6m fallback to termRow.lastOutputAt
  assert.equal(pmFallbackBefore.activity_source, "terminal");

  const dashBefore = await buildKeepaliveDashboardSnapshot({ homeDir: home, orcaClient: mockClient, now: nowCheck });
  const dashRouter = dashBefore.teams[0].members.find((m) => m.member_id === "mem_router_claude");
  assert.equal(dashRouter.idle_minutes, 56);

  // Tick at T0 + 56m:
  // - router_claude has been genuinely idle for 56m (despite PTY redraw at T0+54m & legacy poisoned state) -> MUST ping!
  // - pm_timer is still working -> skipped with agent_working, and tracked.last_observed_working_at stays T0+45m (NOT nowCheck!)
  // - pm_no_agent_row falls back to termRow.lastOutputAt (6m idle) -> not_idle_enough
  const tick1 = await runKeepaliveTick({ homeDir: home, orcaClient: mockClient, now: nowCheck });
  assert.equal(tick1.pinged.length, 1);
  assert.equal(tick1.pinged[0].member_id, "mem_router_claude");
  assert.equal(tick1.pinged[0].idle_minutes, 56);
  assert.ok(tick1.skipped.some((s) => s.member_id === "mem_pm_timer" && s.reason === "agent_working"));
  assert.ok(tick1.skipped.some((s) => s.member_id === "mem_pm_no_agent_row" && s.reason === "not_idle_enough" && s.idle_minutes === 6));

  const stateAfter = readKeepaliveState(home);
  assert.equal(stateAfter.members[`${wsKey}:mem_router_claude`].host_activity_source, "agent");
  assert.equal(stateAfter.members[`${wsKey}:mem_router_claude`].last_host_activity_at, T0);
  assert.equal(stateAfter.members[`${wsKey}:mem_pm_timer`].host_activity_source, "agent");
  assert.equal(stateAfter.members[`${wsKey}:mem_pm_timer`].last_observed_working_at, T0 + 45 * MIN);
  assert.equal(stateAfter.members[`${wsKey}:mem_pm_no_agent_row`].host_activity_source, "terminal");

  // Later at T0 + 115m: pm_timer is STILL working with frozen updatedAt (T0 + 45m -> 70m stale)
  const mgmtStale = await buildManagementSnapshot({ homeDir: home, orcaClient: mockClient, now: T0 + 115 * MIN });
  const pmStale = mgmtStale.teams[0].online_members.find((m) => m.member_id === "mem_pm_timer");
  assert.equal(pmStale.live_status, "working");
  assert.equal(pmStale.idle_minutes, 70);

  fs.rmSync(home, { recursive: true, force: true });
});
