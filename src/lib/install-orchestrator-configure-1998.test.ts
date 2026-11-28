import { chmodSync, copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import { DEPLOYMENT_ASSETS, deploymentAssetSource } from "./deployment-assets";
import type { EngineEvent } from "./engine-event";
import { type HostFacts, parseHostFacts } from "./host-facts";
import { type ConfigurationAnswers, type InstallContext, type InstallDependencies, runInstall } from "./install-orchestrator";
import { InstallPromptStop } from "./install-terminal";
import { scriptedTerminal } from "../../tests/support/scripted-terminal";

// #1998: Configure, a fifth entry on the installer's menu. Written from the
// issue's specification alone (owner decision 127c; the issue's own words for
// every message and label), before the change. It drives the engine's menu
// with a scripted terminal, answers by name, as the #1984/#1985 plan tests do.
// Choices made here where the issue gives no form:
// - A Configure plan's TypeScript outcome carries `configure: true` beside the
//   update plan's fields (the outcome FILE's `configure=1` is src/cli's side);
//   `profile` and `scanner` hold the chosen values.
// - The "is ignored: Configure asks instead." notes are said through the say
//   dependency, as today's "ORBIT_INSTALL_SCANNER is ignored on an update" line is
//   (coordinator, 2026-11-27); "Nothing to change" is written to the terminal.
// - The refusal outside a plan run is a host failure (phase and component host).

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
const DIGEST = `sha256:${"a".repeat(64)}`;
const OLD_DIGEST = `sha256:${"9".repeat(64)}`;
const REFERENCE = `ghcr.io/tomlawesome/orbit@${DIGEST}`;
const OLD_REFERENCE = `ghcr.io/tomlawesome/orbit@${OLD_DIGEST}`;
const FOLDER = "/srv/orbit";
const DB_LINE = `${"c".repeat(12)}|orbit|orbit-db`;
const APP_LINE = `${"d".repeat(12)}|orbit|orbit-app`;

const sandboxes: string[] = [];
afterEach(() => {
  for (const sandbox of sandboxes.splice(0)) rmSync(sandbox, { recursive: true, force: true });
});
function sandbox(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  sandboxes.push(dir);
  return dir;
}
function assetsRoot(): string {
  const root = sandbox("orbit-plan-assets-");
  for (const asset of DEPLOYMENT_ASSETS) {
    mkdirSync(dirname(join(root, asset)), { recursive: true });
    copyFileSync(join(repoRoot, deploymentAssetSource(asset)), join(root, asset));
    chmodSync(join(root, asset), 0o755);
  }
  return root;
}
const b64 = (value: string) => Buffer.from(value, "utf8").toString("base64");

function facts(options: { workingDir?: string; workingDirExists?: boolean; workingDirPhysical?: string } = {}): HostFacts {
  const label = options.workingDir;
  const line = (base: string) => (label === undefined ? base : `${base}|${label}`);
  return parseHostFacts(
    JSON.stringify({
      targetBasename: b64("orbit"),
      targetFolder: b64(FOLDER),
      targetFolderLogical: b64(FOLDER),
      ...(label === undefined ? {} : { workingDirs: [{ label: b64(label), exists: options.workingDirExists ?? true, physical: b64(options.workingDirPhysical ?? label) }] }),
      cosignUsable: false,
      imageVersion: "v1.2.3",
      imageRevision: "b".repeat(40),
      appliedDigest: DIGEST,
      volumeList: b64("orbit_orbit-db-data"),
      volumes: [{ name: b64("orbit_orbit-db-data"), labels: b64("orbit|orbit-db-data"), containers: b64(line(DB_LINE)) }],
      projects: [{ name: b64("orbit"), containers: b64(`${line(DB_LINE)}\n${line(APP_LINE)}`) }],
      images: [{ container: b64("d".repeat(12)), image: b64(OLD_REFERENCE) }],
    }),
  );
}

/** A recognised deployment on the old image, with its applied version and digest recorded. */
function recognised(extraEnv: string[] = []): string {
  const target = sandbox("orbit-plan-target-");
  writeFileSync(join(target, "docker-compose.yml"), readFileSync(join(repoRoot, "docker-compose.yml")));
  writeFileSync(
    join(target, ".env-orbit"),
    [
      `ORBIT_IMAGE=${OLD_REFERENCE}`,
      "ORBIT_CONFIG_SCHEMA_VERSION=1",
      "ORBIT_CONFIG_APPLIED_VERSION=v1.2.0",
      `ORBIT_CONFIG_APPLIED_DIGEST=${OLD_DIGEST}`,
      "COMPOSE_PROJECT_NAME=orbit",
      "APP_URL=https://orbit.example.invalid",
      "ORBIT_AUTH_OIDC=false",
      ...extraEnv,
      "",
    ].join("\n"),
    { mode: 0o600 },
  );
  mkdirSync(join(target, ".orbit-secrets"), { mode: 0o700 });
  for (const name of ["session-secret", "postgres-password", "document-kek"]) {
    writeFileSync(join(target, ".orbit-secrets", name), `${"e".repeat(64)}\n`, { mode: 0o600 });
  }
  return target;
}

function snapshot(dir: string): Record<string, string> {
  const result: Record<string, string> = {};
  const walk = (relative: string) => {
    for (const entry of readdirSync(join(dir, relative)).sort()) {
      const path = join(relative, entry);
      const stat = lstatSync(join(dir, path));
      if (stat.isDirectory()) {
        result[`${path}/`] = (stat.mode & 0o777).toString(8);
        walk(path);
      } else {
        result[path] = `${(stat.mode & 0o777).toString(8)}:${readFileSync(join(dir, path), "utf8")}`;
      }
    }
  };
  walk("");
  return result;
}

const noAnswers: ConfigurationAnswers = {
  guidedInit: () => {
    throw new InstallPromptStop(1, "no terminal");
  },
  oidcSecret: () => {
    throw new InstallPromptStop(1, "no terminal");
  },
};
const discoveryFetch: typeof fetch = async () => new Response("{}", { status: 200 });

async function run(target: string, overrides: Record<string, unknown> = {}, dependencies: Partial<InstallDependencies> = {}) {
  const events: EngineEvent[] = [];
  const said: string[] = [];
  const context = {
    targetDir: target,
    requestedAction: "update",
    plainMode: true,
    interactive: false,
    resolvedReference: REFERENCE,
    channel: "latest",
    facts: facts(),
    assetsRoot: assetsRoot(),
    ...overrides,
  } as InstallContext;
  const outcome = await runInstall(context, { answers: noAnswers, fetchImpl: discoveryFetch, capacity: () => "sufficient", say: (line) => said.push(line), ...dependencies }, (event) => events.push(event));
  return { outcome, events, said };
}

const stagingNames = (target: string) => readdirSync(target).filter((name) => name.startsWith(".orbit-install-staging"));

/** Host facts of a machine with no Orbit volume or container: a fresh install is allowed. */
const freshFacts = () =>
  parseHostFacts(
    JSON.stringify({
      targetBasename: b64("orbit"),
      targetFolder: b64(FOLDER),
      targetFolderLogical: b64(FOLDER),
      cosignUsable: false,
      imageVersion: "v1.2.3",
      imageRevision: "b".repeat(40),
      appliedDigest: DIGEST,
      volumeList: b64(""),
      volumes: [],
      projects: [],
      images: [],
    }),
  );

const PROCESSING = ["COMPOSE_PROFILES=processing", "TIKA_URL=http://orbit-tika:9998"];
const AI = ["COMPOSE_PROFILES=ai", "OLLAMA_MODEL=llama3.2:3b"];
const FULL = ["COMPOSE_PROFILES=processing,ai", "TIKA_URL=http://orbit-tika:9998", "OLLAMA_MODEL=llama3.2:3b"];
const SCANNER_OFF = ["DOCUMENT_SCAN_MODE=disabled"];

const STANDARD_LABEL = "Standard Orbit - required core and private scanning; standard relative resources";
const PROCESSING_LABEL = "Document processing - optional local Tika; medium relative resources";
const KEEP_LABEL = "Keep the current services, including the local model server (current)";
const INTRO = "Configure changes this Orbit's optional services and document scanner. It runs as an update: Orbit stops for a few minutes and a backup is taken first.";
const NOTHING_TO_CHANGE = "Nothing to change: this Orbit already has these choices. Nothing was changed.";
const NOT_A_PLAN_RUN = "Configure runs through scripts/install.sh, which takes the backup first; run it at a terminal and choose Configure. Nothing was changed.";
const SCANNER_ON_ENTRIES = [
  "  1) Keep ClamAV (recommended): uploaded and mailed documents are virus-scanned (about CLAMAV_MEMORY_LIMIT of memory) (default)",
  "  2) Run without ClamAV: documents are not virus-scanned. Turn it back on later with scripts/configure.sh --set-scanner on",
];
const SCANNER_OFF_ENTRIES = [
  "  1) Keep running without ClamAV (current): documents are not virus-scanned (default)",
  "  2) Turn ClamAV on (recommended): uploaded and mailed documents are virus-scanned (about CLAMAV_MEMORY_LIMIT of memory)",
];

/** The review the issue gives, with the rows that vary filled in. */
function reviewText(rows: { services: string; scanner: string; backupDir: string }): string {
  return [
    "Configure Orbit\n\n",
    `  Folder      ${FOLDER}\n`,
    `  Installed   v1.2.0  (build ${OLD_DIGEST})\n`,
    `  Update to   v1.2.3  (build ${DIGEST})\n`,
    `  Services    ${rows.services}\n`,
    `  Scanner     ${rows.scanner}\n`,
    `  Backup to   ${rows.backupDir}\n`,
    "\n",
    "Orbit stops for a few minutes while a backup is taken and checked, then starts\n",
    "with these choices on the version shown. If it is not healthy within five\n",
    "minutes, the update puts the old version back, with your settings and data as\n",
    "they were.\n",
  ].join("");
}

/** The engine's first run of an update the menu chooses (a choosing run, `--action auto --choose`, #2001), at a terminal, answers by name. */
async function atTheMenu(target: string, answers: Array<string | undefined>, overrides: Record<string, unknown> = {}) {
  const terminal = scriptedTerminal(answers);
  const result = await run(target, { interactive: true, plainMode: false, requestedAction: undefined, chooseOnly: true, ...overrides }, { terminal });
  // Lines that are said rather than drawn (the ignored-variable notes) count as shown.
  const shown = `${terminal.output()}\n${result.said.join("\n")}`;
  return { ...result, terminal, shown };
}

/**
 * The plan run of a Configure (#2001, replacing #1998's plan-run questions): `--action update --plan`, handed the two answers the
 * choosing run reported (`configureProfile` is left out for a kept local-model profile), at a terminal, answers by name.
 */
async function configurePlanRun(target: string, answers: Array<string | undefined>, chosen: { profile?: string; scanner: string }, overrides: Record<string, unknown> = {}) {
  const terminal = scriptedTerminal(answers);
  const result = await run(
    target,
    { interactive: true, plainMode: false, requestedAction: "update", planOnly: true, configureProfile: chosen.profile, configureScanner: chosen.scanner, ...overrides },
    { terminal },
  );
  return { ...result, terminal, shown: `${terminal.output()}\n${result.said.join("\n")}` };
}

const backupDirOf = (outcome: unknown) => (outcome as { backupDir: string }).backupDir;

describe("the installer menu offers Configure (#1998)", () => {
  it("on a folder that holds Orbit: Install, Update, Configure, Repair, Exit, in that order, with Update still the default", async () => {
    const terminal = scriptedTerminal(["exit"]);
    const { outcome } = await run(recognised(), { interactive: true, plainMode: false, requestedAction: undefined, chooseOnly: true }, { terminal });
    expect(terminal.output()).toContain("Greetings, what can we do for you today?\n  1) Install\n  2) Update (default)\n  3) Configure\n  4) Repair\n  5) Exit\n");
    expect(terminal.output()).toContain("Choose [install/update/configure/repair/exit] (default: update): ");
    expect(outcome).toMatchObject({ status: "stopped", exitCode: 130 });
  });

  it("on an empty folder: the four entries it has today, no Configure, Install the default", async () => {
    const empty = sandbox("orbit-configure-empty-");
    const terminal = scriptedTerminal(["exit"]);
    const { outcome } = await run(empty, { facts: freshFacts(), interactive: true, plainMode: false, requestedAction: undefined, chooseOnly: true }, { terminal });
    expect(terminal.output()).toContain("Greetings, what can we do for you today?\n  1) Install (default)\n  2) Update\n  3) Repair\n  4) Exit\n");
    expect(terminal.output()).toContain("Choose [install/update/repair/exit] (default: install): ");
    expect(terminal.output()).not.toContain("Configure");
    expect(outcome).toMatchObject({ status: "stopped", exitCode: 130 });
  });

  it("on an empty folder the answer configure is not one of the choices", async () => {
    const empty = sandbox("orbit-configure-empty-");
    const terminal = scriptedTerminal(["configure", "exit"]);
    await run(empty, { facts: freshFacts(), interactive: true, plainMode: false, requestedAction: undefined, chooseOnly: true }, { terminal });
    expect(terminal.output()).toContain("Enter one of install/update/repair/exit, or its number.");
    expect(terminal.output()).not.toContain("Configure changes");
  });
});

describe("Configure: the two questions (#1998)", () => {
  it("writes its one line, then asks Optional services and the scanner question, in that order", async () => {
    const { terminal } = await atTheMenu(recognised(), ["configure", "processing", "^C"]);
    const output = terminal.output();
    expect(output).toContain(INTRO);
    const at = (text: string) => output.indexOf(text);
    expect(at("Greetings, what can we do for you today?")).toBeLessThan(at(INTRO));
    expect(at(INTRO)).toBeLessThan(at("Optional services"));
    expect(at("Optional services")).toBeLessThan(at("Private document scanner (ClamAV)"));
  });

  it("question 1 on a standard deployment: standard (current) is the default, then processing, then back", async () => {
    const { terminal } = await atTheMenu(recognised(), ["configure", "^C"]);
    expect(terminal.output()).toContain(`Optional services\n  1) ${STANDARD_LABEL} (current) (default)\n  2) ${PROCESSING_LABEL}\n  3) Back\n`);
    expect(terminal.output()).toContain("Choose [standard/processing/back] (default: standard): ");
  });

  it("question 1 on a document-processing deployment: processing (current) is the default", async () => {
    const { terminal } = await atTheMenu(recognised(PROCESSING), ["configure", "^C"]);
    expect(terminal.output()).toContain(`Optional services\n  1) ${STANDARD_LABEL}\n  2) ${PROCESSING_LABEL} (current) (default)\n  3) Back\n`);
    expect(terminal.output()).toContain("Choose [standard/processing/back] (default: processing): ");
  });

  it.each([
    ["full", FULL],
    ["ai", AI],
  ])("question 1 on a %s deployment: keep (current) is the default, then standard, processing, back", async (_name, lines) => {
    const { terminal } = await atTheMenu(recognised(lines), ["configure", "^C"]);
    expect(terminal.output()).toContain(`Optional services\n  1) ${KEEP_LABEL} (default)\n  2) ${STANDARD_LABEL}\n  3) ${PROCESSING_LABEL}\n  4) Back\n`);
    expect(terminal.output()).toContain("Choose [keep/standard/processing/back] (default: keep): ");
  });

  it("never offers a local-model profile on a standard deployment, and never asks for a model or a download", async () => {
    const { terminal } = await atTheMenu(recognised(), ["configure", "processing", ""]);
    const output = terminal.output();
    expect(output).not.toMatch(/Full local stack|Local Ollama|Custom/u);
    expect(output).not.toContain("model identifier");
    expect(output).not.toContain("Prepare the selected local model");
    expect(output).not.toContain("download");
  });

  it("asks the install wizard's scanner question exactly, for a deployment with the scanner on", async () => {
    const { terminal } = await atTheMenu(recognised(), ["configure", "processing", "^C"]);
    expect(terminal.output()).toContain(`Private document scanner (ClamAV)\n${SCANNER_ON_ENTRIES.join("\n")}\n`);
    expect(terminal.output()).toContain("Choose [keep/off] (default: keep): ");
  });

  it("asks the install wizard's scanner question exactly, for a deployment with the scanner off", async () => {
    const { terminal } = await atTheMenu(recognised(SCANNER_OFF), ["configure", "processing", "^C"]);
    expect(terminal.output()).toContain(`Private document scanner (ClamAV)\n${SCANNER_OFF_ENTRIES.join("\n")}\n`);
    expect(terminal.output()).toContain("Choose [keep/on] (default: keep): ");
  });

  it("on a local-model deployment asks no model or download question, whatever is chosen", async () => {
    for (const answers of [
      ["configure", "keep", "off"],
      ["configure", "standard", ""],
      ["configure", "processing", ""],
    ]) {
      const { terminal } = await atTheMenu(recognised(FULL), answers);
      expect(terminal.output()).not.toContain("model identifier");
      expect(terminal.output()).not.toContain("Prepare the selected local model");
      expect(terminal.remaining()).toBe(0);
    }
  });
});

// #2001 replaces #1998's plan-run questions: the questions are the choosing run's (above); the plan run is handed the answers
// and shows the review. The tests here keep each case's review text and outcome, with the answers handed over.
describe("Configure: a plan run handed the answers, with nothing staged (#1998, #2001)", () => {
  it("standard to processing, scanner kept, yes: a plan with configure, profile processing, scanner unchanged, and the Services and Scanner rows", async () => {
    const target = recognised();
    const before = snapshot(target);
    const { outcome, terminal } = await configurePlanRun(target, ["yes"], { profile: "processing", scanner: "on" });
    expect(terminal.remaining()).toBe(0);
    expect(outcome).toMatchObject({
      status: "ok",
      plan: true,
      action: "update",
      configure: true,
      profile: "processing",
      scanner: "on",
      fromVersion: "v1.2.0",
      fromDigest: OLD_DIGEST,
      toVersion: "v1.2.3",
      toDigest: DIGEST,
      folder: FOLDER,
    });
    expect(terminal.output()).toContain(reviewText({ services: "Document processing  (was Standard)", scanner: "ClamAV on  (unchanged)", backupDir: backupDirOf(outcome) }));
    // The Current: and Target: lines follow the review, as on the update's review, and the question comes last.
    const after = terminal.output().slice(terminal.output().indexOf("Configure Orbit"));
    expect(after).toMatch(/Current: schema=v1 version=v1\.2\.0 digest=sha256:9{64} optional-profile=standard\nTarget: schema=v1 version=v1\.2\.3 digest=sha256:a{64} channel=latest\n/u);
    expect(after.indexOf("Target:")).toBeLessThan(after.indexOf("Apply these choices?"));
    expect(terminal.output()).toContain("Apply these choices?\n  1) Yes (default)\n  2) No\n");
    expect(terminal.output()).toContain("Choose [yes/no] (default: yes): ");
    expect(stagingNames(target)).toEqual([]);
    expect(snapshot(target)).toEqual(before);
  });

  it("the review question's default is yes: Enter applies the choices", async () => {
    const { outcome, terminal } = await configurePlanRun(recognised(), [""], { profile: "processing", scanner: "on" });
    expect(outcome).toMatchObject({ status: "ok", plan: true, configure: true, profile: "processing" });
    expect(terminal.remaining()).toBe(0);
  });

  it("scanner only: the profile kept, the scanner turned off, yes", async () => {
    const target = recognised();
    const before = snapshot(target);
    const { outcome, terminal } = await configurePlanRun(target, ["yes"], { profile: "standard", scanner: "off" });
    expect(outcome).toMatchObject({ status: "ok", plan: true, action: "update", configure: true, profile: "standard", scanner: "off" });
    expect(terminal.output()).toContain(reviewText({ services: "Standard  (unchanged)", scanner: "ClamAV off  (was ClamAV on)", backupDir: backupDirOf(outcome) }));
    expect(stagingNames(target)).toEqual([]);
    expect(snapshot(target)).toEqual(before);
  });

  it("scanner off to on: the review says it was off", async () => {
    const target = recognised(SCANNER_OFF);
    const before = snapshot(target);
    const { outcome, terminal } = await configurePlanRun(target, ["yes"], { profile: "standard", scanner: "on" });
    expect(outcome).toMatchObject({ status: "ok", plan: true, configure: true, profile: "standard", scanner: "on" });
    expect(terminal.output()).toContain(reviewText({ services: "Standard  (unchanged)", scanner: "ClamAV on  (was ClamAV off)", backupDir: backupDirOf(outcome) }));
    expect(snapshot(target)).toEqual(before);
  });

  it("processing to standard, with the scanner off kept", async () => {
    const { outcome, terminal } = await configurePlanRun(recognised([...PROCESSING, ...SCANNER_OFF]), ["yes"], { profile: "standard", scanner: "off" });
    expect(outcome).toMatchObject({ status: "ok", plan: true, configure: true, profile: "standard", scanner: "off" });
    expect(terminal.output()).toContain(reviewText({ services: "Standard  (was Document processing)", scanner: "ClamAV off  (unchanged)", backupDir: backupDirOf(outcome) }));
  });

  it("on full: a kept profile (no profile answer handed over) plus a scanner change plans with the profile still full, named Local model services", async () => {
    const target = recognised(FULL);
    const before = snapshot(target);
    const { outcome, terminal } = await configurePlanRun(target, ["yes"], { scanner: "off" });
    expect(outcome).toMatchObject({ status: "ok", plan: true, action: "update", configure: true, profile: "full", scanner: "off" });
    expect(terminal.output()).toContain(reviewText({ services: "Local model services  (unchanged)", scanner: "ClamAV off  (was ClamAV on)", backupDir: backupDirOf(outcome) }));
    expect(stagingNames(target)).toEqual([]);
    expect(snapshot(target)).toEqual(before);
  });

  it("on ai: a kept profile plus a scanner change plans with the profile still ai", async () => {
    const { outcome } = await configurePlanRun(recognised(AI), ["yes"], { scanner: "off" });
    expect(outcome).toMatchObject({ status: "ok", plan: true, configure: true, profile: "ai", scanner: "off" });
  });

  it("on full: standard plans a move to standard", async () => {
    const target = recognised(FULL);
    const before = snapshot(target);
    const { outcome, terminal } = await configurePlanRun(target, ["yes"], { profile: "standard", scanner: "on" });
    expect(outcome).toMatchObject({ status: "ok", plan: true, action: "update", configure: true, profile: "standard", scanner: "on" });
    expect(terminal.output()).toContain(reviewText({ services: "Standard  (was Local model services)", scanner: "ClamAV on  (unchanged)", backupDir: backupDirOf(outcome) }));
    expect(snapshot(target)).toEqual(before);
  });

  it("on full: processing plans a move to document processing", async () => {
    const { outcome } = await configurePlanRun(recognised(FULL), ["yes"], { profile: "processing", scanner: "on" });
    expect(outcome).toMatchObject({ status: "ok", plan: true, configure: true, profile: "processing", scanner: "on" });
  });
});

describe("Configure: nothing to change (#1998)", () => {
  it.each([
    ["a standard deployment", [], ["configure", "", ""]],
    ["a deployment with the scanner off", SCANNER_OFF, ["configure", "", ""]],
    ["a document-processing deployment", PROCESSING, ["configure", "", ""]],
    ["a full deployment", FULL, ["configure", "keep", ""]],
    ["a full deployment, choosing keep by number", FULL, ["configure", "1", "1"]],
  ])("%s, both answers leave it as it is: says so, ends as Exit does, asks no review", async (_name, lines, answers) => {
    const target = recognised(lines);
    const before = snapshot(target);
    const { outcome, terminal } = await atTheMenu(target, answers);
    expect(terminal.output()).toContain(NOTHING_TO_CHANGE);
    expect(terminal.output()).not.toContain("Configure Orbit");
    expect(terminal.output()).not.toContain("Apply these choices?");
    expect(terminal.remaining()).toBe(0);
    expect(outcome).toMatchObject({ status: "stopped", exitCode: 130 });
    expect("plan" in outcome).toBe(false);
    expect(stagingNames(target)).toEqual([]);
    expect(snapshot(target)).toEqual(before);
  });
});

describe("Configure: stopping (#1998)", () => {
  it.each([
    ["Back at question 1", ["configure", "back"], 130],
    ["Ctrl-C at question 1", ["configure", "^C"], 130],
    ["end of input at question 1", ["configure", undefined], 1],
    ["Ctrl-C at the scanner question", ["configure", "processing", "^C"], 130],
    ["end of input at the scanner question", ["configure", "processing", undefined], 1],
  ])("%s: stopped (%s), no choice, nothing staged, nothing changed", async (_name, answers, exitCode) => {
    const target = recognised();
    const before = snapshot(target);
    const { outcome } = await atTheMenu(target, answers);
    expect(outcome).toMatchObject({ status: "stopped", exitCode });
    expect("plan" in outcome).toBe(false);
    expect("choice" in outcome).toBe(false);
    expect(stagingNames(target)).toEqual([]);
    expect(snapshot(target)).toEqual(before);
  });

  // The review is the plan run's now (#2001), so these three stop the plan run, after the answers were handed over.
  it.each([
    ["No at the review", ["no"], 130],
    ["Ctrl-C at the review", ["^C"], 130],
    ["end of input at the review", [undefined], 1],
  ])("%s: stopped (%s), no plan, nothing staged, nothing changed", async (_name, answers, exitCode) => {
    const target = recognised();
    const before = snapshot(target);
    const { outcome } = await configurePlanRun(target, answers, { profile: "processing", scanner: "on" });
    expect(outcome).toMatchObject({ status: "stopped", exitCode });
    expect("plan" in outcome).toBe(false);
    expect(stagingNames(target)).toEqual([]);
    expect(snapshot(target)).toEqual(before);
  });

  it("Back at question 1 on a full deployment ends as Exit does", async () => {
    const target = recognised(FULL);
    const before = snapshot(target);
    const { outcome } = await atTheMenu(target, ["configure", "back"]);
    expect(outcome).toMatchObject({ status: "stopped", exitCode: 130 });
    expect(snapshot(target)).toEqual(before);
  });
});

describe("Configure and the ORBIT_INSTALL_PROFILE and ORBIT_INSTALL_SCANNER requests (#1998)", () => {
  it("ORBIT_INSTALL_PROFILE set: the plan run says it is ignored, and the answers win", async () => {
    const { outcome, said } = await atTheMenu(recognised(), ["configure", "standard", "off"], { requestedProfile: "processing" });
    expect(said).toContain("ORBIT_INSTALL_PROFILE is ignored: Configure asks instead.");
    expect(said.join("\n")).not.toContain("ORBIT_INSTALL_SCANNER is ignored");
    expect(outcome).toMatchObject({ status: "ok", choice: true, configure: true, profile: "standard", scanner: "off" });
  });

  it("ORBIT_INSTALL_SCANNER set: the plan run says it is ignored, and the answers win", async () => {
    const { outcome, said } = await atTheMenu(recognised(), ["configure", "processing", "off"], { requestedScanner: "on" });
    expect(said).toContain("ORBIT_INSTALL_SCANNER is ignored: Configure asks instead.");
    expect(said.join("\n")).not.toContain("ORBIT_INSTALL_PROFILE is ignored");
    expect(outcome).toMatchObject({ status: "ok", choice: true, configure: true, profile: "processing", scanner: "off" });
  });

  it("over a local-model deployment the request is ignored too, not refused", async () => {
    const { outcome, said, shown } = await atTheMenu(recognised(FULL), ["configure", "keep", "off"], { requestedProfile: "standard" });
    expect(said).toContain("ORBIT_INSTALL_PROFILE is ignored: Configure asks instead.");
    expect(shown).not.toContain("cannot change a deployment that uses a local model");
    expect(outcome).toMatchObject({ status: "ok", choice: true, configure: true, profile: "full", scanner: "off" });
  });

  it("neither set: no ignored line", async () => {
    const { shown } = await atTheMenu(recognised(), ["configure", "processing", ""]);
    expect(shown).not.toContain("is ignored");
  });

  it("an update the menu chooses keeps today's rules: ORBIT_INSTALL_PROFILE over a local-model deployment is still refused", async () => {
    const { outcome } = await atTheMenu(recognised(FULL), ["update"], { requestedProfile: "standard" });
    expect(outcome).toMatchObject({ status: "failed", message: "ORBIT_INSTALL_PROFILE cannot change a deployment that uses a local model; use the installer at a terminal." });
  });
});

describe("Configure outside a plan run (#1998)", () => {
  it("is refused before any question, with nothing changed", async () => {
    const target = recognised();
    const before = snapshot(target);
    const terminal = scriptedTerminal(["configure"]);
    const { outcome } = await run(target, { interactive: true, plainMode: false, requestedAction: undefined }, { terminal });
    expect(outcome).toMatchObject({ status: "failed", phase: "host", component: "host", message: NOT_A_PLAN_RUN });
    expect(terminal.output()).not.toContain("Optional services");
    expect(terminal.output()).not.toContain("Private document scanner");
    expect(terminal.output()).not.toContain(INTRO);
    expect(stagingNames(target)).toEqual([]);
    expect(snapshot(target)).toEqual(before);
  });
});

describe("a menu Update asks only Start the update? (#1998)", () => {
  it("in a run that is not a plan run: Optional services is not asked", async () => {
    const target = recognised();
    const terminal = scriptedTerminal(["update", "yes"]);
    const { outcome } = await run(target, { interactive: true, plainMode: false, requestedAction: undefined }, { terminal });
    expect(terminal.output()).toContain("Start the update?");
    expect(terminal.output()).not.toContain("Optional services");
    expect(terminal.output()).not.toContain("Private document scanner");
    expect(terminal.remaining()).toBe(0);
    expect(outcome).toMatchObject({ status: "ok", fresh: false, selectedProfile: "standard" });
  });

  it("in the choosing run, then the plan run (#2001): the choosing run asks nothing more, the plan run asks only Start the update?", async () => {
    const choosing = await atTheMenu(recognised(), ["update"]);
    expect(choosing.terminal.output()).not.toContain("Start the update?");
    expect(choosing.terminal.output()).not.toContain("Optional services");
    expect(choosing.terminal.remaining()).toBe(0);
    expect(choosing.outcome).toMatchObject({ status: "ok", choice: true, action: "update" });
    const terminal = scriptedTerminal(["yes"]);
    const { outcome } = await run(recognised(), { interactive: true, plainMode: false, requestedAction: "update", planOnly: true }, { terminal });
    expect(terminal.output()).toContain("Start the update?");
    expect(terminal.output()).not.toContain("Optional services");
    expect(terminal.remaining()).toBe(0);
    expect(outcome).toMatchObject({ status: "ok", plan: true });
  });

  it("over a local-model deployment too, and the profile is kept", async () => {
    const choosing = await atTheMenu(recognised(FULL), ["update"]);
    expect(choosing.terminal.output()).not.toContain("Optional services");
    expect(choosing.outcome).toMatchObject({ status: "ok", choice: true, action: "update" });
    const terminal = scriptedTerminal(["yes"]);
    const { outcome } = await run(recognised(FULL), { interactive: true, plainMode: false, requestedAction: "update", planOnly: true }, { terminal });
    expect(terminal.output()).not.toContain("Optional services");
    expect(outcome).toMatchObject({ status: "ok", plan: true, profile: "full" });
  });
});

// --- from the review of the build (coordinator, 2026-11-27) ---------------------
// Written from the review's specification, not from the code. Choices made here:
// - The plan outcome's new fields are `fromProfile` and `fromScanner` (the file
//   lines `from-profile=` and `from-scanner=`), and the apply run's context
//   carries them in plannedFacts beside fromVersion, fromDigest, toDigest and
//   folder. Their values are the ones `profile` and `scanner` take: standard,
//   processing, ai or full; on or off.
// - With both changed, the message lists from-profile first, then from-scanner.

/** What a plan run of an update saw, as the apply run is handed it. */
const PLAN_FACTS = { fromVersion: "v1.2.0", fromDigest: OLD_DIGEST, toDigest: DIGEST, folder: FOLDER };
/** The apply run of a Configure that moves standard to processing and the scanner on to off. */
const configureApply = { planned: true, configureProfile: "processing", configureScanner: "off", plannedFacts: { ...PLAN_FACTS, fromProfile: "standard", fromScanner: "on" } };
const OVERLAY_FILE = "docker-compose.scanner-off.yml";
const changedAfterPlan = (what: string) =>
  `The deployment changed after this update was planned (${what}); nothing was changed. Run the update again to plan it afresh.`;

/** A recognised deployment that signs in through an identity provider, so a run that gets as far as discovery can fail there, after its writes. */
function recognisedWithProvider(): string {
  const target = recognised();
  const environment = join(target, ".env-orbit");
  writeFileSync(
    environment,
    readFileSync(environment, "utf8").replace(
      "ORBIT_AUTH_OIDC=false",
      [
        "ORBIT_AUTH_OIDC=true",
        "OIDC_ISSUER=https://issuer.example.invalid",
        "OIDC_CLIENT_ID=orbit-client",
        "OIDC_CALLBACK_URL=https://orbit.example.invalid/api/auth/callback",
        "OIDC_CLIENT_SECRET_FILE=/run/orbit-secrets/orbit-oidc-client-secret",
      ].join("\n"),
    ),
    { mode: 0o600 },
  );
  writeFileSync(join(target, ".orbit-secrets", "oidc-client-secret"), "s3cr3t", { mode: 0o600 });
  return target;
}

describe("a Configure's apply run that fails after its writes puts the files back (#1998 review)", () => {
  it("profile and scanner both written, then discovery refuses before the commit: .env-orbit and the scanner overlay are byte for byte as they were", async () => {
    const target = recognisedWithProvider();
    // A deployment that has had the overlay file for a while: an older copy, so the restore is of bytes the run would replace.
    writeFileSync(join(target, OVERLAY_FILE), `# an older copy of the overlay\n${readFileSync(join(repoRoot, OVERLAY_FILE), "utf8")}`, { mode: 0o644 });
    const before = snapshot(target);
    const environmentBefore = readFileSync(join(target, ".env-orbit"), "utf8");
    const overlayBefore = readFileSync(join(target, OVERLAY_FILE), "utf8");
    expect(environmentBefore).not.toMatch(/^COMPOSE_PROFILES=/mu);
    expect(environmentBefore).not.toMatch(/^DOCUMENT_SCAN_MODE=/mu);
    expect(environmentBefore).not.toMatch(/^COMPOSE_FILE=/mu);

    let atFailure: { environment: string } | undefined;
    const { outcome } = await run(target, configureApply, {
      fetchImpl: async () => new Response("not here", { status: 404 }),
      // Called while the transaction still holds the run's changes: before the rollback.
      onConfigurationFailure: () => {
        atFailure = { environment: readFileSync(join(target, ".env-orbit"), "utf8") };
      },
    });

    expect(outcome).toMatchObject({ status: "failed", phase: "oidc" });
    // Both changes had been written when the run failed: the failure is after them, not before.
    expect(atFailure?.environment).toMatch(/^COMPOSE_PROFILES=processing$/mu);
    expect(atFailure?.environment).toMatch(/^DOCUMENT_SCAN_MODE=disabled$/mu);
    expect(atFailure?.environment).toMatch(/^COMPOSE_FILE=.*docker-compose\.scanner-off\.yml/mu);

    expect(readFileSync(join(target, ".env-orbit"), "utf8")).toBe(environmentBefore);
    expect(readFileSync(join(target, OVERLAY_FILE), "utf8")).toBe(overlayBefore);
    expect(stagingNames(target)).toEqual([]);
    expect(snapshot(target)).toEqual(before);
  });

  it("neighbour: the same run with discovery answering is applied, so the failure above is the only reason nothing changed", async () => {
    const target = recognisedWithProvider();
    const { outcome } = await run(target, configureApply, {
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            issuer: "https://issuer.example.invalid",
            authorization_endpoint: "https://issuer.example.invalid/authorize",
            token_endpoint: "https://issuer.example.invalid/token",
            jwks_uri: "https://issuer.example.invalid/jwks",
          }),
          { status: 200 },
        ),
    });
    expect(outcome, JSON.stringify(outcome)).toMatchObject({ status: "ok", scanner: "off" });
    expect(readFileSync(join(target, ".env-orbit"), "utf8")).toMatch(/^COMPOSE_PROFILES=processing$/mu);
    expect(readFileSync(join(target, ".env-orbit"), "utf8")).toMatch(/^DOCUMENT_SCAN_MODE=disabled$/mu);
  });
});

