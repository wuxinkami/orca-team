import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isDesignArtifactPath, normalizeWorkspacePath, pathCovers, pathsOverlap, safeJoinUnder } from "../skills/orca-team/lib/core/paths.mjs";
import {
  deriveWorkspaceKey,
  resolveWorkspaceFromRows,
  fetchAllWorktreePsRows,
  inspectTerminalInstance,
  isTerminalLive,
  verifyLiveCaller
} from "../skills/orca-team/lib/workspace.mjs";
import {
  acquireWorkspaceLock,
  withWorkspaceLock,
  atomicWriteJson,
  beginPendingOp,
  finishPendingOp,
  assertRuntimeConsistent
} from "../skills/orca-team/lib/lock.mjs";

test("core paths preserve segment boundaries, resolve new children, and confine design and runtime paths", () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "orca-path-"));
  const workspaceRoot = path.join(base, "workspace");
  const outside = path.join(base, "outside");
  fs.mkdirSync(workspaceRoot);
  fs.mkdirSync(outside);
  fs.mkdirSync(path.join(workspaceRoot, "docs"));
  fs.symlinkSync("docs", path.join(workspaceRoot, "alias"));
  fs.symlinkSync(outside, path.join(workspaceRoot, "foreign"));
  assert.equal(normalizeWorkspacePath("alias/new/file", { workspaceRoot }), "docs/new/file");
  assert.equal(normalizeWorkspacePath("..notes.md", { workspaceRoot }), "..notes.md");
  assert.throws(() => normalizeWorkspacePath("foreign/new", { workspaceRoot }), { code: "ERR_PATH_OUTSIDE_WORKSPACE" });
  assert.throws(() => normalizeWorkspacePath("foreign/../outside/new", { workspaceRoot }), { code: "ERR_PATH_OUTSIDE_WORKSPACE" });
  assert.equal(pathCovers("src/app", "src/apple"), false);
  assert.equal(pathsOverlap("src/app/view", "src/app"), true);
  assert.equal(isDesignArtifactPath("docs/spec"), true);
  for (const name of [".", "docs2", "GLOSSARY.md/code", "docs/../src/app"]) assert.equal(isDesignArtifactPath(name), false);
  assert.throws(() => safeJoinUnder(workspaceRoot, "foreign", "file"), { code: "ERR_PATH_ESCAPE" });
  assert.throws(() => safeJoinUnder(workspaceRoot, "../outside", "file"), { code: "ERR_PATH_ESCAPE" });
  assert.equal(safeJoinUnder(workspaceRoot, "snapshots", "one.json"), path.join(fs.realpathSync(workspaceRoot), "snapshots", "one.json"));
});

test("deriveWorkspaceKey distinguishes repo-backed worktree rows from native folder rows and never fabricates folder:<repo.id>", () => {
  const repoBackedRow = {
    kind: "worktree",
    repoId: "repo_abc",
    path: "/tmp/demo-1",
    isMainWorktree: true,
    hostId: "host_linux_1",
    identity: { key: "host_linux_1::wt_inst_999" },
    address: { environment: "local", worktree: "id:repo_abc::/tmp/demo-1" }
  };

  const nativeFolderRow = {
    workspaceKind: "folder-workspace",
    worktreeId: "folder:fld_777",
    worktreePath: "/tmp/plain-folder",
    hostId: "host_linux_1",
    address: { environment: "local", worktree: "folder:fld_777" }
  };

  const k1 = deriveWorkspaceKey({ installationId: "inst_42", row: repoBackedRow });
  const k2 = deriveWorkspaceKey({ installationId: "inst_42", row: nativeFolderRow });

  assert.notEqual(k1.key, k2.key);
  assert.ok(!k1.canonicalId.includes("folder:repo_abc"));
  assert.equal(k1.address.worktree, "id:repo_abc::/tmp/demo-1");
  assert.equal(k2.canonicalId, "inst_42|folder|host_linux_1|folder:fld_777");
  assert.equal(k2.address.worktree, "folder:fld_777");

  // Missing verified installationId must fail instead of fabricating "local"
  assert.throws(
    () => deriveWorkspaceKey({ installationId: "", row: repoBackedRow }),
    (err) => err.code === "ERR_UNVERIFIED_INSTALLATION"
  );
});

