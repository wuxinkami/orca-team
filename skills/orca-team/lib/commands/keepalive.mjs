import path from "node:path";
import { OrcaTeamError } from "../core/errors.mjs";
import { validateKeepalivePollIntervalSeconds, validateKeepaliveUiPort } from "../config/keepalive.mjs";
import { resolveKeepaliveConfig } from "../config/routing.mjs";
import {
  getKeepaliveDaemonStatus,
  getKeepaliveStatus,
  resolveMemberOverrideTarget,
  runKeepaliveDaemonForeground,
  runKeepaliveTick,
  startKeepaliveBackground,
  stopKeepaliveDaemon,
  triggerKeepalivePingNow
} from "../domain/keepalive.mjs";
import {
  setKeepalivePaused,
  setMemberKeepaliveOverride,
  setWorkspaceKeepaliveOverride
} from "../domain/keepalive-overrides.mjs";
import { startKeepaliveUiServer } from "../domain/keepalive-server.mjs";
import { openSetupUrl } from "../setup/ui-server.mjs";
import { SKILL_ROOT } from "./context.mjs";

function parsePollSeconds(raw) {
  if (raw === undefined) return null;
  const clean = String(raw).trim();
  if (!clean || !/^\d+(?:\.\d+)?$/.test(clean)) {
    throw new OrcaTeamError("ERR_INVALID_ARG", `--poll-seconds must be a number between 1 and 3600 (got "${raw}").`, { value: raw });
  }
  return validateKeepalivePollIntervalSeconds(Number(clean));
}

function parseUiPort(raw) {
  if (raw === undefined) return null;
  const clean = String(raw).trim();
  if (!clean || !/^\d+$/.test(clean)) {
    throw new OrcaTeamError("ERR_INVALID_ARG", `--ui-port must be 0 or an integer between 1024 and 65535 (got "${raw}").`, { value: raw });
  }
  return validateKeepaliveUiPort(Number(clean));
}

function parseTriStateEnabled(raw) {
  if (raw === undefined) return undefined;
  if (typeof raw === "boolean") return raw;
  const clean = String(raw).trim().toLowerCase();
  if (clean === "true" || clean === "1" || clean === "on" || clean === "yes") return true;
  if (clean === "false" || clean === "0" || clean === "off" || clean === "no") return false;
  if (clean === "reset" || clean === "clear" || clean === "inherit" || clean === "null") return null;
  throw new OrcaTeamError("ERR_INVALID_ARG", `Expected true, false, or reset for --enabled (got "${raw}").`, { value: raw });
}

function parseOptionalMinutes(raw) {
  if (raw === undefined) return undefined;
  const clean = String(raw).trim().toLowerCase();
  if (clean === "clear" || clean === "reset" || clean === "inherit" || clean === "null" || clean === "") return null;
  if (!/^\d+(?:\.\d+)?$/.test(clean)) {
    throw new OrcaTeamError("ERR_INVALID_ARG", `--minutes must be a positive number or "clear" (got "${raw}").`, { value: raw });
  }
  const num = Number(clean);
  if (!Number.isFinite(num) || num <= 0) {
    throw new OrcaTeamError("ERR_INVALID_ARG", `--minutes must be > 0 or "clear" (got "${raw}").`, { value: raw });
  }
  return num;
}

