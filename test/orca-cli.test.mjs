import test from "node:test";
import assert from "node:assert/strict";
import { parseCliArgs } from "../skills/orca-team/lib/core/cli-args.mjs";

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  AGENT_CAPABILITIES,
  expandAgentModelsCatalog,
  normalizeAgentModelEffort,
  normalizeSurface,
  resolveOrcaCli,
  validateLaunchPreferences,
  buildLaunchArgs,
  buildCloseTerminalArgs,
  buildCloseWorktreeTerminalsArgs,
  buildSendMailArgs,
  buildReplyMailArgs,
  parseMailReceipt,
  buildWorktreeCreateArgs,
  verifyLaunchReceipt,
  verifyPositiveStopEvidence,
  createOrcaClient
} from "../skills/orca-team/lib/orca-cli.mjs";

const EXPECTED_DUAL = [
  "claude", "codex", "antigravity", "pi", "omp",
  "opencode", "cursor", "grok", "copilot", "codebuddy"
];
const EXPECTED_TERMINAL_ONLY = ["muse"];
const EXPECTED_CHAT_ONLY = ["dsh"];
const EXPECTED_NO_MODEL = [
  "aider", "goose", "amp", "kilo", "kiro", "crush", "aug", "cline", "kimi",
  "qwen-code", "droid", "hermes", "trae", "zcode", "continue", "devin", "rovo",
  "openclaw", "mistral-vibe", "autohand", "codebuff", "freebuff", "command-code",
  "ante", "prime-agent", "reasonix", "jcode", "openclaude", "opencode2",
  "mimo-code", "qoder", "qoder-cn", "claude-agent-teams"
];

test("CLI options support repeatable strings, booleans, equals syntax and a literal tail; misspellings fail", () => {
  const spec = { options: { path: { type: "string", multiple: true }, json: { type: "boolean" } } };
  const result = parseCliArgs(["claim", "--json", "--path=a,b", "--path", "b=c", "--", "--unknown"], spec);
  assert.deepEqual(result.positionals, ["claim", "--unknown"]);
  assert.deepEqual(result.flags, { json: true, path: "b=c" });
  assert.deepEqual(result.multi.path, ["a,b", "b=c"]);
  assert.deepEqual(result.values, { json: true, path: ["a,b", "b=c"] });
  assert.equal(parseCliArgs(["--json=false"], spec).flags.json, false);
  assert.throws(() => parseCliArgs(["--jsoon"], spec), err => err.code === "ERR_UNKNOWN_FLAG" && err.details.allowed.includes("json"));
  assert.throws(() => parseCliArgs(["--path", "--json"], spec), { code: "ERR_MISSING_ARG" });
  assert.throws(() => parseCliArgs(["--json=yes"], spec), { code: "ERR_INVALID_ARG" });
});

test("45 official Orca v1.4.290 agent IDs match research/01 exact capability groups", () => {
  const allIds = Object.keys(AGENT_CAPABILITIES);
  assert.equal(allIds.length, 45);
  assert.equal(AGENT_CAPABILITIES.gemini, undefined, "gemini is not a v1.4.290 official ID");

  for (const id of EXPECTED_DUAL) {
    assert.equal(AGENT_CAPABILITIES[id]?.launchModel, "both", `${id} should be dual-surface`);
  }
  for (const id of EXPECTED_TERMINAL_ONLY) {
    assert.equal(AGENT_CAPABILITIES[id]?.launchModel, "terminal", `${id} should be terminal-only`);
  }
  for (const id of EXPECTED_CHAT_ONLY) {
    assert.equal(AGENT_CAPABILITIES[id]?.launchModel, "chat", `${id} should be chat-only`);
  }
  for (const id of EXPECTED_NO_MODEL) {
    assert.equal(AGENT_CAPABILITIES[id]?.launchModel, "none", `${id} should not support launch-time model`);
  }
});

