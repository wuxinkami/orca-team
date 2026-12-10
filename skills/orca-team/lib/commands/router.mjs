import os from "node:os";
import { parseCliArgs } from "../core/cli-args.mjs";
import { OrcaTeamError } from "../core/errors.mjs";
import { claimCommand } from "./claim.mjs";
import { dispatchCommand } from "./dispatch.mjs";
import { handoffCommand } from "./handoff.mjs";
import { mailCommand } from "./mail.mjs";
import { memberCommand } from "./member.mjs";
import { packetCommand } from "./packet.mjs";
import { reviewCommand } from "./review.mjs";
import { rosterCommand } from "./roster.mjs";
import { roundCommand } from "./round.mjs";
import { secretaryCommand } from "./secretary.mjs";
import { setupCommand } from "./setup.mjs";
import { pmCommand, statusCommand } from "./team.mjs";
import { translatorCommand } from "./translator.mjs";
import { worktreeCommand } from "./worktree.mjs";

const handlers = { setup: setupCommand, secretary: secretaryCommand, roster: rosterCommand, member: memberCommand,
  claim: claimCommand, packet: packetCommand, mail: mailCommand, handoff: handoffCommand, review: reviewCommand,
  translator: translatorCommand, worktree: worktreeCommand, dispatch: dispatchCommand, pm: pmCommand, status: statusCommand, round: roundCommand };

const packetOptions = "kind action packet-id task seat round from-role to-role to-member to-gen to-address pack orchestration-id active-skills-mode skill write-claim-id write-scope require-ack in-reply-to-packet handoff-id phase body body-file continues-packet";
const common = "help json workspace repo-id worktree main-worktree";
const commands = {
  "setup doctor": "", "setup init": "scope pack apply", "setup form": "role markdown pack",
  "setup set-role": "scope pack role candidate agent model effort surface enabled default-active set-default remove-candidate review-lead review-participant clear-review dual-review-lead dual-review-participant clear-dual-review from-json apply",
  "setup set-policy": "scope pack fresh-worker-per-task allow-multi-pm worktree-mode base-branch apply",
  "setup bind-skill": "scope pack role add remove apply", "setup link": "target apply",
  "setup ui": "pack draft timeout-sec session-id foreground no-open handshake-stdout",
  "setup ui-draft": "draft",
  "setup ui-stop": "session draft clean-draft",
  "setup pack list": "global", "setup pack use": "global scope",
  "setup pack publish": "scope draft from-json apply",
  "round start": "pack title", "round list": "",
  "secretary bind": "pack title", "secretary takeover": "approval-ref", "secretary transfer": "to-address handoff-id approval-ref",
  "secretary open": "role candidate count lead task forward-text forward-file pack surface worktree-mode base-branch branch worktree-name new-worktree",
  "roster list": "role task spec pack", "roster label-unmanaged": "address role task note", "roster reconcile": "",
  "roster kickoff-plan": "markdown pack",
  "roster kickoff-confirm": "plan-hash schedule-json from-json phase note user-reply save-scope pack worktree-choice base-branch",
  "roster reset": "seat round discard-readonly reason",
  "member open": "role candidate count lead task forward-text forward-file pack surface worktree-mode base-branch branch worktree-name new-worktree",
  "member join": "role address task spec name candidate seat-tier design-artifact-path worktree-mode base-branch pack",
  "member leave": "member",
  "member spawn": "role candidate task spec name surface prompt packet-file pre-packet-id retry-launch seat-tier design-artifact-path pack",
  "member close": "member stop-msg-id request-id", "member assign-task": "member task unassign", "member sync-session": "member",
  "claim acquire": "packet-id to task path scope-kind pack", "claim check": "packet-id path", "claim list": "",
  "claim release": "packet-id reason evidence-msg-id pack", "claim record-receipt": "packet-id evidence-msg-id pack",
  "packet parse": "file", "packet build": packetOptions + " out",
  "mail send": "packet-file to stage type subject retry-request pack", "mail reply": "packet-file msg-id stage retry-request",
  "mail stage-early-receipt": "msg-id packet-id member-id phase",
  "mail quick-send": "to subject body body-file type reply-to retry-request pack skill",
  dispatch: packetOptions + " to path scope-kind subject type retry-request",
  "handoff request": "seat reason source-packet-id request-id skill body body-file retry-request pack",
  "handoff prepare": "seat reason source-packet-id request-id", "handoff save-snapshot": "handoff-id source-msg-id body body-file",
  "handoff close-old": "handoff-id stop-msg-id", "handoff spawn-successor": "handoff-id candidate inline-snapshot retry-launch",
  "handoff complete": "handoff-id verify-msg-id verified-summary new-packet-id",
  "review start": "role task bind originator-role outer-msg-id lead participant pack",
  "review record": "round candidate packet-id summary kind skill-evidence", "review summarize": "round reply-msg-id",
  "translator bind": "speaker translator round question-id origin-msg-id", "translator resolve": "round question-id reply",
  "worktree list": "",
  "worktree close": "task target-worktree delete-branch discard-unmerged force",
  "worktree create": "repo name branch base-branch no-parent parent-worktree approval-file approval-ref retry-request",
  "pm delegate": "task seat revoke pack", status: "pack"
};
const booleanFlags = new Set("help json main-worktree apply markdown global require-ack no-parent unassign inline-snapshot set-default remove-candidate clear-review clear-dual-review enabled default-active revoke discard-readonly foreground no-open handshake-stdout clean-draft new-worktree delete-branch discard-unmerged force".split(" "));
const repeatable = new Set("role candidate path write-scope skill add remove target bind participant review-participant dual-review-participant source-packet-id new-packet-id question-id design-artifact-path".split(" "));

