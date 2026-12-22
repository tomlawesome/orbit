import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { FAKE_TOKEN, FakeGithub, runScript, sha256 } from "../test-support/fake-github.mjs";
import { PROCESS_TEST_TIMEOUT_MS } from "../process-budget.mjs";

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS });

/*
 * #1824: GitHub waits for the published release handoff-<commit> that GitLab
 * filled in the separate public handoff repository (GITHUB_HANDOFF_REPO), with
 * the run's read-only token. A draft is not there, a release without
 * handoff-complete.json is not there, every file is checked against that list
 * and the evidence against what this run knows. It only ever reads (GET) and
 * connects to nothing but GitHub's own API.
 */
const DECOY_REPOSITORY = "decoy-owner/orbit-itself";
const SCRIPT = new URL("./github-await-handoff.sh", import.meta.url).pathname;
const COMMIT = "c".repeat(40);
const REF = "preview";
const REGISTRY = "registry.example.com";
const DIGEST = `sha256:${"1".repeat(64)}`;
const TAG = `handoff-${COMMIT}`;

const IMAGE = "orbit-image.oci.tar";
const LAUNCHER = [
  "orbit-release-manifest.json",
  "orbit-release-manifest.json.sig",
  "orbit-launcher_linux_amd64.tar.gz",
  "orbit-launcher_linux_arm64.tar.gz",
];

const stamp = (date) => date.toISOString().replace(/\.\d+Z$/u, "Z");
// eslint-disable-next-line no-restricted-syntax -- makes data: a timestamp this far in the past, not a measurement of time passing
const ago = (ms) => stamp(new Date(Date.now() - ms));
const DAY = 24 * 3600 * 1000;

function evidenceFor(overrides = {}) {
  return {
    commit: COMMIT,
    ref: REF,
    pipelineId: 284,
    imageDigest: DIGEST,
    imageReference: `${REGISTRY}/ai/orbit@${DIGEST}`,
    recordedAt: stamp(new Date()),
    ...overrides,
  };
}

// D-S6 43a: the SBOM is no longer handed off; it travels as a signed attestation in the image.
function defaultFiles(evidence = evidenceFor()) {
  return {
    "gitlab-tested-image.json": Buffer.from(JSON.stringify(evidence)),
    [IMAGE]: Buffer.from([9, 8, 7, 6, 0, 255]),
    "orbit-release-manifest.json": Buffer.from('{"manifest":1}'),
    "orbit-release-manifest.json.sig": Buffer.from("signature-bytes"),
    "orbit-launcher_linux_amd64.tar.gz": Buffer.from("amd64 archive"),
    "orbit-launcher_linux_arm64.tar.gz": Buffer.from("arm64 archive"),
  };
}

let fake;
beforeEach(async () => {
  fake = await new FakeGithub().start();
});
afterEach(async () => {
  await fake.stop();
});

/**
 * Puts a handoff on the fake. `listed` are the names handoff-complete.json
 * lists (default: all files); `absent` are listed files left off the release;
 * `lie` maps a name to a sha256 to list instead of the real one.
 */
function stage({
  files = defaultFiles(),
  listed = Object.keys(files),
  absent = [],
  lie = {},
  complete = true,
  completeCommit = COMMIT,
  tag = TAG,
  draft = false,
} = {}) {
  const release = fake.addRelease({ tag_name: tag, draft });
  for (const [name, content] of Object.entries(files)) {
    if (!absent.includes(name)) fake.addAsset(release, name, content);
  }
  const doc = {
    commit: completeCommit,
    pipelineUrl: "https://gitlab.example/ai/orbit/-/pipelines/284",
    assets: listed.map((name) => ({ name, sha256: lie[name] ?? sha256(files[name]), size: files[name].length })),
  };
  const addComplete = () => fake.addAsset(release, "handoff-complete.json", JSON.stringify(doc));
  if (complete) addComplete();
  return { release, addComplete, files };
}

/*
 * The script reads GitHub with curl --retry 2 --retry-delay 3, and curl really
 * sleeps those 3 s between attempts. A scripted failed poll is three attempts,
 * so 6 s asleep, and the "fail, fail, ok, fail, fail" test sleeps 24 s of its
 * 30 s process deadline before any process is slow (25.6 s measured on an idle
 * host; #1940). The pause is not what any test checks. This curl makes the
 * same attempts for the same --retry and only leaves the pause out; the fake
 * still counts every attempt, which is what the tests assert on.
 */
