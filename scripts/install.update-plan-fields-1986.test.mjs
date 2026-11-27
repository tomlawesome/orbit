// #1986 (slice 3 of #1573) with #1984's plan stage: two trailing fields on the
// plan line (note on #1573, items 1 and 3, "Build specification: two trailing
// fields on the plan line", sections 1, 2 and 4, tests 1-7). Written from that
// note alone, before the change; these tests are expected to fail until it is
// built. The real engine runs against the fake docker (install-test-support.mjs).
//
// The line is now
//   update plan folder= from= from-digest= to= to-digest= backup-dir= needs= free= rollback-room= resume= rollback-needs= missing-config=
// - rollback-needs: a plain decimal byte count, twice `needs` (the free room
//   below which a rollback would run out). rollback-room=no exactly when free
//   is below it.
// - missing-config: the plan outcome's missing-config names, in the outcome's
//   order, joined by single spaces, then percent-encoded (a space is %20).
//   Empty (`missing-config=` and nothing after) when none.
// - the engine one-off is handed ORBIT_INSTALL_BACKUP_ROLLBACK_NEEDS beside
//   ORBIT_INSTALL_BACKUP_NEEDS and ORBIT_INSTALL_BACKUP_FREE.
//
// Choices made here:
// - The names in the outcome are put there with FAKE_PLAN_OUTCOME_PATCH (the
//   plan run is always the real engine, so a folder with real missing settings
//   is the other way; one test below does that, over machine prompts, so the
//   plan passes and names APP_URL).
// - Exact free space comes from FAKE_STAT_BLOCKS with FAKE_STAT_BSIZE=1
//   (FAKE_FREE_BYTES alone can only say multiples of 4096), so "one byte below"
//   is expressible.
// - "The largest the cap allows": needs is the largest the installer can hand
//   the engine today (18 digits, 999999999999999998), so twice it is 19
//   digits. The note says the figure cannot wrap and is safe for the largest
//   sizes; the build may cap it at 999999999999999999 or widen the engine's
//   reading, so that case accepts exactly twice needs or the 18-digit cap, and
//   asks for no refusal, no wrap, and a rollback-room that agrees with the
//   line's own figures.
// - The apply run of a full update: the note says the three figures travel
//   together; only that (all three or none, each equal to the line's) is
//   asserted of it, the plan run is held to the strict check.

import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS } from "./process-budget.mjs";
import { runGuidedFlow } from "./engine-prompt-renderer.fixture.mjs";
import {
  baseEnvironment,
  installScript,
  makeFakeBin,
  makePreprovisionedDeployment,
  makeTarget,
  readOptional,
  recognisedVolume,
  runInstall,
} from "./install-test-support.mjs";

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS });

const MIB = 1024 * 1024;
const NEEDS = 300 * MIB;
const CAP = 999999999999999999n;
const FIRST_TEN = ["folder", "from", "from-digest", "to", "to-digest", "backup-dir", "needs", "free", "rollback-room", "resume"];
const ALL_TWELVE = [...FIRST_TEN, "rollback-needs", "missing-config"];
const sizes = (database, documents) => `update-measure: database\nupdate-measure: sizes database=${database} documents=${documents}\n`;
const STANDARD_SIZES = sizes(100 * MIB, 50 * MIB);
const MODES = [
  ["--update --plan", ["--plain", "--update", "--plan"]],
  ["a full --update", ["--plain", "--update"]],
];

function installed() {
  const targetDir = makeTarget();
  makePreprovisionedDeployment(targetDir);
  expect(runInstall(targetDir, {}, ["--plain", "--install"]).status).toBe(0);
  return targetDir;
}

const ownEnv = () => {
  const own = recognisedVolume("orbit");
  return { FAKE_VOLUMES: own.volume, FAKE_PS: JSON.stringify(own.ps), FAKE_CONTAINER_IMAGES: JSON.stringify(own.images) };
};

function update(args, extraEnv = {}, targetDir = installed()) {
  return runInstall(targetDir, { ...ownEnv(), ...extraEnv }, args);
}

/** Free space of exactly `bytes` (stat -f: that many blocks of one byte). */
const freeExactly = (bytes) => ({ FAKE_FREE_BYTES: String(bytes), FAKE_STAT_BLOCKS: String(bytes), FAKE_STAT_BSIZE: "1" });

