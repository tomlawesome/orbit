import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";

import { UPGRADE_CELLS } from "./ci/upgrade-cell-key.mjs";
import { FAST_GATES, realLookups, renderReport, runReadiness } from "./release-readiness.mjs";

/*
 * Specification: ai/orbit#1996. At promotion, a package update inside a pinned
 * image tag that has not moved, with no named exception, is a warning and not a
 * failure. Everything else the pin check reports still fails the check, and
 * `check --packages` alone keeps exiting 1 on such an update.
 *
 * The issue leaves the mechanism to the builder (a flag, or a distinct exit
 * code, and so the shape the lookup hands the readiness check). So nothing
 * here invents that shape. Each test runs the REAL `sidecarPinsCurrent` lookup
 * from realLookups(), which starts a `scripts/sidecar-pins.mjs` in a temporary
 * repository. That script is a stub that calls the real `runSidecarPins` with
 * docker and registry readers faked from a scenario file, forwarding whatever
 * arguments the lookup passed and the exit status it got back. The result goes
 * through the real runReadiness and renderReport. No test reaches the network
 * or Docker.
 *
 * `sidecar-pins` is in PREVIEW_CHECKS only today; MAIN_CHECKS does not run it.
 * The issue says "both --target preview and --target main", so the main-target
 * tests hold the report to the spec wherever the check runs on main (see the
 * note in the commit message).
 */

const REAL_SIDECAR_PINS = pathToFileURL(
  join(dirname(fileURLToPath(import.meta.url)), "sidecar-pins.mjs"),
).href;