test("validateLaunchPreferences enforces per-agent model/effort/surface rules", () => {
  // effort without model always fails
  assert.throws(
    () => validateLaunchPreferences({ agent: "codex", surface: "terminal", effort: "high" }),
    (err) => err.code === "ERR_UNSUPPORTED_EFFORT"
  );

  // 33 no-model agents allow bare agent ID, reject model
  assert.doesNotThrow(() => validateLaunchPreferences({ agent: "amp", surface: "terminal" }));
  assert.throws(
    () => validateLaunchPreferences({ agent: "amp", surface: "terminal", model: "sonnet" }),
    (err) => err.code === "ERR_UNSUPPORTED_MODEL"
  );

  // dsh only supports model in chat; muse only in terminal
  assert.throws(
    () => validateLaunchPreferences({ agent: "dsh", surface: "terminal", model: "deepseek-r1" }),
    (err) => err.code === "ERR_UNSUPPORTED_MODEL_SURFACE"
  );
  assert.doesNotThrow(() => validateLaunchPreferences({ agent: "dsh", surface: "chat", model: "deepseek-r1" }));
  assert.throws(
    () => validateLaunchPreferences({ agent: "muse", surface: "chat", model: "m1" }),
    (err) => err.code === "ERR_UNSUPPORTED_MODEL_SURFACE"
  );
  assert.doesNotThrow(() => validateLaunchPreferences({ agent: "muse", surface: "terminal", model: "m1" }));

  // antigravity folds thinking effort into the launch model suffix (e.g. gemini-4-neon-xhigh), leaves --effort empty, and rejects conflicting suffixes.
  assert.deepEqual(
    validateLaunchPreferences({ agent: "antigravity", surface: "terminal", model: "gemini-4-neon-xhigh" }).model,
    "gemini-4-neon-xhigh"
  );
  assert.deepEqual(
    normalizeAgentModelEffort({ agent: "antigravity", model: "gemini-4-neon", effort: "xhigh" }),
    { model: "gemini-4-neon-xhigh", effort: null, folded: true }
  );
  assert.deepEqual(
    buildLaunchArgs({ agent: "antigravity", surface: "terminal", model: "gemini-4-neon", effort: "xhigh" }),
    ["agent", "launch", "--agent", "antigravity", "--surface", "terminal", "--model", "gemini-4-neon-xhigh", "--json"]
  );
  assert.throws(
    () => validateLaunchPreferences({ agent: "antigravity", surface: "terminal", model: "gemini-4-neon-low", effort: "high" }),
    (err) => err.code === "ERR_CONFLICTING_EFFORT"
  );
  const agyMatched = validateLaunchPreferences({ agent: "antigravity", surface: "terminal", model: "gemini-4-neon-high", effort: "high" });
  assert.equal(agyMatched.model, "gemini-4-neon-high");
  assert.equal(agyMatched.effort, null);

  // expandAgentModelsCatalog expands Orca antigravity base models with their real efforts into directly launchable suffixed IDs.
  assert.deepEqual(
    expandAgentModelsCatalog("antigravity", [
      { id: "gemini-4-neon", efforts: [{ value: "low" }, { value: "xhigh" }] },
      { id: "gemini-4-carbon", efforts: [{ value: "high" }] },
      { id: "gemini-pro-orchestrator-neon", efforts: [] },
      { id: "gemini-4-hydrogen-xhigh" }
    ]),
    ["gemini-4-neon-low", "gemini-4-neon-xhigh", "gemini-4-carbon-high", "gemini-pro-orchestrator-neon", "gemini-4-hydrogen-xhigh"]
  );

  // pi requires provider/id format; opencode rejects effort
  assert.throws(
    () => validateLaunchPreferences({ agent: "pi", surface: "terminal", model: "claude-sonnet" }),
    (err) => err.code === "ERR_INVALID_MODEL_FORMAT"
  );
  assert.doesNotThrow(() =>
    validateLaunchPreferences({ agent: "pi", surface: "terminal", model: "anthropic/claude-sonnet", effort: "high" })
  );
  assert.throws(
    () => validateLaunchPreferences({ agent: "opencode", surface: "terminal", model: "openai/gpt-5", effort: "high" }),
    (err) => err.code === "ERR_UNSUPPORTED_EFFORT"
  );
});

