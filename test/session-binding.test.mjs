import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createOfficialSchemaFakeOrca } from "./helpers/fake-orca.mjs";
import { atomicWriteJson } from "../skills/orca-team/lib/core/lock-store.mjs";
import { runKeepaliveTick } from "../skills/orca-team/lib/domain/keepalive.mjs";
import { buildManagementSnapshot, reclaimSessionAsOperator } from "../skills/orca-team/lib/domain/management.mjs";
import { buildCreateTerminalArgs, createOrcaClient } from "../skills/orca-team/lib/orca/client.mjs";
import { sendLightMail } from "../skills/orca-team/lib/domain/mail.mjs";
import { resolveSenderActor } from "../skills/orca-team/lib/protocol/envelope.mjs";
import { beginPendingOp, finishPendingOp, readPendingOps } from "../skills/orca-team/lib/runtime/intents.mjs";
import { reconcileRoster } from "../skills/orca-team/lib/domain/roster.mjs";
import { readRoster } from "../skills/orca-team/lib/runtime/roster-store.mjs";
import {
  autoBindOrRebindCaller,
  autoSyncAndRebindTeamFromHost,
  buildResumeCommand,
  captureRosterFingerprints,
  extractCallerProviderSession,
  findBindableMemberBySession,
  lookupEarlySessionObservation,
  reportAgentSession,
  resumeMemberSession
} from "../skills/orca-team/lib/domain/session-binding.mjs";
import { inspectSessionHooks, setupSessionHooks } from "../skills/orca-team/lib/setup/hooks.mjs";
import { setupDoctor } from "../skills/orca-team/lib/setup/doctor.mjs";
import { setupLink } from "../skills/orca-team/lib/setup/skills.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SKILL_ROOT = path.join(REPO_ROOT, "skills", "orca-team");
const CLI_SCRIPT = path.join(SKILL_ROOT, "scripts", "orca-team.mjs");

function makeTeamFixture(t) {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "orca-sess-bind-"));
  const homeDir = path.join(rootDir, "home");
  const wsDir = path.join(rootDir, "repo");
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(wsDir, { recursive: true });
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));

  const fake = createOfficialSchemaFakeOrca(rootDir, wsDir);
  const baseEnv = {
    ...process.env,
    HOME: homeDir,
    ORCA_CLI_COMMAND: fake.binPath,
    ORCA_TEAM_KEEPALIVE_AUTOSTART: "0"
  };
  delete baseEnv.ORCA_TERMINAL_HANDLE;
  delete baseEnv.ORCA_PANE_KEY;
  delete baseEnv.ORCA_TAB_ID;
  delete baseEnv.ORCA_WORKTREE_ID;
  delete baseEnv.ORCA_AGENT_SESSION_ID;
  delete baseEnv.ANTIGRAVITY_SOURCE_METADATA;
  delete baseEnv.CODEX_THREAD_ID;
  delete baseEnv.ORCA_TEAM_PROVIDER_SESSION_ID;
  delete baseEnv.ORCA_TEAM_PROVIDER_SESSION_PATH;
  delete baseEnv.ORCA_TEAM_PROVIDER_SESSION_AGENT;

  function runCli(args, envExtra = {}, { expectFail = false } = {}) {
    const env = { ...baseEnv, ...envExtra };
    try {
      const stdout = execFileSync(process.execPath, [CLI_SCRIPT, ...args, "--json"], {
        cwd: wsDir,
        env,
        encoding: "utf8"
      });
      return JSON.parse(stdout);
    } catch (err) {
      if (!expectFail) {
        throw new Error(`CLI failed unexpectedly: ${args.join(" ")}\nstdout=${err.stdout}\nstderr=${err.stderr}`);
      }
      const raw = String(err.stdout || err.stderr || "").trim();
      return JSON.parse(raw);
    }
  }

  function readState() {
    return JSON.parse(fs.readFileSync(fake.statePath, "utf8"));
  }
  function writeState(st) {
    fs.writeFileSync(fake.statePath, JSON.stringify(st, null, 2));
  }

  const routerEnv = {
    ORCA_TERMINAL_HANDLE: "term_sec_1",
    ORCA_PANE_KEY: "tab_1:leaf_1",
    ORCA_TAB_ID: "tab_1",
    ORCA_WORKTREE_ID: readState().worktrees[0].worktreeId
  };

  // Initialize default pack, assign pm -> antigravity (backend -> codex, router -> claude), and bind router + kickoff confirm
  runCli(["setup", "init", "--scope", "global", "--pack", "default", "--apply"]);
  runCli(["setup", "set-role", "--scope", "global", "--pack", "default", "--role", "pm", "--agent", "antigravity", "--apply"]);
  const bindRes = runCli(["router", "bind", "--workspace", wsDir, "--pack", "default"], routerEnv);
  assert.equal(bindRes.ok, true);
  const wsKey = bindRes.result.workspace_key;
  const runtimeDir = path.join(homeDir, ".agents", "orca-team", "runtime", wsKey);

  const plan = runCli(["roster", "kickoff-plan", "--workspace", wsDir, "--pack", "default"], routerEnv);
  assert.equal(plan.ok, true);
  const conf = runCli(
    [
      "roster", "kickoff-confirm",
      "--workspace", wsDir,
      "--pack", "default",
      "--plan-hash", plan.result.plan_hash,
      "--worktree-choice", "local",
      "--user-reply", "确认开工"
    ],
    routerEnv
  );
  assert.equal(conf.ok, true);

  return {
    rootDir,
    homeDir,
    wsDir,
    wsKey,
    runtimeDir,
    fake,
    baseEnv,
    routerEnv,
    runCli,
    readState,
    writeState
  };
}

test("extractCallerProviderSession and buildResumeCommand handle agy, codex, claude, pi, and shell quoting", () => {
  const agy = extractCallerProviderSession({
    ANTIGRAVITY_SOURCE_METADATA: JSON.stringify({ conversationId: "7a177a09-559f-43d6-af36-059897272ccb" })
  });
  assert.deepEqual(agy, {
    agent: "antigravity",
    providerSessionId: "7a177a09-559f-43d6-af36-059897272ccb",
    providerSessionPath: null,
    source: "env_antigravity_metadata"
  });

  const codex = extractCallerProviderSession({ CODEX_THREAD_ID: "01a27e27-fa22-7c60-8eb6-4f2b5d15ea3d" });
  assert.equal(codex.agent, "codex");

  // Subagent ANTIGRAVITY_SOURCE_METADATA resolves to rootConversationId; fallbackAgent prevents cross-CLI env leakage
  const agySub = extractCallerProviderSession({
    ANTIGRAVITY_SOURCE_METADATA: JSON.stringify({ conversationId: "sub-id", rootConversationId: "root-id" })
  }, "antigravity");
  assert.equal(agySub.providerSessionId, "root-id");
  const codexInAgyShell = extractCallerProviderSession({
    ANTIGRAVITY_SOURCE_METADATA: JSON.stringify({ conversationId: "outer-agy" }),
    CODEX_THREAD_ID: "inner-codex"
  }, "codex");
  assert.equal(codexInAgyShell.agent, "codex");
  assert.equal(codexInAgyShell.providerSessionId, "inner-codex");
  assert.equal(extractCallerProviderSession({
    ANTIGRAVITY_SOURCE_METADATA: JSON.stringify({ conversationId: "outer-agy" })
  }, "claude"), null);
  assert.equal(codex.providerSessionId, "01a27e27-fa22-7c60-8eb6-4f2b5d15ea3d");

  assert.equal(
    buildResumeCommand({ agent: "agy", providerSessionId: "conv-123" }).shell_command,
    "agy --resume 'conv-123'"
  );
  assert.equal(
    buildResumeCommand({ agent: "claude", providerSessionId: "cl-456" }).shell_command,
    "claude --resume 'cl-456'"
  );
  assert.equal(
    buildResumeCommand({ agent: "pi", providerSessionId: "pi-1", providerSessionPath: "/tmp/my's session.jsonl" }).shell_command,
    "pi --session '/tmp/my'\\''s session.jsonl'"
  );
  const codexOrca = buildResumeCommand({ agent: "codex", providerSessionId: "cx-789", forOrcaTerminal: true });
  assert.match(codexOrca.shell_command, /shell_environment_policy\.set\.ORCA_TERMINAL_HANDLE="\$ORCA_TERMINAL_HANDLE"/);
  assert.match(codexOrca.shell_command, /resume 'cx-789'/);

  // Reject whitespace / newline injection in providerSessionId
  assert.equal(buildResumeCommand({ agent: "agy", providerSessionId: "bad; rm -rf /" }), null);
});

