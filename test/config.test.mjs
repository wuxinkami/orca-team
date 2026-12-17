import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  loadEffectiveConfig,
  resolveRoleDoc,
  discoverOrchestrations,
  resolveActiveOrchestration,
  assertProjectWriteNotGlobal,
  getRuntimeRoutingPath
} from "../skills/orca-team/lib/config.mjs";

import { buildMinimalLaunchPrompt, discoverPackIds, getPackWorkerRoles, listBuiltinPacks, listOtherPackExclusiveRoles, loadBuiltinPack, normalizePackRole, validatePackManifest } from "../skills/orca-team/lib/packs/registry.mjs";
import { buildKickoffPlan, setupForm, setupInit, setupPackList, setupPackUse, setupSetRole } from "../skills/orca-team/lib/setup.mjs";

const skillRoot = path.resolve(import.meta.dirname, "../skills/orca-team");

function makeTempDirs() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "orca-team-cfg-"));
  const homeDir = path.join(root, "home");
  const wsDir = path.join(root, "ws");
  fs.mkdirSync(path.join(homeDir, ".agents", "orca-team", "roles"), { recursive: true });
  fs.mkdirSync(path.join(homeDir, ".agents", "orca-team", "active_orchestration"), { recursive: true });
  fs.mkdirSync(path.join(wsDir, ".agents", "orca-team", "roles"), { recursive: true });
  fs.mkdirSync(path.join(wsDir, ".agents", "orca-team", "active_orchestration"), { recursive: true });
  return { root, homeDir, wsDir };
}

function materializeStrategy(baseRoot, packId, routingObj, { srcPackDir = path.join(skillRoot, "orchestrations", packId) } = {}) {
  const destDir = path.join(baseRoot, ".agents", "orca-team", "orchestrations", packId);
  fs.mkdirSync(destDir, { recursive: true });
  fs.cpSync(srcPackDir, destDir, { recursive: true });
  const routingPath = path.join(destDir, "routing.json");
  if (typeof routingObj === "string") {
    fs.writeFileSync(routingPath, routingObj);
  } else {
    fs.writeFileSync(routingPath, JSON.stringify({ schema_version: 2, pack_id: packId, ...routingObj }, null, 2));
  }
  return { dir: destDir, routingPath };
}

test("complete strategy folder resolution prefers project over global and drops stale effort on role edits", () => {
  const { homeDir, wsDir } = makeTempDirs();
  materializeStrategy(homeDir, "default", {
    roles: {
      backend: {
        enabled: true,
        default_candidate: "c1",
        default_skills: ["tdd", "code-review"],
        candidates: {
          c1: { enabled: true, agent: "codex", model: "gpt-6.2-astra", effort: "high", surface: "terminal" },
          c2: { enabled: true, agent: "claude", model: "claude-opus-4", effort: "max", surface: "terminal" }
        }
      },
      reviewer: {
        enabled: true,
        default_candidate: "c1",
        candidates: {
          c1: { enabled: true, agent: "codex", model: "gpt-6.2-astra", effort: "high" }
        }
      }
    }
  });

  // Project-scope setup edits clone global complete strategy into project orchestrations/default/ and apply edits cleanly
  setupSetRole({
    homeDir, workspaceRoot: wsDir, scope: "workspace", packId: "default", role: "backend",
    candidateId: "c1", model: "gpt-6.3-codex", apply: true
  });
  setupSetRole({
    homeDir, workspaceRoot: wsDir, scope: "workspace", packId: "default", role: "backend",
    candidateId: "c2", agent: "antigravity", model: "gemini-4-neon-xhigh", apply: true
  });

  const eff = loadEffectiveConfig({ homeDir, workspaceRoot: wsDir });
  assert.equal(eff.active_strategy_scope, "workspace");

  // c1 changed model -> dropped stale effort while keeping surface
  assert.equal(eff.roles.backend.candidates.c1.agent, "codex");
  assert.equal(eff.roles.backend.candidates.c1.model, "gpt-6.3-codex");
  assert.equal(eff.roles.backend.candidates.c1.effort, null);
  assert.equal(eff.roles.backend.candidates.c1.surface, "terminal");

  // c2 changed agent -> dropped old model & effort, took new antigravity model without effort
  assert.equal(eff.roles.backend.candidates.c2.agent, "antigravity");
  assert.equal(eff.roles.backend.candidates.c2.model, "gemini-4-neon-xhigh");
  assert.equal(eff.roles.backend.candidates.c2.effort, null);

  // reviewer copied intact into project complete folder, while global strategy stays untouched
  assert.equal(eff.roles.reviewer.candidates.c1.effort, "high");
  assert.equal(loadEffectiveConfig({ homeDir }).roles.backend.candidates.c1.model, "gpt-6.2-astra");
});

test("project bad JSON fails fast without falling back to global; project-only complete strategy works", () => {
  const { homeDir, wsDir } = makeTempDirs();
  materializeStrategy(homeDir, "default", {
    roles: { pm: { enabled: true, default_candidate: "p1", candidates: { p1: { agent: "claude" } } } }
  });
  materializeStrategy(wsDir, "default", "{ invalid json");

  assert.throws(
    () => loadEffectiveConfig({ homeDir, workspaceRoot: wsDir }),
    (err) => err.code === "ERR_CONFIG_INVALID_JSON" && err.details.file.includes("ws/.agents/orca-team/orchestrations/default/routing.json")
  );

  // Project-only complete strategy works when global is absent
  fs.rmSync(path.join(homeDir, ".agents", "orca-team", "orchestrations"), { recursive: true, force: true });
  materializeStrategy(wsDir, "default", {
    roles: { pm: { enabled: true, default_candidate: "p1", candidates: { p1: { agent: "codex" } } } }
  });
  const eff = loadEffectiveConfig({ homeDir, workspaceRoot: wsDir });
  assert.equal(eff.active_strategy_scope, "workspace");
  assert.equal(eff.roles.pm.candidates.p1.agent, "codex");
  assert.equal(eff.roles.pm.candidates.p1.surface, null);
  assert.equal(eff.roles.pm.candidates.p1.provenance.surface, "orca_default");
});