test("resolveOrcaCli follows official priority and never falls back to bare orca outside Orca on Linux", () => {
  // 1. ORCA_CLI_COMMAND always wins
  assert.equal(
    resolveOrcaCli({
      platform: "linux",
      env: { ORCA_CLI_COMMAND: "/custom/orca-cli", ORCA_TERMINAL_HANDLE: "term_1" },
      hostConfig: { orca_cli_path: "/opt/stably-orca/resources/bin/orca-ide" }
    }).command,
    "/custom/orca-cli"
  );

  // 2. ORCA_DEV_REPO_ROOT -> orca-dev
  assert.equal(
    resolveOrcaCli({
      platform: "linux",
      env: { ORCA_DEV_REPO_ROOT: "/work/orca" },
      hostConfig: { orca_cli_path: "/opt/stably-orca/resources/bin/orca-ide" }
    }).command,
    "orca-dev"
  );

  // 3. Managed Orca session uses managed `orca` and does NOT let external host.json override it
  const managed = resolveOrcaCli({
    platform: "linux",
    env: { ORCA_TERMINAL_HANDLE: "term_abc" },
    hostConfig: { orca_cli_path: "/opt/stably-orca/resources/bin/orca-ide" }
  });
  assert.equal(managed.command, "orca");
  assert.equal(managed.source, "managed_session");

  // 4. External Linux uses host.json first, else orca-ide, NEVER bare `orca`
  const extHost = resolveOrcaCli({
    platform: "linux",
    env: {},
    hostConfig: { orca_cli_path: "/opt/stably-orca/resources/bin/orca-ide" },
    existsSync: (p) => p === "/opt/stably-orca/resources/bin/orca-ide"
  });
  assert.equal(extHost.command, "/opt/stably-orca/resources/bin/orca-ide");

  assert.throws(
    () => resolveOrcaCli({
      platform: "linux",
      env: {},
      hostConfig: {},
      which: () => null,
      existsSync: () => false
    }),
    (err) => err.code === "ERR_CLI_NOT_FOUND"
  );

  // 5. Windows mail rejects orca.cmd
  assert.throws(
    () => resolveOrcaCli({
      platform: "win32",
      env: { ORCA_CLI_COMMAND: "C:\\orca\\orca.cmd" },
      forMail: true
    }),
    (err) => err.code === "ERR_UNSAFE_WIN_MAIL_CLI"
  );
});

test("argv command builders enforce Orca v1.4.290 exact flag rules", () => {
  const launchArgs = buildLaunchArgs({
    agent: "codex",
    surface: "terminal",
    model: "gpt-6.2-astra",
    effort: "high",
    worktree: "id:repo1::/tmp/demo",
    environment: "local",
    prompt: "schema: orca-team/packet/v1\n\nhello"
  });
  assert.ok(launchArgs.includes("--prompt"));
  assert.ok(!launchArgs.includes("--body-file"));
  assert.ok(!launchArgs.includes("--focus"));
  assert.ok(launchArgs.includes("--json"));

  // Single terminal close MUST NOT include --worktree, --tab, or --all
  const closeArgs = buildCloseTerminalArgs("term_xyz");
  assert.deepEqual(closeArgs, ["terminal", "close", "--terminal", "term_xyz", "--json"]);
  assert.throws(() => buildCloseTerminalArgs("orca_session_id:abc"), (e) => e.code === "ERR_NOT_TERMINAL_HANDLE");

  // orchestration send requires non-empty subject and forbids worker_done / heartbeat
  assert.throws(
    () => buildSendMailArgs({ to: "term_1", type: "question", subject: "   ", bodyFile: "/tmp/b.txt" }),
    (e) => e.code === "ERR_EMPTY_SUBJECT"
  );
  assert.throws(
    () => buildSendMailArgs({ to: "term_1", type: "worker_done", subject: "done", bodyFile: "/tmp/b.txt" }),
    (e) => e.code === "ERR_FORBIDDEN_MAIL_TYPE"
  );
  assert.throws(
    () => buildSendMailArgs({ to: "term_1", type: "heartbeat", subject: "hb", bodyFile: "/tmp/b.txt" }),
    (e) => e.code === "ERR_FORBIDDEN_MAIL_TYPE"
  );
  const sendArgs = buildSendMailArgs({
    to: "term_1",
    type: "question",
    subject: "dispatch:pkt_1",
    bodyFile: "/tmp/b.txt",
    retryRequest: "req_1"
  });
  assert.ok(sendArgs.includes("--subject") && sendArgs.includes("dispatch:pkt_1"));
  assert.ok(sendArgs.includes("--body-file") && sendArgs.includes("/tmp/b.txt"));
  assert.ok(sendArgs.includes("--retry-request") && sendArgs.includes("req_1"));

  // reply omits --from and passes --id + --body-file
  const replyArgs = buildReplyMailArgs({ msgId: "msg_1", bodyFile: "/tmp/r.txt", retryRequest: "req_2" });
  assert.ok(!replyArgs.includes("--from"));
  assert.ok(replyArgs.includes("--id") && replyArgs.includes("msg_1"));
  assert.ok(replyArgs.includes("--retry-request") && replyArgs.includes("req_2"));

  // worktree create requires --name, forbids combining --no-parent and --parent-worktree, uses --setup skip
  assert.throws(
    () => buildWorktreeCreateArgs({ repoId: "repo1", noParent: true }),
    (e) => e.code === "ERR_MISSING_WORKTREE_NAME"
  );
  assert.throws(
    () => buildWorktreeCreateArgs({ repoId: "repo1", name: "wt-a", noParent: true, parentWorktree: "folder:f1" }),
    (e) => e.code === "ERR_MUTUALLY_EXCLUSIVE_FLAGS"
  );
  const wtArgs = buildWorktreeCreateArgs({
    repoId: "repo1",
    name: "auth-module",
    branch: "feat/auth",
    baseBranch: "main",
    noParent: true
  });
  assert.deepEqual(wtArgs, [
    "worktree", "create",
    "--repo", "id:repo1",
    "--name", "auth-module",
    "--branch", "feat/auth",
    "--base-branch", "main",
    "--no-parent",
    "--setup", "skip",
    "--json"
  ]);
});

