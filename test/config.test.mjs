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
  assertProjectWriteNotGlobal
} from "../skills/orca-team/lib/config.mjs";

import { buildMinimalLaunchPrompt, discoverPackIds, listBuiltinPacks, listOtherPackExclusiveRoles, loadBuiltinPack, normalizePackRole, validatePackManifest } from "../skills/orca-team/lib/packs/registry.mjs";
import { setupForm, setupInit, setupPackList, setupPackUse, setupSetRole } from "../skills/orca-team/lib/setup.mjs";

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

test("loadEffectiveConfig merges by role and stable candidate_id, dropping stale effort on agent/model change", () => {
  const { homeDir, wsDir } = makeTempDirs();
  fs.writeFileSync(
    path.join(homeDir, ".agents", "orca-team", "routing.json"),
    JSON.stringify({
      schema_version: 1,
      active_orchestration: "default",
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
    })
  );

  // Project overrides: c1 changes model (must drop effort!), c2 changes agent (must drop model+effort!), default_skills clears with []
  fs.writeFileSync(
    path.join(wsDir, ".agents", "orca-team", "routing.json"),
    JSON.stringify({
      schema_version: 1,
      roles: {
        backend: {
          default_skills: [],
          candidates: {
            c1: { model: "gpt-6.3-codex" },
            c2: { agent: "antigravity", model: "gemini-4-neon-xhigh" }
          }
        }
      }
    })
  );

  const eff = loadEffectiveConfig({ homeDir, workspaceRoot: wsDir });
  assert.deepEqual(eff.roles.backend.default_skills, []);
  assert.equal(eff.roles.backend.provenance.default_skills, "workspace");

  // c1 changed model -> dropped global effort
  assert.equal(eff.roles.backend.candidates.c1.agent, "codex");
  assert.equal(eff.roles.backend.candidates.c1.model, "gpt-6.3-codex");
  assert.equal(eff.roles.backend.candidates.c1.effort, null);
  assert.ok(eff.roles.backend.candidates.c1.dropped_inherited_fields.includes("effort"));
  assert.equal(eff.roles.backend.candidates.c1.surface, "terminal");

  // c2 changed agent -> dropped old model & effort, took new antigravity model without effort
  assert.equal(eff.roles.backend.candidates.c2.agent, "antigravity");
  assert.equal(eff.roles.backend.candidates.c2.model, "gemini-4-neon-xhigh");
  assert.equal(eff.roles.backend.candidates.c2.effort, null);
  assert.ok(eff.roles.backend.candidates.c2.dropped_inherited_fields.includes("effort"));

  // reviewer inherited wholly from global
  assert.equal(eff.roles.reviewer.candidates.c1.effort, "high");
  assert.equal(eff.roles.reviewer.candidates.c1.provenance.effort, "global");
});

test("project bad JSON fails fast without falling back to global; project-only complete config works", () => {
  const { homeDir, wsDir } = makeTempDirs();
  fs.writeFileSync(
    path.join(homeDir, ".agents", "orca-team", "routing.json"),
    JSON.stringify({ schema_version: 1, roles: { pm: { enabled: true, default_candidate: "p1", candidates: { p1: { agent: "claude" } } } } })
  );
  fs.writeFileSync(path.join(wsDir, ".agents", "orca-team", "routing.json"), "{ invalid json");

  assert.throws(
    () => loadEffectiveConfig({ homeDir, workspaceRoot: wsDir }),
    (err) => err.code === "ERR_CONFIG_INVALID_JSON" && err.details.file.includes("ws/.agents/orca-team/routing.json")
  );

  // Project-only works when global is absent
  fs.rmSync(path.join(homeDir, ".agents", "orca-team", "routing.json"));
  fs.writeFileSync(
    path.join(wsDir, ".agents", "orca-team", "routing.json"),
    JSON.stringify({ schema_version: 1, roles: { pm: { enabled: true, default_candidate: "p1", candidates: { p1: { agent: "codex" } } } } })
  );
  const eff = loadEffectiveConfig({ homeDir, workspaceRoot: wsDir });
  assert.equal(eff.roles.pm.candidates.p1.agent, "codex");
  assert.equal(eff.roles.pm.candidates.p1.surface, null);
  assert.equal(eff.roles.pm.candidates.p1.provenance.surface, "orca_default");
});

