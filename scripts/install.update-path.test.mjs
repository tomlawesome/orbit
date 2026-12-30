// scripts/install.sh --update refuses an update from more than
// UPGRADE_FROM_COUNT releases back (#1667, owner answers 40a and 41a). The
// signed release manifest carries `updateFrom` (the releases an update is
// allowed from) and `releases` (every stable release, newest first); the
// installed version is `.env-orbit`'s ORBIT_CONFIG_APPLIED_VERSION. The
// refusal is `fail_with update-path abort "<line>"`, before anything is
// pulled. Written from the specification alone (issue #1667 body, its design
// note and owner answer 41a), before the change. Fixtures: install-test-support.mjs.

import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { UPGRADE_FROM_COUNT } from "./ci/upgrade-versions.mjs";
import { PROCESS_TEST_TIMEOUT_MS, failOnProcessDeadline, processGuard } from "./process-budget.mjs";
import {
  baseEnvironment,
  digest,
  eventLines,
  imageRepository,
  installScript,
  makeFakeBin,
  makeTarget,
  makePreprovisionedDeployment,
  readOptional,
  revision,
  runInstall,
} from "./install-test-support.mjs";

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS });

const TARGET = "v0.3.6";
// Newest first, as the manifest lists them; the target itself is not yet a tag.
const RELEASES = ["v0.3.5", "v0.3.4", "v0.3.3", "v0.3.2", "v0.3.1", "v0.3.0"];
const TERMINAL = "phase=identity component=image state=failed reason=update-path action=abort";
// #1990: a stop the target's updateFrom does not hold is not the last one, so the line does not say "then to <target>".
const NEXT_STOP = "then run the update again from this folder: it names the next release to update to.";
const NO_VERSION_LINE =
  "This install's .env-orbit does not record an Orbit release version (ORBIT_CONFIG_APPLIED_VERSION), so the installer cannot tell which releases it may update from. Run \"bash scripts/repair.sh --check\" from this directory.";

// blockedFrom (#2113 note 86732): undefined leaves the field out, as in a
// manifest from before it; an object is written as the release writer writes
// it, on one line right after releases; a string is written there as is.
function manifestFile({ version = TARGET, channel = "preview", releases = RELEASES, updateFrom = releases.slice(0, UPGRADE_FROM_COUNT), blockedFrom, omit = [] } = {}) {
  const manifest = {
    schema: "https://tomlawson.io/schemas/orbit-release-manifest/v1",
    version,
    channel,
    commit: revision,
    updateFrom,
    releases,
    image: { repository: imageRepository, digest: `sha256:${digest}` },
    launcher: { tag: "v1.0.0", commit: revision },
    files: {},
    recordedAt: "2026-11-03T00:00:00Z",
  };
  for (const key of omit) delete manifest[key];
  let text = JSON.stringify(manifest, null, 2);
  if (blockedFrom !== undefined) {
    const line =
      typeof blockedFrom === "string"
        ? blockedFrom
        : `{${Object.entries(blockedFrom)
            .map(([key, value]) => `"${key}": "${value}"`)
            .join(", ")}}`;
    text = text.replace(/("releases": \[[^\]]*\],\n)/u, `$1  "blockedFrom": ${line},\n`);
    if (!text.includes('"blockedFrom":')) throw new Error("manifestFile: no releases line to put blockedFrom after");
  }
  const path = join(mkdtempSync(join(tmpdir(), "orbit-update-path-manifest-")), "orbit-release-manifest.json");
  writeFileSync(path, text);
  return path;
}

/**
 * A deployment folder whose `.env-orbit` records an installed image, the applied
 * digest stamp and, unless null, the applied version. The stamp is what marks
 * an earlier install (the engine's environmentHasAppliedStamp).
 */
function installedFolder(installedVersion) {
  const targetDir = makeTarget();
  const lines = [`ORBIT_IMAGE=${imageRepository}@sha256:${"c".repeat(64)}`, `ORBIT_CONFIG_APPLIED_DIGEST=sha256:${"c".repeat(64)}`];
  if (installedVersion !== null) lines.push(`ORBIT_CONFIG_APPLIED_VERSION=${installedVersion}`);
  makePreprovisionedDeployment(targetDir, lines);
  return targetDir;
}

