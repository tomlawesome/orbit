// #1998: the installer menu's Configure entry, as install.sh carries it out.
// Written from the specification alone (issue #1998, sections 5, 6 and 8 and the
// `scripts/install.*.test.mjs` list under Tests). Configure is an update whose
// choosing run (--choose, #2001, replacing #1998's plan-run questions) asked two questions: its outcome carries
// `configure=1` with the chosen `profile=` and `scanner=`, and install.sh goes on as for an update (plan
// run, plan line, record, backup, verify, apply run) but hands the choices to the plan run and the apply run in
// two variables only it sets. The real engine runs against the fake docker and the
// folder's backup.sh is the fake of install-test-support.mjs, as in
// install.update-backup-1985.test.mjs.
//
// Two kinds of test:
// - A stand-in for the menu (no terminal): FAKE_AUTO_PLAN_RESOLVES=update makes the
//   first run a choosing run, whose outcome (FAKE_CHOOSE_OUTCOME) says `configure=1` and
//   the chosen values; FAKE_PLAN_OUTCOME_PATCH still patches the real plan run's other facts. What is under test is install.sh, not the engine's menu.
// - A real terminal (`script`) and the real engine's menu, for the end to end journey and for what
//   only the engine can do (no question before the database refusal).
//
// Choices made here where the issue gives no wording or form:
// - The engine's prompts are answered by name at the lines `Choose [a/b/c]`.
// - A declined review is asserted by what it leaves (no backup, no apply run, the
//   folder unchanged), not by its exit status, which the issue gives as "as a
//   declined update does today".
// - "Nothing to change" ends as Exit does: 130.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS } from "./process-budget.mjs";
import {
  appendLocalModelProfile,
  copyInstalledFolder,
  fakeBackupAssetsEnv,
  makePreprovisionedDeployment,
  makeTarget,
  readOptional,
  recognisedVolume,
  runInstall,
  runInstallOnTerminal,
  stagingLeftovers,
  treeSnapshot,
} from "./install-test-support.mjs";

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS });

// --- fixtures ----------------------------------------------------------------

function installedTemplate() {
  const targetDir = makeTarget();
  makePreprovisionedDeployment(targetDir);
  const result = runInstall(targetDir, fakeBackupAssetsEnv("installed"), ["--plain", "--install"]);
  expect(result.status, result.stderr).toBe(0);
  return targetDir;
}
let template;
const installed = () => copyInstalledFolder((template ??= installedTemplate()));
/** The installed folder moved onto another profile's settings, so its plan run reports that profile (#2001: the apply run gets the plan's values). */
const installedOn = (profile) => {
  const dir = installed();
  appendLocalModelProfile(dir, "llama3.2:3b");
  if (profile === "full") {
    // As the profile wizard saves the full stack: processing and ai together, with the local Tika (the keys exist already, so replaced in place).
    const file = join(dir, ".env-orbit");
    writeFileSync(file, readFileSync(file, "utf8").replace(/^COMPOSE_PROFILES=.*$/mu, "COMPOSE_PROFILES=processing,ai").replace(/^TIKA_URL=.*$/mu, "TIKA_URL=http://orbit-tika:9998"));
  }
  return dir;
};

const ownEnv = () => {
  const own = recognisedVolume("orbit");
  return { FAKE_VOLUMES: own.volume, FAKE_PS: JSON.stringify(own.ps), FAKE_CONTAINER_IMAGES: JSON.stringify(own.images) };
};
const baseEnv = (extraEnv = {}) => ({ ...fakeBackupAssetsEnv("new"), FAKE_RECORD_TRACE: "1", FAKE_ENGINE_MARKS: "1", ...ownEnv(), ...extraEnv });

/** What the choosing run of a Configure leaves: the update choice with configure=1 and the chosen values (#2001). */
const configureChoice = ({ profile = "processing", scanner = "off" } = {}) => `status=ok\nchoice=1\naction=update\nrecreate=0\nconfigure=1\nprofile=${profile}\nscanner=${scanner}\n`;
/** The stand-in for the menu choosing Configure: the first run is a choosing run saying what was asked; any other value (from-scanner...) patches the plan run's outcome. */
const configureEnv = (values = {}, extraEnv = {}) => {
  const { profile, scanner, ...planFacts } = values;
  return baseEnv({
    FAKE_AUTO_PLAN_RESOLVES: "update",
    FAKE_CHOOSE_OUTCOME: configureChoice({ profile, scanner }),
    ...(Object.keys(planFacts).length > 0 ? { FAKE_PLAN_OUTCOME_PATCH: JSON.stringify(planFacts) } : {}),
    ...extraEnv,
  });
};
/** The plan run and the apply run: the last two whatever came before them (a plain --update has no choosing run). */
const planAndApply = (result) => result.engineRuns.slice(-2);
const run = (targetDir, args, env) => runInstall(targetDir, env, args);
const onTerminal = (targetDir, env, interactions, args = []) => runInstallOnTerminal(targetDir, env, interactions, args);