function curlWithoutRetryPause(dir) {
  const bin = join(dir, "bin");
  mkdirSync(bin);
  symlinkSync(new URL("../test-support/curl-no-retry-pause", import.meta.url).pathname, join(bin, "curl"));
  return bin;
}
const REAL_CURL = execFileSync("sh", ["-c", "command -v curl"], { encoding: "utf8" }).trim();

async function run({ extra = {}, token = FAKE_TOKEN, cwd = null, brokenGit = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "handoff-await-"));
  const output = join(dir, "github-output");
  writeFileSync(output, "");
  const evidenceDir = join(dir, "evidence");
  const bin = curlWithoutRetryPause(dir);
  // A git that fails every call, for "git cannot answer".
  if (brokenGit) {
    writeFileSync(join(bin, "git"), "#!/bin/sh\necho 'fatal: stub git failure' >&2\nexit 128\n", { mode: 0o755 });
  }
  const env = {
      PATH: `${bin}:${process.env.PATH}`,
      REAL_CURL,
      GITHUB_API_URL: fake.apiUrl,
      GITHUB_HANDOFF_REPO: fake.repository,
      // Orbit's own repository: the handoff is never read from there.
      GITHUB_REPOSITORY: DECOY_REPOSITORY,
      GH_TOKEN: token,
      GITLAB_REGISTRY: REGISTRY,
      ORBIT_COMMIT: COMMIT,
      ORBIT_REF: REF,
      ORBIT_WAIT_MINUTES: "1",
      ORBIT_POLL_SECONDS: "0",
      ORBIT_EVIDENCE_DIR: evidenceDir,
      GITHUB_OUTPUT: output,
      ...extra,
  };
  for (const [key, value] of Object.entries(env)) if (value === null) delete env[key];
  const result = await runScript(SCRIPT, env, { cwd: cwd ?? dir });
  const outputs = Object.fromEntries(
    readFileSync(output, "utf8")
      .split("\n")
      .filter((line) => line.includes("="))
      .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
  );
  return { ...result, outputs, evidenceDir, rawOutput: readFileSync(output, "utf8") };
}

const downloaded = (name) => fake.requests.some((r) => r.path.includes("/dl/") && decodeURIComponent(r.path).endsWith(`/${name}`));
const listCalls = () => fake.requests.filter((r) => r.method === "GET" && /\/releases$/u.test(r.path)).length;