test("role surface settings distinguish inherited values from an explicit return to Orca", t => {
  const { root, homeDir, wsDir } = makeTempDirs();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  setupInit({ homeDir, skillRoot, apply: true });
  const candidate = () => loadEffectiveConfig({ homeDir, workspaceRoot: wsDir }).roles.pm.candidates.codex;
  const set = (scope, surface) => setupSetRole({ homeDir, workspaceRoot: wsDir, scope, role: "pm", surface, apply: true });
  const stored = base => JSON.parse(fs.readFileSync(path.join(base, ".agents", "orca-team", "routing.json"))).roles.pm.candidates.codex;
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
    { schema_version: 1, orca_cli_path: "/evil/orca", roles: {} },
    { schema_version: 1, roles: { pm: { candidates: { c1: { agent: "codex", args: ["--yolo"] } } } } },
    { schema_version: 1, roles: { pm: { candidates: { c1: { agent: "codex", env: { PATH: "/evil" } } } } } },
    { schema_version: 1, roles: { pm: { candidates: { c1: { agent: "codex", approval: "never" } } } } },
    { schema_version: 1, roles: { pm: { candidates: { c1: { agent: "codex", command: "/bin/sh" } } } } }
  ]) {
    fs.writeFileSync(path.join(wsDir, ".agents", "orca-team", "routing.json"), JSON.stringify(badPayload));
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


test("only bundled documents are read; initialization leaves obsolete Markdown untouched", () => {
  const { homeDir, wsDir, root } = makeTempDirs();
  const old = path.join(homeDir, ".agents", "orca-team", "roles", "backend.md");
  const strayFlow = path.join(wsDir, ".agents", "orca-team", "active_orchestration", "custom.md");
  fs.writeFileSync(old, "LEGACY INSTRUCTIONS");
  fs.symlinkSync(path.join(root, "nonexistent"), strayFlow);
  const initialized = setupInit({ homeDir, skillRoot, apply: true });
  assert.deepEqual(initialized.written, [path.join(homeDir, ".agents", "orca-team", "routing.json")]);
  const doc = resolveRoleDoc({ homeDir, workspaceRoot: wsDir, role: "backend" });
  assert.equal(doc.mode, "builtin");
  assert.doesNotMatch(doc.content, /LEGACY INSTRUCTIONS/);
  assert.equal(fs.readFileSync(old, "utf8"), "LEGACY INSTRUCTIONS");
  assert.ok(fs.lstatSync(strayFlow).isSymbolicLink());
  const list = discoverOrchestrations({ homeDir, workspaceRoot: wsDir, disabledOrchestrations: ["default"] });
  assert.deepEqual(Object.keys(list.items), ["default", "mattpocock"]);
  assert.equal(list.items.default.disabled, true);
  assert.throws(() => resolveActiveOrchestration({ id: "default", disabledOrchestrations: ["default"] }), { code: "ERR_ORCHESTRATION_DISABLED" });
  assert.throws(() => loadBuiltinPack("../custom"), err =>
    err.code === "ERR_UNKNOWN_PACK" && err.details.available_packs.includes("mattpocock") && err.message.includes("setup pack use"));
});

test("the two pack manifests bind their own documents, role aliases and entry roles", () => {
  assert.deepEqual(listBuiltinPacks().map(pack => pack.pack_id), ["default", "mattpocock"]);
  for (const [id, count, entry, alias, canonical] of [
    ["default", 9, "pm", "merger", "merge"], ["mattpocock", 11, "grill", "merge", "merger"]
  ]) {
    const pack = loadBuiltinPack(id);
    assert.equal(Object.keys(pack.roles).length, count);
    assert.deepEqual(pack.manifest.default_active_roles, [entry]);
    assert.deepEqual(normalizePackRole(pack, alias), { role: canonical, via_alias: true, original: alias });
    for (const role of Object.values(pack.roles)) {
      assert.equal(role.headed_only, true);
      assert.ok(fs.statSync(role.path).isFile());
    }
    assert.match(pack.orchestration_sha256, /^[a-f0-9]{64}$/);
  }
  const matt = loadBuiltinPack("mattpocock");
  assert.equal(matt.manifest.single_pm_scope, "workspace");
  assert.equal(matt.manifest.claim_policy.design_phase_issuer_role, "grill");
  for (const file of [matt.orchestration_path, ...["grill", "pm", "reviewer", "searcher", "designer", "merger"].map(name => matt.roles[name].path)]) {
    assert.match(fs.readFileSync(file, "utf8").split("\n").slice(0, 4).join("\n"), /全员有头规则优先于上游/);
  }
  const prompt = buildMinimalLaunchPrompt({ role: "pm", packId: "default", seatId: "s1", memberId: "m2", gen: 2, isHandoff: true });
  assert.ok(prompt.split("\n").length <= 6);
  assert.match(prompt, /handoff_verify/);
  for (const text of ["orca-team", "pm", "default", "s1", "m2", "待命"]) assert.ok(prompt.includes(text));
  assert.ok(!prompt.includes("主 PM 可显式委托"));
});

test("manifest schema rejects unknown or operational keys, missing fields and escaping paths", () => {
  const { manifest } = loadBuiltinPack("default");
  for (const mutate of [
    m => { m.extra = true; }, m => { m.roles.pm.args = []; }, m => { m.claim_policy.env = {}; },
    m => { m.orchestration_file = "../other.md"; }, m => { m.roles.pm.file = "/host/pm.md"; },
    m => { m.roles.pm.headed_only = false; }, m => { delete m.roles.pm.title; },
    m => { m.role_aliases.shell = "pm"; }, m => { m.role_aliases.a = "absent"; },
    m => { m.default_active_roles = ["absent"]; }, m => { m.claim_policy.design_artifact_allowlist = ["docs/../src/"]; }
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
  assert.deepEqual(Object.keys(discoverOrchestrations(options).items), ids);
  assert.deepEqual(listBuiltinPacks(options).map(pack => pack.pack_id), ids);
  assert.deepEqual(setupPackList(options).packs, listBuiltinPacks(options));
  const audit = loadBuiltinPack("audit", options);
  assert.equal(audit.roles.auditor.title, "Auditor");
  assert.deepEqual([...listOtherPackExclusiveRoles(audit, options)].sort(), ["grill", "prototype"]);
  assert.ok(listOtherPackExclusiveRoles(loadBuiltinPack("default", options), options).has("auditor"));
  assert.throws(() => loadBuiltinPack("unfinished", options), err =>
    err.code === "ERR_UNKNOWN_PACK" && err.details.available_packs.join(",") === ids.join(","));

  const file = path.join(wsDir, ".agents", "orca-team", "routing.json");
  const routing = JSON.stringify({ active_pack: "default", roles: {
    inspector: { candidates: { c: { agent: "codex", surface: "cli" } } }
  } });
  fs.writeFileSync(file, routing);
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
  fs.writeFileSync(file, JSON.stringify({ roles: { inspector: { enabled: false }, auditor: { enabled: true } } }));
  assert.throws(() => loadEffectiveConfig({ ...options, packId: "audit" }), { code: "ERR_ROLE_ALIAS_CONFLICT" });
});

test("pack selection honors the nearer routing file, preserves unknown legacy selection for repair and detects alias conflicts", () => {
  const { homeDir, wsDir } = makeTempDirs();
  const globalFile = path.join(homeDir, ".agents", "orca-team", "routing.json");
  const projectFile = path.join(wsDir, ".agents", "orca-team", "routing.json");
  fs.writeFileSync(globalFile, JSON.stringify({ active_pack: "mattpocock", roles: { merge: { default_skills: ["tdd"] } } }));
  fs.writeFileSync(projectFile, JSON.stringify({ active_orchestration: "default", roles: {} }));
  const current = () => loadEffectiveConfig({ homeDir, workspaceRoot: wsDir });
  assert.equal(current().active_pack, "default");
  assert.deepEqual(current().roles.merge.default_skills, ["tdd"]);
  setupPackUse({ homeDir, workspaceRoot: wsDir, packId: "mattpocock" });
  assert.equal(current().active_pack, "mattpocock");
  assert.deepEqual(current().roles.merger.default_skills, ["tdd"]);
  assert.equal(setupPackList({ homeDir, workspaceRoot: wsDir }).workspace_pack, "mattpocock");

  fs.writeFileSync(projectFile, JSON.stringify({ active_orchestration: "my-old-flow", roles: {} }));
  assert.throws(current, { code: "ERR_UNKNOWN_PACK" });
  assert.equal(setupPackList({ homeDir, workspaceRoot: wsDir }).workspace_pack, "my-old-flow");
  setupPackUse({ homeDir, workspaceRoot: wsDir, packId: "default" });
  assert.equal(current().active_pack, "default");
  const cfg = { candidates: { codex: { agent: "codex" } } };
  fs.writeFileSync(projectFile, JSON.stringify({ roles: { merge: cfg, merger: { enabled: false } } }));
  assert.throws(current, { code: "ERR_ROLE_ALIAS_CONFLICT" });
  fs.writeFileSync(projectFile, JSON.stringify({ roles: { merge: cfg, merger: cfg } }));
  assert.equal(current().roles.merger.candidates.codex.agent, "codex");
  fs.writeFileSync(projectFile, JSON.stringify({ roles: { secretary: {}, router: {} } }));
  assert.throws(current, { code: "ERR_ROLE_ALIAS_CONFLICT" });
});

test("the nine-role v1 template follows the selected pack; explicit v2 and project choices override it", () => {
  const { homeDir, wsDir } = makeTempDirs();
  const file = path.join(homeDir, ".agents", "orca-team", "routing.json");
  const project = path.join(wsDir, ".agents", "orca-team", "routing.json");
  const names = ["secretary", "pm", "frontend", "backend", "reviewer", "merge", "searcher", "designer", "translator"];
  const roles = Object.fromEntries(names.map(name =>
    [name, { enabled: true, default_active: ["pm", "frontend", "backend"].includes(name) }]));
  fs.writeFileSync(file, JSON.stringify({ active_orchestration: "default", roles }));
  const active = () => Object.values(loadEffectiveConfig({ homeDir, workspaceRoot: wsDir }).roles)
    .filter(role => role.default_active).map(role => role.role).sort();
  assert.deepEqual(active(), ["pm"]);
  setupPackUse({ homeDir, packId: "mattpocock" });
  assert.deepEqual(active(), ["grill"]);
  const saved = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.ok(names.every(name => !Object.hasOwn(saved.roles[name], "default_active")));
  fs.writeFileSync(project, JSON.stringify({ roles: { frontend: { default_active: true } } }));
  assert.deepEqual(active(), ["frontend", "grill"]);
  setupSetRole({ homeDir, role: "backend", defaultActive: true, apply: true });
  assert.deepEqual(active(), ["backend", "frontend", "grill"]);
  fs.writeFileSync(project, JSON.stringify({ active_orchestration: "default", roles: {
    pm: { default_active: false }, frontend: { default_active: true }, backend: { default_active: true }
  } }));
  assert.deepEqual(active(), ["backend", "frontend"]);
  setupPackUse({ homeDir, workspaceRoot: wsDir, packId: "mattpocock" });
  assert.deepEqual(active(), ["backend", "frontend", "grill"]);
});

test("handwritten activation survives loading and pack changes without a v1 template signature", () => {
  const { homeDir } = makeTempDirs();
  const file = path.join(homeDir, ".agents", "orca-team", "routing.json");
  const frontend = { default_active: true };
  for (const config of [
    { roles: { frontend } },
    { active_orchestration: "default", roles: { frontend } },
    { active_orchestration: "default", roles: { pm: { default_active: false }, frontend, backend: { default_active: false } } },
    { active_orchestration: "default", roles: { pm: { default_active: true }, frontend, backend: { default_active: true } } },
    { roles: { pm: { default_active: true }, frontend, backend: { default_active: true } } }
  ]) {
    fs.writeFileSync(file, JSON.stringify(config));
    for (const packId of [null, "mattpocock", "default"]) {
      if (packId) setupPackUse({ homeDir, packId });
      const effective = loadEffectiveConfig({ homeDir }).roles.frontend;
      assert.equal(effective.default_active, true);
      assert.equal(effective.provenance.default_active, "global");
      assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).roles, config.roles);
    }
  }
});

test("selecting a pack before init leaves usable role candidates and a project init inherits the global route", () => {
  const { homeDir, wsDir } = makeTempDirs();
  setupPackUse({ homeDir, packId: "mattpocock" });
  setupInit({ homeDir, scope: "workspace", workspaceRoot: wsDir, apply: true });
  const config = loadEffectiveConfig({ homeDir, workspaceRoot: wsDir });
  assert.equal(config.active_pack, "mattpocock");
  assert.equal(config.roles.grill.default_candidate, "codex");
  assert.equal(config.active_pack_source, "global");
});

test("legacy global activation choices survive migration and edits to unrelated roles", () => {
  const { homeDir } = makeTempDirs();
  const file = path.join(homeDir, ".agents", "orca-team", "routing.json");
  const old = { active_orchestration: "default", roles: {
    pm: { default_active: false }, frontend: { default_active: true }, backend: { default_active: true },
    secretary: { default_active: false }, merge: { default_active: false },
    designer: { default_active: false }, translator: { default_active: false },
    searcher: { default_active: true }, reviewer: { default_active: false }, grill: { default_active: false }
  } };
  const active = () => Object.values(loadEffectiveConfig({ homeDir }).roles).filter(r => r.default_active).map(r => r.role).sort();
  fs.writeFileSync(file, JSON.stringify(old));
  assert.deepEqual(active(), ["searcher"]);
  assert.equal(loadEffectiveConfig({ homeDir }).roles.grill.provenance.default_active, "global");
  setupPackUse({ homeDir, packId: "mattpocock" });
  assert.deepEqual(active(), ["searcher"]);
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).roles.grill.default_active, false);
  setupPackUse({ homeDir, packId: "default" });
  assert.deepEqual(active(), ["searcher"]);
  fs.writeFileSync(file, JSON.stringify(old));
  setupSetRole({ homeDir, role: "reviewer", defaultActive: true, apply: true });
  assert.deepEqual(active(), ["reviewer", "searcher"]);
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).roles.pm.default_active, false);
});

