import fs from "node:fs";
import path from "node:path";

export function createOfficialSchemaFakeOrca(rootDir, wsDir, { defaultSurfaceByAgent = null } = {}) {
  const statePath = path.join(rootDir, "fake-orca-state.json");
  const logPath = path.join(rootDir, "fake-orca-log.ndjson");
  const binPath = path.join(rootDir, "fake-orca-ide.mjs");
  const realWs = fs.realpathSync(wsDir);
  const worktreeId = `repo_demo::${realWs}`;
  const worktreeAddr = `id:${worktreeId}`;

  fs.writeFileSync(
    statePath,
    JSON.stringify({
      nextTerm: 2,
      nextMsg: 1,
      installationId: "inst_sched_e2e",
      holdNextSend: false,
      failNextReply: null,
      defaultSurfaceByAgent: defaultSurfaceByAgent || {},
      launches: [],
      worktrees: [
        {
          workspaceKind: "git-worktree",
          worktreeId,
          repoId: "repo_demo",
          worktreePath: realWs,
          isMainWorktree: true,
          hostId: "host_local_test",
          identity: { key: "wt2:host_local_test:wt_demo_1" },
          address: { environment: "local", worktree: worktreeAddr }
        }
      ],
      terminals: [
        {
          handle: "term_sec_1",
          worktreeId,
          worktreePath: realWs,
          executionHostId: "host_local_test",
          agentIdentity: "claude",
          ptyId: "pty_sec_1",
          incarnationId: "inc_sec_1",
          tabId: "tab_1",
          leafId: "leaf_1",
          connected: true
        }
      ],
      agents: [],
      messages: []
    }, null, 2)
  );

  const script = `#!/usr/bin/env node
import fs from "node:fs";
import crypto from "node:crypto";
const statePath = ${JSON.stringify(statePath)};
const logPath = ${JSON.stringify(logPath)};
const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
const args = process.argv.slice(2);
fs.appendFileSync(logPath, JSON.stringify(args) + "\\n");

function save() {
  const tmp = statePath + "." + process.pid + "." + crypto.randomBytes(4).toString("hex");
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
  fs.renameSync(tmp, statePath);
}
function argVal(flag) {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : null;
}

const cmd = args[0];
const sub = args[1];

if (cmd === "status") {
  const inj = process.env.ORCA_AGENT_SESSION_ID ? process.env.ORCA_AGENT_SESSION_ID.trim() : null;
  console.log(JSON.stringify({
    ok: true,
    result: {
      app: { running: true },
      runtime: { state: "running", runtimeId: "ephemeral_rt_99" },
      ...(inj ? { caller: { live: true, orcaSessionId: inj } } : {})
    }
  }));
  process.exit(0);
}
if (cmd === "worktree" && sub === "ps") {
  console.log(JSON.stringify({ ok: true, result: { installationId: state.installationId, totalCount: state.worktrees.length, truncated: false, worktrees: state.worktrees } }));
  process.exit(0);
}
if (cmd === "terminal" && sub === "show") {
  const h = argVal("--terminal");
  const found = state.terminals.find((t) => t.handle === h);
  if (!found) {
    console.log(JSON.stringify({ ok: false, error: { code: "terminal_not_found", message: "missing" } }));
    process.exit(1);
  }
  console.log(JSON.stringify({ ok: true, result: { terminal: found } }));
  process.exit(0);
}
if (cmd === "terminal" && sub === "list") {
  console.log(JSON.stringify({ ok: true, result: { terminals: state.terminals } }));
  process.exit(0);
}
if (cmd === "agent" && sub === "list") {
  console.log(JSON.stringify({ ok: true, result: { agents: state.agents } }));
  process.exit(0);
}
if (cmd === "agent" && sub === "installed") {
  console.log(JSON.stringify({ ok: true, result: { agents: [{ id: "claude" }, { id: "codex" }, { id: "antigravity" }] } }));
  process.exit(0);
}
if (cmd === "agent" && sub === "launch") {
  const n = state.nextTerm++;
  const wt = state.worktrees[0];
  const agent = argVal("--agent");
  const model = argVal("--model");
  const effort = argVal("--effort");
  const requested = argVal("--surface");
  const surface = requested ?? state.defaultSurfaceByAgent?.[agent] ?? "terminal";
  state.launches.push({ agent, model, effort, requested, surface, prompt: argVal("--prompt") });
  if (surface === "chat") {
    const sessionId = "sess_chat_" + n;
    state.agents.push({ kind: "chat", agent, orcaSessionId: sessionId, worktreeId: wt.worktreeId, executionHostId: "host_local_test" });
    save();
    console.log(JSON.stringify({ ok: true, result: {
      worktreeId: wt.worktreeId, operationId: "op_launch_" + n,
      outcome: { kind: "structured", sessionId, handle: "orca_session_id:" + sessionId },
      receipt: { mode: "structured", detail: requested ? "explicit" : "default" },
      prompt: argVal("--prompt") ? { outcome: "journaled" } : undefined
    } }));
    process.exit(0);
  }
  const handle = "term_w_" + n;
  const t = {
    handle,
    worktreeId: wt.worktreeId,
    worktreePath: wt.worktreePath,
    executionHostId: "host_local_test",
    agentIdentity: agent,
    ptyId: "pty_" + n,
    incarnationId: "inc_" + n,
    tabId: "tab_" + n,
    leafId: "leaf_" + n,
    connected: true
  };
  state.terminals.push(t);
  save();
  console.log(JSON.stringify({
    ok: true,
    result: {
      worktreeId: wt.worktreeId,
      operationId: "op_launch_" + n,
      outcome: { kind: "terminal", handle, paneKey: t.tabId + ":" + t.leafId },
      receipt: { mode: "terminal", detail: requested ? "explicit" : "default" },
      prompt: argVal("--prompt") ? { outcome: "handed-to-terminal" } : undefined
    }
  }));
  process.exit(0);
}
if (cmd === "chat" && sub === "rename") {
  const chat = state.agents.find(a => a.kind === "chat" && a.orcaSessionId === argVal("--session"));
  if (!chat) { console.error("chat not found"); process.exit(1); }
  chat.title = argVal("--name");
  save();
  console.log(JSON.stringify({ ok: true, result: { applied: true, name: chat.title } }));
  process.exit(0);
}
if (cmd === "terminal" && sub === "create") {
  const n = state.nextTerm++;
  const wtSel = argVal("--worktree");
  const wt = (wtSel && state.worktrees.find((w) => w.address?.worktree === wtSel || w.worktreeId === wtSel || "id:" + w.worktreeId === wtSel)) || state.worktrees[0];
  const handle = "term_w_" + n;
  const cmdText = argVal("--command") || "";
  const inferredAgent = /\\bagy\\b/.test(cmdText) ? "antigravity"
    : /\\bcodex\\b/.test(cmdText) ? "codex"
    : /\\bclaude\\b/.test(cmdText) ? "claude"
    : /\\bpi\\b/.test(cmdText) ? "pi"
    : null;
  const t = {
    handle,
    worktreeId: wt.worktreeId,
    worktreePath: wt.worktreePath,
    executionHostId: "host_local_test",
    agentIdentity: inferredAgent,
    ptyId: "pty_" + n,
    incarnationId: "inc_" + n,
    tabId: "tab_" + n,
    leafId: "leaf_" + n,
    title: argVal("--title") || handle,
    command: cmdText,
    connected: true,
    writable: true
  };
  state.terminals.push(t);
  state.createdTerminals = state.createdTerminals || [];
  state.createdTerminals.push({ handle, title: t.title, command: cmdText, worktree: wtSel });
  save();
  console.log(JSON.stringify({ ok: true, result: { terminal: t, handle } }));
  process.exit(0);
}
if (cmd === "terminal" && sub === "rename") {
  console.log(JSON.stringify({ ok: true, result: { rename: { handle: argVal("--terminal"), tabId: "tab_1", title: argVal("--title") } } }));
  process.exit(0);
}
if (cmd === "terminal" && sub === "close") {
  const h = argVal("--terminal");
  state.terminals = state.terminals.filter((t) => t.handle !== h);
  save();
  console.log(JSON.stringify({ ok: true, result: { close: { handle: h, ptyKilled: true } } }));
  process.exit(0);
}
function resolveFakeSender() {
  const inj = process.env.ORCA_AGENT_SESSION_ID ? process.env.ORCA_AGENT_SESSION_ID.trim() : null;
  if (inj) {
    const h = process.env.ORCA_TERMINAL_HANDLE || "";
    return /^wrk_/.test(h) ? h : ("orca_session_id:" + inj);
  }
  return process.env.ORCA_TERMINAL_HANDLE || "unknown";
}
if (cmd === "orchestration" && sub === "send") {
  const subj = argVal("--subject");
  const type = argVal("--type");
  const id = "msg_" + (state.nextMsg++);
  const body = argVal("--body-file") ? fs.readFileSync(argVal("--body-file"), "utf8") : (argVal("--body") || "");
  const explicitFrom = argVal("--from");
  const from = explicitFrom || resolveFakeSender();
  const warnings = state.holdNextSend ? [{ code: "recipient_delivery_held", message: "Queued. Delivery is held until recipient is settled." }] : [];
  if (state.holdNextSend) state.holdNextSend = false;
  state.messages.push({ id, type, from_handle: from, to_handle: argVal("--to"), subject: subj, body, read: 0 });
  save();
  if (args.includes("--full")) {
    console.log(JSON.stringify({ ok: true, result: { message: { id }, warnings } }));
  } else {
    console.log(JSON.stringify({ ok: true, result: { messageId: id, warnings } }));
  }
  process.exit(0);
}
if (cmd === "orchestration" && sub === "reply") {
  const origId = argVal("--id");
  const orig = state.messages.find((m) => m.id === origId);
  if (!orig) {
    console.log(JSON.stringify({ ok: false, error: { code: "message_not_found", message: "missing" } }));
    process.exit(1);
  }
  const id = "msg_" + (state.nextMsg++);
  const body = argVal("--body-file") ? fs.readFileSync(argVal("--body-file"), "utf8") : (argVal("--body") || "");
  const from = resolveFakeSender();
  state.messages.push({ id, type: "status", from_handle: from, to_handle: orig.from_handle, subject: "Re: " + orig.subject, body, read: 0 });
  save();
  if (args.includes("--full")) {
    console.log(JSON.stringify({ ok: true, result: { message: { id }, warnings: [] } }));
  } else {
    console.log(JSON.stringify({ ok: true, result: { messageId: id } }));
  }
  process.exit(0);
}
function resolveFakeCallerMailboxes() {
  const inj = process.env.ORCA_AGENT_SESSION_ID ? process.env.ORCA_AGENT_SESSION_ID.trim() : null;
  const h = process.env.ORCA_TERMINAL_HANDLE ? process.env.ORCA_TERMINAL_HANDLE.trim() : null;
  const set = new Set();
  if (inj) set.add("orca_session_id:" + inj);
  if (h) set.add(h);
  return set;
}
if (cmd === "orchestration" && sub === "check") {
  if (args.includes("--full")) {
    console.log(JSON.stringify({ ok: false, error: { code: "unknown_option", message: "Unknown option: --full" } }));
    process.exit(1);
  }
  const explicitTerm = argVal("--terminal");
  const mailboxes = explicitTerm ? new Set([explicitTerm]) : resolveFakeCallerMailboxes();
  const rows = state.messages.filter((m) => mailboxes.has(m.to_handle) && (args.includes("--all") || m.read === 0));
  console.log(JSON.stringify({
    ok: true,
    result: {
      messages: rows.map((m) => ({
        id: m.id,
        type: m.type,
        from: m.from_handle,
        subject: m.subject,
        body: m.body,
        ...(m.created_at ? { created_at: m.created_at } : {})
      }))
    }
  }));
  process.exit(0);
}
if (cmd === "agent" && sub === "models") {
  const ag = argVal("--agent") || "codex";
  const catalog = {
    codex: [{ id: "gpt-6.2-astra" }, { id: "gpt-6.1-sol" }],
    claude: [{ id: "deepseek-v4.1-flash" }],
    antigravity: [{ id: "gemini-4-neon-xhigh" }]
  };
  console.log(JSON.stringify({ ok: true, result: { agent: ag, models: catalog[ag] || [] } }));
  process.exit(0);
}
if (cmd === "tab" && sub === "create") {
  const url = argVal("--url") || "";
  state.tabs = state.tabs || [];
  const pageId = "page_" + (state.tabs.length + 1);
  state.tabs.push({ browserPageId: pageId, url, focus: args.includes("--focus") });
  save();
  console.log(JSON.stringify({ ok: true, result: { browserPageId: pageId, url } }));
  process.exit(0);
}
if (cmd === "orchestration" && sub === "inbox") {
  const explicitTerm = argVal("--terminal");
  const rows = explicitTerm ? state.messages.filter((m) => m.to_handle === explicitTerm) : state.messages;
  console.log(JSON.stringify({ ok: true, result: { count: rows.length, messages: rows } }));
  process.exit(0);
}
console.error("Unhandled fake orca command:", args.join(" "));
process.exit(2);
`;

  fs.writeFileSync(binPath, script, { mode: 0o755 });
  return { binPath, statePath, logPath, worktreeAddr };
}