describe("github-await-handoff.sh, a good handoff", () => {
  it("fetches the evidence and reports it, without an SBOM, the image or the launcher files", async () => {
    const { files } = stage();
    const result = await run();
    expect(result.status, result.stderr).toBe(0);
    expect(result.outputs.digest).toBe(DIGEST);
    expect(result.outputs.source_reference).toBe(`${REGISTRY}/ai/orbit@${DIGEST}`);
    expect(result.outputs.pipeline_url).toContain("/pipelines/284");
    expect(readFileSync(result.outputs.evidence).equals(files["gitlab-tested-image.json"])).toBe(true);
    expect(result.outputs).not.toHaveProperty("sbom");
    expect(result.outputs.evidence.startsWith(result.evidenceDir)).toBe(true);
    for (const key of ["image_archive", "release_manifest", "release_manifest_sig", "launcher_amd64_archive", "launcher_arm64_archive"]) {
      expect(result.outputs, key).not.toHaveProperty(key);
    }
    for (const name of [IMAGE, ...LAUNCHER]) expect(downloaded(name), name).toBe(false);
  });

  it("also downloads the image archive when asked", async () => {
    const { files } = stage();
    const result = await run({ extra: { ORBIT_FETCH_IMAGE: "1" } });
    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(result.outputs.image_archive).equals(files[IMAGE])).toBe(true);
    expect(result.outputs).not.toHaveProperty("release_manifest");
  });

  it("also downloads the manifest, signature and both launcher archives when asked", async () => {
    const { files } = stage();
    const result = await run({ extra: { ORBIT_FETCH_LAUNCHER_ASSETS: "1" } });
    expect(result.status, result.stderr).toBe(0);
    const byOutput = {
      release_manifest: "orbit-release-manifest.json",
      release_manifest_sig: "orbit-release-manifest.json.sig",
      launcher_amd64_archive: "orbit-launcher_linux_amd64.tar.gz",
      launcher_arm64_archive: "orbit-launcher_linux_arm64.tar.gz",
    };
    for (const [key, name] of Object.entries(byOutput)) {
      expect(readFileSync(result.outputs[key]).equals(files[name]), key).toBe(true);
    }
    expect(result.outputs).not.toHaveProperty("image_archive");
    expect(downloaded(IMAGE)).toBe(false);
  });

  it("finds the right release among many other releases, past the first page", async () => {
    // The target is created first, so it is last in the list.
    stage();
    for (let i = 0; i < 40; i += 1) fake.addRelease({ tag_name: `handoff-${String(i).padStart(40, "0")}` });
    fake.addRelease({ tag_name: "v1.0.0", draft: false });
    const result = await run();
    expect(result.status, result.stderr).toBe(0);
    expect(result.outputs.digest).toBe(DIGEST);
  });

  it("ignores a wrong sha256 or missing file for an asset it was not asked to fetch", async () => {
    const files = defaultFiles();
    stage({ files, lie: { [IMAGE]: "0".repeat(64), "orbit-release-manifest.json.sig": "0".repeat(64) }, absent: ["orbit-launcher_linux_arm64.tar.gz"] });
    const result = await run();
    expect(result.status, result.stderr).toBe(0);
  });

  it("uses the token only against the fake API, never prints it, and writes none of it to the outputs", async () => {
    stage();
    const result = await run({ extra: { ORBIT_FETCH_IMAGE: "1", ORBIT_FETCH_LAUNCHER_ASSETS: "1" } });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout + result.stderr + result.rawOutput).not.toContain(FAKE_TOKEN);
    expect(fake.requests.filter((r) => r.path.startsWith("/api")).every((r) => r.authorized)).toBe(true);
  });

  it("reads only from the handoff repository and makes only GET requests", async () => {
    stage();
    const result = await run({ extra: { ORBIT_FETCH_IMAGE: "1", ORBIT_FETCH_LAUNCHER_ASSETS: "1" } });
    expect(result.status, result.stderr).toBe(0);
    expect(fake.requests.length).toBeGreaterThan(0);
    expect(fake.mutations()).toEqual([]);
    expect(fake.outsideRepository()).toEqual([]);
  });

  it("does not hold up on a handoff for another commit sitting beside it", async () => {
    stage({ tag: `handoff-${"d".repeat(40)}`, completeCommit: "d".repeat(40) });
    stage();
    const result = await run();
    expect(result.status, result.stderr).toBe(0);
  });
});

