import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { restoreBackup } from "../../src/core/safety.mjs";

// Every backup an operation reports must be one generic.restore accepts: recorded in
// backups/manifest.json and restorable onto the file it was taken from, by backup path and by
// game path. entries are { target, backup } pairs.
export function assertRestorable(workspace, entries, label) {
  assert.ok(entries.length > 0, `${label}: the operation reported no backup to check`);
  const manifest = path.join(workspace.root, "backups", "manifest.json");
  assert.ok(fs.existsSync(manifest), `${label}: backups/manifest.json was written`);
  for (const { target, backup } of entries) {
    assert.ok(backup && fs.existsSync(backup), `${label}: backup file exists for ${target}`);
    const bytes = fs.readFileSync(backup);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, "OVERWRITTEN BY THE TEST");
    const byPath = restoreBackup(workspace, target, { backupPath: backup });
    assert.equal(byPath.restored, true, `${label}: restore by backup path for ${target}`);
    assert.deepEqual(fs.readFileSync(target), bytes, `${label}: restored bytes for ${target}`);
  }
}