describe("no contradictory scanner line on a Configure's apply run (#1998 review)", () => {
  it("ORBIT_INSTALL_SCANNER=on exported and Configure turning the scanner off: the run never says the request is ignored on an update", async () => {
    const target = recognised();
    const { outcome, said } = await run(target, { ...configureApply, requestedScanner: "on" });
    expect(outcome, JSON.stringify(outcome)).toMatchObject({ status: "ok", scanner: "off" });
    expect(said.join("\n")).not.toContain("ORBIT_INSTALL_SCANNER is ignored");
    expect(readFileSync(join(target, ".env-orbit"), "utf8")).toMatch(/^DOCUMENT_SCAN_MODE=disabled$/mu);
  });

  it("neighbour: an update's apply run that is not a Configure still says it, as today", async () => {
    const { said } = await run(recognised(), { planned: true, requestedScanner: "on" });
    expect(said).toContain("ORBIT_INSTALL_SCANNER is ignored on an update; the existing scanner setting is kept (scripts/configure.sh --set-scanner changes it).");
  });
});

describe("choices changed during the backup: the apply run refuses (#1998 review)", () => {
  it.each([
    ["a standard deployment with the scanner on", [], { fromProfile: "standard", fromScanner: "on" }],
    ["a processing deployment", PROCESSING, { fromProfile: "processing", fromScanner: "on" }],
    ["a processing deployment with the scanner off", [...PROCESSING, ...SCANNER_OFF], { fromProfile: "processing", fromScanner: "off" }],
    ["a deployment on a local-model profile", FULL, { fromProfile: "full", fromScanner: "on" }],
    ["a deployment on the ai profile with the scanner off", [...AI, ...SCANNER_OFF], { fromProfile: "ai", fromScanner: "off" }],
  ])("every update's plan outcome says the deployment's profile and scanner: %s", async (_name, extraEnv, expected) => {
    const { outcome } = await run(recognised(extraEnv), { planOnly: true });
    expect(outcome).toMatchObject({ status: "ok", plan: true, ...expected });
  });

  it("applies when nothing changed since the plan, a Configure's apply run included", async () => {
    const plan = await run(recognised(), { planOnly: true });
    const { fromProfile, fromScanner } = plan.outcome as unknown as { fromProfile: string; fromScanner: string };
    expect([fromProfile, fromScanner]).toEqual(["standard", "on"]);
    const plain = await run(recognised(), { planned: true, plannedFacts: { ...PLAN_FACTS, fromProfile, fromScanner } });
    expect(plain.outcome.status).toBe("ok");
    const configure = await run(recognised(), { ...configureApply, plannedFacts: { ...PLAN_FACTS, fromProfile, fromScanner } });
    expect(configure.outcome.status).toBe("ok");
  });

  it.each([
    ["the scanner was turned off", SCANNER_OFF, { fromProfile: "standard", fromScanner: "on" }, "from-scanner was on, is now off"],
    ["the scanner was turned on", [], { fromProfile: "standard", fromScanner: "off" }, "from-scanner was off, is now on"],
    ["the profile was changed", PROCESSING, { fromProfile: "standard", fromScanner: "on" }, "from-profile was standard, is now processing"],
    ["the profile was changed to a local-model one", FULL, { fromProfile: "processing", fromScanner: "on" }, "from-profile was processing, is now full"],
    ["both were changed", [...PROCESSING, ...SCANNER_OFF], { fromProfile: "standard", fromScanner: "on" }, "from-profile was standard, is now processing; from-scanner was on, is now off"],
  ])("%s: refused before staging, saying what changed and nothing else", async (_name, extraEnv, planned, what) => {
    const target = recognised(extraEnv);
    const before = snapshot(target);
    const { outcome, events } = await run(target, { ...configureApply, plannedFacts: { ...PLAN_FACTS, ...planned } });
    expect(outcome).toMatchObject({ status: "failed", phase: "host", component: "host", message: changedAfterPlan(what) });
    expect(events.some((event) => event.phase === "assets")).toBe(false);
    expect(stagingNames(target)).toEqual([]);
    expect(snapshot(target)).toEqual(before);
  });

  it("the same for an update that is not a Configure", async () => {
    const target = recognised(SCANNER_OFF);
    const before = snapshot(target);
    const { outcome } = await run(target, { planned: true, plannedFacts: { ...PLAN_FACTS, fromProfile: "standard", fromScanner: "on" } });
    expect(outcome).toMatchObject({ status: "failed", phase: "host", message: changedAfterPlan("from-scanner was on, is now off") });
    expect(snapshot(target)).toEqual(before);
  });

  it("a changed version is listed first, as before, with the new facts after it", async () => {
    const target = recognised(SCANNER_OFF);
    const { outcome } = await run(target, { planned: true, plannedFacts: { ...PLAN_FACTS, fromVersion: "v1.1.0", fromProfile: "standard", fromScanner: "on" } });
    expect(outcome.status === "failed" && outcome.message).toContain("(from-version was v1.1.0, is now v1.2.0; ");
    expect(outcome.status === "failed" && outcome.message).toContain("from-scanner was on, is now off)");
  });
});

