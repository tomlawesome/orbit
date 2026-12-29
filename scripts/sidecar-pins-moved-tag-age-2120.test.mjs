// Tests for the minimum release age rule on axis 1, the moved-tag check
// (#2120): a pinned tag whose linux/amd64 manifest was rebuilt less than 3
// days ago is `cooling`, not `moved`, the same rule axis 3 follows (#1997).
//
// Interface assumption: the build time of the manifest the tag now resolves to
// is read with the injected `tagPublishedAt(repository, tag)`, called with the
// pinned tag ("ollama/ollama", "0.33.3"), exactly as axis 3 reads the build time
// of a newer release. The cooling result is `axes.tag` with status "cooling"
// and an ISO `requiredFrom`, like axis 3's.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import * as sidecarPins from "./sidecar-pins.mjs";

const { checkPins, renderReport, runSidecarPins } = sidecarPins;

const LIVE_DATE = "2099-12-31";
const TODAY = "2026-12-15";
const HOUR = 60 * 60 * 1000;
const AGE_MS = 72 * HOUR;
const NOW = new Date("2026-12-15T12:00:00.000Z");

const PINNED_DIGEST = `sha256:${"7".repeat(64)}`;
const PINNED_INDEX = `sha256:${"e".repeat(64)}`;
const NEW_DIGEST = `sha256:${"8".repeat(64)}`;
const NEW_INDEX = `sha256:${"9".repeat(64)}`;
const BASE_DIGEST = `sha256:${"5".repeat(64)}`;
const BASE_INDEX = `sha256:${"6".repeat(64)}`;

const scratchDirs = [];
afterEach(() => {
  while (scratchDirs.length > 0) {
    rmSync(scratchDirs.pop(), { recursive: true, force: true });
  }
});

function scratchDir() {
  const dir = mkdtempSync(join(tmpdir(), "orbit-sidecar-pins-moved-age-"));
  scratchDirs.push(dir);
  return dir;
}

function baseImageEntry() {
  return {
    name: "Orbit base image",
    tag: "ghcr.io/tomlawesome/orbit-base-image:latest",
    reference: `ghcr.io/tomlawesome/orbit-base-image:latest@${BASE_DIGEST}`,
    indexDigest: BASE_INDEX,
    platform: "linux/amd64",
    locations: ["Dockerfile"],
    source: "https://gitlab.tomlawson.io/ai/orbit-base-image",
    registry: "https://github.com/tomlawesome/orbit/pkgs/container/orbit-base-image",
    license: "MIT",
    licenseSource: "https://github.com/nodejs/node/blob/main/LICENSE",
    updateOwner: "Orbit maintainers",
    resolvedOn: "2026-08-30",
    reviewBy: LIVE_DATE,
  };
}

function ollamaEntry() {
  return {
    name: "Ollama optional local AI service",
    tag: "ollama/ollama:0.33.3",
    reference: `ollama/ollama:0.33.3@${PINNED_DIGEST}`,
    indexDigest: PINNED_INDEX,
    platform: "linux/amd64",
    locations: ["docker-compose.yml"],
    source: "https://github.com/ollama/ollama",
    registry: "https://hub.docker.com/r/ollama/ollama",
    license: "MIT",
    licenseSource: "https://github.com/ollama/ollama/blob/main/LICENSE",
    updateOwner: "Orbit maintainers",
    resolvedOn: "2026-08-30",
    reviewBy: LIVE_DATE,
  };
}

function policy(...entries) {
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
    dependencyReviewActions: [
      {
        name: "actions/dependency-review-action",
        version: "v5.0.0",
        commit: "d".repeat(40),
        license: "MIT",
        source: "https://github.com/actions/dependency-review-action/releases/tag/v5.0.0",
        updateOwner: "Orbit maintainers",
        reviewBy: LIVE_DATE,
      },
    ],
    thresholds: {
      sourceVulnerabilities: ["HIGH", "CRITICAL"],
      sourceSecrets: ["UNKNOWN", "LOW", "MEDIUM", "HIGH", "CRITICAL"],
      imageVulnerabilities: ["HIGH", "CRITICAL"],
    },
    exceptions: [],
    containerImages: [baseImageEntry(), ...entries],
    mutableImageReferences: [],
  };
}