describe("github-await-handoff.sh, waiting", () => {
  it("does not see a draft release, even one with handoff-complete.json, and fails at the deadline", async () => {
    stage({ draft: true });
    const result = await run({ extra: { ORBIT_WAIT_MINUTES: "0" } });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(TAG);
    expect(result.rawOutput).toBe("");
    expect(downloaded("gitlab-tested-image.json")).toBe(false);
    expect(fake.mutations()).toEqual([]);
  });

  it("keeps polling a draft until it is published", async () => {
    const { release } = stage({ draft: true });
    fake.onRequest = () => {
      if (release.draft && listCalls() >= 3) release.draft = false;
    };
    const result = await run();
    expect(result.status, result.stderr).toBe(0);
    expect(listCalls()).toBeGreaterThanOrEqual(3);
    expect(result.outputs.digest).toBe(DIGEST);
  });

  it("keeps polling a release without handoff-complete.json until it appears", async () => {
    const { addComplete } = stage({ complete: false });
    let added = false;
    fake.onRequest = () => {
      if (!added && listCalls() >= 3) {
        added = true;
        addComplete();
      }
    };
    const result = await run();
    expect(result.status, result.stderr).toBe(0);
    expect(listCalls()).toBeGreaterThanOrEqual(3);
    expect(result.outputs.digest).toBe(DIGEST);
  });

  it("keeps polling until the release itself appears", async () => {
    let staged = false;
    fake.onRequest = () => {
      if (!staged && listCalls() >= 2) {
        staged = true;
        stage();
      }
    };
    const result = await run();
    expect(result.status, result.stderr).toBe(0);
    expect(listCalls()).toBeGreaterThanOrEqual(2);
  });

  it("at the deadline, fails clearly when the release has no handoff-complete.json", async () => {
    stage({ complete: false });
    const result = await run({ extra: { ORBIT_WAIT_MINUTES: "0" } });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("handoff-complete.json");
    expect(result.stderr).toContain(COMMIT);
    expect(result.rawOutput).toBe("");
  });

  it("at the deadline, fails clearly when there is no release at all", async () => {
    const result = await run({ extra: { ORBIT_WAIT_MINUTES: "0" } });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(TAG);
    expect(result.rawOutput).toBe("");
  });

  it("refuses an unset GITHUB_HANDOFF_REPO before any request, even with GITHUB_REPOSITORY set", async () => {
    stage();
    const result = await run({ extra: { GITHUB_HANDOFF_REPO: null } });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("GITHUB_HANDOFF_REPO");
    expect(fake.requests).toEqual([]);
    expect(result.rawOutput).toBe("");
  });

  it("rejects a wait or poll that is not a whole number", async () => {
    stage();
    for (const extra of [{ ORBIT_WAIT_MINUTES: "soon" }, { ORBIT_POLL_SECONDS: "-1" }]) {
      const result = await run({ extra });
      expect(result.status, JSON.stringify(extra)).not.toBe(0);
    }
  });
});

describe("github-await-handoff.sh, handoff refusals", () => {
  const fetchAll = { ORBIT_FETCH_IMAGE: "1", ORBIT_FETCH_LAUNCHER_ASSETS: "1" };

  it("refuses a handoff-complete.json that names another commit", async () => {
    stage({ completeCommit: "e".repeat(40) });
    const result = await run();
    expect(result.status).not.toBe(0);
    expect(result.rawOutput).toBe("");
  });

  for (const name of ["gitlab-tested-image.json"]) {
    it(`refuses when ${name} is missing from the list`, async () => {
      const files = defaultFiles();
      stage({ files, listed: Object.keys(files).filter((n) => n !== name) });
      const result = await run();
      expect(result.status).not.toBe(0);
      expect(result.rawOutput).toBe("");
    });

    it(`refuses when ${name} is listed but not on the release`, async () => {
      stage({ absent: [name] });
      const result = await run();
      expect(result.status).not.toBe(0);
      expect(result.rawOutput).toBe("");
    });

    it(`refuses when the downloaded ${name} differs from its listed sha256`, async () => {
      stage({ lie: { [name]: "f".repeat(64) } });
      const result = await run();
      expect(result.status).not.toBe(0);
      expect(result.rawOutput).toBe("");
    });
  }

  it("refuses an image archive missing from the list, missing from the release, or altered, when it is wanted", async () => {
    const files = defaultFiles();
    for (const options of [
      { files, listed: Object.keys(files).filter((n) => n !== IMAGE) },
      { files, absent: [IMAGE] },
      { files, lie: { [IMAGE]: "a".repeat(64) } },
    ]) {
      const local = await new FakeGithub().start();
      const previous = fake;
      fake = local;
      try {
        stage(options);
        const result = await run({ extra: { ORBIT_FETCH_IMAGE: "1" } });
        expect(result.status, JSON.stringify(Object.keys(options))).not.toBe(0);
        expect(result.outputs).not.toHaveProperty("image_archive");
      } finally {
        fake = previous;
        await local.stop();
      }
    }
  });

  for (const name of LAUNCHER) {
    it(`refuses ${name} missing from the list, missing from the release, or altered, when launcher assets are wanted`, async () => {
      const files = defaultFiles();
      for (const options of [
        { files, listed: Object.keys(files).filter((n) => n !== name) },
        { files, absent: [name] },
        { files, lie: { [name]: "a".repeat(64) } },
      ]) {
        const local = await new FakeGithub().start();
        const previous = fake;
        fake = local;
        try {
          stage(options);
          const result = await run({ extra: { ORBIT_FETCH_LAUNCHER_ASSETS: "1" } });
          expect(result.status, `${name} ${Object.keys(options).join(",")}`).not.toBe(0);
          expect(result.rawOutput).toBe("");
        } finally {
          fake = previous;
          await local.stop();
        }
      }
    });
  }

  it("passes with every wanted asset present and correct (the neighbour of the refusals above)", async () => {
    stage();
    const result = await run({ extra: fetchAll });
    expect(result.status, result.stderr).toBe(0);
    expect(existsSync(result.outputs.image_archive)).toBe(true);
  });
});

