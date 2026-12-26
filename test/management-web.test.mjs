import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

import {
  WEB_CONSOLE_ACTOR,
  buildManagementSnapshot,
  cleanupGhostTeamAsOperator,
  joinSessionAsOperator,
  leaveLiveMemberAsOperator,
  pruneStaleWorktreeLinksAsOperator,
  reclaimSessionAsOperator,
  retireDeadMembersAsOperator
} from "../skills/orca-team/lib/domain/management.mjs";
import {
  overrideKeyForMember,
  readKeepaliveOverrides,
  setMemberKeepaliveOverride,
  setWorkspaceKeepaliveOverride
} from "../skills/orca-team/lib/domain/keepalive-overrides.mjs";
import { stopKeepaliveDaemon } from "../skills/orca-team/lib/domain/keepalive.mjs";
import { startKeepaliveUiServer } from "../skills/orca-team/lib/domain/keepalive-server.mjs";
import { readRoster } from "../skills/orca-team/lib/runtime/roster-store.mjs";
import { getWorktreeLinksPath, readWorktreeLinks } from "../skills/orca-team/lib/domain/worktrees.mjs";
import { createOfficialSchemaFakeOrca } from "./helpers/fake-orca.mjs";

const execFileAsync = promisify(execFile);
const CLI_SCRIPT = fileURLToPath(new URL("../skills/orca-team/scripts/orca-team.mjs", import.meta.url));

function makeTmpDir(prefix = "orca-mgmt-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
}