test("role surface settings distinguish explicit surface from returning to Orca default", t => {
  const { root, homeDir, wsDir } = makeTempDirs();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  setupInit({ homeDir, skillRoot, apply: true });
  const candidate = () => loadEffectiveConfig({ homeDir, workspaceRoot: wsDir }).roles.pm.candidates.codex;
  const set = (scope, surface) => setupSetRole({ homeDir, workspaceRoot: wsDir, scope, role: "pm", surface, apply: true });
  const stored = base => JSON.parse(fs.readFileSync(path.join(base, ".agents", "orca-team", "orchestrations", "default", "routing.json"))).roles.pm.candidates.codex;
  assert.equal(candidate().surface, null);
  assert.equal(candidate().provenance.surface, "orca_default");
  set("global", "cli");
  assert.equal(stored(homeDir).surface, "terminal");
  assert.equal(candidate().surface, "terminal");
  assert.equal(candidate().provenance.surface, "global");
  set("workspace", "chat");
  assert.equal(candidate().surface, "chat");
  for (const value of ["auto", "default", "", null]) {
    set("workspace", value);
    assert.equal(stored(wsDir).surface, null);
    assert.equal(candidate().surface, null);
    assert.equal(candidate().provenance.surface, "workspace");
  }
  set("global", "auto");
  assert.equal(Object.hasOwn(stored(homeDir), "surface"), false);
  assert.throws(() => set("workspace", "invalid"), { code: "ERR_INVALID_SURFACE" });
});

test("project config rejects forbidden host/command/args/env/approval keys and home-symlink project writes", () => {
  const { homeDir, wsDir, root } = makeTempDirs();
  for (const badPayload of [
    { schema_version: 2, pack_id: "default", orca_cli_path: "/evil/orca", roles: {} },
    { schema_version: 2, pack_id: "default", roles: { pm: { candidates: { c1: { agent: "codex", args: ["--yolo"] } } } } },
    { schema_version: 2, pack_id: "default", roles: { pm: { candidates: { c1: { agent: "codex", env: { PATH: "/evil" } } } } } },
    { schema_version: 2, pack_id: "default", roles: { pm: { candidates: { c1: { agent: "codex", approval: "never" } } } } },
    { schema_version: 2, pack_id: "default", roles: { pm: { candidates: { c1: { agent: "codex", command: "/bin/sh" } } } } }
  ]) {
    materializeStrategy(wsDir, "default", badPayload);
    assert.throws(
      () => loadEffectiveConfig({ homeDir, workspaceRoot: wsDir }),
      (err) => err.code === "ERR_PROJECT_SECURITY_VIOLATION"
    );
  }

  // Symlink workspace -> $HOME must be refused for project writes
  const linkToHome = path.join(root, "home-link");
  fs.symlinkSync(homeDir, linkToHome);
  assert.throws(
    () => assertProjectWriteNotGlobal({ homeDir, workspaceRoot: linkToHome }),
    (err) => err.code === "ERR_WORKSPACE_IS_HOME"
  );
});


test("presets are non-runnable before setup; materialized orchestrations are read and obsolete Markdown stays untouched", () => {
  const { homeDir, wsDir, root } = makeTempDirs();
  const old = path.join(homeDir, ".agents", "orca-team", "roles", "backend.md");
  const strayFlow = path.join(wsDir, ".agents", "orca-team", "active_orchestration", "custom.md");
  fs.writeFileSync(old, "LEGACY INSTRUCTIONS");
  fs.symlinkSync(path.join(root, "nonexistent"), strayFlow);
  assert.throws(() => loadEffectiveConfig({ homeDir, workspaceRoot: wsDir }), { code: "ERR_CONFIG_NOT_INITIALIZED" });
  assert.deepEqual(Object.keys(discoverOrchestrations({ homeDir, workspaceRoot: wsDir }).items), []);

  const initialized = setupInit({ homeDir, skillRoot, apply: true });
  assert.ok(initialized.written.includes(path.join(homeDir, ".agents", "orca-team", "orchestrations", "default", "manifest.json")));
  assert.ok(initialized.written.includes(path.join(homeDir, ".agents", "orca-team", "orchestrations", "default", "routing.json")));
  assert.ok(initialized.written.includes(path.join(homeDir, ".agents", "orca-team", "config.json")));
  const doc = resolveRoleDoc({ homeDir, workspaceRoot: wsDir, role: "backend" });
  assert.equal(doc.mode, "global");
  assert.doesNotMatch(doc.content, /LEGACY INSTRUCTIONS/);
  assert.equal(fs.readFileSync(old, "utf8"), "LEGACY INSTRUCTIONS");
  assert.ok(fs.lstatSync(strayFlow).isSymbolicLink());
  const list = discoverOrchestrations({ homeDir, workspaceRoot: wsDir, disabledOrchestrations: ["default"] });
  assert.deepEqual(Object.keys(list.items), ["default"]);
  assert.equal(list.items.default.disabled, true);
  assert.throws(() => resolveActiveOrchestration({ homeDir, workspaceRoot: wsDir, id: "default", disabledOrchestrations: ["default"] }), { code: "ERR_ORCHESTRATION_DISABLED" });
  assert.throws(() => loadBuiltinPack("../custom"), err =>
    err.code === "ERR_UNKNOWN_PACK" && err.details.available_packs.includes("mattpocock") && err.message.includes("setup pack use"));
});