test("resolveWorkspaceFromRows handles repo-backed folder match, rejects address:null and ambiguity", () => {
  const rows = [
    {
      kind: "worktree",
      repoId: "repo_demo",
      path: "/tmp/demo-a",
      isMainWorktree: true,
      hostId: "h1",
      worktreeInstanceId: "inst_a",
      address: { environment: "local", worktree: "id:repo_demo::/tmp/demo-a" }
    },
    {
      kind: "worktree",
      repoId: "repo_demo",
      path: "/tmp/demo-a-wt2",
      isMainWorktree: false,
      hostId: "h1",
      worktreeInstanceId: "inst_b",
      address: { environment: "local", worktree: "id:repo_demo::/tmp/demo-a-wt2" }
    }
  ];

  const resolved = resolveWorkspaceFromRows({
    installationId: "orca_inst_1",
    rows,
    repoId: "repo_demo",
    workspacePath: "/tmp/demo-a",
    hostId: "h1",
    requireMainWorktree: true
  });
  assert.equal(resolved.address.worktree, "id:repo_demo::/tmp/demo-a");
  assert.equal(resolved.canonicalId, "orca_inst_1|worktree|wt2:h1:inst_a");

  // address: null must fail
  assert.throws(
    () => resolveWorkspaceFromRows({
      installationId: "orca_inst_1",
      rows: [{ ...rows[0], address: null }],
      workspacePath: "/tmp/demo-a"
    }),
    (err) => err.code === "ERR_WORKSPACE_ADDRESS_NULL"
  );
});

