/**
 * The commit-and-push half of scripts/ci/repin-base-image.sh, exercised
 * without a real token or registry (#1020's Debt).
 *
 * #1020 itself was `set -Eeuo pipefail` tripping on
 * `$($packages_stale && printf ...)` while building the commit message: when
 * packages were NOT stale (the common case) that substitution's own exit
 * status was 1, so the assignment failed and the script died silently, right
 * after logging "nothing stale; the build may proceed" and before `git
 * commit` ever ran. `--red` only self-tests the digest comparison; nothing
 * exercised the commit-and-push half at all, so the fix (an `if`, not `&&`,
 * landed in !928) shipped with no regression test.
 *
 * This drives the real script end to end, past corroboration, the
 * commit-message build, `git commit`, and `git push`, against a scratch git
 * repository and a local bare repository standing in for the GitLab remote.
 * Three testing seams make that possible without a token, docker or a
 * network: BASE_IMAGE_DIGEST_FILE and BASE_IMAGE_PACKAGES_SIMULATION already
 * existed; BASE_IMAGE_MANIFEST_SIMULATION, BASE_REPIN_PUSH_URL and
 * BASE_REPIN_STOP_AFTER_PUSH were added alongside this file. None of the five
 * are set by .gitlab-ci.yml, so production behaviour is unchanged.
 *
 * Both values of packages_stale are run, because #1020 only bit on one of
 * them -- a suite that only tried the stale case would have stayed green
 * throughout.
 *
 * Uses node:test, not vitest globals, like the other script-driving suites
 * (scripts/compose-project-name-resolution.test.mjs, #921). Run standalone:
 * `node --test scripts/ci/repin-base-image.test.mjs`.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";

import { failOnProcessDeadline, processGuard } from "../process-budget.mjs";

// Commits here are in throwaway repositories: keep this machine's git settings,
// and so its commit hook, out of them (#1990; vitest files get this from
// tests/support/throwaway-git.ts, which node's own runner does not load).
process.env.GIT_CONFIG_GLOBAL = "/dev/null";
process.env.GIT_CONFIG_NOSYSTEM = "1";

const scriptSource = readFileSync(join(import.meta.dirname, "repin-base-image.sh"), "utf8");
// The script sources the shared release patterns from <repo>/scripts (#1363).
const patternsSource = readFileSync(join(import.meta.dirname, "..", "release-metadata-patterns.sh"), "utf8");

const scratchDirs = [];

afterEach(() => {
  while (scratchDirs.length > 0) {
    rmSync(scratchDirs.pop(), { recursive: true, force: true });
  }
});

function scratchDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  scratchDirs.push(dir);
  return dir;
}

function digest(seed) {
  return `sha256:${String(seed).padStart(64, "0")}`;
}

function runGit(cwd, args) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} in ${cwd} failed: ${result.stderr}`);
  }
  return result.stdout;
}

const IMAGE_TAG = "ghcr.io/tomlawesome/orbit-repin-test:latest";
const IMAGE_NAME = "ghcr.io/tomlawesome/orbit-repin-test";
const OLD_PLATFORM_DIGEST = digest(1); // Currently pinned in the Dockerfile.
const OLD_INDEX_DIGEST = digest(2); // Currently pinned in the policy file.
const NEW_INDEX_DIGEST = digest(3); // The artifact's trusted digest: differs from OLD_INDEX_DIGEST so axis 1 reports "moved".
const NEW_PLATFORM_DIGEST = digest(4); // What the live tag's index resolves linux/amd64 to; what actually gets pinned.

/**
 * A scratch git repository laid out the way repin-base-image.sh's own
 * `repo_dir` resolution needs: the script computes its repo root from its own
 * `BASH_SOURCE`, two directories up, so the script must live at
 * `<repo>/scripts/ci/repin-base-image.sh` for the git operations inside it
 * (checkout, add, commit, push) to land in the scratch repo rather than this
 * checkout.
 */