const planLines = (stdout) => stdout.split("\n").filter((line) => line.startsWith("update plan "));

/** The one plan line, split on single spaces; every part must be key=value. */
function onlyPlan(result) {
  expect(result.status, result.stderr).toBe(0);
  const lines = planLines(result.stdout);
  expect(lines).toHaveLength(1);
  const line = lines[0];
  const parts = line.slice("update plan ".length).split(" ");
  for (const part of parts) expect(part, `"${part}" in: ${line}`).toMatch(/^[a-z-]+=/u);
  const keys = parts.map((part) => part.slice(0, part.indexOf("=")));
  const fields = Object.fromEntries(parts.map((part) => [part.slice(0, part.indexOf("=")), part.slice(part.indexOf("=") + 1)]));
  return { line, parts, keys, fields };
}

describe("the plan line's two trailing fields (#1986)", () => {
  it.each(MODES)("%s: the line ends resume=no rollback-needs=<n> missing-config=<v>, in that order, the first ten as before", (_label, args) => {
    const result = update(args, { FAKE_MEASURE_STDOUT: STANDARD_SIZES, FAKE_FREE_BYTES: String(400 * MIB) });
    const { line, keys, fields } = onlyPlan(result);
    expect(keys).toEqual(ALL_TWELVE);
    expect(line).toMatch(/ resume=no rollback-needs=[0-9]+ missing-config=\S*$/u);
    // The first ten, as #1984 and #1986's room figures wrote them.
    expect(keys.slice(0, 10)).toEqual(FIRST_TEN);
    expect(fields).toMatchObject({ needs: String(NEEDS), free: String(400 * MIB), "rollback-room": "no", resume: "no", to: "v1.2.0" });
    expect(fields.from).toMatch(/^v\d+\.\d+\.\d+$/u);
    expect(fields["from-digest"]).toMatch(/^sha256:[0-9a-f]{64}$/u);
    expect(fields["to-digest"]).toMatch(/^sha256:[0-9a-f]{64}$/u);
    expect(fields.folder).not.toBe("");
    expect(fields["backup-dir"]).not.toBe("");
    expect(fields["rollback-needs"]).toMatch(/^(0|[1-9][0-9]*)$/u);
  });
});

describe("rollback-needs is twice needs (#1986)", () => {
  it.each([
    ["no data at all (zero)", "0", "0", 0],
    ["one byte of database (needs 2, rollback-needs 4)", "1", "0", 2],
    ["odd sizes", "12345", "6789", 2 * (12345 + 6789)],
    ["ten MiB of database, no documents", String(10 * MIB), "0", 20 * MIB],
    ["the standard 100 MiB and 50 MiB", String(100 * MIB), String(50 * MIB), NEEDS],
    ["a few GiB", String(3 * 1024 * MIB), String(1024 * MIB), 8 * 1024 * MIB],
  ])("%s", (_label, database, documents, needs) => {
    const result = update(["--plain", "--update", "--plan"], { FAKE_MEASURE_STDOUT: sizes(database, documents), ...freeExactly(100 * 1024 * MIB) });
    const { fields } = onlyPlan(result);
    expect(fields.needs).toBe(String(needs));
    expect(fields["rollback-needs"]).toBe(String(2 * needs));
    expect(fields["rollback-room"]).toBe("yes");
  });

  it("the largest sizes the cap allows (needs 999999999999999998): no refusal, no wrap, a plain decimal, and rollback-room agrees with the line", () => {
    // Free is capped at 999999999999999999 by the installer (a filesystem
    // reporting far more), which is room for needs but not for twice it.
    const result = update(["--plain", "--update", "--plan"], {
      FAKE_MEASURE_STDOUT: sizes("499999999999999999", "0"),
      FAKE_FREE_BYTES: String(400 * MIB),
      FAKE_STAT_BLOCKS: "999999999999999",
      FAKE_STAT_BSIZE: "9999999",
    });
    expect(result.stderr).not.toContain("must both be byte counts");
    expect(result.stdout).not.toContain("must both be byte counts");
    const { fields } = onlyPlan(result);
    expect(fields.needs).toBe("999999999999999998");
    expect(fields.free).toBe(String(CAP));
    expect(fields["rollback-needs"]).toMatch(/^(0|[1-9][0-9]*)$/u);
    const rollback = BigInt(fields["rollback-needs"]);
    expect(rollback === 2n * 999999999999999998n || rollback === CAP, `rollback-needs ${rollback} is twice needs or the cap`).toBe(true);
    expect(rollback >= 999999999999999998n).toBe(true);
    expect(fields["rollback-room"]).toBe(BigInt(fields.free) < rollback ? "no" : "yes");
    expect(result.engineRuns[0].env.ORBIT_INSTALL_BACKUP_ROLLBACK_NEEDS).toBe(fields["rollback-needs"]);
  });
});

