import { OrcaTeamError } from "../core/errors.mjs";
import { commandReads, shareRead } from "../core/read-phase.mjs";

const MAX_READS = 2;
const readers = new WeakMap();
const limited = new WeakSet();
export const listingEnvironment = Symbol("listingEnvironment");

// Count individual host processes, not worktrees. A fallback for one kind can
// overlap another lookup, but both draw from the same two slots.
function makeLimiter() {
  let active = 0;
  const waiting = [];
  return async run => {
    if (active < MAX_READS) active++;
    else await new Promise(resolve => waiting.push(resolve));
    try {
      return await run();
    } finally {
      if (waiting.length) waiting.shift()();
      else active--;
    }
  };
}

export function limitHostReads(client) {
  if (readers.has(client)) return readers.get(client);
  const local = makeLimiter();
  const reader = { ...client };
  for (const name of ["status", "worktreePs", "terminalShow", "terminalList", "agentShow", "agentList",
    "agentInstalled", "agentModels", "skillsInstalled", "inbox"]) {
    // A client can be spread to override one method in an integration. Do not
    // acquire the same command slot twice for inherited methods.
    if (typeof client[name] !== "function" || limited.has(client[name])) continue;
    reader[name] = (...args) => {
      const command = commandReads();
      const limit = command ? (command.limit ??= makeLimiter()) : local;
      return limit(() => client[name](...args));
    };
    limited.add(reader[name]);
  }
  readers.set(client, reader);
  readers.set(reader, reader);
  return reader;
}

export function readStatus(orcaClient) {
  const client = limitHostReads(orcaClient);
  return shareRead(client, "status", async () => {
    const response = await client.status();
    if (response?.ok !== true || !response.result) {
      throw new OrcaTeamError("ERR_CALLER_UNVERIFIED", "Cannot verify caller: Orca status unavailable.");
    }
    return response;
  });
}

export function isCompleteHostList(response, key, hostIds = []) {
  const result = response?.result;
  const rows = result?.[key];
  if (response?.ok !== true || !Array.isArray(rows) || rows.some(r => !r || typeof r !== "object" || Array.isArray(r)) || result.truncated ||
      (result.totalCount != null && (!Number.isSafeInteger(result.totalCount) || result.totalCount < 0 ||
        result.totalCount > rows.length))) return false;
  const scope = result.hostScope;
  // Older hosts do not return hostScope. Never disregard an explicit coverage gap.
  if (scope === undefined) return true;
  if (!scope || typeof scope !== "object" || Array.isArray(scope)) return false;
  if (scope.omittedHostIds != null && (!Array.isArray(scope.omittedHostIds) || scope.omittedHostIds.length)) return false;
  return hostIds.every(id => Array.isArray(scope.hostIds) && scope.hostIds.includes(id));
}

async function query(client, kind, options, hosts) {
  const terminals = kind === "terminals";
  let res = terminals ? await client.terminalList(options) : await client.agentList(options);
  const total = res?.result?.totalCount;
  // Only terminal list supports --limit. Do not repeatedly chase a moving total.
  if (terminals && res?.ok === true && Number.isSafeInteger(total) && total > 0 &&
      Array.isArray(res.result.terminals) && total > res.result.terminals.length) {
    res = await client.terminalList({ ...options, limit: total });
  }
  if (!isCompleteHostList(res, kind, hosts)) {
    throw new OrcaTeamError("ERR_HOST_UNAVAILABLE", "Orca returned an incomplete host listing.", { kind, ...options, hosts });
  }
  return res.result[kind];
}

// A bounded number of workers also keeps the fallback queue bounded. On failure
// stop assigning work and drain the other worker before returning the error.
async function readGroup(client, kind, environment, scopes, batch) {
  const hosts = [...new Set(scopes.map(w => w.hostId).filter(Boolean))];
  if (scopes.length === 1) {
    return query(client, kind, { environment, worktree: scopes[0].worktree }, hosts);
  }
  try {
    return await query(client, kind, { environment }, hosts);
  } catch {
    // A broad read can fail independently of the other list. Retry just this kind.
  }
  const batches = new Array(scopes.length);
  let next = 0;
  async function worker() {
    while (!batch.failure && next < scopes.length) {
      const index = next++;
      const { worktree, hostId } = scopes[index];
      try {
        if (!worktree) throw new OrcaTeamError("ERR_HOST_UNAVAILABLE", "No verified worktree selector for fallback.");
        batches[index] = await query(client, kind, { worktree, environment }, hostId ? [hostId] : []);
      } catch (error) {
        batch.failure ??= error;
      }
    }
  }
  await Promise.all([worker(), worker()]);
  if (batch.failure) throw batch.failure;
  return batches.flat();
}

export function uniqueWorkspaces(workspaces) {
  const seen = new Set();
  return workspaces.filter(w => {
    const scope = w?.address?.worktree || w?.worktreeId || w?.workspaceRoot;
    if (!scope) return false;
    const key = JSON.stringify([w.address?.environment, w.hostId, scope]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// Return only complete sets. Keep all distinct agent locations for ambiguity
// checks. Consumers still have to check the row's workspace and host.
export async function fetchHostLists({ orcaClient, workspaces, terminals = true, agents = true, fresh = false }) {
  const client = limitHostReads(orcaClient);
  const groups = new Map();
  for (const w of workspaces.length ? workspaces : [{}]) {
    const env = w.address?.environment || undefined;
    if (!groups.has(env)) groups.set(env, new Map());
    const scope = { worktree: w.address?.worktree || undefined, hostId: w.hostId || undefined };
    groups.get(env).set(JSON.stringify(scope), scope);
  }
  const result = { terminals: [], agents: [] };
  for (const [environment, group] of groups) {
    const scopes = [...group.values()];
    const batch = {};
    const read = async kind => {
      const load = () => readGroup(client, kind, environment, scopes, batch);
      const key = JSON.stringify([kind, environment, [...group.keys()].sort()]);
      const rows = await (fresh ? load() : shareRead(client, key, load)).catch(error => {
        batch.failure ??= error;
        throw error;
      });
      const seen = new Set();
      for (const row of rows) {
        // Exact copies may be repeated by different targeted queries. Conflicting
        // rows must remain distinct, even if they share a handle or session.
        const id = JSON.stringify(row);
        if (seen.has(id)) continue;
        seen.add(id);
        result[kind].push(groups.size === 1 ? row :
          Object.defineProperty({ ...row }, listingEnvironment, { value: environment || "" }));
      }
    };
    const settled = await Promise.allSettled([terminals && read("terminals"), agents && read("agents")]);
    const failed = settled.find(item => item.status === "rejected");
    if (failed) throw failed.reason;
  }
  return result;
}