test("setup hooks installs idempotently across claude, codex, antigravity, pi without clobbering existing hooks or shifting Codex indices", async (t) => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "orca-hooks-test-"));
  t.after(() => fs.rmSync(tmpHome, { recursive: true, force: true }));

  // Seed pre-existing user hooks (herdr + orca-status) to verify non-destructive merge & index preservation!
  const claudeSettings = path.join(tmpHome, ".claude", "settings.json");
  const codexHooks = path.join(tmpHome, ".codex", "hooks.json");
  const codexConfig = path.join(tmpHome, ".codex", "config.toml");
  const agyHooks = path.join(tmpHome, ".gemini", "config", "hooks.json");

  atomicWriteJson(claudeSettings, {
    model: "opus",
    hooks: {
      SessionStart: [
        { matcher: "^(startup|resume)$", hooks: [{ type: "command", command: "bash /tmp/herdr.sh session" }] }
      ]
    }
  });
  atomicWriteJson(codexHooks, {
    hooks: {
      SessionStart: [
        { hooks: [{ type: "command", command: "bash /tmp/herdr-codex.sh session" }] },
        { hooks: [{ type: "command", command: "/bin/sh ~/.orca/agent-hooks/codex-hook.sh" }] }
      ]
    }
  });
  fs.mkdirSync(path.dirname(codexConfig), { recursive: true });
  fs.writeFileSync(codexConfig, "[features]\nhooks = true\n", "utf8");
  atomicWriteJson(agyHooks, {
    "orca-status": { PreInvocation: [{ type: "command", command: "/bin/sh orca.sh" }] },
    herdr: { PreInvocation: [{ type: "command", command: "bash herdr.sh" }] }
  });

  // 1. Dry-run preview must NOT modify disk
  const preview = setupSessionHooks({ skillRoot: SKILL_ROOT, homeDir: tmpHome, apply: false });
  assert.equal(preview.applied, false);
  assert.equal(fs.existsSync(preview.wrapper_path), false);
  assert.equal(preview.results.every((r) => r.status === "planned_install"), true);

  // 2. Apply installs all 4 targets
  const applied = setupSessionHooks({ skillRoot: SKILL_ROOT, homeDir: tmpHome, apply: true });
  assert.equal(applied.applied, true);
  assert.equal(fs.existsSync(applied.wrapper_path), true);
  assert.equal(applied.results.every((r) => r.status === "installed"), true);

  // Verify pre-existing hooks preserved AND Codex hook was APPENDED at index 2 (indices 0 & 1 untouched!)
  const claudeAfter = JSON.parse(fs.readFileSync(claudeSettings, "utf8"));
  assert.equal(claudeAfter.model, "opus");
  assert.equal(claudeAfter.hooks.SessionStart.length, 2);
  assert.equal(claudeAfter.hooks.SessionStart[0].hooks[0].command, "bash /tmp/herdr.sh session");

  const codexAfter = JSON.parse(fs.readFileSync(codexHooks, "utf8"));
  assert.equal(codexAfter.hooks.SessionStart.length, 3);
  assert.equal(codexAfter.hooks.SessionStart[0].hooks[0].command, "bash /tmp/herdr-codex.sh session");
  assert.equal(codexAfter.hooks.SessionStart[1].hooks[0].command, "/bin/sh ~/.orca/agent-hooks/codex-hook.sh");
  assert.match(codexAfter.hooks.SessionStart[2].hooks[0].command, /session-hook\.mjs.*codex/);

  const agyAfter = JSON.parse(fs.readFileSync(agyHooks, "utf8"));
  assert.ok(agyAfter["orca-status"]);
  assert.ok(agyAfter.herdr);
  assert.ok(Array.isArray(agyAfter["orca-team"].SessionStart));
  assert.ok(Array.isArray(agyAfter["orca-team"].PreInvocation));

  const piExt = path.join(tmpHome, ".pi", "agent", "extensions", "orca-team-session.ts");
  assert.equal(fs.existsSync(piExt), true);

  // 3. Re-running is idempotent + doctor reports installed
  const again = setupSessionHooks({ skillRoot: SKILL_ROOT, homeDir: tmpHome, apply: true });
  assert.equal(again.results.every((r) => r.status === "already_installed"), true);

  const inspected = inspectSessionHooks({ homeDir: tmpHome });
  assert.equal(inspected.wrapper_present, true);
  for (const k of ["claude", "codex", "antigravity", "pi"]) {
    assert.equal(inspected.targets[k].installed, true, `${k} should be installed`);
  }
  assert.equal(inspected.targets.codex.hooks_feature_enabled, true);

  const doc = await setupDoctor({ homeDir: tmpHome });
  assert.equal(doc.session_hooks.targets.codex.installed, true);

  // 4. Uninstall cleanly removes ONLY orca-team entries, keeping all pre-existing hooks intact!
  const removed = setupSessionHooks({ skillRoot: SKILL_ROOT, homeDir: tmpHome, apply: true, remove: true });
  assert.equal(removed.results.every((r) => r.status === "removed"), true);
  assert.equal(JSON.parse(fs.readFileSync(claudeSettings, "utf8")).hooks.SessionStart.length, 1);
  assert.equal(JSON.parse(fs.readFileSync(codexHooks, "utf8")).hooks.SessionStart.length, 2);
  assert.equal(Object.hasOwn(JSON.parse(fs.readFileSync(agyHooks, "utf8")), "orca-team"), false);
  assert.ok(JSON.parse(fs.readFileSync(agyHooks, "utf8"))["orca-status"]);
  assert.equal(fs.existsSync(piExt), false);
});

test("hook wrapper pins native session IDs for agy/codex/claude/pi and auto-rebinds manually resumed terminals (including router)", (t) => {
  const fx = makeTeamFixture(t);
  const hookRes = setupSessionHooks({ skillRoot: SKILL_ROOT, homeDir: fx.homeDir, apply: true });
  const wrapper = hookRes.wrapper_path;

  // Open a backend member (codex) and pm member (antigravity / claude)
  const openedPm = fx.runCli(["member", "open", "--workspace", fx.wsDir, "--role", "pm"], fx.routerEnv);
  assert.equal(openedPm.ok, true);
  const pm = openedPm.result.opened[0].member;
  const openedBe = fx.runCli(["member", "open", "--workspace", fx.wsDir, "--role", "backend"], fx.routerEnv);
  assert.equal(openedBe.ok, true);
  const be = openedBe.result.opened[0].member;

  const worktreeId = fx.readState().worktrees[0].worktreeId;

  function fireHook(format, payload, envExtra) {
    return execFileSync(process.execPath, [wrapper, format], {
      cwd: fx.wsDir,
      env: { ...fx.baseEnv, ...envExtra },
      input: JSON.stringify(payload),
      encoding: "utf8"
    });
  }

  // 1. Outside Orca terminal -> fast no-op, emits {} for antigravity/claude
  assert.equal(fireHook("antigravity", { conversationId: "outside-1" }, {}).trim(), "{}");
  assert.equal(fireHook("claude", { session_id: "outside-2" }, {}).trim(), "{}");

  // 2. Pin PM via Antigravity hook (SessionStart / PreInvocation) -> stdout MUST be "{}\n"!
  const agyOut = fireHook(
    "antigravity",
    { conversationId: "agy-conv-pm-1", transcriptPath: "/tmp/agy-pm.jsonl", cwd: fx.wsDir, hookEventName: "PreInvocation" },
    { ORCA_TERMINAL_HANDLE: pm.address, ORCA_PANE_KEY: pm.pane_key, ORCA_TAB_ID: pm.tab_id, ORCA_WORKTREE_ID: worktreeId }
  );
  assert.equal(agyOut.trim(), "{}");

  // 3. Pin Backend via Codex SessionStart hook (subagent ignored when CODEX_THREAD_ID mismatches!)
  fireHook(
    "codex",
    { session_id: "codex-subagent-ignored", transcript_path: "/tmp/sub.jsonl", cwd: fx.wsDir, source: "startup" },
    { ORCA_TERMINAL_HANDLE: be.address, ORCA_PANE_KEY: be.pane_key, ORCA_WORKTREE_ID: worktreeId, CODEX_THREAD_ID: "codex-main-be-1" }
  );
  assert.equal(readRoster(fx.runtimeDir).members[be.member_id].provider_session_id, undefined);

  fireHook(
    "codex",
    { session_id: "codex-main-be-1", transcript_path: "/tmp/be.jsonl", cwd: fx.wsDir, source: "startup" },
    { ORCA_TERMINAL_HANDLE: be.address, ORCA_PANE_KEY: be.pane_key, ORCA_WORKTREE_ID: worktreeId, CODEX_THREAD_ID: "codex-main-be-1" }
  );

  // 4. Pin Router via Claude SessionStart hook (subagent with agent_id ignored!)
  const claudeSubOut = fireHook(
    "claude",
    { session_id: "claude-sub-ignored", agent_id: "sub_1", cwd: fx.wsDir, source: "startup" },
    { ...fx.routerEnv }
  );
  assert.equal(claudeSubOut.trim(), "{}");
  fireHook(
    "claude",
    { session_id: "claude-router-1", transcript_path: "/tmp/router.jsonl", cwd: fx.wsDir, source: "startup" },
    { ...fx.routerEnv }
  );

  const afterPin = readRoster(fx.runtimeDir);
  assert.equal(afterPin.members[pm.member_id].provider_session_id, "agy-conv-pm-1");
  assert.equal(afterPin.members[be.member_id].provider_session_id, "codex-main-be-1");
  assert.equal(afterPin.router.provider_session_id, "claude-router-1");

  // 5. Simulate PM quota exhausted: user hits Ctrl+C in old PM terminal (drops back to plain bash shell, NOT closed!),
  //    opens a brand-new manual terminal `term_pm_manual_resumed`, and runs `agy --resume agy-conv-pm-1`!
  const st1 = fx.readState();
  const oldPmTerm = st1.terminals.find((row) => row.handle === pm.address);
  oldPmTerm.agentIdentity = null; // exited agy back to plain bash shell!
  st1.terminals.push({
    handle: "term_pm_manual_resumed",
    worktreeId,
    worktreePath: fx.wsDir,
    executionHostId: "host_local_test",
    agentIdentity: "antigravity",
    ptyId: "pty_pm_resumed",
    incarnationId: "inc_pm_resumed",
    tabId: "tab_pm_resumed",
    leafId: "leaf_pm_resumed",
    connected: true,
    writable: true
  });
  fx.writeState(st1);

  const agyResumeOut = fireHook(
    "antigravity",
    { conversationId: "agy-conv-pm-1", cwd: fx.wsDir, hookEventName: "PreInvocation" },
    {
      ORCA_TERMINAL_HANDLE: "term_pm_manual_resumed",
      ORCA_PANE_KEY: "tab_pm_resumed:leaf_pm_resumed",
      ORCA_TAB_ID: "tab_pm_resumed",
      ORCA_WORKTREE_ID: worktreeId
    }
  );
  assert.equal(agyResumeOut.trim(), "{}");

  const afterPmRebind = readRoster(fx.runtimeDir);
  assert.equal(afterPmRebind.members[pm.member_id].address, "term_pm_manual_resumed");
  assert.equal(afterPmRebind.members[pm.member_id].pty_id, "pty_pm_resumed");
  assert.equal(afterPmRebind.members[pm.member_id].incarnation_id, "inc_pm_resumed");
  assert.equal(afterPmRebind.members[pm.member_id].provider_session_id, "agy-conv-pm-1");
  assert.equal(afterPmRebind.members[pm.member_id].previous_endpoints.length, 1);
  assert.equal(afterPmRebind.members[pm.member_id].previous_endpoints[0].address, pm.address);

  // 6. Simulate Router closing old terminal and manually resuming `claude --resume claude-router-1` in a NEW tab!
  const st2 = fx.readState();
  st2.terminals = st2.terminals.filter((row) => row.handle !== "term_sec_1");
  st2.terminals.push({
    handle: "term_router_resumed",
    worktreeId,
    worktreePath: fx.wsDir,
    executionHostId: "host_local_test",
    agentIdentity: "claude",
    ptyId: "pty_router_resumed",
    incarnationId: "inc_router_resumed",
    tabId: "tab_router_resumed",
    leafId: "leaf_router_resumed",
    connected: true,
    writable: true
  });
  fx.writeState(st2);

  fireHook(
    "claude",
    { session_id: "claude-router-1", cwd: fx.wsDir, source: "resume" },
    {
      ORCA_TERMINAL_HANDLE: "term_router_resumed",
      ORCA_PANE_KEY: "tab_router_resumed:leaf_router_resumed",
      ORCA_TAB_ID: "tab_router_resumed",
      ORCA_WORKTREE_ID: worktreeId
    }
  );

  const afterRouterRebind = readRoster(fx.runtimeDir);
  assert.equal(afterRouterRebind.router.address, "term_router_resumed");
  assert.equal(afterRouterRebind.router.provider_session_id, "claude-router-1");
  // Resumed router STILL holds full router control permissions (can run roster reconcile immediately)!
  const recAfter = fx.runCli(["roster", "reconcile", "--workspace", fx.wsDir], {
    ORCA_TERMINAL_HANDLE: "term_router_resumed",
    ORCA_PANE_KEY: "tab_router_resumed:leaf_router_resumed",
    ORCA_TAB_ID: "tab_router_resumed",
    ORCA_WORKTREE_ID: worktreeId
  });
  assert.equal(recAfter.ok, true);
});