// #2001: Configure through the menu's choosing run. Written from the issue's "Tests" section alone.
// Naming choices (the issue names no TypeScript API): the context flag is `chooseOnly`; the choosing run's outcome is
// `{ status: "ok", choice: true, action: "update", recreate, configure: true, profile, scanner }`, with no `plan` key; the plan
// run is handed the answers as `configureProfile` / `configureScanner` (the apply run's own fields) and the room as
// `backupRoom`, as install.sh hands them over today.
describe("Configure at the menu's choosing run (#2001)", () => {
  const DATABASE_DOWN = "Orbit's database is not running, so the update cannot take its backup. Start Orbit from this folder (or run Repair), then run the update again.";
  const choosing = (target: string, answers: Array<string | undefined>, overrides: Record<string, unknown> = {}) => atTheMenu(target, answers, { planOnly: undefined, chooseOnly: true, ...overrides });

  it("asks the two questions and ends there: the outcome carries the answers, there is no review and no question after the second", async () => {
    const target = recognised();
    const before = snapshot(target);
    const { outcome, terminal, shown } = await choosing(target, ["configure", "processing", "off"]);
    expect(terminal.remaining()).toBe(0);
    expect(outcome).toMatchObject({ status: "ok", choice: true, action: "update", recreate: false, configure: true, profile: "processing", scanner: "off" });
    expect("plan" in outcome).toBe(false);
    expect(shown).toContain(INTRO);
    expect(shown).toContain("Optional services");
    expect(shown).not.toContain("Configure Orbit");
    expect(shown).not.toContain("Apply these choices?");
    expect(shown).not.toContain("Backup to");
    expect(stagingNames(target)).toEqual([]);
    expect(snapshot(target)).toEqual(before);
  });

  it("unchanged answers end as Exit does, with the Nothing to change line", async () => {
    const target = recognised();
    const before = snapshot(target);
    const { outcome, terminal } = await choosing(target, ["configure", "", ""]);
    expect(terminal.output()).toContain(NOTHING_TO_CHANGE);
    expect(terminal.output()).not.toContain("Apply these choices?");
    expect(outcome).toMatchObject({ status: "stopped", exitCode: 130 });
    expect("choice" in outcome).toBe(false);
    expect(snapshot(target)).toEqual(before);
  });

  it("with the database down, refuses before the questions, as an update does", async () => {
    const target = recognised();
    const { outcome, terminal } = await choosing(target, ["configure"], { databaseDown: true });
    expect(outcome).toMatchObject({ status: "failed", message: DATABASE_DOWN });
    expect(terminal.output()).not.toContain("Optional services");
    expect(terminal.output()).not.toContain(INTRO);
  });

  it("an Update at the same menu asks neither question", async () => {
    const { outcome, terminal } = await choosing(recognised(), ["update"]);
    expect(outcome).toMatchObject({ status: "ok", choice: true, action: "update" });
    expect("configure" in outcome).toBe(false);
    expect(terminal.output()).not.toContain("Optional services");
  });
});