test("verifyLiveCaller verifies terminal/chat session against host (official tabId+leafId without paneKey) and rejects spoofed or external callers", async () => {
  // Mirrors real Orca v1.4.290 terminal list/show shape: tabId + leafId, NO paneKey property, and NO status.caller when no injected session ID!
  const fakeOrca = {
    status: async () => ({
      ok: true,
      result: { app: { running: true }, runtime: { state: "running", runtimeId: "rt_1" } }
    }),
    terminalShow: async (h) => ({
      ok: true,
      result: {
        terminal: h === "term_sec_1"
          ? { handle: "term_sec_1", worktreeId: "r1::/tmp/demo", executionHostId: "h1", agentIdentity: "claude", ptyId: "pty_1", incarnationId: "inc_1", tabId: "tab_9", leafId: "leaf_3", connected: true }
          : null
      }
    }),
    terminalList: async () => ({
      ok: true,
      result: {
        terminals: [
          {
            handle: "term_sec_1",
            worktreeId: "r1::/tmp/demo",
            executionHostId: "h1",
            agentIdentity: "claude",
            ptyId: "pty_1",
            incarnationId: "inc_1",
            tabId: "tab_9",
            leafId: "leaf_3",
            connected: true
          }
        ]
      }
    }),
    agentList: async () => ({
      ok: true,
      result: { agents: [] }
    })
  };

  // Host caller refusal (caller.live: false) MUST reject immediately
  await assert.rejects(
    () => verifyLiveCaller({
      orcaClient: { ...fakeOrca, status: async () => ({ ok: true, result: { caller: { live: false, refusal: { code: "consumer_fenced", message: "fenced" } } } }) },
      env: { ORCA_TERMINAL_HANDLE: "term_sec_1", ORCA_PANE_KEY: "tab_9:leaf_3" },
      expectedWorktree: "id:r1::/tmp/demo",
      expectedHostId: "h1"
    }),
    (err) => err.code === "ERR_CALLER_UNVERIFIED"
  );

  // External shell without env/caller -> rejected
  await assert.rejects(
    () => verifyLiveCaller({
      orcaClient: fakeOrca,
      env: {},
      expectedWorktree: "id:r1::/tmp/demo",
      expectedHostId: "h1"
    }),
    (err) => err.code === "ERR_CALLER_UNVERIFIED"
  );

  // Bare ORCA_TERMINAL_HANDLE WITHOUT cross-verifying ORCA_PANE_KEY or host session caller -> REJECTED!
  await assert.rejects(
    () => verifyLiveCaller({
      orcaClient: fakeOrca,
      env: { ORCA_TERMINAL_HANDLE: "term_sec_1" },
      expectedWorktree: "id:r1::/tmp/demo",
      expectedHostId: "h1"
    }),
    (err) => err.code === "ERR_CALLER_UNVERIFIED"
  );

  // Mismatched ORCA_PANE_KEY -> REJECTED with ERR_CALLER_CONFLICT!
  await assert.rejects(
    () => verifyLiveCaller({
      orcaClient: fakeOrca,
      env: { ORCA_TERMINAL_HANDLE: "term_sec_1", ORCA_PANE_KEY: "tab_9:leaf_wrong" },
      expectedWorktree: "id:r1::/tmp/demo",
      expectedHostId: "h1"
    }),
    (err) => err.code === "ERR_CALLER_CONFLICT"
  );

  // Unmatched ORCA_AGENT_SESSION_ID even when host status.caller is absent -> REJECTED with ERR_CALLER_CONFLICT!
  await assert.rejects(
    () => verifyLiveCaller({
      orcaClient: fakeOrca,
      env: { ORCA_TERMINAL_HANDLE: "term_sec_1", ORCA_PANE_KEY: "tab_9:leaf_3", ORCA_AGENT_SESSION_ID: "ghost_sess_99" },
      expectedWorktree: "id:r1::/tmp/demo",
      expectedHostId: "h1"
    }),
    (err) => err.code === "ERR_CALLER_CONFLICT"
  );

  // Valid live terminal (NO paneKey on terminal row, composed from tabId:leafId = "tab_9:leaf_3") -> VERIFIED!
  const verified = await verifyLiveCaller({
    orcaClient: fakeOrca,
    env: { ORCA_TERMINAL_HANDLE: "term_sec_1", ORCA_PANE_KEY: "tab_9:leaf_3" },
    expectedWorktree: "id:r1::/tmp/demo",
    expectedHostId: "h1"
  });
  assert.equal(verified.address, "term_sec_1");
  assert.equal(verified.deliverableAddress, "term_sec_1");
  assert.equal(verified.terminalHandle, "term_sec_1");
  assert.equal(verified.paneKey, "tab_9:leaf_3");
  assert.equal(verified.ptyId, "pty_1");
  assert.equal(verified.incarnationId, "inc_1");
  assert.equal(verified.sessionRef, "pty:pty_1:inc_1");

  // Terminal with verified injected ORCA_AGENT_SESSION_ID: deliverableAddress stays term_sec_1, mail address is orca_session_id:<id>!
  const injectedOrca = {
    ...fakeOrca,
    status: async () => ({ ok: true, result: { caller: { live: true, orcaSessionId: "sess_live_1" } } }),
    agentList: async () => ({
      ok: true,
      result: { agents: [{ kind: "terminal", agent: "codex", paneKey: "tab_9:leaf_3", worktreeId: "r1::/tmp/demo", orcaSessionId: "sess_live_1" }] }
    })
  };
  const verifiedInjected = await verifyLiveCaller({
    orcaClient: injectedOrca,
    env: { ORCA_TERMINAL_HANDLE: "term_sec_1", ORCA_PANE_KEY: "tab_9:leaf_3", ORCA_AGENT_SESSION_ID: "sess_live_1" },
    expectedWorktree: "id:r1::/tmp/demo",
    expectedHostId: "h1"
  });
  assert.equal(verifiedInjected.address, "orca_session_id:sess_live_1");
  assert.equal(verifiedInjected.deliverableAddress, "term_sec_1");
  assert.equal(verifiedInjected.terminalHandle, "term_sec_1");
  assert.equal(verifiedInjected.sessionRef, "pty:pty_1:inc_1|sess:sess_live_1");

  // Wrong workspace -> rejected even if terminal handle + canonical paneKey match
  await assert.rejects(
    () => verifyLiveCaller({
      orcaClient: fakeOrca,
      env: { ORCA_TERMINAL_HANDLE: "term_sec_1", ORCA_PANE_KEY: "tab_9:leaf_3" },
      expectedWorktree: "id:other::/tmp/other",
      expectedHostId: "h1"
    }),
    (err) => err.code === "ERR_CALLER_WRONG_WORKSPACE"
  );
});