// --- reading the results -------------------------------------------------------

const clean = (text) => text.replaceAll("\r", "");
const outputLines = (text) => clean(text).split("\n");
const jsonLines = (path) =>
  readOptional(path)
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
const traceOf = (result) => jsonLines(join(result.logDir, "record-trace.jsonl"));
const callLines = (result) => result.calls.split("\n").filter(Boolean);
const orbitLines = (text) => outputLines(text).filter((line) => line.startsWith("Orbit installer: "));
const parseRecord = (text) =>
  Object.fromEntries(
    text
      .split("\n")
      .filter(Boolean)
      .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
  );
const isEngineCall = (line) => line.startsWith("docker run ") && line.includes("/opt/orbit/cli/orbit.js install");
const isPlanRun = (line) => isEngineCall(line) && line.includes(" --plan ");
const isApplyRun = (line) => isEngineCall(line) && line.includes(" --planned ");
const isBackupRun = (line) => line.trimEnd() === "backup.sh";
const isVerifyRun = (line) => line.startsWith("backup.sh --verify ");

const folderState = (dir) => Object.fromEntries(Object.entries(treeSnapshot(dir)).filter(([name]) => !/^(backups|orbit-install-backups)(\/|$)/u.test(name)));
const envOf = (dir) => readFileSync(join(dir, ".env-orbit"), "utf8");
const recordIn = (entry) => {
  const stamp = Object.keys(entry.records).find((name) => entry.records[name]["update-record"]);
  return stamp === undefined ? null : { fields: parseRecord(entry.records[stamp]["update-record"].content) };
};
const backupPathOf = (stdout) => {
  const lines = outputLines(stdout).filter((line) => line.startsWith("update backup path="));
  expect(lines).toHaveLength(1);
  return lines[0].slice("update backup path=".length);
};

const CONFIGURE_PROFILE = "ORBIT_INSTALL_CONFIGURE_PROFILE";
const CONFIGURE_SCANNER = "ORBIT_INSTALL_CONFIGURE_SCANNER";
const CHANGED_NOTHING = /^Orbit installer: the update changed nothing\. The backup it took first is (.+)\.$/u;
const DATABASE_DOWN = "Orbit's database is not running, so the update cannot take its backup. Start Orbit from this folder (or run Repair), then run the update again.";
const NOTHING_TO_CHANGE = "Nothing to change: this Orbit already has these choices. Nothing was changed.";
const INTRO = "Configure changes this Orbit's optional services and document scanner. It runs as an update: Orbit stops for a few minutes and a backup is taken first.";

// --- the apply run of a Configure ----------------------------------------------

