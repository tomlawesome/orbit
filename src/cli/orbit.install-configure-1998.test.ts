import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS, failOnProcessDeadline, processGuard } from "../../scripts/process-budget.mjs";
import { DEPLOYMENT_ASSETS, deploymentAssetSource } from "../lib/deployment-assets";

// #1998: the engine's half of Configure. install.sh gives the apply run of a
// Configure plan two variables, ORBIT_INSTALL_CONFIGURE_PROFILE and
// ORBIT_INSTALL_CONFIGURE_SCANNER; the engine reads them only on a --planned
// run, applies the profile "as the existing profile change writes it" (the
// assertions below are the ones the existing change-path tests in
// src/lib/install-orchestrator.test.ts make) and the scanner as an install's
// scanner answer is applied. Written from the issue's specification alone.
// A real `orbit install` subprocess with a booby-trapped docker, as
// orbit.install.test.ts does.

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS });

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
const cliEntry = fileURLToPath(new URL("./orbit.ts", import.meta.url));
const tsx = join(repoRoot, "node_modules", "tsx", "dist", "cli.mjs");
const DIGEST = `sha256:${"a".repeat(64)}`;
const OLD_DIGEST = `sha256:${"9".repeat(64)}`;
const REFERENCE = `ghcr.io/tomlawesome/orbit@${DIGEST}`;
const OLD_REFERENCE = `ghcr.io/tomlawesome/orbit@${OLD_DIGEST}`;
const FOLDER = "/srv/orbit";
const DB_LINE = `${"c".repeat(12)}|orbit|orbit-db`;
const APP_LINE = `${"d".repeat(12)}|orbit|orbit-app`;
const FILES_DIR = "orbit-install-backups/20260101T000000Z/files";

const PROCESSING = ["COMPOSE_PROFILES=processing", "TIKA_URL=http://orbit-tika:9998"];
const FULL = ["COMPOSE_PROFILES=processing,ai", "TIKA_URL=http://orbit-tika:9998", "OLLAMA_MODEL=llama3.2:3b"];
const SCANNER_OFF = ["DOCUMENT_SCAN_MODE=disabled"];
const OVERLAY = "docker-compose.scanner-off.yml";

const sandboxes: string[] = [];
afterEach(() => {
  for (const sandbox of sandboxes.splice(0)) rmSync(sandbox, { recursive: true, force: true });
});
function newSandbox(prefix: string): string {
  const sandbox = mkdtempSync(join(tmpdir(), prefix));
  sandboxes.push(sandbox);
  return sandbox;
}
const b64 = (value: string) => Buffer.from(value, "utf8").toString("base64");

/** Host facts of a recognised deployment on the old image: the state an update's plan and apply runs both see. */
function hostFacts(): string {
  return JSON.stringify({
    targetBasename: b64("orbit"),
    targetFolder: b64(FOLDER),
    targetFolderLogical: b64(FOLDER),
    cosignUsable: false,
    imageVersion: "v1.2.3",
    imageRevision: "b".repeat(40),
    appliedDigest: DIGEST,
    volumeList: b64("orbit_orbit-db-data"),
    volumes: [{ name: b64("orbit_orbit-db-data"), labels: b64("orbit|orbit-db-data"), containers: b64(DB_LINE) }],
    projects: [{ name: b64("orbit"), containers: b64(`${DB_LINE}\n${APP_LINE}`) }],
    images: [{ container: b64("d".repeat(12)), image: b64(OLD_REFERENCE) }],
  });
}

function assetsRoot(): string {
  const root = newSandbox("orbit-cli-configure-assets-");
  for (const asset of DEPLOYMENT_ASSETS) {
    mkdirSync(dirname(join(root, asset)), { recursive: true });
    copyFileSync(join(repoRoot, deploymentAssetSource(asset)), join(root, asset));
  }
  return root;
}