test("verifyLaunchReceipt handles terminal, structured chat, and optional prompt.outcome", () => {
  // Chat returns outcome.kind === "structured"; no prompt supplied -> passes without prompt.outcome
  assert.doesNotThrow(() =>
    verifyLaunchReceipt({
      requestedSurface: "chat",
      hasPrompt: false,
      receipt: { ok: true, result: { outcome: { kind: "structured", sessionId: "sess_1" } } }
    })
  );
  // Chat fallback to terminal fails when chat was explicitly requested
  assert.throws(
    () => verifyLaunchReceipt({
      requestedSurface: "chat",
      hasPrompt: false,
      receipt: { ok: true, result: { outcome: { kind: "terminal", handle: "term_1" } } }
    }),
    (e) => e.code === "ERR_LAUNCH_SURFACE_MISMATCH"
  );
  // Official v1.4.290 prompt.outcome success values: handed-to-terminal & journaled
  assert.doesNotThrow(() =>
    verifyLaunchReceipt({
      requestedSurface: "terminal",
      hasPrompt: true,
      expectedWorktreeId: "repo1::/tmp/ws",
      receipt: {
        ok: true,
        result: {
          worktreeId: "repo1::/tmp/ws",
          operationId: "op_1",
          outcome: { kind: "terminal", handle: "term_1", paneKey: "pk_1" },
          receipt: { mode: "terminal", detail: "explicit" },
          prompt: { outcome: "handed-to-terminal" }
        }
      }
    })
  );
  assert.doesNotThrow(() =>
    verifyLaunchReceipt({
      requestedSurface: "terminal",
      hasPrompt: true,
      receipt: {
        ok: true,
        result: {
          outcome: { kind: "terminal", handle: "term_2" },
          prompt: { outcome: "journaled" }
        }
      }
    })
  );
  // Official failure outcomes: not-delivered & unconfirmed MUST throw and surface real handle + operationId!
  for (const badOutcome of ["not-delivered", "unconfirmed", "delivered"]) {
    assert.throws(
      () => verifyLaunchReceipt({
        requestedSurface: "terminal",
        hasPrompt: true,
        receipt: {
          ok: true,
          result: {
            operationId: "op_9",
            outcome: { kind: "terminal", handle: "term_9" },
            prompt: { outcome: badOutcome }
          }
        }
      }),
      (e) => e.code === "ERR_LAUNCH_PROMPT_FAILED" && e.details.handle === "term_9" && e.details.operationId === "op_9"
    );
  }
});

