// #1984 (slice 1 of #1573): the plan stage of `install.sh --update`. Written from
// the specification alone (issue #1984), before the change. `--plan` runs the
// engine's pre-commit checks, prints one `update plan ...` line and changes
// nothing; a full update runs the plan engine run first, then the apply run.
// The real engine runs against the fake docker. Fixtures: install-test-support.mjs.
//
// Choices made here: the plan line's values are percent-encoded (the issue's
// words), so the round trip uses decodeURIComponent; `encoded_fact`'s own
// base64 is NOT what the issue describes. In this slice needs, free and
// rollback-room are `unknown` and resume=no.

import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS } from "./process-budget.mjs";
import { runGuidedFlow } from "./engine-prompt-renderer.fixture.mjs";
import {
  baseEnvironment,
  eventLines,
  installScript,
  makeFakeBin,
  makePreprovisionedDeployment,
  makeTarget,
  readOptional,
  realPath,
  recognisedVolume,
  runInstall,
  runInstallOnTerminal,
  stagingLeftovers,
  targetEntries,
  treeSnapshot,
} from "./install-test-support.mjs";

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS });

const FIELDS = ["folder", "from", "from-digest", "to", "to-digest", "backup-dir", "needs", "free", "rollback-room", "resume"];

/** An installed deployment, made by a real plain install, in `targetDir` (a fresh one when omitted). */
function installed(targetDir = makeTarget()) {
  makePreprovisionedDeployment(targetDir);
  expect(runInstall(targetDir, {}, ["--plain", "--install"]).status).toBe(0);
  return targetDir;
}

function update(targetDir, args, extraEnv = {}) {
  const own = recognisedVolume("orbit");
  return runInstall(targetDir, { FAKE_VOLUMES: own.volume, FAKE_PS: JSON.stringify(own.ps), FAKE_CONTAINER_IMAGES: JSON.stringify(own.images), ...extraEnv }, args);
}

const planLines = (stdout) => stdout.split("\n").filter((line) => line.startsWith("update plan "));
function parsePlan(line) {
  const fields = {};
  const keys = [];
  for (const part of line.slice("update plan ".length).split(" ")) {
    const eq = part.indexOf("=");
    keys.push(part.slice(0, eq));
    fields[part.slice(0, eq)] = part.slice(eq + 1);
  }
  return { fields, keys };
}
const orbitLines = (stderr) => stderr.split("\n").filter((line) => line.startsWith("Orbit installer: "));

/**
 * #1985: an update that ended with nothing changed has still taken its backup,
 * and that is all it left. Against the folder's tree from before the run:
 * every entry that was there is unchanged (content and mode), the only new
 * entries are the backup folder and the one orbit-*.tar in it, and no update
 * record, files copy or staging folder remains.
 */
function expectOnlyTheBackupAdded(targetDir, snapshotBefore) {
  const after = treeSnapshot(targetDir);
  for (const [path, state] of Object.entries(snapshotBefore)) expect(after[path], path).toBe(state);
  const added = Object.keys(after).filter((path) => !(path in snapshotBefore));
  expect(added).toHaveLength(2);
  expect(added[0]).toBe("backups/");
  expect(added[1]).toMatch(/^backups\/orbit-\d{8}-\d{6}\.tar$/u);
  expect(added.filter((path) => /orbit-install-backups|update-record|\.orbit-install-staging/u.test(path))).toEqual([]);
  expect(stagingLeftovers(targetDir)).toEqual([]);
}