describe("install.sh: a Configure plan goes through the update's plan, backup and apply (#1998)", () => {
  it("choosing run, plan run (given the answers), record, backup, verify, then an apply run holding the two variables", () => {
    const targetDir = installed();
    const result = run(targetDir, ["--plain"], configureEnv());
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.engineRuns).toHaveLength(3);

    const lines = callLines(result);
    const planAt = lines.findIndex(isPlanRun);
    const backupAt = lines.findIndex(isBackupRun);
    const verifyAt = lines.findIndex(isVerifyRun);
    const applyAt = lines.findIndex(isApplyRun);
    expect(planAt).toBeGreaterThanOrEqual(0);
    expect(backupAt).toBeGreaterThan(planAt);
    expect(verifyAt).toBeGreaterThan(backupAt);
    expect(applyAt).toBeGreaterThan(verifyAt);

    const [choose, plan, apply] = result.engineRuns;
    expect(choose.rest).toContain("--choose");
    expect(choose.rest).not.toContain("--plan");
    expect(plan.rest).toContain("--plan");
    expect(apply.rest).toContain("--planned");
    expect(apply.env[CONFIGURE_PROFILE]).toBe("processing");
    expect(apply.env[CONFIGURE_SCANNER]).toBe("off");
    expect(apply.env).not.toHaveProperty("ORBIT_INSTALL_PROFILE");
    // The choosing run asks the questions itself: it is not handed answers. The plan run is (#2001, replacing #1998's plan-run questions).
    expect(choose.env).not.toHaveProperty(CONFIGURE_PROFILE);
    expect(choose.env).not.toHaveProperty(CONFIGURE_SCANNER);
    expect(plan.env[CONFIGURE_PROFILE]).toBe("processing");
    expect(plan.env[CONFIGURE_SCANNER]).toBe("off");
    expect(plan.env).not.toHaveProperty("ORBIT_INSTALL_PROFILE");

    // The record reads backed-up when the apply run starts, and names the backup.
    const applyRecord = recordIn(traceOf(result).find((entry) => isApplyRun(entry.call)));
    expect(applyRecord.fields.state).toBe("backed-up");
    expect(applyRecord.fields.backup).toBe(backupPathOf(result.stdout));

    // The real apply run wrote the choices.
    expect(envOf(targetDir)).toContain("COMPOSE_PROFILES=processing\n");
    expect(envOf(targetDir)).toMatch(/^DOCUMENT_SCAN_MODE=disabled$/mu);
    expect(result.stdout).toContain("Optional profiles: processing");
  });

  it("the scanner variable is set for every Configure plan, on as well as off", () => {
    const result = run(installed(), ["--plain"], configureEnv({ profile: "standard", scanner: "on" }));
    expect(result.status, result.stdout + result.stderr).toBe(0);
    const apply = result.engineRuns[2];
    expect(apply, result.stdout + result.stderr).toBeDefined();
    expect(apply.env[CONFIGURE_PROFILE]).toBe("standard");
    expect(apply.env[CONFIGURE_SCANNER]).toBe("on");
  });

  it("a request in the caller's environment does not reach the apply run: ORBIT_INSTALL_PROFILE is unset for it, the plan's values win", () => {
    const result = run(installed(), ["--plain"], configureEnv({}, { ORBIT_INSTALL_PROFILE: "standard", ORBIT_INSTALL_SCANNER: "on", [CONFIGURE_PROFILE]: "standard", [CONFIGURE_SCANNER]: "on" }));
    expect(result.status, result.stdout + result.stderr).toBe(0);
    const apply = result.engineRuns[2];
    expect(apply, result.stdout + result.stderr).toBeDefined();
    expect(apply.env).not.toHaveProperty("ORBIT_INSTALL_PROFILE");
    expect(apply.env[CONFIGURE_PROFILE]).toBe("processing");
    expect(apply.env[CONFIGURE_SCANNER]).toBe("off");
  });

  it("a kept local-model profile: ORBIT_INSTALL_CONFIGURE_PROFILE is not set on the apply run, the scanner variable is", () => {
    const result = run(installedOn("full"), ["--plain"], configureEnv({ profile: "full", scanner: "off" }));
    const apply = result.engineRuns[2];
    expect(apply, result.stdout + result.stderr).toBeDefined();
    expect(apply.env).not.toHaveProperty(CONFIGURE_PROFILE);
    expect(apply.env).not.toHaveProperty("ORBIT_INSTALL_PROFILE");
    expect(apply.env[CONFIGURE_SCANNER]).toBe("off");
  });

  it.each([["ai"], ["full"]])("a kept %s profile: the same", (profile) => {
    const result = run(installedOn(profile), ["--plain"], configureEnv({ profile, scanner: "on" }));
    const apply = result.engineRuns[2];
    expect(apply, result.stdout + result.stderr).toBeDefined();
    expect(apply.env).not.toHaveProperty(CONFIGURE_PROFILE);
    expect(apply.env[CONFIGURE_SCANNER]).toBe("on");
  });
});

describe("install.sh: an update that is not a Configure sets neither variable (#1998)", () => {
  it("a plain --update", () => {
    const result = run(installed(), ["--plain", "--update"], baseEnv());
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.engineRuns).toHaveLength(2);
    for (const engine of result.engineRuns) {
      expect(engine.env).not.toHaveProperty(CONFIGURE_PROFILE);
      expect(engine.env).not.toHaveProperty(CONFIGURE_SCANNER);
    }
  });

  it("an update the menu chooses (the choosing run carries no configure=1): a choosing run, a plan run, an apply run", () => {
    const result = run(installed(), ["--plain"], baseEnv({ FAKE_AUTO_PLAN_RESOLVES: "update" }));
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.engineRuns).toHaveLength(3);
    for (const engine of result.engineRuns) {
      expect(engine.env).not.toHaveProperty(CONFIGURE_PROFILE);
      expect(engine.env).not.toHaveProperty(CONFIGURE_SCANNER);
    }
  });

  it("an update with ORBIT_INSTALL_PROFILE keeps passing it on, as the launcher does (neighbour: today's rule)", () => {
    const result = run(installed(), ["--plain", "--update"], baseEnv({ ORBIT_INSTALL_PROFILE: "standard" }));
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.engineRuns[1].env.ORBIT_INSTALL_PROFILE).toBe("standard");
  });
});

// From the review of the build: no contradictory scanner line, and the facts the
// apply run checks against the folder (the deployment's profile and scanner when planned).
const FROM_PROFILE = "ORBIT_INSTALL_PLANNED_FROM_PROFILE";
const FROM_SCANNER = "ORBIT_INSTALL_PLANNED_FROM_SCANNER";
const changedAfterPlan = (what) =>
  `The deployment changed after this update was planned (${what}); nothing was changed. Run the update again to plan it afresh.`;