function deployRepinRepo({ dockerfile } = {}) {
  const repoDir = scratchDir("orbit-repin-repo-");
  mkdirSync(join(repoDir, "scripts", "ci"), { recursive: true });
  mkdirSync(join(repoDir, ".github"), { recursive: true });
  writeFileSync(join(repoDir, "scripts", "ci", "repin-base-image.sh"), scriptSource);
  writeFileSync(join(repoDir, "scripts", "release-metadata-patterns.sh"), patternsSource);
  writeFileSync(
    join(repoDir, "Dockerfile"),
    dockerfile ?? `FROM ${IMAGE_TAG}@${OLD_PLATFORM_DIGEST} AS base\n`,
  );
  writeFileSync(
    join(repoDir, ".github", "supply-chain-policy.json"),
    `${JSON.stringify(
      {
        containerImages: [
          {
            tag: IMAGE_TAG,
            reference: `${IMAGE_TAG}@${OLD_PLATFORM_DIGEST}`,
            indexDigest: OLD_INDEX_DIGEST,
            resolvedOn: "2026-01-01",
          },
        ],
      },
      null,
      2,
    )}\n`,
  );

  runGit(repoDir, ["init", "--quiet", "--initial-branch=work"]);
  runGit(repoDir, ["config", "user.email", "test@example.invalid"]);
  runGit(repoDir, ["config", "user.name", "Test"]);
  // Only what the script edits (#1523). The script itself needs to be on
  // disk for BASH_SOURCE, never tracked: committing a copy of it put its own
  // lines in front of the host's commit gates.
  runGit(repoDir, ["add", "--", "Dockerfile", ".github/supply-chain-policy.json"]);
  runGit(repoDir, ["commit", "--quiet", "-m", "initial"]);

  return repoDir;
}

function deployBareRemote() {
  const bareDir = scratchDir("orbit-repin-bare-");
  runGit(bareDir, ["init", "--quiet", "--bare"]);
  return bareDir;
}

function deployStubCheckScript() {
  const dir = scratchDir("orbit-repin-check-stub-");
  const path = join(dir, "check-stub.sh");
  writeFileSync(path, "#!/usr/bin/env bash\nexit 0\n");
  return path;
}

const MANIFEST_SIMULATION = JSON.stringify({
  mediaType: "application/vnd.oci.image.index.v1+json",
  digest: NEW_INDEX_DIGEST,
  manifests: [{ platform: { os: "linux", architecture: "amd64" }, digest: NEW_PLATFORM_DIGEST }],
});

const PACKAGES_SIMULATION_CURRENT = "OK: nothing to upgrade\n";
const PACKAGES_SIMULATION_STALE = "(1/2) Upgrading musl (1.2.3-r0 -> 1.2.4-r0)\n(2/2) Upgrading busybox (1.36.0-r0 -> 1.36.1-r0)\n";

/**
 * Runs the real script (a copy, from `repoDir`) against a local bare
 * repository standing in for the GitLab remote, with a fake token and no
 * network reachable at all: BASE_IMAGE_DIGEST_FILE stands in for the
 * CI_JOB_TOKEN artifact fetch, BASE_IMAGE_MANIFEST_SIMULATION for `docker
 * buildx imagetools inspect`, BASE_IMAGE_PACKAGES_SIMULATION for the `docker
 * run` packages probe, and CHECK_SCRIPT for the freshness-gate verification
 * -- none of which this test needs to re-prove, all of which have their own
 * coverage elsewhere.
 */
function runRepin({
  repoDir,
  bareDir,
  packagesStale,
  artifactDigest = NEW_INDEX_DIGEST,
  manifestSimulation = MANIFEST_SIMULATION,
  mergeRequestApi,
  token = "fake-test-token",
}) {
  const digestFile = join(repoDir, "trusted-digest.txt");
  writeFileSync(digestFile, `${IMAGE_NAME}@${artifactDigest}`);

  const env = {
    PATH: process.env.PATH,
    HOME: process.env.HOME ?? tmpdir(),
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    CHECK_SCRIPT: deployStubCheckScript(),
    BASE_IMAGE_DIGEST_FILE: digestFile,
    BASE_IMAGE_MANIFEST_SIMULATION: manifestSimulation,
    BASE_IMAGE_PACKAGES_SIMULATION: packagesStale ? PACKAGES_SIMULATION_STALE : PACKAGES_SIMULATION_CURRENT,
    BASE_REPIN_TOKEN: token,
    BASE_REPIN_PUSH_URL: bareDir,
    BASE_REPIN_STOP_AFTER_PUSH: "1",
    CI_PROJECT_ID: "49",
    CI_PROJECT_PATH: "ai/orbit",
    CI_SERVER_HOST: "gitlab.example.invalid",
  };
  if (mergeRequestApi) {
    // Run past the push into the merge-request half, against a stub curl.
    delete env.BASE_REPIN_STOP_AFTER_PUSH;
    env.PATH = `${mergeRequestApi.binDir}:${env.PATH}`;
    env.CI_API_V4_URL = API_URL;
    env.CI_PIPELINE_URL = "https://gitlab.example.invalid/ai/orbit/-/pipelines/1";
    env.CURL_STUB_LOG = mergeRequestApi.logPath;
    env.CURL_STUB_OPEN_MRS = JSON.stringify(mergeRequestApi.openMergeRequests);
    env.CURL_STUB_PUT_STATUS = String(mergeRequestApi.putStatus ?? 200);
  }

  return failOnProcessDeadline(
    spawnSync("bash", [join(repoDir, "scripts", "ci", "repin-base-image.sh")], {
      cwd: repoDir,
      encoding: "utf8",
      env,
      ...processGuard(),
    }),
    { label: "repin-base-image.sh" },
  );
}

