// #2170: the update and Repair must not send the owner round in a circle over a signed staging copy.
//
// The update's "Run Repair" line and Repair's own verdict on the folder it left are two scripts that decide the same
// shape. This suite runs both, for real, on one folder, and follows the one command each prints:
// the update, then Repair's plan on the folder the update left, then the command Repair printed.
//
// - S1: a record `started`, a whole signed staging copy (rollback/original, rollback/original.whole, no
//   committed marker) whose .env-orbit does not name the record's to-image. S2: a record `backed-up`, files/ standing,
//   a whole signed copy beside it. Both are shapes Repair's restore-transaction does not accept. The property: from
//   either, following the command each tool prints, at most three hops, ends in an update that exits 0 on the new
//   version, with the signed copy whole under set-aside/ and the live .env-orbit naming the new image; no hop prints
//   the command the hop before it printed.
// - L1: a record `started`, a signed copy whose .env-orbit names the record's to-image. L2: a record `backed-up`, no
//   files/, a signed copy. Both are Repair's restore-transaction: the update says to run Repair, Repair plans
//   restore-transaction and prints no forward command, and ORBIT_UPDATE_FORWARD=yes starts no forward run.
//
// The folders are the #2028 forward fixture's and the #1988 fixture's; the real update script and the real repair
// script run on them (Repair through the owner harness, with the fake engine tools).

import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS } from "./process-budget.mjs";
import { privShims } from "./repair-priv-shims.mjs";
import { runOwner } from "./repair-owner-fixtures.mjs";
import { REPAIR_COMMAND, recoveryCommands, stoppedFolder, stagingFolder, writeRecord } from "./install-update-1988-fixture.mjs";
import { F1, F1_COMMAND, FOLDERS, FORWARD_COMMAND, NEW_IMAGE, NOT_NEEDED, STAGING, buildTemplates, envImage, forward, forwardRecords, said, stagingNames, unattended, unchangedView } from "./update-forward-2028-fixture.mjs";

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS * 4, hookTimeout: PROCESS_TEST_TIMEOUT_MS * 6 });

beforeAll(buildTemplates);

const STOPPED = { db: "stopped", app: "stopped" };
const MAX_HOPS = 3;
const RF = /An update in this folder did not finish and can be neither carried on nor undone: /u;

const fixture = (id) => FOLDERS.find((folder) => folder.id === id);

/** The signed copy's .env-orbit rewritten to name `image`. */
function nameImage(dir, image) {
  const path = join(dir, STAGING, "rollback", "original", ".env-orbit");
  const text = readFileSync(path, "utf8");
  writeFileSync(path, text.replace(/^ORBIT_IMAGE=.*$/mu, `ORBIT_IMAGE=${image}`), { mode: 0o600 });
}

/** L1: restore-transaction, the copy's .env-orbit names the record's to-image. */
function l1() {
  const folder = stoppedFolder();
  stagingFolder(folder, { marker: false, original: true });
  nameImage(folder.dir, NEW_IMAGE);
  return folder;
}
/** L2: restore-transaction, `backed-up`, no files/ (the copy holds them). */
function l2() {
  const folder = stoppedFolder();
  writeRecord(folder, { state: "backed-up" });
  stagingFolder(folder, { marker: false, original: true });
  return folder;
}

/** Repair's plan on the folder as it stands: the plan lines, stderr. */
function repairPlan(dir) {
  const result = runOwner(dir, { shims: privShims(dir, { root: false }), state: STOPPED, args: ["--plan"], input: "" });
  return { ...result, plan: result.stdout.split("\n").filter((line) => line.startsWith("plan action=")) };
}

/** The command Repair prints for the way out: RF's "Run: <command>" (null when it prints none). */
const repairCommand = (result) => /Run: (ORBIT_UPDATE_FORWARD=yes \.\/update\.sh)$/mu.exec(result.stderr)?.[1] ?? null;

/** The one command the update printed for the way out (null when none). */
function updateCommand(result) {
  const found = recoveryCommands(result.stdout).map((line) => line.slice("recovery-command: ".length));
  expect(found.length, `at most one recovery-command\n${result.stdout}`).toBeLessThanOrEqual(1);
  return found[0] ?? null;
}

/** Everything under set-aside/ folders of the dated backups, as relative paths. */
function setAsideEntries(dir) {
  const root = join(dir, "orbit-install-backups");
  if (!existsSync(root)) return [];
  return readdirSync(root, { recursive: true }).filter((path) => /(^|\/)set-aside(\/|$)/u.test(path));
}

