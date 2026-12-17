import fs from "node:fs";
import path from "node:path";
import { OrcaTeamError } from "../errors.mjs";
import { resolveWorkspacePackId } from "../domain/rounds.mjs";
import {
  launchSetupUiBackground,
  runSetupUiServer,
  setupBindSkill,
  setupDoctor,
  setupForm,
  setupInit,
  setupLink,
  setupPackList,
  setupPackPublish,
  setupPackUse,
  setupSessionHooks,
  setupSetKeepalive,
  setupSetPolicy,
  setupSetRole,
  setupUiInspectDraft,
  setupUiStop
} from "../setup.mjs";
import { getKeepaliveDaemonStatus } from "../domain/keepalive.mjs";
import { SKILL_ROOT, getClient, resolveContext } from "./context.mjs";

export async function setupCommand({ sub, flags, multi, homeDir, positionals, context }) {
  let result;
  if (sub === "pack") {
    const action = positionals[2];
    if (flags.global && flags.workspace?.trim()) throw new OrcaTeamError("ERR_INVALID_SCOPE", "Use --global or --workspace, not both.");
    if (action === "list") {
      return setupPackList({ homeDir, workspaceRoot: flags.workspace, skillRoot: SKILL_ROOT });
    }
    if (action === "publish") {
      const scope = flags.scope || (flags.global ? "global" : (flags.workspace ? "workspace" : null));
      return setupPackPublish({
        homeDir,
        workspaceRoot: flags.workspace ? path.resolve(flags.workspace) : null,
        scope,
        draftPath: flags.draft || null,
        fromJsonPath: flags["from-json"] || null,
        apply: Boolean(flags.apply),
        skillRoot: SKILL_ROOT
      });
    }
    if (flags.scope !== undefined && flags.scope !== "global" && flags.scope !== "workspace") {
      throw new OrcaTeamError("ERR_INVALID_SCOPE", "Use --scope global or --scope workspace.");
    }
    if (flags.scope === "global" && flags.workspace?.trim()) {
      throw new OrcaTeamError("ERR_INVALID_SCOPE", "Use --scope global without --workspace, or use --scope workspace --workspace <dir>.");
    }
    if (flags.scope === "workspace" && flags.global) {
      throw new OrcaTeamError("ERR_INVALID_SCOPE", "Use --global or --scope workspace, not both.");
    }
    if (flags.scope === "workspace" && !flags.workspace?.trim()) {
      throw new OrcaTeamError("ERR_MISSING_ARG", "--scope workspace requires --workspace <dir>.");
    }
    const workspaceRoot = flags.scope === "global" || flags.global ? null : (flags.workspace ?? null);
    return setupPackUse({ homeDir, workspaceRoot, skillRoot: SKILL_ROOT, packId: positionals[3] });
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
      packId: flags.pack || null,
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
      packId: flags.pack || null,
      skillRoot: SKILL_ROOT,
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
      packId: flags.pack || null,
      skillRoot: SKILL_ROOT,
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
      packId: flags.pack || null,
      skillRoot: SKILL_ROOT,
      freshWorkerPerTask: flags["fresh-worker-per-task"],
      allowMultiPm: flags["allow-multi-pm"],
      worktreeMode: flags["worktree-mode"],
      baseBranch: flags["base-branch"],
      apply: Boolean(flags.apply)
    });
  } else if (sub === "set-keepalive") {
    const updated = setupSetKeepalive({
      homeDir,
      workspaceRoot: flags.workspace ? path.resolve(flags.workspace) : null,
      scope: flags.scope || "global",
      defaultMinutes: flags["default-minutes"],
      agent: flags.agent,
      minutes: flags.minutes,
      removeAgent: Boolean(flags["remove-agent"]),
      roles: multi.role || [],
      resetRoles: Boolean(flags["reset-roles"]),
      pollSeconds: flags["poll-seconds"],
      maxConsecutivePings: flags["max-consecutive-pings"],
      uiPort: flags["ui-port"],
      subject: flags.subject,
      prompt: flags.prompt,
      apply: Boolean(flags.apply)
    });
    const daemon = getKeepaliveDaemonStatus({ homeDir });
    result = {
      ...updated,
      daemon
    };
  } else if (sub === "link") {
    result = setupLink({
      skillRoot: SKILL_ROOT,
      homeDir,
      targets: multi.target || [],
      apply: Boolean(flags.apply),
      includeHooks: !flags["no-hooks"]
    });
  } else if (sub === "hooks") {
    result = setupSessionHooks({
      skillRoot: SKILL_ROOT,
      homeDir,
      targets: multi.target || [],
      apply: Boolean(flags.apply),
      remove: Boolean(flags.uninstall)
    });
  } else if (sub === "ui") {
    let orcaClient = context?.orcaClient || null;
    if (!orcaClient) {
      try { orcaClient = getClient(homeDir); } catch { orcaClient = null; }
    }
    const workspaceRoot = flags.workspace ? path.resolve(flags.workspace) : null;
    const timeoutSec = flags["timeout-sec"] !== undefined ? Number(flags["timeout-sec"]) : 0;
    if (flags.foreground) {
      const out = await runSetupUiServer({
        homeDir,
        workspaceRoot,
        skillRoot: SKILL_ROOT,
        orcaClient,
        worktree: flags.worktree || null,
        packId: flags.pack || null,
        seedDraftPath: flags.draft || null,
        sessionId: flags["session-id"] || null,
        timeoutSec,
        noOpen: Boolean(flags["no-open"]),
        onReady: flags["handshake-stdout"]
          ? (info) => { process.stdout.write(`ORCA_SETUP_UI_READY ${JSON.stringify(info)}\n`); }
          : null
      });
      if (flags["handshake-stdout"]) return;
      result = out;
    } else {
      result = await launchSetupUiBackground({
        cliScriptPath: path.join(SKILL_ROOT, "scripts", "orca-team.mjs"),
        homeDir,
        workspaceRoot,
        orcaClient,
        worktree: flags.worktree || null,
        packId: flags.pack || null,
        seedDraftPath: flags.draft || null,
        timeoutSec,
        noOpen: Boolean(flags["no-open"])
      });
    }
  } else if (sub === "ui-draft") {
    let orcaClient = context?.orcaClient || null;
    if (!orcaClient) {
      try { orcaClient = getClient(homeDir); } catch { orcaClient = null; }
    }
    result = await setupUiInspectDraft({
      homeDir,
      workspaceRoot: flags.workspace ? path.resolve(flags.workspace) : null,
      draftPath: flags.draft || null,
      skillRoot: SKILL_ROOT,
      orcaClient
    });
  } else if (sub === "ui-stop") {
    result = setupUiStop({
      homeDir,
      sessionId: flags.session || null,
      draftPath: flags.draft || null,
      cleanDraft: Boolean(flags["clean-draft"])
    });
  } else {
    throw new OrcaTeamError("ERR_UNKNOWN_COMMAND", `Unknown setup subcommand "${sub}".`);
  }
  return result;
}