function update(installedVersion, manifestOptions = {}, extraEnv = {}) {
  const version = manifestOptions.version ?? TARGET;
  const manifest = manifestFile(manifestOptions);
  return runInstall(installedFolder(installedVersion), { ORBIT_RELEASE_MANIFEST: manifest, FAKE_DOCKER_VERSION: version, ...extraEnv }, ["--plain", "--update"]);
}

const pulled = (result) => /^docker pull /mu.test(result.calls);
const orbitLines = (stderr) => stderr.split("\n").filter((line) => line.startsWith("Orbit installer: "));

function expectRefused(result, line) {
  expect(result.status).not.toBe(0);
  expect(eventLines(result.stdout).filter((event) => event.startsWith(TERMINAL))).toHaveLength(1);
  expect(orbitLines(result.stderr)).toEqual([`Orbit installer: ${line}`]);
  expect(pulled(result)).toBe(false);
  expect(result.calls).not.toMatch(/^docker (compose (?!version)|run |volume rm )/mu);
}

function expectNotRefused(result) {
  expect(result.stdout).not.toContain("reason=update-path");
  expect(result.stderr).not.toContain("This install is on");
  // Past the check, the run goes on to pull the image the manifest names.
  expect(pulled(result)).toBe(true);
}

describe("install.sh --update: the update-path rule (#1667)", () => {
  it("allows an update from each of the last UPGRADE_FROM_COUNT releases", () => {
    for (const installed of RELEASES.slice(0, UPGRADE_FROM_COUNT)) expectNotRefused(update(installed));
  });

  it("refuses the release just beyond those, naming the newest release as the stop", () => {
    const installed = RELEASES[UPGRADE_FROM_COUNT];
    expectRefused(update(installed), `This install is on ${installed}. Update to ${RELEASES[0]} first, then to ${TARGET}.`);
  });

  it("names the stop the issue gives: v0.3.1 to v0.3.6 goes through v0.3.4", () => {
    // The manifest states the allowed set itself; its length is the window.
    const result = update("v0.3.1", { updateFrom: ["v0.3.5", "v0.3.4", "v0.3.3"] });
    expectRefused(result, "This install is on v0.3.1. Update to v0.3.4 first, then to v0.3.6.");
  });

  it("names the stop as the release exactly the window ahead of the installed one, for every refused version", () => {
    RELEASES.slice(UPGRADE_FROM_COUNT).forEach((installed, offset) => {
      const stop = RELEASES[offset];
      expectRefused(update(installed), `This install is on ${installed}. Update to ${stop} first, then to ${TARGET}.`);
    });
  });

  it("does not count a retracted release: it is absent from the lists, so the window reaches one release further back", () => {
    // v0.3.3 was retracted and the writer left it out; v0.3.2 is then the third stable release back.
    const releases = ["v0.3.5", "v0.3.4", "v0.3.2", "v0.3.1", "v0.3.0"];
    expectNotRefused(update("v0.3.2", { releases }));
    // ... and the next one back is refused, with the stop counted over stable releases only.
    expectRefused(update("v0.3.1", { releases }), "This install is on v0.3.1. Update to v0.3.5 first, then to v0.3.6.");
  });

  it("refuses an install on a retracted release by name, since it is not a stable release", () => {
    const releases = ["v0.3.5", "v0.3.4", "v0.3.2", "v0.3.1", "v0.3.0"];
    expectRefused(
      update("v0.3.3", { releases }),
      "This install is on v0.3.3, which is not a stable Orbit release this installer can update from.",
    );
  });

  it("allows an update to the same version as the one installed, even when it is not in releases (41a)", () => {
    // A preview build of a version that never became a tag.
    expectNotRefused(update(TARGET));
  });

  it("allows a same-version update when the version is not in releases and updateFrom is empty", () => {
    expectNotRefused(update("v0.4.0", { version: "v0.4.0", releases: RELEASES, updateFrom: [] }));
  });

  it("refuses an installed version that is not in releases and is not the target, by name", () => {
    expectRefused(
      update("v1.0.0"),
      "This install is on v1.0.0, which is not a stable Orbit release this installer can update from.",
    );
  });

  it("refuses an installed version newer than the target (no downgrades)", () => {
    const result = update("v0.3.7");
    expect(result.status).not.toBe(0);
    expect(eventLines(result.stdout).filter((event) => event.startsWith(TERMINAL))).toHaveLength(1);
    expect(orbitLines(result.stderr)).toHaveLength(1);
    expect(orbitLines(result.stderr)[0]).toContain("v0.3.7");
    expect(pulled(result)).toBe(false);
  });

  it("refuses a target older than a release the install is on, even when that release is listed", () => {
    // A manifest pinned to an older build than the install: newer-than-target, listed in releases.
    const result = update("v0.3.4", { version: "v0.3.2" });
    expect(result.status).not.toBe(0);
    expect(eventLines(result.stdout).filter((event) => event.startsWith(TERMINAL))).toHaveLength(1);
    expect(orbitLines(result.stderr)).toHaveLength(1);
    expect(orbitLines(result.stderr)[0]).toContain("v0.3.4");
    expect(pulled(result)).toBe(false);
  });

  it.each([
    ["missing", null],
    ["empty", ""],
    ["without the v", "0.3.5"],
    ["short", "v0.3"],
    ["a prerelease suffix", "v0.3.5-rc1"],
    ["a channel word", "latest"],
    ["a leading zero", "v0.03.5"],
  ])("refuses an installed version that is %s, with the clear line and no guess", (_name, installed) => {
    expectRefused(update(installed), NO_VERSION_LINE);
  });

  it("refuses a manifest with no updateFrom, as predating the policy", () => {
    const result = update("v0.3.5", { omit: ["updateFrom"] });
    expect(result.status).not.toBe(0);
    expect(eventLines(result.stdout).filter((event) => event.startsWith(TERMINAL))).toHaveLength(1);
    expect(orbitLines(result.stderr)).toHaveLength(1);
    expect(pulled(result)).toBe(false);
  });

  it("refuses a manifest whose lists hold something that is not vX.Y.Z", () => {
    for (const options of [
      { updateFrom: ["v0.3.5", "latest"] },
      { releases: ["v0.3.5", "main", "v0.3.4"] },
    ]) {
      const result = update("v0.3.5", options);
      expect(result.status).not.toBe(0);
      expect(eventLines(result.stdout).filter((event) => event.startsWith(TERMINAL))).toHaveLength(1);
      expect(pulled(result)).toBe(false);
    }
  });

  it("does not read the fields on a fresh install: no .env-orbit image, a manifest without or with broken lists", () => {
    for (const manifest of [
      manifestFile({ omit: ["updateFrom", "releases"] }),
      manifestFile({ updateFrom: ["not-a-version"], releases: ["nor-this"] }),
    ]) {
      const targetDir = makeTarget();
      makePreprovisionedDeployment(targetDir);
      const result = runInstall(targetDir, { ORBIT_RELEASE_MANIFEST: manifest, FAKE_DOCKER_VERSION: TARGET }, ["--plain", "--install"]);
      expect(result.stdout).not.toContain("reason=update-path");
      expect(pulled(result)).toBe(true);
    }
  });

  it("treats a folder configure.sh prepared but nothing installed as a fresh install (an image, no applied stamp)", () => {
    // The acceptance job runs configure.sh, then install.sh with no flag.
    const targetDir = makeTarget();
    makePreprovisionedDeployment(targetDir, [`ORBIT_IMAGE=${imageRepository}@sha256:${"c".repeat(64)}`]);
    const result = runInstall(targetDir, { ORBIT_RELEASE_MANIFEST: manifestFile(), FAKE_DOCKER_VERSION: TARGET }, ["--plain"]);
    expect(result.stdout).not.toContain("reason=update-path");
    expect(pulled(result)).toBe(true);
  });

  it("ends the run with the terminal event first and then exactly one stderr line, with nothing between", () => {
    const manifest = manifestFile();
    const targetDir = installedFolder(RELEASES[UPGRADE_FROM_COUNT]);
    const logDir = mkdtempSync(join(tmpdir(), "orbit-install-log-"));
    const line = `This install is on ${RELEASES[UPGRADE_FROM_COUNT]}. Update to ${RELEASES[0]} first, then to ${TARGET}.`;
    // Both streams into one pipe, so the order they were written in is visible.
    const merged = failOnProcessDeadline(
      spawnSync("bash", ["-c", 'exec bash "$0" "$@" 2>&1', installScript, "--plain", "--update"], {
        cwd: targetDir,
        encoding: "utf8",
        env: { ...baseEnvironment(makeFakeBin(), logDir), ORBIT_RELEASE_MANIFEST: manifest, FAKE_DOCKER_VERSION: TARGET },
        ...processGuard(),
      }),
      { label: "update-path merged" },
    );
    expect(merged.status).not.toBe(0);
    const lines = merged.stdout.split("\n").filter(Boolean);
    const terminalAt = lines.findIndex((entry) => entry.startsWith(TERMINAL));
    expect(terminalAt).toBeGreaterThanOrEqual(0);
    expect(lines[terminalAt + 1]).toBe(`Orbit installer: ${line}`);
    expect(lines.filter((entry) => entry.startsWith("Orbit installer: "))).toHaveLength(1);
    expect(lines.at(-1)).toBe(`Orbit installer: ${line}`);
    expect(lines.filter((entry) => entry.startsWith("phase=") && / state=failed /.test(entry))).toHaveLength(1);
    expect(readOptional(join(logDir, "calls.log"))).not.toMatch(/^docker pull /mu);
    // On its own stderr: exactly that one line, no Docker detail before it.
    const separate = update(RELEASES[UPGRADE_FROM_COUNT]);
    expect(separate.stderr.trim()).toBe(`Orbit installer: ${line}`);
  });
});

