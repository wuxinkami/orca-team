#!/usr/bin/env node
import { run } from "../lib/install.mjs";

try {
  process.exitCode = await run(process.argv.slice(2));
} catch (error) {
  process.stderr.write(`orca-team: ${error?.message || String(error)}\n`);
  process.exitCode = 1;
}