test("caller auto-pin/auto-rebind, mail auto-rebind, reconcile auto-rebind, and keepalive auto-sync all work without hooks", async (t) => {
  const fx = makeTeamFixture(t);
  const openedPm = fx.runCli(["member", "open", "--workspace", fx.wsDir, "--role", "pm"], fx.routerEnv);
  const pm = openedPm.result.opened[0].member;
  const openedBe = fx.runCli(["member", "open", "--workspace", fx.wsDir, "--role", "backend"], fx.routerEnv);
  const be = openedBe.result.opened[0].member;
  const worktreeId = fx.readState().worktrees[0].worktreeId;

  // Orca reports orcaSessionIds for pm and backend (initially roster has orca_session_id: null!)
  const st0 = fx.readState();
  st0.agents.push(
    { kind: "terminal", agent: pm.agent, worktreeId, paneKey: pm.pane_key, tabId: pm.tab_id, leafId: pm.leaf_id, orcaSessionId: "orca_pm_1", state: "done" },
    { kind: "terminal", agent: be.agent, worktreeId, paneKey: be.pane_key, tabId: be.tab_id, leafId: be.leaf_id, orcaSessionId: "orca_be_1", state: "done" }
  );
  fx.writeState(st0);

  // 1. PM runs a normal command with ANTIGRAVITY_SOURCE_METADATA -> auto-pins BOTH orca_session_id AND provider_session_id!
  const pmEnvOld = {
    ORCA_TERMINAL_HANDLE: pm.address,
    ORCA_PANE_KEY: pm.pane_key,
    ORCA_TAB_ID: pm.tab_id,
    ORCA_WORKTREE_ID: worktreeId,
    ORCA_AGENT_SESSION_ID: "orca_pm_1",
    ANTIGRAVITY_SOURCE_METADATA: JSON.stringify({ conversationId: "agy-auto-pm-99" })
  };
  const send1 = fx.runCli(
    ["mail", "quick-send", "--workspace", fx.wsDir, "--to", "backend", "--subject", "hello", "--body", "hi backend"],
    pmEnvOld
  );
  assert.equal(send1.ok, true);
  assert.equal(readRoster(fx.runtimeDir).members[pm.member_id].orca_session_id, "orca_pm_1");
  assert.equal(readRoster(fx.runtimeDir).members[pm.member_id].provider_session_id, "agy-auto-pm-99");

  // 2. Keepalive tick auto-pins backend's orca_session_id too (zero manual sync-session!)
  const kaCfg = path.join(fx.homeDir, ".agents", "orca-team", "config.json");
  const curCfg = JSON.parse(fs.readFileSync(kaCfg, "utf8"));
  curCfg.keepalive = { default_minutes: 30, roles: ["router", "pm"] };
  atomicWriteJson(kaCfg, curCfg);

  const tickPin = await runKeepaliveTick({
    homeDir: fx.homeDir,
    orcaClient: createOrcaClient({ command: fx.fake.binPath, env: fx.baseEnv }),
    now: Date.now(),
    dryRun: false
  });
  assert.equal(tickPin.host_queried, true);
  assert.equal(readRoster(fx.runtimeDir).members[be.member_id].orca_session_id, "orca_be_1");
  assert.equal(tickPin.session_sync.pinned.length >= 1, true);

  // 3. Backend closes old tab and manually resumes in brand-new tab `term_be_resumed` with same `orca_be_1`!
  const st1 = fx.readState();
  st1.terminals = st1.terminals.filter((row) => row.handle !== be.address);
  st1.agents = st1.agents.filter((a) => a.paneKey !== be.pane_key);
  st1.terminals.push({
    handle: "term_be_resumed",
    worktreeId,
    worktreePath: fx.wsDir,
    executionHostId: "host_local_test",
    agentIdentity: be.agent,
    ptyId: "pty_be_new",
    incarnationId: "inc_be_new",
    tabId: "tab_be_new",
    leafId: "leaf_be_new",
    connected: true,
    writable: true
  });
  st1.agents.push({
    kind: "terminal",
    agent: be.agent,
    worktreeId,
    paneKey: "tab_be_new:leaf_be_new",
    tabId: "tab_be_new",
    leafId: "leaf_be_new",
    orcaSessionId: "orca_be_1",
    state: "done"
  });
  fx.writeState(st1);

  // PM sends mail to `--to backend` WITHOUT anyone running reclaim -> auto-rebinds backend and delivers to `term_be_resumed`!
  const send2 = fx.runCli(
    ["mail", "quick-send", "--workspace", fx.wsDir, "--to", "backend", "--subject", "followup", "--body", "still here?"],
    pmEnvOld
  );
  assert.equal(send2.ok, true);
  assert.equal(send2.result.to, "term_be_resumed");
  assert.equal(readRoster(fx.runtimeDir).members[be.member_id].address, "term_be_resumed");

  // 4. PM closes old tab and manually resumes in `term_pm_manual_2` -> PM itself runs `mail quick-send` and auto-rebinds as PM!
  const st2 = fx.readState();
  st2.terminals = st2.terminals.filter((row) => row.handle !== pm.address);
  st2.agents = st2.agents.filter((a) => a.paneKey !== pm.pane_key);
  st2.terminals.push({
    handle: "term_pm_manual_2",
    worktreeId,
    worktreePath: fx.wsDir,
    executionHostId: "host_local_test",
    agentIdentity: pm.agent,
    ptyId: "pty_pm_new_2",
    incarnationId: "inc_pm_new_2",
    tabId: "tab_pm_new_2",
    leafId: "leaf_pm_new_2",
    connected: true,
    writable: true
  });
  st2.agents.push({
    kind: "terminal",
    agent: pm.agent,
    worktreeId,
    paneKey: "tab_pm_new_2:leaf_pm_new_2",
    tabId: "tab_pm_new_2",
    leafId: "leaf_pm_new_2",
    orcaSessionId: "orca_pm_1",
    state: "done"
  });
  fx.writeState(st2);

  const send3 = fx.runCli(
    ["mail", "quick-send", "--workspace", fx.wsDir, "--to", "backend", "--subject", "from resumed pm", "--body", "back online"],
    {
      ORCA_TERMINAL_HANDLE: "term_pm_manual_2",
      ORCA_PANE_KEY: "tab_pm_new_2:leaf_pm_new_2",
      ORCA_TAB_ID: "tab_pm_new_2",
      ORCA_WORKTREE_ID: worktreeId,
      ORCA_AGENT_SESSION_ID: "orca_pm_1"
    }
  );
  assert.equal(send3.ok, true);
  assert.equal(readRoster(fx.runtimeDir).members[pm.member_id].address, "term_pm_manual_2");
});

test("security guards block split-brain duplicate panes, active old terminals, /clear drift, retired sessions, and cross-worktree rebinds", async (t) => {
  const fx = makeTeamFixture(t);
  const openedPm = fx.runCli(["member", "open", "--workspace", fx.wsDir, "--role", "pm"], fx.routerEnv);
  const pm = openedPm.result.opened[0].member;
  const worktreeId = fx.readState().worktrees[0].worktreeId;

  // Bind PM session
  const bindPm = fx.runCli(
    ["session", "bind", "--workspace", fx.wsDir, "--member", pm.member_id, "--provider-session-id", "prov-pm-sec", "--orca-session-id", "orca_pm_sec"],
    fx.routerEnv
  );
  assert.equal(bindPm.ok, true);

  // 1. Same-terminal /clear reporting a DIFFERENT provider_session_id must report drift_detected and NOT overwrite!
  const driftRes = await reportAgentSession({
    homeDir: fx.homeDir,
    agent: pm.agent,
    providerSessionId: "prov-pm-after-clear",
    terminalHandle: pm.address,
    paneKey: pm.pane_key,
    worktreeId,
    cwd: fx.wsDir,
    allowHostLookup: false
  });
  assert.equal(driftRes.action, "drift_detected");
  assert.equal(readRoster(fx.runtimeDir).members[pm.member_id].provider_session_id, "prov-pm-sec");

  // 2. Old terminal STILL running agent -> hook auto-rebind in a second tab MUST be blocked!
  const st = fx.readState();
  st.terminals.push({
    handle: "term_pm_dup",
    worktreeId,
    worktreePath: fx.wsDir,
    executionHostId: "host_local_test",
    agentIdentity: pm.agent,
    ptyId: "pty_dup",
    incarnationId: "inc_dup",
    tabId: "tab_dup",
    leafId: "leaf_dup",
    connected: true,
    writable: true
  });
  st.agents.push(
    { kind: "terminal", agent: pm.agent, worktreeId, paneKey: pm.pane_key, orcaSessionId: "orca_pm_sec", state: "done" },
    { kind: "terminal", agent: pm.agent, worktreeId, paneKey: "tab_dup:leaf_dup", orcaSessionId: "orca_pm_sec", state: "done" }
  );
  fx.writeState(st);

  const dupRes = await reportAgentSession({
    homeDir: fx.homeDir,
    agent: pm.agent,
    providerSessionId: "prov-pm-sec",
    orcaSessionId: "orca_pm_sec",
    terminalHandle: "term_pm_dup",
    paneKey: "tab_dup:leaf_dup",
    worktreeId,
    cwd: fx.wsDir,
    env: fx.baseEnv
  });
  assert.equal(dupRes.action, "rebind_blocked");
  assert.equal(dupRes.reason, "session_duplicated_across_panes");
  assert.equal(readRoster(fx.runtimeDir).members[pm.member_id].address, pm.address);

  // 3. Retired member session MUST NEVER auto-rebind!
  const stClose = fx.readState();
  stClose.terminals = stClose.terminals.filter((row) => row.handle !== "term_pm_dup");
  stClose.agents = stClose.agents.filter((a) => a.paneKey !== "tab_dup:leaf_dup");
  fx.writeState(stClose);
  const closed = fx.runCli(["member", "close", "--workspace", fx.wsDir, "--member", pm.member_id], fx.routerEnv);
  assert.equal(closed.ok, true);

  const foundRetired = findBindableMemberBySession(readRoster(fx.runtimeDir), {
    agent: pm.agent,
    providerSessionId: "prov-pm-sec"
  });
  assert.equal(foundRetired.status, "retired");

  const retiredReport = await reportAgentSession({
    homeDir: fx.homeDir,
    agent: pm.agent,
    providerSessionId: "prov-pm-sec",
    terminalHandle: "term_pm_after_retire",
    paneKey: "tab_ret:leaf_ret",
    worktreeId,
    cwd: fx.wsDir,
    allowHostLookup: false
  });
  assert.equal(retiredReport.action, "retired");
});