describe("install.sh --update: write-test-manifest output (#1667)", () => {
  it("is accepted by the update path, so the acceptance update jobs do not hit the new refusal", () => {
    const manifest = join(mkdtempSync(join(tmpdir(), "orbit-test-manifest-")), "orbit-release-manifest.json");
    const written = spawnSync("bash", [new URL("./ci/write-test-manifest.sh", import.meta.url).pathname, manifest, imageRepository, `sha256:${digest}`], {
      encoding: "utf8",
    });
    expect(written.status, written.stderr).toBe(0);
    const { version } = JSON.parse(readFileSync(manifest, "utf8"));
    // The harness's installs report whichever version the placeholder manifest names.
    const result = runInstall(
      installedFolder(version),
      { ORBIT_RELEASE_MANIFEST: manifest, FAKE_DOCKER_VERSION: version },
      ["--plain", "--update"],
    );
    expectNotRefused(result);
  });
});

// A required upgrade stop (#2113): v0.3.8's own backup refuses every started
// deployment (#1838), so v0.3.8 is a blocked starting release. The writer
// leaves it out of updateFrom, with no older release in its place, and keeps it
// in releases: v0.3.11's manifest has updateFrom [v0.3.10, v0.3.9]. The
// installer judges by membership of updateFrom, not by a position in releases.
// Written from the specification alone (issue #2113's Decided, Scope and Done
// when sections), before the change.
//
// The stop for another too-old release (this file's choice; the issue says only
// "a correct update-to-X-first message"): the newest updateFrom release at most
// N releases newer than the installed one, where N counts every entry of
// releases (blocked ones too) down to the oldest updateFrom entry. That is the
// window the stop's own manifest allowed when it was cut, so the first hop is
// allowed and the second hop is in updateFrom. It reproduces #1667's stops when
// nothing is blocked.
describe("install.sh --update: a blocked starting release (#2113)", () => {
  const BLOCKED_TARGET = "v0.3.11";
  const BLOCKED_RELEASES = ["v0.3.10", "v0.3.9", "v0.3.8", "v0.3.7", "v0.3.6", "v0.3.5"];
  const BLOCKED_UPDATE_FROM = ["v0.3.10", "v0.3.9"];
  const blockedUpdate = (installed, manifestOptions = {}) =>
    update(installed, { version: BLOCKED_TARGET, releases: BLOCKED_RELEASES, updateFrom: BLOCKED_UPDATE_FROM, ...manifestOptions });

  function expectRefusedContaining(result, ...parts) {
    expect(result.status).not.toBe(0);
    expect(eventLines(result.stdout).filter((event) => event.startsWith(TERMINAL))).toHaveLength(1);
    const lines = orbitLines(result.stderr);
    expect(lines).toHaveLength(1);
    for (const part of parts) expect(lines[0]).toContain(part);
    expect(pulled(result)).toBe(false);
    expect(result.calls).not.toMatch(/^docker (compose (?!version)|run |volume rm )/mu);
  }

  it("refuses v0.3.8 to v0.3.11 before any pull, naming v0.3.10 and the command ORBIT_VERSION=v0.3.10 ./update.sh", () => {
    expectRefusedContaining(blockedUpdate("v0.3.8"), "v0.3.8", "v0.3.10", "ORBIT_VERSION=v0.3.10 ./update.sh");
  });

  it("allows v0.3.10 and v0.3.9, the releases updateFrom names", () => {
    for (const installed of BLOCKED_UPDATE_FROM) expectNotRefused(blockedUpdate(installed));
  });

  it("names v0.3.10 as the stop for v0.3.7, which v0.3.10's own window allowed", () => {
    // The position rule counts only updateFrom's two entries and names v0.3.9.
    expectRefusedContaining(blockedUpdate("v0.3.7"), "This install is on v0.3.7. Update to v0.3.10 first, then to v0.3.11.");
  });

  it("names v0.3.9, never the blocked v0.3.8, as the stop for v0.3.6", () => {
    // The position rule names releases[4 - 2], which is v0.3.8.
    expectRefusedContaining(blockedUpdate("v0.3.6"), "This install is on v0.3.6. Update to v0.3.9 first, then to v0.3.11.");
  });

  it("never names the blocked release as a stop for any refused version", () => {
    for (const installed of ["v0.3.7", "v0.3.6", "v0.3.5"]) {
      const lines = orbitLines(blockedUpdate(installed).stderr);
      expect(lines).toHaveLength(1);
      expect(lines[0]).not.toContain("v0.3.8");
    }
  });

  it("judges by membership when updateFrom is not a leading slice of releases: a blocked middle release", () => {
    // Were v0.3.9 the blocked one, v0.3.11's updateFrom would be [v0.3.10, v0.3.8].
    const options = { updateFrom: ["v0.3.10", "v0.3.8"] };
    expectNotRefused(blockedUpdate("v0.3.8", options));
    expectRefusedContaining(blockedUpdate("v0.3.9", options), "This install is on v0.3.9.", "v0.3.10");
  });

  it("keeps the downgrade refusal unchanged", () => {
    // A listed release newer than the manifest's version.
    expectRefused(
      blockedUpdate("v0.3.10", { version: "v0.3.9" }),
      "This install is on v0.3.10, which is newer than v0.3.9; the installer does not downgrade.",
    );
    // An unlisted newer release is still refused, naming it, before any pull.
    const unlisted = blockedUpdate("v0.3.12");
    expect(unlisted.status).not.toBe(0);
    expect(orbitLines(unlisted.stderr)).toHaveLength(1);
    expect(orbitLines(unlisted.stderr)[0]).toContain("v0.3.12");
    expect(pulled(unlisted)).toBe(false);
  });

  it("keeps the refusal of a version not in releases unchanged", () => {
    expectRefused(
      blockedUpdate("v1.0.0"),
      "This install is on v1.0.0, which is not a stable Orbit release this installer can update from.",
    );
  });
});

