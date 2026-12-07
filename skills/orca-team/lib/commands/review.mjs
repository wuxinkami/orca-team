import { OrcaTeamError } from "../errors.mjs";
import { normalizeRoleKey } from "../config.mjs";
import { workspaceConfig } from "./round.mjs";
import { listRoster } from "../roster.mjs";
import { markReviewSummarized, recordReviewOpinion, startReview } from "../review-relay.mjs";
import { resolveContext } from "./context.mjs";

export async function reviewCommand({ sub, flags, multi, homeDir, context }) {
  let result;
  const ctx = context ?? await resolveContext(flags, { homeDir, requireCaller: true });
  if (sub === "start") {
    const eff = workspaceConfig(ctx, homeDir, flags.pack);
    const roleKey = normalizeRoleKey(flags.role, eff.pack);
    const roleCfg = eff.roles?.[roleKey];
    const rosterSnapshot = await listRoster({ runtimeDir: ctx.runtimeDir, orcaClient: ctx.orcaClient, workspace: ctx.workspace });
    const activeByAddr = new Map();
    const byCandidate = new Map();

    for (const s of rosterSnapshot.seats || []) {
      const m = s.current_member;
      if (!m || m.status !== "active" || s.handoff_id) continue;
      if (rosterSnapshot.host_verified && !m.live_on_host) continue;
      // Bind fresh host `live_session_ref` (including `|sess:<id>`) rather than stale spawn-time roster ref!
      const liveRef = m.live_session_ref || m.session_ref;
      activeByAddr.set(m.address, { address: m.address, sessionRef: liveRef, surface: m.surface, agent: m.agent, memberId: m.member_id, role: s.role });
      if (s.role === roleKey && (!s.pack_id || s.pack_id === eff.pack.pack_id) && m.candidate_id) {
        byCandidate.set(m.candidate_id, [...(byCandidate.get(m.candidate_id) || []), activeByAddr.get(m.address)]);
      }
    }
    for (const u of rosterSnapshot.unmanaged || []) {
      if (u.deliverable && u.address) {
        activeByAddr.set(u.address, { address: u.address, sessionRef: u.session_ref, surface: u.surface, agent: u.agent, memberId: null, role: u.role });
      }
    }

    const explicitBinds = new Map();
    for (const pair of multi.bind || []) {
      const eq = pair.indexOf("=");
      if (eq > 0) {
        const cid = pair.slice(0, eq);
        const addr = pair.slice(eq + 1);
        const live = activeByAddr.get(addr);
        if (!live) {
          throw new OrcaTeamError(
            "ERR_REVIEW_UNBOUND_SESSION",
            `Explicit --bind "${pair}" does not match any active deliverable session in this workspace.`
          );
        }
        explicitBinds.set(cid, live);
      }
    }

    const sessionMap = {};
    for (const [cid, list] of byCandidate.entries()) {
      if (explicitBinds.has(cid)) {
        sessionMap[cid] = explicitBinds.get(cid);
      } else if (list.length === 1) {
        sessionMap[cid] = list[0];
      } else if (list.length > 1) {
        throw new OrcaTeamError(
          "ERR_REVIEW_CANDIDATE_AMBIGUOUS",
          `Multiple (${list.length}) active seats match candidate "${cid}" under role "${roleKey}"; disambiguate with --bind ${cid}=<address>.`,
          { candidateId: cid, candidates: list.map((x) => x.address) }
        );
      }
    }
    for (const [cid, live] of explicitBinds.entries()) {
      sessionMap[cid] = live;
    }

    result = startReview({
      runtimeDir: ctx.runtimeDir,
      roleConfig: roleCfg,
      taskId: flags.task || null,
      originator: { role: flags["originator-role"] || "pm", address: ctx.caller.address, outerMsgId: flags["outer-msg-id"] || null },
      overrideLead: flags.lead || null,
      overrideParticipants: multi.participant?.length ? multi.participant : null,
      sessionMap
    });
  } else if (sub === "record") {
    const liveRosterSnapshot = await listRoster({ runtimeDir: ctx.runtimeDir, orcaClient: ctx.orcaClient, workspace: ctx.workspace });
    result = recordReviewOpinion({
      caller: ctx.caller,
      runtimeDir: ctx.runtimeDir,
      roundId: flags.round,
      candidateId: flags.candidate,
      packetId: flags["packet-id"],
      senderAddress: ctx.caller.deliverableAddress || ctx.caller.address,
      senderSessionRef: ctx.caller.sessionRef,
      liveRosterSnapshot,
      summary: flags.summary,
      skillEvidence: flags["skill-evidence"] || null,
      kind: flags.kind || "opinion"
    });
  } else if (sub === "summarize") {
    const liveRosterSnapshot = await listRoster({ runtimeDir: ctx.runtimeDir, orcaClient: ctx.orcaClient, workspace: ctx.workspace });
    result = markReviewSummarized({
      runtimeDir: ctx.runtimeDir,
      caller: ctx.caller,
      roundId: flags.round,
      replyMsgId: flags["reply-msg-id"] || null,
      liveRosterSnapshot
    });
  } else {
    throw new OrcaTeamError("ERR_UNKNOWN_COMMAND", `Unknown review subcommand "${sub}".`);
  }
  return result;
}