test("legacy pack files and routing expose one router without changing custom files", t => {
  const { root, homeDir, wsDir } = makeTempDirs();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { dir } = materializeStrategy(homeDir, "default", {
    roles: { secretary: { default_skills: ["orca-team"], candidates: { custom: { agent: "codex" } } } }
  });
  const file = path.join(dir, "manifest.json");
  const manifest = JSON.parse(fs.readFileSync(file));
  manifest.roles.secretary = { ...manifest.roles.router, file: "secretary.md" };
  delete manifest.roles.router;
  manifest.role_aliases.router = "secretary";
  manifest.phases = { opening: { roles: ["secretary"] } };
  fs.writeFileSync(file, JSON.stringify(manifest));
  fs.renameSync(path.join(dir, "roles/router.md"), path.join(dir, "roles/secretary.md"));
  const options = { homeDir, workspaceRoot: wsDir, packId: "default" };
  const { pack, roles } = loadEffectiveConfig(options);
  assert.equal(roles.router.candidates.custom.agent, "codex");
  assert.equal(pack.roles.secretary, undefined);
  assert.deepEqual(pack.manifest.phases.opening.roles, ["router"]);
  assert.equal(resolveRoleDoc({ ...options, role: "secretary" }).role, "router");
  assert.equal(fs.readFileSync(file, "utf8"), JSON.stringify(manifest));
});

test("the two pack manifests bind their own documents, role aliases and entry roles", () => {
  assert.deepEqual(listBuiltinPacks().map(pack => pack.pack_id), ["default", "mattpocock"]);
  for (const [id, count, entry, alias, canonical] of [
    ["default", 9, "pm", "merger", "merge"], ["mattpocock", 11, "grill", "merge", "merger"]
  ]) {
    const pack = loadBuiltinPack(id);
    assert.equal(Object.keys(pack.roles).length, count);
    assert.equal(pack.roles.router.file, "router.md");
    assert.match(fs.readFileSync(pack.roles.router.path, "utf8"), /退回 PM.*不弹确认表/);
    assert.match(fs.readFileSync(pack.roles.pm.path, "utf8"), /已明确授权推送就不再问/);
    assert.throws(() => validatePackManifest({ ...pack.manifest, pm_role: "router" }), { code: "ERR_INVALID_PACK_MANIFEST" });
    assert.deepEqual(pack.manifest.default_active_roles, []);
    assert.ok(pack.manifest.user_entry_roles.includes(entry));
    assert.deepEqual(normalizePackRole(pack, alias), { role: canonical, via_alias: true, original: alias });
    for (const role of Object.values(pack.roles)) {
      assert.equal(role.headed_only, true);
      assert.ok(fs.statSync(role.path).isFile());
    }
    assert.match(pack.orchestration_sha256, /^[a-f0-9]{64}$/);
  }
  const matt = loadBuiltinPack("mattpocock");
  assert.equal(matt.manifest.single_pm_scope, "workspace");
  assert.equal(matt.manifest.design_lead_role, "grill");
  assert.ok(matt.roles.research, "mattpocock canonical research role exists");
  assert.equal(matt.roles.searcher, undefined, "searcher is an alias, not a canonical role in mattpocock");
  assert.equal(matt.roles.implementer, undefined, "mattpocock keeps frontend/backend instead of adding implementer");
  assert.deepEqual(normalizePackRole(matt, "searcher"), { role: "research", via_alias: true, original: "searcher" });
  assert.equal(matt.manifest.claim_policy, undefined);
  assert.ok(matt.manifest.phases.design.roles.includes("research"));
  assert.ok(!listOtherPackExclusiveRoles(matt).has("searcher"), "searcher alias must not be treated as another pack's exclusive role");
  assert.ok(listOtherPackExclusiveRoles(loadBuiltinPack("default")).has("research"));
  for (const file of [matt.orchestration_path, ...["grill", "research", "prototype", "pm", "reviewer", "designer", "merger"].map(name => matt.roles[name].path)]) {
    assert.match(fs.readFileSync(file, "utf8").split("\n").slice(0, 4).join("\n"), /全员有头规则优先于上游/);
  }
  const mattOrchDoc = fs.readFileSync(matt.orchestration_path, "utf8");
  const mattGrillDoc = fs.readFileSync(matt.roles.grill.path, "utf8");
  const mattProtoDoc = fs.readFileSync(matt.roles.prototype.path, "utf8");
  const mattRouterDoc = fs.readFileSync(matt.roles.router.path, "utf8");
  const mattPmDoc = fs.readFileSync(matt.roles.pm.path, "utf8");
  assert.ok(getPackWorkerRoles(matt).has("grill"), "mattpocock must enforce fresh_worker_per_task on grill");
  assert.match(mattOrchDoc, /拆派给可见的 `frontend` 与 `backend`/);
  assert.match(mattOrchDoc, /建图会话发布地图与子票后即完工关闭.*跟随本轮给 `grill` 开启的配置.*新开一组干净的 `grill`/);
  assert.match(mattOrchDoc, /`new` 模式下仅 `router` 与 `pm` 留在主工作区.*`local` 模式下全部岗位共用同一工作区/);
  assert.match(mattGrillDoc, /`grill` 每项任务.*均使用全新干净上下文，完工停写并回报后即关闭\/退役/);
  assert.match(mattGrillDoc, /完成建图并发布子票后，立即停写、回报并关闭本席位/);
  assert.match(mattGrillDoc, /只认领并解决分派给自己的这一张决策票/);
  assert.match(mattGrillDoc, /开启了主副则每张票开主副组，单 Agent 则每张票开单个 `grill`/);
  assert.match(mattGrillDoc, /主 `grill`.*须等所有副 `grill` 都回复后再汇总统一上报给用户或 PM.*直接联系 PM 汇报.*由 PM 决定是否直接关闭主副 `grill`.*不再向副 `grill` 通知停工/);
  assert.match(mattGrillDoc, /副 `grill`.*只与主 `grill` 内部协作并及时回复意见.*不等待主 `grill` 通知停工/);
  assert.match(mattProtoDoc, /`new` 模式下.*子 Orca Worktree.*`local` 模式下全部共用同一工作区/);
  assert.match(mattRouterDoc, /`new` 模式下仅 `router` 与 `pm` 留在主工作区.*`grill`、`prototype`.*`local` 模式下全部留在同一工作区/);
  assert.match(mattPmDoc, /建图席位建完图即退役.*新开干净 `grill`/);
  assert.match(mattPmDoc, /主副席位收尾.*收到主 `grill`.*由 PM 决定是否关闭该任务的主副全部席位.*无需等待主角色向副角色通知停工/);
  assert.match(mattPmDoc, /主 PM 须等所有副 PM 都回复后再汇总统一上报给用户.*副 PM 只与主 PM 内部协作.*不等待主 PM 停工通知/);
  assert.match(fs.readFileSync(matt.roles.reviewer.path, "utf8"), /主审须等所有副审都登记并回复后再.*无需再向副审通知停工.*由 PM 决定是否直接关闭主副席位.*副审回复并提交后停写待命/);
  assert.match(fs.readFileSync(loadBuiltinPack("default").roles.pm.path, "utf8"), /由 PM 直接决定是否关闭对应主副全部席位.*主角色无需再向副角色通知停工[\s\S]*主 PM 须等所有副 PM 都回复后再汇总统一上报给用户/);
  assert.match(fs.readFileSync(loadBuiltinPack("default").roles.reviewer.path, "utf8"), /主审须等所有副审都登记并回复后再汇总统一上报给 PM.*无需再向副审通知停工.*由 PM 决定是否直接关闭主副席位.*不等待主审停工通知/);
  assert.match(fs.readFileSync(path.join(skillRoot, "SKILL.md"), "utf8"), /主副协作与收尾[\s\S]*须等所有副角色都回复后再汇总统一上报给用户或 PM[\s\S]*直接联系 PM 汇报[\s\S]*不再向副角色通知停工[\s\S]*不等待主角色停工通知/);
  assert.match(fs.readFileSync(matt.roles.research.path, "utf8"), /不替其他角色做日常仓库代码搜索/);
  assert.match(mattPmDoc, /frontend.*backend/);
  const prompt = buildMinimalLaunchPrompt({ role: "pm", packId: "default", seatId: "s1", memberId: "m2", gen: 2, isHandoff: true });
  assert.ok(prompt.split("\n").length <= 6);
  assert.match(prompt, /handoff_verify/);
  for (const text of ["orca-team", "pm", "default", "s1", "m2", "待命"]) assert.ok(prompt.includes(text));
  assert.ok(!prompt.includes("主 PM 可显式委托"));
});