describe("rollback-room is no exactly when free is below rollback-needs (#1986)", () => {
  const ROLLBACK = 2 * NEEDS;
  it.each([
    ["one byte below", ROLLBACK - 1, "no"],
    ["equal", ROLLBACK, "yes"],
    ["one byte above", ROLLBACK + 1, "yes"],
    ["far below (room for the backup only)", NEEDS, "no"],
    ["far above", 64 * 1024 * MIB, "yes"],
  ])("free %s", (_label, free, room) => {
    const result = update(["--plain", "--update", "--plan"], { FAKE_MEASURE_STDOUT: STANDARD_SIZES, ...freeExactly(free) });
    const { fields } = onlyPlan(result);
    expect(fields.free).toBe(String(free));
    expect(fields.needs).toBe(String(NEEDS));
    expect(fields["rollback-needs"]).toBe(String(ROLLBACK));
    expect(fields["rollback-room"]).toBe(room);
  });
});

describe("missing-config on the plan line (#1986)", () => {
  it.each(MODES)("%s with no missing settings: the line ends missing-config= with nothing after it", (_label, args) => {
    const { line, keys, fields } = onlyPlan(update(args, { FAKE_MEASURE_STDOUT: STANDARD_SIZES, FAKE_FREE_BYTES: String(400 * MIB) }));
    expect(keys.at(-1)).toBe("missing-config");
    expect(fields["missing-config"]).toBe("");
    expect(line.endsWith(" missing-config=")).toBe(true);
    expect(line).toMatch(/ rollback-needs=[0-9]+ missing-config=$/u);
  });

  // The names, in the outcome's order (deliberately not alphabetical), joined
  // by single spaces and percent-encoded: a space is %20, so the field has no
  // raw space and the line still splits into twelve fields.
  it.each([
    ["one setting", "APP_URL"],
    ["three settings", "OIDC_ISSUER APP_URL OIDC_CLIENT_ID"],
  ])("%s: the names, in the outcome's order, with a percent-encoded space between them and no raw space", (_label, names) => {
    for (const [, args] of MODES) {
      const result = update(args, {
        FAKE_MEASURE_STDOUT: STANDARD_SIZES,
        FAKE_FREE_BYTES: String(400 * MIB),
        FAKE_PLAN_OUTCOME_PATCH: JSON.stringify({ "missing-config": names }),
      });
      const { line, keys, fields } = onlyPlan(result);
      expect(keys).toEqual(ALL_TWELVE);
      expect(fields["missing-config"]).toBe(names.replaceAll(" ", "%20"));
      expect(fields["missing-config"]).not.toContain(" ");
      expect(decodeURIComponent(fields["missing-config"])).toBe(names);
      expect(line.endsWith(` missing-config=${names.replaceAll(" ", "%20")}`)).toBe(true);
      expect(line).not.toMatch(/ {2}/u);
    }
  });

  it("names only: the real engine's plan for a folder missing APP_URL (the plan passes over machine prompts) puts APP_URL, and no value, in the field", async () => {
    const targetDir = installed();
    const path = join(targetDir, ".env-orbit");
    writeFileSync(path, readFileSync(path, "utf8").split("\n").filter((line) => !line.startsWith("APP_URL=")).join("\n"));
    const binDir = makeFakeBin();
    const logDir = mkdtempSync(join(tmpdir(), "orbit-install-log-"));
    const result = await runGuidedFlow({
      command: "bash",
      args: [installScript, "--plain", "--update", "--plan"],
      cwd: targetDir,
      env: { ...baseEnvironment(binDir, logDir), ...ownEnv(), ORBIT_CONFIGURE_PROMPTS: "machine" },
      answers: {},
    });
    expect(result.exitCode, result.stderr).toBe(0);
    const lines = result.stdout.split("\n").filter((line) => line.startsWith("update plan "));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/ rollback-needs=[0-9]+ missing-config=APP_URL$/u);
    expect(readOptional(join(logDir, "engine.log")).split("\n").filter(Boolean)).toHaveLength(1);
  });
});