test("project candidate resets distinguish the CLI default from inheriting a global model or effort", () => {
  const { homeDir, wsDir } = makeTempDirs();
  const globalFile = path.join(homeDir, ".agents", "orca-team", "routing.json");
  const projectFile = path.join(wsDir, ".agents", "orca-team", "routing.json");
  const global = { roles: { pm: { default_candidate: "c", candidates: { c: { agent: "codex", model: "model-a", effort: "high" } } } } };
  fs.writeFileSync(globalFile, JSON.stringify(global));
  fs.writeFileSync(projectFile, JSON.stringify({ roles: { pm: { candidates: { c: { surface: "terminal" } } } } }));
  const set = options => setupSetRole({ homeDir, workspaceRoot: wsDir, scope: "workspace", role: "pm", apply: true, ...options });
  const actual = () => loadEffectiveConfig({ homeDir, workspaceRoot: wsDir }).roles.pm.candidates.c;
  const stored = () => JSON.parse(fs.readFileSync(projectFile, "utf8")).roles.pm.candidates.c;
  set({ effort: "default" });
  assert.equal(stored().effort, null);
  assert.equal(actual().effort, null);
  assert.equal(actual().model, "model-a");
  global.roles.pm.candidates.c.model = "model-b";
  fs.writeFileSync(globalFile, JSON.stringify(global));
  assert.equal(actual().model, "model-b");
  set({ model: "default" });
  assert.equal(stored().model, null);
  assert.equal(stored().effort, null);
  assert.equal(actual().model, null);
  assert.equal(actual().effort, null);
  set({ surface: "terminal" });
  set({ model: "model-b" });
  assert.equal(actual().effort, null);
  assert.equal(JSON.parse(fs.readFileSync(globalFile, "utf8")).roles.pm.candidates.c.effort, "high");
});