describe("github-await-handoff.sh, evidence checks", () => {
  const refuse = async (evidence) => {
    stage({ files: defaultFiles(evidence) });
    const result = await run();
    expect(result.status, JSON.stringify(evidence)).not.toBe(0);
    expect(result.rawOutput).toBe("");
  };

  it("refuses evidence for another commit", () => refuse(evidenceFor({ commit: "d".repeat(40) })));
  it("refuses evidence for another ref", () => refuse(evidenceFor({ ref: "hotfix/1.2.3" })));
  it("refuses evidence that is not a JSON object", () => refuse([evidenceFor()]));

  for (const [label, digest] of [
    ["too short", `sha256:${"1".repeat(63)}`],
    ["not hex", `sha256:${"g".repeat(64)}`],
    ["upper case", `sha256:${"A".repeat(64)}`],
    ["a tag", "latest"],
    ["no prefix", "1".repeat(64)],
  ]) {
    it(`refuses an image digest that is ${label}`, () =>
      refuse(evidenceFor({ imageDigest: digest, imageReference: `${REGISTRY}/ai/orbit@${digest}` })));
  }

  it("refuses an image reference in another registry", () =>
    refuse(evidenceFor({ imageReference: `elsewhere.example.com/ai/orbit@${DIGEST}` })));
  it("refuses an image reference that names another digest", () =>
    refuse(evidenceFor({ imageReference: `${REGISTRY}/ai/orbit@sha256:${"2".repeat(64)}` })));
  it("refuses an image reference that is a tag", () => refuse(evidenceFor({ imageReference: `${REGISTRY}/ai/orbit:preview` })));
  it("refuses evidence older than seven days", () => refuse(evidenceFor({ recordedAt: ago(8 * DAY) })));
  it("refuses evidence more than five minutes in the future", () => refuse(evidenceFor({ recordedAt: stamp(new Date(Date.now() + 10 * 60 * 1000)) })));
  it("refuses a timestamp that is not UTC", () => refuse(evidenceFor({ recordedAt: "2026-11-10T10:00:00+01:00" })));
  it("refuses a missing timestamp", () => {
    const evidence = evidenceFor();
    delete evidence.recordedAt;
    return refuse(evidence);
  });
  it("accepts a handoff that carries no SBOM file at all (D-S6 43a)", async () => {
    const files = defaultFiles();
    expect(files).not.toHaveProperty("image.spdx.json");
    stage({ files });
    const result = await run();
    expect(result.status, result.stderr).toBe(0);
    expect(result.outputs.digest).toBe(DIGEST);
  });

  it("accepts evidence six days old and one a minute ahead (the neighbours of the age limits)", async () => {
    for (const recordedAt of [ago(6 * DAY), stamp(new Date(Date.now() + 60 * 1000))]) {
      const local = await new FakeGithub().start();
      const previous = fake;
      fake = local;
      try {
        stage({ files: defaultFiles(evidenceFor({ recordedAt })) });
        const result = await run();
        expect(result.status, `${recordedAt}: ${result.stderr}`).toBe(0);
      } finally {
        fake = previous;
        await local.stop();
      }
    }
  });
});

/*
 * #1848 SEC-D-S4: while waiting, a failed read of GitHub (a 5xx after curl's own
 * retries: --retry 2, so three attempts, 3 s apart) is not fatal; three polls in
 * a row that cannot read GitHub end the run at once. curl retries a failed GET
 * itself, so one failed poll is three failing requests to the same path.
 */
