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

// #1984 (slice 1 of #1573): `planOnly` on the existing engine run, and the
// review screen on an update. Written from the issue's specification alone.
// Naming choice: the outcome's TypeScript fields are camelCase, like every
// other field of InstallOutcomeOk (selectedProfile, databaseVolume); the
// kebab-case names in the issue (from-version, ...) are the outcome FILE's
// keys, which src/cli/orbit.ts writes. Pinned here: planOnly outcome has
// status "ok", action, profile, scanner, fromVersion, fromDigest, toVersion,
// toDigest, folder, databaseVolume.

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
function recognised(): string {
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
  const outcome = await runInstall(context, { answers: noAnswers, fetchImpl: discoveryFetch, capacity: () => "sufficient", ...dependencies }, (event) => events.push(event));
  return { outcome, events };
}

const stagingNames = (target: string) => readdirSync(target).filter((name) => name.startsWith(".orbit-install-staging"));

describe("runInstall with planOnly (#1984)", () => {
  it("is a healthy update before the flag exists (baseline for the facts used below)", async () => {
    const { outcome } = await run(recognised());
    expect(outcome.status).toBe("ok");
  });

  it("returns the plan's facts and changes nothing", async () => {
    const target = recognised();
    const before = snapshot(target);
    const { outcome } = await run(target, { planOnly: true });
    expect(outcome).toMatchObject({
      status: "ok",
      action: "update",
      profile: "standard",
      scanner: "on",
      fromVersion: "v1.2.0",
      fromDigest: OLD_DIGEST,
      toVersion: "v1.2.3",
      toDigest: DIGEST,
      folder: FOLDER,
      databaseVolume: "orbit_orbit-db-data",
    });
    expect(stagingNames(target)).toEqual([]);
    expect(snapshot(target)).toEqual(before);
  });

  it("reports the requested profile of a plain update, still without changing anything", async () => {
    const target = recognised();
    const before = snapshot(target);
    const { outcome } = await run(target, { planOnly: true, requestedProfile: "processing" });
    expect(outcome).toMatchObject({ status: "ok", action: "update", profile: "processing" });
    expect(snapshot(target)).toEqual(before);
  });

  it("returns the same failed outcome as a full run for a refusal (the other-folder proof, #1570)", async () => {
    const elsewhere = sandbox("orbit-plan-elsewhere-");
    const hostFacts = facts({ workingDir: elsewhere });
    const full = await run(recognised(), { facts: hostFacts });
    expect(full.outcome).toMatchObject({ status: "failed", phase: "host" });
    const target = recognised();
    const before = snapshot(target);
    const planned = await run(target, { facts: hostFacts, planOnly: true });
    expect(planned.outcome).toEqual(full.outcome);
    expect(stagingNames(target)).toEqual([]);
    expect(snapshot(target)).toEqual(before);
  });
});

describe("the review screen on an update at a terminal (#1984)", () => {
  const fixture = readFileSync(new URL("./fixtures/update-review-1984.txt", import.meta.url), "utf8");
  const terminalRun = (target: string, terminal: ReturnType<typeof scriptedTerminal>) =>
    run(target, { interactive: true, plainMode: false, requestedAction: "update" }, { terminal });

  it("shows the issue's words, in its order, byte for byte, then asks to start the update", async () => {
    const terminal = scriptedTerminal(["yes"]);
    await terminalRun(recognised(), terminal);
    expect(terminal.output()).toContain(fixture);
    const shown = terminal.output();
    expect(shown.indexOf("Start the update?")).toBeGreaterThan(shown.indexOf(fixture) + fixture.length - 1);
  });

  it("goes on after Yes", async () => {
    const terminal = scriptedTerminal(["yes"]);
    const { outcome } = await terminalRun(recognised(), terminal);
    expect(outcome.status).toBe("ok");
    expect(terminal.remaining()).toBe(0);
  });

  it("ends with 130 and changes nothing after No", async () => {
    const target = recognised();
    const before = snapshot(target);
    const terminal = scriptedTerminal(["no"]);
    const { outcome } = await terminalRun(target, terminal);
    expect(outcome).toMatchObject({ status: "stopped", exitCode: 130 });
    expect(stagingNames(target)).toEqual([]);
    expect(snapshot(target)).toEqual(before);
  });

  it("is shown before any file changes: a planOnly run at a terminal shows it too and still stages nothing", async () => {
    const target = recognised();
    const before = snapshot(target);
    const terminal = scriptedTerminal(["yes"]);
    const { outcome } = await run(target, { interactive: true, plainMode: false, requestedAction: "update", planOnly: true }, { terminal });
    expect(terminal.output()).toContain(fixture);
    expect(outcome.status).toBe("ok");
    expect(snapshot(target)).toEqual(before);
  });
});