test("coordination lock never breaks a live lock, safely reclaims dead locks even with dual competing reclaimers, and leaves unverifiable locks untouched", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "orca-lock-"));

  // 1. Live lock held by current PID cannot be broken
  const lock1 = acquireWorkspaceLock(dir, { opId: "op_live" });
  assert.throws(
    () => acquireWorkspaceLock(dir, { opId: "op_intruder" }),
    (err) => err.code === "ERR_LOCK_HELD"
  );
  lock1.release();

  // 2. Unverifiable lock (different hostname) must NEVER be deleted
  const lockPath = path.join(dir, ".lock");
  fs.writeFileSync(lockPath, JSON.stringify({ pid: 999999, hostname: "other-host-xyz", op_id: "op_remote", nonce: "n_remote", started_at: new Date().toISOString() }));
  assert.throws(
    () => acquireWorkspaceLock(dir, { opId: "op_local" }),
    (err) => err.code === "ERR_LOCK_UNVERIFIABLE"
  );
  assert.ok(fs.existsSync(lockPath), "unverifiable remote lock must remain intact");
  fs.unlinkSync(lockPath);

  // 3. Dead lock with dual competing reclaimers: exactly ONE wins, second NEVER deletes winner's fresh lock
  const deadPid = 2147483000;
  fs.writeFileSync(lockPath, JSON.stringify({ pid: deadPid, hostname: os.hostname(), op_id: "op_dead", nonce: "n_dead", started_at: "2026-01-01T00:00:00Z" }));

  const results = await Promise.allSettled([
    Promise.resolve().then(() => acquireWorkspaceLock(dir, { opId: "reclaimer_A", isPidAlive: (p) => p === process.pid ? "alive" : "dead" })),
    Promise.resolve().then(() => acquireWorkspaceLock(dir, { opId: "reclaimer_B", isPidAlive: (p) => p === process.pid ? "alive" : "dead" }))
  ]);

  const winners = results.filter((r) => r.status === "fulfilled");
  const losers = results.filter((r) => r.status === "rejected");
  assert.equal(winners.length, 1);
  assert.equal(losers.length, 1);
  assert.equal(losers[0].reason.code, "ERR_LOCK_HELD");
  assert.ok(fs.existsSync(lockPath), "winner's fresh lock must still exist on disk");
  const holder = JSON.parse(fs.readFileSync(lockPath, "utf8"));
  assert.equal(holder.op_id, winners[0].value.opId);
  winners[0].value.release();
});

