import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

// #2014 (decision note, section 6): the two lines docs/upgrades-and-backups.md
// gains, word for word, each right after the sentence the note names. The file
// is wrapped Markdown, so whitespace runs (line breaks included) are compared as
// one space. Written from the specification alone, before the change.

const root = join(import.meta.dirname, "..");
const doc = () => readFileSync(join(root, "docs", "upgrades-and-backups.md"), "utf8").replace(/\s+/gu, " ");

const AFTER_BACKUP_DIR = "a restore keeps its recovery record in that directory.";
const HARD_LINKS =
  "The backup folder must be on a disk that can make hard links. A normal Linux disk can; FAT and exFAT drives and some network shares cannot.";
const ONE_FOLDER =
  "One backup folder belongs to one install. Never point two installs at the same `ORBIT_BACKUP_DIR`: the folder holds one lock and one recovery record, so while one install has a restore unfinished the other's backups, restores and updates are refused.";
const AFTER_REFUSED = "Until a restore is finished or recovered, new backups and restores are refused.";
const RECORDS_WHO =
  "A restore records which install started it, by the name in `.orbit-install-id` in the deployment directory. Orbit makes that file at the first restore; leave it where it is, and delete it from any copy you make of the deployment directory. `--recover` and `--finish` refuse a restore that another install started, and say so. A restore started by an older version of Orbit does not say whose it is: if it was not started from this directory's `restore.sh`, the command stops and prints the same command with `ORBIT_RESTORE_CLAIM=yes` in front. Use that only when no other install uses the backup folder.";

describe("docs/upgrades-and-backups.md: one backup folder per install (#2014)", () => {
  it("the ORBIT_BACKUP_DIR bullet says the folder needs hard links, then that one backup folder belongs to one install, after its recovery-record sentence", () => {
    expect(doc()).toContain(`${AFTER_BACKUP_DIR} ${HARD_LINKS} ${ONE_FOLDER}`);
  });

  it("the Restore section says a restore records which install started it, right after the refusal sentence", () => {
    expect(doc()).toContain(`${AFTER_REFUSED} ${RECORDS_WHO}`);
  });

  it("each line appears once", () => {
    expect(doc().split(ONE_FOLDER)).toHaveLength(2);
    expect(doc().split(RECORDS_WHO)).toHaveLength(2);
  });
});