test("session list, session bind, and member resume (dry-run & live) close old terminal, launch resume command, and rebind in place", async (t) => {
  const fx = makeTeamFixture(t);
  const openedBe = fx.runCli(["member", "open", "--workspace", fx.wsDir, "--role", "backend"], fx.routerEnv);
  const be = openedBe.result.opened[0].member;
  assert.equal(be.agent, "codex");

  // Bind native Codex session ID
  const bound = fx.runCli(
    ["session", "bind", "--workspace", fx.wsDir, "--role", "backend", "--provider-session-id", "01a27e27-codex-be", "--orca-session-id", "orca_be_resume"],
    fx.routerEnv
  );
  assert.equal(bound.ok, true);
  assert.equal(bound.result.provider_session_id, "01a27e27-codex-be");
  assert.equal(bound.result.resume_command, "codex resume '01a27e27-codex-be'");

  // session list exposes provider_session_id & resume_command
  const listed = fx.runCli(["session", "list", "--workspace", fx.wsDir], fx.routerEnv);
  assert.equal(listed.ok, true);
  const beRow = listed.result.bindings.find((b) => b.member_id === be.member_id);
  assert.ok(beRow);
  assert.equal(beRow.provider_session_id, "01a27e27-codex-be");
  assert.equal(beRow.resume_command, "codex resume '01a27e27-codex-be'");

  // member resume --dry-run previews command without closing or creating terminals
  const dry = fx.runCli(["member", "resume", "--workspace", fx.wsDir, "--role", "backend", "--dry-run"]);
  assert.equal(dry.ok, true);
  assert.equal(dry.result.dry_run, true);
  assert.match(dry.result.resume_command, /shell_environment_policy\.set\.ORCA_TERMINAL_HANDLE/);
  assert.match(dry.result.resume_command, /resume '01a27e27-codex-be'/);

  // Live member resume closes old terminal, creates new terminal running codex resume, and rebinds member in place!
  const resumed = fx.runCli(["member", "resume", "--workspace", fx.wsDir, "--role", "backend"], fx.routerEnv);
  assert.equal(resumed.ok, true);
  assert.equal(resumed.result.resumed, true);
  assert.equal(resumed.result.closed_old_terminal, true);
  assert.equal(resumed.result.member_id, be.member_id);
  assert.equal(resumed.result.seat_id, be.seat_id);
  assert.equal(resumed.result.previous_address, be.address);
  assert.notEqual(resumed.result.address, be.address);
  assert.equal(resumed.result.provider_session_id, "01a27e27-codex-be");

  const stAfter = fx.readState();
  assert.equal(stAfter.terminals.some((row) => row.handle === be.address), false, "old terminal should be closed");
  assert.equal(stAfter.createdTerminals.length, 1);
  assert.match(stAfter.createdTerminals[0].command, /resume '01a27e27-codex-be'/);

  // Management snapshot also surfaces provider_session_id and resume_command (read-only)
  const snap = await buildManagementSnapshot({ homeDir: fx.homeDir, includeHost: false });
  const mgmtBe = snap.teams[0].members.find((m) => m.member_id === be.member_id);
  assert.equal(mgmtBe.provider_session_id, "01a27e27-codex-be");
  assert.equal(mgmtBe.resume_command, "codex resume '01a27e27-codex-be'");
});

test("Codex P1 review guards: hook fail-closed, concurrent rebind/resume serialization, strict old-terminal checks, and routerless auth", async (t) => {
  const fx = makeTeamFixture(t);
  const openedPm = fx.runCli(["member", "open", "--workspace", fx.wsDir, "--role", "pm"], fx.routerEnv);
  const pm = openedPm.result.opened[0].member;
  const worktreeId = fx.readState().worktrees[0].worktreeId;
  const workspaceObj = {
    key: fx.wsKey,
    worktreeId,
    workspaceRoot: fx.wsDir,
    hostId: "host_local_test",
    address: { worktree: `id:${worktreeId}` }
  };

  assert.equal(
    fx.runCli(
      ["session", "bind", "--workspace", fx.wsDir, "--member", pm.member_id, "--provider-session-id", "agy-p1-pm", "--orca-session-id", "orca_p1_pm"],
      fx.routerEnv
    ).ok,
    true
  );

  // P1-1: Hook fails closed when host RPC fails (never commits rebind to nonexistent handle!)
  const failingClient = {
    terminalList: async () => { throw new Error("orca daemon offline"); },
    agentList: async () => { throw new Error("orca daemon offline"); },
    terminalShow: async () => { throw new Error("orca daemon offline"); }
  };
  const hookFail = await reportAgentSession({
    homeDir: fx.homeDir,
    agent: "antigravity",
    providerSessionId: "agy-p1-pm",
    terminalHandle: "term_never_existed",
    paneKey: "tab_fake:leaf_fake",
    worktreeId,
    cwd: fx.wsDir,
    orcaClient: failingClient
  });
  assert.equal(hookFail.action, "rebind_deferred");
  assert.equal(readRoster(fx.runtimeDir).members[pm.member_id].address, pm.address);

  // P1-3: resumeMemberSession treats failed agentList while old terminal is live as unknown (refuses to launch duplicate!)
  let createdCount = 0;
  const flakyAgentListClient = {
    terminalShow: async (h) => ({
      ok: true,
      result: { terminal: fx.readState().terminals.find((row) => row.handle === h) }
    }),
    agentList: async () => { throw new Error("agent list RPC failed"); },
    closeTerminal: async () => { throw new Error("should not close without verified agents"); },
    createTerminal: async () => { createdCount++; return { ok: true, result: { terminal: { handle: "term_dup" } } }; }
  };
  await assert.rejects(
    () =>
      resumeMemberSession({
        runtimeDir: fx.runtimeDir,
        orcaClient: flakyAgentListClient,
        workspace: workspaceObj,
        caller: { address: "term_sec_1", terminalHandle: "term_sec_1", surface: "terminal", role: "router" },
        memberId: pm.member_id,
        homeDir: fx.homeDir
      }),
    (err) => err?.code === "ERR_HOST_UNAVAILABLE"
  );
  assert.equal(createdCount, 0);

  // P1-4: resumeMemberSession verifies old terminal PTY/incarnation/session BEFORE closing (never kills recycled handle!)
  const stMismatch = fx.readState();
  const pmTerm = stMismatch.terminals.find((row) => row.handle === pm.address);
  const origPty = pmTerm.ptyId;
  const origInc = pmTerm.incarnationId;
  pmTerm.ptyId = "pty_different_session";
  pmTerm.incarnationId = "inc_different_session";
  fx.writeState(stMismatch);
  const mismatchCloseAttempt = fx.runCli(
    ["member", "resume", "--workspace", fx.wsDir, "--member", pm.member_id],
    fx.routerEnv,
    { expectFail: true }
  );
  assert.equal(mismatchCloseAttempt.ok, false);
  assert.equal(mismatchCloseAttempt.error.code, "ERR_TARGET_INSTANCE_MISMATCH");
  assert.equal(fx.readState().terminals.some((row) => row.handle === pm.address), true, "mismatched terminal must NOT be closed");
  // Restore original PTY/incarnation
  const stRestored = fx.readState();
  const pmTermR = stRestored.terminals.find((row) => row.handle === pm.address);
  pmTermR.ptyId = origPty;
  pmTermR.incarnationId = origInc;
  fx.writeState(stRestored);

  // P1-2: Two simultaneous resumeMemberSession calls are serialized via pending op reservation -> second fails ERR_RESUME_IN_PROGRESS!
  let releaseFirstClose;
  const firstCloseStarted = new Promise((resolve) => {
    releaseFirstClose = resolve;
  });
  let unblockFirstClose;
  const firstCloseGate = new Promise((resolve) => {
    unblockFirstClose = resolve;
  });
  let concurrentCreates = 0;
  const realFakeClient = createOrcaClient({ command: fx.fake.binPath, env: fx.baseEnv });
  const slowClient = {
    ...realFakeClient,
    closeTerminal: async (handle) => {
      releaseFirstClose();
      await firstCloseGate;
      return realFakeClient.closeTerminal(handle);
    },
    createTerminal: async (opts) => {
      concurrentCreates++;
      return realFakeClient.createTerminal(opts);
    }
  };
  const routerCaller = { address: "term_sec_1", terminalHandle: "term_sec_1", surface: "terminal", role: "router" };
  const resume1Promise = resumeMemberSession({
    runtimeDir: fx.runtimeDir,
    orcaClient: slowClient,
    workspace: workspaceObj,
    caller: routerCaller,
    memberId: pm.member_id,
    homeDir: fx.homeDir
  });
  await firstCloseStarted;
  await assert.rejects(
    () =>
      resumeMemberSession({
        runtimeDir: fx.runtimeDir,
        orcaClient: realFakeClient,
        workspace: workspaceObj,
        caller: routerCaller,
        memberId: pm.member_id,
        homeDir: fx.homeDir
      }),
    (err) => err?.code === "ERR_RESUME_IN_PROGRESS"
  );
  unblockFirstClose();
  const resume1 = await resume1Promise;
  assert.equal(resume1.resumed, true);
  assert.equal(concurrentCreates, 1);

  // P1-5: In a router-optional (router === null) workspace, an unrelated outsider terminal CANNOT run member resume!
  const rosterPath = path.join(fx.runtimeDir, "roster.json");
  const rNoRouter = readRoster(fx.runtimeDir);
  rNoRouter.router = null;
  atomicWriteJson(rosterPath, rNoRouter);
  const stOut = fx.readState();
  stOut.terminals.push({
    handle: "term_outsider_9",
    worktreeId,
    worktreePath: fx.wsDir,
    executionHostId: "host_local_test",
    agentIdentity: "claude",
    ptyId: "pty_out_9",
    incarnationId: "inc_out_9",
    tabId: "tab_out_9",
    leafId: "leaf_out_9",
    connected: true,
    writable: true
  });
  fx.writeState(stOut);
  const outsiderResume = fx.runCli(
    ["member", "resume", "--workspace", fx.wsDir, "--member", pm.member_id],
    { ORCA_TERMINAL_HANDLE: "term_outsider_9", ORCA_PANE_KEY: "tab_out_9:leaf_out_9", ORCA_WORKTREE_ID: worktreeId },
    { expectFail: true }
  );
  assert.equal(outsiderResume.ok, false);
  assert.equal(outsiderResume.error.code, "ERR_UNAUTHORIZED");

  // P1-6: Two concurrent caller rebinds with same native ID and delayed telemetry -> only ONE succeeds, second gets changed_concurrently!
  const currentPm = readRoster(fx.runtimeDir).members[pm.member_id];
  const stConc = fx.readState();
  stConc.terminals = stConc.terminals.filter((row) => row.handle !== currentPm.address);
  stConc.terminals.push(
    {
      handle: "term_race_1",
      worktreeId,
      worktreePath: fx.wsDir,
      executionHostId: "host_local_test",
      agentIdentity: "antigravity",
      ptyId: "pty_race_1",
      incarnationId: "inc_race_1",
      tabId: "tab_race_1",
      leafId: "leaf_race_1",
      connected: true,
      writable: true
    },
    {
      handle: "term_race_2",
      worktreeId,
      worktreePath: fx.wsDir,
      executionHostId: "host_local_test",
      agentIdentity: "antigravity",
      ptyId: "pty_race_2",
      incarnationId: "inc_race_2",
      tabId: "tab_race_2",
      leafId: "leaf_race_2",
      connected: true,
      writable: true
    }
  );
  fx.writeState(stConc);
  const [raceA, raceB] = await Promise.all([
    autoBindOrRebindCaller({
      runtimeDir: fx.runtimeDir,
      workspace: workspaceObj,
      callerWorkspace: workspaceObj,
      caller: {
        surface: "terminal",
        address: "term_race_1",
        terminalHandle: "term_race_1",
        ptyId: "pty_race_1",
        incarnationId: "inc_race_1",
        paneKey: "tab_race_1:leaf_race_1",
        tabId: "tab_race_1",
        leafId: "leaf_race_1",
        agent: "antigravity",
        providerSessionId: "agy-p1-pm",
        providerSessionAgent: "antigravity",
        sessionRef: "pty:pty_race_1:inc_race_1"
      },
      orcaClient: realFakeClient,
      homeDir: fx.homeDir
    }),
    autoBindOrRebindCaller({
      runtimeDir: fx.runtimeDir,
      workspace: workspaceObj,
      callerWorkspace: workspaceObj,
      caller: {
        surface: "terminal",
        address: "term_race_2",
        terminalHandle: "term_race_2",
        ptyId: "pty_race_2",
        incarnationId: "inc_race_2",
        paneKey: "tab_race_2:leaf_race_2",
        tabId: "tab_race_2",
        leafId: "leaf_race_2",
        agent: "antigravity",
        providerSessionId: "agy-p1-pm",
        providerSessionAgent: "antigravity",
        sessionRef: "pty:pty_race_2:inc_race_2"
      },
      orcaClient: realFakeClient,
      homeDir: fx.homeDir
    })
  ]);
  const raceActions = [raceA.action, raceB.action].sort();
  assert.deepEqual(raceActions, ["changed_concurrently", "rebound"]);
});