export async function keepaliveCommand({ sub, flags, homeDir, context }) {
  const cliScriptPath = path.join(SKILL_ROOT, "scripts", "orca-team.mjs");

  if (sub === "status") {
    return getKeepaliveStatus({
      homeDir,
      workspaceRoot: flags.workspace ? path.resolve(flags.workspace) : null
    });
  }

  if (sub === "run-once") {
    return runKeepaliveTick({
      homeDir,
      orcaClient: context?.orcaClient || null,
      dryRun: Boolean(flags["dry-run"])
    });
  }

  if (sub === "stop") {
    return stopKeepaliveDaemon({ homeDir });
  }

  if (sub === "pause") {
    const overrides = await setKeepalivePaused({ homeDir, paused: true });
    return { paused: true, overrides };
  }

  if (sub === "resume") {
    const overrides = await setKeepalivePaused({ homeDir, paused: false });
    return { paused: false, overrides };
  }

  if (sub === "set") {
    const wsKey = flags["workspace-key"]?.trim();
    if (!wsKey) {
      throw new OrcaTeamError("ERR_MISSING_ARG", "keepalive set requires --workspace-key <ws_...>.");
    }
    const enabled = parseTriStateEnabled(flags.enabled);
    const minutes = parseOptionalMinutes(flags.minutes);
    const reset = Boolean(flags.reset);
    const hasMemberTarget = Boolean(flags.member || flags.role);

    if (!hasMemberTarget) {
      if (minutes !== undefined) {
        throw new OrcaTeamError("ERR_INVALID_ARG", "--minutes applies to a member target; pass --member <id> or --role <role>.");
      }
      if (!reset && enabled === undefined) {
        throw new OrcaTeamError("ERR_MISSING_ARG", "keepalive set requires --enabled true|false|reset (or --reset).");
      }
      const overrides = await setWorkspaceKeepaliveOverride({
        homeDir,
        workspaceKey: wsKey,
        enabled: reset ? null : enabled
      });
      return { scope: "workspace", workspace_key: wsKey, overrides };
    }

    if (!reset && enabled === undefined && minutes === undefined) {
      throw new OrcaTeamError("ERR_MISSING_ARG", "keepalive set for a member requires --enabled, --minutes, or --reset.");
    }
    const target = resolveMemberOverrideTarget({
      homeDir,
      workspaceKey: wsKey,
      memberId: flags.member || null,
      role: flags.role || null
    });
    const overrides = await setMemberKeepaliveOverride({
      homeDir,
      overrideKey: target.override_key,
      enabled,
      minutes,
      reset
    });
    return {
      scope: "member",
      workspace_key: wsKey,
      member_id: target.member.member_id || null,
      override_key: target.override_key,
      overrides
    };
  }

  if (sub === "ping") {
    const wsKey = flags["workspace-key"]?.trim();
    const memberId = flags.member?.trim();
    if (!wsKey || !memberId) {
      throw new OrcaTeamError("ERR_MISSING_ARG", "keepalive ping requires --workspace-key <ws_...> --member <member_id>.");
    }
    return triggerKeepalivePingNow({
      homeDir,
      orcaClient: context?.orcaClient || null,
      workspaceKey: wsKey,
      memberId
    });
  }

  if (sub === "ui") {
    const uiPortOverride = parseUiPort(flags["ui-port"]);
    if (uiPortOverride === 0) {
      throw new OrcaTeamError("ERR_INVALID_ARG", "keepalive ui cannot use --ui-port 0 (which disables the HTTP console).");
    }
    let daemon = getKeepaliveDaemonStatus({ homeDir });
    let startedDaemon = false;
    if (!daemon.running) {
      const started = await startKeepaliveBackground({
        cliScriptPath,
        homeDir,
        uiPortOverride
      });
      startedDaemon = !started.already_running;
      daemon = {
        running: true,
        pid: started.pid,
        ui_port: started.ui_port,
        ui_url: started.ui_url,
        daemon_file: started.daemon_file,
        state_file: started.state_file,
        log_file: started.log_file
      };
    }
    if (!daemon.ui_url) {
      throw new OrcaTeamError(
        "ERR_KEEPALIVE_UI_DISABLED",
        "Keepalive daemon is running without an HTTP console (ui_port=0). Update keepalive.ui_port in ~/.agents/orca-team/config.json and restart with keepalive stop && keepalive ui."
      );
    }
    const opened = await openSetupUrl({ url: daemon.ui_url, noOpen: Boolean(flags["no-open"]) });
    return {
      ui_url: daemon.ui_url,
      ui_port: daemon.ui_port,
      pid: daemon.pid,
      started_daemon: startedDaemon,
      opened_via: opened.opened_via
    };
  }

  if (sub === "start") {
    const pollSecondsOverride = parsePollSeconds(flags["poll-seconds"]);
    const uiPortOverride = parseUiPort(flags["ui-port"]);
    if (flags.foreground) {
      const out = await runKeepaliveDaemonForeground({
        homeDir,
        orcaClient: context?.orcaClient || null,
        pollSecondsOverride,
        uiPortOverride,
        startUiServer: startKeepaliveUiServer,
        onReady: flags["handshake-stdout"]
          ? (info) => { process.stdout.write(`ORCA_KEEPALIVE_READY ${JSON.stringify(info)}\n`); }
          : null
      });
      if (flags["handshake-stdout"]) return;
      return out;
    }

    const started = await startKeepaliveBackground({
      cliScriptPath,
      homeDir,
      pollSecondsOverride,
      uiPortOverride
    });
    let configActive = false;
    try {
      configActive = resolveKeepaliveConfig({ homeDir }).active;
    } catch {
      configActive = false;
    }
    return {
      ...started,
      config_active: configActive,
      ...(configActive
        ? {}
        : {
            warning: "当前 ~/.agents/orca-team/config.json 尚未启用任何 >0 分钟的保活规则；后台进程会持续待命，可在控制台网页或 config.json 中随时启用。"
          })
    };
  }

  throw new OrcaTeamError("ERR_UNKNOWN_COMMAND", `Unknown keepalive subcommand "${sub}".`);
}