// What a --plan run may not do: change something. Stage 1 (the checks that
// change nothing) belongs to --plan, so the banner run and the #1779
// readiness exec/run one-off are allowed: a plan that passes then means the
// update will not refuse at readiness. Forbidden: a Compose command that
// changes containers, any other `docker run` of the deployment image, a
// container or volume removal, and any write to the folder (checked by the
// callers with targetEntries and the staging check).
const COMPOSE_OPTIONS_WITH_VALUE = new Set(["--project-name", "-p", "--env-file", "-f", "--file", "--project-directory", "--profile", "--ansi", "--progress", "--parallel"]);
function composeSubcommand(line) {
  const tokens = line.split(" ").slice(2);
  for (let index = 0; index < tokens.length; index += 1) {
    if (COMPOSE_OPTIONS_WITH_VALUE.has(tokens[index])) index += 1;
    else if (!tokens[index].startsWith("-")) return tokens[index];
  }
  return undefined;
}
const CHANGING_COMPOSE = new Set(["up", "start", "stop", "restart", "kill", "rm", "down", "create"]);
const isBannerRun = (line) => /^docker run --rm --entrypoint \/opt\/orbit\/scripts\/container-entrypoint\.sh \S+ --banner$/u.test(line);
function changingCalls(result) {
  const calls = result.calls.split("\n").filter(Boolean);
  const compose = calls.filter((line) => line.startsWith("docker compose ") && CHANGING_COMPOSE.has(composeSubcommand(line)));
  const runs = calls.filter((line) => /^docker run /u.test(line) && !isBannerRun(line));
  const removals = calls.filter((line) => /^docker (volume rm|rm|stop|kill) /u.test(line));
  // The readiness one-off is read-only: `update --preflight` with the folder mounted :ro.
  const oneOffs = result.oneOffs.filter((oneOff) => !(oneOff.argv.includes("--preflight") && oneOff.argv.some((arg) => arg.endsWith(":/orbit-deploy:ro"))));
  return { compose, otherRuns: runs.length - result.engineRuns.length, removals, oneOffs };
}

describe("install.sh --plain --update --plan (#1984)", () => {
  it("exits 0 with one plan line carrying every field, and changes nothing", () => {
    const targetDir = installed();
    const entriesBefore = targetEntries(targetDir);
    const envBefore = readFileSync(join(targetDir, ".env-orbit"), "utf8");
    const result = update(targetDir, ["--plain", "--update", "--plan"]);
    expect(result.status, result.stderr).toBe(0);
    const lines = planLines(result.stdout);
    expect(lines).toHaveLength(1);
    const { fields, keys } = parsePlan(lines[0]);
    expect(keys.slice(0, FIELDS.length)).toEqual(FIELDS);
    expect(decodeURIComponent(fields.folder)).toBe(realPath(targetDir));
    expect(fields.from).toMatch(/^v\d+\.\d+\.\d+$/);
    expect(fields.to).toBe("v1.2.0");
    expect(fields["from-digest"]).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(fields["to-digest"]).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(decodeURIComponent(fields["backup-dir"])).not.toBe("");
    // #1986 fills the room figures from the readiness one-off's sizes line.
    expect(fields.needs).toMatch(/^[0-9]+$/u);
    expect(fields.free).toMatch(/^[0-9]+$/u);
    expect(fields["rollback-room"]).toMatch(/^(yes|no)$/u);
    expect(fields.resume).toBe("no");
    expect(stagingLeftovers(targetDir)).toEqual([]);
    expect(targetEntries(targetDir)).toEqual(entriesBefore);
    expect(readFileSync(join(targetDir, ".env-orbit"), "utf8")).toBe(envBefore);
  });

  it("asks the engine to plan only, and starts nothing: no compose and no docker run beyond the pull and the engine run", () => {
    const targetDir = installed();
    const entriesBefore = targetEntries(targetDir);
    const result = update(targetDir, ["--plain", "--update", "--plan"]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.engineRuns).toHaveLength(1);
    expect(result.engineRuns[0].rest).toContain("--plan");
    expect(changingCalls(result)).toEqual({ compose: [], otherRuns: 0, removals: [], oneOffs: [] });
    expect(stagingLeftovers(targetDir)).toEqual([]);
    expect(targetEntries(targetDir)).toEqual(entriesBefore);
  });

  it("round-trips a folder path with a space and a percent sign through the plan line's encoding", () => {
    const parent = mkdtempSync(join(tmpdir(), "orbit-plan-folder-"));
    const targetDir = join(parent, "my orbit 100%41");
    mkdirSync(targetDir);
    installed(targetDir);
    const result = update(targetDir, ["--plain", "--update", "--plan"]);
    expect(result.status, result.stderr).toBe(0);
    const [line] = planLines(result.stdout);
    expect(line).toBeDefined();
    // One space between fields, so the encoded value has none of its own, and the percent sign is itself encoded.
    const folder = parsePlan(line).fields.folder;
    expect(folder).not.toMatch(/[ ]/u);
    expect(folder).toContain("%20");
    expect(folder).toContain("%25");
    expect(decodeURIComponent(folder)).toBe(realPath(targetDir));
  });
});