test("templates point to live settings and the dispatch header without prescribing business skills", () => {
  for (const { pack_id } of listBuiltinPacks()) {
    const pack = loadBuiltinPack(pack_id);
    const flow = fs.readFileSync(pack.orchestration_path, "utf8");
    for (const reference of ["manifest.json", "routing.json", "本单激活技能"]) {
      assert.ok(flow.includes(reference), `${pack.pack_id} missing ${reference}`);
    }
    assert.doesNotMatch(flow, /^\|.*阶段.*技能/m);
  }

  const matt = loadBuiltinPack("mattpocock");
  const flow = fs.readFileSync(matt.orchestration_path, "utf8");
  for (const field of ["phases", "action_skills", "default_skills"]) assert.ok(flow.includes(field));
  const docs = [flow, matt.manifest.description];
  for (const [id, role] of Object.entries(matt.roles)) {
    docs.push(matt.manifest.roles[id].summary, fs.readFileSync(role.path, "utf8"));
  }
  for (const doc of docs) {
    assert.doesNotMatch(doc, /(?:allow_multi_pm|default_active_roles|requires_phase_confirmation|default_skills)\s*[:=]/);
    assert.doesNotMatch(doc, /\b(?:grilling|grill-with-docs|wayfinder|implement-spec|tdd|codebase-design|code-review|diagnosing-bugs)\b|(?:research|prototype|pr)`? 技能/);
  }
});

test("setup and kickoff follow the configured role modes and skills without rewriting the workflow", async (t) => {
  const { root, homeDir, wsDir } = makeTempDirs();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const options = { homeDir, workspaceRoot: wsDir, skillRoot, packId: "mattpocock" };
  setupInit({ ...options, scope: "global", apply: true });
  const dir = path.join(homeDir, ".agents", "orca-team", "orchestrations", options.packId);
  const read = name => fs.readFileSync(path.join(dir, name), "utf8");
  const flow = read("orchestration.md");
  const manifest = JSON.parse(read("manifest.json"));
  const routing = JSON.parse(read("routing.json"));
  for (const role of ["grill", "pm", "reviewer"]) {
    manifest.roles[role].primary_deputy_mode = false;
    manifest.roles[role].multi_candidate_lead_mode = false;
  }
  routing.roles.pm.default_skills = ["custom-planning"];
  fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify(manifest));
  fs.writeFileSync(path.join(dir, "routing.json"), JSON.stringify(routing));
  const form = await setupForm(options);
  const plan = await buildKickoffPlan(options);
  for (const table of [form.markdown_form, plan.markdown_plan]) {
    assert.doesNotMatch(table, /(?:pm|grill|reviewer)\([主副]\)/);
    assert.match(table, /\| `pm` \|.*\| custom-planning \|/);
  }
  assert.equal(read("orchestration.md"), flow);
});

test("kickoff shows live seats without reviving offline members from the stored roster", async (t) => {
  const { root, homeDir, wsDir } = makeTempDirs();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const options = { homeDir, workspaceRoot: wsDir, skillRoot, packId: "mattpocock" };
  setupInit({ ...options, scope: "global", apply: true });
  const plan = await buildKickoffPlan({
    ...options,
    storedRoster: { router: { address: "old-router" } },
    liveRoster: {
      router_status: "offline",
      seats: [
        { role: "grill", display_name: "old-seat", current_member: { status: "active", live_on_host: false } },
        { role: "pm", display_name: "live-seat", current_member: { status: "active", live_on_host: true } }
      ]
    }
  });
  assert.match(plan.markdown_plan, /live-seat/);
  assert.doesNotMatch(plan.markdown_plan, /old-seat/);
  assert.match(plan.markdown_plan, /router.*离线/);
  assert.equal(plan.router_status, "offline");
});

test("legacy file permissions are discarded while custom scheduling roles survive", () => {
  const manifest = structuredClone(loadBuiltinPack("mattpocock").manifest);
  delete manifest.pm_role;
  delete manifest.design_lead_role;
  manifest.roles.backend.write_claim_mode = "none";
  manifest.claim_policy = {
    dev_phase_issuer_role: "backend",
    design_phase_issuer_role: "designer",
    design_artifact_allowlist: ["docs/"],
    allow_pm_delegation: false
  };
  const updated = validatePackManifest(manifest);
  assert.equal(updated.pm_role, "backend");
  assert.equal(updated.design_lead_role, "designer");
  assert.equal(updated.claim_policy, undefined);
  assert.equal(updated.roles.backend.write_claim_mode, undefined);
  assert.deepEqual(validatePackManifest(updated), updated);
});

test("manifest schema rejects unknown or operational keys, missing fields and escaping paths", () => {
  const { manifest } = loadBuiltinPack("default");
  for (const mutate of [
    m => { m.extra = true; }, m => { m.roles.pm.args = []; }, m => { m.pm_role = "missing"; },
    m => { m.orchestration_file = "../other.md"; }, m => { m.roles.pm.file = "/host/pm.md"; },
    m => { m.roles.pm.headed_only = false; }, m => { delete m.roles.pm.title; },
    m => { m.role_aliases.shell = "pm"; }, m => { m.role_aliases.a = "absent"; },
    m => { m.default_active_roles = ["absent"]; }, m => { m.design_lead_role = "absent"; }
  ]) {
    const invalid = structuredClone(manifest);
    mutate(invalid);
    assert.throws(() => validatePackManifest(invalid), { code: "ERR_INVALID_PACK_MANIFEST" });
  }
});

test("installing a third pack discovers its roles, aliases and setup view without changing routing", async t => {
  const { homeDir, wsDir, root } = makeTempDirs();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const localRoot = path.join(root, "skill");
  const packs = path.join(localRoot, "orchestrations");
  fs.cpSync(path.join(skillRoot, "orchestrations"), packs, { recursive: true });
  const dir = path.join(packs, "audit");
  fs.cpSync(path.join(packs, "default"), dir, { recursive: true });
  const manifest = loadBuiltinPack("default").manifest;
  manifest.pack_id = "audit";
  manifest.title = "Audit";
  manifest.roles.auditor = { ...manifest.roles.backend, file: "auditor.md", title: "Auditor" };
  manifest.role_aliases.inspector = "auditor";
  manifest.user_entry_roles = ["auditor"];
  manifest.default_active_roles = ["auditor"];
  fs.writeFileSync(path.join(dir, "roles", "auditor.md"), "# Auditor");
  fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify(manifest));
  fs.mkdirSync(path.join(packs, "unfinished"));
  fs.mkdirSync(path.join(packs, "Bad.Name"));
  fs.writeFileSync(path.join(packs, "Bad.Name", "manifest.json"), "{}");
  const options = { skillRoot: localRoot, homeDir, workspaceRoot: wsDir };
  const ids = ["default", "audit", "mattpocock"];
  assert.deepEqual(discoverPackIds(options), ids);
  assert.deepEqual(Object.keys(discoverOrchestrations(options).items), []);
  assert.deepEqual(listBuiltinPacks(options).map(pack => pack.pack_id), ids);
  assert.deepEqual(setupPackList(options).packs.map(p => p.pack_id), ids);
  assert.deepEqual(setupPackList(options).configured_packs, []);
  const audit = loadBuiltinPack("audit", options);
  assert.equal(audit.roles.auditor.title, "Auditor");
  assert.deepEqual([...listOtherPackExclusiveRoles(audit, options)].sort(), ["grill", "prototype", "research"]);
  assert.ok(listOtherPackExclusiveRoles(loadBuiltinPack("default", options), options).has("auditor"));
  assert.throws(() => loadBuiltinPack("unfinished", options), err =>
    err.code === "ERR_UNKNOWN_PACK" && err.details.available_packs.join(",") === ids.join(","));

  const routing = JSON.stringify({ schema_version: 2, pack_id: "audit", roles: {
    inspector: { candidates: { c: { agent: "codex", surface: "cli" } } }
  } });
  const { routingPath: file } = materializeStrategy(wsDir, "audit", routing, { srcPackDir: dir });
  assert.deepEqual(Object.keys(discoverOrchestrations(options).items), ["audit"]);
  // default is still unconfigured even though audit is materialized!
  assert.throws(() => loadEffectiveConfig({ ...options, packId: "default" }), { code: "ERR_PACK_NOT_CONFIGURED" });
  const cfg = loadEffectiveConfig({ ...options, packId: "audit" });
  assert.equal(cfg.active_pack_source, "override");
  assert.equal(cfg.roles.auditor.candidates.c.surface, "terminal");
  const form = await setupForm({ ...options, packId: "audit" });
  assert.equal(form.active_pack, "audit");
  assert.ok(form.roles.find(role => role.role === "auditor").default_active);
  assert.ok(!form.roles.some(role => role.role === "grill"));
  assert.match(form.markdown_form, /\| `terminal`（项目覆盖） \|/);
  assert.match(form.markdown_form, /跟随 Orca/);
  assert.equal(fs.readFileSync(file, "utf8"), routing);
  fs.writeFileSync(file, JSON.stringify({ schema_version: 2, pack_id: "audit", roles: { inspector: { enabled: false }, auditor: { enabled: true } } }));
  assert.throws(() => loadEffectiveConfig({ ...options, packId: "audit" }), { code: "ERR_ROLE_ALIAS_CONFLICT" });
});

test("pack selection honors the nearer config file, isolates per-pack routing, blocks unconfigured packs, and detects alias conflicts", () => {
  const { homeDir, wsDir } = makeTempDirs();
  const projectConfig = path.join(wsDir, ".agents", "orca-team", "config.json");
  const projectMattDir = path.join(wsDir, ".agents", "orca-team", "orchestrations", "mattpocock");
  materializeStrategy(homeDir, "mattpocock", { roles: { merger: { default_skills: ["tdd"] } } });
  fs.writeFileSync(path.join(homeDir, ".agents", "orca-team", "config.json"), JSON.stringify({ schema_version: 2, active_pack: "mattpocock" }));

  // Activating unconfigured "default" MUST fail with ERR_PACK_NOT_CONFIGURED
  assert.throws(() => setupPackUse({ homeDir, workspaceRoot: wsDir, packId: "default" }), { code: "ERR_PACK_NOT_CONFIGURED" });

  // Independently materialize "default" with a DIFFERENT skill set than "mattpocock"
  materializeStrategy(homeDir, "default", { roles: { merge: { default_skills: ["code-review"] } } });
  fs.writeFileSync(projectConfig, JSON.stringify({ schema_version: 2, active_pack: "default" }));
  const current = () => loadEffectiveConfig({ homeDir, workspaceRoot: wsDir });
  assert.equal(current().active_pack, "default");
  assert.deepEqual(current().roles.merge.default_skills, ["code-review"]);
  setupPackUse({ homeDir, workspaceRoot: wsDir, packId: "mattpocock" });
  assert.equal(current().active_pack, "mattpocock");
  assert.deepEqual(current().roles.merger.default_skills, ["tdd"]);
  assert.equal(setupPackList({ homeDir, workspaceRoot: wsDir }).workspace_pack, "mattpocock");

  fs.writeFileSync(projectConfig, JSON.stringify({ schema_version: 2, active_pack: "my-old-flow" }));
  assert.throws(current, { code: "ERR_UNKNOWN_PACK" });
  assert.equal(setupPackList({ homeDir, workspaceRoot: wsDir }).workspace_pack, "my-old-flow");
  setupPackUse({ homeDir, workspaceRoot: wsDir, packId: "default" });
  assert.equal(current().active_pack, "default");
  const cfg = { candidates: { codex: { agent: "codex" } } };
  materializeStrategy(wsDir, "default", { roles: { merge: cfg, merger: { enabled: false } } });
  assert.throws(current, { code: "ERR_ROLE_ALIAS_CONFLICT" });
  materializeStrategy(wsDir, "default", { roles: { merge: cfg, merger: cfg } });
  assert.equal(current().roles.merge.candidates.codex.agent, "codex");
  materializeStrategy(wsDir, "default", { roles: { router: {}, secretary: {} } });
  assert.throws(current, { code: "ERR_ROLE_ALIAS_CONFLICT" });
  // Ensure mattpocock project folder was never polluted
  assert.equal(fs.existsSync(projectMattDir), false);
});

test("legacy v1 flat routing.json and packs/ routing are non-runnable at runtime and only prefill during setup", () => {
  const { homeDir, wsDir } = makeTempDirs();
  const legacyGlobal = path.join(homeDir, ".agents", "orca-team", "routing.json");
  const names = ["secretary", "pm", "frontend", "backend", "reviewer", "merge", "searcher", "designer", "translator"];
  const roles = Object.fromEntries(names.map(name =>
    [name, { enabled: true, default_active: ["pm", "frontend", "backend"].includes(name) }]));
  fs.writeFileSync(legacyGlobal, JSON.stringify({ active_orchestration: "default", roles }));

  // Legacy v1 flat routing.json MUST NOT be runnable directly at runtime
  assert.throws(() => loadEffectiveConfig({ homeDir, workspaceRoot: wsDir }), { code: "ERR_CONFIG_NOT_INITIALIZED" });
  assert.throws(() => loadEffectiveConfig({ homeDir, workspaceRoot: wsDir, packId: "mattpocock" }), { code: "ERR_PACK_NOT_CONFIGURED" });
  assert.throws(() => setupPackUse({ homeDir, packId: "mattpocock" }), { code: "ERR_PACK_NOT_CONFIGURED" });

  // Setup init migrates legacy prefill into materialized orchestrations/default/ cleanly without unlocking mattpocock
  setupInit({ homeDir, packId: "default", skillRoot, apply: true });
  const activeDefault = Object.values(loadEffectiveConfig({ homeDir, workspaceRoot: wsDir }).roles)
    .filter(role => role.default_active).map(role => role.role).sort();
  assert.deepEqual(activeDefault, []);
  assert.throws(() => loadEffectiveConfig({ homeDir, workspaceRoot: wsDir, packId: "mattpocock" }), { code: "ERR_PACK_NOT_CONFIGURED" });

  // Independently initializing mattpocock creates orchestrations/mattpocock/ with NO roles default active
  setupInit({ homeDir, packId: "mattpocock", skillRoot, apply: true });
  setupPackUse({ homeDir, packId: "mattpocock" });
  const activeMatt = Object.values(loadEffectiveConfig({ homeDir, workspaceRoot: wsDir }).roles)
    .filter(role => role.default_active).map(role => role.role).sort();
  assert.deepEqual(activeMatt, []);

  // Per-pack edits to mattpocock never mutate default's activation
  setupSetRole({ homeDir, packId: "mattpocock", role: "backend", defaultActive: true, apply: true });
  const activeMatt2 = Object.values(loadEffectiveConfig({ homeDir, workspaceRoot: wsDir, packId: "mattpocock" }).roles)
    .filter(role => role.default_active).map(role => role.role).sort();
  assert.deepEqual(activeMatt2, ["backend"]);
  const activeDefaultAfter = Object.values(loadEffectiveConfig({ homeDir, workspaceRoot: wsDir, packId: "default" }).roles)
    .filter(role => role.default_active).map(role => role.role).sort();
  assert.deepEqual(activeDefaultAfter, []);
});

test("handwritten per-pack activation survives loading and pack switching independently", () => {
  const { homeDir } = makeTempDirs();
  const frontend = { default_active: true };
  materializeStrategy(homeDir, "default", { roles: { frontend } });
  materializeStrategy(homeDir, "mattpocock", { roles: { frontend: { default_active: false }, grill: { default_active: true } } });

  setupPackUse({ homeDir, packId: "default" });
  assert.equal(loadEffectiveConfig({ homeDir }).roles.frontend.default_active, true);
  assert.equal(loadEffectiveConfig({ homeDir }).roles.frontend.provenance.default_active, "global");

  setupPackUse({ homeDir, packId: "mattpocock" });
  assert.equal(loadEffectiveConfig({ homeDir }).roles.frontend.default_active, false);
  assert.equal(loadEffectiveConfig({ homeDir }).roles.grill.default_active, true);

  setupPackUse({ homeDir, packId: "default" });
  assert.equal(loadEffectiveConfig({ homeDir }).roles.frontend.default_active, true);
});

test("activating a pack requires independent per-pack init first and project init inherits that pack's global route", () => {
  const { homeDir, wsDir } = makeTempDirs();
  assert.throws(() => setupPackUse({ homeDir, packId: "mattpocock" }), { code: "ERR_PACK_NOT_CONFIGURED" });
  setupInit({ homeDir, packId: "mattpocock", skillRoot, apply: true });
  setupPackUse({ homeDir, packId: "mattpocock" });
  setupInit({ homeDir, scope: "workspace", workspaceRoot: wsDir, packId: "mattpocock", skillRoot, apply: true });
  const config = loadEffectiveConfig({ homeDir, workspaceRoot: wsDir });
  assert.equal(config.active_pack, "mattpocock");
  assert.equal(config.roles.grill.default_candidate, "codex");
  assert.equal(config.active_pack_source, "global");
});

test("legacy global activation choices survive migration into orchestrations/default/routing.json on unrelated role edits", () => {
  const { homeDir } = makeTempDirs();
  const legacyFile = path.join(homeDir, ".agents", "orca-team", "routing.json");
  const old = { active_orchestration: "default", roles: {
    pm: { default_active: false }, frontend: { default_active: true }, backend: { default_active: true },
    router: { default_active: false }, merge: { default_active: false },
    designer: { default_active: false }, translator: { default_active: false },
    searcher: { default_active: true }, reviewer: { default_active: false }
  } };
  fs.writeFileSync(legacyFile, JSON.stringify(old));
  // Still non-runnable until setup migrates into orchestrations/default/
  assert.throws(() => loadEffectiveConfig({ homeDir }), { code: "ERR_CONFIG_NOT_INITIALIZED" });
  setupSetRole({ homeDir, packId: "default", role: "reviewer", defaultActive: true, apply: true });
  const active = () => Object.values(loadEffectiveConfig({ homeDir }).roles).filter(r => r.default_active).map(r => r.role).sort();
  assert.deepEqual(active(), ["reviewer", "searcher"]);
  const migrated = JSON.parse(fs.readFileSync(path.join(homeDir, ".agents", "orca-team", "orchestrations", "default", "routing.json"), "utf8"));
  assert.equal(migrated.roles.pm.default_active, false);
});

test("project candidate resets clear effort/model cleanly without mutating global standalone strategy", () => {
  const { homeDir, wsDir } = makeTempDirs();
  const global = { schema_version: 2, pack_id: "default", roles: { pm: { default_candidate: "c", candidates: { c: { agent: "codex", model: "model-a", effort: "high" } } } } };
  const { routingPath: globalFile } = materializeStrategy(homeDir, "default", global);
  const { routingPath: projectFile } = materializeStrategy(wsDir, "default", {
    roles: { pm: { default_candidate: "c", candidates: { c: { agent: "codex", model: "model-a", effort: "high", surface: "terminal" } } } }
  });
  const set = options => setupSetRole({ homeDir, workspaceRoot: wsDir, scope: "workspace", packId: "default", role: "pm", apply: true, ...options });
  const actual = () => loadEffectiveConfig({ homeDir, workspaceRoot: wsDir }).roles.pm.candidates.c;
  const stored = () => JSON.parse(fs.readFileSync(projectFile, "utf8")).roles.pm.candidates.c;
  set({ effort: "default" });
  assert.equal(stored().effort, null);
  assert.equal(actual().effort, null);
  assert.equal(actual().model, "model-a");
  set({ model: "default" });
  assert.equal(stored().model, null);
  assert.equal(stored().effort, null);
  assert.equal(actual().model, null);
  assert.equal(actual().effort, null);
  set({ surface: "terminal" });
  set({ model: "model-b" });
  assert.equal(actual().effort, null);
  assert.equal(actual().model, "model-b");
  assert.equal(JSON.parse(fs.readFileSync(globalFile, "utf8")).roles.pm.candidates.c.effort, "high");
  assert.equal(JSON.parse(fs.readFileSync(globalFile, "utf8")).roles.pm.candidates.c.model, "model-a");
});

test("runtime routing snapshot seeds once from project/global defaults, stays authoritative for the team, and re-seeds per new team runtime", () => {
  const { root, homeDir, wsDir } = makeTempDirs();
  const runtimeDir = path.join(root, "runtime-1");
  materializeStrategy(homeDir, "default", {
    fresh_worker_per_task: true,
    roles: {
      backend: {
        enabled: true,
        default_candidate: "codex",
        default_skills: ["tdd"],
        candidates: {
          codex: { enabled: true, agent: "codex", model: "gpt-6.2-astra", surface: "terminal" }
        }
      }
    }
  });
  const project = materializeStrategy(wsDir, "default", {
    fresh_worker_per_task: false,
    roles: {
      backend: {
        enabled: true,
        default_candidate: "codex",
        default_skills: ["code-review"],
        candidates: {
          codex: { enabled: true, agent: "codex", model: "gpt-6.1-sol", surface: "terminal" }
        }
      }
    }
  });

  // First team runtime load copies the winning project default (not merged/live link) into its runtime copy.
  const eff1 = loadEffectiveConfig({ homeDir, workspaceRoot: wsDir, runtimeDir });
  const runtimeFile = getRuntimeRoutingPath(runtimeDir, "default");
  assert.ok(fs.existsSync(runtimeFile), "runtime routing snapshot must be created under runtime/orchestrations/<pack>/routing.json");
  const snapshot = JSON.parse(fs.readFileSync(runtimeFile, "utf8"));
  assert.equal(snapshot.pack_id, "default");
  assert.equal(snapshot.fresh_worker_per_task, false);
  assert.equal(snapshot.roles.backend.default_candidate, "codex");
  assert.equal(snapshot.roles.backend.candidates.codex.model, "gpt-6.1-sol");
  assert.deepEqual(snapshot.roles.backend.default_skills, ["code-review"]);
  assert.equal(Object.hasOwn(snapshot, "active_pack"), false);
  assert.equal(eff1.active_strategy_scope, "runtime");
  assert.equal(eff1.fresh_worker_per_task_source, "runtime");
  assert.equal(eff1.roles.backend.source, "runtime");
  assert.equal(eff1.roles.backend.candidates.codex.provenance.model, "runtime");
  assert.equal(eff1.roles.backend.candidates.codex.model, "gpt-6.1-sol");

  // Later edits to project/global default seeds must not leak into the existing team.
  const projectRouting = JSON.parse(fs.readFileSync(project.routingPath, "utf8"));
  projectRouting.roles.backend.candidates.claude = { enabled: true, agent: "claude", model: "claude-opus-4", surface: "terminal" };
  projectRouting.roles.backend.default_candidate = "claude";
  projectRouting.fresh_worker_per_task = true;
  fs.writeFileSync(project.routingPath, JSON.stringify({ schema_version: 2, pack_id: "default", ...projectRouting }, null, 2));
  const globalRoutingPath = path.join(homeDir, ".agents", "orca-team", "orchestrations", "default", "routing.json");
  fs.writeFileSync(globalRoutingPath, JSON.stringify({
    schema_version: 2,
    pack_id: "default",
    fresh_worker_per_task: true,
    roles: { backend: { default_candidate: "claude", candidates: { claude: { agent: "claude", model: "claude-opus-4" } } } }
  }, null, 2));
  const effAfterSourceEdit = loadEffectiveConfig({ homeDir, workspaceRoot: wsDir, runtimeDir });
  assert.equal(effAfterSourceEdit.active_strategy_scope, "runtime");
  assert.equal(effAfterSourceEdit.fresh_worker_per_task, false);
  assert.equal(effAfterSourceEdit.roles.backend.default_candidate, "codex");
  assert.equal(effAfterSourceEdit.roles.backend.candidates.codex.model, "gpt-6.1-sol");

  // Mid-team edits to the runtime copy are authoritative immediately on reload.
  const runtimeUpdated = JSON.parse(fs.readFileSync(runtimeFile, "utf8"));
  runtimeUpdated.fresh_worker_per_task = true;
  runtimeUpdated.roles.backend.candidates.codex.model = "gpt-6.2-astra";
  fs.writeFileSync(runtimeFile, JSON.stringify(runtimeUpdated, null, 2));
  const effAfterRuntimeEdit = loadEffectiveConfig({ homeDir, workspaceRoot: wsDir, runtimeDir });
  assert.equal(effAfterRuntimeEdit.active_strategy_scope, "runtime");
  assert.equal(effAfterRuntimeEdit.fresh_worker_per_task, true);
  assert.equal(effAfterRuntimeEdit.roles.backend.candidates.codex.model, "gpt-6.2-astra");

  // A new team runtime directory gets a fresh copy seeded from current project/global defaults.
  const runtimeDir2 = path.join(root, "runtime-2");
  const effNewTeam = loadEffectiveConfig({ homeDir, workspaceRoot: wsDir, runtimeDir: runtimeDir2 });
  const newSnapshot = JSON.parse(fs.readFileSync(getRuntimeRoutingPath(runtimeDir2, "default"), "utf8"));
  assert.equal(newSnapshot.roles.backend.default_candidate, "claude");
  assert.equal(newSnapshot.roles.backend.candidates.claude.model, "claude-opus-4");
  assert.equal(newSnapshot.fresh_worker_per_task, true);
  assert.equal(effNewTeam.active_strategy_scope, "runtime");
  assert.equal(effNewTeam.roles.backend.default_candidate, "claude");

  // Deleting the team snapshot re-seeds it from the current source defaults on next load.
  fs.rmSync(runtimeFile);
  const effReseeded = loadEffectiveConfig({ homeDir, workspaceRoot: wsDir, runtimeDir });
  assert.ok(fs.existsSync(runtimeFile));
  const reseeded = JSON.parse(fs.readFileSync(runtimeFile, "utf8"));
  assert.equal(reseeded.roles.backend.default_candidate, "claude");
  assert.equal(effReseeded.active_strategy_scope, "runtime");

  // Runtime pack docs still load via global materialized docs even if the project pack folder is removed.
  fs.rmSync(path.join(wsDir, ".agents", "orca-team", "orchestrations", "default"), { recursive: true, force: true });
  const effAfterProjectFolderRemoved = loadEffectiveConfig({ homeDir, workspaceRoot: wsDir, runtimeDir });
  assert.equal(effAfterProjectFolderRemoved.active_strategy_scope, "runtime");
  assert.equal(effAfterProjectFolderRemoved.roles.backend.default_candidate, "claude");
});