describe("github-await-handoff.sh, a flaky GitHub (#1848 SEC-D-S4)", () => {
  const ATTEMPTS = 3; // the first try and curl's --retry 2
  const isReleaseList = (r) => r.method === "GET" && /\/releases$/u.test(r.path);
  const isAssetList = (r) => r.method === "GET" && /\/releases\/\d+\/assets$/u.test(r.path);

  /**
   * Answers each poll as the plan says ("fail": every attempt of that poll is a
   * 500; "ok": answered normally), then normally for good. A poll is one
   * request to a matching path when "ok" (the fake has under a page of
   * releases) and ATTEMPTS requests when "fail". `onDone` runs when the plan is
   * used up, before the next request is answered.
   */
  function flaky(plan, matches, onDone = () => undefined) {
    let index = 0;
    let attempts = 0;
    fake.failWhen = (record) => {
      if (!matches(record)) return undefined;
      if (index >= plan.length) return undefined;
      if (plan[index] === "ok") {
        index += 1;
        if (index >= plan.length) onDone();
        return undefined;
      }
      attempts += 1;
      if (attempts >= ATTEMPTS) {
        attempts = 0;
        index += 1;
        if (index >= plan.length) onDone();
      }
      return 500;
    };
  }

  it("keeps waiting after one failed releases read, names it, and then succeeds", async () => {
    stage();
    flaky(["fail"], isReleaseList);
    const result = await run();
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("GitHub could not be read (1 of 3 in a row)");
    expect(result.outputs.digest).toBe(DIGEST);
  });

  it("keeps waiting after one failed assets read, and then succeeds", async () => {
    stage();
    flaky(["fail"], isAssetList);
    const result = await run();
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("GitHub could not be read (1 of 3 in a row)");
    expect(result.outputs.digest).toBe(DIGEST);
  });

  it("ends the run at once after 3 failed reads in a row, before the deadline", async () => {
    stage();
    flaky(["fail", "fail", "fail", "fail", "fail"], isReleaseList);
    const result = await run({ extra: { ORBIT_WAIT_MINUTES: "120" } });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("GitHub could not be read 3 polls in a row");
    expect(result.stderr).not.toContain("gave up after");
    expect(result.stdout).toContain("(1 of 3 in a row)");
    expect(result.stdout).toContain("(2 of 3 in a row)");
    // Three polls, three attempts each: it stopped at the third failed poll and did not go on polling toward the 120-minute deadline.
    expect(fake.requests.filter(isReleaseList).length).toBe(3 * ATTEMPTS);
    expect(result.rawOutput).toBe("");
  });

  it("ends the run at once after 3 failed assets reads in a row", async () => {
    stage();
    flaky(["fail", "fail", "fail", "fail", "fail"], isAssetList);
    const result = await run({ extra: { ORBIT_WAIT_MINUTES: "120" } });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("GitHub could not be read 3 polls in a row");
    expect(result.rawOutput).toBe("");
  });

  it("counts a successful read as a reset: fail, fail, ok but not ready, fail, fail, then ready succeeds", async () => {
    const { addComplete } = stage({ complete: false });
    flaky(["fail", "fail", "ok", "fail", "fail"], isReleaseList, addComplete);
    const result = await run();
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).not.toContain("polls in a row");
    expect(result.stdout).toContain("(2 of 3 in a row)");
    expect(result.outputs.digest).toBe(DIGEST);
  });

  it("still ends at the deadline, with its own message, when GitHub keeps failing and the wait is 0 minutes", async () => {
    stage();
    flaky(Array(10).fill("fail"), isReleaseList);
    const result = await run({ extra: { ORBIT_WAIT_MINUTES: "0" } });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("gave up after 0 minutes");
    expect(result.stderr).not.toContain("polls in a row");
    expect(result.rawOutput).toBe("");
  });

  it("still refuses more than one published release with the name at once", async () => {
    stage();
    stage();
    const result = await run();
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("refusing to pick one");
  });
});

/*
 * #2127/#2128 (item 2): GitLab may say "nothing to publish" for a commit it
 * found already published: a file already-published.json in the handoff,
 * holding {"commit", "alreadyPublished": true}. Only with
 * ORBIT_ALLOW_ALREADY_PUBLISHED=1 does this script look for it. Listed, and
 * checked like any other file, and with this commit a merge of exactly two
 * parents in the local checkout whose second parent has its tree, the script
 * writes only already_published=true to the outputs and exits 0. Any failed
 * check, or git failing, is a refusal with no output. Not listed: as before.
 */