// The tag has been rebuilt: both the linux/amd64 manifest and the index moved.
const MOVED = async () => ({ indexDigest: NEW_INDEX, platformDigest: NEW_DIGEST });
// Only the multi-platform index moved; the linux/amd64 manifest is the pin.
const INDEX_ONLY = async () => ({ indexDigest: NEW_INDEX, platformDigest: PINNED_DIGEST });
const UNCHANGED = async () => ({ indexDigest: PINNED_INDEX, platformDigest: PINNED_DIGEST });

// A fake registry: `built` maps a tag to the time its image was built (a
// Date, or any raw value to hand back as is). Records every question asked.
function fakeBuildTimes(built) {
  const calls = [];
  const tagPublishedAt = async (repository, tag) => {
    calls.push({ repository, tag });
    if (!(tag in built)) throw new Error(`no fake build time for ${tag}`);
    const value = built[tag];
    if (value instanceof Error) throw value;
    return value instanceof Date ? value.toISOString() : value;
  };
  return { calls, tagPublishedAt };
}

function ago(ms) {
  return new Date(NOW.getTime() - ms);
}

async function checkMoved({ resolveTag = MOVED, tagPublishedAt }) {
  const result = await checkPins({
    policy: policy(ollamaEntry()),
    repoDir: scratchDir(),
    drift: false,
    resolveTag,
    // The release axis is not under test: nothing newer than the pin exists.
    listTags: async () => ["0.33.3"],
    tagPublishedAt,
    now: NOW,
    today: TODAY,
  });
  return { result, tag: result.images[0].axes.tag };
}

function writeFile(repoDir, relativePath, content) {
  const path = join(repoDir, relativePath);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, "utf8");
}

function alignedOllamaRepo() {
  const document = policy(ollamaEntry());
  const repoDir = scratchDir();
  writeFile(repoDir, "Dockerfile", `FROM ${baseImageEntry().reference} AS base\n`);
  writeFile(
    repoDir,
    "docker-compose.yml",
    `services:\n  ollama:\n    image: ${ollamaEntry().reference}\n`,
  );
  const policyPath = join(repoDir, "policy.json");
  writeFileSync(policyPath, `${JSON.stringify(document, null, 2)}\n`, "utf8");
  return { repoDir, policyPath };
}

async function runCli(argv, deps) {
  const { repoDir, policyPath } = alignedOllamaRepo();
  const output = [];
  const status = await runSidecarPins(["check", "--policy", policyPath, ...argv], {
    repoDir,
    today: TODAY,
    resolveTag: MOVED,
    listTags: async () => ["0.33.3"],
    now: NOW,
    write: (line) => output.push(line),
    writeError: (line) => output.push(line),
    ...deps,
  });
  return { status, text: output.join("") };
}

describe("#2120 point 1: a moved manifest has its build time read", () => {
  it("asks for the build time of the pinned tag's current manifest, naming the repository", async () => {
    const { calls, tagPublishedAt } = fakeBuildTimes({ "0.33.3": ago(1 * HOUR) });
    await checkMoved({ tagPublishedAt });

    expect(calls).toEqual([{ repository: "ollama/ollama", tag: "0.33.3" }]);
  });

  it("does not ask for a build time when the tag has not moved", async () => {
    const { calls, tagPublishedAt } = fakeBuildTimes({});
    const { tag } = await checkMoved({ resolveTag: UNCHANGED, tagPublishedAt });

    expect(tag.status).toBe("current");
    expect(calls).toEqual([]);
  });
});

