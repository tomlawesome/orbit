import { chmodSync, copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import { DEPLOYMENT_ASSETS, deploymentAssetSource } from "./deployment-assets";
import type { EngineEvent } from "./engine-event";
import { type HostFacts, parseHostFacts } from "./host-facts";
import { type ConfigurationAnswers, type InstallContext, type InstallDependencies, runInstall } from "./install-orchestrator";
import { InstallPromptStop, declined } from "./install-terminal";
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

// #1984 follow-up: an update whose folder is missing a required setting. The
// plan run (which has the terminal) asks nothing about it and names it in its
// outcome; install.sh then gives the apply run the terminal, and the apply run
// (`planned`) asks only for that setting, without showing the review again.
// Without a terminal the apply run refuses with today's guidance.
describe("an update missing a required setting (#1984)", () => {
  const editEnv = (target: string, edit: (text: string) => string) =>
    writeFileSync(join(target, ".env-orbit"), edit(readFileSync(join(target, ".env-orbit"), "utf8")), { mode: 0o600 });
  const withoutAppUrl = () => {
    const target = recognised();
    editEnv(target, (text) => text.replace("APP_URL=https://orbit.example.invalid\n", ""));
    return target;
  };
  const reviewsShown = (...terminals: Array<ReturnType<typeof scriptedTerminal>>) =>
    terminals.map((terminal) => terminal.output().split("Start the update?").length - 1).reduce((a, b) => a + b, 0);
  const VALID_DISCOVERY = JSON.stringify({
    issuer: "https://issuer.example.invalid",
    authorization_endpoint: "https://issuer.example.invalid/authorize",
    token_endpoint: "https://issuer.example.invalid/token",
    jwks_uri: "https://issuer.example.invalid/jwks",
  });

  it("asks a missing APP_URL once, in the apply run, writes the answer, and shows the review once", async () => {
    const target = withoutAppUrl();
    const before = snapshot(target);
    let asked = 0;
    const answers: ConfigurationAnswers = {
      ...noAnswers,
      guidedInit: () => {
        asked += 1;
        return { appUrl: "https://asked.example.invalid", authMode: "local" };
      },
    };
    const planTerminal = scriptedTerminal(["yes"]);
    const plan = await run(target, { interactive: true, plainMode: false, planOnly: true }, { terminal: planTerminal, answers });
    expect(plan.outcome).toMatchObject({ status: "ok", plan: true, missingConfig: ["APP_URL"] });
    expect(asked).toBe(0);
    expect(snapshot(target)).toEqual(before);

    const applyTerminal = scriptedTerminal([]);
    const apply = await run(target, { interactive: true, plainMode: false, planned: true }, { terminal: applyTerminal, answers });
    expect(apply.outcome.status).toBe("ok");
    expect(asked).toBe(1);
    expect(readFileSync(join(target, ".env-orbit"), "utf8")).toContain("APP_URL=https://asked.example.invalid\n");
    expect(reviewsShown(planTerminal, applyTerminal)).toBe(1);
  });

  it("asks an OIDC update's missing client secret the same way, once, in the apply run", async () => {
    const target = recognised();
    editEnv(target, (text) =>
      text.replace(
        "ORBIT_AUTH_OIDC=false\n",
        [
          "ORBIT_AUTH_OIDC=true",
          "OIDC_ISSUER=https://issuer.example.invalid",
          "OIDC_CLIENT_ID=orbit-client",
          "OIDC_CALLBACK_URL=https://orbit.example.invalid/api/auth/callback",
          "OIDC_CLIENT_SECRET_FILE=/run/orbit-secrets/orbit-oidc-client-secret",
          "",
        ].join("\n"),
      ),
    );
    // The state today's update asks in: the secret file is there but empty
    // (a placeholder). A missing file is refused instead, before any question.
    mkdirSync(join(target, ".orbit-secrets"), { recursive: true, mode: 0o700 });
    writeFileSync(join(target, ".orbit-secrets", "oidc-client-secret"), "", { mode: 0o600 });
    const before = snapshot(target);
    let asked = 0;
    const answers: ConfigurationAnswers = {
      guidedInit: () => {
        throw new Error("only the secret is missing");
      },
      oidcSecret: () => {
        asked += 1;
        return "s3cr3t-asked";
      },
    };
    const fetchImpl: typeof fetch = async () => new Response(VALID_DISCOVERY, { status: 200 });
    const planTerminal = scriptedTerminal(["yes"]);
    const plan = await run(target, { interactive: true, plainMode: false, planOnly: true }, { terminal: planTerminal, answers, fetchImpl });
    expect(plan.outcome).toMatchObject({ status: "ok", plan: true, missingConfig: ["OIDC_CLIENT_SECRET"] });
    expect(asked).toBe(0);
    expect(snapshot(target)).toEqual(before);

    const applyTerminal = scriptedTerminal([]);
    const apply = await run(target, { interactive: true, plainMode: false, planned: true }, { terminal: applyTerminal, answers, fetchImpl });
    expect(apply.outcome.status).toBe("ok");
    expect(asked).toBe(1);
    expect(readFileSync(join(target, ".orbit-secrets", "oidc-client-secret"), "utf8")).toContain("s3cr3t-asked");
    expect(reviewsShown(planTerminal, applyTerminal)).toBe(1);
  });

  it("a plain update without a terminal refuses with today's guidance, and asks nothing", async () => {
    const target = withoutAppUrl();
    const before = snapshot(target);
    const answers: ConfigurationAnswers = {
      guidedInit: () => {
        throw new Error("no terminal: nothing is asked");
      },
      oidcSecret: () => {
        throw new Error("no terminal: nothing is asked");
      },
    };
    // The apply run's own refusal, on its own (a run given no plan facts).
    const apply = await run(target, { planned: true }, { answers });
    expect(apply.outcome).toMatchObject({ status: "failed", phase: "configuration", reason: "configuration-failure" });
    expect(apply.outcome.status === "failed" && apply.outcome.guidance).toContain("Orbit installer: configuration fields requiring attention: APP_URL.");
    expect(stagingNames(target)).toEqual([]);
    expect(snapshot(target)).toEqual(before);
    // #1984 review: with no terminal there is none for the apply run, so the
    // plan ends with that same refusal, and --plan never exits 0 for it.
    const plan = await run(target, { planOnly: true }, { answers });
    expect(plan.outcome).toEqual(apply.outcome);
    expect(stagingNames(target)).toEqual([]);
    expect(snapshot(target)).toEqual(before);
  });

  it("a folder lacking only ORBIT_IMAGE, which the migration writes, plans with no missing config, with no terminal and no machine prompts", async () => {
    // A pre-provisioned file: no ORBIT_IMAGE and no applied stamps, all of
    // which the migration writes itself. (A stamped file without
    // ORBIT_IMAGE is refused by the preflight, configuration_provenance.)
    const unstamped = (dir: string) =>
      editEnv(dir, (text) =>
        text
          .split("\n")
          .filter((line) => !/^(ORBIT_IMAGE|ORBIT_CONFIG_APPLIED_VERSION|ORBIT_CONFIG_APPLIED_DIGEST)=/u.test(line))
          .join("\n"),
      );
    const target = recognised();
    unstamped(target);
    const before = snapshot(target);
    // No containers or volume yet: with running containers the volume proof
    // compares their image with ORBIT_IMAGE and refuses first, as a full update does.
    const noDocker = parseHostFacts(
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
    const plan = await run(target, { planOnly: true, facts: noDocker });
    expect(plan.outcome).toMatchObject({ status: "ok", plan: true, missingConfig: [] });
    expect(stagingNames(target)).toEqual([]);
    expect(snapshot(target)).toEqual(before);
    // The same folder updates without a question: nothing was really missing.
    const full = recognised();
    unstamped(full);
    const { outcome } = await run(full, { facts: noDocker });
    expect(outcome.status).toBe("ok");
    expect(readFileSync(join(full, ".env-orbit"), "utf8")).toMatch(/^ORBIT_IMAGE=/mu);
  });

  it("with machine prompts the plan passes, naming the setting, for the apply run to ask over them", async () => {
    // #1984 re-review: the plan run has no pipe, but the apply run will.
    const target = withoutAppUrl();
    const before = snapshot(target);
    const plan = await run(target, { planOnly: true, machinePrompts: true });
    expect(plan.outcome).toMatchObject({ status: "ok", plan: true, missingConfig: ["APP_URL"] });
    expect(snapshot(target)).toEqual(before);
  });

  it("a Ctrl-C at the missing-setting question ends the run as a stop (130), with nothing changed", async () => {
    // TODO(#1985, slice 2): once the backup is taken before the apply run, also
    // assert that the end message names the backup that was made.
    const target = withoutAppUrl();
    const before = snapshot(target);
    const answers: ConfigurationAnswers = {
      ...noAnswers,
      guidedInit: () => {
        // What the engine's terminal throws on Ctrl-C (src/cli/orbit.ts installTerminal).
        throw declined();
      },
    };
    const { outcome } = await run(target, { interactive: true, plainMode: false, planned: true }, { terminal: scriptedTerminal([]), answers });
    expect(outcome).toEqual({ status: "stopped", exitCode: 130, message: "Cancelled; no deployment files or services were changed." });
    expect(stagingNames(target)).toEqual([]);
    expect(snapshot(target)).toEqual(before);
  });
});

describe("the plan makes the apply run's read-only checks (#1984 review)", () => {
  it("a .env-orbit the preflight refuses fails the plan with the full update's refusal, before any change", async () => {
    const full = recognised();
    const target = recognised();
    for (const dir of [full, target]) {
      writeFileSync(join(dir, ".env-orbit"), `${readFileSync(join(dir, ".env-orbit"), "utf8")}NOT_AN_ORBIT_SETTING=1\n`, { mode: 0o600 });
    }
    const today = await run(full);
    expect(today.outcome).toMatchObject({ status: "failed", phase: "configuration" });
    expect(today.outcome.status === "failed" && today.outcome.message).toContain("NOT_AN_ORBIT_SETTING");
    const before = snapshot(target);
    const plan = await run(target, { planOnly: true });
    expect(plan.outcome).toEqual(today.outcome);
    expect(stagingNames(target)).toEqual([]);
    expect(snapshot(target)).toEqual(before);
  });
});

describe("the apply run checks the plan still holds (#1984 review)", () => {
  const planFacts = async (target: string) => {
    const { outcome } = await run(target, { planOnly: true });
    if (outcome.status !== "ok" || !("plan" in outcome) || !outcome.plan) throw new Error(`no plan: ${JSON.stringify(outcome)}`);
    // #1998: the plan also says the deployment's profile and scanner, which the apply run checks too.
    const { fromProfile, fromScanner } = outcome as unknown as { fromProfile: string; fromScanner: string };
    return { fromVersion: outcome.fromVersion, fromDigest: outcome.fromDigest, toDigest: outcome.toDigest, folder: outcome.folder, fromProfile, fromScanner };
  };

  it("applies when nothing changed since the plan", async () => {
    const target = recognised();
    const plannedFacts = await planFacts(target);
    const { outcome } = await run(target, { planned: true, plannedFacts });
    expect(outcome.status).toBe("ok");
  });

  it.each([
    ["from-version", { fromVersion: "v1.1.0" }, "from-version was v1.1.0, is now v1.2.0"],
    ["from-digest", { fromDigest: `sha256:${"0".repeat(64)}` }, `from-digest was sha256:${"0".repeat(64)}, is now`],
    ["to-digest", { toDigest: `sha256:${"1".repeat(64)}` }, `to-digest was sha256:${"1".repeat(64)}, is now`],
    ["folder", { folder: "/elsewhere/orbit" }, "folder was /elsewhere/orbit, is now"],
  ])("refuses before staging when the %s changed since the plan, saying what changed", async (_label, change, said) => {
    const target = recognised();
    const plannedFacts = { ...(await planFacts(target)), ...change };
    const before = snapshot(target);
    const { outcome, events } = await run(target, { planned: true, plannedFacts });
    expect(outcome).toMatchObject({ status: "failed", phase: "host" });
    expect(outcome.status === "failed" && outcome.message).toContain("The deployment changed after this update was planned (");
    expect(outcome.status === "failed" && outcome.message).toContain(said);
    expect(outcome.status === "failed" && outcome.message).toContain("nothing was changed. Run the update again to plan it afresh.");
    expect(events.some((event) => event.phase === "assets")).toBe(false);
    expect(stagingNames(target)).toEqual([]);
    expect(snapshot(target)).toEqual(before);
  });
});

// #1985 (note 72862, decision 1): an update the menu or auto-detect chooses.
// The first run is given planOnly whenever the action is not an explicit
// install; with no requested action the engine resolves it as before. If the
// answer is update, the run ends as a plan (nothing staged, nothing written,
// no transaction committed); if it is install, the same run carries on and
// installs, as today (its answers cannot travel to a second run).
describe("planOnly with no requested action (#1985 decision 1)", () => {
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
  /** is_preprovisioned_input's shape: the unattended install path. */
  const preprovisioned = () => {
    const target = sandbox("orbit-plan-fresh-");
    writeFileSync(join(target, ".env-orbit"), "APP_URL=https://orbit.example.invalid\nORBIT_AUTH_OIDC=false\n", { mode: 0o600 });
    mkdirSync(join(target, ".orbit-secrets"), { mode: 0o700 });
    writeFileSync(join(target, ".orbit-secrets", "oidc-client-secret"), "s3cr3t", { mode: 0o600 });
    return target;
  };

  it("a menu answer of Update ends as a plan, with nothing written to the folder", async () => {
    const target = recognised();
    const before = snapshot(target);
    // After the menu answer the run shows the review and asks "Start the update?", as `--action update --plan` does; the
    // profile question ("Optional services") is not asked.
    const terminal = scriptedTerminal(["update", "yes"]);
    const { outcome } = await run(target, { interactive: true, plainMode: false, requestedAction: undefined, planOnly: true }, { terminal });
    expect(terminal.output()).toContain("Start the update?");
    expect(terminal.output()).not.toContain("Optional services");
    expect(terminal.remaining()).toBe(0);
    expect(outcome).toMatchObject({
      status: "ok",
      plan: true,
      action: "update",
      fromVersion: "v1.2.0",
      fromDigest: OLD_DIGEST,
      toDigest: DIGEST,
      folder: FOLDER,
    });
    expect(stagingNames(target)).toEqual([]);
    expect(snapshot(target)).toEqual(before);
  });

  it("a menu answer of Update and No at the review question ends with nothing changed and no plan", async () => {
    const target = recognised();
    const before = snapshot(target);
    const terminal = scriptedTerminal(["update", "no"]);
    const { outcome } = await run(target, { interactive: true, plainMode: false, requestedAction: undefined, planOnly: true }, { terminal });
    expect(terminal.output()).toContain("Start the update?");
    expect(outcome).toMatchObject({ status: "stopped", exitCode: 130 });
    expect("plan" in outcome).toBe(false);
    expect(stagingNames(target)).toEqual([]);
    expect(snapshot(target)).toEqual(before);
  });

  it("auto-detect (no terminal, no menu) of a recognised folder ends as a plan, with nothing written", async () => {
    const target = recognised();
    const before = snapshot(target);
    const { outcome } = await run(target, { requestedAction: undefined, planOnly: true });
    expect(outcome).toMatchObject({ status: "ok", plan: true, action: "update", toDigest: DIGEST });
    expect(stagingNames(target)).toEqual([]);
    expect(snapshot(target)).toEqual(before);
  });

  it("the plan of an auto-detected update is the plan an explicit update makes", async () => {
    const explicit = await run(recognised(), { requestedAction: "update", planOnly: true });
    const auto = await run(recognised(), { requestedAction: undefined, planOnly: true });
    expect(auto.outcome).toEqual(explicit.outcome);
  });

  it("auto-detect of a folder ready for a fresh install carries on and installs, as it does without planOnly", async () => {
    const target = preprovisioned();
    const { outcome } = await run(target, { facts: freshFacts(), requestedAction: undefined, planOnly: true });
    expect(outcome).toMatchObject({ status: "ok", fresh: true });
    expect("plan" in outcome).toBe(false);
    expect(readFileSync(join(target, ".env-orbit"), "utf8")).toContain(`ORBIT_IMAGE=${REFERENCE}\n`);
    expect(stagingNames(target)).toEqual([]);
  });

  it("a menu answer of Install carries on and installs in the same run", async () => {
    const target = sandbox("orbit-plan-empty-");
    const terminal = scriptedTerminal(["install", "standard", "", "apply", "apply"]);
    const answers: ConfigurationAnswers = {
      guidedInit: () => ({ appUrl: "https://guided.example.invalid", authMode: "local" }),
      oidcSecret: () => {
        throw new Error("local-only: no secret is asked");
      },
    };
    const { outcome } = await run(target, { facts: freshFacts(), interactive: true, plainMode: false, requestedAction: undefined, planOnly: true }, { terminal, answers });
    expect(outcome).toMatchObject({ status: "ok", fresh: true, selectedProfile: "standard" });
    expect("plan" in outcome).toBe(false);
    expect(readFileSync(join(target, ".env-orbit"), "utf8")).toContain("APP_URL=https://guided.example.invalid\n");
    expect(terminal.remaining()).toBe(0);
  });

  it("an explicit update plan is unchanged (neighbour)", async () => {
    const target = recognised();
    const { outcome } = await run(target, { requestedAction: "update", planOnly: true });
    expect(outcome).toMatchObject({ status: "ok", plan: true, action: "update" });
  });
});

// #2001: the menu's first run is a choosing run. Written from the issue's "Tests" section alone.
// Naming choices (the issue names no TypeScript API): the context flag is `chooseOnly` (the issue's own name for what
// `--choose` sets); the outcome is `{ status: "ok", choice: true, action: "update", recreate }`, camelCase like the
// plan's fields, with no `plan` key and none of the plan's facts. The menu's answer is the first scripted line.
describe("chooseOnly: the menu's choosing run (#2001)", () => {
  const MENU_TITLE = "Greetings, what can we do for you today?";
  const choose = (target: string, terminal: ReturnType<typeof scriptedTerminal>, overrides: Record<string, unknown> = {}) =>
    run(target, { interactive: true, plainMode: false, requestedAction: undefined, chooseOnly: true, ...overrides }, { terminal });

  it("a menu answer of Update ends at the choice: the review and its question are never written, nothing is staged", async () => {
    const target = recognised();
    const before = snapshot(target);
    const terminal = scriptedTerminal(["update"]);
    const { outcome } = await choose(target, terminal);
    expect(outcome).toMatchObject({ status: "ok", choice: true, action: "update", recreate: false });
    expect("plan" in outcome).toBe(false);
    for (const planFact of ["fromVersion", "fromDigest", "toVersion", "toDigest", "folder", "backupDir"]) expect(planFact in outcome, planFact).toBe(false);
    expect(terminal.output()).toContain(MENU_TITLE);
    expect(terminal.output()).not.toContain("Start the update?");
    expect(terminal.output()).not.toContain("Backup to");
    expect(terminal.output()).not.toContain("Optional services");
    expect(terminal.remaining()).toBe(0);
    expect(stagingNames(target)).toEqual([]);
    expect(snapshot(target)).toEqual(before);
  });

  it("with no terminal and no action (auto-detect) it ends at the choice too, with nothing written", async () => {
    const target = recognised();
    const before = snapshot(target);
    const { outcome } = await run(target, { requestedAction: undefined, chooseOnly: true });
    expect(outcome).toMatchObject({ status: "ok", choice: true, action: "update", recreate: false });
    expect("plan" in outcome).toBe(false);
    expect(stagingNames(target)).toEqual([]);
    expect(snapshot(target)).toEqual(before);
  });

  it("the engine's own refusals still come in the choosing run: the other-folder refusal is the full update's, at once", async () => {
    const elsewhere = sandbox("orbit-plan-elsewhere-");
    const hostFacts = facts({ workingDir: elsewhere });
    const full = await run(recognised(), { facts: hostFacts });
    expect(full.outcome).toMatchObject({ status: "failed", phase: "host" });
    const target = recognised();
    const before = snapshot(target);
    const terminal = scriptedTerminal(["update"]);
    const chosen = await choose(target, terminal, { facts: hostFacts });
    expect(chosen.outcome).toEqual(full.outcome);
    expect(snapshot(target)).toEqual(before);
  });

  it("a .env-orbit the preflight refuses is refused in the choosing run, before any review", async () => {
    const full = recognised();
    const target = recognised();
    for (const dir of [full, target]) {
      writeFileSync(join(dir, ".env-orbit"), `${readFileSync(join(dir, ".env-orbit"), "utf8")}NOT_AN_ORBIT_SETTING=1\n`, { mode: 0o600 });
    }
    const today = await run(full);
    expect(today.outcome).toMatchObject({ status: "failed", phase: "configuration" });
    const terminal = scriptedTerminal(["update"]);
    const chosen = await choose(target, terminal);
    expect(chosen.outcome).toEqual(today.outcome);
    expect(terminal.output()).not.toContain("Start the update?");
  });

  it("an explicit update is not a choosing run: the plan run after the choice shows the review and asks once, with no menu again", async () => {
    const target = recognised();
    const first = scriptedTerminal(["update"]);
    const chosen = await choose(target, first);
    expect(chosen.outcome).toMatchObject({ status: "ok", choice: true });
    const second = scriptedTerminal(["yes"]);
    const planned = await run(target, { interactive: true, plainMode: false, requestedAction: "update", planOnly: true }, { terminal: second });
    expect(planned.outcome).toMatchObject({ status: "ok", plan: true, action: "update" });
    expect(second.output()).not.toContain(MENU_TITLE);
    // Across the whole menu-chosen update, the menu title and the question each appear once.
    const everything = first.output() + second.output();
    expect(everything.split(MENU_TITLE)).toHaveLength(2);
    expect(everything.split("Start the update?")).toHaveLength(2);
  });
});

// #2001: the folder-moved question is asked in the choosing run only; the plan run is handed the answer.
describe("the folder-moved question and the choosing run (#2001)", () => {
  const GONE = "/gone/orbit";
  const movedFacts = () => facts({ workingDir: GONE, workingDirExists: false });
  const CHOICE_TEXT = /Run from this folder \(containers made again; data kept\)/;

  it("asked in the choosing run: its answer is reported as recreate, and the review is not shown", async () => {
    const terminal = scriptedTerminal(["update", "recreate"]);
    const { outcome } = await run(recognised(), { interactive: true, plainMode: false, requestedAction: undefined, chooseOnly: true, facts: movedFacts() }, { terminal });
    expect(terminal.output()).toMatch(CHOICE_TEXT);
    expect(outcome).toMatchObject({ status: "ok", choice: true, action: "update", recreate: true });
    expect(terminal.output()).not.toContain("Start the update?");
  });

  it("a plan run handed ORBIT_INSTALL_FOLDER_MOVED=recreate does not ask again", async () => {
    const terminal = scriptedTerminal(["yes"]);
    const { outcome } = await run(recognised(), { interactive: true, plainMode: false, requestedAction: "update", planOnly: true, facts: movedFacts(), requestedFolderMoved: "recreate" }, { terminal });
    expect(terminal.output()).not.toMatch(CHOICE_TEXT);
    expect(terminal.remaining()).toBe(0);
    expect(outcome).toMatchObject({ status: "ok", plan: true, recreate: true });
  });
});