describe("github-await-handoff.sh, an already published commit (#2127, #2128)", () => {
  const FILE = "already-published.json";
  const GIT_ENV = {
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.test",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.test",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_SYSTEM: "/dev/null",
  };
  const git = (cwd, ...args) => execFileSync("/usr/bin/git", args, { cwd, env: { ...process.env, ...GIT_ENV }, encoding: "utf8" }).trim();

  // A checkout whose HEAD is a commit with the given parents. X is the tree of
  // the tip, Y the tree of the base; HEAD always has tree X.
  //   both:        both parents have X (an empty back-merge)
  //   second-only: the first parent has Y (a merged hotfix)
  //   first-only:  the second parent has Y
  function checkout(shape) {
    const dir = mkdtempSync(join(tmpdir(), "handoff-await-git-"));
    git(dir, "init", "-q", "-b", "preview");
    writeFileSync(join(dir, "app.txt"), "base\n");
    git(dir, "add", ".");
    git(dir, "commit", "-q", "-m", "base");
    const base = git(dir, "rev-parse", "HEAD");
    writeFileSync(join(dir, "app.txt"), "fixed\n");
    git(dir, "commit", "-q", "-am", "tip");
    const tip = git(dir, "rev-parse", "HEAD");
    const x = `${tip}^{tree}`;
    const commitTree = (...parents) => git(dir, "commit-tree", x, ...parents.flatMap((parent) => ["-p", parent]), "-m", "head");
    const twin = git(dir, "commit-tree", x, "-p", base, "-m", "twin");
    const parents = {
      both: [tip, twin],
      "second-only": [base, tip],
      "first-only": [tip, base],
      "one-parent": [tip],
      three: [tip, twin, base],
    }[shape];
    const head = commitTree(...parents);
    git(dir, "reset", "-q", "--hard", head);
    return { dir, head };
  }

  // Stages the handoff of `commit`: handoff-complete.json lists `entries` for
  // the files in `files` (default: the already-published file once).
  function stageAlready(commit, { content = { commit, alreadyPublished: true }, copies = 1, lie = {}, withFile = true } = {}) {
    const body = Buffer.from(JSON.stringify(content));
    const release = fake.addRelease({ tag_name: `handoff-${commit}`, draft: false });
    if (withFile) fake.addAsset(release, FILE, body);
    const entry = { name: FILE, sha256: lie.sha256 ?? sha256(body), size: lie.size ?? body.length };
    fake.addAsset(
      release,
      "handoff-complete.json",
      JSON.stringify({ commit, pipelineUrl: "https://gitlab.example/ai/orbit/-/pipelines/284", assets: withFile ? Array(copies).fill(entry) : [] }),
    );
    return release;
  }

  const allow = { ORBIT_ALLOW_ALREADY_PUBLISHED: "1" };
  const go = (repo, options = {}) => run({ cwd: repo.dir, ...options, extra: { ORBIT_COMMIT: repo.head, ...allow, ...options.extra } });

  it.each(["both", "second-only"])("listed and a merge whose second parent has its tree (%s): exit 0, only already_published=true", async (shape) => {
    const repo = checkout(shape);
    stageAlready(repo.head);
    const result = await go(repo);
    expect(result.status, result.stderr).toBe(0);
    expect(result.rawOutput).toBe("already_published=true\n");
    // One line says why nothing is published, and nothing of the evidence is fetched.
    expect(result.stdout.trim().split("\n").filter((line) => !line.startsWith("Found ")).length).toBeGreaterThanOrEqual(1);
    expect(downloaded("gitlab-tested-image.json")).toBe(false);
    expect(fake.mutations()).toEqual([]);
  });

  it("listed, but the checkout has no .git history to answer: refuses with no output", async () => {
    const repo = checkout("both");
    stageAlready(repo.head);
    const result = await go(repo, { cwd: mkdtempSync(join(tmpdir(), "handoff-await-nogit-")) });
    expect(result.status).not.toBe(0);
    expect(result.rawOutput).toBe("");
  });

  it.each([
    ["only the first parent has its tree", "first-only"],
    ["the commit has one parent", "one-parent"],
    ["the commit has three parents", "three"],
  ])("listed, but %s: refuses with no output", async (_name, shape) => {
    const repo = checkout(shape);
    stageAlready(repo.head);
    const result = await go(repo);
    expect(result.status).not.toBe(0);
    expect(result.rawOutput).toBe("");
  });

  it("listed, but git fails: refuses with no output", async () => {
    const repo = checkout("both");
    stageAlready(repo.head);
    const result = await go(repo, { brokenGit: true });
    expect(result.status).not.toBe(0);
    expect(result.rawOutput).toBe("");
  });

  it.each([
    ["names another commit", { content: { commit: "d".repeat(40), alreadyPublished: true } }],
    ["has alreadyPublished false", { content: { commit: null, alreadyPublished: false } }],
    ["has alreadyPublished as a string", { content: { commit: null, alreadyPublished: "true" } }],
    ["has no alreadyPublished", { content: { commit: null } }],
    ["has a sha256 that is not the file's", { lie: { sha256: "0".repeat(64) } }],
    ["has a sha256 that is not a sha256", { lie: { sha256: "xyz" } }],
    ["has another size than the file's", { lie: { size: 3 } }],
    ["is listed twice", { copies: 2 }],
    ["is listed but not on the release", { withFileOnRelease: false }],
  ])("a file that %s: refuses with no output", async (_name, options) => {
    const repo = checkout("both");
    const { withFileOnRelease, ...rest } = options;
    const content = rest.content && { ...rest.content, ...(rest.content.commit === null ? { commit: repo.head } : {}) };
    const release = stageAlready(repo.head, { ...rest, ...(content ? { content } : {}) });
    if (withFileOnRelease === false) release.assets = release.assets.filter((asset) => asset.name !== FILE);
    const result = await go(repo);
    expect(result.status).not.toBe(0);
    expect(result.rawOutput).toBe("");
    expect(result.rawOutput).not.toContain("already_published");
  });

  it("not listed: nothing changes, the handoff is judged as before and already_published is not written", async () => {
    const repo = checkout("both");
    // GitLab sent no word: the handoff lists no evidence either, so it is refused as today.
    stageAlready(repo.head, { withFile: false });
    const result = await go(repo);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("gitlab-tested-image.json");
    expect(result.rawOutput).not.toContain("already_published");
  });

  it("not listed, and a normal handoff for the same checkout: published as before, with no already_published", async () => {
    const repo = checkout("both");
    stage({ files: defaultFiles(evidenceFor({ commit: repo.head })), completeCommit: repo.head, tag: `handoff-${repo.head}` });
    const result = await go(repo);
    expect(result.status, result.stderr).toBe(0);
    expect(result.outputs.digest).toBe(DIGEST);
    expect(result.outputs).not.toHaveProperty("already_published");
  });

  it("no handoff yet: waits, then gives up, and writes nothing", async () => {
    const repo = checkout("both");
    const result = await go(repo, { extra: { ORBIT_WAIT_MINUTES: "0" } });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("gave up after 0 minutes");
    expect(result.rawOutput).toBe("");
  });

  it("a failed read of GitHub is never taken as nothing to publish", async () => {
    const repo = checkout("both");
    stageAlready(repo.head);
    fake.failWhen = (record) => (record.method === "GET" ? 500 : undefined);
    const result = await go(repo, { extra: { ORBIT_WAIT_MINUTES: "0" } });
    expect(result.status).not.toBe(0);
    expect(result.rawOutput).toBe("");
  });

  it("without ORBIT_ALLOW_ALREADY_PUBLISHED=1 the file is ignored and the normal refusal stands", async () => {
    const repo = checkout("both");
    stageAlready(repo.head);
    const result = await run({ cwd: repo.dir, extra: { ORBIT_COMMIT: repo.head, ORBIT_ALLOW_ALREADY_PUBLISHED: null } });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("gitlab-tested-image.json");
    expect(result.rawOutput).toBe("");
    expect(downloaded(FILE)).toBe(false);
    for (const value of ["0", "", "true"]) {
      const other = await run({ cwd: repo.dir, extra: { ORBIT_COMMIT: repo.head, ORBIT_ALLOW_ALREADY_PUBLISHED: value } });
      expect(other.status, `ORBIT_ALLOW_ALREADY_PUBLISHED=${value}`).not.toBe(0);
      expect(other.rawOutput).toBe("");
    }
  });
});