function writeRoster(homeDir, workspaceKey, roster) {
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

function createManagementFixture() {
  const home = makeTmpDir();
  const appDir = path.join(home, "workspaces", "app-store");
  const childDir = path.join(home, "workspaces", "t01-966");
  const otherLiveDir = path.join(home, "workspaces", "sandbox-live");
  const otherIdleDir = path.join(home, "workspaces", "sandbox-idle");
  const ghostDir = path.join(home, "workspaces", "go-agent-deleted");
  fs.mkdirSync(appDir, { recursive: true });
  fs.mkdirSync(childDir, { recursive: true });
  fs.mkdirSync(otherLiveDir, { recursive: true });
  fs.mkdirSync(otherIdleDir, { recursive: true });

  const wsActive = "ws_111111111111111111111111";
  const wsGhost = "ws_222222222222222222222222";
  const T0 = 1_800_000_000_000;

  writeJson(path.join(home, ".agents", "orca-team", "config.json"), {
    schema_version: 2,
    active_pack: "default",
    keepalive: {
      default_minutes: 30,
      agents: { antigravity: 55 },
      roles: ["router", "pm"]
    }
  });

  // Active team roster: live router, dead PM (with unfinished forwarded task), live grill in federated child worktree
  writeRoster(home, wsActive, {
    schema_version: 1,
    workspace_key: wsActive,
    workspace_root: appDir,
    worktree_id: `repo_app::${appDir}`,
    orca_address: { environment: "local", worktree: `id:repo_app::${appDir}` },
    active_orchestration: { id: "default", source: "global", sha256: null },
    router: {
      tenure_id: "ten_1",
      member_id: "mem_router_live",
      address: "term_router_live",
      terminal_handle: "term_router_live",
      agent: "claude",
      surface: "terminal"
    },
    managed_worktrees: {
      [`repo_app::${childDir}`]: {
        worktree_id: `repo_app::${childDir}`,
        address_worktree: `id:repo_app::${childDir}`,
        name: "t01-966",
        path: childDir,
        branch: "orca-team/t01-966",
        task_id: "t01",
        status: "active"
      }
    },
    seats: {
      seat_pm_dead: { seat_id: "seat_pm_dead", role: "pm", display_name: "pm-01", task_id: "t01", current_member_id: "mem_pm_dead", worktree_id: `repo_app::${appDir}` },
      seat_be_live: { seat_id: "seat_be_live", role: "backend", display_name: "后端-t01-01", task_id: "t01", current_member_id: "mem_be_live", worktree_id: `repo_app::${childDir}` }
    },
    members: {
      mem_router_live: {
        member_id: "mem_router_live", seat_id: null, managed: false, role: "router", agent: "claude", surface: "terminal",
        address: "term_router_live", terminal_handle: "term_router_live", pane_key: "tab_r:leaf_r", status: "active", retired_at: null
      },
      mem_pm_dead: {
        member_id: "mem_pm_dead", seat_id: "seat_pm_dead", managed: true, gen: 1, role: "pm", agent: "antigravity", surface: "terminal",
        address: "term_pm_old", terminal_handle: "term_pm_old", orca_session_id: "sess_pm_resumed", pane_key: "tab_pm:leaf_pm",
        worktree_id: `repo_app::${appDir}`, status: "active", retired_at: null,
        forwarded_tasks: [{ forward_id: "fwd_1", task_id: "t01", subject: "Finish API spec", status: "delivered" }]
      },
      mem_be_live: {
        member_id: "mem_be_live", seat_id: "seat_be_live", managed: true, gen: 1, role: "backend", agent: "codex", surface: "terminal",
        address: "term_be_child", terminal_handle: "term_be_child", pane_key: "tab_be:leaf_be",
        worktree_id: `repo_app::${childDir}`, worktree_path: childDir, status: "active", retired_at: null
      }
    }
  });

  // Ghost team roster (deleted in Orca + disk) + preserved session log file
  writeRoster(home, wsGhost, {
    schema_version: 1,
    workspace_key: wsGhost,
    workspace_root: ghostDir,
    worktree_id: `repo_app::${ghostDir}`,
    orca_address: { environment: "local", worktree: `id:repo_app::${ghostDir}` },
    router: { tenure_id: "ten_g", member_id: "mem_g_router", address: "term_ghost_r", terminal_handle: "term_ghost_r", agent: "claude", surface: "terminal" },
    seats: { seat_g_pm: { seat_id: "seat_g_pm", role: "pm", display_name: "pm", current_member_id: "mem_g_pm" } },
    members: {
      mem_g_router: { member_id: "mem_g_router", seat_id: null, role: "router", agent: "claude", surface: "terminal", address: "term_ghost_r", terminal_handle: "term_ghost_r", status: "active", retired_at: null },
      mem_g_pm: { member_id: "mem_g_pm", seat_id: "seat_g_pm", role: "pm", agent: "antigravity", surface: "terminal", address: "term_ghost_pm", terminal_handle: "term_ghost_pm", status: "active", retired_at: null }
    }
  });

  const sessionLogFile = path.join(home, ".agents", "orca-team", "session", "2026-12-16-go-agent.md");
  fs.mkdirSync(path.dirname(sessionLogFile), { recursive: true });
  fs.writeFileSync(sessionLogFile, "# Historical Session Log\nMust never be deleted.\n", "utf8");

  // worktree-links.json: 1 live federated link + 1 stale child link + 1 ghost-team link
  writeJson(getWorktreeLinksPath(home), {
    schema_version: 1,
    links: {
      [`repo_app::${childDir}`]: {
        worktree_id: `repo_app::${childDir}`,
        worktree_address: `id:repo_app::${childDir}`,
        worktree_path: childDir,
        home_workspace_key: wsActive,
        task_id: "t01",
        linked_at: new Date(T0).toISOString()
      },
      "repo_app::/deleted/t01-old": {
        worktree_id: "repo_app::/deleted/t01-old",
        worktree_address: "id:repo_app::/deleted/t01-old",
        worktree_path: "/deleted/t01-old",
        home_workspace_key: wsActive,
        task_id: "t00",
        linked_at: new Date(T0).toISOString()
      },
      "repo_app::/deleted/ghost-child": {
        worktree_id: "repo_app::/deleted/ghost-child",
        worktree_address: "id:repo_app::/deleted/ghost-child",
        worktree_path: "/deleted/ghost-child",
        home_workspace_key: wsGhost,
        task_id: "t99",
        linked_at: new Date(T0).toISOString()
      }
    }
  });

  const closedTerminals = [];
  const hostState = {
    worktreePsShouldFail: false,
    installationId: "inst_mgmt_test",
    worktrees: [
      {
        workspaceKind: "git",
        worktreeId: `repo_app::${appDir}`,
        repoId: "repo_app",
        repo: "Stella",
        displayName: "应用商店",
        path: appDir,
        branch: "refs/heads/app-store",
        hostId: "local",
        identity: { key: "wt2:local:app_home" },
        address: { environment: "local", worktree: `id:repo_app::${appDir}` },
        agents: [
          { address: "term_pm_resumed", orcaSessionId: "sess_pm_resumed", conversationName: "Resumed PM Session", state: "done", agentType: "antigravity" }
        ]
      },
      {
        workspaceKind: "git",
        worktreeId: `repo_app::${childDir}`,
        repoId: "repo_app",
        repo: "Stella",
        displayName: "t01-966",
        path: childDir,
        branch: "refs/heads/orca-team/t01-966",
        hostId: "local",
        identity: { key: "wt2:local:app_child" },
        address: { environment: "local", worktree: `id:repo_app::${childDir}` },
        agents: []
      },
      {
        workspaceKind: "git",
        worktreeId: `repo_other::${otherLiveDir}`,
        repoId: "repo_other",
        repo: "Sandbox",
        displayName: "sandbox-live",
        path: otherLiveDir,
        branch: "refs/heads/main",
        hostId: "local",
        identity: { key: "wt2:local:other_live" },
        address: { environment: "local", worktree: `id:repo_other::${otherLiveDir}` },
        agents: []
      },
      {
        workspaceKind: "git",
        worktreeId: `repo_other::${otherIdleDir}`,
        repoId: "repo_other",
        repo: "Sandbox",
        displayName: "sandbox-idle",
        path: otherIdleDir,
        branch: "refs/heads/idle",
        hostId: "local",
        identity: { key: "wt2:local:other_idle" },
        address: { environment: "local", worktree: `id:repo_other::${otherIdleDir}` },
        agents: []
      }
    ],
    terminals: [
      { handle: "term_router_live", worktreeId: `repo_app::${appDir}`, worktreePath: appDir, executionHostId: "local", agentIdentity: "claude", tabId: "tab_r", leafId: "leaf_r", connected: true, writable: true, lastOutputAt: T0 },
      { handle: "term_be_child", worktreeId: `repo_app::${childDir}`, worktreePath: childDir, executionHostId: "local", agentIdentity: "codex", tabId: "tab_be", leafId: "leaf_be", connected: true, writable: true, lastOutputAt: T0 },
      // Resumed antigravity PM session with rotated handle (same orcaSessionId!)
      { handle: "term_pm_resumed", worktreeId: `repo_app::${appDir}`, worktreePath: appDir, executionHostId: "local", agentIdentity: "antigravity", ptyId: "pty_new_pm", incarnationId: "inc_new_pm", tabId: "tab_new", leafId: "leaf_new", connected: true, writable: true, lastOutputAt: T0 },
      // Plain bash shell in appDir (must NOT appear as unmanaged AI session!)
      { handle: "term_plain_shell", worktreeId: `repo_app::${appDir}`, worktreePath: appDir, executionHostId: "local", agentIdentity: null, tabId: "tab_sh", leafId: "leaf_sh", connected: true, writable: true, lastOutputAt: T0 },
      // Live unmanaged AI session in sandbox-live (non-team workspace)
      { handle: "term_sandbox_ai", worktreeId: `repo_other::${otherLiveDir}`, worktreePath: otherLiveDir, executionHostId: "local", agentIdentity: "claude", tabId: "tab_sb", leafId: "leaf_sb", connected: true, writable: true, lastOutputAt: T0 }
    ],
    agents: [
      { kind: "terminal", agent: "claude", state: "done", worktreeId: `repo_app::${appDir}`, hostId: "local", paneKey: "tab_r:leaf_r", updatedAt: T0 },
      { kind: "terminal", agent: "codex", state: "working", worktreeId: `repo_app::${childDir}`, hostId: "local", paneKey: "tab_be:leaf_be", updatedAt: T0 },
      { kind: "terminal", agent: "antigravity", orcaSessionId: "sess_pm_resumed", state: "done", worktreeId: `repo_app::${appDir}`, hostId: "local", paneKey: "tab_new:leaf_new", updatedAt: T0 },
      { kind: "terminal", agent: "claude", state: "done", worktreeId: `repo_other::${otherLiveDir}`, hostId: "local", paneKey: "tab_sb:leaf_sb", updatedAt: T0 }
    ]
  };

  const mockClient = {
    async worktreePs() {
      if (hostState.worktreePsShouldFail) throw new Error("Orca daemon offline");
      return {
        ok: true,
        result: {
          installationId: hostState.installationId,
          totalCount: hostState.worktrees.length,
          truncated: false,
          worktrees: structuredClone(hostState.worktrees)
        }
      };
    },
    async terminalList() {
      return { ok: true, result: { terminals: structuredClone(hostState.terminals) } };
    },
    async agentList() {
      return { ok: true, result: { agents: structuredClone(hostState.agents) } };
    },
    async closeTerminal(handle) {
      closedTerminals.push(handle);
      return { ok: true, result: { close: { handle, ptyKilled: true } } };
    },
    async inbox() { return { ok: true, result: { messages: [] } }; },
    async sendMail({ to, bodyFile }) {
      fs.readFileSync(bodyFile, "utf8");
      return { ok: true, result: { message: { id: `msg_to_${to}` }, warnings: [] } };
    }
  };

  return { home, wsActive, wsGhost, appDir, childDir, sessionLogFile, hostState, mockClient, closedTerminals, T0 };
}

test("buildManagementSnapshot separates active federated teams, zombies, unmanaged sessions, ghost teams, non-team workspaces, and stale links", async () => {
  const fx = createManagementFixture();
  try {
    const snap = await buildManagementSnapshot({ homeDir: fx.home, orcaClient: fx.mockClient, now: fx.T0 + 60_000 });

    assert.equal(snap.host.reachable, true);
    assert.equal(snap.host.worktree_ps_reachable, true);
    assert.equal(snap.summary.active_team_count, 1);
    assert.equal(snap.summary.ghost_team_count, 1);
    assert.equal(snap.summary.online_member_count, 2);
    assert.equal(snap.summary.zombie_member_count, 1);
    assert.equal(snap.summary.unmanaged_session_count, 1);
    assert.equal(snap.summary.other_active_workspace_count, 1);
    assert.equal(snap.summary.other_idle_workspace_count, 1);
    assert.equal(snap.summary.stale_worktree_link_count, 2);

    // Ghost team excluded from active teams & keepalive
    assert.equal(snap.ghost_teams[0].workspace_key, fx.wsGhost);
    assert.equal(snap.ghost_teams[0].stale_member_count, 2);
    assert.ok(snap.active_keepalive_members.every((m) => m.workspace_key === fx.wsActive));

    // Active team aggregates federated child worktree t01-966 and its live backend member
    const team = snap.teams[0];
    assert.equal(team.workspace_name, "应用商店");
    assert.equal(team.repo_name, "Stella");
    assert.equal(team.federated_worktrees.length, 1);
    assert.equal(team.federated_worktrees[0].display_name, "t01-966");
    assert.deepEqual(team.online_members.map((m) => m.member_id).sort(), ["mem_be_live", "mem_router_live"]);
    assert.deepEqual(team.zombie_members.map((m) => m.member_id), ["mem_pm_dead"]);
    assert.equal(team.zombie_members[0].unfinished_tasks_count, 1);

    // Unmanaged session detected (plain shell excluded!) and smart reclaim suggestion matches same orcaSessionId
    assert.equal(team.unmanaged_sessions.length, 1);
    assert.equal(team.unmanaged_sessions[0].address, "term_pm_resumed");
    assert.equal(team.unmanaged_sessions[0].title, "Resumed PM Session");
    assert.equal(team.unmanaged_sessions[0].suggested_reclaim_member_id, "mem_pm_dead");

    // Non-team worktrees separated cleanly (federated child NOT duplicated here)
    assert.deepEqual(snap.other_active_workspaces.map((w) => w.display_name), ["sandbox-live"]);
    assert.deepEqual(snap.other_idle_workspaces.map((w) => w.display_name), ["sandbox-idle"]);

    // Fail-safe: when worktreePs fails, NO team is misclassified as a ghost team!
    fx.hostState.worktreePsShouldFail = true;
    const degraded = await buildManagementSnapshot({ homeDir: fx.home, orcaClient: fx.mockClient, now: fx.T0 + 60_000 });
    assert.equal(degraded.host.worktree_ps_reachable, false);
    assert.equal(degraded.ghost_teams.length, 0);
    assert.equal(degraded.teams.length, 2);
  } finally {
    fs.rmSync(fx.home, { recursive: true, force: true });
  }
});

test("operator reclaim preserves seat_id, task ownership, keepalive override, and protects user-resumed window (business seat + dead router)", async () => {
  const fx = createManagementFixture();
  try {
    // Pin a custom seat keepalive override before reclaim
    const pmSeatOverrideKey = overrideKeyForMember(fx.wsActive, { seat_id: "seat_pm_dead", role: "pm" });
    await setMemberKeepaliveOverride({ homeDir: fx.home, overrideKey: pmSeatOverrideKey, enabled: true, minutes: 42 });

    // 1. Reclaim dead PM seat with resumed terminal `term_pm_resumed`
    const rec = await reclaimSessionAsOperator({
      homeDir: fx.home,
      orcaClient: fx.mockClient,
      workspaceKey: fx.wsActive,
      targetAddress: "term_pm_resumed",
      deadMemberId: "mem_pm_dead"
    });
    assert.equal(rec.reclaimed, true);
    assert.equal(rec.is_router, false);
    assert.equal(rec.member.member_id, "mem_pm_dead");
    assert.equal(rec.member.seat_id, "seat_pm_dead");
    assert.equal(rec.member.address, "term_pm_resumed");
    assert.equal(rec.member.origin, "joined");
    assert.equal(rec.member.last_reclaim_approval_ref, "web-console");
    assert.equal(rec.member.previous_endpoints.length, 1);
    assert.equal(rec.member.previous_endpoints[0].address, "term_pm_old");

    // Verify keepalive override still applies to the reclaimed PM seat!
    const snapAfter = await buildManagementSnapshot({ homeDir: fx.home, orcaClient: fx.mockClient, now: fx.T0 + 120_000 });
    const livePm = snapAfter.teams[0].online_members.find((m) => m.member_id === "mem_pm_dead");
    assert.ok(livePm);
    assert.equal(livePm.effective_minutes, 42);
    assert.equal(snapAfter.teams[0].unmanaged_sessions.length, 0);

    // 2. Simulate router going offline and a new live terminal reclaiming router tenure
    const routerOvKey = overrideKeyForMember(fx.wsActive, { role: "router" });
    await setMemberKeepaliveOverride({ homeDir: fx.home, overrideKey: routerOvKey, enabled: true, minutes: 35 });
    fx.hostState.terminals = fx.hostState.terminals.filter((t) => t.handle !== "term_router_live");
    fx.hostState.agents = fx.hostState.agents.filter((a) => a.paneKey !== "tab_r:leaf_r");
    fx.hostState.terminals.push({
      handle: "term_router_new",
      worktreeId: `repo_app::${fx.appDir}`,
      worktreePath: fx.appDir,
      executionHostId: "local",
      agentIdentity: "claude",
      tabId: "tab_r2",
      leafId: "leaf_r2",
      connected: true,
      writable: true,
      lastOutputAt: fx.T0
    });

    const recRouter = await reclaimSessionAsOperator({
      homeDir: fx.home,
      orcaClient: fx.mockClient,
      workspaceKey: fx.wsActive,
      targetAddress: "term_router_new",
      deadMemberId: "mem_router_live"
    });
    assert.equal(recRouter.reclaimed, true);
    assert.equal(recRouter.is_router, true);
    assert.equal(recRouter.member.address, "term_router_new");

    const snap2 = await buildManagementSnapshot({ homeDir: fx.home, orcaClient: fx.mockClient, now: fx.T0 + 180_000 });
    const newRouter = snap2.teams[0].online_members.find((m) => m.role === "router");
    assert.ok(newRouter);
    assert.equal(newRouter.address, "term_router_new");
    assert.equal(newRouter.effective_minutes, 35);
    assert.equal(fx.closedTerminals.length, 0);
  } finally {
    fs.rmSync(fx.home, { recursive: true, force: true });
  }
});

test("operator retire-dead (unfinished-task gate + dead router), logical leave (never closes windows), join, ghost cleanup (preserves session/), and stale link pruning", async () => {
  const fx = createManagementFixture();
  try {
    // 1. Refuses retiring a live member via retire-dead
    await assert.rejects(
      () => retireDeadMembersAsOperator({
        homeDir: fx.home,
        orcaClient: fx.mockClient,
        workspaceKey: fx.wsActive,
        memberIds: ["mem_router_live"]
      }),
      { code: "ERR_MEMBER_STILL_PRESENT" }
    );

    // 2. Dead PM has unfinished forwarded task -> blocked unless discardUnfinished=true
    await assert.rejects(
      () => retireDeadMembersAsOperator({
        homeDir: fx.home,
        orcaClient: fx.mockClient,
        workspaceKey: fx.wsActive,
        memberIds: ["mem_pm_dead"],
        discardUnfinished: false
      }),
      (err) => err.code === "ERR_UNFINISHED_TASKS" && err.details?.blocked_members?.[0]?.unfinished_tasks?.forwarded_tasks?.length === 1
    );

    const retiredPm = await retireDeadMembersAsOperator({
      homeDir: fx.home,
      orcaClient: fx.mockClient,
      workspaceKey: fx.wsActive,
      memberIds: ["mem_pm_dead"],
      discardUnfinished: true
    });
    assert.equal(retiredPm.retired_count, 1);

    const rosterAfterRetire = readRoster(path.join(fx.home, ".agents", "orca-team", "runtime", fx.wsActive));
    assert.equal(rosterAfterRetire.members.mem_pm_dead.status, "retired");
    assert.equal(rosterAfterRetire.members.mem_pm_dead.retired_by, WEB_CONSOLE_ACTOR);
    assert.equal(rosterAfterRetire.seats.seat_pm_dead.current_member_id, null);

    // 3. Join live unmanaged session as a new `frontend` role (origin: "joined", never kills window)
    const joined = await joinSessionAsOperator({
      homeDir: fx.home,
      orcaClient: fx.mockClient,
      workspaceKey: fx.wsActive,
      targetAddress: "term_pm_resumed",
      role: "frontend",
      taskId: "t02"
    });
    assert.equal(joined.joined, true);
    assert.equal(joined.member.origin, "joined");
    assert.equal(joined.member.role, "frontend");
    assert.equal(joined.seat.task_id, "t02");

    // 4. Logical leave for live router -> clears roster.router without closing terminal
    const leftRouter = await leaveLiveMemberAsOperator({
      homeDir: fx.home,
      workspaceKey: fx.wsActive,
      memberId: "mem_router_live"
    });
    assert.equal(leftRouter.left, true);
    assert.equal(leftRouter.window_still_open, true);
    assert.equal(fx.closedTerminals.length, 0);
    const rosterAfterLeave = readRoster(path.join(fx.home, ".agents", "orca-team", "runtime", fx.wsActive));
    assert.equal(rosterAfterLeave.router, null);

    // 5. Ghost team cleanup refuses live team and refuses when Orca is unreachable
    await assert.rejects(
      () => cleanupGhostTeamAsOperator({ homeDir: fx.home, orcaClient: fx.mockClient, workspaceKey: fx.wsActive }),
      { code: "ERR_WORKSPACE_STILL_LIVE" }
    );
    fx.hostState.worktreePsShouldFail = true;
    await assert.rejects(
      () => cleanupGhostTeamAsOperator({ homeDir: fx.home, orcaClient: fx.mockClient, workspaceKey: fx.wsGhost }),
      { code: "ERR_HOST_UNAVAILABLE" }
    );
    fx.hostState.worktreePsShouldFail = false;

    // Seed an override for the ghost team to confirm it gets purged too
    await setWorkspaceKeepaliveOverride({ homeDir: fx.home, workspaceKey: fx.wsGhost, enabled: false });
    const cleanedGhost = await cleanupGhostTeamAsOperator({ homeDir: fx.home, orcaClient: fx.mockClient, workspaceKey: fx.wsGhost });
    assert.equal(cleanedGhost.cleaned, true);
    assert.equal(cleanedGhost.session_logs_preserved, true);
    assert.equal(cleanedGhost.removed_worktree_links, 1);
    assert.equal(fs.existsSync(path.join(fx.home, ".agents", "orca-team", "runtime", fx.wsGhost)), false);
    assert.equal(fs.existsSync(fx.sessionLogFile), true, "Historical session/ Markdown log MUST be preserved!");
    assert.equal(Object.hasOwn(readKeepaliveOverrides(fx.home).workspaces, fx.wsGhost), false);

    // 6. Prune remaining stale worktree link (`t01-old`) while preserving live `t01-966`
    const pruned = await pruneStaleWorktreeLinksAsOperator({ homeDir: fx.home, orcaClient: fx.mockClient });
    assert.equal(pruned.pruned_count, 1);
    assert.equal(pruned.remaining_count, 1);
    const remainingLinks = Object.keys(readWorktreeLinks(fx.home).links);
    assert.deepEqual(remainingLinks, [`repo_app::${fx.childDir}`]);
    assert.equal(fx.closedTerminals.length, 0);
  } finally {
    fs.rmSync(fx.home, { recursive: true, force: true });
  }
});

test("HTTP management API enforces CSRF and handles retire-dead 409 unfinished gate, reclaim, ghost cleanup, prune, and CLI web/dashboard aliases", async (t) => {
  const fx = createManagementFixture();
  const srv = await startKeepaliveUiServer({ homeDir: fx.home, orcaClient: fx.mockClient, preferredPort: 0 });
  const cliRoot = makeTmpDir("orca-web-cli-e2e-");
  const cliHome = path.join(cliRoot, "home");
  const cliWs = path.join(cliRoot, "ws");
  fs.mkdirSync(cliHome, { recursive: true });
  fs.mkdirSync(cliWs, { recursive: true });

  t.after(async () => {
    await srv.close();
    try { await stopKeepaliveDaemon({ homeDir: cliHome }); } catch { /* ignore */ }
    fs.rmSync(fx.home, { recursive: true, force: true });
    fs.rmSync(cliRoot, { recursive: true, force: true });
  });

  const headers = { "X-Orca-Keepalive-Token": srv.csrfToken, "Content-Type": "application/json" };

  // 1. Missing CSRF on management endpoint -> 403
  const noAuth = await fetch(`${srv.url}api/manage/prune-worktree-links`, { method: "POST", body: "{}" });
  assert.equal(noAuth.status, 403);

  // 2. Retire-dead with unfinished task -> 409 ERR_UNFINISHED_TASKS
  const blockedRes = await fetch(`${srv.url}api/manage/retire-dead`, {
    method: "POST",
    headers,
    body: JSON.stringify({ workspace_key: fx.wsActive, member_ids: ["mem_pm_dead"], discard_unfinished: false })
  });
  assert.equal(blockedRes.status, 409);
  const blockedJson = await blockedRes.json();
  assert.equal(blockedJson.error.code, "ERR_UNFINISHED_TASKS");

  // 3. Reclaim via HTTP API
  const reclaimRes = await fetch(`${srv.url}api/manage/reclaim`, {
    method: "POST",
    headers,
    body: JSON.stringify({ workspace_key: fx.wsActive, target_address: "term_pm_resumed", dead_member_id: "mem_pm_dead" })
  });
  assert.equal(reclaimRes.status, 200);
  const reclaimJson = await reclaimRes.json();
  assert.equal(reclaimJson.snapshot.summary.zombie_member_count, 0);
  assert.equal(reclaimJson.snapshot.summary.online_member_count, 3);

  // 4. Cleanup ghost team via HTTP API
  const ghostRes = await fetch(`${srv.url}api/manage/cleanup-ghost-team`, {
    method: "POST",
    headers,
    body: JSON.stringify({ workspace_key: fx.wsGhost })
  });
  assert.equal(ghostRes.status, 200);
  const ghostJson = await ghostRes.json();
  assert.equal(ghostJson.snapshot.summary.ghost_team_count, 0);
  assert.equal(fs.existsSync(fx.sessionLogFile), true);

  // 5. Prune stale worktree links via HTTP API
  const pruneRes = await fetch(`${srv.url}api/manage/prune-worktree-links`, {
    method: "POST",
    headers,
    body: "{}"
  });
  assert.equal(pruneRes.status, 200);
  const pruneJson = await pruneRes.json();
  assert.equal(pruneJson.snapshot.summary.stale_worktree_link_count, 0);

  // 6. CLI aliases `orca-team.mjs web --no-open` and `dashboard --no-open` start/reuse the local Web console even with default_minutes=0
  const fake = createOfficialSchemaFakeOrca(cliRoot, cliWs);
  const cliEnv = { HOME: cliHome, ORCA_CLI_COMMAND: fake.binPath };
  const webRes = await runCli(["web", "--no-open", "--ui-port", "18921", "--json"], { env: cliEnv });
  assert.equal(webRes.code, 0, webRes.stderr);
  assert.equal(webRes.json.ok, true);
  assert.match(webRes.json.result.ui_url, /^http:\/\/127\.0\.0\.1:\d+\/$/);
  const pageRes = await fetch(webRes.json.result.ui_url);
  assert.equal(pageRes.status, 200);
  assert.match(await pageRes.text(), /Orca Team 本地管理台/);

  const dashRes = await runCli(["dashboard", "--no-open", "--json"], { env: cliEnv });
  assert.equal(dashRes.code, 0, dashRes.stderr);
  assert.equal(dashRes.json.result.pid, webRes.json.result.pid);
  assert.equal(dashRes.json.result.ui_url, webRes.json.result.ui_url);
});

test("Local Management Web snapshot and operator join/reclaim preserve historical seat invariants with 1,100+ closed vacant seats", async (t) => {
  const fx = createManagementFixture();
  t.after(() => fs.rmSync(fx.home, { recursive: true, force: true }));

  const runtimeDir = path.join(fx.home, ".agents", "orca-team", "runtime", fx.wsActive);
  const roster = readRoster(runtimeDir);
  for (let i = 1; i <= 1100; i++) {
    const sid = `seat_closed_${i}`;
    const mid = `mem_closed_${i}`;
    roster.seats[sid] = {
      seat_id: sid,
      role: "frontend",
      display_name: i === 1 ? "前端-01" : `前端-hist-${i}`,
      task_id: null,
      current_member_id: null,
      next_gen: 2,
      handoff_id: null,
      worktree_id: `repo_app::${fx.appDir}`
    };
    roster.members[mid] = {
      member_id: mid,
      seat_id: sid,
      managed: true,
      gen: 1,
      role: "frontend",
      agent: "claude",
      surface: "terminal",
      address: `term_closed_${i}`,
      status: "retired",
      retired_at: "2026-01-01T00:00:00.000Z"
    };
  }
  writeRoster(fx.home, fx.wsActive, roster);

  const snap = await buildManagementSnapshot({ homeDir: fx.home, orcaClient: fx.mockClient, now: fx.T0 + 60_000 });
  const activeTeam = snap.teams.find((team) => team.workspace_key === fx.wsActive);
  assert.ok(activeTeam);
  assert.equal(activeTeam.online_members.length, 2, "Closed vacant seats must not pollute live management members");
  assert.equal(activeTeam.zombie_members.length, 1, "Dead occupied seat remains visible for reclaim/cleanup");

  // Operator joining an unmanaged session as frontend must still respect historical closed seat display_name ("前端-01")
  const joined = await joinSessionAsOperator({
    homeDir: fx.home,
    orcaClient: fx.mockClient,
    workspaceKey: fx.wsActive,
    targetAddress: "term_pm_resumed",
    role: "frontend"
  });
  assert.equal(joined.joined, true);
  assert.notEqual(joined.seat.display_name, "前端-01", "Historical closed seat display_name must remain reserved");
});
