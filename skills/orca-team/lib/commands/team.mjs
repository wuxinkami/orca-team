import { callerSeatPackId, workspaceConfig } from "./round.mjs";
import { delegatePmTask } from "../domain/policy.mjs";
import { teamStatus } from "../domain/status.mjs";
import { resolveContext } from "./context.mjs";

export async function statusCommand({ flags, homeDir, context }) {
  const ctx = context ?? await resolveContext(flags, { homeDir, requireCaller: false });
  let pack = null;
  let activePackSource = null;
  try {
    const config = workspaceConfig(ctx, homeDir, flags.pack, { allowUninitialized: true });
    pack = config.pack;
    activePackSource = config.active_pack_source;
  } catch {
    pack = null;
    activePackSource = "uninitialized";
  }
  return teamStatus({ ...ctx, homeDir, pack, activePackSource });
}

export async function pmCommand({ flags, homeDir, context }) {
  const ctx = context ?? await resolveContext(flags, { homeDir });
  const { pack } = workspaceConfig(ctx, homeDir, flags.pack ?? callerSeatPackId(ctx));
  return delegatePmTask({ runtimeDir: ctx.runtimeDir, caller: ctx.caller, pack,
    taskId: flags.task, seatId: flags.seat, revoke: flags.revoke === true });
}
