#!/usr/bin/env node
import { isOrcaTeamError } from "../lib/core/errors.mjs";
import { runCommand } from "../lib/commands/router.mjs";

try {
  const argv = process.argv.slice(2);
  const result = await runCommand(argv);
  if (result?.usage) {
    console.log(JSON.stringify({ ok: true, usage: result.usage }, null, 2));
  } else if (result?.opened_count !== undefined && !argv.some(arg => arg === "--json" || arg === "--json=true")) {
    console.log(result.summary);
  } else if (result !== undefined) {
    console.log(JSON.stringify({ ok: true, result }, null, 2));
  }
} catch (err) {
  const envelope = isOrcaTeamError(err) ? err.toJSON() : {
    ok: false, error: { code: "ERR_UNEXPECTED", message: err?.message || String(err) }
  };
  console.error(JSON.stringify(envelope, null, 2));
  process.exitCode = 1;
}
