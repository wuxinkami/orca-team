import { OrcaTeamError } from "../errors.mjs";
import { listRoster } from "../roster.mjs";
import { bindTranslator, resolveTranslatorRelay } from "../review-relay.mjs";
import { resolveContext } from "./context.mjs";

export async function translatorCommand({ sub, flags, multi, homeDir }) {
  let result;
  const ctx = await resolveContext(flags, { homeDir, requireCaller: true });
  if (sub === "bind") {
    result = await bindTranslator({
      runtimeDir: ctx.runtimeDir,
      orcaClient: ctx.orcaClient,
      workspace: ctx.workspace,
      caller: ctx.caller,
      speakerAddress: flags.speaker,
      translatorAddress: flags.translator,
      roundId: flags.round,
      questionIds: multi["question-id"] || [],
      originMsgId: flags["origin-msg-id"] || null
    });
  } else if (sub === "resolve") {
    const liveRosterSnapshot = await listRoster({ runtimeDir: ctx.runtimeDir, orcaClient: ctx.orcaClient, workspace: ctx.workspace });
    result = resolveTranslatorRelay({
      runtimeDir: ctx.runtimeDir,
      translatorAddress: ctx.caller.deliverableAddress || ctx.caller.address,
      translatorSessionRef: ctx.caller.sessionRef,
      liveRosterSnapshot,
      roundId: flags.round || null,
      questionId: flags["question-id"] || null,
      userReply: flags.reply
    });
  } else {
    throw new OrcaTeamError("ERR_UNKNOWN_COMMAND", `Unknown translator subcommand "${sub}".`);
  }
  return result;
}