describe("install.sh --plan with other modes (#1984)", () => {
  it.each([
    ["--install", ["--plan", "--install"]],
    ["--simulate", ["--plan", "--simulate"]],
    ["--plain --install", ["--plain", "--plan", "--install"]],
  ])("is a usage error (exit 2) with %s", (_name, args) => {
    const result = runInstall(makeTarget(), {}, args);
    expect(result.status).toBe(2);
    expect(result.stderr).toMatch(/Usage:/u);
    expect(result.stderr).toContain("--plan");
    expect(result.calls).not.toMatch(/^docker (pull|run|compose (?!version))/mu);
    expect(planLines(result.stdout)).toEqual([]);
  });
});

describe("install.sh --update --plan refusals (#1984, #1570)", () => {
  it("a wrong-folder refusal ends a --plan run before any change, with the message a full update gives", () => {
    const elsewhere = mkdtempSync(join(tmpdir(), "orbit-plan-other-folder-"));
    const rows = `${"c".repeat(64)}|orbit|orbit-db|${elsewhere}\n`;
    const both = `${rows}${"d".repeat(64)}|orbit|orbit-app|${elsewhere}\n`;
    const own = recognisedVolume("orbit");
    const env = { FAKE_PS: JSON.stringify({ [`volume=${own.volume}`]: rows, [`label=com.docker.compose.project=orbit`]: both }) };

    const fullDir = installed();
    const full = update(fullDir, ["--plain", "--update"], env);
    expect(full.status).not.toBe(0);
    expect(orbitLines(full.stderr).join("\n")).toContain(elsewhere);

    const targetDir = installed();
    const entriesBefore = targetEntries(targetDir);
    const result = update(targetDir, ["--plain", "--update", "--plan"], env);
    expect(result.status).toBe(full.status);
    // Harness fix: the two runs are in different folders, and the message names the folder it was run in.
    const ownFolder = (lines, dir) => lines.map((line) => line.replaceAll(realPath(dir), "<this folder>"));
    expect(ownFolder(orbitLines(result.stderr), targetDir)).toEqual(ownFolder(orbitLines(full.stderr), fullDir));
    // Harness fix: the elapsed time differs between two runs; the event is the same.
    const failedEvents = (stdout) => eventLines(stdout).filter((event) => event.includes("state=failed")).map((event) => event.replace(/ elapsed=\d+s$/u, ""));
    expect(failedEvents(result.stdout)).toEqual(failedEvents(full.stdout));
    expect(planLines(result.stdout)).toEqual([]);
    expect(stagingLeftovers(targetDir)).toEqual([]);
    expect(targetEntries(targetDir)).toEqual(entriesBefore);
    expect(changingCalls(result)).toEqual({ compose: [], otherRuns: 0, removals: [], oneOffs: [] });
  });
});

describe("install.sh --plain --update prints the plan before any change (#1984)", () => {
  it("runs the plan engine run first, prints the plan line once before the apply run's work, then applies", () => {
    const targetDir = installed();
    const result = update(targetDir, ["--plain", "--update"]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.engineRuns).toHaveLength(2);
    expect(result.engineRuns[0].rest).toContain("--plan");
    expect(result.engineRuns[1].rest).not.toContain("--plan");
    const lines = planLines(result.stdout);
    expect(lines).toHaveLength(1);
    expect(parsePlan(lines[0]).keys.slice(0, FIELDS.length)).toEqual(FIELDS);
    // Before the apply run's own events and before Compose starts the new version.
    const planAt = result.stdout.indexOf(lines[0]);
    expect(planAt).toBeGreaterThanOrEqual(0);
    const firstEngineEvent = result.stdout.indexOf("phase=assets");
    if (firstEngineEvent >= 0) expect(planAt).toBeLessThan(firstEngineEvent);
    expect(planAt).toBeLessThan(result.stdout.indexOf("Optional profiles:"));
    expect(stagingLeftovers(targetDir)).toEqual([]);
  });

  it("passes the plan's choices to the apply run the way the launcher does (ORBIT_INSTALL_PROFILE)", () => {
    const targetDir = installed();
    const result = update(targetDir, ["--plain", "--update"], { ORBIT_INSTALL_PROFILE: "standard" });
    expect(result.status, result.stderr).toBe(0);
    expect(result.engineRuns).toHaveLength(2);
    expect(result.engineRuns[1].env.ORBIT_INSTALL_PROFILE).toBe("standard");
  });
});

