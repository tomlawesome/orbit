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

// A curl that writes down its command line and then is the real one.
const RECORDING_CURL = `#!/bin/sh
{ for a; do printf '%s\\037' "$a"; done; printf '\\036'; } >> "$CURL_LOG"
exec "${REAL_CURL}" "$@"
`;

// A crane that writes down its command line and environment and answers call
// number n with crane/<n> (the last answer stands for every later call). An
// answer with a file crane/<n>.fail is a failed read. No test reaches a registry.
const CRANE_STUB = `#!/bin/sh
dir=\${0%/bin/crane}/crane
n=$(($(cat "$dir/calls" 2>/dev/null || echo 0) + 1))
echo "$n" > "$dir/calls"
{ for a; do printf '%s\\037' "$a"; done; printf '\\036'; } >> "$dir/argv"
env >> "$dir/env"
while [ "$n" -gt 1 ] && [ ! -e "$dir/$n" ]; do n=$((n - 1)); done
[ ! -e "$dir/$n.fail" ] || { echo "stub crane failure" >&2; exit 1; }
cat "$dir/$n"
`;
const commandLines = (path) => (existsSync(path) ? readFileSync(path, "utf8") : "").split("\x1e").filter(Boolean).map((line) => line.split("\x1f").slice(0, -1));

/**
 * `crane` is the list of answers of `crane config`, one a poll: text, or null
 * for a failed read. `virtualClock` makes each `sleep` of the script move its
 * clock on by that much instead of waiting; `sleeps` are the ones it asked for.
 */
async function run({ extra = {}, token = FAKE_TOKEN, cwd = null, brokenGit = false, crane = [null], virtualClock = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "handoff-await-"));
  const output = join(dir, "github-output");
  writeFileSync(output, "");
  const evidenceDir = join(dir, "evidence");
  const bin = curlWithoutRetryPause(dir);
  // A git that fails every call, for "git cannot answer".
  if (brokenGit) {
    writeFileSync(join(bin, "git"), "#!/bin/sh\necho 'fatal: stub git failure' >&2\nexit 128\n", { mode: 0o755 });
  }
  mkdirSync(join(dir, "crane"));
  crane.forEach((answer, index) => {
    writeFileSync(join(dir, "crane", String(index + 1)), answer ?? "");
    if (answer === null) writeFileSync(join(dir, "crane", `${index + 1}.fail`), "");
  });
  writeFileSync(join(bin, "crane"), CRANE_STUB, { mode: 0o755 });
  const recordingCurl = join(dir, "recording-curl");
  writeFileSync(recordingCurl, RECORDING_CURL, { mode: 0o755 });
  const sleepLog = join(dir, "sleeps");
  const clock = join(dir, "clock.sh");
  writeFileSync(clock, `sleep() { printf '%s\\n' "$1" >> '${sleepLog}'; SECONDS=$((SECONDS + $1)); }\n`);
  const env = {
      PATH: `${bin}:${process.env.PATH}`,
      REAL_CURL: recordingCurl,
      CURL_LOG: join(dir, "curl-argv"),
      ...(virtualClock ? { BASH_ENV: clock } : {}),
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
  return {
    ...result,
    outputs,
    evidenceDir,
    rawOutput: readFileSync(output, "utf8"),
    curlCalls: commandLines(env.CURL_LOG),
    craneCalls: commandLines(join(dir, "crane", "argv")),
    craneEnv: existsSync(join(dir, "crane", "env")) ? readFileSync(join(dir, "crane", "env"), "utf8") : "",
    sleeps: existsSync(sleepLog) ? readFileSync(sleepLog, "utf8").trim().split("\n") : [],
  };
}