test("automatic launches omit the surface flag but still validate model and effort", () => {
  for (const input of [undefined, null, "", "   ", " AuTo ", "DEFAULT"]) {
    assert.equal(normalizeSurface(input), null);
    assert.deepEqual(buildLaunchArgs({ agent: "codex", surface: input }), ["agent", "launch", "--agent", "codex", "--json"]);
  }
  for (const [input, expected] of [["Chat", "chat"], [" terminal ", "terminal"], ["CLI", "terminal"]]) {
    assert.equal(normalizeSurface(input), expected);
    assert.equal(buildLaunchArgs({ agent: "codex", surface: input })[5], expected);
  }
  for (const input of ["shell", [], 0, false]) assert.throws(() => normalizeSurface(input), { code: "ERR_INVALID_SURFACE" });
  for (const agent of ["muse", "dsh"]) assert.equal(validateLaunchPreferences({ agent, model: "m" }).surface, null);
  for (const [options, code] of [
    [{ agent: "codex", effort: "high" }, "ERR_UNSUPPORTED_EFFORT"],
    [{ agent: "amp", model: "m" }, "ERR_UNSUPPORTED_MODEL"],
    [{ agent: "pi", model: "bad" }, "ERR_INVALID_MODEL_FORMAT"],
    [{ agent: "antigravity", model: "m-low", effort: "high" }, "ERR_CONFLICTING_EFFORT"]
  ]) assert.throws(() => buildLaunchArgs(options), { code });
});

test("receipts determine both kinds of automatic launch; explicit requests cannot silently fall back", () => {
  for (const [surface, outcome, address] of [
    ["terminal", { kind: "terminal", handle: "term_auto" }, "term_auto"],
    ["chat", { kind: "structured", sessionId: "auto_chat" }, "orca_session_id:auto_chat"]
  ]) {
    const receipt = { ok: true, result: { outcome } };
    const actual = verifyLaunchReceipt({ requestedSurface: null, receipt });
    assert.equal(actual.surface, surface);
    assert.equal(actual.address, address);
    const other = surface === "chat" ? "cli" : "chat";
    assert.throws(() => verifyLaunchReceipt({ requestedSurface: other, receipt }), { code: "ERR_LAUNCH_SURFACE_MISMATCH" });
    assert.throws(() => verifyLaunchReceipt({ hasPrompt: true, receipt }), err =>
      err.code === "ERR_LAUNCH_PROMPT_FAILED" && err.details.actualSurface === surface && err.details.actualKind === outcome.kind);
  }
  for (const [outcome, code] of [
    [{ kind: "other" }, "ERR_LAUNCH_SURFACE_MISMATCH"], [{ kind: "structured" }, "ERR_LAUNCH_MISSING_SESSION"],
    [{ kind: "terminal", handle: "chat_x" }, "ERR_LAUNCH_MISSING_HANDLE"]
  ]) assert.throws(() => verifyLaunchReceipt({ receipt: { ok: true, result: { outcome } } }), { code });
});

test("verifyPositiveStopEvidence rejects exit-0 ptyKilled:false without independent exited verdict", () => {
  // Positive: ptyKilled === true
  assert.equal(
    verifyPositiveStopEvidence({
      handle: "term_1",
      closeReceipt: { ok: true, result: { close: { handle: "term_1", ptyKilled: true } } }
    }).confirmed,
    true
  );

  // Trap: exit 0 + ptyKilled: false + no independent verdict -> MUST NOT confirm
  assert.equal(
    verifyPositiveStopEvidence({
      handle: "term_1",
      closeReceipt: { ok: true, result: { close: { handle: "term_1", ptyKilled: false } } }
    }).confirmed,
    false
  );

  // Positive: ptyKilled: false + independent liveness check on SAME locked ptyId/incarnationId returns verdict === "exited"
  assert.equal(
    verifyPositiveStopEvidence({
      handle: "term_1",
      expectedPtyId: "pty_1",
      expectedIncarnationId: "inc_1",
      closeReceipt: { ok: true, result: { close: { handle: "term_1", ptyKilled: false } } },
      independentLiveness: { ptyId: "pty_1", incarnationId: "inc_1", verdict: "exited" }
    }).confirmed,
    true
  );

  // Mismatched ptyId/incarnationId on independent liveness -> rejected
  assert.equal(
    verifyPositiveStopEvidence({
      handle: "term_1",
      expectedPtyId: "pty_1",
      expectedIncarnationId: "inc_1",
      closeReceipt: { ok: true, result: { close: { handle: "term_1", ptyKilled: false } } },
      independentLiveness: { ptyId: "pty_other", incarnationId: "inc_1", verdict: "exited" }
    }).confirmed,
    false
  );
});