describe("install.sh: ORBIT_INSTALL_SCANNER and a Configure's apply run (#1998 review)", () => {
  it("exported by the caller, it reaches the choosing run (which says it is ignored) and neither the plan run nor the apply run (#2001)", () => {
    const result = run(installed(), ["--plain"], configureEnv({}, { ORBIT_INSTALL_SCANNER: "on" }));
    expect(result.status, result.stdout + result.stderr).toBe(0);
    const [choose, plan, apply] = result.engineRuns;
    expect(choose.rest).toContain("--choose");
    expect(choose.env.ORBIT_INSTALL_SCANNER).toBe("on");
    expect(plan.rest).toContain("--plan");
    expect(plan.env).not.toHaveProperty("ORBIT_INSTALL_SCANNER");
    expect(apply.rest).toContain("--planned");
    expect(apply.env).not.toHaveProperty("ORBIT_INSTALL_SCANNER");
    expect(apply.env[CONFIGURE_SCANNER]).toBe("off");
  });

  it("a menu-chosen Update with it set: the engine's ignored notice shows in the choosing run, not the plan run, and no more often in all than --update shows it today (#2001)", async () => {
    const NOTICE = "ORBIT_INSTALL_SCANNER is ignored on an update";
    const env = baseEnv({ ORBIT_INSTALL_SCANNER: "on" });
    const today = run(installed(), ["--plain", "--update"], env);
    expect(today.status, today.stdout + today.stderr).toBe(0);
    const count = (text) => clean(text).split(NOTICE).length - 1;
    const todayCount = count(today.stdout + today.stderr);
    expect(todayCount, "--update says it").toBeGreaterThan(0);

    const result = await onTerminal(installed(), env, [
      { after: MENU, input: "update\r" },
      { after: REVIEW, input: "yes\r" },
    ]);
    const text = clean(result.stdout + result.stderr);
    expect(result.status, text).toBe(0);
    // Each engine run's output follows its own mark line (FAKE_ENGINE_MARKS).
    const parts = text.split(/^fake-engine-run: /mu).slice(1);
    const named = (stage) => parts.find((part) => part.startsWith(`${stage}\n`)) ?? "";
    expect(parts.map((part) => part.split("\n")[0])).toEqual(["choose", "plan", "apply"]);
    expect(count(named("choose")), "the choosing run says it").toBe(1);
    expect(count(named("plan")), "the plan run does not repeat it").toBe(0);
    expect(count(text), "in all").toBeLessThanOrEqual(todayCount);
  });

  it("neighbour: an update that is not a Configure still passes it to the apply run, as today", () => {
    const result = run(installed(), ["--plain", "--update"], baseEnv({ ORBIT_INSTALL_SCANNER: "on" }));
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.engineRuns[1].env.ORBIT_INSTALL_SCANNER).toBe("on");
  });
});

describe("install.sh passes the plan's profile and scanner to the apply run (#1998 review)", () => {
  it.each([
    ["a plain update", ["--plain", "--update"], baseEnv()],
    ["an update the menu chooses", ["--plain"], baseEnv({ FAKE_AUTO_PLAN_RESOLVES: "update" })],
    ["a Configure", ["--plain"], configureEnv()],
  ])("%s: the plan's from-profile and from-scanner become the apply run's planned facts", (_name, args, env) => {
    const result = run(installed(), args, env);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    const [plan, apply] = planAndApply(result);
    expect(plan.env).not.toHaveProperty(FROM_PROFILE);
    expect(plan.env).not.toHaveProperty(FROM_SCANNER);
    // The installed folder is on the standard profile with the scanner on.
    expect(apply.env[FROM_PROFILE]).toBe("standard");
    expect(apply.env[FROM_SCANNER]).toBe("on");
  });

  it("the values are the plan outcome's, whatever they are: a plan that says processing and off is passed as that, and the real apply run refuses the folder that differs", () => {
    const result = run(installed(), ["--plain", "--update"], baseEnv({ FAKE_PLAN_OUTCOME_PATCH: JSON.stringify({ "from-profile": "processing", "from-scanner": "off" }) }));
    const apply = result.engineRuns[1];
    expect(apply, result.stdout + result.stderr).toBeDefined();
    expect(apply.env[FROM_PROFILE]).toBe("processing");
    expect(apply.env[FROM_SCANNER]).toBe("off");
    expect(result.status).not.toBe(0);
    expect(result.stdout + result.stderr).toContain(changedAfterPlan("from-profile was processing, is now standard; from-scanner was off, is now on"));
  });

  it("a Configure whose plan says the scanner was off when the folder has it on: the apply run refuses, and the folder is as it was", () => {
    const targetDir = installed();
    const before = folderState(targetDir);
    const result = run(targetDir, ["--plain"], configureEnv({ "from-scanner": "off" }));
    expect(result.status).not.toBe(0);
    expect(result.stdout + result.stderr).toContain(changedAfterPlan("from-scanner was off, is now on"));
    expect(folderState(targetDir)).toEqual(before);
  });
});

