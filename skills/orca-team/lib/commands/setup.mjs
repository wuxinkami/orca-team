import fs from "node:fs";
import { OrcaTeamError } from "../errors.mjs";
import { resolveWorkspacePackId } from "../domain/rounds.mjs";
import { setupBindSkill, setupDoctor, setupForm, setupInit, setupLink, setupPackList, setupPackUse, setupSetPolicy, setupSetRole } from "../setup.mjs";
import { SKILL_ROOT, getClient, resolveContext } from "./context.mjs";

export async function setupCommand({ sub, flags, multi, homeDir, positionals, context }) {
  let result;
  if (sub === "pack") {
    if (flags.global && flags.workspace?.trim()) throw new OrcaTeamError("ERR_INVALID_SCOPE", "Use --global or --workspace, not both.");
    const options = { homeDir, workspaceRoot: flags.workspace, skillRoot: SKILL_ROOT };
    return positionals[2] === "list" ? setupPackList(options) : setupPackUse({ ...options, packId: positionals[3] });
  }
  if (sub === "doctor") {
    let orcaClient = null;
    try { orcaClient = getClient(homeDir); } catch { orcaClient = null; }
    result = await setupDoctor({ homeDir, workspaceRoot: flags.workspace || null, orcaClient });
  } else if (sub === "init") {
    result = setupInit({
      skillRoot: SKILL_ROOT,
      homeDir,
      workspaceRoot: flags.workspace || null,
      scope: flags.scope || "global",
      apply: Boolean(flags.apply)
    });
  } else if (sub === "form") {
    let ctx = context;
    if (flags.pack === undefined && flags.workspace && !ctx) {
      // Without a live workspace the form still previews routing.json offline.
      try { ctx = await resolveContext(flags, { homeDir, requireCaller: false }); } catch { ctx = null; }
    }
    let orcaClient = ctx?.orcaClient;
    if (!orcaClient) {
      try { orcaClient = getClient(homeDir); } catch { orcaClient = null; }
    }
    const packId = flags.pack ?? (flags.workspace && ctx ? resolveWorkspacePackId({ runtimeDir: ctx.runtimeDir }).packId : null);
    result = await setupForm({
      packId,
      skillRoot: SKILL_ROOT,
      homeDir,
      workspaceRoot: flags.workspace || null,
      orcaClient,
      roles: multi.role || []
    });
    if (flags.markdown && !flags.json) {
      console.log(result.markdown_form);
      return;
    }
  } else if (sub === "set-role") {
    let batchRoles = null;
    if (flags["from-json"]) {
      const parsed = JSON.parse(fs.readFileSync(flags["from-json"], "utf8"));
      batchRoles = parsed?.roles && typeof parsed.roles === "object" ? parsed.roles : parsed;
    }
    const revParticipants = [
      ...(multi["review-participant"] || []),
      ...(multi["dual-review-participant"] || [])
    ];
    result = setupSetRole({
      homeDir,
      workspaceRoot: flags.workspace || null,
      scope: flags.scope || "global",
      role: flags.role || null,
      candidateId: flags.candidate,
      agent: flags.agent,
      model: flags.model,
      effort: flags.effort,
      surface: flags.surface,
      enabled: flags.enabled !== undefined ? String(flags.enabled) !== "false" : undefined,
      defaultActive: flags["default-active"] !== undefined ? String(flags["default-active"]) !== "false" : undefined,
      setDefault: Boolean(flags["set-default"]),
      removeCandidate: Boolean(flags["remove-candidate"]),
      dualReviewLead: flags["review-lead"] || flags["dual-review-lead"],
      dualReviewParticipants: revParticipants,
      clearDualReview: Boolean(flags["clear-review"] || flags["clear-dual-review"]),
      batchRoles,
      apply: Boolean(flags.apply)
    });
  } else if (sub === "bind-skill") {
    result = setupBindSkill({
      homeDir,
      workspaceRoot: flags.workspace || null,
      scope: flags.scope || "global",
      role: flags.role,
      addSkills: multi.add || [],
      removeSkills: multi.remove || [],
      apply: Boolean(flags.apply)
    });
  } else if (sub === "set-policy") {
    result = setupSetPolicy({
      homeDir,
      workspaceRoot: flags.workspace || null,
      scope: flags.scope || "global",
      freshWorkerPerTask: flags["fresh-worker-per-task"],
      apply: Boolean(flags.apply)
    });
  } else if (sub === "link") {
    result = setupLink({
      skillRoot: SKILL_ROOT,
      homeDir,
      targets: multi.target || [],
      apply: Boolean(flags.apply)
    });
  } else {
    throw new OrcaTeamError("ERR_UNKNOWN_COMMAND", `Unknown setup subcommand "${sub}".`);
  }
  return result;
}