describe("#2120 point 2: a manifest built less than 3 days ago is cooling", () => {
  it("reports cooling, not behind, naming the new digest and when it becomes required", async () => {
    const built = new Date("2026-12-14T01:47:00.000Z");
    const { tagPublishedAt } = fakeBuildTimes({ "0.33.3": built });
    const { result, tag } = await checkMoved({ tagPublishedAt });

    expect(tag.status).toBe("cooling");
    expect(tag.currentDigest).toBe(NEW_DIGEST);
    expect(tag.requiredFrom).toBe(new Date(built.getTime() + AGE_MS).toISOString());
    expect(tag.requiredFrom).toBe("2026-12-17T01:47:00.000Z");
    expect(result.behind).toBe(false);
    expect(result.blind).toBe(false);
    expect(result.exitCode).toBe(0);
  });

  it("treats a manifest one millisecond short of 72 hours old as still cooling", async () => {
    const { tagPublishedAt } = fakeBuildTimes({ "0.33.3": ago(AGE_MS - 1) });
    const { tag } = await checkMoved({ tagPublishedAt });

    expect(tag.status).toBe("cooling");
  });

  it("shows the new digest and the time it becomes required in the report, and does not call the pin behind", async () => {
    const { tagPublishedAt } = fakeBuildTimes({
      "0.33.3": new Date("2026-12-14T01:47:00.000Z"),
    });
    const { result } = await checkMoved({ tagPublishedAt });
    const report = renderReport(result);

    expect(report).toContain(NEW_DIGEST);
    expect(report).toContain("2026-12-17T01:47");
    expect(report).not.toContain("At least one pin is behind");
  });
});

describe("#2120 point 3: a manifest built 3 or more days ago is moved", () => {
  it("fails as today when built exactly 72 hours ago", async () => {
    const { tagPublishedAt } = fakeBuildTimes({ "0.33.3": ago(AGE_MS) });
    const { result, tag } = await checkMoved({ tagPublishedAt });

    expect(tag.status).toBe("moved");
    expect(tag.currentDigest).toBe(NEW_DIGEST);
    expect(result.behind).toBe(true);
    expect(result.exitCode).toBe(1);
  });

  it("fails as today when built ten days ago, and the report names both digests", async () => {
    const { tagPublishedAt } = fakeBuildTimes({ "0.33.3": ago(10 * 24 * HOUR) });
    const { result, tag } = await checkMoved({ tagPublishedAt });
    const report = renderReport(result);

    expect(tag.status).toBe("moved");
    expect(result.exitCode).toBe(1);
    expect(report).toContain(PINNED_DIGEST);
    expect(report).toContain(NEW_DIGEST);
  });
});

describe("#2120 point 4: failing strict, never open", () => {
  it("reports unreachable, exit code 2, when the build time cannot be read", async () => {
    const { tagPublishedAt } = fakeBuildTimes({ "0.33.3": new Error("registry said 503") });
    const { result, tag } = await checkMoved({ tagPublishedAt });

    expect(tag.status).toBe("unreachable");
    expect(result.blind).toBe(true);
    expect(result.behind).toBe(false);
    expect(result.exitCode).toBe(2);
  });

  it.each([
    ["missing", undefined],
    ["empty", ""],
    ["unparsable", "sometime last week"],
    ["later than now", new Date(NOW.getTime() + 1 * HOUR).toISOString()],
  ])("reports moved, exit code 1, when the build time is %s", async (_label, rawTime) => {
    const { tagPublishedAt } = fakeBuildTimes({ "0.33.3": rawTime });
    const { result, tag } = await checkMoved({ tagPublishedAt });

    expect(tag.status).toBe("moved");
    expect(result.exitCode).toBe(1);
  });
});