describe("the update and Repair agree about a signed staging copy under a record (#2170)", () => {
  it.each([
    ["S1", "signed-copy-other-image"],
    ["S2", "signed-copy-backed-up-files"],
  ])("%s: following the command each tool prints ends in an update that exits 0 on the new version, the copy whole under set-aside/, and no hop repeats the one before", (_name, id) => {
    const built = fixture(id).build();
    const staged = readdirSync(join(built.dir, STAGING, "rollback", "original")).sort();
    expect(staged.length, "the signed copy holds files").toBeGreaterThan(0);
    const printed = [];
    let last = null;
    let command = null;
    for (let hop = 1; hop <= MAX_HOPS; hop += 1) {
      let tool;
      if (command === null || command === FORWARD_COMMAND) {
        tool = "update";
        last = command === null ? unattended(built.dir) : forward(built.dir);
        command = updateCommand(last);
      } else {
        expect(command, `hop ${hop}: a command this suite can follow`).toBe(REPAIR_COMMAND);
        tool = "repair";
        last = repairPlan(built.dir);
        command = repairCommand(last);
      }
      printed.push(`${tool}: ${command}`);
      if (last.status === 0 && tool === "update") break;
      expect(command, `hop ${hop}: ${tool} printed a command\n${printed.join("\n")}\n${last.stderr}`).not.toBeNull();
      expect(printed.slice(0, -1).map((entry) => entry.slice(entry.indexOf(":") + 2)), `hop ${hop} printed a command an earlier hop printed\n${printed.join("\n")}`).not.toContain(command);
    }
    expect(last.status, `the last run exits 0 (${printed.join(" -> ")})\n${last.stderr}`).toBe(0);
    expect(envImage(built.dir), "the live .env-orbit names the new version").toBe(NEW_IMAGE);
    expect(stagingNames(built.dir), "no staging entry stands").toEqual([]);
    const moved = setAsideEntries(built.dir).filter((path) => path.endsWith(`${STAGING}/rollback/original.whole`));
    expect(moved, "the signed copy's sign is under a set-aside/").toHaveLength(1);
    expect(readdirSync(join(built.dir, "orbit-install-backups", moved[0], "..", "original")).sort(), "the copy is whole there").toEqual(staged);
  });

  it.each([
    ["S1", "signed-copy-other-image"],
    ["S2", "signed-copy-backed-up-files"],
  ])("%s: the update's own command is the forward command, and Repair, run after its refusal, names the same one", (_name, id) => {
    const built = fixture(id).build();
    const refused = unattended(built.dir);
    expect(said(refused).findIndex((line) => F1(["staging-unknown"]).test(line)), said(refused).join("\n")).toBeGreaterThanOrEqual(0);
    expect(updateCommand(refused)).toBe(FORWARD_COMMAND);
    expect(said(refused).join("\n")).not.toContain("Run Repair");
    const repaired = repairPlan(built.dir);
    expect(repaired.stderr).toMatch(RF);
    expect(repairCommand(repaired)).toBe(FORWARD_COMMAND);
    expect(repaired.plan.filter((line) => line.startsWith("plan action=restore-transaction"))).toEqual([]);
    expect(said(refused).includes(F1_COMMAND)).toBe(true);
  });

  it.each([
    ["L1", l1, /stopped again while it was writing its files.*Run Repair/u],
    ["L2", l2, /stopped while it was writing its files.*Run Repair.*which puts the previous files back/u],
  ])("%s: the update says to run Repair, Repair plans restore-transaction and prints no forward command, and the setting starts no forward run", (_name, build, line) => {
    const built = build();
    const without = unattended(built.dir);
    expect(without.status).toBe(1);
    expect(said(without).join("\n")).toMatch(line);
    expect(updateCommand(without)).toBe(REPAIR_COMMAND);
    expect(said(without).join("\n"), "no forward command").not.toContain(FORWARD_COMMAND);
    const before = unchangedView(built.dir);

    const repaired = repairPlan(built.dir);
    expect(repaired.plan.filter((entry) => entry.startsWith("plan action=restore-transaction")), repaired.stdout).toHaveLength(1);
    expect(repaired.stderr, "no RF").not.toMatch(RF);
    expect(repairCommand(repaired)).toBeNull();
    expect(repaired.stderr + repaired.stdout, "no forward command").not.toContain("ORBIT_UPDATE_FORWARD");

    const withSetting = forward(built.dir);
    expect(withSetting.status).toBe(1);
    expect(said(withSetting), "no ordinary-update line").not.toContain(NOT_NEEDED);
    expect(said(withSetting).join("\n"), "no forward screen").not.toMatch(/installs \S+ fresh/u);
    expect(forwardRecords(built.dir), "no forward record").toEqual([]);
    expect(setAsideEntries(built.dir), "no set-aside/ folder").toEqual([]);
    expect(stagingNames(built.dir), "the signed copy stands where it was").toEqual([STAGING]);
    expect(unchangedView(built.dir), "the folder as the refusal left it").toEqual(before);
  });
});
