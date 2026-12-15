import { AsyncLocalStorage } from "node:async_hooks";

// One command can resolve a physical workspace and its Home, then inspect the same
// live team several times. Never share snapshots between commands or lock epochs.
const commands = new AsyncLocalStorage();

export function withCommandReads(readOnly, fn) {
  return commands.run({
    requests: new WeakMap(),
    paths: readOnly ? new Map() : null,
    rosters: readOnly ? new Map() : null
  }, fn);
}

export function commandReads() {
  return commands.getStore();
}

export function endReadPhase() {
  const state = commandReads();
  if (state) {
    state.requests = null;
    state.paths = null;
    state.rosters = null;
  }
}

// Only callers that have validated a complete reply may fulfill a cached read.
export function shareRead(client, key, fetch) {
  const requests = commandReads()?.requests;
  if (!requests) return fetch();
  let results = requests.get(client);
  if (!results) requests.set(client, results = new Map());
  if (!results.has(key)) {
    results.set(key, fetch().catch(error => {
      results.delete(key);
      throw error;
    }));
  }
  return results.get(key);
}