describe("install.sh unsets both Configure variables at start (#1998)", () => {
  const exported = { [CONFIGURE_PROFILE]: "standard", [CONFIGURE_SCANNER]: "off" };

  const preprovisioned = () => {
    const dir = makeTarget();
    makePreprovisionedDeployment(dir);
    return dir;
  };

  it.each([
    ["a plain update", installed, ["--plain", "--update"], {}],
    ["an update the menu chooses", installed, ["--plain"], { FAKE_AUTO_PLAN_RESOLVES: "update" }],
    ["a plain install", preprovisioned, ["--plain", "--install"], {}],
  ])("exported by the caller, they reach no engine run of %s", (_name, folder, args, extra) => {
    const targetDir = folder();
    // An install is not run against a recognised deployment's volumes (the engine refuses that), so it gets the plain environment.
    const env = _name === "a plain install" ? { ...fakeBackupAssetsEnv("new"), ...exported, ...extra } : baseEnv({ ...exported, ...extra });
    const result = run(targetDir, args, env);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.engineRuns.length).toBeGreaterThan(0);
    for (const engine of result.engineRuns) {
      expect(engine.env).not.toHaveProperty(CONFIGURE_PROFILE);
      expect(engine.env).not.toHaveProperty(CONFIGURE_SCANNER);
      expect(engine.argv.join(" ")).not.toContain("ORBIT_INSTALL_CONFIGURE");
    }
    // Nothing was configured: the deployment keeps its standard profile and its scanner.
    expect(envOf(targetDir)).not.toMatch(/^COMPOSE_PROFILES=.*\S/mu);
    expect(envOf(targetDir)).not.toMatch(/^DOCUMENT_SCAN_MODE=disabled$/mu);
  });
});

describe("an apply run that fails after a Configure's backup (#1998 and #1985)", () => {
  it("changes nothing: the profile and scanner files are as they were, and the last line names the backup", () => {
    const targetDir = installed();
    const before = folderState(targetDir);
    const envBefore = envOf(targetDir);
    const outcome = "status=failed\nphase=configuration\ncomponent=configuration\nreason=configuration-failure\naction=retry\nmessage=The configuration could not be applied; nothing was changed.\n";
    const result = run(targetDir, ["--plain"], configureEnv({}, { FAKE_ENGINE_EXIT: "1", FAKE_ENGINE_OUTCOME: outcome }));
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(result.engineRuns).toHaveLength(3);
    // It was a Configure's apply run that failed, after the backup.
    expect(result.engineRuns[2].env[CONFIGURE_PROFILE]).toBe("processing");
    const lines = callLines(result);
    expect(lines.findIndex(isBackupRun)).toBeLessThan(lines.findIndex(isApplyRun));

    const last = outputLines(result.stderr).filter(Boolean).at(-1);
    const match = CHANGED_NOTHING.exec(last);
    expect(match, `last line: ${last}`).not.toBeNull();
    expect(match[1]).toBe(backupPathOf(result.stdout));
    expect(existsSync(match[1])).toBe(true);

    expect(envOf(targetDir)).toBe(envBefore);
    expect(folderState(targetDir)).toEqual(before);
    expect(stagingLeftovers(targetDir)).toEqual([]);
  });
});

// --- on a terminal, with the real engine's menu ----------------------------------

const MENU = "Choose [install/update/configure/repair/exit]";
const SERVICES = "Choose [standard/processing/back]";
const SCANNER = "Choose [keep/off]";
const REVIEW = "Choose [yes/no]";

