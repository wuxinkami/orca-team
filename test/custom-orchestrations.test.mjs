import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { createOfficialSchemaFakeOrca } from "./helpers/fake-orca.mjs";
import { loadEffectiveConfig } from "../skills/orca-team/lib/config/routing.mjs";
import { resolveActiveOrchestration, resolveRoleDoc } from "../skills/orca-team/lib/config/documents.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_SCRIPT = path.resolve(__dirname, "../skills/orca-team/scripts/orca-team.mjs");
const CLEAN_ENV = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("ORCA_")));

function runCli(args, env, { expectOk = true } = {}) {
  const res = spawnSync(process.execPath, [CLI_SCRIPT, ...args], {
    env: { ...CLEAN_ENV, ...env },
    encoding: "utf8"
  });
  const raw = res.status === 0 ? res.stdout : (res.stderr || res.stdout);
  let parsed;
  try {
    parsed = JSON.parse(raw || "{}");
  } catch {
    throw new Error(`Non-JSON CLI output (exit ${res.status}):\nSTDOUT: ${res.stdout}\nSTDERR: ${res.stderr}`);
  }
  if (expectOk && (!parsed.ok || res.status !== 0)) {
    throw new Error(`Expected CLI ok for [${args.join(" ")}], got exit ${res.status}: ${raw}`);
  }
  return { status: res.status, ...parsed };
}