const root = mkdtempSync(join(tmpdir(), "release-readiness-package-warn-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const LIVE_DATE = "2099-12-31";
const TODAY = "2026-11-27";
const NOW = "2026-11-27T12:00:00Z";

const POSTGRES_TAG = "postgres:18-alpine";
const NODE_TAG = "node:24-alpine";
const TIKA_TAG = "apache/tika:3.2.3-full";

const SHA = (character) => `sha256:${character.repeat(64)}`;
const IMAGES = {
  [POSTGRES_TAG]: { digest: SHA("1"), index: SHA("2"), location: "docker-compose.yml" },
  [NODE_TAG]: { digest: SHA("3"), index: SHA("4"), location: "tests/oidc/Dockerfile" },
  [TIKA_TAG]: { digest: SHA("7"), index: SHA("b"), location: "tika/Dockerfile" },
};
const BASE_DIGEST = SHA("5");
const BASE_INDEX = SHA("6");

const APK = (...lines) => ({
  manager: "apk",
  output: [...lines, "OK: 12 MiB in 40 packages"].join("\n"),
});
const LIBXML2_LINE = "(1/1) Upgrading libxml2 (2.13.9-r2 -> 2.13.9-r3)";
const OPENSSL_LINE = "(1/1) Upgrading openssl (3.5.1-r0 -> 3.5.2-r0)";
const MUSL_LINE = "(1/1) Upgrading musl (1.2.5-r9 -> 1.2.5-r10)";

function exception(overrides = {}) {
  return {
    kind: "stale-package",
    image: POSTGRES_TAG,
    package: "musl",
    installedVersion: "1.2.5-r9",
    availableVersion: "1.2.5-r10",
    owner: "Orbit maintainers",
    rationale: "Upstream has not rebuilt the image yet.",
    expiresOn: "2098-01-02",
    trackingIssue: 7777,
    ...overrides,
  };
}

function pinEntry(fields) {
  return {
    platform: "linux/amd64",
    license: "MIT",
    updateOwner: "Orbit maintainers",
    resolvedOn: "2026-11-01",
    reviewBy: LIVE_DATE,
    ...fields,
  };
}

function image(tag, name, source, registry) {
  const { digest, index, location } = IMAGES[tag];
  return pinEntry({
    name,
    tag,
    reference: `${tag}@${digest}`,
    indexDigest: index,
    locations: [location],
    source,
    registry,
    licenseSource: `${source}/blob/main/LICENSE`,
  });
}

function policy(exceptions) {
  return {
    schemaVersion: 1,
    scanner: {
      name: "Trivy",
      version: "0.72.0",
      image: `aquasec/trivy@sha256:${"a".repeat(64)}`,
      license: "Apache-2.0",
      source: "https://github.com/aquasecurity/trivy/releases/tag/v0.72.0",
      updateOwner: "Orbit maintainers",
      reviewBy: LIVE_DATE,
    },
    attestationActions: [
      {
        name: "actions/attest",
        version: "v4.2.2",
        commit: "c".repeat(40),
        license: "MIT",
        source: "https://github.com/actions/attest/releases/tag/v4.2.2",
        updateOwner: "Orbit maintainers",
        reviewBy: LIVE_DATE,
      },
    ],
    thresholds: {
      sourceVulnerabilities: ["HIGH", "CRITICAL"],
      sourceSecrets: ["UNKNOWN", "LOW", "MEDIUM", "HIGH", "CRITICAL"],
      imageVulnerabilities: ["HIGH", "CRITICAL"],
    },
    exceptions,
    containerImages: [
      pinEntry({
        name: "Orbit base image",
        tag: "ghcr.io/tomlawesome/orbit-base-image:latest",
        reference: `ghcr.io/tomlawesome/orbit-base-image:latest@${BASE_DIGEST}`,
        indexDigest: BASE_INDEX,
        locations: ["Dockerfile"],
        source: "https://gitlab.tomlawson.io/ai/orbit-base-image",
        registry: "https://github.com/tomlawesome/orbit/pkgs/container/orbit-base-image",
        licenseSource: "https://github.com/nodejs/node/blob/main/LICENSE",
      }),
      image(POSTGRES_TAG, "PostgreSQL database", "https://github.com/docker-library/postgres", "https://hub.docker.com/_/postgres"),
      image(NODE_TAG, "Node.js build and runtime", "https://github.com/nodejs/docker-node", "https://hub.docker.com/_/node"),
      image(TIKA_TAG, "Apache Tika", "https://github.com/apache/tika-docker", "https://hub.docker.com/r/apache/tika"),
    ],
    mutableImageReferences: [],
  };
}

// The stub that stands in for scripts/sidecar-pins.mjs inside the temp repo.
const STUB = `
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runSidecarPins } from ${JSON.stringify(REAL_SIDECAR_PINS)};

const repoDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const scenario = JSON.parse(readFileSync(join(repoDir, "scenario.json"), "utf8"));
const tagOf = (reference) => reference.slice(0, reference.lastIndexOf("@"));
try {
  process.exitCode = await runSidecarPins(process.argv.slice(2), {
    repoDir,
    today: scenario.today,
    now: new Date(scenario.now),
    resolveTag: async (tag) => {
      const entry = scenario.tags[tag];
      if (entry.unreachable) throw new Error("the fake registry is down");
      return entry;
    },
    simulatePackages: async (reference) => {
      const entry = scenario.packages[tagOf(reference)];
      if (entry.unreachable) throw new Error("the fake docker is down");
      return entry;
    },
    listTags: async (repository) => scenario.releases[repository] ?? [],
    tagPublishedAt: async (repository, tag) => scenario.published[repository + ":" + tag] ?? "",
  });
} catch (error) {
  process.stderr.write("stub: " + (error instanceof Error ? error.message : String(error)) + "\\n");
  process.exitCode = 2;
}
`;

let counter = 0;

/**
 * A temp repository holding an aligned policy and the stub. Options:
 *   exceptions        the policy's exceptions
 *   packages          tag -> { manager, output } | { unreachable: true } (default: current)
 *   tags              tag -> a resolution, or { unreachable: true } (default: the pinned digests)
 *   drift             a tag whose file pins a different digest
 *   releases          repository -> tag list (default: only the pinned tag)
 *   published         "repository:tag" -> ISO build time
 *   rawPolicy         text written as the policy instead of the valid document
 */
function makeRepo(options = {}) {
  const dir = join(root, `repo-${counter++}`);
  mkdirSync(join(dir, "scripts"), { recursive: true });
  mkdirSync(join(dir, ".github"), { recursive: true });
  const document = policy(options.exceptions ?? []);
  writeFileSync(
    join(dir, ".github", "supply-chain-policy.json"),
    options.rawPolicy ?? `${JSON.stringify(document, null, 2)}\n`,
  );
  writeFileSync(join(dir, "Dockerfile"), `FROM ghcr.io/tomlawesome/orbit-base-image:latest@${BASE_DIGEST} AS base\n`);
  for (const [tag, { digest, location }] of Object.entries(IMAGES)) {
    mkdirSync(dirname(join(dir, location)), { recursive: true });
    const pinned = options.drift === tag ? SHA("e") : digest;
    writeFileSync(join(dir, location), `image: ${tag}@${pinned}\n`);
  }
  const tags = {};
  const packages = {};
  for (const [tag, { digest, index }] of Object.entries(IMAGES)) {
    tags[tag] = options.tags?.[tag] ?? { indexDigest: index, platformDigest: digest };
    packages[tag] = options.packages?.[tag] ?? APK();
  }
  writeFileSync(
    join(dir, "scenario.json"),
    JSON.stringify({
      today: TODAY,
      now: NOW,
      tags,
      packages,
      releases: { "apache/tika": ["3.2.3-full"], ...options.releases },
      published: options.published ?? {},
    }),
  );
  writeFileSync(join(dir, "scripts", "sidecar-pins.mjs"), STUB);

  // What the other readiness checks read from the repository.
  mkdirSync(join(dir, "src", "release-notes"), { recursive: true });
  writeFileSync(
    join(dir, "CHANGELOG.md"),
    ["# Changelog", "", "## Unreleased", "", "## [0.3.9] - 2026-11-16", "", "### Added", "", "- A thing (#1).", "", "## [0.3.8] - 2026-11-10", "", "- Older.", ""].join("\n"),
  );
  writeFileSync(
    join(dir, "src", "release-notes", "index.ts"),
    [
      'import { notes as v0_3_8 } from "./v0.3.8";',
      'import { notes as v0_3_9 } from "./v0.3.9";',
      "export const releaseNotes: ReleaseNotes[] = [v0_3_8, v0_3_9];",
      "",
    ].join("\n"),
  );
  writeFileSync(join(dir, "src", "release-notes", "v0.3.9.ts"), 'export const notes = { version: "v0.3.9" };\n');
  return dir;
}

const GUIDE_STEPS = ["acceptance", "roadmap", "notes-review", "owner-approval", "promote-stable", "countersign"];

/** Every lookup but the sidecar one is a passing stub; the sidecar one is the real lookup. */
function readinessWith(dir, target) {
  const real = realLookups({ repoDir: dir, target, remote: "origin" });
  const lookups = {
    version: async () => "v0.3.9",
    tagExists: async () => false,
    containsTarget: async () => true,
    baseImageCurrent: async () => true,
    sidecarPinsCurrent: real.sidecarPinsCurrent,
    upgradeMatrix: async () => ({
      updateFrom: ["v0.3.7", "v0.3.6", "v0.3.5"],
      newestStable: ["v0.3.7", "v0.3.6", "v0.3.5"],
    }),
    variableSet: async () => true,
    // The slow-gates lookup's shape since #1953 (ADR-0050): one pipeline on
    // the source tree that ran both kinds, nothing rejected or unread.
    slowGates: async () => {
      const pipeline = { id: 500, url: "https://gitlab.example.test/ai/orbit/-/pipelines/500", sha: "0".repeat(40) };
      // #2128: the fast gate is fast_coverage (the chunks run in a child pipeline).
      const jobs = ["screens_chromium", "smoke", ...FAST_GATES].map((job) => ({ job, status: "success" }));
      return { browser: { pipeline, match: "exact", unreachable: [], jobs }, fast: { pipeline, jobs }, rejected: null, unread: null };
    },
    releaseRecord: async () => ({ exists: true, signed: true, guideCommit: "abc123", steps: [...GUIDE_STEPS] }),
    guideCommit: async () => "abc123",
    guideSteps: async () => [...GUIDE_STEPS],
    mainTreeEqualsPreview: async () => true,
    ghcrImage: async () => ({ shaTag: true, previewTag: true, handoff: true }),
    evidenceAgeDays: async () => 2,
    upgradeProof: async () => ({ cells: UPGRADE_CELLS.map(({ name }) => ({ name, ok: true, reason: "" })) }), // #2152
  };
  return runReadiness({ target, repoDir: dir, lookups });
}

const byId = (report, id) => report.results.find((result) => result.id === id);

/** Run the stub the way the scheduled job or a person does: `check --packages`, alone. */
function checkAlone(dir, extraArgs = []) {
  const result = spawnSync(process.execPath, [join(dir, "scripts", "sidecar-pins.mjs"), "check", "--packages", ...extraArgs], {
    cwd: dir,
    encoding: "utf8",
  });
  return { status: result.status, text: `${result.stdout}\n${result.stderr}` };
}

// The realLookups constructor reads a commit id from the environment, so no git repository is needed.
const savedSha = {};
beforeEach(() => {
  for (const name of ["CI_COMMIT_SHA", "CI_MERGE_REQUEST_SOURCE_BRANCH_SHA"]) {
    savedSha[name] = process.env[name];
    delete process.env[name];
  }
  process.env.CI_COMMIT_SHA = "0".repeat(40);
});
afterEach(() => {
  for (const name of Object.keys(savedSha)) {
    if (savedSha[name] === undefined) delete process.env[name];
    else process.env[name] = savedSha[name];
  }
});

const UNEXCEPTED_UPDATES = {
  packages: {
    [POSTGRES_TAG]: APK(LIBXML2_LINE),
    [NODE_TAG]: APK(OPENSSL_LINE),
  },
};

// ---------------------------------------------------------------------------

describe("check --packages alone keeps exiting 1 on an unexcepted package update (#1996 point 3)", () => {
  it("exits 1 and names the package, both versions and the image", () => {
    const { status, text } = checkAlone(makeRepo(UNEXCEPTED_UPDATES));
    expect(status).toBe(1);
    for (const needle of [POSTGRES_TAG, "libxml2", "2.13.9-r2", "2.13.9-r3", NODE_TAG, "openssl", "3.5.1-r0", "3.5.2-r0"]) {
      expect(text).toContain(needle);
    }
  });

  it("still writes the report file the scheduled job turns into its issue", () => {
    const dir = makeRepo(UNEXCEPTED_UPDATES);
    const reportPath = join(dir, "sidecar-pins-report.md");
    const { status } = checkAlone(dir, ["--report", reportPath]);
    expect(status).toBe(1);
    const report = readFileSync(reportPath, "utf8");
    expect(report).toContain("libxml2");
    expect(report).toContain("openssl");
    expect(report).toContain("stale-package");
  });

  it("exits 0 when every update has a named exception, and 2 when an image cannot be queried", () => {
    const covered = makeRepo({
      exceptions: [exception({ package: "libxml2", installedVersion: "2.13.9-r2", availableVersion: "2.13.9-r3" })],
      packages: { [POSTGRES_TAG]: APK(LIBXML2_LINE) },
    });
    expect(checkAlone(covered).status).toBe(0);
    const blind = makeRepo({ packages: { [NODE_TAG]: { unreachable: true } } });
    expect(checkAlone(blind).status).toBe(2);
  });
});

describe("readiness: an unexcepted package update in an unmoved tag passes with a warning (#1996 points 1 and 4)", () => {
  it("preview: the sidecar-pins check is ok, and names each package, versions, image and the scheduled freshness check", async () => {
    const report = await readinessWith(makeRepo(UNEXCEPTED_UPDATES), "preview");
    const result = byId(report, "sidecar-pins");
    expect(result, "sidecar-pins present on preview").toBeDefined();
    expect(result.ok).toBe(true);
    for (const needle of [POSTGRES_TAG, "libxml2", "2.13.9-r2", "2.13.9-r3", NODE_TAG, "openssl", "3.5.1-r0", "3.5.2-r0"]) {
      expect(result.message).toContain(needle);
    }
    expect(result.message).toMatch(/warn/iu);
    expect(result.message).toMatch(/scheduled/iu);
    expect(result.message).toMatch(/freshness/iu);
    expect(result.message).toMatch(/exception/iu);
    expect(report.results.filter((entry) => !entry.ok)).toEqual([]);
    expect(report.ok).toBe(true);
  });

  it("preview: the printed line is `ok   sidecar-pins: ...` and the summary says there are warnings", async () => {
    const report = await readinessWith(makeRepo(UNEXCEPTED_UPDATES), "preview");
    const text = renderReport(report);
    expect(text).toMatch(/^ *ok {3}sidecar-pins: .*libxml2/mu);
    expect(text).not.toMatch(/^ *FAIL/mu);
    const summary = text.trim().split("\n").at(-1);
    expect(summary).toMatch(/^Ready/u);
    expect(summary).toMatch(/warning/iu);
  });

  it("preview: one unexcepted update beside a covered one still warns, naming the unexcepted one", async () => {
    const dir = makeRepo({
      exceptions: [exception()],
      packages: { [POSTGRES_TAG]: { manager: "apk", output: [MUSL_LINE.replace("(1/1)", "(1/2)"), LIBXML2_LINE.replace("(1/1)", "(2/2)"), "OK: 12 MiB in 40 packages"].join("\n") } },
    });
    const report = await readinessWith(dir, "preview");
    const result = byId(report, "sidecar-pins");
    expect(result.ok).toBe(true);
    expect(result.message).toContain("libxml2");
    expect(result.message).toMatch(/warn/iu);
  });

  it("preview: when every update has an exception there is nothing to warn about", async () => {
    const dir = makeRepo({
      exceptions: [exception({ package: "libxml2", installedVersion: "2.13.9-r2", availableVersion: "2.13.9-r3" })],
      packages: { [POSTGRES_TAG]: APK(LIBXML2_LINE) },
    });
    const report = await readinessWith(dir, "preview");
    const result = byId(report, "sidecar-pins");
    expect(result.ok).toBe(true);
    expect(result.message).not.toMatch(/warn/iu);
    expect(report.ok).toBe(true);
  });

  it("main: the report stays ready, and where sidecar-pins runs on main it passes with the same warning", async () => {
    const report = await readinessWith(makeRepo(UNEXCEPTED_UPDATES), "main");
    expect(report.results.filter((entry) => !entry.ok)).toEqual([]);
    expect(report.ok).toBe(true);
    const result = byId(report, "sidecar-pins");
    const detail = result
      ? { ok: result.ok, namesPackage: result.message.includes("libxml2"), warns: /warn/iu.test(result.message) }
      : { ok: true, namesPackage: true, warns: true };
    expect(detail).toEqual({ ok: true, namesPackage: true, warns: true });
  });
});

describe("readiness: everything else the pin check reports still fails it (#1996 point 2)", () => {
  // Each scenario also carries an unexcepted package update, so a warning can never mask the failure.
  const withUpdate = { [POSTGRES_TAG]: APK(LIBXML2_LINE) };

  const cases = [
    [
      "a moved tag",
      {
        packages: withUpdate,
        tags: { [POSTGRES_TAG]: { indexDigest: SHA("8"), platformDigest: SHA("9") } },
      },
    ],
    [
      "a tag whose index moved under the same manifest",
      { packages: withUpdate, tags: { [POSTGRES_TAG]: { indexDigest: SHA("8"), platformDigest: IMAGES[POSTGRES_TAG].digest } } },
    ],
    [
      "a pin that names the index",
      { packages: withUpdate, tags: { [POSTGRES_TAG]: { indexDigest: IMAGES[POSTGRES_TAG].digest, platformDigest: SHA("9") } } },
    ],
    ["a pin whose file holds a different digest (drift)", { packages: withUpdate, drift: NODE_TAG }],
    [
      "a newer upstream release at least 3 days old",
      {
        packages: withUpdate,
        releases: { "apache/tika": ["3.2.3-full", "3.2.4-full"] },
        published: { "apache/tika:3.2.4-full": "2026-11-01T00:00:00Z" },
      },
    ],
    [
      "an expired exception",
      {
        packages: withUpdate,
        exceptions: [exception({ package: "libxml2", installedVersion: "2.13.9-r2", availableVersion: "2.13.9-r3", expiresOn: "2026-11-26" })],
      },
    ],
    ["a malformed policy", { rawPolicy: '{"schemaVersion": 1, "exceptions": "not a list"' }],
    ["a policy that fails validation", { rawPolicy: `${JSON.stringify({ schemaVersion: 99 })}\n` }],
    ["a package check that could not see one image (exit 2 beside a package update)", { packages: { ...withUpdate, [NODE_TAG]: { unreachable: true } } }],
    ["a tag that could not be resolved (exit 2 beside a package update)", { packages: withUpdate, tags: { [TIKA_TAG]: { unreachable: true } } }],
    ["an image with no package manager (beside a package update)", { packages: { ...withUpdate, [NODE_TAG]: { manager: "none", output: "" } } }],
    ["an upgrade line that cannot be read (no package or versions to name)", { packages: { [POSTGRES_TAG]: APK("(1/1) Upgrading ??? no versions here") } }],
  ];

  for (const [name, options] of cases) {
    it(`preview: ${name} fails sidecar-pins`, async () => {
      const report = await readinessWith(makeRepo(options), "preview");
      const result = byId(report, "sidecar-pins");
      expect(result, "sidecar-pins present").toBeDefined();
      expect(result.ok).toBe(false);
      expect(result.message.trim().length).toBeGreaterThan(0);
      expect(report.ok).toBe(false);
      expect(renderReport(report)).toMatch(/^ *FAIL sidecar-pins:/mu);
    });
  }

  it("preview: a failure beside a warning still reports the failure, not Ready", async () => {
    const dir = makeRepo({ packages: UNEXCEPTED_UPDATES.packages, tags: { [TIKA_TAG]: { indexDigest: SHA("8"), platformDigest: SHA("9") } } });
    const text = renderReport(await readinessWith(dir, "preview"));
    expect(text).toMatch(/^Not ready/mu);
    expect(text).not.toMatch(/^Ready/mu);
  });
});

describe("readiness: a tag nobody checked cannot sit beside the warning (#1996 point 2, review gap)", () => {
  // The real reader hands back no linux/amd64 entry (platformDigest null) for a
  // single-architecture image: checkTag reports `no-platform-entry`, so nobody
  // looked at whether the tag moved.
  const noPlatformEntry = { indexDigest: null, platformDigest: null };
  const withUpdate = { [POSTGRES_TAG]: APK(LIBXML2_LINE) };

  const cases = [
    ["in another image than the update", { packages: withUpdate, tags: { [NODE_TAG]: noPlatformEntry } }],
    ["in the same image as the update", { packages: withUpdate, tags: { [POSTGRES_TAG]: noPlatformEntry } }],
    ["beside updates in two images", { packages: UNEXCEPTED_UPDATES.packages, tags: { [TIKA_TAG]: noPlatformEntry } }],
  ];

  for (const [name, options] of cases) {
    it(`preview: a tag with no linux/amd64 entry ${name} fails sidecar-pins`, async () => {
      const report = await readinessWith(makeRepo(options), "preview");
      const result = byId(report, "sidecar-pins");
      expect(result, "sidecar-pins present").toBeDefined();
      expect(result.ok).toBe(false);
      expect(result.warning).not.toBe(true);
      expect(report.ok).toBe(false);
      expect(renderReport(report)).toMatch(/^ *FAIL sidecar-pins:/mu);
    });

    it(`check --packages --warn-package-updates does not exit 3 for a tag with no linux/amd64 entry ${name}`, () => {
      const { status } = checkAlone(makeRepo(options), ["--warn-package-updates"]);
      expect(status).not.toBe(3);
    });
  }
});

describe("readiness: exit 3 with a bad findings line fails the check (#1996 point 2, review gap)", () => {
  const MARKER = "sidecar-pins-package-updates: ";
  const goodEntry = { image: POSTGRES_TAG, package: "libxml2", installedVersion: "2.13.9-r2", availableVersion: "2.13.9-r3" };
  const without = (key) => {
    const copy = { ...goodEntry };
    delete copy[key];
    return copy;
  };

  /** A repository whose sidecar-pins.mjs prints `stdout` and exits 3. */
  function repoPrinting(stdout) {
    const dir = makeRepo();
    writeFileSync(
      join(dir, "scripts", "sidecar-pins.mjs"),
      `process.stdout.write(${JSON.stringify(stdout)});\nprocess.exitCode = 3;\n`,
    );
    return dir;
  }

  const cases = [
    ["a missing findings line", "sidecar pins: WARNING: something\n"],
    ["no output at all", ""],
    ["truncated JSON", `${MARKER}[{"image":"${POSTGRES_TAG}","package":"libxml2","installedVers\n`],
    ["an empty marker payload", `${MARKER}\n`],
    ["a JSON object, not an array", `${MARKER}${JSON.stringify(goodEntry)}\n`],
    ["a JSON string", `${MARKER}"libxml2"\n`],
    ["an empty array", `${MARKER}[]\n`],
    ["an entry missing the package", `${MARKER}${JSON.stringify([without("package")])}\n`],
    ["an entry missing the versions", `${MARKER}${JSON.stringify([without("installedVersion"), without("availableVersion")])}\n`],
    ["an entry missing the image", `${MARKER}${JSON.stringify([without("image")])}\n`],
    ["a good entry beside a bad one", `${MARKER}${JSON.stringify([goodEntry, without("availableVersion")])}\n`],
    ["an entry that is not an object", `${MARKER}${JSON.stringify([goodEntry, "libxml2"])}\n`],
    ["an entry with an empty package name", `${MARKER}${JSON.stringify([{ ...goodEntry, package: "" }])}\n`],
    ["the marker not at the start of its line", `noise ${MARKER}${JSON.stringify([goodEntry])}\n`],
  ];

  for (const [name, stdout] of cases) {
    it(`preview: exit 3 with ${name} fails sidecar-pins`, async () => {
      const report = await readinessWith(repoPrinting(stdout), "preview");
      const result = byId(report, "sidecar-pins");
      expect(result, "sidecar-pins present").toBeDefined();
      expect(result.ok).toBe(false);
      expect(result.warning).not.toBe(true);
      expect(report.ok).toBe(false);
      expect(renderReport(report)).toMatch(/^ *FAIL sidecar-pins:/mu);
    });
  }

  it("preview: exit 3 with a well-formed findings line is the one case that passes with a warning", async () => {
    const report = await readinessWith(repoPrinting(`${MARKER}${JSON.stringify([goodEntry])}\n`), "preview");
    const result = byId(report, "sidecar-pins");
    expect(result.ok).toBe(true);
    expect(result.message).toContain("libxml2");
  });
});