describe("Configure at the real terminal menu, end to end (#1998)", () => {
  it("processing, scanner off, yes: plan run, record, backup, verify, apply run with both variables, the choices on disk", async () => {
    const targetDir = installed();
    const result = await onTerminal(targetDir, baseEnv(), [
      { after: MENU, input: "configure\r" },
      { after: SERVICES, input: "processing\r" },
      { after: SCANNER, input: "off\r" },
      { after: REVIEW, input: "yes\r" },
    ]);
    const text = clean(result.stdout + result.stderr);
    expect(result.status, text).toBe(0);
    expect(text).toContain(INTRO);
    expect(text).toContain("Configure Orbit");
    expect(text).toContain("Apply these choices?");
    expect(result.engineRuns).toHaveLength(3);
    expect(result.engineRuns[0].rest).toContain("--choose");
    expect(result.engineRuns[0].rest).not.toContain("--plan");
    expect(result.engineRuns[1].rest).toContain("--plan");
    expect(result.engineRuns[1].env[CONFIGURE_PROFILE]).toBe("processing");
    expect(result.engineRuns[2].rest).toContain("--planned");
    expect(result.engineRuns[2].env[CONFIGURE_PROFILE]).toBe("processing");
    expect(result.engineRuns[2].env[CONFIGURE_SCANNER]).toBe("off");
    expect(result.engineRuns[2].env).not.toHaveProperty("ORBIT_INSTALL_PROFILE");

    const lines = callLines(result);
    expect(lines.findIndex(isBackupRun)).toBeGreaterThan(lines.findIndex(isPlanRun));
    expect(lines.findIndex(isVerifyRun)).toBeGreaterThan(lines.findIndex(isBackupRun));
    expect(lines.findIndex(isApplyRun)).toBeGreaterThan(lines.findIndex(isVerifyRun));
    const applyRecord = recordIn(traceOf(result).find((entry) => isApplyRun(entry.call)));
    expect(applyRecord.fields.state).toBe("backed-up");

    expect(envOf(targetDir)).toContain("COMPOSE_PROFILES=processing\n");
    expect(envOf(targetDir)).toMatch(/^DOCUMENT_SCAN_MODE=disabled$/mu);
  });

  it("no at the review: nothing changed, no backup taken, no apply run", async () => {
    const targetDir = installed();
    const before = folderState(targetDir);
    const result = await onTerminal(targetDir, baseEnv(), [
      { after: MENU, input: "configure\r" },
      { after: SERVICES, input: "processing\r" },
      { after: SCANNER, input: "off\r" },
      { after: REVIEW, input: "no\r" },
    ]);
    expect(result.promptedInteractions).toBe(4);
    // The choosing run asked the two questions; the plan run showed the review, which was declined.
    expect(result.engineRuns).toHaveLength(2);
    expect(result.engineRuns[0].rest).toContain("--choose");
    expect(result.engineRuns[1].rest).toContain("--plan");
    expect(callLines(result).filter(isApplyRun)).toEqual([]);
    expect(callLines(result).filter(isBackupRun)).toEqual([]);
    expect(readOptional(join(result.logDir, "backup.log"))).toBe("");
    expect(folderState(targetDir)).toEqual(before);
    expect(existsSync(join(targetDir, "orbit-install-backups"))).toBe(false);
    expect(stagingLeftovers(targetDir)).toEqual([]);
  });

  it("nothing to change: the line, status 130 as Exit ends, no review, no backup, no apply run", async () => {
    const targetDir = installed();
    const before = folderState(targetDir);
    const result = await onTerminal(targetDir, baseEnv(), [
      { after: MENU, input: "configure\r" },
      { after: SERVICES, input: "\r" },
      { after: SCANNER, input: "\r" },
    ]);
    const text = clean(result.stdout + result.stderr);
    expect(result.status, text).toBe(130);
    expect(text).toContain(NOTHING_TO_CHANGE);
    expect(text).not.toContain("Apply these choices?");
    // Nothing to change ends the choosing run: no plan run follows.
    expect(result.engineRuns).toHaveLength(1);
    expect(result.engineRuns[0].rest).toContain("--choose");
    expect(callLines(result).filter(isBackupRun)).toEqual([]);
    expect(callLines(result).filter(isApplyRun)).toEqual([]);
    expect(folderState(targetDir)).toEqual(before);
    expect(existsSync(join(targetDir, "orbit-install-backups"))).toBe(false);
  });

  it("Update at the same menu asks only to start the update: no Optional services question", async () => {
    const targetDir = installed();
    const result = await onTerminal(targetDir, baseEnv(), [
      { after: MENU, input: "update\r" },
      { after: REVIEW, input: "yes\r" },
    ]);
    const text = clean(result.stdout + result.stderr);
    expect(result.status, text).toBe(0);
    expect(text).not.toContain("Optional services");
    expect(text).not.toContain("Preserve current profile");
    expect(result.engineRuns).toHaveLength(3);
    expect(result.engineRuns[0].rest).toContain("--choose");
    expect(result.engineRuns[1].rest).toContain("--plan");
    expect(result.engineRuns[2].rest).toContain("--planned");
    for (const engine of result.engineRuns) {
      expect(engine.env).not.toHaveProperty(CONFIGURE_PROFILE);
      expect(engine.env).not.toHaveProperty(CONFIGURE_SCANNER);
    }
  });
});

describe("Configure with the database not running (#1998 section 2, #1985 decision 2)", () => {
  it("the refusal an update gives, before any question or line of Configure's own, and no backup", async () => {
    const targetDir = installed();
    const before = folderState(targetDir);
    const result = await onTerminal(targetDir, baseEnv({ FAKE_PROBE_FAIL: "orbit-db" }), [{ after: MENU, input: "configure\r" }]);
    const text = clean(result.stdout + result.stderr);
    expect(result.status, text).toBe(1);
    expect(orbitLines(text)).toContain(`Orbit installer: ${DATABASE_DOWN}`);
    expect(text).not.toContain(INTRO);
    expect(text).not.toContain("Optional services");
    expect(text).not.toContain("Private document scanner");
    expect(readOptional(join(result.logDir, "backup.log"))).toBe("");
    expect(callLines(result).filter(isBackupRun)).toEqual([]);
    expect(callLines(result).filter(isApplyRun)).toEqual([]);
    expect(folderState(targetDir)).toEqual(before);
    expect(existsSync(join(targetDir, "orbit-install-backups"))).toBe(false);
    expect(stagingLeftovers(targetDir)).toEqual([]);
  });
});

// --- #2001: Configure through the menu's choosing run ---------------------------------------------------------
//
// The menu's first run is a choosing run (--choose): for Configure it asks the two questions and ends before the
// review, reporting configure=1, profile and scanner. install.sh measures, checks the room, and gives the plan run
// both figures and the two answers (ORBIT_INSTALL_CONFIGURE_PROFILE / _SCANNER, never ORBIT_INSTALL_PROFILE / _SCANNER).
// A stand-in for the choosing run (FAKE_CHOOSE_OUTCOME) where install.sh is under test; the real engine on a terminal
// where the engine's own behaviour is.