/** A recognised deployment on the old image, with its applied version and digest recorded. */
function recognised(extraEnv: string[] = []): string {
  const target = newSandbox("orbit-cli-configure-target-");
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

function trappedDocker(): { bin: string; log: string } {
  const bin = newSandbox("orbit-cli-configure-bin-");
  const log = join(bin, "docker-calls.log");
  writeFileSync(log, "");
  writeFileSync(join(bin, "docker"), ["#!/usr/bin/env bash", `printf 'TRAPPED: docker %s\\n' "$*" >> '${log}'`, "exit 99", ""].join("\n"));
  chmodSync(join(bin, "docker"), 0o755);
  return { bin, log };
}

function runCli(args: string[], env: NodeJS.ProcessEnv = {}): { stdout: string; stderr: string; status: number; dockerCalls: string } {
  const docker = trappedDocker();
  const result = failOnProcessDeadline(
    spawnSync("node", [tsx, cliEntry, ...args], {
      encoding: "utf8",
      env: {
        PATH: `${docker.bin}:${process.env.PATH}`,
        HOME: process.env.HOME,
        ORBIT_ENGINE_CONTEXT: "container",
        ORBIT_IMAGE: REFERENCE,
        ORBIT_INSTALL_HOST_FACTS: hostFacts(),
        ORBIT_INSTALL_TEST_ASSETS_ROOT: assetsRoot(),
        ...env,
      },
      ...processGuard(),
    }),
    { label: "runCli" },
  );
  return { stdout: result.stdout ?? "", stderr: result.stderr ?? "", status: result.status ?? -1, dockerCalls: readFileSync(docker.log, "utf8") };
}

/** What install.sh hands the apply run of an update: the plan's facts, and where to keep the previous files. */
const plannedEnvironment = {
  ORBIT_INSTALL_PLANNED_FROM_VERSION: "v1.2.0",
  ORBIT_INSTALL_PLANNED_FROM_DIGEST: OLD_DIGEST,
  ORBIT_INSTALL_PLANNED_TO_DIGEST: DIGEST,
  ORBIT_INSTALL_PLANNED_FOLDER: FOLDER,
  // The deployment's profile and scanner when planned (#1998 review); applyRun sets them from the folder it is given.
  ORBIT_INSTALL_PLANNED_FROM_PROFILE: "standard",
  ORBIT_INSTALL_PLANNED_FROM_SCANNER: "on",
  ORBIT_INSTALL_UPDATE_FILES_DIR: FILES_DIR,
};

/** What a plan of this folder would have recorded as its profile and scanner: the fixtures above set them by COMPOSE_PROFILES and DOCUMENT_SCAN_MODE only. */
function plannedFrom(target: string): NodeJS.ProcessEnv {
  const text = readFileSync(join(target, ".env-orbit"), "utf8");
  const profiles = /^COMPOSE_PROFILES=(.*)$/mu.exec(text)?.[1] ?? "";
  const processing = profiles.split(",").includes("processing");
  const ai = profiles.split(",").includes("ai");
  return {
    ORBIT_INSTALL_PLANNED_FROM_PROFILE: processing && ai ? "full" : ai ? "ai" : processing ? "processing" : "standard",
    ORBIT_INSTALL_PLANNED_FROM_SCANNER: /^DOCUMENT_SCAN_MODE=disabled$/mu.test(text) ? "off" : "on",
  };
}

function applyRun(target: string, env: NodeJS.ProcessEnv) {
  // install.sh has made the update's backup folder before the apply run; the previous files are kept inside it.
  mkdirSync(join(target, "orbit-install-backups", "20260101T000000Z"), { recursive: true, mode: 0o700 });
  const outcome = join(newSandbox("orbit-cli-configure-outcome-"), "outcome");
  const result = runCli(["install", "--action", "update", "--planned", "--dir", target, "--outcome", outcome], { ...plannedEnvironment, ...plannedFrom(target), ...env });
  let outcomeText = "";
  try {
    outcomeText = readFileSync(outcome, "utf8");
  } catch {
    // no outcome written
  }
  return { result, outcome: outcomeText };
}

const envOf = (target: string) => readFileSync(join(target, ".env-orbit"), "utf8");

describe("orbit install --planned with ORBIT_INSTALL_CONFIGURE_PROFILE (#1998)", () => {
  it("is not a usage error with neither variable (neighbour: the plain apply run these tests build on)", () => {
    const target = recognised(PROCESSING);
    const { result, outcome } = applyRun(target, {});
    expect(result.stderr).toBe("");
    expect(result.status, `${result.stdout}\n${result.stderr}\n${outcome}`).toBe(0);
    expect(outcome).toContain("status=ok\n");
    expect(envOf(target)).toContain("COMPOSE_PROFILES=processing\n");
  });

  it("standard over full: applied as the existing profile change writes it, the services it does not run named", () => {
    const target = recognised(FULL);
    const { result, outcome } = applyRun(target, { ORBIT_INSTALL_CONFIGURE_PROFILE: "standard" });
    expect(result.stderr).toBe("");
    expect(result.status, `${result.stdout}\n${result.stderr}\n${outcome}`).toBe(0);
    expect(outcome).toContain("status=ok\n");
    expect(outcome).toContain("profile=standard\n");
    expect(outcome).toContain("drop-services=orbit-tika orbit-ollama\n");
    expect(envOf(target)).not.toMatch(/^COMPOSE_PROFILES=.*\S/mu);
    expect(envOf(target)).not.toMatch(/^TIKA_URL=.*\S/mu);
    expect(envOf(target)).not.toMatch(/^OLLAMA_MODEL=.*\S/mu);
  });

  it("processing over full: the model server is dropped, Tika kept", () => {
    const target = recognised(FULL);
    const { result, outcome } = applyRun(target, { ORBIT_INSTALL_CONFIGURE_PROFILE: "processing" });
    expect(result.status, `${result.stdout}\n${result.stderr}\n${outcome}`).toBe(0);
    expect(outcome).toContain("profile=processing\n");
    expect(outcome).toContain("drop-services=orbit-ollama\n");
    expect(envOf(target)).toContain("COMPOSE_PROFILES=processing\n");
    expect(envOf(target)).toContain("TIKA_URL=http://orbit-tika:9998\n");
    expect(envOf(target)).not.toMatch(/^OLLAMA_MODEL=.*\S/mu);
  });

  it("processing over standard", () => {
    const target = recognised();
    const { result, outcome } = applyRun(target, { ORBIT_INSTALL_CONFIGURE_PROFILE: "processing" });
    expect(result.status, `${result.stdout}\n${result.stderr}\n${outcome}`).toBe(0);
    expect(outcome).toContain("profile=processing\n");
    expect(envOf(target)).toContain("COMPOSE_PROFILES=processing\n");
    expect(envOf(target)).toContain("TIKA_URL=http://orbit-tika:9998\n");
  });

  it("standard over processing", () => {
    const target = recognised(PROCESSING);
    const { result, outcome } = applyRun(target, { ORBIT_INSTALL_CONFIGURE_PROFILE: "standard" });
    expect(result.status, `${result.stdout}\n${result.stderr}\n${outcome}`).toBe(0);
    expect(outcome).toContain("profile=standard\n");
    expect(outcome).toContain("drop-services=orbit-tika orbit-ollama\n");
    expect(envOf(target)).not.toMatch(/^COMPOSE_PROFILES=.*\S/mu);
    expect(envOf(target)).not.toMatch(/^TIKA_URL=.*\S/mu);
  });

  it("the same profile as the deployment has: kept, nothing dropped that it runs", () => {
    const target = recognised(PROCESSING);
    const { result, outcome } = applyRun(target, { ORBIT_INSTALL_CONFIGURE_PROFILE: "processing" });
    expect(result.status, `${result.stdout}\n${result.stderr}\n${outcome}`).toBe(0);
    expect(outcome).toContain("profile=processing\n");
    expect(envOf(target)).toContain("COMPOSE_PROFILES=processing\n");
  });

  it("a local-model deployment with neither variable keeps its profile (the kept local-model profile leaves the variable unset)", () => {
    const target = recognised(FULL);
    const { result, outcome } = applyRun(target, { ORBIT_INSTALL_CONFIGURE_SCANNER: "off" });
    expect(result.status, `${result.stdout}\n${result.stderr}\n${outcome}`).toBe(0);
    expect(outcome).toContain("profile=full\n");
    expect(envOf(target)).toContain("COMPOSE_PROFILES=processing,ai\n");
    expect(envOf(target)).toContain("OLLAMA_MODEL=llama3.2:3b\n");
  });
});

describe("orbit install --planned with ORBIT_INSTALL_CONFIGURE_SCANNER (#1998)", () => {
  it("off: the scanner is off on disk, the way an install's off answer is applied", () => {
    const target = recognised();
    const { result, outcome } = applyRun(target, { ORBIT_INSTALL_CONFIGURE_SCANNER: "off" });
    expect(result.stderr).toBe("");
    expect(result.status, `${result.stdout}\n${result.stderr}\n${outcome}`).toBe(0);
    expect(outcome).toContain("scanner=off\n");
    expect(envOf(target)).toMatch(/^DOCUMENT_SCAN_MODE=disabled$/mu);
    expect(envOf(target)).toMatch(/^COMPOSE_FILE=.*docker-compose\.scanner-off\.yml$/mu);
  });

  it("on over a deployment with the scanner off: required again, the overlay gone", () => {
    const target = recognised(SCANNER_OFF);
    const { result, outcome } = applyRun(target, { ORBIT_INSTALL_CONFIGURE_SCANNER: "on" });
    expect(result.status, `${result.stdout}\n${result.stderr}\n${outcome}`).toBe(0);
    expect(outcome).toContain("scanner=on\n");
    expect(envOf(target)).toMatch(/^DOCUMENT_SCAN_MODE=required$/mu);
    expect(envOf(target)).not.toContain(OVERLAY);
  });

  it("on over a deployment with the scanner on: unchanged", () => {
    const target = recognised();
    const { result, outcome } = applyRun(target, { ORBIT_INSTALL_CONFIGURE_SCANNER: "on" });
    expect(result.status, `${result.stdout}\n${result.stderr}\n${outcome}`).toBe(0);
    expect(outcome).toContain("scanner=on\n");
    expect(envOf(target)).not.toContain(OVERLAY);
  });

  it("with the profile in the same run: both applied", () => {
    const target = recognised(FULL);
    const { result, outcome } = applyRun(target, { ORBIT_INSTALL_CONFIGURE_PROFILE: "standard", ORBIT_INSTALL_CONFIGURE_SCANNER: "off" });
    expect(result.status, `${result.stdout}\n${result.stderr}\n${outcome}`).toBe(0);
    expect(outcome).toContain("profile=standard\n");
    expect(outcome).toContain("scanner=off\n");
    expect(envOf(target)).not.toMatch(/^COMPOSE_PROFILES=.*\S/mu);
    expect(envOf(target)).toMatch(/^DOCUMENT_SCAN_MODE=disabled$/mu);
  });

  it("ORBIT_INSTALL_SCANNER alone is still ignored on an update (today's rule)", () => {
    const target = recognised();
    const { result, outcome } = applyRun(target, { ORBIT_INSTALL_SCANNER: "off" });
    expect(result.status, `${result.stdout}\n${result.stderr}\n${outcome}`).toBe(0);
    expect(outcome).toContain("scanner=on\n");
    expect(envOf(target)).not.toContain(OVERLAY);
  });
});

describe("orbit install: the Configure variables are a usage error outside their one place (#1998)", () => {
  const cases: Array<[string, string[], NodeJS.ProcessEnv, string]> = [
    ["ORBIT_INSTALL_CONFIGURE_PROFILE without --planned (an update)", ["install", "--action", "update"], { ORBIT_INSTALL_CONFIGURE_PROFILE: "standard" }, "ORBIT_INSTALL_CONFIGURE_PROFILE"],
    ["ORBIT_INSTALL_CONFIGURE_SCANNER without --planned (an update)", ["install", "--action", "update"], { ORBIT_INSTALL_CONFIGURE_SCANNER: "off" }, "ORBIT_INSTALL_CONFIGURE_SCANNER"],
    ["ORBIT_INSTALL_CONFIGURE_PROFILE on a plan run", ["install", "--action", "update", "--plan"], { ORBIT_INSTALL_CONFIGURE_PROFILE: "standard" }, "ORBIT_INSTALL_CONFIGURE_PROFILE"],
    ["ORBIT_INSTALL_CONFIGURE_SCANNER on a plan run", ["install", "--action", "auto", "--plan"], { ORBIT_INSTALL_CONFIGURE_SCANNER: "on" }, "ORBIT_INSTALL_CONFIGURE_SCANNER"],
    ["ORBIT_INSTALL_CONFIGURE_PROFILE on an install", ["install", "--action", "install"], { ORBIT_INSTALL_CONFIGURE_PROFILE: "standard" }, "ORBIT_INSTALL_CONFIGURE_PROFILE"],
    ["ORBIT_INSTALL_CONFIGURE_PROFILE with another value (full)", ["install", "--action", "update", "--planned"], { ...plannedEnvironment, ORBIT_INSTALL_CONFIGURE_PROFILE: "full" }, "ORBIT_INSTALL_CONFIGURE_PROFILE"],
    ["ORBIT_INSTALL_CONFIGURE_PROFILE with another value (bogus)", ["install", "--action", "update", "--planned"], { ...plannedEnvironment, ORBIT_INSTALL_CONFIGURE_PROFILE: "bogus" }, "ORBIT_INSTALL_CONFIGURE_PROFILE"],
    ["ORBIT_INSTALL_CONFIGURE_PROFILE empty", ["install", "--action", "update", "--planned"], { ...plannedEnvironment, ORBIT_INSTALL_CONFIGURE_PROFILE: "" }, "ORBIT_INSTALL_CONFIGURE_PROFILE"],
    ["ORBIT_INSTALL_CONFIGURE_SCANNER with another value (maybe)", ["install", "--action", "update", "--planned"], { ...plannedEnvironment, ORBIT_INSTALL_CONFIGURE_SCANNER: "maybe" }, "ORBIT_INSTALL_CONFIGURE_SCANNER"],
    ["ORBIT_INSTALL_CONFIGURE_SCANNER empty", ["install", "--action", "update", "--planned"], { ...plannedEnvironment, ORBIT_INSTALL_CONFIGURE_SCANNER: "" }, "ORBIT_INSTALL_CONFIGURE_SCANNER"],
    [
      "ORBIT_INSTALL_CONFIGURE_PROFILE together with ORBIT_INSTALL_PROFILE",
      ["install", "--action", "update", "--planned"],
      { ...plannedEnvironment, ORBIT_INSTALL_CONFIGURE_PROFILE: "standard", ORBIT_INSTALL_PROFILE: "processing" },
      "ORBIT_INSTALL_CONFIGURE_PROFILE",
    ],
  ];

  it.each(cases)("%s: exit 2 naming the variable, nothing changed, no docker", (_name, args, env, variable) => {
    const target = recognised(FULL);
    const before = snapshot(target);
    const outcome = join(newSandbox("orbit-cli-configure-outcome-"), "outcome");
    const result = runCli([...args, "--dir", target, "--outcome", outcome], { ORBIT_INSTALL_UPDATE_FILES_DIR: "", ...env });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain(variable);
    expect(result.dockerCalls).toBe("");
    expect(snapshot(target)).toEqual(before);
    expect(readdirSync(target).filter((name) => name.startsWith(".orbit-install-staging"))).toEqual([]);
  });

  it("each variable alone, with --planned and a good value, is not a usage error (neighbour)", () => {
    for (const env of [{ ORBIT_INSTALL_CONFIGURE_PROFILE: "processing" }, { ORBIT_INSTALL_CONFIGURE_SCANNER: "on" }]) {
      const { result } = applyRun(recognised(), env);
      expect(result.status).not.toBe(2);
      expect(result.stderr).not.toContain("usage");
    }
  });
});

describe("orbit install --planned and the deployment's profile and scanner when planned (#1998 review)", () => {
  const MESSAGE = (what: string) =>
    `The deployment changed after this update was planned (${what}); nothing was changed. Run the update again to plan it afresh.`;

  it.each([["ORBIT_INSTALL_PLANNED_FROM_PROFILE"], ["ORBIT_INSTALL_PLANNED_FROM_SCANNER"]])("%s missing is refused as a missing planned fact is: exit 1, the shared message, nothing changed, no docker", (name) => {
    const target = recognised();
    const before = snapshot(target);
    const facts = { ...plannedEnvironment, ...plannedFrom(target) };
    delete (facts as Record<string, unknown>)[name];
    const outcome = join(newSandbox("orbit-cli-configure-outcome-"), "outcome");
    const result = runCli(["install", "--action", "update", "--planned", "--dir", target, "--outcome", outcome], facts);
    // The same check, exit and message as a missing ORBIT_INSTALL_PLANNED_FROM_VERSION gets: one shared refusal (coordinator, 2026-11-27).
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("orbit: --planned needs the plan's facts (ORBIT_INSTALL_PLANNED_FROM_VERSION, _FROM_DIGEST, _TO_DIGEST, _FOLDER, _FROM_PROFILE and _FROM_SCANNER).");
    expect(result.dockerCalls).toBe("");
    expect(snapshot(target)).toEqual(before);
    expect(readdirSync(target).filter((entry) => entry.startsWith(".orbit-install-staging"))).toEqual([]);
  });

  it("neighbour: a missing ORBIT_INSTALL_PLANNED_FROM_VERSION is refused the same way", () => {
    const target = recognised();
    const facts = { ...plannedEnvironment, ...plannedFrom(target) };
    delete (facts as Record<string, unknown>).ORBIT_INSTALL_PLANNED_FROM_VERSION;
    const result = runCli(["install", "--action", "update", "--planned", "--dir", target], facts);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("orbit: --planned needs the plan's facts (");
  });

  it("neighbour: with both given and matching, the apply run goes on and applies", () => {
    const target = recognised();
    const { result, outcome } = applyRun(target, {});
    expect(result.status, `${result.stdout}\n${result.stderr}\n${outcome}`).toBe(0);
    expect(outcome).toContain("status=ok\n");
  });

  it.each([
    ["from-scanner", { ORBIT_INSTALL_PLANNED_FROM_SCANNER: "off" }, "from-scanner was off, is now on"],
    ["from-profile", { ORBIT_INSTALL_PLANNED_FROM_PROFILE: "processing" }, "from-profile was processing, is now standard"],
    [
      "both",
      { ORBIT_INSTALL_PLANNED_FROM_PROFILE: "processing", ORBIT_INSTALL_PLANNED_FROM_SCANNER: "off" },
      "from-profile was processing, is now standard; from-scanner was off, is now on",
    ],
  ])("a %s that differs from the folder: refused before staging with the message, nothing changed", (_name, from, what) => {
    const target = recognised();
    const before = snapshot(target);
    const { result, outcome } = applyRun(target, { ...from, ORBIT_INSTALL_CONFIGURE_PROFILE: "processing", ORBIT_INSTALL_CONFIGURE_SCANNER: "off" });
    expect(result.status).not.toBe(0);
    expect(`${result.stdout}\n${result.stderr}\n${outcome}`).toContain(MESSAGE(what));
    expect(outcome).toContain("status=failed\n");
    expect(readdirSync(target).filter((entry) => entry.startsWith(".orbit-install-staging"))).toEqual([]);
    // Only the update's own backup folder, made by applyRun as install.sh makes it, is new.
    const after = snapshot(target);
    for (const name of Object.keys(after)) if (name.startsWith("orbit-install-backups")) delete after[name];
    expect(after).toEqual(before);
  });

  it("the plan run's outcome file says the deployment's profile and scanner", () => {
    const target = recognised([...PROCESSING, ...SCANNER_OFF]);
    const outcome = join(newSandbox("orbit-cli-configure-outcome-"), "outcome");
    const result = runCli(["install", "--action", "update", "--plan", "--dir", target, "--outcome", outcome], {});
    const text = readFileSync(outcome, "utf8");
    expect(result.status, `${result.stdout}\n${result.stderr}\n${text}`).toBe(0);
    expect(text).toContain("plan=1\n");
    expect(text).toContain("from-profile=processing\n");
    expect(text).toContain("from-scanner=off\n");
  });
});

// #2001: the choosing run (--choose) and Configure's answers on a plan run.
describe("orbit install --choose and Configure's answers (#2001)", () => {
  const choose = (target: string, env: NodeJS.ProcessEnv = {}) => {
    const outcome = join(newSandbox("orbit-cli-configure-outcome-"), "outcome");
    const result = runCli(["install", "--action", "auto", "--choose", "--dir", target, "--outcome", outcome], env);
    let text = "";
    try {
      text = readFileSync(outcome, "utf8");
    } catch {
      // no outcome written
    }
    return { result, text };
  };

  it("an auto-detected update ends at the choice: the outcome names it, carries no plan and no plan facts, and nothing changes", () => {
    const target = recognised();
    const before = snapshot(target);
    const { result, text } = choose(target);
    expect(result.status, `${result.stdout}\n${result.stderr}\n${text}`).toBe(0);
    const lines = text.split("\n");
    expect(lines).toEqual(expect.arrayContaining(["status=ok", "choice=1", "action=update", "recreate=0"]));
    expect(text).not.toContain("plan=");
    expect(text).not.toContain("from-version=");
    expect(text).not.toContain("configure=");
    expect(result.dockerCalls).toBe("");
    expect(snapshot(target)).toEqual(before);
  });

  it.each([
    ["ORBIT_INSTALL_CONFIGURE_PROFILE", { ORBIT_INSTALL_CONFIGURE_PROFILE: "processing" }],
    ["ORBIT_INSTALL_CONFIGURE_SCANNER", { ORBIT_INSTALL_CONFIGURE_SCANNER: "off" }],
  ])("%s on a --choose run is a usage error saying plan or apply run, nothing changed", (variable, env) => {
    const target = recognised();
    const before = snapshot(target);
    const { result, text } = choose(target, env);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain(variable);
    expect(result.stderr).toContain("plan or apply run");
    expect(text).toBe("");
    expect(result.dockerCalls).toBe("");
    expect(snapshot(target)).toEqual(before);
  });

  it("a plan run (--action update --plan) given Configure's answers is accepted and reports a Configure plan", () => {
    const target = recognised();
    const before = snapshot(target);
    const outcome = join(newSandbox("orbit-cli-configure-outcome-"), "outcome");
    const result = runCli(["install", "--action", "update", "--plan", "--dir", target, "--outcome", outcome], { ORBIT_INSTALL_CONFIGURE_PROFILE: "processing", ORBIT_INSTALL_CONFIGURE_SCANNER: "off" });
    const text = readFileSync(outcome, "utf8");
    expect(result.status, `${result.stdout}\n${result.stderr}\n${text}`).toBe(0);
    expect(text).toContain("plan=1\n");
    expect(text).toContain("configure=1\n");
    expect(text).toContain("profile=processing\n");
    expect(text).toContain("scanner=off\n");
    expect(snapshot(target)).toEqual(before);
  });

  it("the refusal on an install says plan or apply run", () => {
    const target = recognised();
    const result = runCli(["install", "--action", "install", "--dir", target], { ORBIT_INSTALL_CONFIGURE_PROFILE: "standard" });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("plan or apply run");
  });
});
