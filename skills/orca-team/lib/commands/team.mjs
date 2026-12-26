import { workspaceConfig } from "./round.mjs";
import { teamStatus } from "../domain/status.mjs";
import { resolveContext } from "./context.mjs";

export async function statusCommand({ flags, homeDir, context }) {
  const ctx = context ?? await resolveContext(flags, { homeDir, requireCaller: false });
  let pack = null;
  let effective = null;
  let activePackSource = null;
  let activeStrategyScope = null;
  try {
    const config = workspaceConfig(ctx, homeDir, flags.pack, { allowUninitialized: true });
    effective = config;
    pack = config.pack;
    activePackSource = config.active_pack_source;
    activeStrategyScope = config.active_strategy_scope;
  } catch {
    pack = null;
    effective = null;
    activePackSource = "uninitialized";
  }
  const includeClosed = Boolean(flags["include-closed"] || flags["all-seats"]);
  const verbose = Boolean(flags.verbose);
  return teamStatus({ ...ctx, homeDir, pack, effective, activePackSource, activeStrategyScope, includeClosed, verbose });
}