test("Codex P2 review fixes: session_ref alignment, contradictory/duplicate pins, early Claude/Pi observation, router shell mail rebind, and operator reclaim pin cleanup", async (t) => {
  const fx = makeTeamFixture(t);
  const openedPm = fx.runCli(["member", "open", "--workspace", fx.wsDir, "--role", "pm"], fx.routerEnv);
  const pm = openedPm.result.opened[0].member;
  const openedBe = fx.runCli(["member", "open", "--workspace", fx.wsDir, "--role", "backend"], fx.routerEnv);
  const be = openedBe.result.opened[0].member;
  const worktreeId = fx.readState().worktrees[0].worktreeId;
  const workspaceObj = {
    key: fx.wsKey,
    worktreeId,
    workspaceRoot: fx.wsDir,
    hostId: "host_local_test",
    address: { worktree: `id:${worktreeId}` }
  };

  assert.equal(
    fx.runCli(
      ["session", "bind", "--workspace", fx.wsDir, "--member", pm.member_id, "--provider-session-id", "agy-pm-p2", "--orca-session-id", "orca_pm_p2"],
      fx.routerEnv
    ).ok,
    true
  );

  // P2-2: Contradictory native ID on matching Orca ID is rejected as conflict (never overwrites!)
  const contradiction = findBindableMemberBySession(readRoster(fx.runtimeDir), {
    orcaSessionId: "orca_pm_p2",
    agent: "antigravity",
    providerSessionId: "agy-different-native"
  });
  assert.equal(contradiction.status, "conflict");
  assert.equal(contradiction.reason, "provider_session_mismatch");

  // P2-3: Caller first-pin checks session ownership under lock (another member cannot claim PM's pinned native session!)
  const dupCallerPin = await autoBindOrRebindCaller({
    runtimeDir: fx.runtimeDir,
    workspace: workspaceObj,
    callerWorkspace: workspaceObj,
    caller: {
      surface: "terminal",
      address: be.address,
      terminalHandle: be.address,
      ptyId: be.pty_id,
      incarnationId: be.incarnation_id,
      paneKey: be.pane_key,
      agent: "antigravity",
      providerSessionId: "agy-pm-p2",
      providerSessionAgent: "antigravity"
    },
    homeDir: fx.homeDir
  });
  assert.equal(dupCallerPin.action, "session_conflict");
  assert.equal(readRoster(fx.runtimeDir).members[be.member_id].provider_session_id, undefined);

  // P2-1: Hook rebind BEFORE Orca telemetry arrives STILL writes session_ref with `|sess:orca_pm_p2`, so strict sender resolves as PM!
  const st1 = fx.readState();
  st1.terminals = st1.terminals.filter((row) => row.handle !== pm.address);
  st1.terminals.push({
    handle: "term_pm_early_hook",
    worktreeId,
    worktreePath: fx.wsDir,
    executionHostId: "host_local_test",
    agentIdentity: "antigravity",
    ptyId: "pty_early_1",
    incarnationId: "inc_early_1",
    tabId: "tab_early_1",
    leafId: "leaf_early_1",
    connected: true,
    writable: true
  });
  fx.writeState(st1);
  const earlyHookRes = await reportAgentSession({
    homeDir: fx.homeDir,
    agent: "antigravity",
    providerSessionId: "agy-pm-p2",
    terminalHandle: "term_pm_early_hook",
    paneKey: "tab_early_1:leaf_early_1",
    worktreeId,
    cwd: fx.wsDir,
    orcaClient: createOrcaClient({ command: fx.fake.binPath, env: fx.baseEnv })
  });
  assert.equal(earlyHookRes.action, "rebound");
  const afterEarly = readRoster(fx.runtimeDir);
  assert.equal(afterEarly.members[pm.member_id].session_ref, "pty:pty_early_1:inc_early_1|sess:orca_pm_p2");
  const actor = resolveSenderActor(afterEarly, {
    surface: "terminal",
    address: "orca_session_id:orca_pm_p2",
    terminalHandle: "term_pm_early_hook",
    orcaSessionId: "orca_pm_p2",
    sessionRef: "pty:pty_early_1:inc_early_1|sess:orca_pm_p2"
  });
  assert.equal(actor.role, "pm");
  assert.equal(actor.member_id, pm.member_id);

  // P2-4: Early Claude SessionStart hook firing BEFORE `member join` is cached and pinned automatically upon join!
  const stJoin = fx.readState();
  stJoin.terminals.push({
    handle: "term_claude_early_join",
    worktreeId,
    worktreePath: fx.wsDir,
    executionHostId: "host_local_test",
    agentIdentity: "claude",
    ptyId: "pty_cj_1",
    incarnationId: "inc_cj_1",
    tabId: "tab_cj_1",
    leafId: "leaf_cj_1",
    connected: true,
    writable: true
  });
  fx.writeState(stJoin);
  const earlyClaude = await reportAgentSession({
    homeDir: fx.homeDir,
    agent: "claude",
    providerSessionId: "claude-early-join-uuid",
    providerSessionPath: "/tmp/claude-early.jsonl",
    terminalHandle: "term_claude_early_join",
    paneKey: "tab_cj_1:leaf_cj_1",
    worktreeId,
    cwd: fx.wsDir,
    allowHostLookup: false
  });
  assert.equal(earlyClaude.action, "unmatched");
  assert.equal(earlyClaude.cached, true);
  const joinedRev = fx.runCli(
    ["member", "join", "--workspace", fx.wsDir, "--role", "reviewer", "--worktree-mode", "local"],
    { ORCA_TERMINAL_HANDLE: "term_claude_early_join", ORCA_PANE_KEY: "tab_cj_1:leaf_cj_1", ORCA_WORKTREE_ID: worktreeId }
  );
  assert.equal(joinedRev.ok, true);
  assert.equal(readRoster(fx.runtimeDir).members[joinedRev.result.member.member_id].provider_session_id, "claude-early-join-uuid");

  // P2-6: Sending mail `--to router` when old router tab dropped to plain bash shell and resumed in a new tab auto-rebinds router!
  assert.equal(
    fx.runCli(["session", "bind", "--workspace", fx.wsDir, "--role", "router", "--orca-session-id", "orca_router_p2"], fx.routerEnv).ok,
    true
  );
  const stR = fx.readState();
  const oldRouterT = stR.terminals.find((row) => row.handle === "term_sec_1");
  oldRouterT.agentIdentity = null; // dropped back to plain bash shell!
  stR.terminals.push({
    handle: "term_router_resumed_p2",
    worktreeId,
    worktreePath: fx.wsDir,
    executionHostId: "host_local_test",
    agentIdentity: "claude",
    ptyId: "pty_rr_2",
    incarnationId: "inc_rr_2",
    tabId: "tab_rr_2",
    leafId: "leaf_rr_2",
    connected: true,
    writable: true
  });
  stR.agents.push({
    kind: "terminal",
    agent: "claude",
    worktreeId,
    paneKey: "tab_rr_2:leaf_rr_2",
    tabId: "tab_rr_2",
    leafId: "leaf_rr_2",
    orcaSessionId: "orca_router_p2",
    state: "done"
  });
  fx.writeState(stR);
  const mailToRouter = fx.runCli(
    ["mail", "quick-send", "--workspace", fx.wsDir, "--to", "router", "--subject", "ping", "--body", "find resumed router"],
    { ORCA_TERMINAL_HANDLE: be.address, ORCA_PANE_KEY: be.pane_key, ORCA_WORKTREE_ID: worktreeId }
  );
  assert.equal(mailToRouter.ok, true);
  assert.equal(mailToRouter.result.to, "term_router_resumed_p2");
  assert.equal(readRoster(fx.runtimeDir).router.address, "term_router_resumed_p2");

  // P2-7: Operator reclaim of dead Claude seat onto fresh Codex session clears stale Claude provider_session_* pins!
  const revId = joinedRev.result.member.member_id;
  const stOp = fx.readState();
  stOp.terminals = stOp.terminals.filter((row) => row.handle !== "term_claude_early_join");
  stOp.terminals.push({
    handle: "term_codex_fresh_reclaim",
    worktreeId,
    worktreePath: fx.wsDir,
    executionHostId: "host_local_test",
    agentIdentity: "codex",
    ptyId: "pty_cf_1",
    incarnationId: "inc_cf_1",
    tabId: "tab_cf_1",
    leafId: "leaf_cf_1",
    connected: true,
    writable: true
  });
  stOp.agents.push({
    kind: "terminal",
    agent: "codex",
    worktreeId,
    paneKey: "tab_cf_1:leaf_cf_1",
    tabId: "tab_cf_1",
    leafId: "leaf_cf_1",
    orcaSessionId: "orca_codex_fresh",
    state: "done"
  });
  fx.writeState(stOp);
  const opReclaimed = await reclaimSessionAsOperator({
    homeDir: fx.homeDir,
    orcaClient: createOrcaClient({ command: fx.fake.binPath, env: fx.baseEnv }),
    workspaceKey: fx.wsKey,
    targetAddress: "term_codex_fresh_reclaim",
    deadMemberId: revId
  });
  assert.equal(opReclaimed.reclaimed, true);
  const afterOpRec = readRoster(fx.runtimeDir).members[revId];
  assert.equal(afterOpRec.agent, "codex");
  assert.equal(afterOpRec.provider_session_id, undefined);
  assert.equal(afterOpRec.provider_session_agent, undefined);
});