// #1984 follow-up: missing required config found by the plan. Without a
// terminal (runInstall has none), or with machine prompts, the plan run ends
// with the apply run's own refusal; on a terminal (runInstallOnTerminal, a
// pty from `script`) the apply run is given it to ask.
const CONFIG_REFUSAL_EVENT = "phase=configuration component=configuration state=failed reason=configuration-failure action=retry";
const dropAppUrl = (targetDir) => {
  const path = join(targetDir, ".env-orbit");
  writeFileSync(path, readFileSync(path, "utf8").split("\n").filter((line) => !line.startsWith("APP_URL=")).join("\n"));
};
const failedEvents = (stdout) => eventLines(stdout).filter((event) => event.includes("state=failed")).map((event) => event.replace(/ elapsed=\d+s$/u, ""));
const ownEnv = () => {
  const own = recognisedVolume("orbit");
  return { FAKE_VOLUMES: own.volume, FAKE_PS: JSON.stringify(own.ps), FAKE_CONTAINER_IMAGES: JSON.stringify(own.images) };
};

describe("install.sh --update with missing required config, no terminal (#1984)", () => {
  it("a plain update refuses with today's guidance, at the plan run, before any change", () => {
    const targetDir = installed();
    dropAppUrl(targetDir);
    const before = targetEntries(targetDir);
    const result = update(targetDir, ["--plain", "--update"]);
    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toContain("configuration fields requiring attention: APP_URL");
    expect(failedEvents(result.stdout)).toEqual([CONFIG_REFUSAL_EVENT]);
    expect(result.engineRuns).toHaveLength(1);
    expect(result.engineRuns[0].rest).toContain("--plan");
    expect(targetEntries(targetDir)).toEqual(before);
    expect(stagingLeftovers(targetDir)).toEqual([]);
  });

  it("--plan with missing config and no terminal (and no machine prompts) ends with the apply run's refusal and exit status, not 0", () => {
    const targetDir = installed();
    dropAppUrl(targetDir);
    const before = targetEntries(targetDir);
    const result = update(targetDir, ["--plain", "--update", "--plan"]);
    expect(result.status, result.stderr).toBe(1);
    expect(planLines(result.stdout)).toEqual([]);
    expect(failedEvents(result.stdout)).toEqual([CONFIG_REFUSAL_EVENT]);
    expect(result.stderr).toContain("Orbit installer: configuration fields requiring attention: APP_URL.");
    expect(result.engineRuns).toHaveLength(1);
    expect(changingCalls(result)).toEqual({ compose: [], otherRuns: 0, removals: [], oneOffs: [] });
    expect(targetEntries(targetDir)).toEqual(before);
    expect(stagingLeftovers(targetDir)).toEqual([]);
  });
});