const MIB = 1024 * 1024;
const SIZES = `update-measure: database\nupdate-measure: sizes database=${100 * MIB} documents=${50 * MIB}\n`;
const NEEDS = 300 * MIB;
const CONFIGURE_CHOICE = "status=ok\nchoice=1\naction=update\nrecreate=0\nconfigure=1\nprofile=processing\nscanner=off\n";
const isChooseRun = (run) => run.rest.includes("--choose");
const isPlanningRun = (run) => run.rest.includes("--plan");
const isMeasureCall = (line) => line.includes("update --measure");
const isChooseCall = (line) => isEngineCall(line) && /(^| )--choose( |$)/u.test(line);
const chooseEnv = (extraEnv = {}) => baseEnv({ FAKE_AUTO_PLAN_RESOLVES: "update", FAKE_CHOOSE_OUTCOME: CONFIGURE_CHOICE, FAKE_MEASURE_STDOUT: SIZES, FAKE_FREE_BYTES: String(1024 * MIB), ...extraEnv });

describe("a menu-chosen Configure: measured and room-checked before its plan run (#2001)", () => {
  it("the plan run has both figures and the two answers, and neither ORBIT_INSTALL_PROFILE nor ORBIT_INSTALL_SCANNER", () => {
    const targetDir = installed();
    const result = run(targetDir, ["--plain"], chooseEnv({ ORBIT_INSTALL_PROFILE: "standard", ORBIT_INSTALL_SCANNER: "on" }));
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.engineRuns).toHaveLength(3);
    const [choose, plan, apply] = result.engineRuns;
    expect(isChooseRun(choose)).toBe(true);
    expect(plan.rest).toContain("--plan");
    expect(plan.rest[plan.rest.indexOf("--action") + 1]).toBe("update");
    expect(plan.env).toMatchObject({ ORBIT_INSTALL_BACKUP_NEEDS: String(NEEDS), ORBIT_INSTALL_BACKUP_FREE: String(1024 * MIB), [CONFIGURE_PROFILE]: "processing", [CONFIGURE_SCANNER]: "off" });
    expect(plan.env).toHaveProperty("ORBIT_INSTALL_BACKUP_ROLLBACK_NEEDS");
    expect(plan.env).not.toHaveProperty("ORBIT_INSTALL_PROFILE");
    expect(plan.env).not.toHaveProperty("ORBIT_INSTALL_SCANNER");
    expect(apply.rest).toContain("--planned");
    expect(apply.env[CONFIGURE_PROFILE]).toBe("processing");
    expect(apply.env[CONFIGURE_SCANNER]).toBe("off");
    const lines = callLines(result);
    expect(lines.findIndex(isMeasureCall)).toBeGreaterThan(lines.findIndex(isChooseCall));
    expect(lines.findIndex(isPlanRun)).toBeGreaterThan(lines.findIndex(isMeasureCall));
  });

  it("the scanner answer alone (a kept local-model profile) gives only ORBIT_INSTALL_CONFIGURE_SCANNER to the plan run", () => {
    const targetDir = installed();
    const result = run(targetDir, ["--plain"], chooseEnv({ FAKE_CHOOSE_OUTCOME: "status=ok\nchoice=1\naction=update\nrecreate=0\nconfigure=1\nprofile=ai\nscanner=on\n" }));
    expect(result.engineRuns.length).toBeGreaterThanOrEqual(2);
    expect(isChooseRun(result.engineRuns[0])).toBe(true);
    const plan = result.engineRuns[1];
    expect(plan.rest).toContain("--plan");
    expect(plan.env[CONFIGURE_SCANNER]).toBe("on");
    expect(plan.env).not.toHaveProperty(CONFIGURE_PROFILE);
  });

  it("too little room: refused before any plan run, nothing changed, no backup", () => {
    const targetDir = installed();
    const before = folderState(targetDir);
    const result = run(targetDir, ["--plain"], chooseEnv({ FAKE_FREE_BYTES: String(200 * MIB) }));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Not enough room for the backup: about 300.0 MB is needed");
    expect(result.engineRuns).toHaveLength(1);
    expect(isChooseRun(result.engineRuns[0])).toBe(true);
    expect(result.engineRuns.filter(isPlanningRun)).toEqual([]);
    expect(callLines(result).filter(isBackupRun)).toEqual([]);
    expect(existsSync(join(targetDir, "backups"))).toBe(false);
    expect(folderState(targetDir)).toEqual(before);
  });

  it("at the real terminal menu: the two questions come first, then the measuring, then the review with the figures, asked once", async () => {
    const targetDir = installed();
    const result = await onTerminal(targetDir, baseEnv({ FAKE_MEASURE_STDOUT: SIZES, FAKE_FREE_BYTES: String(1024 * MIB) }), [
      { after: MENU, input: "configure\r" },
      { after: SERVICES, input: "processing\r" },
      { after: SCANNER, input: "off\r" },
      { after: REVIEW, input: "yes\r" },
    ]);
    const text = clean(result.stdout + result.stderr);
    expect(result.status, text).toBe(0);
    expect(result.engineRuns).toHaveLength(3);
    expect(isChooseRun(result.engineRuns[0])).toBe(true);
    expect(isPlanningRun(result.engineRuns[0])).toBe(false);
    const [, plan, apply] = result.engineRuns;
    expect(plan.rest).toContain("--plan");
    expect(plan.env).toMatchObject({ ORBIT_INSTALL_BACKUP_NEEDS: String(NEEDS), [CONFIGURE_PROFILE]: "processing", [CONFIGURE_SCANNER]: "off" });
    expect(plan.env).not.toHaveProperty("ORBIT_INSTALL_PROFILE");
    expect(apply.env[CONFIGURE_PROFILE]).toBe("processing");
    expect(text).toContain("(needs about 300.0 MB; 1.0 GB free)");
    expect(text.split("Apply these choices?")).toHaveLength(2);
    expect(text.split("Optional services")).toHaveLength(2);
    expect(text.split("Greetings, what can we do for you today?")).toHaveLength(2);
    expect(text.split(INTRO)).toHaveLength(2);
  });
});