test("Codex P1-7 & P2-8 keepalive guards: truncated snapshot refuses rebind; sole enabled unverified member triggers recovery", async (t) => {
  const fx = makeTeamFixture(t);
  const openedPm = fx.runCli(["member", "open", "--workspace", fx.wsDir, "--role", "pm"], fx.routerEnv);
  const pm = openedPm.result.opened[0].member;
  const worktreeId = fx.readState().worktrees[0].worktreeId;
  assert.equal(
    fx.runCli(["session", "bind", "--workspace", fx.wsDir, "--member", pm.member_id, "--orca-session-id", "orca_ka_pm"], fx.routerEnv).ok,
    true
  );

  // Configure keepalive ONLY for pm (not router)
  const kaCfg = path.join(fx.homeDir, ".agents", "orca-team", "config.json");
  const curCfg = JSON.parse(fs.readFileSync(kaCfg, "utf8"));
  curCfg.keepalive = { default_minutes: 30, roles: ["pm"] };
  atomicWriteJson(kaCfg, curCfg);

  // P1-7: Truncated terminalList omitting old live terminal must NEVER rebind!
  const truncatedClient = {
    terminalList: async () => ({
      ok: true,
      result: {
        truncated: true,
        totalCount: 2,
        terminals: [
          {
            handle: "term_pm_dup_trunc",
            worktreeId,
            worktreePath: fx.wsDir,
            executionHostId: "host_local_test",
            agentIdentity: "antigravity",
            ptyId: "pty_dt",
            incarnationId: "inc_dt",
            tabId: "tab_dt",
            leafId: "leaf_dt",
            connected: true,
            writable: true
          }
        ]
      }
    }),
    agentList: async () => ({
      ok: true,
      result: {
        agents: [
          { kind: "terminal", agent: "antigravity", worktreeId, paneKey: "tab_dt:leaf_dt", orcaSessionId: "orca_ka_pm", state: "done" }
        ]
      }
    })
  };
  const tickTrunc = await runKeepaliveTick({
    homeDir: fx.homeDir,
    orcaClient: truncatedClient,
    now: Date.now(),
    dryRun: false
  });
  assert.equal(tickTrunc.host_queried, true);
  assert.equal(tickTrunc.session_sync.rebound.length, 0);
  assert.equal(readRoster(fx.runtimeDir).members[pm.member_id].address, pm.address);

  // P2-8: Sole enabled monitored member is `unverified` -> keepalive STILL queries host and recovers resumed session!
  const rosterPath = path.join(fx.runtimeDir, "roster.json");
  const rUnv = readRoster(fx.runtimeDir);
  rUnv.members[pm.member_id].status = "unverified";
  atomicWriteJson(rosterPath, rUnv);

  const stRec = fx.readState();
  stRec.terminals = stRec.terminals.filter((row) => row.handle !== pm.address);
  stRec.terminals.push({
    handle: "term_pm_recovered_ka",
    worktreeId,
    worktreePath: fx.wsDir,
    executionHostId: "host_local_test",
    agentIdentity: "antigravity",
    ptyId: "pty_ka_rec",
    incarnationId: "inc_ka_rec",
    tabId: "tab_ka_rec",
    leafId: "leaf_ka_rec",
    connected: true,
    writable: true
  });
  stRec.agents.push({
    kind: "terminal",
    agent: "antigravity",
    worktreeId,
    paneKey: "tab_ka_rec:leaf_ka_rec",
    tabId: "tab_ka_rec",
    leafId: "leaf_ka_rec",
    orcaSessionId: "orca_ka_pm",
    state: "done"
  });
  fx.writeState(stRec);

  const tickRec = await runKeepaliveTick({
    homeDir: fx.homeDir,
    orcaClient: createOrcaClient({ command: fx.fake.binPath, env: fx.baseEnv }),
    now: Date.now(),
    dryRun: false
  });
  assert.equal(tickRec.host_queried, true);
  assert.equal(tickRec.session_sync.rebound.length, 1);
  assert.equal(readRoster(fx.runtimeDir).members[pm.member_id].address, "term_pm_recovered_ka");
  assert.equal(readRoster(fx.runtimeDir).members[pm.member_id].status, "active");
});

test("Codex P2-5, P2-9 & P2-10 fixes: Codex non-shifting uninstall, PowerShell/cmd resume commands, and Windows backslash hook recognition", (t) => {
  // P2-9: PowerShell and cmd.exe resume commands
  const psCodex = buildResumeCommand({
    agent: "codex",
    providerSessionId: "01a27e27-win",
    forOrcaTerminal: true,
    platform: "win32"
  });
  assert.equal(psCodex.shell, "powershell");
  assert.equal(psCodex.create_terminal_shell, "powershell.exe");
  assert.match(psCodex.shell_command, /\$env:ORCA_TERMINAL_HANDLE/);
  assert.match(psCodex.shell_command, /resume '01a27e27-win'/);

  const cmdCodex = buildResumeCommand({
    agent: "codex",
    providerSessionId: "01a27e27-cmd",
    forOrcaTerminal: true,
    shell: "cmd",
    platform: "win32"
  });
  assert.equal(cmdCodex.shell, "cmd");
  assert.equal(cmdCodex.create_terminal_shell, "cmd.exe");
  assert.match(cmdCodex.shell_command, /%ORCA_TERMINAL_HANDLE%/);
  assert.match(cmdCodex.shell_command, /resume "01a27e27-cmd"/);

  // P2-5: Uninstalling Codex hook when another hook was appended AFTER orca-team preserves trailing hook index!
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "orca-hooks-p2-"));
  t.after(() => fs.rmSync(tmpHome, { recursive: true, force: true }));
  const codexHooksPath = path.join(tmpHome, ".codex", "hooks.json");
  fs.mkdirSync(path.dirname(codexHooksPath), { recursive: true });
  fs.writeFileSync(
    codexHooksPath,
    JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: "echo first" }] }] } }, null, 2)
  );
  setupSessionHooks({ skillRoot: SKILL_ROOT, homeDir: tmpHome, targets: ["codex"], apply: true });
  // Another tool appends a hook at index 2 AFTER orca-team (at index 1)
  const withTrailing = JSON.parse(fs.readFileSync(codexHooksPath, "utf8"));
  withTrailing.hooks.SessionStart.push({ hooks: [{ type: "command", command: "echo trailing-hook" }] });
  fs.writeFileSync(codexHooksPath, JSON.stringify(withTrailing, null, 2));

  setupSessionHooks({ skillRoot: SKILL_ROOT, homeDir: tmpHome, targets: ["codex"], apply: true, remove: true });
  const afterRemove = JSON.parse(fs.readFileSync(codexHooksPath, "utf8"));
  assert.equal(afterRemove.hooks.SessionStart.length, 3);
  assert.deepEqual(afterRemove.hooks.SessionStart[1], { hooks: [] }, "inert placeholder keeps trailing index unchanged");
  assert.equal(afterRemove.hooks.SessionStart[2].hooks[0].command, "echo trailing-hook");

  // Re-installing reuses slot 1 without shifting index 2!
  setupSessionHooks({ skillRoot: SKILL_ROOT, homeDir: tmpHome, targets: ["codex"], apply: true });
  const afterReinstall = JSON.parse(fs.readFileSync(codexHooksPath, "utf8"));
  assert.equal(afterReinstall.hooks.SessionStart.length, 3);
  assert.equal(afterReinstall.hooks.SessionStart[2].hooks[0].command, "echo trailing-hook");
  assert.match(afterReinstall.hooks.SessionStart[1].hooks[0].command, /session-hook\.mjs/);

  // P2-10: Windows backslash command paths are recognized by inspect, idempotent install, and uninstall!
  const winHome = fs.mkdtempSync(path.join(os.tmpdir(), "orca-hooks-win-"));
  t.after(() => fs.rmSync(winHome, { recursive: true, force: true }));
  const winWrapper = path.join(winHome, ".agents", "orca-team", "hooks", "session-hook.mjs");
  fs.mkdirSync(path.dirname(winWrapper), { recursive: true });
  fs.writeFileSync(winWrapper, "// wrapper\n");
  const claudeSettings = path.join(winHome, ".claude", "settings.json");
  fs.mkdirSync(path.dirname(claudeSettings), { recursive: true });
  fs.writeFileSync(
    claudeSettings,
    JSON.stringify({
      hooks: {
        SessionStart: [
          {
            matcher: "^(startup|resume|clear|compact|fork)$",
            hooks: [{ type: "command", command: `"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\dev\\.agents\\orca-team\\hooks\\session-hook.mjs" claude`, timeout: 10 }]
          }
        ]
      }
    }, null, 2)
  );
  const inspectedWin = inspectSessionHooks({ homeDir: winHome });
  assert.equal(inspectedWin.targets.claude.installed, true);
  const removedWin = setupSessionHooks({ skillRoot: SKILL_ROOT, homeDir: winHome, targets: ["claude"], apply: true, remove: true });
  assert.equal(removedWin.results[0].status, "removed");
  assert.equal(JSON.parse(fs.readFileSync(claudeSettings, "utf8")).hooks.SessionStart.length, 0);
});

