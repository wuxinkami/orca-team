import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setupInit, setupForm } from "../skills/orca-team/lib/setup.mjs";

const skillRoot = path.resolve(import.meta.dirname, "../skills/orca-team");

for (const enabled of [false, true]) {
  test(`setup form respects primary_deputy_mode=${enabled} for built-in role names`, async (t) => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "orca-role-mode-"));
    t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
    setupInit({ skillRoot, homeDir, packId: "mattpocock", scope: "global", apply: true });
    const packDir = path.join(homeDir, ".agents/orca-team/orchestrations/mattpocock");
    const manifestFile = path.join(packDir, "manifest.json");
    const manifest = JSON.parse(fs.readFileSync(manifestFile, "utf8"));
    for (const role of ["grill", "pm", "reviewer"]) {
      manifest.roles[role].primary_deputy_mode = enabled;
    }
    fs.writeFileSync(manifestFile, JSON.stringify(manifest));

    const form = await setupForm({ skillRoot, homeDir, packId: "mattpocock" });
    for (const role of ["grill", "pm", "reviewer"]) {
      const row = form.roles.find((entry) => entry.role === role);
      assert.equal(row.primary_deputy_mode, enabled, role);
      assert.equal(row.candidates[0].display_role, enabled ? `${role}(主)` : role);
      assert.ok(form.markdown_form.includes(`| \`${enabled ? `${role}(主)` : role}\` |`));
      if (!enabled) assert.ok(!form.markdown_form.includes(`\`${role}(主)\``));
    }
    if (!enabled) assert.ok(!form.markdown_form.includes("最少1主0副"));
  });
}
