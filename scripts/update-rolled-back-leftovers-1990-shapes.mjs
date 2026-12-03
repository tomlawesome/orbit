// #1990 (note 79931): the folder shapes the installer's and Repair's suites for
// a `rolled-back` record's leftovers both run. A rollback that completes writes
// `rolled-back`, then removes files/, update-added.list and the record;
// update-added/ always stays. A run killed between the `rolled-back` write and
// the record's removal leaves the record beside update-added/ (and maybe the
// list). Those are a finished rollback's leftovers, not signs; a guard or a
// staged <entry>.orbit-rollback.<digits> beside the same record still is.
//
// Built from a healthy v1.1.0 install plus the record and its leftovers, as the
// case 6 shapes' installedWithUsableRecordAndFiles builds a usable record.

import { cpSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { NEW_IMAGE, OLD_IMAGE, installed } from "./install-update-1987-fixture.mjs";
import { addRecord, makeGuard } from "./install-update-1988-fixture.mjs";

export const STAMP = "20261127T101500Z";

/** A healthy install holding a dead `rolled-back` record (live image to v1.2.0) and no other sign; `leftovers` are "added" and/or "list". */
function rolledBack(leftovers, extra = () => {}) {
  const dir = installed();
  const recordPath = addRecord(dir, STAMP, { "from-image": OLD_IMAGE, "to-image": NEW_IMAGE, "to-version": "v1.2.0", state: "rolled-back" });
  const datedDir = dirname(recordPath);
  if (leftovers.includes("added")) {
    mkdirSync(join(datedDir, "update-added", "scripts"), { recursive: true, mode: 0o700 });
    writeFileSync(join(datedDir, "update-added", "scripts", "added-by-update.sh"), "#!/bin/sh\n", { mode: 0o755 });
  }
  if (leftovers.includes("list")) writeFileSync(join(datedDir, "update-added.list"), "scripts/added-by-update.sh\n", { mode: 0o600 });
  const folder = { dir, stamp: STAMP, datedDir, recordPath };
  extra(folder);
  return folder;
}

/** Not held: the leftovers of a finished rollback alone. The installer sets the record aside and updates; Repair raises nothing. */
export const LEFTOVER_SHAPES = [
  { id: "rolled-back-added", label: "a rolled-back record beside update-added/", build: () => rolledBack(["added"]) },
  { id: "rolled-back-list", label: "a rolled-back record beside update-added.list", build: () => rolledBack(["list"]) },
  { id: "rolled-back-added-and-list", label: "a rolled-back record beside update-added/ and update-added.list", build: () => rolledBack(["added", "list"]) },
];

/** Held as today: the same record and leftovers, and a sign that still counts. */
export const SIGN_SHAPES = [
  { id: "rolled-back-added-guard", label: "a rolled-back record beside update-added/ and the guard", build: () => rolledBack(["added"], ({ dir }) => makeGuard(dir)) },
  {
    id: "rolled-back-added-staged",
    label: "a rolled-back record beside update-added/ and a staged <entry>.orbit-rollback.<digits> copy",
    build: () => rolledBack(["added"], ({ dir }) => cpSync(join(dir, "docker-compose.yml"), join(dir, "docker-compose.yml.orbit-rollback.424242"), { preserveTimestamps: true })),
  },
  {
    id: "rolled-back-list-staged",
    label: "a rolled-back record beside update-added.list and a staged <entry>.orbit-rollback.<digits> copy",
    build: () => rolledBack(["list"], ({ dir }) => cpSync(join(dir, "docker-compose.yml"), join(dir, "docker-compose.yml.orbit-rollback.424242"), { preserveTimestamps: true })),
  },
];