function makeEnvFixture(t, { initDefault = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "orca-custom-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homeDir = path.join(root, "home");
  const wsDir = path.join(root, "ws");
  fs.mkdirSync(path.join(wsDir, "src"), { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });
  fs.writeFileSync(path.join(wsDir, "src", "app.js"), "export const x = 1;\n");

  const { binPath, statePath, logPath } = createOfficialSchemaFakeOrca(root, wsDir);
  const baseEnv = {
    HOME: homeDir,
    ORCA_CLI_COMMAND: binPath,
    ORCA_TERMINAL_HANDLE: "term_sec_1",
    ORCA_PANE_KEY: "tab_1:leaf_1"
  };
  if (initDefault) {
    runCli(["setup", "init", "--scope", "global", "--pack", "default", "--apply"], baseEnv);
  }
  return { root, homeDir, wsDir, statePath, logPath, baseEnv };
}

function addTerminal(statePath, wsDir, handle, paneKey, agent = "codex") {
  const st = JSON.parse(fs.readFileSync(statePath, "utf8"));
  st.terminals.push({
    handle,
    worktreeId: st.worktrees[0].worktreeId,
    worktreePath: wsDir,
    executionHostId: "host_local_test",
    agentIdentity: agent,
    ptyId: `pty_${handle}`,
    incarnationId: `inc_${handle}`,
    paneKey,
    tabId: `tab_${handle}`,
    leafId: `leaf_${handle}`,
    connected: true
  });
  fs.writeFileSync(statePath, JSON.stringify(st, null, 2));
}

function memberEnv(baseEnv, member) {
  return {
    ...baseEnv,
    ORCA_TERMINAL_HANDLE: member.address,
    ORCA_PANE_KEY: member.pane_key || ""
  };
}

test("ADR 0005: built-in presets & legacy files are non-runnable; project complete folder overrides global; deleting orchestrations/ never resurrects", (t) => {
  const { homeDir, wsDir, baseEnv } = makeEnvFixture(t, { initDefault: false });

  // 1. Fresh environment: presets MUST NOT run directly
  assert.equal(runCli(["round", "start", "--workspace", wsDir], baseEnv, { expectOk: false }).error.code, "ERR_CONFIG_NOT_INITIALIZED");
  assert.equal(runCli(["roster", "kickoff-plan", "--workspace", wsDir], baseEnv, { expectOk: false }).error.code, "ERR_CONFIG_NOT_INITIALIZED");
  assert.equal(runCli(["member", "open", "--workspace", wsDir, "--role", "pm"], baseEnv, { expectOk: false }).error.code, "ERR_CONFIG_NOT_INITIALIZED");
  assert.equal(runCli(["setup", "pack", "use", "default", "--scope", "global"], baseEnv, { expectOk: false }).error.code, "ERR_PACK_NOT_CONFIGURED");

  // 2. Legacy packs/default/routing.json is NEVER runnable directly, only read by setup as prefill
  const legacyDir = path.join(homeDir, ".agents", "orca-team", "packs", "default");
  fs.mkdirSync(legacyDir, { recursive: true });
  fs.writeFileSync(path.join(legacyDir, "routing.json"), JSON.stringify({
    schema_version: 2,
    pack_id: "default",
    fresh_worker_per_task: true,
    roles: {
      pm: { enabled: true, default_active: true, default_candidate: "codex", default_skills: ["tdd"], candidates: { codex: { enabled: true, agent: "codex", model: "gpt-6.2-astra" } } }
    }
  }));
  assert.equal(runCli(["round", "start", "--workspace", wsDir], baseEnv, { expectOk: false }).error.code, "ERR_CONFIG_NOT_INITIALIZED");

  // Setup init migrates legacy prefill into ~/.agents/orca-team/orchestrations/default/
  runCli(["setup", "init", "--scope", "global", "--pack", "default", "--apply"], baseEnv);
  const globalEff = loadEffectiveConfig({ homeDir, workspaceRoot: wsDir });
  assert.equal(globalEff.active_strategy_scope, "global");
  assert.equal(globalEff.fresh_worker_per_task, true);
  assert.equal(globalEff.roles.pm.candidates.codex.model, "gpt-6.2-astra");
  assert.deepEqual(globalEff.roles.pm.default_skills, ["tdd"]);

  // 3. Project complete strategy folder overrides global wholesale (routing + docs!)
  runCli(["setup", "init", "--scope", "workspace", "--workspace", wsDir, "--pack", "default", "--apply"], baseEnv);
  const projOrchFile = path.join(wsDir, ".agents", "orca-team", "orchestrations", "default", "orchestration.md");
  const projPmRoleFile = path.join(wsDir, ".agents", "orca-team", "orchestrations", "default", "roles", "pm.md");
  fs.writeFileSync(projOrchFile, "# 项目定制默认编排\nPROJECT_CUSTOM_ORCH_MARKER\n");
  fs.writeFileSync(projPmRoleFile, "# 项目定制 PM 职责\nPROJECT_CUSTOM_PM_MARKER\n");
  runCli(["setup", "set-role", "--scope", "workspace", "--workspace", wsDir, "--pack", "default", "--role", "pm", "--candidate", "codex", "--model", "gpt-6.1-sol", "--apply"], baseEnv);

  const projEff = loadEffectiveConfig({ homeDir, workspaceRoot: wsDir });
  assert.equal(projEff.active_strategy_scope, "workspace");
  assert.equal(projEff.roles.pm.candidates.codex.model, "gpt-6.1-sol");
  const resolvedOrch = resolveActiveOrchestration({ homeDir, workspaceRoot: wsDir, id: "default" });
  assert.equal(resolvedOrch.source, "workspace");
  assert.match(resolvedOrch.content, /PROJECT_CUSTOM_ORCH_MARKER/);
  const resolvedPmDoc = resolveRoleDoc({ homeDir, workspaceRoot: wsDir, packId: "default", role: "pm" });
  assert.equal(resolvedPmDoc.mode, "workspace");
  assert.match(resolvedPmDoc.content, /PROJECT_CUSTOM_PM_MARKER/);

  // 4. Deleting project + global orchestrations/ immediately wipes all runnable strategies without resurrecting from templates or legacy packs/
  fs.rmSync(path.join(wsDir, ".agents", "orca-team", "orchestrations"), { recursive: true, force: true });
  fs.rmSync(path.join(homeDir, ".agents", "orca-team", "orchestrations"), { recursive: true, force: true });
  assert.throws(() => loadEffectiveConfig({ homeDir, workspaceRoot: wsDir }), { code: "ERR_CONFIG_NOT_INITIALIZED" });
  assert.equal(runCli(["round", "start", "--workspace", wsDir], baseEnv, { expectOk: false }).error.code, "ERR_CONFIG_NOT_INITIALIZED");
});

test("ADR 0005 & 0006: zero-PM zero-router custom strategy via setup pack publish with atomic rollback and cold-start execution", (t) => {
  const { root, homeDir, wsDir, baseEnv } = makeEnvFixture(t, { initDefault: false });

  const specPath = path.join(root, "dual-analyst.json");
  const validSpec = {
    pack_id: "dual-analyst",
    manifest: {
      schema_version: 2,
      pack_id: "dual-analyst",
      title: "双分析师只读研判",
      description: "无 router、无 PM 的只读多视角研判蜂群，主分析师统筹汇总报告。",
      orchestration_file: "orchestration.md",
      roles_dir: "roles",
      require_kickoff_confirmation: true,
      allow_multi_pm: false,
      single_pm_scope: null,
      user_entry_roles: ["analyst"],
      default_active_roles: ["analyst"],
      claim_policy: {
        design_phase_issuer_role: null,
        dev_phase_issuer_role: null,
        design_artifact_allowlist: [],
        allow_pm_delegation: false
      },
      roles: {
        analyst: {
          file: "analyst.md",
          title: "分析师",
          summary: "主导多视角分析与汇总",
          headed_only: true,
          primary_deputy_mode: true,
          multi_candidate_lead_mode: true,
          user_facing: true,
          write_claim_mode: "none"
        },
        skeptic: {
          file: "skeptic.md",
          title: "质疑者",
          summary: "独立挑刺与反证",
          headed_only: true,
          primary_deputy_mode: false,
          user_facing: false,
          write_claim_mode: "none"
        }
      }
    },
    orchestration_md: "# 双分析师研判流程 V1\n\n任何成员在用户授权下都可用 member open 按需开窗。\n",
    roles_md: {
      analyst: "# 分析师 V1\n\n负责拆解问题并汇总副分析师观点。\n",
      skeptic: "# 质疑者 V1\n\n负责提出反证与边界风险。\n"
    },
    routing: {
      schema_version: 2,
      pack_id: "dual-analyst",
      fresh_worker_per_task: false,
      roles: {
        analyst: {
          enabled: true,
          default_active: true,
          default_candidate: "codex",
          default_skills: [],
          candidates: {
            codex: { enabled: true, agent: "codex", model: "gpt-6.2-astra", surface: "terminal" },
            claude: { enabled: true, agent: "claude", surface: "terminal" }
          }
        },
        skeptic: {
          enabled: true,
          default_active: false,
          default_candidate: "codex",
          default_skills: [],
          candidates: {
            codex: { enabled: true, agent: "codex", surface: "terminal" }
          }
        }
      }
    }
  };
  fs.writeFileSync(specPath, JSON.stringify(validSpec, null, 2));

  // 1. Publish custom strategy cleanly
  const pub1 = runCli(["setup", "pack", "publish", "--from-json", specPath, "--scope", "global", "--apply"], baseEnv).result;
  assert.equal(pub1.applied, true);
  assert.equal(pub1.published[0].pack_id, "dual-analyst");
  const packDir = path.join(homeDir, ".agents", "orca-team", "orchestrations", "dual-analyst");
  assert.match(fs.readFileSync(path.join(packDir, "orchestration.md"), "utf8"), /V1/);

  // 2. Invalid publish update MUST fail fast AND preserve V1 intact (atomic rollback!)
  const brokenSpecPath = path.join(root, "dual-analyst-broken.json");
  const brokenSpec = structuredClone(validSpec);
  brokenSpec.orchestration_md = "# BROKEN V2\n";
  brokenSpec.roles_md.skeptic = ""; // empty role doc -> invalid!
  fs.writeFileSync(brokenSpecPath, JSON.stringify(brokenSpec, null, 2));
  const brokenRes = runCli(["setup", "pack", "publish", "--from-json", brokenSpecPath, "--scope", "global", "--apply"], baseEnv, { expectOk: false });
  assert.equal(brokenRes.ok, false);
  assert.match(fs.readFileSync(path.join(packDir, "orchestration.md"), "utf8"), /V1/, "previous valid folder MUST be preserved on failed publish");

  // 3. Valid direct overwrite replaces V1 -> V2 immediately
  const v2Spec = structuredClone(validSpec);
  v2Spec.orchestration_md = "# 双分析师研判流程 V2\n\n已更新规则。\n";
  v2Spec.roles_md.analyst = "# 分析师 V2\n\n新版职责。\n";
  fs.writeFileSync(specPath, JSON.stringify(v2Spec, null, 2));
  runCli(["setup", "pack", "publish", "--from-json", specPath, "--scope", "global", "--apply"], baseEnv);
  assert.match(fs.readFileSync(path.join(packDir, "orchestration.md"), "utf8"), /V2/);

  // 4. Cold-start execution WITHOUT router bind!
  const started = runCli(["round", "start", "--workspace", wsDir, "--pack", "dual-analyst", "--title", "研判轮"], baseEnv).result;
  assert.equal(started.round.pack_id, "dual-analyst");

  // Unconfirmed member open still blocked when require_kickoff_confirmation: true
  assert.equal(
    runCli(["member", "open", "--workspace", wsDir, "--pack", "dual-analyst", "--role", "analyst"], baseEnv, { expectOk: false }).error.code,
    "ERR_KICKOFF_CONFIRMATION_REQUIRED"
  );

  const plan = runCli(["roster", "kickoff-plan", "--workspace", wsDir, "--pack", "dual-analyst"], baseEnv).result;
  assert.equal(plan.router_status, "unbound");
  const confirmed = runCli(["roster", "kickoff-confirm", "--workspace", wsDir, "--pack", "dual-analyst", "--plan-hash", plan.plan_hash, "--worktree-choice", "local"], baseEnv).result;
  assert.equal(confirmed.recorded_by, "workspace_session");

  // Soft opener opens 2 analysts (codex lead + claude deputy) WITHOUT router!
  const opened = runCli([
    "member", "open", "--workspace", wsDir, "--pack", "dual-analyst",
    "--role", "analyst", "--candidate", "codex", "--candidate", "claude", "--lead", "codex", "--json"
  ], baseEnv).result;
  assert.equal(opened.opened_count, 2);
  assert.equal(opened.opened[0].seat.seat_role_tier, "lead");
  assert.equal(opened.opened[1].seat.seat_role_tier, "member");
  assert.equal(opened.opened[0].member.opened_by.address, "term_sec_1");

  const st = runCli(["status", "--workspace", wsDir], baseEnv).result;
  assert.equal(st.router_status, "unbound");
  assert.equal(st.router_address, null);
  assert.equal(st.session_schedule.pack_id, "dual-analyst");

  const rosterList = runCli(["roster", "list", "--workspace", wsDir], baseEnv).result;
  assert.equal(rosterList.router_status, "unbound");
  assert.equal(rosterList.router_address, null);
});

test("ADR 0006: cold-start -> late router bind preserves seats/rounds/Session Schedule; late router strictly obeys round Session Schedule over disk edits", (t) => {
  const { homeDir, wsDir, statePath, baseEnv } = makeEnvFixture(t, { initDefault: true });
  addTerminal(statePath, wsDir, "term_sec_late", "tab_late:leaf_late", "claude");
  const lateSecEnv = { ...baseEnv, ORCA_TERMINAL_HANDLE: "term_sec_late", ORCA_PANE_KEY: "tab_late:leaf_late" };

  // 1. Cold-start WITHOUT router bind
  const round1 = runCli(["round", "start", "--workspace", wsDir, "--pack", "default", "--title", "冷启动轮"], baseEnv).result;
  const conf1 = runCli([
    "roster", "kickoff-confirm", "--workspace", wsDir, "--pack", "default", "--worktree-choice", "local",
    "--schedule-json", JSON.stringify({
      roles: {
        pm: { agent: "codex", model: "gpt-6.2-astra", surface: "terminal" },
        backend: { agent: "codex", model: "gpt-6.1-sol", surface: "terminal" }
      }
    })
  ], baseEnv).result;
  assert.equal(conf1.round_id, round1.round.round_id);

  const pmOpen = runCli(["member", "open", "--workspace", wsDir, "--role", "pm", "--json"], baseEnv).result;
  assert.equal(pmOpen.opened_count, 1);
  assert.equal(pmOpen.opened[0].member.model, "gpt-6.2-astra");

  const runtimeRoutingPath = runCli(["status", "--workspace", wsDir], baseEnv).result.runtime_routing_file;
  assert.ok(runtimeRoutingPath && fs.existsSync(runtimeRoutingPath), "team runtime routing copy must exist after team start");

  // 2. Edit source global routing.json mid-round to change backend default to claude.
  //    Global/project routing is only the initial default seed; the team keeps using its runtime copy.
  runCli([
    "setup", "set-role", "--scope", "global", "--pack", "default",
    "--role", "backend", "--candidate", "claude", "--agent", "claude", "--set-default", "--apply"
  ], baseEnv);
  const runtimeBeforeBind = JSON.parse(fs.readFileSync(runtimeRoutingPath, "utf8"));
  assert.equal(runtimeBeforeBind.roles.backend.default_candidate, "codex", "source default edits MUST NOT leak into an existing team runtime copy");

  // 3. Late-bind router on term_sec_late -> MUST preserve existing round, PM seat, AND confirmed Session Schedule!
  const bound = runCli(["router", "bind", "--workspace", wsDir], lateSecEnv).result;
  assert.equal(bound.late_bound, true);
  assert.equal(bound.router.address, "term_sec_late");
  assert.equal(bound.round.round_id, round1.round.round_id);

  const stAfterBind = runCli(["status", "--workspace", wsDir], lateSecEnv).result;
  assert.equal(stAfterBind.router_status, "active");
  assert.equal(stAfterBind.router_address, "term_sec_late");
  assert.equal(stAfterBind.seats.length, 1);
  assert.equal(stAfterBind.session_schedule.confirmation_id, conf1.confirmation_id);

  // 4. Late router opens backend -> MUST strictly obey round's Session Schedule (codex / gpt-6.1-sol), NOT disk claude!
  const beOpen = runCli(["router", "open", "--workspace", wsDir, "--role", "backend", "--json"], lateSecEnv).result;
  assert.equal(beOpen.opened_count, 1);
  assert.equal(beOpen.opened[0].member.agent, "codex");
  assert.equal(beOpen.opened[0].member.model, "gpt-6.1-sol");

  // Attempting to launch the unapproved disk candidate `claude` in the active round MUST fail!
  const badCand = runCli(["router", "open", "--workspace", wsDir, "--role", "backend", "--candidate", "claude", "--json"], lateSecEnv, { expectOk: false });
  assert.ok(["ERR_CANDIDATE_NOT_FOUND", "ERR_KICKOFF_PLAN_MISMATCH"].includes(badCand.error.code));

  // 5. Starting a brand-new round begins with an EMPTY Session Schedule and reads the team runtime copy (still `codex`).
  const round2 = runCli(["round", "start", "--workspace", wsDir, "--pack", "default", "--title", "新轮次"], lateSecEnv).result;
  assert.notEqual(round2.round.round_id, round1.round.round_id);
  assert.equal(
    runCli(["router", "open", "--workspace", wsDir, "--role", "backend"], lateSecEnv, { expectOk: false }).error.code,
    "ERR_KICKOFF_CONFIRMATION_REQUIRED"
  );
  const planBeforeRuntimeEdit = runCli(["roster", "kickoff-plan", "--workspace", wsDir], lateSecEnv).result;
  assert.match(planBeforeRuntimeEdit.markdown_plan, /\| `backend` \| `codex` \|/);

  // Editing the team's runtime routing copy mid-team changes future kickoff-plan/new rounds.
  const runtimeRouting = JSON.parse(fs.readFileSync(runtimeRoutingPath, "utf8"));
  runtimeRouting.roles.backend.candidates = runtimeRouting.roles.backend.candidates || {};
  runtimeRouting.roles.backend.candidates.claude = { enabled: true, agent: "claude", surface: "terminal" };
  runtimeRouting.roles.backend.default_candidate = "claude";
  fs.writeFileSync(runtimeRoutingPath, JSON.stringify(runtimeRouting, null, 2) + "\n");
  const plan2 = runCli(["roster", "kickoff-plan", "--workspace", wsDir], lateSecEnv).result;
  assert.match(plan2.markdown_plan, /\| `backend` \| `claude` \|/);
  assert.ok(homeDir);
});

test("ADR 0006: non-router primary seat can close worker after opener leaves; unauthorized hard floor holds; mid-round pack deletion still allows retirement", (t) => {
  const { root, homeDir, wsDir, statePath, baseEnv } = makeEnvFixture(t, { initDefault: true });
  addTerminal(statePath, wsDir, "term_random", "tab_rnd:leaf_rnd", "codex");
  const randomEnv = { ...baseEnv, ORCA_TERMINAL_HANDLE: "term_random", ORCA_PANE_KEY: "tab_rnd:leaf_rnd" };

  // Cold-start default WITHOUT router bind
  runCli(["round", "start", "--workspace", wsDir, "--pack", "default"], baseEnv);
  runCli(["roster", "kickoff-confirm", "--workspace", wsDir, "--pack", "default", "--phase", "all", "--worktree-choice", "local"], baseEnv);

  const pmRes = runCli(["member", "open", "--workspace", wsDir, "--role", "pm", "--task", "task_def", "--json"], baseEnv).result;
  const beRes = runCli(["member", "open", "--workspace", wsDir, "--role", "backend", "--task", "task_def", "--json"], baseEnv).result;
  const pm = pmRes.opened[0].member;
  const be = beRes.opened[0].member;
  const pmEnv = memberEnv(baseEnv, pm);
  const beEnv = memberEnv(baseEnv, be);

  assert.equal(runCli(["claim", "acquire", "--workspace", wsDir], beEnv, { expectOk: false }).error.code, "ERR_UNKNOWN_COMMAND");

  // 2. Unauthorized random terminal trying to close backend MUST be rejected
  assert.equal(
    runCli(["member", "close", "--workspace", wsDir, "--member", be.member_id], randomEnv, { expectOk: false }).error.code,
    "ERR_UNAUTHORIZED"
  );

  // 3. PM dispatches writable task to backend
  const dispatched = runCli([
    "dispatch", "--workspace", wsDir, "--to", be.member_id, "--task", "task_def",
    "--path", "src/app.js", "--body", "Update app.js"
  ], pmEnv).result;
  const dispatchMsgId = dispatched.delivery?.messageId || dispatched.messageId;

  // Backend finishes and replies with stop-write receipt
  const wsKey = runCli(["status", "--workspace", wsDir], pmEnv).result.workspace_key;
  const doneFile = path.join(root, "done-receipt.txt");
  fs.writeFileSync(doneFile, [
    "schema: orca-team/packet/v1",
    "kind: receipt",
    "packet_id: pkt_done_def",
    `workspace_key: ${wsKey}`,
    `from_address: ${be.address}`,
    `in_reply_to_packet: ${dispatched.packet_id}`,
    "phase: completed",
    "writes_stopped: true",
    "",
    "Done."
  ].join("\n"));
  const reply = runCli(["mail", "reply", "--workspace", wsDir, "--msg-id", dispatchMsgId, "--packet-file", doneFile], beEnv).result;

  // 4. Mid-round: DELETE ~/.agents/orca-team/orchestrations/default/!
  fs.rmSync(path.join(homeDir, ".agents", "orca-team", "orchestrations", "default"), { recursive: true, force: true });

  // 5. Primary PM (NOT the original opener term_sec_1, and with NO router bound) closes backend safely (zero deadlock!)
  const closed = runCli(["member", "close", "--workspace", wsDir, "--member", be.member_id], pmEnv).result;
  assert.equal(closed.member.status, "retired");
});

test("ADR 0005: setup ui has NO auto-countdown by default, supports custom strategy authoring + WARN_NEEDS_AGENT_DRAFT + setup pack publish --draft + require_kickoff_confirmation:false", async (t) => {
  const { homeDir, wsDir, baseEnv } = makeEnvFixture(t, { initDefault: false });
  t.after(() => {
    try { runCli(["setup", "ui-stop", "--clean-draft"], baseEnv, { expectOk: false }); } catch { /* ignore */ }
  });

  // 1. Launch setup ui WITHOUT --timeout-sec -> MUST have NO auto-countdown (timeout_seconds: null, expires_at: null)
  const started = runCli(["setup", "ui", "--workspace", wsDir, "--no-open"], baseEnv).result;
  assert.equal(started.timeout_seconds, null);
  assert.equal(started.expires_at, null);
  const parsedUrl = new URL(started.url);
  const token = parsedUrl.searchParams.get("token");
  const baseUrl = `http://127.0.0.1:${started.port}`;

  const html = await (await fetch(started.url)).text();
  assert.match(html, /\+ 新建自定义策略/);
  assert.match(html, /\+ 新增角色/);
  assert.match(html, /编辑总流程/);
  assert.match(html, /编辑职责 MD/);
  assert.doesNotMatch(html, /写单|写权|write_claim_mode|pick-writemode|nrWrite/);
  assert.doesNotMatch(html, /<select[\s>]/i);
  assert.doesNotMatch(html, /<datalist[\s>]/i);
  assert.doesNotMatch(html, /\balert\s*\(/);

  const stateRes = await (await fetch(`${baseUrl}/api/state`, { headers: { "X-Orca-Setup-Token": token } })).json();
  assert.equal(stateRes.ok, true);
  assert.equal(stateRes.timeout_seconds, null);
  assert.equal(stateRes.expires_at, null);
  assert.doesNotMatch(JSON.stringify(stateRes), /write_claim_mode|claim_policy/);

  // 2. Submit a brand-new custom strategy with brief intent (blank orchestration_md & role_md)
  const draftPayload = {
    scope: "workspace",
    workspace_root: wsDir,
    active_pack: "my-research-swarm",
    packs: {
      "my-research-swarm": {
        configure: true,
        is_custom: true,
        title: "调研双人组",
        description: "只做资料核查与交叉验证，免开工确认直接起跑。",
        fresh_worker_per_task: false,
        require_kickoff_confirmation: false,
        orchestration_md: "",
        roles: [
          {
            role: "lead_researcher",
            title: "主调研员",
            summary: "拆解调研问题并综合结论",
            enabled: true,
            default_active: true,
            primary_deputy_mode: true,
            write_claim_mode: "none",
            default_skills: [],
            role_md: "",
            candidates: [{ candidate_id: "codex", agent: "codex", model: "gpt-6.2-astra", effort: null, surface: "terminal" }]
          },
          {
            role: "fact_checker",
            title: "事实核查员",
            summary: "逐条核验一手来源",
            enabled: true,
            default_active: false,
            primary_deputy_mode: false,
            write_claim_mode: "none",
            default_skills: [],
            role_md: "",
            candidates: [{ candidate_id: "claude", agent: "claude", model: null, effort: null, surface: "terminal" }]
          }
        ]
      }
    }
  };

  const submitRes = await (await fetch(`${baseUrl}/api/submit`, {
    method: "POST",
    headers: { "X-Orca-Setup-Token": token, "Content-Type": "application/json" },
    body: JSON.stringify(draftPayload)
  })).json();
  assert.equal(submitRes.ok, true);

  // 3. Agent inspects draft -> MUST emit WARN_NEEDS_AGENT_DRAFT for missing orchestration_md & role_md!
  const inspected = runCli(["setup", "ui-draft", "--workspace", wsDir, "--draft", started.draft_file], baseEnv).result;
  assert.equal(inspected.valid, true);
  assert.ok(inspected.warnings.some((w) => w.code === "WARN_NEEDS_AGENT_DRAFT"), "MUST warn agent to draft missing docs");
  assert.ok(inspected.strategy_specs["my-research-swarm"]);

  // 4. Agent completes the docs after user review and publishes via `setup pack publish --draft ... --apply`
  const draftDoc = JSON.parse(fs.readFileSync(started.draft_file, "utf8"));
  draftDoc.payload.packs["my-research-swarm"].orchestration_md = "# 调研双人组总流程\n\n主调研员拆分问题，事实核查员独立核验。\n";
  draftDoc.payload.packs["my-research-swarm"].roles[0].role_md = "# 主调研员\n\n负责汇总核查结果。\n";
  draftDoc.payload.packs["my-research-swarm"].roles[1].role_md = "# 事实核查员\n\n只返回一手证据与出处。\n";
  fs.writeFileSync(started.draft_file, JSON.stringify(draftDoc, null, 2));

  const pub = runCli(["setup", "pack", "publish", "--draft", started.draft_file, "--workspace", wsDir, "--apply"], baseEnv).result;
  assert.equal(pub.scope, "workspace");
  assert.equal(pub.published.length, 1);
  assert.equal(pub.published[0].pack_id, "my-research-swarm");
  assert.equal(pub.activated.active_pack, "my-research-swarm");

  const wsStrategyDir = path.join(wsDir, ".agents", "orca-team", "orchestrations", "my-research-swarm");
  assert.ok(fs.existsSync(path.join(wsStrategyDir, "manifest.json")));
  assert.ok(fs.existsSync(path.join(wsStrategyDir, "orchestration.md")));
  assert.ok(fs.existsSync(path.join(wsStrategyDir, "roles", "lead_researcher.md")));
  assert.ok(fs.existsSync(path.join(wsStrategyDir, "roles", "fact_checker.md")));
  assert.ok(fs.existsSync(path.join(wsStrategyDir, "routing.json")));

  // 5. Strategy with require_kickoff_confirmation: false opens lead_researcher immediately WITHOUT kickoff-confirm or router!
  const opened = runCli(["member", "open", "--workspace", wsDir, "--pack", "my-research-swarm", "--role", "lead_researcher", "--json"], baseEnv).result;
  assert.equal(opened.opened_count, 1);
  assert.equal(opened.opened[0].member.agent, "codex");
  assert.equal(opened.opened[0].member.model, "gpt-6.2-astra");
  assert.ok(homeDir);
});

test("Antigravity effort folds into model suffix across setup set-role, setup pack publish, kickoff-confirm --save-scope, Web UI draft, and orca agent launch (effort stays empty on disk)", async (t) => {
  const { root, homeDir, wsDir, statePath, logPath, baseEnv } = makeEnvFixture(t, { initDefault: true });
  t.after(() => {
    try { runCli(["setup", "ui-stop", "--clean-draft"], baseEnv, { expectOk: false }); } catch { /* ignore */ }
  });

  // 1. setup set-role folds antigravity model + effort into suffixed model and leaves effort empty on disk
  runCli([
    "setup", "set-role", "--scope", "global", "--pack", "default",
    "--role", "pm", "--candidate", "agy", "--agent", "antigravity",
    "--model", "gemini-4-neon", "--effort", "xhigh", "--surface", "terminal", "--set-default", "--apply"
  ], baseEnv);
  const globalRoutingPath = path.join(homeDir, ".agents", "orca-team", "orchestrations", "default", "routing.json");
  let diskRouting = JSON.parse(fs.readFileSync(globalRoutingPath, "utf8"));
  assert.equal(diskRouting.roles.pm.candidates.agy.model, "gemini-4-neon-xhigh");
  assert.equal(Object.hasOwn(diskRouting.roles.pm.candidates.agy, "effort"), false, "effort MUST NOT be written on disk for antigravity");

  // Updating ONLY --effort on an existing suffixed antigravity model replaces the suffix cleanly and keeps effort absent
  runCli([
    "setup", "set-role", "--scope", "global", "--pack", "default",
    "--role", "pm", "--candidate", "agy", "--effort", "high", "--apply"
  ], baseEnv);
  diskRouting = JSON.parse(fs.readFileSync(globalRoutingPath, "utf8"));
  assert.equal(diskRouting.roles.pm.candidates.agy.model, "gemini-4-neon-high");
  assert.equal(Object.hasOwn(diskRouting.roles.pm.candidates.agy, "effort"), false);

  // Explicit conflicting --model gemini-4-neon-low --effort high MUST still fail with ERR_CONFLICTING_EFFORT
  assert.equal(
    runCli([
      "setup", "set-role", "--scope", "global", "--pack", "default",
      "--role", "pm", "--candidate", "agy", "--agent", "antigravity",
      "--model", "gemini-4-neon-low", "--effort", "high", "--apply"
    ], baseEnv, { expectOk: false }).error.code,
    "ERR_CONFLICTING_EFFORT"
  );

  // 2. roster kickoff-confirm --save-scope folds model + effort -> suffixed model + no effort in Session Schedule AND on disk, and member open launches WITHOUT --effort
  const conf = runCli([
    "roster", "kickoff-confirm", "--workspace", wsDir, "--pack", "default", "--save-scope", "workspace", "--worktree-choice", "local",
    "--schedule-json", JSON.stringify({
      roles: {
        pm: { candidate_id: "agy", agent: "antigravity", model: "gemini-4-neon", effort: "xhigh", surface: "terminal" }
      }
    })
  ], baseEnv).result;
  assert.equal(conf.approved_schedule.roles.pm.candidates.agy.model, "gemini-4-neon-xhigh");
  assert.equal(conf.approved_schedule.roles.pm.candidates.agy.effort, null);

  const wsRoutingPath = path.join(wsDir, ".agents", "orca-team", "orchestrations", "default", "routing.json");
  const wsDiskRouting = JSON.parse(fs.readFileSync(wsRoutingPath, "utf8"));
  assert.equal(wsDiskRouting.roles.pm.candidates.agy.model, "gemini-4-neon-xhigh");
  assert.equal(Object.hasOwn(wsDiskRouting.roles.pm.candidates.agy, "effort"), false);

  const opened = runCli(["member", "open", "--workspace", wsDir, "--role", "pm", "--json"], baseEnv).result;
  assert.equal(opened.opened[0].member.model, "gemini-4-neon-xhigh");
  assert.equal(opened.opened[0].member.effort, null);
  const st = JSON.parse(fs.readFileSync(statePath, "utf8"));
  assert.equal(st.launches.length, 1);
  assert.equal(st.launches[0].model, "gemini-4-neon-xhigh");
  assert.equal(st.launches[0].effort, null, "orca agent launch MUST NOT receive --effort for antigravity");
  const rawCalls = fs.readFileSync(logPath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const launchCall = rawCalls.find((args) => args[0] === "agent" && args[1] === "launch");
  assert.ok(launchCall.includes("gemini-4-neon-xhigh"));
  assert.equal(launchCall.includes("--effort"), false);

  // 3. Web UI submit + setup ui-draft + setup pack publish --draft normalize antigravity model+effort cleanly onto disk
  const started = runCli(["setup", "ui", "--workspace", wsDir, "--no-open"], baseEnv).result;
  const token = new URL(started.url).searchParams.get("token");
  const baseUrl = `http://127.0.0.1:${started.port}`;
  const submitRes = await (await fetch(`${baseUrl}/api/submit`, {
    method: "POST",
    headers: { "X-Orca-Setup-Token": token, "Content-Type": "application/json" },
    body: JSON.stringify({
      scope: "global",
      workspace_root: wsDir,
      active_pack: "agy-pack",
      packs: {
        "agy-pack": {
          configure: true,
          title: "AGY 测试策略",
          description: "验证 AGY 模型后缀落盘",
          orchestration_md: "# AGY 测试流程\n",
          roles: [{
            role: "lead",
            title: "负责人",
            summary: "负责推进",
            enabled: true,
            default_active: true,
            default_skills: [],
            role_md: "# 负责人\n",
            candidates: [{ candidate_id: "agy", agent: "antigravity", model: "gemini-4-hydrogen", effort: "medium", surface: "terminal" }]
          }]
        }
      }
    })
  })).json();
  assert.equal(submitRes.ok, true);

  const inspected = runCli(["setup", "ui-draft", "--workspace", wsDir, "--draft", started.draft_file], baseEnv).result;
  assert.equal(inspected.valid, true);
  assert.equal(inspected.normalized_packs["agy-pack"].roles.lead.candidates.agy.model, "gemini-4-hydrogen-medium");
  assert.equal(inspected.normalized_packs["agy-pack"].roles.lead.candidates.agy.effort, null);

  runCli(["setup", "pack", "publish", "--draft", started.draft_file, "--scope", "global", "--apply"], baseEnv);
  const pubRouting = JSON.parse(fs.readFileSync(path.join(homeDir, ".agents", "orca-team", "orchestrations", "agy-pack", "routing.json"), "utf8"));
  assert.equal(pubRouting.roles.lead.candidates.agy.model, "gemini-4-hydrogen-medium");
  assert.equal(Object.hasOwn(pubRouting.roles.lead.candidates.agy, "effort"), false);
  assert.ok(root);
});
