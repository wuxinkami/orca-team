import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { loadBuiltinPack } from "../skills/orca-team/lib/packs/registry.mjs";
import { renderKeepaliveUiHtml } from "../skills/orca-team/lib/domain/keepalive-ui-page.mjs";
import { renderSetupUiHtml } from "../skills/orca-team/lib/setup/ui-page.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const errors = [];

function walkMjs(dir) {
  if (!fs.existsSync(dir)) return [];
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === ".git") continue;
      results.push(...walkMjs(abs));
    } else if (entry.name.endsWith(".mjs")) {
      results.push(abs);
    }
  }
  return results;
}

// 1. Syntax-check every .mjs file in the repo.
const mjsFiles = ["bin", "lib", "scripts", "skills", "test"].flatMap((dir) => walkMjs(path.join(ROOT, dir))).sort();
for (const file of mjsFiles) {
  try {
    execFileSync(process.execPath, ["--check", file], { stdio: "pipe" });
  } catch (err) {
    errors.push(`Syntax error in ${path.relative(ROOT, file)}: ${err.stderr?.toString() || err.message}`);
  }
}

// 2. Verify CLI entrypoint has shebang (and executable mode on POSIX).
const cliPath = path.join(ROOT, "bin", "cli.mjs");
const cliText = fs.readFileSync(cliPath, "utf8");
if (!cliText.startsWith("#!/usr/bin/env node\n")) {
  errors.push("bin/cli.mjs must start with #!/usr/bin/env node");
}
if (process.platform !== "win32" && (fs.statSync(cliPath).mode & 0o111) === 0) {
  errors.push("bin/cli.mjs must have executable permission (+x)");
}

// 3. Validate SKILL.md frontmatter for every bundled skill.
const skillsDir = path.join(ROOT, "skills");
for (const entry of fs.readdirSync(skillsDir, { withFileTypes: true })) {
  if (!entry.isDirectory()) continue;
  const skillMd = path.join(skillsDir, entry.name, "SKILL.md");
  const rel = path.relative(ROOT, skillMd);
  if (!fs.existsSync(skillMd)) {
    errors.push(`Missing ${rel}`);
    continue;
  }
  const text = fs.readFileSync(skillMd, "utf8");
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) {
    errors.push(`${rel}: missing YAML frontmatter block`);
    continue;
  }
  const fields = new Map();
  for (const rawLine of match[1].split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const idx = line.indexOf(":");
    if (idx <= 0) {
      errors.push(`${rel}: invalid frontmatter line "${rawLine}"`);
      continue;
    }
    const key = line.slice(0, idx).trim();
    const val = line.slice(idx + 1).trim();
    if (fields.has(key)) errors.push(`${rel}: duplicate frontmatter key "${key}"`);
    fields.set(key, val);
  }
  const name = fields.get("name")?.replace(/^["']|["']$/g, "");
  const description = fields.get("description")?.replace(/^["']|["']$/g, "");
  if (!name) errors.push(`${rel}: missing frontmatter "name"`);
  else if (name !== entry.name) errors.push(`${rel}: frontmatter name "${name}" does not match folder "${entry.name}"`);
  if (!description) errors.push(`${rel}: missing frontmatter "description"`);
}

// 4. Validate every built-in orchestration pack via the runtime manifest loader.
const packsDir = path.join(ROOT, "skills", "orca-team", "orchestrations");
let packCount = 0;
for (const entry of fs.readdirSync(packsDir, { withFileTypes: true })) {
  if (!entry.isDirectory()) continue;
  try {
    loadBuiltinPack(entry.name);
    packCount++;
  } catch (err) {
    errors.push(`skills/orca-team/orchestrations/${entry.name}: ${err.message}`);
  }
}
if (packCount === 0) {
  errors.push("No built-in orchestration packs found under skills/orca-team/orchestrations/");
}

// 5. Syntax-check rendered inline <script> inside setup & keepalive Web UI HTML.
for (const [label, renderFn] of [
  ["skills/orca-team/lib/setup/ui-page.mjs", () => renderSetupUiHtml({ token: "check_token" })],
  ["skills/orca-team/lib/domain/keepalive-ui-page.mjs", () => renderKeepaliveUiHtml({ csrfToken: "check_token" })]
]) {
  try {
    const renderedHtml = renderFn();
    const scriptMatches = [...renderedHtml.matchAll(/<script>([\s\S]*?)<\/script>/g)];
    if (scriptMatches.length === 0) {
      errors.push(`${label}: missing inline <script> block`);
    }
    for (let i = 0; i < scriptMatches.length; i++) {
      new vm.Script(scriptMatches[i][1], { filename: `${label}-inline-${i + 1}.js` });
    }
  } catch (err) {
    errors.push(`${label} inline <script> syntax error: ${err.message}`);
  }
}

if (errors.length > 0) {
  console.error(errors.join("\n"));
  process.exit(1);
}

console.log(`check OK: ${mjsFiles.length} .mjs files, SKILL.md frontmatter, CLI mode, and ${packCount} orchestration packs verified.`);