describe("--update --plan and a full --update print the same two fields (#1986)", () => {
  it.each([
    ["none missing", {}],
    ["three missing", { FAKE_PLAN_OUTCOME_PATCH: JSON.stringify({ "missing-config": "OIDC_ISSUER APP_URL OIDC_CLIENT_ID" }) }],
  ])("%s", (_label, extra) => {
    const env = { FAKE_MEASURE_STDOUT: STANDARD_SIZES, FAKE_FREE_BYTES: String(400 * MIB), ...extra };
    const planOnly = onlyPlan(update(["--plain", "--update", "--plan"], env));
    const full = onlyPlan(update(["--plain", "--update"], env));
    expect(planOnly.keys.slice(-2)).toEqual(["rollback-needs", "missing-config"]);
    expect(full.keys.slice(-2)).toEqual(["rollback-needs", "missing-config"]);
    expect(full.parts.slice(-2)).toEqual(planOnly.parts.slice(-2));
    expect(full.keys).toEqual(planOnly.keys);
  });
});

describe("the engine is handed the rollback figure (#1986)", () => {
  const THREE = ["ORBIT_INSTALL_BACKUP_NEEDS", "ORBIT_INSTALL_BACKUP_FREE", "ORBIT_INSTALL_BACKUP_ROLLBACK_NEEDS"];

  it("the plan run gets ORBIT_INSTALL_BACKUP_ROLLBACK_NEEDS equal to the line's rollback-needs, beside the other two (--plan)", () => {
    const result = update(["--plain", "--update", "--plan"], { FAKE_MEASURE_STDOUT: STANDARD_SIZES, FAKE_FREE_BYTES: String(400 * MIB) });
    const { fields } = onlyPlan(result);
    expect(result.engineRuns).toHaveLength(1);
    const env = result.engineRuns[0].env;
    expect(env.ORBIT_INSTALL_BACKUP_ROLLBACK_NEEDS).toBe(fields["rollback-needs"]);
    expect(env.ORBIT_INSTALL_BACKUP_ROLLBACK_NEEDS).toBe(String(2 * NEEDS));
    expect(env).toMatchObject({ ORBIT_INSTALL_BACKUP_NEEDS: fields.needs, ORBIT_INSTALL_BACKUP_FREE: fields.free });
  });

  it("a full update: the plan run gets the same figure, and the apply run has all three or none, each equal to the line's", () => {
    const result = update(["--plain", "--update"], { FAKE_MEASURE_STDOUT: STANDARD_SIZES, FAKE_FREE_BYTES: String(400 * MIB) });
    const { fields } = onlyPlan(result);
    expect(result.engineRuns).toHaveLength(2);
    expect(result.engineRuns[0].rest).toContain("--plan");
    expect(result.engineRuns[0].env.ORBIT_INSTALL_BACKUP_ROLLBACK_NEEDS).toBe(fields["rollback-needs"]);
    const apply = result.engineRuns[1].env;
    const given = THREE.filter((name) => apply[name] !== undefined && apply[name] !== "");
    expect([0, 3]).toContain(given.length);
    if (given.length === 3) {
      expect(apply).toMatchObject({
        ORBIT_INSTALL_BACKUP_NEEDS: fields.needs,
        ORBIT_INSTALL_BACKUP_FREE: fields.free,
        ORBIT_INSTALL_BACKUP_ROLLBACK_NEEDS: fields["rollback-needs"],
      });
    }
  });

  it("with another size the figure follows the sizes, not a fixed number (10 MiB of database, no documents)", () => {
    const result = update(["--plain", "--update", "--plan"], { FAKE_MEASURE_STDOUT: sizes(10 * MIB, 0), FAKE_FREE_BYTES: String(1024 * MIB) });
    const { fields } = onlyPlan(result);
    expect(fields["rollback-needs"]).toBe(String(40 * MIB));
    expect(result.engineRuns[0].env.ORBIT_INSTALL_BACKUP_ROLLBACK_NEEDS).toBe(String(40 * MIB));
  });
});