// The script downloads an asset by its API url, so by its id, not its name.
const downloaded = (name) => {
  const ids = fake.releases.flatMap((r) => r.assets).filter((a) => a.name === name).map((a) => String(a.id));
  return fake.requests.some((r) => ids.includes(/\/releases\/assets\/(\d+)$/u.exec(r.path)?.[1]) || (r.path.includes("/dl/") && decodeURIComponent(r.path).endsWith(`/${name}`)));
};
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
 *
 * Then GHCR must show the build (gate 2): the revision label of
 * <ORBIT_GHCR_IMAGE>:preview names a commit with this commit's tree, or the
 * branch in ORBIT_SOURCE_REPO has moved on to another tree. The script asks
 * again until one holds, within the same wait budget.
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
  const SOURCE_REPO = "example-owner/orbit";
  const GHCR_IMAGE = "ghcr.io/example-owner/orbit";
  const REVISION_LABEL = "org.opencontainers.image.revision";
  const PUBLISHED = "a".repeat(40); // the build GHCR shows, with this commit's tree
  const OLDER = "b".repeat(40); // a build with another tree
  const NEWER = "e".repeat(40); // a later head of the branch
  const OTHER_TREE = "9".repeat(40);
  const config = (revision) => JSON.stringify({ architecture: "amd64", config: { Labels: { [REVISION_LABEL]: revision, other: "x" } } });
  const treeOf = (repo) => git(repo.dir, "rev-parse", `${repo.head}^{tree}`);
  const branchAnswer = (sha, tree) => ({ name: REF, commit: { sha, commit: { tree: { sha: tree } } } });

  // The comparison of base...head as GitHub answers it. Honest by default: only
  // this commit against a later head is `ahead`; the same pair swapped is `behind`.
  const compareAnswer = (repo) => (base, head) => {
    if (base === repo.head && head === NEWER) return { status: "ahead" };
    if (base === NEWER && head === repo.head) return { status: "behind" };
    return undefined;
  };
  // Orbit's own repository on the fake: PUBLISHED and OLDER exist, and the
  // branch is still at this commit. Options replace any answer.
  const serveSource = (repo, { commit, branch, compare } = {}) => {
    const trees = { [PUBLISHED]: treeOf(repo), [OLDER]: OTHER_TREE };
    fake.source = {
      repository: SOURCE_REPO,
      commit: commit ?? ((sha) => (trees[sha] ? { sha, tree: { sha: trees[sha] } } : undefined)),
      branch: branch ?? ((name) => (name === REF ? branchAnswer(repo.head, treeOf(repo)) : undefined)),
      compare: compare ?? compareAnswer(repo),
    };
  };
  const sourceReads = (kind) => fake.requests.filter((r) => r.path.startsWith(`/api/repos/${SOURCE_REPO}/${kind ?? ""}`));

  const comparePaths = () => sourceReads("compare/").map((r) => r.path.split("?")[0]);

  // The branch has moved on to NEWER (another tree) and the comparison answers
  // `perPoll[n]` at poll n (the last one repeats). Polls are counted by the
  // branch read, which is asked once per poll, so a retried comparison keeps its poll.
  const moving = (repo, perPoll) => {
    let polls = 0;
    serveSource(repo, {
      branch: (name) => {
        if (name !== REF) return undefined;
        polls += 1;
        return branchAnswer(NEWER, OTHER_TREE);
      },
      compare: () => perPoll[Math.min(Math.max(polls, 1), perPoll.length) - 1],
    });
  };

  // By default GHCR already shows a build with this commit's tree.
  const go = (repo, options = {}) => {
    if (!fake.source) serveSource(repo);
    return run({
      cwd: repo.dir,
      crane: [config(PUBLISHED)],
      ...options,
      extra: { ORBIT_COMMIT: repo.head, ORBIT_SOURCE_REPO: SOURCE_REPO, ORBIT_GHCR_IMAGE: GHCR_IMAGE, ...allow, ...options.extra },
    });
  };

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

  describe("GHCR must show the build (gate 2)", () => {
    const ready = (options) => {
      const repo = checkout("both");
      stageAlready(repo.head, options);
      return repo;
    };
    const accepted = (result) => {
      expect(result.status, result.stderr).toBe(0);
      expect(result.rawOutput).toBe("already_published=true\n");
    };
    const refused = (result) => {
      expect(result.status, result.stdout).not.toBe(0);
      expect(result.rawOutput).toBe("");
    };
    const withoutShas = (text) => text.replace(/[0-9a-f]{40}/gu, "<sha>");

    it("accepts when GHCR's revision has this commit's tree, after one look at <image>:preview", async () => {
      const repo = ready();
      const result = await go(repo);
      accepted(result);
      expect(result.craneCalls).toEqual([["config", `${GHCR_IMAGE}:preview`]]);
      expect(sourceReads().map((r) => r.path)).toEqual([`/api/repos/${SOURCE_REPO}/git/commits/${PUBLISHED}`]);
    });

    it("lower-cases the image name", async () => {
      const repo = ready();
      const result = await go(repo, { extra: { ORBIT_GHCR_IMAGE: "ghcr.io/Example-Owner/Orbit" } });
      accepted(result);
      expect(result.craneCalls).toEqual([["config", `${GHCR_IMAGE}:preview`]]);
    });

    it("waits while GHCR is behind and accepts once it catches up", async () => {
      const repo = ready();
      const result = await go(repo, { crane: [config(OLDER), config(OLDER), config(PUBLISHED)] });
      accepted(result);
      expect(result.craneCalls).toHaveLength(3);
    });

    it("refuses at the deadline when GHCR never catches up, naming the revision and what to rerun", async () => {
      const repo = ready();
      const result = await go(repo, { crane: [config(OLDER)], extra: { ORBIT_WAIT_MINUTES: "0" } });
      refused(result);
      expect(result.craneCalls).toHaveLength(1);
      expect(result.stderr).toContain(OLDER);
      expect(result.stderr).toMatch(/GitHub run/iu);
      expect(result.stderr).toMatch(/fail/iu);
      expect(result.stderr).toMatch(/re-?run/iu);
    });

    it("has one budget, started with the script: the wait for the handoff uses it up too", async () => {
      const repo = checkout("both");
      let staged = false;
      fake.onRequest = () => {
        if (!staged && listCalls() >= 7) {
          staged = true;
          stageAlready(repo.head);
        }
      };
      // Six sleeps of a minute for the handoff leave four of the ten for GHCR.
      const result = await go(repo, { crane: [config(OLDER)], virtualClock: true, extra: { ORBIT_WAIT_MINUTES: "10", ORBIT_POLL_SECONDS: "60" } });
      refused(result);
      expect(result.stderr).toContain(OLDER);
      expect(result.craneCalls.length).toBeGreaterThanOrEqual(2);
      expect(result.craneCalls.length).toBeLessThanOrEqual(5);
      expect(result.sleeps.length).toBeLessThanOrEqual(10);
      expect(new Set(result.sleeps)).toEqual(new Set(["60"]));
    });

    it("makes one full check with no budget at all: equal trees, and a branch that moved on", async () => {
      const repo = ready();
      accepted(await go(repo, { extra: { ORBIT_WAIT_MINUTES: "0" } }));
      serveSource(repo, { branch: () => branchAnswer(NEWER, OTHER_TREE) });
      const moved = await go(repo, { crane: [config(OLDER)], extra: { ORBIT_WAIT_MINUTES: "0" } });
      accepted(moved);
      expect(moved.craneCalls).toHaveLength(1);
    });

    it("accepts when the branch moved on to another tree, read in one request, and says so differently from equal trees", async () => {
      const repo = ready();
      const equal = await go(repo);
      accepted(equal);
      serveSource(repo, { branch: (name) => (name === REF ? branchAnswer(NEWER, OTHER_TREE) : undefined) });
      fake.requests.length = 0;
      const moved = await go(repo, { crane: [config(OLDER)] });
      accepted(moved);
      expect(sourceReads().map((r) => r.path.split("?")[0])).toEqual([
        `/api/repos/${SOURCE_REPO}/git/commits/${OLDER}`,
        `/api/repos/${SOURCE_REPO}/branches/${REF}`,
        `/api/repos/${SOURCE_REPO}/compare/${repo.head}...${NEWER}`,
      ]);
      expect(withoutShas(moved.stdout)).not.toBe(withoutShas(equal.stdout));
    });

    it("keeps waiting when the branch moved on to a commit with the same tree", async () => {
      const repo = ready();
      serveSource(repo, { branch: () => branchAnswer(NEWER, treeOf(repo)) });
      refused(await go(repo, { crane: [config(OLDER)], extra: { ORBIT_WAIT_MINUTES: "0" } }));
      const caughtUp = await go(repo, { crane: [config(OLDER), config(PUBLISHED)] });
      accepted(caughtUp);
      expect(caughtUp.craneCalls).toHaveLength(2);
    });

    it("keeps waiting when the branch is still at this commit, whatever tree the answer gives", async () => {
      const repo = ready();
      serveSource(repo, { branch: () => branchAnswer(repo.head, OTHER_TREE) });
      const result = await go(repo, { crane: [config(OLDER), config(PUBLISHED)] });
      accepted(result);
      expect(result.craneCalls).toHaveLength(2);
    });

    it("asks the branch again each poll: one that moves on while waiting ends the wait", async () => {
      const repo = ready();
      let reads = 0;
      serveSource(repo, { branch: () => (++reads < 3 ? branchAnswer(repo.head, treeOf(repo)) : branchAnswer(NEWER, OTHER_TREE)) });
      const result = await go(repo, { crane: [config(OLDER)] });
      accepted(result);
      expect(result.craneCalls).toHaveLength(3);
    });

    describe("the branch's new head must descend from this commit", () => {
      it("ahead: accepted, asking with base = this commit and head = the branch's head", async () => {
        const repo = ready();
        moving(repo, [{ status: "ahead" }]);
        const result = await go(repo, { crane: [config(OLDER)], extra: { ORBIT_WAIT_MINUTES: "0" } });
        accepted(result);
        expect(comparePaths()).toEqual([`/api/repos/${SOURCE_REPO}/compare/${repo.head}...${NEWER}`]);
      });

      it("the default answer is honest: base and head swapped is not ahead", async () => {
        const repo = ready();
        serveSource(repo, { branch: () => branchAnswer(NEWER, OTHER_TREE), compare: undefined });
        const answer = fake.source.compare(NEWER, repo.head);
        expect(answer?.status).not.toBe("ahead");
        expect(fake.source.compare(repo.head, NEWER)).toEqual({ status: "ahead" });
      });

      it.each(["behind", "diverged"])("%s: not accepted at a spent budget", async (status) => {
        const repo = ready();
        moving(repo, [{ status }]);
        const result = await go(repo, { crane: [config(OLDER)], extra: { ORBIT_WAIT_MINUTES: "0" } });
        refused(result);
        expect(comparePaths()).toHaveLength(1);
      });

      it.each(["behind", "diverged"])("%s: waited out, naming the head seen, then accepted once the branch descends", async (status) => {
        const repo = ready();
        moving(repo, [{ status }, { status }, { status: "ahead" }]);
        const result = await go(repo, { crane: [config(OLDER)] });
        accepted(result);
        expect(result.craneCalls).toHaveLength(3);
        expect(comparePaths()).toHaveLength(3);
        expect(result.stdout).toContain(NEWER);
      });

      it.each(["behind", "diverged"])("%s: waited out until GHCR catches up", async (status) => {
        const repo = ready();
        moving(repo, [{ status }]);
        const result = await go(repo, { crane: [config(OLDER), config(OLDER), config(PUBLISHED)] });
        accepted(result);
        expect(result.craneCalls).toHaveLength(3);
      });

      it("a not-descendant poll resets the failed-read count: fail, fail, behind, fail, fail, then good", async () => {
        const repo = ready();
        moving(repo, [500, 500, { status: "behind" }, 500, 500, { status: "ahead" }]);
        const result = await go(repo, { crane: [config(OLDER)], extra: { ORBIT_WAIT_MINUTES: "120" } });
        accepted(result);
        expect(result.craneCalls).toHaveLength(6);
      });

      it("asks nothing when the head is this commit, or has this commit's tree", async () => {
        const repo = ready();
        serveSource(repo, { branch: () => branchAnswer(repo.head, OTHER_TREE) });
        accepted(await go(repo, { crane: [config(OLDER), config(PUBLISHED)] }));
        serveSource(repo, { branch: () => branchAnswer(NEWER, treeOf(repo)) });
        accepted(await go(repo, { crane: [config(OLDER), config(PUBLISHED)] }));
        expect(comparePaths()).toEqual([]);
      });

      const BAD_COMPARES = [
        ["GitHub does not know the pair", 404],
        ["GitHub fails on the comparison", 500],
        ["the comparison's answer is not JSON", "not json"],
        ["the comparison's answer is a list", []],
        ["the comparison's answer has no status", {}],
        ["the comparison says identical", { status: "identical" }],
        ["the comparison says an unknown word", { status: "sideways" }],
        ["the comparison's status is not a string", { status: 1 }],
        ["the comparison's status is null", { status: null }],
      ];
      it.each(BAD_COMPARES)("%s: one is waited out, three in a row refuse at once", async (_name, bad) => {
        const repo = ready();
        moving(repo, [bad, { status: "ahead" }]);
        const recovered = await go(repo, { crane: [config(OLDER)] });
        accepted(recovered);
        expect(recovered.craneCalls).toHaveLength(2);
        moving(repo, [bad]);
        const lasting = await go(repo, { crane: [config(OLDER)], extra: { ORBIT_WAIT_MINUTES: "120" } });
        refused(lasting);
        expect(lasting.craneCalls).toHaveLength(3);
      });
    });

    describe("what the message at the deadline says", () => {
      it("behind at the deadline: the earlier build's run probably failed, rerun that one first", async () => {
        const repo = ready();
        moving(repo, [{ status: "behind" }]);
        const result = await go(repo, { crane: [config(OLDER)], extra: { ORBIT_WAIT_MINUTES: "0" } });
        refused(result);
        expect(result.stderr).toContain(OLDER);
        expect(result.stderr).toMatch(/GitHub run/iu);
        expect(result.stderr).toMatch(/fail/iu);
        expect(result.stderr).toMatch(/re-?run/iu);
      });

      const failedReadAtDeadline = async (setup, options) => {
        const repo = ready();
        setup(repo);
        const result = await go(repo, { ...options, extra: { ORBIT_WAIT_MINUTES: "0" } });
        refused(result);
        expect(result.stderr).toMatch(/could not|cannot|can't|unable|failed to/iu);
        expect(result.stderr).toMatch(/read/iu);
        expect(result.stderr).toMatch(/re-?run (this|the current)/iu);
        expect(result.stderr).not.toMatch(/earlier/iu);
        expect(result.stderr).not.toMatch(/probably failed/iu);
        expect(result.stderr).not.toMatch(/re-?run that/iu);
        return result;
      };

      it("crane failing at the deadline: names the read failure and says to rerun this run", async () => {
        await failedReadAtDeadline(() => {}, { crane: [null] });
      });

      it("a GitHub read failing at the deadline: names the read failure and says to rerun this run", async () => {
        await failedReadAtDeadline((repo) => moving(repo, [500]), { crane: [config(OLDER)] });
      });
    });

    // What GHCR may answer that is not a revision. null is a failed crane.
    const BAD_CONFIGS = [
      ["crane fails", null],
      ["the answer is not JSON", "not json"],
      ["the answer is empty", ""],
      ["the answer is JSON null", "null"],
      ["there is no config", "{}"],
      ["the labels are null", JSON.stringify({ config: { Labels: null } })],
      ["the revision label is missing", JSON.stringify({ config: { Labels: { other: PUBLISHED } } })],
      ["the revision label is empty", config("")],
      ["the revision is short", config(PUBLISHED.slice(0, 12))],
      ["the revision is upper case", config("A".repeat(40))],
      ["the revision is not hex", config("z".repeat(40))],
      ["the revision has a second line", config(`${PUBLISHED}\n${PUBLISHED}`)],
    ];
    it.each(BAD_CONFIGS)("%s: one is waited out, three in a row refuse at once", async (_name, bad) => {
      const repo = ready();
      const recovered = await go(repo, { crane: [bad, config(PUBLISHED)] });
      accepted(recovered);
      expect(recovered.craneCalls).toHaveLength(2);
      const lasting = await go(repo, { crane: [bad], extra: { ORBIT_WAIT_MINUTES: "120" } });
      refused(lasting);
      expect(lasting.craneCalls).toHaveLength(3);
    });

    // [name, which read, its answer]; the other read answers normally.
    const BAD_READS = [
      ["GitHub does not know the revision", "commit", 404],
      ["GitHub fails on the revision", "commit", 500],
      ["the revision's answer is not JSON", "commit", "not json"],
      ["the revision's answer is a list", "commit", []],
      ["the revision's answer has no tree", "commit", { sha: OLDER }],
      ["the revision's tree is not an id", "commit", { sha: OLDER, tree: { sha: "HEAD" } }],
      ["GitHub does not know the branch", "branch", 404],
      ["GitHub fails on the branch", "branch", 500],
      ["the branch's answer is not JSON", "branch", "not json"],
      ["the branch's answer has no commit", "branch", { name: REF }],
      ["the branch's answer has no tree", "branch", { name: REF, commit: { sha: NEWER } }],
      ["the branch's head is not a commit id", "branch", branchAnswer("main", OTHER_TREE)],
      ["the branch's head is missing", "branch", branchAnswer(undefined, OTHER_TREE)],
      ["the branch's tree is not an id", "branch", branchAnswer(NEWER, "none")],
    ];
    it.each(BAD_READS)("%s: one poll of it is waited out, three in a row refuse at once", async (_name, read, bad) => {
      const repo = ready();
      serveSource(repo, { [read]: () => bad });
      const lasting = await go(repo, { crane: [config(OLDER)], extra: { ORBIT_WAIT_MINUTES: "120" } });
      refused(lasting);
      expect(lasting.craneCalls).toHaveLength(3);
      serveSource(repo, { [read]: (name) => (name === PUBLISHED ? { sha: name, tree: { sha: treeOf(repo) } } : bad) });
      const recovered = await go(repo, { crane: [config(OLDER), config(PUBLISHED)] });
      accepted(recovered);
      expect(recovered.craneCalls).toHaveLength(2);
    });

    it("counts a good poll as a reset: fail, fail, behind, fail, fail, then equal is accepted", async () => {
      const repo = ready();
      const result = await go(repo, { crane: [null, null, config(OLDER), null, null, config(PUBLISHED)] });
      accepted(result);
      expect(result.craneCalls).toHaveLength(6);
    });

    it("never accepts on a failed read when the budget is spent", async () => {
      const repo = ready();
      const result = await go(repo, { crane: [null], extra: { ORBIT_WAIT_MINUTES: "0" } });
      refused(result);
      expect(result.craneCalls.length).toBeGreaterThanOrEqual(1);
    });

    it.each([
      ["ORBIT_SOURCE_REPO", null],
      ["ORBIT_SOURCE_REPO", ""],
      ["ORBIT_SOURCE_REPO", "orbit"],
      ["ORBIT_SOURCE_REPO", "example-owner/orbit/more"],
      ["ORBIT_SOURCE_REPO", "example-owner/orbit?x=1"],
      ["ORBIT_GHCR_IMAGE", null],
      ["ORBIT_GHCR_IMAGE", ""],
      ["ORBIT_GHCR_IMAGE", `${GHCR_IMAGE}:preview`],
      ["ORBIT_GHCR_IMAGE", `${GHCR_IMAGE}@${DIGEST}`],
      ["ORBIT_GHCR_IMAGE", "--insecure"],
      ["ORBIT_GHCR_IMAGE", "ghcr.io/example owner/orbit"],
    ])("%s = %j: refuses by name, with no output and no read", async (name, value) => {
      const repo = ready();
      const result = await go(repo, { extra: { [name]: value } });
      refused(result);
      expect(result.stderr).toContain(name);
      expect(result.craneCalls).toEqual([]);
      expect(sourceReads()).toEqual([]);
    });

    it("a normal handoff needs neither input and never looks at GHCR", async () => {
      const repo = checkout("both");
      stage({ files: defaultFiles(evidenceFor({ commit: repo.head })), completeCommit: repo.head, tag: `handoff-${repo.head}` });
      const result = await go(repo, { extra: { ORBIT_SOURCE_REPO: null, ORBIT_GHCR_IMAGE: null } });
      expect(result.status, result.stderr).toBe(0);
      expect(result.outputs.digest).toBe(DIGEST);
      expect(result.craneCalls).toEqual([]);
      expect(sourceReads()).toEqual([]);
    });

    it("gives the token to GitHub's API only: not to crane, not on a command line, not in the output", async () => {
      const repo = ready();
      const result = await go(repo, { crane: [config(OLDER), config(PUBLISHED)] });
      accepted(result);
      expect(result.craneCalls).toHaveLength(2);
      expect(result.craneCalls.flat().join(" ")).not.toContain(FAKE_TOKEN);
      expect(result.craneEnv).toContain("PATH=");
      expect(result.craneEnv).not.toContain(FAKE_TOKEN);
      expect(result.curlCalls.length).toBeGreaterThan(0);
      expect(result.curlCalls.flat().join(" ")).not.toContain(FAKE_TOKEN);
      expect(result.stdout + result.stderr).not.toContain(FAKE_TOKEN);
      expect(fake.requests.every((r) => r.authorized)).toBe(true);
    });

    it("only ever reads: GET, from the handoff repository and Orbit's own", async () => {
      const repo = ready();
      const result = await go(repo, { crane: [config(OLDER), config(PUBLISHED)] });
      accepted(result);
      expect(sourceReads("git/commits/")).toHaveLength(2);
      expect(sourceReads("branches/")).toHaveLength(1);
      expect(fake.mutations()).toEqual([]);
      expect(fake.outsideRepository()).toEqual(sourceReads());
    });
  });

  describe("size limits (gate 2)", () => {
    const LIMIT = 1024 * 1024;
    const pad = (doc, size) => {
      const base = JSON.stringify({ ...doc, pad: "" });
      return JSON.stringify({ ...doc, pad: "x".repeat(size - base.length) });
    };
    const replaceComplete = (release, size) => {
      const asset = release.assets.find((a) => a.name === "handoff-complete.json");
      asset.content = Buffer.from(pad(JSON.parse(asset.content.toString("utf8")), size));
      expect(asset.content.length).toBe(size);
    };

    // The last one wraps round to a small number in the shell's 64-bit arithmetic.
    it.each([LIMIT + 1, 1e12, 2 ** 64 + 4096])("refuses an already-published.json listed as %d bytes without downloading it", async (size) => {
      const repo = checkout("both");
      stageAlready(repo.head, { lie: { size } });
      const result = await go(repo);
      expect(result.status).not.toBe(0);
      expect(result.rawOutput).toBe("");
      expect(downloaded("handoff-complete.json")).toBe(true);
      expect(downloaded(FILE)).toBe(false);
    });

    it("accepts an already-published.json of exactly 1 MiB", async () => {
      const repo = checkout("both");
      const base = { commit: repo.head, alreadyPublished: true };
      stageAlready(repo.head, { content: JSON.parse(pad(base, LIMIT)) });
      const result = await go(repo);
      expect(result.status, result.stderr).toBe(0);
      expect(result.rawOutput).toBe("already_published=true\n");
    });

    it("refuses a handoff-complete.json over 1 MiB, and takes one of exactly 1 MiB", async () => {
      const { release } = stage();
      replaceComplete(release, LIMIT);
      const fits = await run();
      expect(fits.status, fits.stderr).toBe(0);
      replaceComplete(release, LIMIT + 1);
      const over = await run();
      expect(over.status).not.toBe(0);
      expect(over.rawOutput).toBe("");
    });

    // The --max-filesize of every download of the named asset.
    const limitsOf = (result, name) => {
      const id = fake.releases.flatMap((r) => r.assets).find((a) => a.name === name).id;
      const calls = result.curlCalls.filter((call) => call.some((arg) => arg.endsWith(`/releases/assets/${id}`)));
      expect(calls.length, name).toBeGreaterThan(0);
      return calls.map((call) => {
        const at = call.indexOf("--max-filesize");
        return at === -1 ? null : call[at + 1];
      });
    };

    it("an image over 1 MiB still arrives whole", async () => {
      const files = { ...defaultFiles(), [IMAGE]: Buffer.alloc(LIMIT + 1, 7) };
      stage({ files });
      const result = await run({ extra: { ORBIT_FETCH_IMAGE: "1", ORBIT_FETCH_LAUNCHER_ASSETS: "1" } });
      expect(result.status, result.stderr).toBe(0);
      expect(readFileSync(result.outputs.image_archive).equals(files[IMAGE])).toBe(true);
    });

    /*
     * D-R1 (#2148): every wanted file is fetched with the size handoff-complete.json
     * lists for it as the limit.
     * Already covered above and not repeated: a listed size over 1 MiB for
     * already-published.json is refused before any download, and
     * handoff-complete.json keeps its 1 MiB limit.
     */
    const ALL = { ORBIT_FETCH_IMAGE: "1", ORBIT_FETCH_LAUNCHER_ASSETS: "1" };
    const REGULAR = ["gitlab-tested-image.json", IMAGE, ...LAUNCHER];
    const CASES = [...REGULAR, FILE];

    // Stages the one file and runs the script for it; `change` turns the served
    // bytes into something other than what is listed.
    async function runWith(name, change = (content) => content, { chunked = false } = {}) {
      if (name === FILE) {
        const repo = checkout("both");
        const release = stageAlready(repo.head);
        const asset = release.assets.find((a) => a.name === FILE);
        asset.content = change(asset.content);
        asset.chunked = chunked;
        return go(repo);
      }
      const { release } = stage();
      const asset = release.assets.find((a) => a.name === name);
      asset.content = change(asset.content);
      asset.chunked = chunked;
      return run({ extra: ALL });
    }
    const nothingKept = (result, name) => {
      expect(result.status).not.toBe(0);
      expect(result.rawOutput).toBe("");
      expect(existsSync(join(result.evidenceDir, name)), name).toBe(false);
    };
    const said = (result) => result.stdout + result.stderr;
    const bigger = (content) => Buffer.concat([content, Buffer.from(" and more bytes than listed")]);

    it("curl gets the listed size as the limit for every wanted file", async () => {
      const files = { ...defaultFiles(), [IMAGE]: Buffer.alloc(LIMIT + 1, 7) };
      stage({ files });
      const result = await run({ extra: ALL });
      expect(result.status, result.stderr).toBe(0);
      for (const name of REGULAR) expect(limitsOf(result, name), name).toEqual([String(files[name].length)]);
      expect(limitsOf(result, "handoff-complete.json")).toEqual([String(LIMIT)]);
    });

    it("curl gets the listed size as the limit for already-published.json", async () => {
      const repo = checkout("both");
      stageAlready(repo.head);
      const result = await go(repo);
      expect(result.status, result.stderr).toBe(0);
      expect(limitsOf(result, FILE)).toEqual([String(JSON.stringify({ commit: repo.head, alreadyPublished: true }).length)]);
    });

    it.each(CASES)("refuses a %s larger than listed, the server declaring its length", async (name) => {
      const result = await runWith(name, bigger);
      nothingKept(result, name);
      expect(said(result)).toContain(name);
      // Refused by the limit, before the bytes are fetched, not by the checksum.
      expect(said(result)).not.toContain("not the file GitLab listed");
    });

    it.each(CASES)("refuses a %s larger than listed, the server declaring no length, for its size", async (name) => {
      const result = await runWith(name, bigger, { chunked: true });
      nothingKept(result, name);
      expect(said(result)).toContain(name);
      // Not through the checksum check, which would also catch these bytes.
      expect(said(result)).not.toContain("not the file GitLab listed");
      expect(said(result)).toMatch(/bytes allowed|could not download/u);
    });

    it.each(CASES)("refuses a %s smaller than listed as not the file GitLab listed", async (name) => {
      const result = await runWith(name, (content) => content.subarray(0, content.length - 1));
      nothingKept(result, name);
      expect(said(result)).toContain("not the file GitLab listed");
    });

    it.each(CASES)("refuses a %s of the listed size with other bytes as not the file GitLab listed", async (name) => {
      const result = await runWith(name, (content) => Buffer.alloc(content.length, 0x7a));
      nothingKept(result, name);
      expect(said(result)).toContain("not the file GitLab listed");
    });

    // curl reads a limit of 0 as no limit, so such a size is refused before the download.
    it.each([IMAGE, FILE].flatMap((name) => [0, "0010"].map((size) => [name, size])))("refuses %s listed with size %j before downloading it", async (name, size) => {
      let result;
      if (name === FILE) {
        const repo = checkout("both");
        stageAlready(repo.head, { lie: { size } });
        result = await go(repo);
      } else {
        const { release } = stage();
        const complete = release.assets.find((a) => a.name === "handoff-complete.json");
        const doc = JSON.parse(complete.content.toString("utf8"));
        doc.assets.find((a) => a.name === name).size = size;
        complete.content = Buffer.from(JSON.stringify(doc));
        result = await run({ extra: ALL });
      }
      nothingKept(result, name);
      expect(said(result)).toContain(name);
      expect(downloaded(name)).toBe(false);
    });

    it.each(CASES)("takes a %s of exactly the listed size", async (name) => {
      const result = await runWith(name);
      expect(result.status, result.stderr).toBe(0);
      expect(result.rawOutput).not.toBe("");
      expect(existsSync(join(result.evidenceDir, name)), name).toBe(true);
    });
  });
});
