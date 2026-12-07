import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ALLOWED_EXACT = new Set(["package.json", "README.md", "LICENSE"]);
const ALLOWED_PREFIXES = ["bin/", "lib/", "skills/"];
const REQUIRED_FILES = [
  "package.json",
  "README.md",
  "LICENSE",
  "bin/cli.mjs",
  "lib/install.mjs",
  "skills/orca-team/SKILL.md",
  "skills/orca-team/scripts/orca-team.mjs",
  "skills/orca-team-setup/SKILL.md"
];
const FORBIDDEN_PREFIXES = ["test/", "scripts/", "docs/", ".scratch/", ".agents/", ".github/"];

const npmBin = process.platform === "win32" ? "npm.cmd" : "npm";
const raw = execFileSync(npmBin, ["pack", "--dry-run", "--json"], { cwd: ROOT, encoding: "utf8" });
const [pack] = JSON.parse(raw);
const files = (pack?.files || []).map((f) => f.path);

const errors = [];
for (const req of REQUIRED_FILES) {
  if (!files.includes(req)) errors.push(`Missing required packed file: ${req}`);
}
for (const file of files) {
  if (FORBIDDEN_PREFIXES.some((prefix) => file.startsWith(prefix))) {
    errors.push(`Forbidden file included in tarball: ${file}`);
  }
  const allowed = ALLOWED_EXACT.has(file) || ALLOWED_PREFIXES.some((prefix) => file.startsWith(prefix));
  if (!allowed) {
    errors.push(`Unexpected file included in tarball: ${file}`);
  }
}

if (errors.length > 0) {
  console.error(errors.join("\n"));
  process.exit(1);
}

console.log(`pack:check OK: ${files.length} files (${pack.unpackedSize} bytes unpacked).`);