describe("install.sh --update with missing required config, on a terminal (#1984)", () => {
  it("gives the apply run the terminal (apply-ask), and only when the plan names missing settings", async () => {
    const missing = installed();
    dropAppUrl(missing);
    // The apply run is canned (stopped, as at a Ctrl-C) so no guided answers are needed here;
    // the engine tests cover what it asks.
    const canned = { FAKE_ENGINE_EXIT: "130", FAKE_ENGINE_OUTCOME: "status=stopped\nmessage=Cancelled; no deployment files or services were changed.\n" };
    const asks = await runInstallOnTerminal(missing, { ...ownEnv(), ...canned }, [], ["--plain", "--update"]);
    expect(asks.engineRuns, asks.stdout).toHaveLength(2);
    expect(asks.engineRuns[0].rest).toContain("--plan");
    expect(asks.engineRuns[1].rest).toContain("--planned");
    expect(asks.engineRuns[1].argv).toContain("-t");
    expect(asks.engineRuns[1].env.ORBIT_INSTALL_INTERACTIVE).toBe("1");

    const complete = installed();
    const quiet = await runInstallOnTerminal(complete, { ...ownEnv(), ...canned }, [], ["--plain", "--update"]);
    expect(quiet.engineRuns, quiet.stdout).toHaveLength(2);
    expect(quiet.engineRuns[1].rest).toContain("--planned");
    expect(quiet.engineRuns[1].argv).not.toContain("-t");
    expect(quiet.engineRuns[1].env.ORBIT_INSTALL_INTERACTIVE).toBeUndefined();
  });

  it("an apply run stopped at a missing-config question (130) ends with nothing changed, exit 130", async () => {
    const targetDir = installed();
    dropAppUrl(targetDir);
    const before = treeSnapshot(targetDir);
    // The plan run is the real engine; the apply run is canned as the engine
    // ends when the person presses Ctrl-C at the question (the engine test
    // "a Ctrl-C at the missing-setting question" covers that outcome itself).
    const result = await runInstallOnTerminal(
      targetDir,
      { ...ownEnv(), FAKE_ENGINE_EXIT: "130", FAKE_ENGINE_OUTCOME: "status=stopped\nmessage=Cancelled; no deployment files or services were changed.\n" },
      [],
      ["--plain", "--update"],
    );
    expect(result.status, result.stdout).toBe(130);
    expect(result.engineRuns).toHaveLength(2);
    expect(result.engineRuns[1].argv).toContain("-t");
    // The "nothing was changed" line is the engine's own (src/cli/orbit.ts, on
    // a stopped outcome), which this canned run does not print; the engine
    // test checks that message. Here: install.sh adds no failure of its own,
    // only, since #1985 (decision 5), the closing line naming the backup the
    // update took first, after the line that says the backup is being checked (#2028).
    expect(orbitLines(result.stdout + result.stderr)).toEqual([
      expect.stringMatching(/^Orbit installer: checking the update's backup\. A large one can take a few minutes\.\r?$/u),
      expect.stringMatching(/^Orbit installer: the update changed nothing\. The backup it took first is .+\.\r?$/u),
    ]);
    // runInstallOnTerminal does not return the one-off log; the readiness one-off is read-only in any case.
    expect(changingCalls({ ...result, oneOffs: [] })).toEqual({ compose: [], otherRuns: 0, removals: [], oneOffs: [] });
    // #1986 makes the backup folder before the apply run (as backup.sh does); #1985 takes its backup there: that is all.
    expectOnlyTheBackupAdded(targetDir, before);
  });
});

describe("install.sh --update: the engine's work directories (#1984 review)", () => {
  it.each([
    ["--plan", ["--plain", "--update", "--plan"]],
    ["a full update", ["--plain", "--update"]],
  ])("leaves no orbit-install-engine.* directory in TMPDIR after %s", (_label, args) => {
    const targetDir = installed();
    const tmp = mkdtempSync(join(tmpdir(), "orbit-plan-tmpdir-"));
    const result = update(targetDir, args, { TMPDIR: tmp });
    expect(result.status, result.stderr).toBe(0);
    expect(result.engineRuns).toHaveLength(args.includes("--plan") ? 1 : 2);
    expect(readdirSync(tmp).filter((name) => name.startsWith("orbit-install-engine."))).toEqual([]);
  });
});

describe("install.sh --update: the apply run checks the plan still holds (#1984 review)", () => {
  it("refuses before staging, naming what changed, when the folder no longer matches the plan", () => {
    const targetDir = installed();
    const before = treeSnapshot(targetDir);
    // As if another update had run between the plan and the apply run: the
    // plan saw an older installed release than the folder now holds.
    const result = update(targetDir, ["--plain", "--update"], { FAKE_PLAN_OUTCOME_PATCH: JSON.stringify({ "from-version": "v0.0.1" }) });
    expect(result.status, result.stderr).toBe(1);
    expect(result.engineRuns).toHaveLength(2);
    expect(result.stderr).toContain("The deployment changed after this update was planned (from-version was v0.0.1, is now ");
    expect(result.stderr).toContain("nothing was changed. Run the update again to plan it afresh.");
    expect(failedEvents(result.stdout)).toEqual([expect.stringMatching(/^phase=host component=host state=failed /u)]);
    expect(changingCalls(result)).toEqual({ compose: [], otherRuns: 0, removals: [], oneOffs: [] });
    // #1986 makes the backup folder before the apply run (as backup.sh does); #1985 takes its backup there: that is all.
    expectOnlyTheBackupAdded(targetDir, before);
  });
});

// #1984 re-review: the launcher's machine prompts. The plan run has no pipe,
// but it is told (ORBIT_CONFIGURE_PROMPTS, already passed to the engine) that
// the apply run will have one, so it passes; the apply run then gets the pipe
// and asks over the machine-prompt grammar, only when settings are missing.
describe("install.sh --update with missing required config, machine prompts (#1984)", () => {
  /** install.sh, its machine prompts answered from `answers` by the protocol's demonstration consumer. */
  async function updateByMachine(targetDir, answers, args = ["--plain", "--update"]) {
    const binDir = makeFakeBin();
    const logDir = mkdtempSync(join(tmpdir(), "orbit-install-log-"));
    const result = await runGuidedFlow({
      command: "bash",
      args: [installScript, ...args],
      cwd: targetDir,
      env: { ...baseEnvironment(binDir, logDir), ...ownEnv(), ORBIT_CONFIGURE_PROMPTS: "machine" },
      answers,
    });
    const engineRuns = readOptional(join(logDir, "engine.log")).split("\n").filter(Boolean).map((line) => JSON.parse(line));
    return { ...result, engineRuns };
  }

  it("--plan passes, naming no refusal, when the apply run will ask over machine prompts", async () => {
    const targetDir = installed();
    dropAppUrl(targetDir);
    const before = targetEntries(targetDir);
    const result = await updateByMachine(targetDir, {}, ["--plain", "--update", "--plan"]);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(planLines(result.stdout)).toHaveLength(1);
    expect(result.engineRuns).toHaveLength(1);
    expect(result.engineRuns[0].argv).not.toContain("-i");
    expect(result.events).toEqual([]);
    expect(targetEntries(targetDir)).toEqual(before);
  });

  it("an update asks the missing APP_URL once, over machine prompts in the apply run, and writes it", async () => {
    const targetDir = installed();
    dropAppUrl(targetDir);
    const result = await updateByMachine(targetDir, { APP_URL: "https://asked.machine-prompt-test.internal" });
    expect(result.exitCode, result.stderr).toBe(0);
    expect(planLines(result.stdout)).toHaveLength(1);
    expect(result.engineRuns).toHaveLength(2);
    expect(result.engineRuns[0].rest).toContain("--plan");
    expect(result.engineRuns[0].argv).not.toContain("-i");
    expect(result.engineRuns[1].rest).toContain("--planned");
    expect(result.engineRuns[1].argv).toContain("-i");
    expect(result.engineRuns[1].argv).not.toContain("-t");
    expect(result.engineRuns[1].env.ORBIT_INSTALL_INTERACTIVE).toBe("1");
    expect(result.events.filter((event) => event.type === "prompt" && event.field === "APP_URL")).toHaveLength(1);
    expect(result.events).toContainEqual({ type: "prompt-accept", field: "APP_URL" });
    expect(readFileSync(join(targetDir, ".env-orbit"), "utf8")).toContain("APP_URL=https://asked.machine-prompt-test.internal\n");
  });

  it("an update with nothing missing gives the apply run no machine-prompt pipe", async () => {
    const targetDir = installed();
    const result = await updateByMachine(targetDir, {});
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.engineRuns).toHaveLength(2);
    expect(result.engineRuns[1].argv).not.toContain("-i");
    expect(result.engineRuns[1].env.ORBIT_INSTALL_INTERACTIVE).toBeUndefined();
    expect(result.events).toEqual([]);
  });
});