function pushedCommitMessage(bareDir, branch = "chore/base-image-repin") {
  return runGit(bareDir, ["log", "-1", `--format=%B`, branch]);
}

function pushedDockerfile(bareDir, branch = "chore/base-image-repin") {
  return runGit(bareDir, ["show", `${branch}:Dockerfile`]);
}

for (const packagesStale of [true, false]) {
  describe(`repin-base-image.sh commits and pushes to a local bare repo (packages_stale=${packagesStale})`, () => {
    it("commits the re-pin and pushes it, exiting 0", () => {
      const repoDir = deployRepinRepo();
      const bareDir = deployBareRemote();

      const result = runRepin({ repoDir, bareDir, packagesStale });

      assert.equal(result.status, 0, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
      assert.match(result.stdout, /BASE_REPIN_STOP_AFTER_PUSH set: stopping after the push/u);

      const dockerfile = pushedDockerfile(bareDir);
      assert.equal(dockerfile, `FROM ${IMAGE_TAG}@${NEW_PLATFORM_DIGEST} AS base\n`);

      const message = pushedCommitMessage(bareDir);
      assert.match(message, new RegExp(`Re-pin the Orbit base image to ${NEW_PLATFORM_DIGEST}`, "u"));
      if (packagesStale) {
        assert.match(message, /Packages inside the new image were still reported behind at build time; see #706\./u);
      } else {
        assert.doesNotMatch(message, /Packages inside the new image were still reported behind/u);
      }
    });
  });
}

describe("repin-base-image.sh with the registry named by a Dockerfile build arg (#1101)", () => {
  it("re-pins only the digest, in both stages, and leaves the build arg reference intact", () => {
    const argForm = (digestValue) =>
      [
        "ARG BASE_IMAGE_REGISTRY=ghcr.io/tomlawesome",
        `FROM \${BASE_IMAGE_REGISTRY}/orbit-repin-test:latest@${digestValue} AS base`,
        `FROM \${BASE_IMAGE_REGISTRY}/orbit-repin-test:latest@${digestValue} AS runner`,
        "",
      ].join("\n");
    const repoDir = deployRepinRepo({ dockerfile: argForm(OLD_PLATFORM_DIGEST) });
    const bareDir = deployBareRemote();

    const result = runRepin({ repoDir, bareDir, packagesStale: false });

    assert.equal(result.status, 0, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
    assert.equal(pushedDockerfile(bareDir), argForm(NEW_PLATFORM_DIGEST));
  });
});

describe("repin-base-image.sh clears the runner's inherited auth header before pushing (#1081)", () => {
  it("removes every http.*.extraheader from the checkout, naming each without printing its value", () => {
    const repoDir = deployRepinRepo();
    const bareDir = deployBareRemote();

    // What GitLab Runner leaves in /builds/<project>/.git/config. The value
    // shape is the runner's: a base64 basic-auth blob carrying CI_JOB_TOKEN.
    const key = "http.https://gitlab.example.invalid.extraheader";
    const secret = "AUTHORIZATION: Basic Z2l0bGFiLWNpLXRva2VuOmpvYi10b2tlbi12YWx1ZQ==";
    runGit(repoDir, ["config", "--add", key, secret]);

    const result = runRepin({ repoDir, bareDir, packagesStale: false });

    assert.equal(result.status, 0, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);

    // The header is gone, so nothing but the credential helper can
    // authenticate the push. This is the assertion that fails without the fix.
    const remaining = spawnSync("git", ["config", "--name-only", "--get-regexp", "^http\\..*\\.extraheader$"], {
      cwd: repoDir,
      encoding: "utf8",
    });
    assert.equal(remaining.stdout.trim(), "", `an inherited auth header survived: ${remaining.stdout}`);

    // Named in the log, so a future 403 can be told apart from this one.
    assert.match(result.stdout, /clearing an inherited git auth header before the push: http\./u);

    // Never the value: it is a working job token.
    assert.doesNotMatch(result.stdout + result.stderr, /Z2l0bGFiLWNpLXRva2Vu/u);
  });
});

// #1483: the base image is published by a plain `docker push` of one image, so
// its tag resolves to a single image manifest, not an index. The artifact's
// digest is then the manifest's own digest, pinned directly.
const SINGLE_MANIFEST_DIGEST = digest(5);

function singleManifestSimulation(manifestDigest) {
  return JSON.stringify({
    schemaVersion: 2,
    mediaType: "application/vnd.oci.image.manifest.v1+json",
    digest: manifestDigest,
    config: { mediaType: "application/vnd.oci.image.config.v1+json", digest: digest(6), size: 100 },
    layers: [{ mediaType: "application/vnd.oci.image.layer.v1.tar+gzip", digest: digest(7), size: 200 }],
  });
}

describe("repin-base-image.sh with a tag that resolves to a single image manifest (#1483)", () => {
  it("accepts a single manifest matching the artifact and pins its digest in the Dockerfile", () => {
    const repoDir = deployRepinRepo();
    const bareDir = deployBareRemote();

    const result = runRepin({
      repoDir,
      bareDir,
      packagesStale: false,
      artifactDigest: SINGLE_MANIFEST_DIGEST,
      manifestSimulation: singleManifestSimulation(SINGLE_MANIFEST_DIGEST),
    });

    assert.equal(result.status, 0, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
    assert.doesNotMatch(result.stderr, /not a multi-platform index/u);
    assert.equal(pushedDockerfile(bareDir), `FROM ${IMAGE_TAG}@${SINGLE_MANIFEST_DIGEST} AS base\n`);
  });

  it("records the pinned digest as indexDigest in the supply-chain policy", () => {
    const repoDir = deployRepinRepo();
    const bareDir = deployBareRemote();

    const result = runRepin({
      repoDir,
      bareDir,
      packagesStale: false,
      artifactDigest: SINGLE_MANIFEST_DIGEST,
      manifestSimulation: singleManifestSimulation(SINGLE_MANIFEST_DIGEST),
    });

    assert.equal(result.status, 0, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
    const policy = JSON.parse(runGit(bareDir, ["show", "chore/base-image-repin:.github/supply-chain-policy.json"]));
    const entry = policy.containerImages.find((image) => image.tag === IMAGE_TAG);
    assert.equal(entry.indexDigest, SINGLE_MANIFEST_DIGEST);
    assert.equal(entry.reference, `${IMAGE_TAG}@${SINGLE_MANIFEST_DIGEST}`);
  });

  it("refuses a single manifest whose digest differs from the artifact, pushing nothing", () => {
    const repoDir = deployRepinRepo();
    const bareDir = deployBareRemote();

    const result = runRepin({
      repoDir,
      bareDir,
      packagesStale: false,
      artifactDigest: SINGLE_MANIFEST_DIGEST,
      manifestSimulation: singleManifestSimulation(digest(8)),
    });

    assert.equal(result.status, 2, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
    // Refused for the digest mismatch, not because a single manifest is unsupported.
    assert.doesNotMatch(result.stderr, /not a multi-platform index/u);
    assert.equal(runGit(bareDir, ["branch", "--list"]).trim(), "");
  });
});

// Proves this suite would have caught #1020: with the original
// `$($packages_stale && printf ...)` form restored, the packages_stale=false
// run must fail under `set -e` exactly the way the bug report describes --
// silently, right after axis 2's log line, before `git commit`. See the
// commit message for the before/after run this test was written against.

const API_URL = "https://gitlab.example.invalid/api/v4";
const MR_BRANCH = "chore/base-image-repin";

// A `curl` that never touches the network: records each call (method, URL,
// arguments, and the contents of `name@file` data, which the script deletes
// afterwards) as a JSON line, and answers canned JSON per method and URL.
// Header files are not recorded, so the token never reaches the log.
const CURL_STUB = `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
let method = "";
let getMode = false;
let url = "";
const data = [];
for (let i = 0; i < args.length; i += 1) {
  const a = args[i];
  if (a === "-X") { method = args[++i]; continue; }
  if (a === "-G") { getMode = true; continue; }
  if (a === "--data-urlencode" || a === "--data" || a === "-d" || a === "--data-raw" || a === "--form-string") {
    const v = args[++i];
    const at = v.indexOf("@");
    const eq = v.indexOf("=");
    if (at > 0 && (eq < 0 || at < eq)) {
      data.push({ name: v.slice(0, at), value: fs.readFileSync(v.slice(at + 1), "utf8") });
    } else if (eq >= 0) {
      data.push({ name: v.slice(0, eq), value: v.slice(eq + 1) });
    } else {
      data.push({ name: "", value: v });
    }
    continue;
  }
  if (a === "--header" || a === "-H" || a === "--max-time") { i += 1; continue; }
  if (/^https?:/.test(a)) url = a;
}
if (!method) method = getMode || data.length === 0 ? "GET" : "POST";
fs.appendFileSync(process.env.CURL_STUB_LOG, JSON.stringify({ method, url, args, data }) + "\\n");
const path = url.replace(/^https?:\\/\\/[^/]+\\/api\\/v4/, "");
const out = (body) => { process.stdout.write(JSON.stringify(body)); process.exit(0); };
if (method === "GET" && path === "/user") out({ id: 7, username: "base-repin-bot" });
if (method === "GET" && /^\\/projects\\/[^/]+\\/merge_requests$/.test(path)) out(JSON.parse(process.env.CURL_STUB_OPEN_MRS));
if (method === "POST" && /^\\/projects\\/[^/]+\\/merge_requests$/.test(path)) out({ iid: 99 });
if (method === "PUT" && /^\\/projects\\/[^/]+\\/merge_requests\\/[0-9]+$/.test(path)) {
  const status = Number(process.env.CURL_STUB_PUT_STATUS);
  if (status >= 400) { process.stderr.write("curl: (22) The requested URL returned error: " + status + "\\n"); process.exit(22); }
  out({ iid: Number(path.split("/").pop()) });
}
process.stderr.write("curl stub: unexpected request " + method + " " + url + "\\n");
process.exit(22);
`;

function deployMergeRequestApi({ openMergeRequests, putStatus }) {
  const binDir = scratchDir("orbit-repin-curl-stub-");
  const curlPath = join(binDir, "curl");
  writeFileSync(curlPath, CURL_STUB);
  chmodSync(curlPath, 0o755);
  return { binDir, logPath: join(binDir, "calls.jsonl"), openMergeRequests, putStatus };
}

function curlCalls(api) {
  if (!existsSync(api.logPath)) return [];
  return readFileSync(api.logPath, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

const mergeRequestWrites = (api, method) =>
  curlCalls(api).filter((call) => call.method === method && /\/merge_requests(\/\d+)?$/u.test(call.url));

const fieldOf = (call, name) => call.data.find((entry) => entry.name === name)?.value;

function runWithMergeRequests({ openMergeRequests, putStatus, token } = {}) {
  const repoDir = deployRepinRepo();
  const bareDir = deployBareRemote();
  const api = deployMergeRequestApi({ openMergeRequests, putStatus });
  const result = runRepin({ repoDir, bareDir, packagesStale: false, mergeRequestApi: api, token });
  return { api, result };
}

const EXPECTED_TITLE = `Re-pin the Orbit base image to ${NEW_PLATFORM_DIGEST}`;
const STALE_TITLE = `Re-pin the Orbit base image to ${digest(9)}`;
const STALE_DESCRIPTION = `Re-pins the Orbit base image to \`${digest(9)}\` (linux/amd64).\n`;

// What a newly created merge request gets for this digest: the POST body of a
// run that finds none open.
function createdMergeRequestText() {
  const { api, result } = runWithMergeRequests({ openMergeRequests: [] });
  assert.equal(result.status, 0, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
  const [post] = mergeRequestWrites(api, "POST");
  assert.ok(post, "the creation run sent no POST");
  return { title: fieldOf(post, "title"), description: fieldOf(post, "description") };
}

function assertUpdatedToCreationText(openMergeRequest) {
  const created = createdMergeRequestText();
  assert.equal(created.title, EXPECTED_TITLE);
  assert.ok(created.description.includes(NEW_PLATFORM_DIGEST));

  const { api, result } = runWithMergeRequests({ openMergeRequests: [openMergeRequest] });
  const logged = `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`;
  assert.equal(result.status, 0, logged);
  const puts = mergeRequestWrites(api, "PUT");
  assert.equal(puts.length, 1, `expected exactly one PUT, got ${puts.length}\n${logged}`);
  assert.equal(puts[0].url, `${API_URL}/projects/49/merge_requests/${openMergeRequest.iid}`);
  assert.equal(fieldOf(puts[0], "title"), created.title);
  assert.equal(fieldOf(puts[0], "description"), created.description);
  assert.equal(mergeRequestWrites(api, "POST").length, 0);
}

describe("repin-base-image.sh keeps an open merge request in step with the digest it pins", () => {
  it("PUTs the new title and description when both name an older digest", () => {
    assertUpdatedToCreationText({ iid: 12, title: STALE_TITLE, description: STALE_DESCRIPTION });
  });

  it("PUTs the new title and description when only the description is stale", () => {
    assertUpdatedToCreationText({
      iid: 12,
      title: EXPECTED_TITLE,
      description: `Re-pins from \`${OLD_PLATFORM_DIGEST}\` to \`${digest(9)}\`.\n`,
    });
  });

  it("PUTs the new title and description when only the title is stale", () => {
    assertUpdatedToCreationText({
      iid: 12,
      title: STALE_TITLE,
      description: `Re-pins to \`${NEW_PLATFORM_DIGEST}\`.\n`,
    });
  });

  it("sends no PUT and no POST when title and description already name the digest", () => {
    const { api, result } = runWithMergeRequests({
      openMergeRequests: [
        {
          iid: 12,
          title: EXPECTED_TITLE,
          description: `Re-pins to \`${NEW_PLATFORM_DIGEST}\`.\n\nA note people added.\n`,
        },
      ],
    });
    assert.equal(result.status, 0, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
    assert.equal(mergeRequestWrites(api, "PUT").length, 0);
    assert.equal(mergeRequestWrites(api, "POST").length, 0);
  });

  it("creates the merge request with one POST and no PUT when none is open", () => {
    const { api, result } = runWithMergeRequests({ openMergeRequests: [] });
    assert.equal(result.status, 0, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
    assert.equal(mergeRequestWrites(api, "PUT").length, 0);
    const posts = mergeRequestWrites(api, "POST");
    assert.equal(posts.length, 1);
    assert.equal(posts[0].url, `${API_URL}/projects/49/merge_requests`);
    assert.equal(fieldOf(posts[0], "title"), EXPECTED_TITLE);
    assert.equal(fieldOf(posts[0], "source_branch"), MR_BRANCH);
    assert.equal(fieldOf(posts[0], "target_branch"), "dev");
    assert.equal(fieldOf(posts[0], "labels"), "security,dependencies");
    assert.equal(fieldOf(posts[0], "remove_source_branch"), "true");
    const description = fieldOf(posts[0], "description");
    assert.ok(description.includes(NEW_PLATFORM_DIGEST));
    assert.ok(description.includes(OLD_PLATFORM_DIGEST));
  });

  it("exits non-zero when the PUT fails", () => {
    const { api, result } = runWithMergeRequests({
      openMergeRequests: [{ iid: 12, title: STALE_TITLE, description: STALE_DESCRIPTION }],
      putStatus: 500,
    });
    assert.equal(mergeRequestWrites(api, "PUT").length, 1, "no PUT was sent");
    assert.notEqual(result.status, 0, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
  });

  it("never shows the token in a curl argument, on stdout or on stderr", () => {
    const token = "fake-token-that-must-not-show";
    const { api, result } = runWithMergeRequests({
      openMergeRequests: [{ iid: 12, title: STALE_TITLE, description: STALE_DESCRIPTION }],
      token,
    });
    assert.equal(mergeRequestWrites(api, "PUT").length, 1, "no PUT was sent");
    const calls = curlCalls(api);
    assert.ok(calls.length > 0);
    assert.ok(calls.every((call) => !JSON.stringify(call).includes(token)));
    assert.ok(!result.stdout.includes(token));
    assert.ok(!result.stderr.includes(token));
  });
});