describe("#2120 point 5: --red switches the age rule off", () => {
  // #1990 (note 88144): --red builds its own build-time reader and never uses
  // the injected one, so a young build time can only reach it through the
  // registry itself. The registry is stubbed to answer a manifest built an hour
  // ago for any tag; the self-test passes only while --red keeps the age rule
  // off, because only then is the registry never asked.
  const registryCalls = [];
  afterEach(() => {
    vi.unstubAllGlobals();
    registryCalls.length = 0;
  });
  function stubYoungRegistry() {
    const created = new Date(Date.now() - HOUR).toISOString();
    vi.stubGlobal("fetch", async (url) => {
      registryCalls.push(String(url));
      const answer = (body) => ({ ok: true, status: 200, headers: new Headers(), json: async () => body });
      if (String(url).includes("/token")) return answer({ token: "stub-token-not-real" });
      if (String(url).includes("/blobs/")) return answer({ created });
      return answer({ config: { digest: `sha256:${"4".repeat(64)}` } });
    });
  }

  it("still passes the self-test, reporting the made-up stale pin as moved, with a registry that cannot be asked for build times", async () => {
    stubYoungRegistry();
    const { status, text } = await runCli(["--red"], {
      tagPublishedAt: async () => {
        throw new Error("the self-test must not read real build times");
      },
    });

    expect(status, text).toBe(0);
    expect(text).toContain("self-test passed");
    expect(registryCalls).toEqual([]);
  });

  it("still passes the self-test when every build time is one hour old", async () => {
    stubYoungRegistry();
    const { status, text } = await runCli(["--red"], {
      tagPublishedAt: async () => ago(1 * HOUR).toISOString(),
    });

    expect(status, text).toBe(0);
    expect(text).toContain("self-test passed");
    expect(text).toMatch(/\bage\b/iu);
    expect(registryCalls).toEqual([]);
  });
});

describe("#2120 point 6: an index-only move is unchanged", () => {
  it("fails as moved even when the index was rebuilt an hour ago, and asks for no build time", async () => {
    const { calls, tagPublishedAt } = fakeBuildTimes({ "0.33.3": ago(1 * HOUR) });
    const { result, tag } = await checkMoved({ resolveTag: INDEX_ONLY, tagPublishedAt });

    expect(tag.status).toBe("moved");
    expect(result.behind).toBe(true);
    expect(result.exitCode).toBe(1);
    expect(calls).toEqual([]);
  });

  it("keeps the index-pin case failing as index-pin", async () => {
    const { tagPublishedAt } = fakeBuildTimes({ "0.33.3": ago(1 * HOUR) });
    const { tag, result } = await checkMoved({
      resolveTag: async () => ({ indexDigest: PINNED_DIGEST, platformDigest: NEW_DIGEST }),
      tagPublishedAt,
    });

    expect(tag.status).toBe("index-pin");
    expect(result.exitCode).toBe(1);
  });

  it("keeps the no-platform-entry case as it is, asking for no build time", async () => {
    const { calls, tagPublishedAt } = fakeBuildTimes({});
    const { tag } = await checkMoved({
      resolveTag: async () => ({ indexDigest: null, platformDigest: null }),
      tagPublishedAt,
    });

    expect(tag.status).toBe("no-platform-entry");
    expect(calls).toEqual([]);
  });
});

describe("#2120 point 7: the check command, scheduled job and readiness read cooling as axis 3's cooling", () => {
  it("exits 0 and says nothing is behind when the only change is a young rebuild", async () => {
    const { tagPublishedAt } = fakeBuildTimes({
      "0.33.3": new Date("2026-12-14T01:47:00.000Z"),
    });
    const { status, text } = await runCli([], { tagPublishedAt });

    expect(status).toBe(0);
    expect(text).toContain("nothing is behind");
    expect(text).toContain("2026-12-17T01:47");
  });

  it("exits 1 when the rebuild is old enough", async () => {
    const { tagPublishedAt } = fakeBuildTimes({ "0.33.3": ago(4 * 24 * HOUR) });
    const { status } = await runCli([], { tagPublishedAt });

    expect(status).toBe(1);
  });

  it("exits 2 when the build time cannot be read", async () => {
    const { tagPublishedAt } = fakeBuildTimes({ "0.33.3": new Error("registry unreachable") });
    const { status } = await runCli([], { tagPublishedAt });

    expect(status).toBe(2);
  });

  it("exits 0 for a cooling rebuild under --packages --warn-package-updates, as the readiness check runs it", async () => {
    const { tagPublishedAt } = fakeBuildTimes({ "0.33.3": ago(1 * HOUR) });
    const { status } = await runCli(["--packages", "--warn-package-updates"], {
      tagPublishedAt,
      simulatePackages: async () => ({ manager: "apk", output: "OK: 12 MiB in 40 packages" }),
    });

    expect(status).toBe(0);
  });
});