function spec(names) {
  return { options: Object.fromEntries(names.split(/\s+/).filter(Boolean).map(name =>
    [name, { type: booleanFlags.has(name) ? "boolean" : "string", multiple: repeatable.has(name) }])) };
}

const allOptions = spec([common, ...Object.values(commands)].join(" "));
export const usage = "orca-team.mjs <command> [options] [--json]\n" + Object.keys(commands).join(", ");

// Options can precede the command. Locate its words without validating another command's flags.
function commandWords(tokens) {
  const words = [];
  for (let i = 0; i < tokens.length && words.length < 3; i++) {
    const token = tokens[i];
    if (token === "--") return words.concat(tokens.slice(i + 1));
    if (token.startsWith("-") && token !== "-") {
      const option = allOptions.options[token.slice(2)];
      if (option?.type === "string" && tokens[i + 1] !== undefined && !tokens[i + 1].startsWith("--")) i++;
    } else {
      words.push(token);
    }
  }
  return words;
}

export async function runCommand(argv, { homeDir = os.homedir(), context = null } = {}) {
  // Preserve v1's --enabled false / --default-active false spelling.
  const tokens = [];
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === "--") { tokens.push(...argv.slice(i)); break; }
    if ((token === "--enabled" || token === "--default-active") && ["true", "false"].includes(argv[i + 1])) {
      tokens.push(token + "=" + argv[++i]);
    } else tokens.push(token);
  }
  const words = commandWords(tokens);
  const [group, sub] = words;
  const length = group === "setup" && sub === "pack" ? 3 : ["dispatch", "status"].includes(group) ? 1 : 2;
  const command = words.slice(0, length).join(" ");
  const known = Object.hasOwn(commands, command);
  const baseOptions = group === "setup" && sub === "pack" ? "help json workspace" : common;
  const parsed = parseCliArgs(tokens, known ? spec(baseOptions + " " + commands[command]) : allOptions);
  if (!tokens.length || parsed.flags.help) return { usage };
  if (!known) throw new OrcaTeamError("ERR_UNKNOWN_COMMAND", `Unknown command "${command}".`);
  const { positionals } = parsed;
  const arity = length + (command === "setup pack use" ? 1 : 0);
  if (positionals.length !== arity) {
    throw new OrcaTeamError(positionals.length < arity ? "ERR_MISSING_ARG" : "ERR_UNEXPECTED_ARG",
      command === "setup pack use" ? "Use setup pack use <pack>." : `Unexpected positional argument for "${command}".`);
  }
  return handlers[group]({ ...parsed, group, sub, homeDir, context });
}