test("Codex Round-2 review fixes: uncertain createTerminal retains reservation, mail blocked during resume, stale snapshot rollback blocked, --shell forwarded, retired/conflict/hook-group guards", async (t) => {
  // R2 P2-1: buildCreateTerminalArgs forwards --shell
  const argv = buildCreateTerminalArgs({
    worktree: "id:wt_1",
    title: "be",
    command: 'codex resume "s1"',
    shell: "cmd.exe",
    keepOpen: true
  });
  const shellIdx = argv.indexOf("--shell");
  assert.ok(shellIdx > 0);
  assert.equal(argv[shellIdx + 1], "cmd.exe");

  // R2 P2-7: Reapplying setupSessionHooks preserves unrelated handlers in the same Codex/Claude group!
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "orca-hooks-r2-"));
  t.after(() => fs.rmSync(tmpHome, { recursive: true, force: true }));
  setupSessionHooks({ skillRoot: SKILL_ROOT, homeDir: tmpHome, targets: ["codex"], apply: true });
  const codexPath = path.join(tmpHome, ".codex", "hooks.json");
  const curHooks = JSON.parse(fs.readFileSync(codexPath, "utf8"));
  curHooks.hooks.SessionStart[0].hooks.push({ type: "command", command: "echo user-co-handler" });
  fs.writeFileSync(codexPath, JSON.stringify(curHooks, null, 2));
  setupSessionHooks({ skillRoot: SKILL_ROOT, homeDir: tmpHome, targets: ["codex"], apply: true });
  const afterReapply = JSON.parse(fs.readFileSync(codexPath, "utf8"));
  assert.equal(afterReapply.hooks.SessionStart[0].hooks.length, 2);
  assert.equal(afterReapply.hooks.SessionStart[0].hooks[1].command, "echo user-co-handler");

  const fx = makeTeamFixture(t);
  const openedPm = fx.runCli(["member", "open", "--workspace", fx.wsDir, "--role", "pm"], fx.routerEnv);
  const pm = openedPm.result.opened[0].member;
  const openedBe = fx.runCli(["member", "open", "--workspace", fx.wsDir, "--role", "backend"], fx.routerEnv);
  const be = openedBe.result.opened[0].member;
  const worktreeId = fx.readState().worktrees[0].worktreeId;
  const workspaceObj = {
    key: fx.wsKey,
    worktreeId,
    workspaceRoot: fx.wsDir,
    hostId: "host_local_test",
    address: { worktree: `id:${worktreeId}` }
  };

  assert.equal(
    fx.runCli(["session", "bind", "--workspace", fx.wsDir, "--member", pm.member_id, "--provider-session-id", "agy-r2-pm", "--orca-session-id", "orca_r2_pm"], fx.routerEnv).ok,
    true
  );

  // R2 P2-2: bindMemberSession rejects conflict ownership (another member's Orca ID + different native ID) even with --force!
  const conflictBind = fx.runCli(
    ["session", "bind", "--workspace", fx.wsDir, "--member", be.member_id, "--provider-session-id", "codex-other", "--orca-session-id", "orca_r2_pm", "--force"],
    fx.routerEnv,
    { expectFail: true }
  );
  assert.equal(conflictBind.ok, false);
  assert.equal(conflictBind.error.code, "ERR_SESSION_ALREADY_BOUND");

  // R2 P2-3: Combining active member's Orca ID with a retired member's native ID returns conflict (not unique!)
  const rWithRetired = readRoster(fx.runtimeDir);
  rWithRetired.members.mem_retired_r2 = {
    member_id: "mem_retired_r2",
    seat_id: "seat_old",
    role: "backend",
    agent: "codex",
    surface: "terminal",
    address: "term_old_ret",
    provider_session_id: "codex-retired-99",
    provider_session_agent: "codex",
    status: "retired",
    retired_at: new Date().toISOString()
  };
  rWithRetired.members[be.member_id].orca_session_id = "orca_be_active_r2";
  const retiredConflict = findBindableMemberBySession(rWithRetired, {
    orcaSessionId: "orca_be_active_r2",
    agent: "codex",
    providerSessionId: "codex-retired-99"
  });
  assert.equal(retiredConflict.status, "conflict");
  assert.equal(retiredConflict.reason, "retired_session_conflict");

  // R2 P2-6: Deferred hook rebind caches observation for later recovery!
  const deferredHook = await reportAgentSession({
    homeDir: fx.homeDir,
    agent: "antigravity",
    providerSessionId: "agy-r2-pm",
    terminalHandle: "term_deferred_claude",
    paneKey: "tab_def:leaf_def",
    worktreeId,
    cwd: fx.wsDir,
    allowHostLookup: false
  });
  assert.equal(deferredHook.action, "rebind_deferred");
  assert.equal(deferredHook.cached, true);
  const recoveredObs = lookupEarlySessionObservation({
    homeDir: fx.homeDir,
    terminalHandle: "term_deferred_claude",
    agent: "antigravity"
  });
  assert.equal(recoveredObs?.providerSessionId, "agy-r2-pm");

  // R2 P1-2 & R2 P2-5: Active member_resume reservation blocks BOTH mail AND host-sync auto-pinning!
  const resOpId = "op_resume_test_block";
  beginPendingOp(fx.runtimeDir, {
    op_id: resOpId,
    kind: "member_resume",
    member_id: be.member_id,
    seat_id: be.seat_id,
    address: be.address
  });
  await assert.rejects(
    () =>
      sendLightMail({
        ctx: { runtimeDir: fx.runtimeDir, orcaClient: createOrcaClient({ command: fx.fake.binPath, env: fx.baseEnv }) },
        recipient: be,
        subject: "mid-resume",
        body: "should block"
      }),
    (err) => err?.code === "ERR_RECIPIENT_NOT_DELIVERABLE"
  );
  const syncDuringResume = await autoSyncAndRebindTeamFromHost({
    runtimeDir: fx.runtimeDir,
    workspace: workspaceObj,
    terminals: fx.readState().terminals,
    agents: [
      { kind: "terminal", agent: "codex", worktreeId, paneKey: be.pane_key, orcaSessionId: "orca_be_during_resume", state: "done" }
    ],
    homeDir: fx.homeDir
  });
  assert.equal(syncDuringResume.pinned.length, 0);
  assert.equal(readRoster(fx.runtimeDir).members[be.member_id].orca_session_id, null);
  finishPendingOp(fx.runtimeDir, resOpId);

  // R2 P1-3: Host sync with an older snapshot refuses rolling back a member to an obsolete handle!
  const preSnapFp = captureRosterFingerprints(readRoster(fx.runtimeDir));
  const rosterPath = path.join(fx.runtimeDir, "roster.json");
  const rMoved = readRoster(fx.runtimeDir);
  rMoved.members[pm.member_id].previous_endpoints = [{ address: "term_pm_first_resume" }];
  rMoved.members[pm.member_id].address = "term_pm_second_resume";
  rMoved.members[pm.member_id].terminal_handle = "term_pm_second_resume";
  atomicWriteJson(rosterPath, rMoved);
  const staleSync = await autoSyncAndRebindTeamFromHost({
    runtimeDir: fx.runtimeDir,
    workspace: workspaceObj,
    expectedFingerprints: preSnapFp,
    terminals: [
      {
        handle: "term_pm_first_resume",
        worktreeId,
        worktreePath: fx.wsDir,
        executionHostId: "host_local_test",
        agentIdentity: "antigravity",
        ptyId: "pty_first",
        incarnationId: "inc_first",
        tabId: "tab_first",
        leafId: "leaf_first",
        connected: true,
        writable: true
      }
    ],
    agents: [
      { kind: "terminal", agent: "antigravity", worktreeId, paneKey: "tab_first:leaf_first", orcaSessionId: "orca_r2_pm", state: "done" }
    ],
    homeDir: fx.homeDir
  });
  assert.equal(staleSync.rebound.length, 0);
  assert.equal(readRoster(fx.runtimeDir).members[pm.member_id].address, "term_pm_second_resume");

  // R2 P1-1: Lost createTerminal reply retains reservation (launch_outcome: unknown) and blocks retry!
  const lostReplyClient = {
    terminalShow: async () => ({ ok: false, error: { code: "terminal_not_found", message: "gone" } }),
    agentList: async () => ({ ok: true, result: { agents: [] } }),
    createTerminal: async () => { throw new Error("IPC reply timed out after spawn"); },
    closeTerminal: async () => ({ ok: true, result: { closed: true } })
  };
  await assert.rejects(
    () =>
      resumeMemberSession({
        runtimeDir: fx.runtimeDir,
        orcaClient: lostReplyClient,
        workspace: workspaceObj,
        caller: { address: "term_sec_1", terminalHandle: "term_sec_1", surface: "terminal", role: "router" },
        memberId: pm.member_id,
        homeDir: fx.homeDir
      }),
    /IPC reply timed out/
  );
  const pendingAfterLost = readPendingOps(fx.runtimeDir);
  const retainedOp = Object.values(pendingAfterLost.ops || {}).find(
    (op) => op.kind === "member_resume" && op.member_id === pm.member_id && op.launch_outcome === "unknown"
  );
  assert.ok(retainedOp, "uncertain launch outcome MUST retain member_resume pending op");
  assert.equal(readRoster(fx.runtimeDir).members[pm.member_id].unverified_reason, "resume_launch_outcome_unknown");
  // Immediate retry is blocked with ERR_RESUME_IN_PROGRESS!
  await assert.rejects(
    () =>
      resumeMemberSession({
        runtimeDir: fx.runtimeDir,
        orcaClient: createOrcaClient({ command: fx.fake.binPath, env: fx.baseEnv }),
        workspace: workspaceObj,
        caller: { address: "term_sec_1", terminalHandle: "term_sec_1", surface: "terminal", role: "router" },
        memberId: pm.member_id,
        homeDir: fx.homeDir
      }),
    (err) => err?.code === "ERR_RESUME_IN_PROGRESS"
  );

  // R3 P2-2: Once complete verified host listings confirm ZERO unknown live terminals, reconcileRoster clears the resolved unknown resume op!
  const stClean = fx.readState();
  stClean.terminals = stClean.terminals.filter((row) => row.handle === "term_sec_1");
  stClean.agents = [];
  fx.writeState(stClean);
  const recClear = await reconcileRoster({
    runtimeDir: fx.runtimeDir,
    orcaClient: createOrcaClient({ command: fx.fake.binPath, env: fx.baseEnv }),
    workspace: workspaceObj,
    caller: { address: "term_sec_1", terminalHandle: "term_sec_1", surface: "terminal", role: "router" },
    homeDir: fx.homeDir
  });
  assert.equal(recClear.cleared_dead_ops.includes(retainedOp.op_id), true);
  assert.equal(Object.keys(readPendingOps(fx.runtimeDir).ops || {}).length, 0);
});