// The signed manifest carries each blocked release's stop (#2113 note 86732):
// `"blockedFrom": {"v0.3.8": "v0.3.10"},` on one line after releases. With the
// field present, the stop a refusal names comes from it for a blocked release,
// and a blocked release is never named as another's stop unless every
// candidate in that release's window is blocked; the field is never inferred
// from positions. A malformed map is an update-path abort. A manifest without
// the field keeps the behaviour above. Written from the specification alone
// (note 86732 and the issue's Scope), before the change.
describe("install.sh --update: the manifest's blockedFrom names the stop (#2113 note 86732)", () => {
  // v0.3.12's lists: v0.3.8 has left the updateFrom window but stays blocked.
  const V0312 = {
    version: "v0.3.12",
    releases: ["v0.3.11", "v0.3.10", "v0.3.9", "v0.3.8", "v0.3.7", "v0.3.6", "v0.3.5", "v0.3.4", "v0.3.3"],
    updateFrom: ["v0.3.11", "v0.3.10", "v0.3.9"],
    blockedFrom: { "v0.3.8": "v0.3.10" },
  };
  // v0.3.11's lists, as the branch's earlier cases have them.
  const V0311 = {
    version: "v0.3.11",
    releases: ["v0.3.10", "v0.3.9", "v0.3.8", "v0.3.7", "v0.3.6", "v0.3.5"],
    updateFrom: ["v0.3.10", "v0.3.9"],
    blockedFrom: { "v0.3.8": "v0.3.10" },
  };
  const refusalLine = (result) => {
    expect(result.status).not.toBe(0);
    expect(eventLines(result.stdout).filter((event) => event.startsWith(TERMINAL))).toHaveLength(1);
    const lines = orbitLines(result.stderr);
    expect(lines).toHaveLength(1);
    expect(pulled(result)).toBe(false);
    expect(result.calls).not.toMatch(/^docker (compose (?!version)|run |volume rm )/mu);
    return lines[0];
  };
  const stopNamed = (line) => /update to (v\d+\.\d+\.\d+) first/iu.exec(line)?.[1];

  it("tells v0.3.8 on v0.3.12's manifest to update to v0.3.10 first, with ORBIT_VERSION=v0.3.10 ./update.sh", () => {
    // The position rule names v0.3.11, whose own update refuses v0.3.8.
    const line = refusalLine(update("v0.3.8", V0312));
    expect(line).toContain("This install is on v0.3.8.");
    expect(line).toMatch(/update to v0\.3\.10 first/iu);
    expect(line).toContain("ORBIT_VERSION=v0.3.10 ./update.sh");
    expect(line).not.toContain("v0.3.11");
  });

  it("tells v0.3.5 on v0.3.12's manifest to go through v0.3.7, never the blocked v0.3.8", () => {
    // The position rule names releases[6 - 3], which is v0.3.8.
    expect(refusalLine(update("v0.3.5", V0312))).toBe(`Orbit installer: This install is on v0.3.5. Update to v0.3.7 first, ${NEXT_STOP}`);
  });

  // v0.3.14's lists: v0.3.10, v0.3.8's stop, has left the updateFrom window (#1990).
  const V0314 = {
    version: "v0.3.14",
    releases: ["v0.3.13", "v0.3.12", "v0.3.11", "v0.3.10", "v0.3.9", "v0.3.8", "v0.3.7", "v0.3.6"],
    updateFrom: ["v0.3.13", "v0.3.12", "v0.3.11"],
    blockedFrom: { "v0.3.8": "v0.3.10" },
  };

  it("does not promise v0.3.14 straight after v0.3.10, which v0.3.14's updateFrom no longer holds: the next run names the next stop (#1990)", () => {
    const line = refusalLine(update("v0.3.8", V0314));
    expect(line).toBe(
      `Orbit installer: This install is on v0.3.8. It cannot update straight to v0.3.14: update to v0.3.10 first with ORBIT_VERSION=v0.3.10 ./update.sh from this folder, ${NEXT_STOP}`,
    );
    expect(line).not.toContain("then to v0.3.14");
  });

  it("the same for a release too far back for any updateFrom release (#1990)", () => {
    expect(refusalLine(update("v0.3.7", V0314))).toBe(`Orbit installer: This install is on v0.3.7. Update to v0.3.10 first, ${NEXT_STOP}`);
  });

  it("keeps \"then to <target>\" for a stop inside the window, named by blockedFrom or by position (#1990, control)", () => {
    expect(refusalLine(update("v0.3.8", V0312))).toBe(
      "Orbit installer: This install is on v0.3.8. It cannot update straight to v0.3.12: update to v0.3.10 first with ORBIT_VERSION=v0.3.10 ./update.sh from this folder, then to v0.3.12.",
    );
    expect(refusalLine(update("v0.3.10", V0314))).toBe("Orbit installer: This install is on v0.3.10. Update to v0.3.13 first, then to v0.3.14.");
  });

  it("still allows v0.3.12's updateFrom releases", () => {
    for (const installed of V0312.updateFrom) expectNotRefused(update(installed, V0312));
  });

  it("names a blocked release in the window when every candidate is blocked, and that release's own stop continues the chain", () => {
    const allBlocked = { ...V0312, blockedFrom: { "v0.3.8": "v0.3.10", "v0.3.7": "v0.3.10", "v0.3.6": "v0.3.9" } };
    const first = refusalLine(update("v0.3.5", allBlocked));
    const stop = stopNamed(first);
    expect(["v0.3.8", "v0.3.7", "v0.3.6"], first).toContain(stop);
    // From that stop, the refusal names its blockedFrom stop and the command.
    const next = refusalLine(update(stop, allBlocked));
    const onward = allBlocked.blockedFrom[stop];
    expect(next).toContain(`This install is on ${stop}.`);
    expect(next).toMatch(new RegExp(`update to ${onward.replaceAll(".", "\\.")} first`, "iu"));
    expect(next).toContain(`ORBIT_VERSION=${onward} ./update.sh`);
  });

  it("gives v0.3.11's manifest the same answers with the field as without it", () => {
    for (const installed of ["v0.3.10", "v0.3.9", "v0.3.8", "v0.3.7", "v0.3.6", "v0.3.5"]) {
      const without = update(installed, { ...V0311, blockedFrom: undefined });
      const withField = update(installed, V0311);
      expect(withField.status, installed).toBe(without.status);
      expect(orbitLines(withField.stderr), installed).toEqual(orbitLines(without.stderr));
      expect(pulled(withField), installed).toBe(pulled(without));
    }
  });

  it("takes the stop from the field, never from positions: v0.3.11's manifest naming v0.3.9 for v0.3.8", () => {
    const line = refusalLine(update("v0.3.8", { ...V0311, blockedFrom: { "v0.3.8": "v0.3.9" } }));
    expect(line).toMatch(/update to v0\.3\.9 first/iu);
    expect(line).toContain("ORBIT_VERSION=v0.3.9 ./update.sh");
    expect(line).not.toContain("v0.3.10");
  });

  it.each([
    ["a key that is not vX.Y.Z", { latest: "v0.3.10" }],
    ["a value that is not vX.Y.Z", { "v0.3.8": "main" }],
    ["a key not in releases", { "v0.3.4": "v0.3.6" }],
    ["a value not in releases", { "v0.3.8": "v0.3.13" }],
    ["a value older than its key", { "v0.3.8": "v0.3.7" }],
    ["a value equal to its key", { "v0.3.8": "v0.3.8" }],
    ["a value that is itself a key", { "v0.3.7": "v0.3.8", "v0.3.8": "v0.3.10" }],
    ["a key in updateFrom", { "v0.3.9": "v0.3.10" }],
    ["a list, not a map", '["v0.3.8", "v0.3.10"]'],
    ["a string, not a map", '"v0.3.10"'],
  ])("fails closed with an update-path abort, before any pull, on a blockedFrom with %s", (_name, blockedFrom) => {
    // v0.3.10 is in updateFrom, so only the malformed map can refuse it.
    refusalLine(update("v0.3.10", { ...V0311, blockedFrom }));
  });

  it("accepts an empty blockedFrom for a release updateFrom names", () => {
    expectNotRefused(update("v0.3.5", { blockedFrom: {} }));
  });
});