describe("what is chosen at the menu without an update's backup measures nothing and plans nothing (#2001)", () => {
  function expectChoiceOnly(result) {
    expect(callLines(result).filter(isMeasureCall), "no measuring").toEqual([]);
    expect(result.engineRuns.length).toBeGreaterThanOrEqual(1);
    expect(isChooseRun(result.engineRuns[0]), "the engine's one run is a choosing run").toBe(true);
    expect(result.engineRuns.filter(isPlanningRun), "no plan run").toEqual([]);
    expect(callLines(result).filter(isBackupRun)).toEqual([]);
  }

  it("Repair", async () => {
    const result = await onTerminal(installed(), baseEnv(), [{ after: MENU, input: "repair\r" }]);
    expectChoiceOnly(result);
  });

  it("Exit", async () => {
    const targetDir = installed();
    const before = folderState(targetDir);
    const result = await onTerminal(targetDir, baseEnv(), [{ after: MENU, input: "exit\r" }]);
    expect(result.status).toBe(130);
    expectChoiceOnly(result);
    expect(folderState(targetDir)).toEqual(before);
  });

  it("Install (an install the menu chooses carries on in the same run)", () => {
    const targetDir = makeTarget();
    makePreprovisionedDeployment(targetDir);
    const result = runInstall(targetDir, { ...fakeBackupAssetsEnv("installed"), FAKE_AUTO_PLAN_RESOLVES: "install" }, ["--plain"]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.engineRuns).toHaveLength(1);
    expectChoiceOnly(result);
  });

  it("Configure, then Back at the first question", async () => {
    const targetDir = installed();
    const before = folderState(targetDir);
    const result = await onTerminal(targetDir, baseEnv(), [
      { after: MENU, input: "configure\r" },
      { after: SERVICES, input: "back\r" },
    ]);
    expect(result.status).toBe(130);
    expectChoiceOnly(result);
    expect(folderState(targetDir)).toEqual(before);
  });

  it("Configure with nothing to change", async () => {
    const targetDir = installed();
    const before = folderState(targetDir);
    const result = await onTerminal(targetDir, baseEnv(), [
      { after: MENU, input: "configure\r" },
      { after: SERVICES, input: "\r" },
      { after: SCANNER, input: "\r" },
    ]);
    expect(result.status).toBe(130);
    expectChoiceOnly(result);
    expect(clean(result.stdout + result.stderr)).toContain(NOTHING_TO_CHANGE);
    expect(folderState(targetDir)).toEqual(before);
  });
});

describe("Configure with the database not running: refused inside the choosing run (#2001)", () => {
  it("the one engine run is the choosing run; it refuses before Configure's questions; nothing is measured", async () => {
    const targetDir = installed();
    const before = folderState(targetDir);
    const result = await onTerminal(targetDir, baseEnv({ FAKE_PROBE_FAIL: "orbit-db" }), [{ after: MENU, input: "configure\r" }]);
    const text = clean(result.stdout + result.stderr);
    expect(result.status, text).toBe(1);
    expect(orbitLines(text)).toContain(`Orbit installer: ${DATABASE_DOWN}`);
    expect(text).not.toContain("Optional services");
    expect(result.engineRuns).toHaveLength(1);
    expect(isChooseRun(result.engineRuns[0])).toBe(true);
    expect(result.engineRuns[0].env.ORBIT_INSTALL_DATABASE_DOWN).toBe("1");
    expect(callLines(result).filter(isMeasureCall)).toEqual([]);
    expect(folderState(targetDir)).toEqual(before);
  });
});