test("Codex Round-3 fixes: reconcile honors resume reservation, A->B->A tab return allowed, and mixed-group Claude/Codex uninstall preserves unrelated handlers & indices", async (t) => {
  // R3 P2-4 & R3 P2-5: Mixed-group uninstall preserves unrelated Claude & Codex handlers and Codex handler indices!
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "orca-hooks-r3-"));
  t.after(() => fs.rmSync(tmpHome, { recursive: true, force: true }));
  setupSessionHooks({ skillRoot: SKILL_ROOT, homeDir: tmpHome, targets: ["claude", "codex"], apply: true });
  const claudePath = path.join(tmpHome, ".claude", "settings.json");
  const codexPath = path.join(tmpHome, ".codex", "hooks.json");
  const cl = JSON.parse(fs.readFileSync(claudePath, "utf8"));
  cl.hooks.SessionStart[0].hooks.push({ type: "command", command: "echo claude-user-handler" });
  fs.writeFileSync(claudePath, JSON.stringify(cl, null, 2));
  const cx = JSON.parse(fs.readFileSync(codexPath, "utf8"));
  cx.hooks.SessionStart[0].hooks.push({ type: "command", command: "echo codex-user-handler" });
  fs.writeFileSync(codexPath, JSON.stringify(cx, null, 2));

  setupSessionHooks({ skillRoot: SKILL_ROOT, homeDir: tmpHome, targets: ["claude", "codex"], apply: true, remove: true });
  const clAfter = JSON.parse(fs.readFileSync(claudePath, "utf8"));
  assert.equal(clAfter.hooks.SessionStart.length, 1);
  assert.equal(clAfter.hooks.SessionStart[0].hooks.length, 1);
  assert.equal(clAfter.hooks.SessionStart[0].hooks[0].command, "echo claude-user-handler");

  const cxAfter = JSON.parse(fs.readFileSync(codexPath, "utf8"));
  assert.equal(cxAfter.hooks.SessionStart.length, 1);
  assert.equal(cxAfter.hooks.SessionStart[0].hooks.length, 2, "inert placeholder preserves index 1 for codex-user-handler");
  assert.equal(cxAfter.hooks.SessionStart[0].hooks[1].command, "echo codex-user-handler");
  assert.equal(inspectSessionHooks({ homeDir: tmpHome }).targets.codex.installed, false);
  // Re-install reuses index 0 without shifting index 1!
  setupSessionHooks({ skillRoot: SKILL_ROOT, homeDir: tmpHome, targets: ["codex"], apply: true });
  const cxReinstall = JSON.parse(fs.readFileSync(codexPath, "utf8"));
  assert.equal(cxReinstall.hooks.SessionStart[0].hooks.length, 2);
  assert.match(cxReinstall.hooks.SessionStart[0].hooks[0].command, /session-hook\.mjs/);
  assert.equal(cxReinstall.hooks.SessionStart[0].hooks[1].command, "echo codex-user-handler");

  const fx = makeTeamFixture(t);
  const openedPm = fx.runCli(["member", "open", "--workspace", fx.wsDir, "--role", "pm"], fx.routerEnv);
  const pm = openedPm.result.opened[0].member;
  const worktreeId = fx.readState().worktrees[0].worktreeId;
  const workspaceObj = {
    key: fx.wsKey,
    worktreeId,
    workspaceRoot: fx.wsDir,
    hostId: "host_local_test",
    address: { worktree: `id:${worktreeId}` }
  };

  // R3 P2-1: reconcileRoster does NOT mutate/pin a member reserved by an active member_resume op!
  const stPin = fx.readState();
  stPin.agents.push({
    kind: "terminal",
    agent: "antigravity",
    worktreeId,
    paneKey: pm.pane_key,
    tabId: pm.tab_id,
    leafId: pm.leaf_id,
    orcaSessionId: "orca_arrived_during_resume",
    state: "done"
  });
  fx.writeState(stPin);
  beginPendingOp(fx.runtimeDir, {
    op_id: "op_resume_active_r3",
    kind: "member_resume",
    member_id: pm.member_id,
    seat_id: pm.seat_id,
    address: pm.address
  });
  await reconcileRoster({
    runtimeDir: fx.runtimeDir,
    orcaClient: createOrcaClient({ command: fx.fake.binPath, env: fx.baseEnv }),
    workspace: workspaceObj,
    caller: { address: "term_sec_1", terminalHandle: "term_sec_1", surface: "terminal", role: "router" },
    homeDir: fx.homeDir
  });
  assert.equal(readRoster(fx.runtimeDir).members[pm.member_id].orca_session_id, null, "reconcile must not pin during active resume reservation");
  finishPendingOp(fx.runtimeDir, "op_resume_active_r3");

  // R3 P2-3: Legitimate A -> B -> A return to a previously used open shell tab is allowed!
  assert.equal(
    fx.runCli(["session", "bind", "--workspace", fx.wsDir, "--member", pm.member_id, "--provider-session-id", "agy-aba-1"], fx.routerEnv).ok,
    true
  );
  const realFakeClient = createOrcaClient({ command: fx.fake.binPath, env: fx.baseEnv });
  // Move A -> B (A drops to plain shell)
  const stAB = fx.readState();
  stAB.agents = [];
  stAB.terminals.find((row) => row.handle === pm.address).agentIdentity = null;
  stAB.terminals.push({
    handle: "term_tab_B",
    worktreeId,
    worktreePath: fx.wsDir,
    executionHostId: "host_local_test",
    agentIdentity: "antigravity",
    ptyId: "pty_B",
    incarnationId: "inc_B",
    tabId: "tab_B",
    leafId: "leaf_B",
    connected: true,
    writable: true
  });
  fx.writeState(stAB);
  const moveAB = await autoBindOrRebindCaller({
    runtimeDir: fx.runtimeDir,
    workspace: workspaceObj,
    callerWorkspace: workspaceObj,
    caller: {
      surface: "terminal",
      address: "term_tab_B",
      terminalHandle: "term_tab_B",
      ptyId: "pty_B",
      incarnationId: "inc_B",
      paneKey: "tab_B:leaf_B",
      agent: "antigravity",
      providerSessionId: "agy-aba-1",
      providerSessionAgent: "antigravity"
    },
    orcaClient: realFakeClient,
    homeDir: fx.homeDir
  });
  assert.equal(moveAB.action, "rebound");
  assert.equal(readRoster(fx.runtimeDir).members[pm.member_id].address, "term_tab_B");

  // Move B -> A (B closes, user resumes back inside still-open tab A!)
  const stBA = fx.readState();
  stBA.terminals = stBA.terminals.filter((row) => row.handle !== "term_tab_B");
  stBA.terminals.find((row) => row.handle === pm.address).agentIdentity = "antigravity";
  fx.writeState(stBA);
  const moveBA = await autoBindOrRebindCaller({
    runtimeDir: fx.runtimeDir,
    workspace: workspaceObj,
    callerWorkspace: workspaceObj,
    caller: {
      surface: "terminal",
      address: pm.address,
      terminalHandle: pm.address,
      ptyId: pm.pty_id,
      incarnationId: pm.incarnation_id,
      paneKey: pm.pane_key,
      agent: "antigravity",
      providerSessionId: "agy-aba-1",
      providerSessionAgent: "antigravity"
    },
    orcaClient: realFakeClient,
    homeDir: fx.homeDir
  });
  assert.equal(moveBA.action, "rebound");
  assert.equal(readRoster(fx.runtimeDir).members[pm.member_id].address, pm.address);
});

test("setup link installs matching CLI session hooks by default and supports --no-hooks opt-out", (t) => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "orca-link-hooks-"));
  t.after(() => fs.rmSync(tmpHome, { recursive: true, force: true }));

  // Dry-run plans both links and matching session hooks without writing files
  const preview = setupLink({
    skillRoot: SKILL_ROOT,
    homeDir: tmpHome,
    targets: ["claude", "codex"],
    apply: false,
    env: {}
  });
  assert.equal(preview.applied, false);
  assert.ok(preview.session_hooks);
  assert.deepEqual(preview.session_hooks.results.map((r) => [r.target, r.status]), [
    ["claude", "planned_install"],
    ["codex", "planned_install"]
  ]);
  assert.equal(inspectSessionHooks({ homeDir: tmpHome, env: {} }).targets.claude.installed, false);

  // --no-hooks via CLI skips hook installation while still linking skills
  const noHooksOut = JSON.parse(
    execFileSync(
      process.execPath,
      [CLI_SCRIPT, "setup", "link", "--target", "claude", "--no-hooks", "--apply", "--json"],
      { env: { ...process.env, HOME: tmpHome, CLAUDE_CONFIG_DIR: "" }, encoding: "utf8" }
    )
  );
  assert.equal(noHooksOut.ok, true);
  assert.equal(noHooksOut.result.session_hooks, undefined);
  assert.equal(inspectSessionHooks({ homeDir: tmpHome, env: {} }).targets.claude.installed, false);

  // Default apply installs matching Claude + Codex hooks without touching Antigravity/Pi
  const applied = setupLink({
    skillRoot: SKILL_ROOT,
    homeDir: tmpHome,
    targets: ["claude", "codex"],
    apply: true,
    env: {}
  });
  assert.equal(applied.applied, true);
  assert.deepEqual(applied.session_hooks.results.map((r) => [r.target, r.status]), [
    ["claude", "installed"],
    ["codex", "installed"]
  ]);
  const insp = inspectSessionHooks({ homeDir: tmpHome, env: {} });
  assert.equal(insp.targets.claude.installed, true);
  assert.equal(insp.targets.codex.installed, true);
  assert.equal(insp.targets.antigravity.installed, false);
  assert.equal(insp.targets.pi.installed, false);
});