// Preview installs (#1678, owner decision 58a): with ORBIT_CHANNEL=preview and a
// verified manifest whose channel is "preview", an update is allowed from any
// earlier recorded version and never to an older one. Every other case keeps
// the stable rule above. Written from the specification alone.
describe("install.sh --update: preview installs update from any earlier version (#1678)", () => {
  const PREVIEW = { ORBIT_CHANNEL: "preview" };
  const previewUpdate = (installed, manifestOptions = {}) => update(installed, { channel: "preview", ...manifestOptions }, PREVIEW);

  it("allows an install 5 releases back, which is not in updateFrom", () => {
    expect(RELEASES.slice(0, UPGRADE_FROM_COUNT)).not.toContain(RELEASES[4]);
    expectNotRefused(previewUpdate(RELEASES[4]));
  });

  it("allows an installed version absent from releases entirely (a preview train never tagged), v0.3.7 to v0.4.0", () => {
    expectNotRefused(previewUpdate("v0.3.7", { version: "v0.4.0" }));
  });

  it("allows a manifest with no updateFrom", () => {
    expectNotRefused(previewUpdate("v0.3.5", { omit: ["updateFrom"] }));
  });

  it("allows the same version", () => {
    expectNotRefused(previewUpdate(TARGET));
  });

  it("refuses a target older than the installed version with the downgrade line, before any pull", () => {
    const result = previewUpdate("v0.3.7");
    expect(result.status).not.toBe(0);
    expect(eventLines(result.stdout).filter((event) => event.startsWith(TERMINAL))).toHaveLength(1);
    expect(orbitLines(result.stderr)).toHaveLength(1);
    expect(orbitLines(result.stderr)[0]).toBe("Orbit installer: This install is on v0.3.7, which is newer than v0.3.6; the installer does not downgrade.");
    expect(orbitLines(result.stderr)[0]).toContain("v0.3.7");
    expect(pulled(result)).toBe(false);
  });

  it("refuses a missing installed version with the same line as the stable rule", () => {
    expectRefused(previewUpdate(null), NO_VERSION_LINE);
  });

  it.each([
    ["empty", ""],
    ["without the v", "0.3.5"],
    ["short", "v0.3"],
    ["a prerelease suffix", "v0.3.5-rc1"],
    ["a channel word", "latest"],
    ["a leading zero", "v0.03.5"],
  ])("refuses an installed version that is %s with the same line", (_name, installed) => {
    expectRefused(previewUpdate(installed), NO_VERSION_LINE);
  });

  it.each([["latest"], ["v0.4"], ["0.4.0"], ["v0.4.0-rc1"], [""]])(
    "refuses a manifest version %j that is not vX.Y.Z as an update-path abort, before any pull",
    (version) => {
      const manifest = manifestFile({ version, channel: "preview" });
      const result = runInstall(installedFolder("v0.3.5"), { ...PREVIEW, ORBIT_RELEASE_MANIFEST: manifest, FAKE_DOCKER_VERSION: TARGET }, ["--plain", "--update"]);
      expect(result.status).not.toBe(0);
      expect(eventLines(result.stdout).filter((event) => event.startsWith(TERMINAL))).toHaveLength(1);
      expect(pulled(result)).toBe(false);
    },
  );

  it("keeps the stable rule when the manifest's channel is latest, even with ORBIT_CHANNEL=preview", () => {
    const installed = RELEASES[UPGRADE_FROM_COUNT];
    expectRefused(
      update(installed, { channel: "latest" }, PREVIEW),
      `This install is on ${installed}. Update to ${RELEASES[0]} first, then to ${TARGET}.`,
    );
  });

  it("keeps the stable rule when the manifest's channel is preview but ORBIT_CHANNEL is unset", () => {
    const installed = RELEASES[UPGRADE_FROM_COUNT];
    expectRefused(
      update(installed, { channel: "preview" }),
      `This install is on ${installed}. Update to ${RELEASES[0]} first, then to ${TARGET}.`,
    );
  });
});