test("createOrcaClient runs commands via argv runner without shell, uses --id for agent show, and throws on non-zero JSON error envelopes", async () => {
  const seen = [];
  const client = createOrcaClient({
    command: "/fake/orca-ide",
    runner: async (cmd, args) => {
      seen.push([cmd, args]);
      if (args[0] === "orchestration" && args[1] === "send") {
        return { exitCode: 1, stdout: JSON.stringify({ ok: false, error: { code: "recipient_not_found", message: "no such recipient" } }), stderr: "" };
      }
      return { exitCode: 0, stdout: JSON.stringify({ ok: true, result: { status: "ok" } }), stderr: "" };
    }
  });
  const res = await client.execJson(["status", "--json"]);
  assert.equal(res.ok, true);
  await client.agentShow("sess_abc");
  assert.deepEqual(seen[1], ["/fake/orca-ide", ["agent", "show", "--id", "sess_abc", "--json"]]);

  // Structured JSON failure with exitCode 1 MUST throw (never silently succeed!)
  await assert.rejects(
    () => client.sendMail({ to: "term_x", type: "question", subject: "hi", bodyFile: "/tmp/a.txt" }),
    (err) => err.code === "ERR_ORCA_CLI_FAILED" && err.details.orcaCode === "recipient_not_found"
  );
});

test("parseMailReceipt detects recipient_delivery_held via structured warnings[].code and Queued. text, and rejects missing messageId", () => {
  const fullHeld = parseMailReceipt({
    ok: true,
    result: {
      message: { id: "msg_held_1" },
      warnings: [{ code: "recipient_delivery_held", message: "Queued. Terminal is currently busy." }]
    }
  });
  assert.equal(fullHeld.messageId, "msg_held_1");
  assert.equal(fullHeld.deliveryHeld, true);
  assert.equal(fullHeld.woken, false);
  assert.equal(fullHeld.warnings[0].code, "recipient_delivery_held");

  const conciseHeld = parseMailReceipt({
    ok: true,
    result: {
      messageId: "msg_held_2",
      warnings: ["Queued. Recipient is not ready for input yet."]
    }
  });
  assert.equal(conciseHeld.deliveryHeld, true);

  // Missing messageId MUST NOT be treated as sent
  assert.throws(
    () => parseMailReceipt({ ok: true, result: { recordedOnTask: "t1" } }),
    (err) => err.code === "ERR_MAIL_MISSING_MESSAGE_ID"
  );
});

test("buildCloseWorktreeTerminalsArgs validates selector and builds --worktree --all args", async () => {
  assert.throws(
    () => buildCloseWorktreeTerminalsArgs({}),
    (err) => err.code === "ERR_MISSING_WORKTREE"
  );
  assert.deepEqual(
    buildCloseWorktreeTerminalsArgs({ worktree: "id:repo1::/tmp/wt-1", environment: "local" }),
    ["terminal", "close", "--worktree", "id:repo1::/tmp/wt-1", "--all", "--environment", "local", "--json"]
  );
  assert.deepEqual(
    buildCloseWorktreeTerminalsArgs({ worktree: "id:repo1::/tmp/wt-1" }),
    ["terminal", "close", "--worktree", "id:repo1::/tmp/wt-1", "--all", "--json"]
  );

  const calls = [];
  const client = createOrcaClient({
    command: "/fake/orca-ide",
    runner: async (cmd, args) => {
      calls.push([cmd, args]);
      return { exitCode: 0, stdout: JSON.stringify({ ok: true, result: { closed: 1 } }), stderr: "" };
    }
  });
  const res = await client.closeWorktreeTerminals({ worktree: "id:repo1::/tmp/wt-1", environment: "local" });
  assert.equal(res.ok, true);
  assert.deepEqual(calls[0], [
    "/fake/orca-ide",
    ["terminal", "close", "--worktree", "id:repo1::/tmp/wt-1", "--all", "--environment", "local", "--json"]
  ]);
});