test("scoped pending-ops clears only own op_id, allows legitimate in-flight ops, and freezes on cross-table crash inconsistency", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "orca-pending-"));

  // Legitimate concurrent pending ops
  beginPendingOp(dir, { op_id: "op_1", kind: "mail_send", pid: process.pid, hostname: os.hostname() });
  beginPendingOp(dir, { op_id: "op_2", kind: "member_spawn", pid: process.pid, hostname: os.hostname() });

  // Active legitimate pending ops do NOT trigger ERR_RUNTIME_INCONSISTENT
  assert.doesNotThrow(() => assertRuntimeConsistent(dir, { isPidAlive: () => "alive" }));

  // Finishing op_1 removes ONLY op_1
  finishPendingOp(dir, "op_1");
  const pending = JSON.parse(fs.readFileSync(path.join(dir, "pending-ops.json"), "utf8"));
  assert.equal(pending.ops.op_1, undefined);
  assert.ok(pending.ops.op_2);
  finishPendingOp(dir, "op_2");

  // Cross-table crash inconsistency: write-claim locked with handoff_id that roster seat does not match -> FREEZE
  atomicWriteJson(path.join(dir, "roster.json"), {
    schema_version: 1,
    seats: { s1: { seat_id: "s1", current_member_id: "m1", handoff_id: null } },
    members: { m1: { member_id: "m1", seat_id: "s1", status: "active" } }
  });
  atomicWriteJson(path.join(dir, "write-claims.json"), {
    schema_version: 1,
    claims: { pkt_1: { packet_id: "pkt_1", seat_id: "s1", status: "handoff_locked", handoff_id: "ho_orphan" } }
  });
  assert.throws(
    () => assertRuntimeConsistent(dir),
    (err) => err.code === "ERR_RUNTIME_INCONSISTENT"
  );

  // Dead crashed cross-table pending op -> FREEZE
  atomicWriteJson(path.join(dir, "write-claims.json"), { schema_version: 1, claims: {} });
  beginPendingOp(dir, { op_id: "op_crashed", kind: "handoff_complete", pid: 999999, hostname: os.hostname() });
  assert.throws(
    () => assertRuntimeConsistent(dir, { isPidAlive: () => "dead" }),
    (err) => err.code === "ERR_RUNTIME_INCONSISTENT"
  );
  finishPendingOp(dir, "op_crashed");

  // Half-committed handoff complete (new active superseded claim while seat still has handoff_id) -> FREEZE
  atomicWriteJson(path.join(dir, "roster.json"), {
    schema_version: 1,
    seats: { s1: { seat_id: "s1", current_member_id: "m1", handoff_id: "ho_half" } },
    members: {
      m1: { member_id: "m1", seat_id: "s1", status: "retired" },
      m2: { member_id: "m2", seat_id: "s1", status: "pending_verification" }
    }
  });
  atomicWriteJson(path.join(dir, "write-claims.json"), {
    schema_version: 1,
    claims: {
      pkt_new: { packet_id: "pkt_new", seat_id: "s1", recipient_member_id: "m2", recipient_managed: true, status: "active", supersedes_packet_id: "pkt_old" }
    }
  });
  assert.throws(
    () => assertRuntimeConsistent(dir),
    (err) => err.code === "ERR_RUNTIME_INCONSISTENT"
  );
});

test("fetchAllWorktreePsRows expands truncated listings using --limit totalCount and preserves installationId", async () => {
  const calls = [];
  const fakeOrca = {
    worktreePs: async (extra) => {
      calls.push(extra);
      if (extra.length === 0) {
        return { ok: true, result: { installationId: "inst_real_9", truncated: true, totalCount: 3, worktrees: [{ worktreeId: "w1" }] } };
      }
      return { ok: true, result: { installationId: "inst_real_9", truncated: false, totalCount: 3, worktrees: [{ worktreeId: "w1" }, { worktreeId: "w2" }, { worktreeId: "w3" }] } };
    }
  };
  const res = await fetchAllWorktreePsRows(fakeOrca);
  assert.equal(res.installationId, "inst_real_9");
  assert.equal(res.rows.length, 3);
  assert.deepEqual(calls, [[], ["--limit", "3"]]);
});

test("core and Orca host modules have no cycles or imports from business modules", () => {
  const libRoot = new URL("../skills/orca-team/lib/", import.meta.url);
  const visited = new Set();
  function inspect(url, parents) {
    if (parents.includes(url.href)) assert.fail(`Circular import: ${[...parents, url.href].join(", ")}`);
    if (visited.has(url.href)) return;
    const source = fs.readFileSync(url, "utf8");
    for (const [, specifier] of source.matchAll(/(?:from\s+|^import\s*)["']([^"']+)["']/gm)) {
      if (specifier.startsWith("node:")) continue;
      const dependency = new URL(specifier, url);
      const inLayer = dependency.href.startsWith(new URL("core/", libRoot).href) ||
        (url.href.startsWith(new URL("orca/", libRoot).href) && dependency.href.startsWith(new URL("orca/", libRoot).href));
      assert.ok(inLayer, `${url.pathname} cannot import ${specifier}`);
      inspect(dependency, [...parents, url.href]);
    }
    visited.add(url.href);
  }
  for (const layer of ["core/", "orca/"]) {
    const dir = new URL(layer, libRoot);
    for (const filename of fs.readdirSync(dir).filter(name => name.endsWith(".mjs"))) inspect(new URL(filename, dir), []);
  }
});