describe("a plan run handed a Configure's answers and the room figures (#2001)", () => {
  const MIB = 1024 * 1024;
  const planRun = (target: string, answers: Array<string | undefined>, backupRoom: { needsBytes: number; freeBytes: number; rollbackNeedsBytes: number }, overrides: Record<string, unknown> = {}) => {
    const terminal = scriptedTerminal(answers);
    return run(target, { interactive: true, plainMode: false, requestedAction: "update", planOnly: true, configureProfile: "processing", configureScanner: "off", backupRoom, ...overrides }, { terminal }).then((result) => ({ ...result, terminal }));
  };

  it("is a Configure plan: the review has the (was ...) rows and the room figures, the question is asked once, the Configure questions never", async () => {
    const target = recognised();
    const before = snapshot(target);
    const { outcome, terminal } = await planRun(target, ["yes"], { needsBytes: 300 * MIB, freeBytes: 1024 * MIB, rollbackNeedsBytes: 600 * MIB });
    const shown = terminal.output();
    expect(terminal.remaining()).toBe(0);
    expect(outcome).toMatchObject({ status: "ok", plan: true, action: "update", configure: true, profile: "processing", scanner: "off" });
    expect(shown).toContain("Configure Orbit");
    expect(shown).toContain("  Services    Document processing  (was Standard)\n");
    expect(shown).toContain("  Scanner     ClamAV off  (was ClamAV on)\n");
    expect(shown).toContain("(needs about 300.0 MB; 1.0 GB free)");
    expect(shown).not.toContain("If the update had to be rolled back");
    expect(shown.split("Apply these choices?")).toHaveLength(2);
    expect(shown).not.toContain("Optional services");
    expect(shown).not.toContain("Private document scanner");
    expect(shown).not.toContain(INTRO);
    expect(stagingNames(target)).toEqual([]);
    expect(snapshot(target)).toEqual(before);
  });

  it("with the free space below the rollback figure, the rollback line follows the backup row", async () => {
    const { terminal } = await planRun(recognised(), ["yes"], { needsBytes: 300 * MIB, freeBytes: 400 * MIB, rollbackNeedsBytes: 600 * MIB });
    expect(terminal.output()).toContain("(needs about 300.0 MB; 400.0 MB free)");
    expect(terminal.output()).toContain("If the update had to be rolled back, about 200.0 MB more would be needed here");
  });

  it("No at the question ends as a stop with nothing changed", async () => {
    const target = recognised();
    const before = snapshot(target);
    const { outcome } = await planRun(target, ["no"], { needsBytes: 300 * MIB, freeBytes: 1024 * MIB, rollbackNeedsBytes: 600 * MIB });
    expect(outcome).toMatchObject({ status: "stopped", exitCode: 130 });
    expect(snapshot(target)).toEqual(before);
  });

  it("without a terminal it is the same plan, with no question", async () => {
    const { outcome } = await run(recognised(), { planOnly: true, configureProfile: "processing", configureScanner: "off" });
    expect(outcome).toMatchObject({ status: "ok", plan: true, action: "update", configure: true, profile: "processing", scanner: "off" });
  });
});