test("isTerminalLive and verifyLiveCaller allow connected background orphaned Orca tabs while rejecting dead or unwritable ones", async () => {
  assert.equal(isTerminalLive({ connected: true, writable: true, orphaned: true }), true);
  assert.equal(isTerminalLive({ connected: true, orphaned: false }), true);
  assert.equal(isTerminalLive({ connected: false, writable: true, orphaned: false }), false);
  assert.equal(isTerminalLive({ connected: false, writable: true, orphaned: true }), false);
  assert.equal(isTerminalLive({ connected: true, writable: false, orphaned: true }), false);
  assert.equal(isTerminalLive({ connected: true, sleeping: true, orphaned: false }), false);
  assert.equal(isTerminalLive({ orphaned: true }), false);
  assert.equal(isTerminalLive({ connected: false, live: true }), false);

  const makeClient = (termRow) => ({
    status: async () => ({ ok: true, result: { app: { running: true }, runtime: { state: "running", runtimeId: "rt_bg" } } }),
    terminalShow: async (h) => ({ ok: true, result: { terminal: h === termRow.handle ? termRow : null } }),
    terminalList: async () => ({ ok: true, result: { terminals: [termRow] } }),
    agentList: async () => ({
      ok: true,
      result: {
        agents: [
          {
            kind: "terminal",
            terminalHandle: termRow.handle,
            tabId: termRow.tabId,
            leafId: termRow.leafId,
            agent: "codex",
            orcaSessionId: "sess_bg_1"
          }
        ]
      }
    })
  });

  // Live background Orca Desktop tab: connected:true, writable:true, orphaned:true, paneRuntimeId:-1
  const bgRow = {
    handle: "term_bg_1",
    worktreeId: "r1::/tmp/demo",
    executionHostId: "h1",
    agentIdentity: "codex",
    ptyId: "pty_bg",
    incarnationId: "inc_bg",
    tabId: "tab_bg",
    leafId: "leaf_bg",
    connected: true,
    writable: true,
    orphaned: true,
    paneRuntimeId: -1
  };
  const verified = await verifyLiveCaller({
    orcaClient: makeClient(bgRow),
    env: { ORCA_TERMINAL_HANDLE: "term_bg_1", ORCA_PANE_KEY: "tab_bg:leaf_bg", ORCA_TAB_ID: "tab_bg", ORCA_WORKTREE_ID: "r1::/tmp/demo" },
    expectedWorktree: "id:r1::/tmp/demo",
    expectedHostId: "h1"
  });
  assert.equal(verified.address, "term_bg_1");
  assert.equal(verified.orcaSessionId, "sess_bg_1");

  // inspectTerminalInstance must preserve live:false when orphaned lacks explicit connected:true
  const stubInst = await inspectTerminalInstance(makeClient({ ...bgRow, connected: undefined, writable: true, orphaned: true }), "term_bg_1");
  assert.equal(stubInst.live, false);
  assert.equal(isTerminalLive(stubInst), false);
  const liveBgInst = await inspectTerminalInstance(makeClient(bgRow), "term_bg_1");
  assert.equal(liveBgInst.live, true);
  assert.equal(isTerminalLive(liveBgInst), true);

  // Disconnected, unwritable, sleeping, or ambiguous-orphaned callers remain rejected
  for (const badRow of [
    { ...bgRow, connected: false },
    { ...bgRow, writable: false },
    { ...bgRow, sleeping: true },
    { ...bgRow, connected: undefined, orphaned: true }
  ]) {
    await assert.rejects(
      () => verifyLiveCaller({
        orcaClient: makeClient(badRow),
        env: { ORCA_TERMINAL_HANDLE: "term_bg_1" },
        expectedWorktree: "id:r1::/tmp/demo",
        expectedHostId: "h1"
      }),
      { code: "ERR_CALLER_UNVERIFIED" }
    );
  }
});
