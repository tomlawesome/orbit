import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";

import { describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS, failOnProcessDeadline, processGuard } from "./process-budget.mjs";

/*
 * scripts/ci/publish-channel.sh is the publication half of the #661 split:
 * it may only consume validation evidence, never produce it. Driven under
 * bash against stub docker and a stub verifier (the promote-stable.test.mjs
 * pattern); the shared verifier's own refusals have crafted-input tests in
 * scripts/verify-validation-evidence.test.mjs, so the stub here only proves
 * the call site -- right inputs in, refusals out with message and exit code
 * intact -- plus this script's own refusals around it. `node` is real: the
 * script runs the repository's actual supply-chain policy validation.
 */
vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS });

const script = new URL("./ci/publish-channel.sh", import.meta.url).pathname;

const IMAGE = "registry.tomlawson.io/ai/orbit";
const DIGEST = `sha256:${"1".repeat(64)}`;
const OTHER_DIGEST = `sha256:${"2".repeat(64)}`;
const COMMIT = "a".repeat(40);
const VERSION = "v1.4.0-preview.1";

const REAL_POLICY = new URL("../.github/supply-chain-policy.json", import.meta.url).pathname;
const FAR_FUTURE = "9999-12-31";

// Copy of the real policy with every expiry/review date pushed out, so a real
// exception expiring cannot break tests that are about something else (#1828).
function farFuturePolicy(policy) {
  const walk = (node) => {
    if (Array.isArray(node)) return node.map(walk);
    if (node && typeof node === "object") {
      return Object.fromEntries(
        Object.entries(node).map(([key, value]) => [
          key,
          key === "expiresOn" || key === "reviewBy" ? FAR_FUTURE : walk(value),
        ]),
      );
    }
    return node;
  };
  return walk(policy);
}

const DOCKER_STUB = [
  "#!/usr/bin/env bash",
  "set -uo pipefail",
  'log="$STUB_LOG"',
  'digests_dir="$STUB_DIGESTS_DIR"',
  "sanitize() { printf '%s' \"$1\" | tr '/:@*' '____'; }",
  'case "$1" in',
  "  buildx)",
  '    case "$3" in',
  "      inspect)",
  "        printf 'docker\\x1f%s\\x1e' \"$*\" >> \"$log\"",
  '        file="$digests_dir/$(sanitize "$4")"',
  '        if [ -f "$file" ]; then',
  "          printf 'Digest: %s\\n' \"$(cat \"$file\")\"",
  "          exit 0",
  "        fi",
  "        exit 1",
  "        ;;",
  "      create)",
  "        printf 'docker\\x1f%s\\x1e' \"$*\" >> \"$log\"",
  "        shift 3",
  '        src=""',
  "        tags=()",
  '        while [ "$#" -gt 0 ]; do',
  '          case "$1" in',
  '            --tag) tags+=("$2"); shift 2 ;;',
  '            *) src="$1"; shift ;;',
  "          esac",
  "        done",
  '        digest="${STUB_CREATED_DIGEST:-${src#*@}}"',
  '        for tag in "${tags[@]}"; do',
  "          printf '%s' \"$digest\" > \"$digests_dir/$(sanitize \"$tag\")\"",
  "        done",
  "        exit 0",
  "        ;;",
  "    esac",
  "    ;;",
  "  pull)",
  "    printf 'docker\\x1f%s\\x1e' \"$*\" >> \"$log\"",
  "    exit 0",
  "    ;;",
  "  image)",
  "    printf 'docker\\x1f%s\\x1e' \"$*\" >> \"$log\"",
  '    fmt="$4"',
  '    case "$fmt" in',
  "      *revision*) printf '%s' \"${STUB_LABEL_REVISION:-}\" ;;",
  "      *source-branch*) printf '%s' \"${STUB_LABEL_SOURCE_BRANCH:-}\" ;;",
  "      *release-stage*) printf '%s' \"${STUB_LABEL_RELEASE_STAGE:-}\" ;;",
  "      *version*) printf '%s' \"${STUB_LABEL_VERSION:-}\" ;;",
  "    esac",
  "    ;;",
  "  run)",
  "    printf 'docker\\x1f%s\\x1e' \"$*\" >> \"$log\"",
  '    last="${@: -1}"',
  '    case "$last" in',
  "      /opt/orbit/VERSION) printf '%s' \"${STUB_EMBEDDED_VERSION:-}\" ;;",
  "      /opt/orbit/REVISION) printf '%s' \"${STUB_EMBEDDED_REVISION:-}\" ;;",
  "      /opt/orbit/CHANNEL) printf '%s' \"${STUB_EMBEDDED_CHANNEL:-}\" ;;",
  "      --version) printf '%s' \"${STUB_REPORTED_VERSION:-}\" ;;",
  "    esac",
  "    ;;",
  "  *)",
  "    printf 'docker\\x1f%s\\x1e' \"$*\" >> \"$log\"",
  "    exit 1",
  "    ;;",
  "esac",
  "",
].join("\n");

// Stands in for scripts/ci/verify-validation-evidence.sh: records the inputs
// the call site hands over, and on demand refuses the way the real verifier
// does, so the test proves a refusal's message and exit code pass through
// publication untouched.
const VERIFY_STUB = [
  "#!/usr/bin/env bash",
  "set -uo pipefail",
  "printf 'verify\\x1f%s\\x1f%s\\x1f%s\\x1f%s\\x1e' \\",
  '  "$ORBIT_IMAGE" "$ORBIT_DIGEST" "$ORBIT_COMMIT" "${ORBIT_REF:-}" >> "$STUB_LOG"',
  'if [ -n "${STUB_VERIFY_FAIL:-}" ]; then',
  "  printf 'verify-validation-evidence: refused %s\\n' \"$STUB_VERIFY_FAIL\" >&2",
  '  exit "${STUB_VERIFY_EXIT:-13}"',
  "fi",
  "exit 0",
  "",
].join("\n");

// Stands in for scripts/ci/verify-release-manifest.sh (ADR-0031 #4/#5): its
// own cosign-and-openssl behaviour has real-signature tests in
// scripts/ci/verify-release-manifest.test.mjs, so this stub only proves the
// call site -- the manifest path handed over, and a refusal's message and
// exit code passing through publication untouched, the same shape VERIFY_STUB
// proves for the evidence verifier.
const MANIFEST_VERIFY_STUB = [
  "#!/usr/bin/env bash",
  "set -uo pipefail",
  "printf 'manifest-verify\\x1f%s\\x1f%s\\x1e' \"$1\" \"${2:-}\" >> \"$STUB_LOG\"",
  'if [ -n "${STUB_MANIFEST_VERIFY_FAIL:-}" ]; then',
  "  printf 'verify-release-manifest: %s\\n' \"$STUB_MANIFEST_VERIFY_FAIL\" >&2",
  '  exit 1',
  "fi",
  "exit 0",
  "",
].join("\n");

// #2066 (note 83499): the second-parent path fetches the tested commit's
// manifest and .sig by commit with CI_JOB_TOKEN. The stub records each call,
// showing a header file's contents inline, and answers the pipeline, job and
// artifact routes (fetch-tested-manifest.sh).
const CURL_STUB = [
  "#!/usr/bin/env bash",
  "set -uo pipefail",
  'out=""; url=""; rec=()',
  'while [ "$#" -gt 0 ]; do',
  '  case "$1" in',
  '    --output) out="$2"; rec+=("$1" "$2"); shift 2; continue ;;',
  '    --header) rec+=("$1"); shift; arg="$1"; if [ "${arg#@}" != "$arg" ] && [ -f "${arg#@}" ]; then rec+=("@<$(cat "${arg#@}")>"); else rec+=("$arg"); fi; shift; continue ;;',
  '    -*) rec+=("$1") ;;',
  '    *) url="$1"; rec+=("$1") ;;',
  "  esac",
  "  shift",
  "done",
  "printf 'curl\\x1f' >> \"$STUB_LOG\"; printf '%s\\x1f' \"${rec[@]}\" >> \"$STUB_LOG\"; printf '\\x1e' >> \"$STUB_LOG\"",
  'if [ -n "${STUB_CURL_FAIL_URL:-}" ] && [[ "$url" == *"$STUB_CURL_FAIL_URL"* ]]; then echo "curl: (22) 404" >&2; exit 22; fi',
  'pipelines_default=\'[{"id":7}]\'; jobs_default=\'[{"id":9001,"name":"record_image","status":"success"},{"id":9002,"name":"sign_evidence","status":"success"}]\'',
  'case "$url" in',
  '  *"/pipelines?sha="*) printf \'%s\' "${STUB_PIPELINES:-$pipelines_default}" ;;',
  '  *"/pipelines/"*"/jobs"*) printf \'%s\' "${STUB_JOBS:-$jobs_default}" ;;',
  // Only sign_evidence (job 9002) uploads the .sig; record_image's is a 404.
  '  *".sig") case "$url" in *"/jobs/9002/artifacts/"*) [ -z "$out" ] || printf sig > "$out" ;; *) echo "curl: (22) 404" >&2; exit 22 ;; esac ;;',
  `  *"/artifacts/"*) d='{"image":{"digest":"'"$STUB_TESTED_DIGEST"'"}}'; [ -z "$out" ] || printf '%s' "\${STUB_MANIFEST_BODY:-$d}" > "$out" ;;`,
  "esac",
  "exit 0",
  "",
].join("\n");

function run({
  branch = "preview",
  evidence = { imageDigest: DIGEST },
  noEvidenceFile = false,
  labelRevision = COMMIT,
  labelVersion = VERSION,
  labelReleaseStage = "preview",
  embeddedVersion = VERSION,
  embeddedRevision = COMMIT,
  embeddedChannel = "preview",
  reportedVersion = `Orbit ${VERSION}`,
  env = {},
  policy = farFuturePolicy(JSON.parse(readFileSync(REAL_POLICY, "utf8"))),
  // #2066: a run against another copy of the script (inside a throwaway git
  // repository), as another commit, with registry tags already present.
  scriptPath = script,
  cwd = undefined,
  commit = COMMIT,
  seedTags = {},
  labelSourceBranch = "",
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), "publish-channel-"));
  const digestsDir = join(dir, "digests");
  mkdirSync(digestsDir);
  const logFile = join(dir, "calls.log");
  writeFileSync(logFile, "");
  for (const [name, content] of [
    ["docker", DOCKER_STUB],
    ["verify", VERIFY_STUB],
    ["manifest-verify", MANIFEST_VERIFY_STUB],
    ["curl", CURL_STUB],
  ]) {
    writeFileSync(join(dir, name), content);
    chmodSync(join(dir, name), 0o755);
  }
  for (const [ref, digest] of Object.entries(seedTags)) {
    writeFileSync(join(digestsDir, ref.replace(/[/:@*]/gu, "_")), digest);
  }
  const evidenceFile = join(dir, "gitlab-tested-image.json");
  if (!noEvidenceFile) writeFileSync(evidenceFile, JSON.stringify(evidence));
  const policyFile = join(dir, "supply-chain-policy.json");
  writeFileSync(policyFile, JSON.stringify(policy));
  const manifestFile = join(dir, "orbit-release-manifest.json");
  writeFileSync(manifestFile, JSON.stringify({ image: { digest: DIGEST } }));

  const result = failOnProcessDeadline(
    spawnSync("bash", [scriptPath], {
      encoding: "utf8",
      cwd,
      env: {
        PATH: `${dir}:${process.env.PATH}`,
        CI_REGISTRY_IMAGE: IMAGE,
        CI_COMMIT_SHA: commit,
        CI_COMMIT_BRANCH: branch,
        CI_COMMIT_REF_NAME: branch,
        ORBIT_EVIDENCE_FILE: evidenceFile,
        ORBIT_VERIFY_SCRIPT: join(dir, "verify"),
        ORBIT_SUPPLY_CHAIN_POLICY: policyFile,
        ORBIT_RELEASE_MANIFEST_FILE: manifestFile,
        ORBIT_VERIFY_MANIFEST_SCRIPT: join(dir, "manifest-verify"),
        CI_API_V4_URL: "https://gitlab.example.test/api/v4",
        CI_PROJECT_ID: "49",
        CI_JOB_TOKEN: "TEST-JOB-TOKEN-NOT-REAL",
        STUB_TESTED_DIGEST: DIGEST,
        STUB_LOG: logFile,
        STUB_DIGESTS_DIR: digestsDir,
        STUB_LABEL_REVISION: labelRevision,
        STUB_LABEL_SOURCE_BRANCH: labelSourceBranch,
        STUB_LABEL_VERSION: labelVersion,
        STUB_LABEL_RELEASE_STAGE: labelReleaseStage,
        STUB_EMBEDDED_VERSION: embeddedVersion,
        STUB_EMBEDDED_REVISION: embeddedRevision,
        STUB_EMBEDDED_CHANNEL: embeddedChannel,
        STUB_REPORTED_VERSION: reportedVersion,
        ...env,
      },
      ...processGuard(),
    }),
    { label: "publish-channel" },
  );
  const calls = () =>
    readFileSync(logFile, "utf8")
      .split("\x1e")
      .filter(Boolean)
      .map((call) => call.split("\x1f").filter(Boolean));
  return { result, calls };
}

describe("publish-channel.sh", () => {
  it("verifies the evidence for the exact digest, re-runs the cheap checks, then tags -- and never pushes", () => {
    const { result, calls } = run();
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(`published ${DIGEST} as ${IMAGE}:preview`);

    const recorded = calls();
    const verify = recorded.find((call) => call[0] === "verify");
    expect(verify).toEqual(["verify", IMAGE, DIGEST, COMMIT, "preview"]);
    const manifestVerify = recorded.find((call) => call[0] === "manifest-verify");
    expect(manifestVerify[1]).toContain("orbit-release-manifest.json");

    const create = recorded.find((call) => call[1]?.includes("imagetools create"));
    expect(create[1]).toContain(`--tag ${IMAGE}:preview`);
    expect(create[1]).toContain(`${IMAGE}@${DIGEST}`);
    // Without this flag buildx wraps a single-manifest source in a new index
    // with a new digest, so the tag would land on something nobody validated
    // or signed (#1179).
    expect(create[1]).toContain("--prefer-index=false");
    // The verifier runs before anything touches the image, and publication
    // moves no bytes: a tag is created, nothing is pushed or attested. The
    // manifest verifier runs before the tag is created too (ADR-0031 #4).
    expect(recorded.findIndex((call) => call[0] === "verify")).toBeLessThan(
      recorded.findIndex((call) => call[1]?.includes("pull")),
    );
    expect(recorded.findIndex((call) => call[0] === "manifest-verify")).toBeLessThan(
      recorded.findIndex((call) => call[1]?.includes("imagetools create")),
    );
    expect(recorded.some((call) => call[1]?.startsWith("push"))).toBe(false);
    expect(recorded.some((call) => call[1]?.includes("attest"))).toBe(false);
  });

  it("refuses a policy with an expired exception, before anything is tagged (#1828)", () => {
    const policy = farFuturePolicy(JSON.parse(readFileSync(REAL_POLICY, "utf8")));
    // eslint-disable-next-line no-restricted-syntax -- makes data: a timestamp this far in the past, not a measurement of time passing
    const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    policy.exceptions[0].expiresOn = yesterday;
    const { result, calls } = run({ policy });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("expired on");
    expect(calls().some((call) => call[1]?.includes("imagetools create"))).toBe(false);
  });

  it("refuses when the release manifest fails verification, before anything is tagged", () => {
    const { result, calls } = run({
      env: { STUB_MANIFEST_VERIFY_FAIL: "openssl could not verify orbit-release-manifest.json.sig" },
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      "verify-release-manifest: openssl could not verify orbit-release-manifest.json.sig",
    );
    expect(calls().some((call) => call[1]?.includes("imagetools create"))).toBe(false);
  });

  it("tags hotfix-<name> for a hotfix branch", () => {
    const { result, calls } = run({
      branch: "hotfix/urgent fix#1",
      labelReleaseStage: "preview",
      embeddedChannel: "preview",
    });
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    const create = calls().find((call) => call[1]?.includes("imagetools create"));
    expect(create[1]).toContain(`--tag ${IMAGE}:hotfix-urgent-fix-1`);
  });

  it("refuses to publish from a branch that is not preview or hotfix/*", () => {
    const { result } = run({ branch: "dev" });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      "publish-channel: branch dev is not a publishing branch; only preview and hotfix/* take a channel tag",
    );
  });

  it("refuses when the evidence artifact is absent", () => {
    const { result } = run({ noEvidenceFile: true });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("no evidence file at");
    expect(result.stderr).toContain("publication has nothing to publish without it");
  });

  it("refuses an evidence file that names no digest", () => {
    const { result } = run({ evidence: { imageDigest: "latest" } });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("the evidence file names no immutable manifest digest (got latest)");
  });

  it("passes the verifier's refusal through with its message and exit code intact", () => {
    const { result, calls } = run({
      env: { STUB_VERIFY_FAIL: "(expired): crafted refusal from the verifier", STUB_VERIFY_EXIT: "13" },
    });
    expect(result.status).toBe(13);
    expect(result.stderr).toContain(
      "verify-validation-evidence: refused (expired): crafted refusal from the verifier",
    );
    // Refused before anything was pulled, checked or tagged.
    expect(calls().some((call) => call[0] === "docker")).toBe(false);
  });

  it("refuses an image whose revision label is not the commit being published", () => {
    const { result, calls } = run({ labelRevision: "f".repeat(40), embeddedRevision: "f".repeat(40) });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      `the image's revision label (${"f".repeat(40)}) is not the commit being published (${COMMIT})`,
    );
    expect(calls().some((call) => call[1]?.includes("imagetools create"))).toBe(false);
  });

  it("refuses when the embedded version disagrees with the labels (belt and braces, #573 ruling 24)", () => {
    const { result } = run({ embeddedVersion: "v0.0.0" });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("embedded and reported versions do not match the image version label");
  });

  it("refuses when the created tag does not retain the validated digest", () => {
    const { result } = run({ env: { STUB_CREATED_DIGEST: OTHER_DIGEST } });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`${IMAGE}:preview did not retain the validated digest`);
    expect(result.stderr).toContain(`resolves to ${OTHER_DIGEST}, expected ${DIGEST}`);
  });
});

/*
 * #1231, architecture ruling 2026-11-27 (key split, small form). The publish
 * rehearsal runs this script unchanged against a disposable loopback registry
 * with ORBIT_PUBLISH_REHEARSAL=true; no other code path is added. So the two
 * halves are kept apart by refusals: a rehearsal cannot reach the project
 * registry or run in a push pipeline (the one that publishes), and a real
 * release cannot run against a loopback registry. Each refusal happens before
 * anything is read from the registry, and names its reason.
 */
describe("publish-channel.sh and the publish rehearsal (#1231)", () => {
  const LOOPBACK = "127.0.0.1:5000/ai/orbit";
  const LOCALHOST = "localhost:5000/ai/orbit";
  const rehearsal = { ORBIT_PUBLISH_REHEARSAL: "true", CI_PIPELINE_SOURCE: "merge_request_event" };
  const touchedNothing = (calls) => expect(calls()).toEqual([]);

  for (const registry of [LOOPBACK, LOCALHOST]) {
    it(`with the rehearsal flag, on a merge request pipeline, tags the channel in ${registry.split("/")[0]}`, () => {
      const { result, calls } = run({ env: { ...rehearsal, CI_REGISTRY_IMAGE: registry } });
      expect(result.stderr).toBe("");
      expect(result.status).toBe(0);
      expect(result.stdout).toContain(`published ${DIGEST} as ${registry}:preview`);
      const create = calls().find((call) => call[1]?.includes("imagetools create"));
      expect(create[1]).toContain(`--tag ${registry}:preview`);
      // Everything a real run checks still runs: the evidence verifier is
      // called for the same digest, against the rehearsal registry.
      expect(calls().find((call) => call[0] === "verify")).toEqual(["verify", registry, DIGEST, COMMIT, "preview"]);
      expect(calls().some((call) => call[0] === "manifest-verify")).toBe(true);
    });
  }

  it("with the rehearsal flag, refuses a registry that is not loopback (the project registry), naming the reason", () => {
    const { result, calls } = run({ env: { ...rehearsal } });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/^publish-channel: .*rehearsal.*loopback/imu);
    expect(result.stderr).toContain(IMAGE);
    touchedNothing(calls);
  });

  const lookalikes = [
    ["a host that only starts with 127.0.0.1", "127.0.0.1.evil.example/ai/orbit"],
    ["a host that only starts with localhost", "localhost.evil.example:5000/ai/orbit"],
    ["a loopback address inside the path", "registry.example/127.0.0.1:5000/ai/orbit"],
  ];
  for (const [name, registry] of lookalikes) {
    it(`with the rehearsal flag, refuses ${name}`, () => {
      const { result, calls } = run({ env: { ...rehearsal, CI_REGISTRY_IMAGE: registry } });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toMatch(/^publish-channel: .*loopback/imu);
      touchedNothing(calls);
    });
  }

  it("with the rehearsal flag, refuses a push pipeline even against a loopback registry, naming the reason", () => {
    const { result, calls } = run({
      env: { ORBIT_PUBLISH_REHEARSAL: "true", CI_PIPELINE_SOURCE: "push", CI_REGISTRY_IMAGE: LOOPBACK },
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/^publish-channel: .*rehearsal.*push/imu);
    touchedNothing(calls);
  });

  it("with the rehearsal flag, refuses a push pipeline against the project registry (both refusals apply)", () => {
    const { result, calls } = run({ env: { ORBIT_PUBLISH_REHEARSAL: "true", CI_PIPELINE_SOURCE: "push" } });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/^publish-channel: .*rehearsal/imu);
    touchedNothing(calls);
  });

  for (const registry of [LOOPBACK, LOCALHOST]) {
    it(`without the rehearsal flag, refuses the loopback registry ${registry.split("/")[0]}, naming the reason`, () => {
      const { result, calls } = run({ env: { CI_PIPELINE_SOURCE: "push", CI_REGISTRY_IMAGE: registry } });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toMatch(/^publish-channel: .*loopback/imu);
      expect(result.stderr).toContain("ORBIT_PUBLISH_REHEARSAL");
      touchedNothing(calls);
    });
  }

  it("treats any value other than true as no flag: a loopback registry is refused", () => {
    for (const value of ["false", "1", ""]) {
      const { result, calls } = run({ env: { ORBIT_PUBLISH_REHEARSAL: value, CI_REGISTRY_IMAGE: LOOPBACK } });
      expect(result.status, `ORBIT_PUBLISH_REHEARSAL=${value}`).not.toBe(0);
      expect(result.stderr).toMatch(/^publish-channel: .*loopback/imu);
      touchedNothing(calls);
    }
  });

  it("without the flag, a real run on a push to the project registry is unchanged", () => {
    const { result } = run({ env: { CI_PIPELINE_SOURCE: "push" } });
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(`published ${DIGEST} as ${IMAGE}:preview`);
  });

  // The tag-nothing dry-run flag the issue first asked for is not built: the
  // disposable registry replaces it, and tagging there proves more.
  it("no longer reads ORBIT_PUBLISH_DRY_RUN", () => {
    expect(readFileSync(script, "utf8")).not.toContain("ORBIT_PUBLISH_DRY_RUN");
    const { result, calls } = run({ env: { ORBIT_PUBLISH_DRY_RUN: "1" } });
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(`published ${DIGEST} as ${IMAGE}:preview`);
    expect(calls().some((call) => call[1]?.includes("imagetools create"))).toBe(true);
  });
});

/*
 * #2066: after a hotfix/* merge into `preview`, the push's HEAD is a merge
 * commit GitLab built no image for. publish-channel.sh resolves the tested
 * commit itself, the #1640 pattern of promote-stable.sh: when sha-<HEAD> does
 * not exist, HEAD has two parents, and the second parent (P2) has an image and
 * an identical tree, the tested commit is P2. The revision-label check and the
 * unchanged verifier then run against P2, with ORBIT_REF taken from the
 * image's source-branch label. In that case record_image was skipped, so there
 * is no evidence file: the digest is the one sha-<P2> resolves to. Real git
 * (a throwaway repository holding a copy of the scripts); docker and the
 * verifiers stay stubs.
 *
 * Assumed, since the issue does not word them: the refusals name the HEAD
 * image (`sha-<HEAD>`) the way promote-stable.sh does, and say "tree" for a
 * tree mismatch and "revision" for a revision-label mismatch.
 */
describe("a preview push at a merge commit (#2066)", () => {
  const GIT_ENV = {
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.test",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.test",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_SYSTEM: "/dev/null",
  };
  const git = (cwd, ...args) =>
    execFileSync("/usr/bin/git", args, { cwd, env: { ...process.env, ...GIT_ENV }, encoding: "utf8" }).trim();
  const scriptsDir = new URL("./", import.meta.url).pathname;

  // shape: "identical" (P1 is the merge base, so the merge tree equals P2's),
  // "different-tree" (preview moved on first), "single" (no merge at all).
  function makeRepo(shape) {
    const dir = mkdtempSync(join(tmpdir(), "publish-channel-repo-"));
    git(dir, "init", "-q", "-b", "preview");
    cpSync(scriptsDir, join(dir, "scripts"), {
      recursive: true,
      filter: (source) => !/\.test\.mjs$|node_modules|\/fixtures(\/|$)/u.test(source),
    });
    writeFileSync(join(dir, "app.txt"), "base\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "base");
    if (shape === "single") {
      writeFileSync(join(dir, "app.txt"), "one parent\n");
      git(dir, "commit", "-q", "-am", "plain");
      return { dir, head: git(dir, "rev-parse", "HEAD"), p2: null };
    }
    git(dir, "checkout", "-q", "-b", "hotfix/x");
    writeFileSync(join(dir, "app.txt"), "fixed\n");
    git(dir, "commit", "-q", "-am", "the fix");
    const p2 = git(dir, "rev-parse", "HEAD");
    git(dir, "checkout", "-q", "preview");
    if (shape === "different-tree") {
      writeFileSync(join(dir, "other.txt"), "preview only\n");
      git(dir, "add", "-A");
      git(dir, "commit", "-q", "-m", "preview moved");
    }
    git(dir, "merge", "-q", "--no-ff", "-m", "Merge hotfix/x", "hotfix/x");
    return { dir, head: git(dir, "rev-parse", "HEAD"), p2 };
  }

  const created = (calls) => calls.some((call) => call[1]?.includes("imagetools create"));

  function runAt(shape, { p2Image = true, headImage = false, noEvidenceFile = true, env: extraEnv = {}, ...options } = {}) {
    const repo = makeRepo(shape);
    const seedTags = {};
    if (p2Image && repo.p2) seedTags[`${IMAGE}:sha-${repo.p2}`] = DIGEST;
    if (headImage) seedTags[`${IMAGE}:sha-${repo.head}`] = DIGEST;
    const tested = options.tested ?? repo.p2 ?? repo.head;
    const outcome = run({
      scriptPath: join(repo.dir, "scripts/ci/publish-channel.sh"),
      cwd: repo.dir,
      commit: repo.head,
      noEvidenceFile,
      seedTags,
      labelRevision: tested,
      embeddedRevision: tested,
      labelSourceBranch: "hotfix/x",
      // The local manifest file is absent: on this path the tested commit's own
      // manifest is fetched (#2066, note 83499), never a file of this pipeline.
      env: { ...GIT_ENV, ORBIT_RELEASE_MANIFEST_FILE: "/nonexistent-dir/orbit-release-manifest.json", ...extraEnv },
      ...options,
    });
    return { ...outcome, repo };
  }

  it("publishes the digest sha-<second parent> resolves to, verified for the second parent and the image's source-branch label", () => {
    const { result, calls, repo } = runAt("identical");
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(`published ${DIGEST} as ${IMAGE}:preview`);
    const recorded = calls();
    expect(recorded.find((call) => call[0] === "verify")).toEqual(["verify", IMAGE, DIGEST, repo.p2, "hotfix/x"]);
    const create = recorded.find((call) => call[1]?.includes("imagetools create"));
    expect(create[1]).toContain(`--tag ${IMAGE}:preview`);
    expect(create[1]).toContain(`${IMAGE}@${DIGEST}`);
    expect(create[1]).toContain("--prefer-index=false");
    expect(recorded.some((call) => call[0] === "manifest-verify")).toBe(true);
  });

  it("refuses when the second parent's tree differs from HEAD's, naming the tree and the parent, before tagging", () => {
    const { result, calls, repo } = runAt("different-tree");
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/tree/iu);
    expect(result.stderr).toContain(repo.p2.slice(0, 7));
    expect(created(calls())).toBe(false);
    expect(calls().some((call) => call[0] === "verify")).toBe(false);
  });

  it("refuses when neither HEAD nor its second parent has an image, naming sha-<HEAD>", () => {
    const { result, calls, repo } = runAt("identical", { p2Image: false });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(`sha-${repo.head}`);
    expect(created(calls())).toBe(false);
    expect(calls().some((call) => call[0] === "verify")).toBe(false);
  });

  it("refuses a one-parent HEAD with no image: only a merge commit's second parent can stand in", () => {
    const { result, calls, repo } = runAt("single");
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(`sha-${repo.head}`);
    expect(created(calls())).toBe(false);
  });

  it("refuses when the image's revision label is not the second parent", () => {
    const { result, calls } = runAt("identical", { labelRevision: "b".repeat(40) });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/revision/iu);
    expect(created(calls())).toBe(false);
  });

  it("passes a verifier refusal through untouched, and tags nothing", () => {
    const { result, calls } = runAt("identical", { env: { STUB_VERIFY_FAIL: "evidence expired", STUB_VERIFY_EXIT: "13" } });
    expect(result.status).toBe(13);
    expect(result.stderr).toContain("verify-validation-evidence: refused evidence expired");
    expect(created(calls())).toBe(false);
  });

  it("keeps the policy check: an expired exception refuses before anything is tagged", () => {
    const policy = farFuturePolicy(JSON.parse(readFileSync(REAL_POLICY, "utf8")));
    // eslint-disable-next-line no-restricted-syntax -- makes data: a timestamp in the past, not a measurement of time passing
    policy.exceptions[0].expiresOn = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const { result, calls } = runAt("identical", { policy });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("expired on");
    expect(created(calls())).toBe(false);
  });

  it("a one-parent HEAD with the evidence file is published as before", () => {
    const repo = makeRepo("single");
    const { result, calls } = run({
      scriptPath: join(repo.dir, "scripts/ci/publish-channel.sh"),
      cwd: repo.dir,
      commit: repo.head,
      labelRevision: repo.head,
      embeddedRevision: repo.head,
      env: GIT_ENV,
    });
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(calls().find((call) => call[0] === "verify")).toEqual(["verify", IMAGE, DIGEST, repo.head, "preview"]);
  });

  it("a merge HEAD whose own sha tag exists, with the evidence file, is published for HEAD, not its parent", () => {
    const repo = makeRepo("identical");
    const { result, calls } = run({
      scriptPath: join(repo.dir, "scripts/ci/publish-channel.sh"),
      cwd: repo.dir,
      commit: repo.head,
      labelRevision: repo.head,
      embeddedRevision: repo.head,
      seedTags: { [`${IMAGE}:sha-${repo.head}`]: DIGEST, [`${IMAGE}:sha-${repo.p2}`]: OTHER_DIGEST },
      env: GIT_ENV,
    });
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(calls().find((call) => call[0] === "verify")).toEqual(["verify", IMAGE, DIGEST, repo.head, "preview"]);
  });

  // #2066 (note 83499): the manifest check is not skipped on this path. The
  // tested commit's record_image manifest and .sig are fetched by commit with
  // CI_JOB_TOKEN alone, verified by the unchanged verifier, and its image.digest
  // must equal exactly the digest being tagged.
  describe("the manifest of the tested commit", () => {
    const curls = (calls) => calls.filter((call) => call[0] === "curl");
    const urlOf = (call) => call.find((part) => part.startsWith("http")) ?? "";

    it("fetches P2's manifest through its record_image job, its .sig through its sign_evidence job, and verifies them with the unchanged verifier", () => {
      const { result, calls, repo } = runAt("identical");
      expect(result.stderr).toBe("");
      expect(result.status).toBe(0);
      const recorded = calls();
      const urls = curls(recorded).map(urlOf);
      expect(urls.some((u) => u.includes(`/pipelines?sha=${repo.p2}`)), JSON.stringify(urls)).toBe(true);
      expect(urls.some((u) => u.endsWith("/jobs/9001/artifacts/.orbit-supply-chain/orbit-release-manifest.json"))).toBe(true);
      expect(urls.some((u) => u.endsWith("/jobs/9002/artifacts/.orbit-supply-chain/orbit-release-manifest.json.sig"))).toBe(true);
      const verify = recorded.find((call) => call[0] === "manifest-verify");
      expect(verify, "the manifest verifier runs").toBeDefined();
      expect(verify[1]).toContain("orbit-release-manifest.json");
      expect(verify[2] ?? "").toMatch(/\.sig$/u);
      // Before the tag is created.
      expect(recorded.findIndex((call) => call[0] === "manifest-verify")).toBeLessThan(
        recorded.findIndex((call) => call[1]?.includes("imagetools create")),
      );
    });

    it("no longer says there is no release manifest for the merge commit", () => {
      const { result } = runAt("identical");
      expect(`${result.stdout}${result.stderr}`).not.toContain("no release manifest for the merge commit");
      expect(readFileSync(script, "utf8")).not.toContain("no release manifest for the merge commit");
    });

    it("uses CI_JOB_TOKEN only, as a JOB-TOKEN header file, never on a command line", () => {
      const { calls } = runAt("identical", { env: { GITLAB_RELEASE_TOKEN: "SENTINEL-RELEASE-TOKEN-NOT-REAL" } });
      const sent = curls(calls());
      expect(sent.length).toBeGreaterThanOrEqual(4);
      for (const call of sent) {
        expect(call.some((part) => part.startsWith("@<") && part.includes("JOB-TOKEN: TEST-JOB-TOKEN-NOT-REAL")), JSON.stringify(call)).toBe(true);
        expect(call.filter((part) => !part.startsWith("@<")).join(" ")).not.toContain("TEST-JOB-TOKEN-NOT-REAL");
        expect(JSON.stringify(call)).not.toContain("SENTINEL-RELEASE-TOKEN-NOT-REAL");
        expect(call).not.toContain("--location");
      }
      expect(JSON.stringify(calls())).not.toContain("SENTINEL-RELEASE-TOKEN-NOT-REAL");
    });

    it("never reads GITLAB_RELEASE_TOKEN: the script does not mention it", () => {
      expect(readFileSync(script, "utf8")).not.toContain("GITLAB_RELEASE_TOKEN");
    });

    it("calls the shared helper scripts/ci/fetch-tested-manifest.sh rather than its own lookup", () => {
      const source = readFileSync(script, "utf8");
      expect(source).toContain("fetch-tested-manifest.sh");
      expect(source).not.toContain("pipelines?sha=");
    });

    it.each([
      ["no pipeline ran for the tested commit", { STUB_PIPELINES: "[]" }],
      ["no record_image job succeeded", { STUB_JOBS: JSON.stringify([{ id: 9001, name: "record_image", status: "failed" }]) }],
      ["the manifest download 404s", { STUB_CURL_FAIL_URL: "orbit-release-manifest.json" }],
      ["the .sig download 404s", { STUB_CURL_FAIL_URL: "orbit-release-manifest.json.sig" }],
      ["the verifier fails", { STUB_MANIFEST_VERIFY_FAIL: "openssl could not verify orbit-release-manifest.json.sig" }],
    ])("refuses, before tagging, when %s", (_name, env) => {
      const { result, calls } = runAt("identical", { env });
      expect(result.status).not.toBe(0);
      expect(created(calls())).toBe(false);
    });

    it.each([
      ["has no sign_evidence job", [{ id: 9001, name: "record_image", status: "success" }]],
      ["has a sign_evidence job that failed", [{ id: 9001, name: "record_image", status: "success" }, { id: 9002, name: "sign_evidence", status: "failed" }]],
    ])("refuses, naming sign_evidence, before tagging, when the pipeline %s (#2102)", (_name, jobs) => {
      const { result, calls } = runAt("identical", { env: { STUB_JOBS: JSON.stringify(jobs) } });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain("sign_evidence");
      expect(created(calls())).toBe(false);
    });

    it("passes the manifest verifier's own message through when it fails", () => {
      const { result } = runAt("identical", { env: { STUB_MANIFEST_VERIFY_FAIL: "openssl could not verify" } });
      expect(result.stderr).toContain("verify-release-manifest: openssl could not verify");
    });

    it.each([
      ["names another digest", JSON.stringify({ image: { digest: OTHER_DIGEST } })],
      ["has only the evidence file's top-level imageDigest", JSON.stringify({ imageDigest: DIGEST })],
      ["has an image.digest that is not a string", JSON.stringify({ image: { digest: 12345 } })],
      ["has an image.digest that only contains the digest", JSON.stringify({ image: { digest: `${DIGEST}0` } })],
      ["is not JSON", "not json"],
    ])("refuses, naming image.digest, when the manifest %s", (_name, body) => {
      const { result, calls } = runAt("identical", { env: { STUB_MANIFEST_BODY: body } });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toMatch(/image\.digest/u);
      expect(created(calls())).toBe(false);
    });

    it("the normal path is unchanged: it verifies the local artifact file and fetches nothing", () => {
      const { result, calls } = run();
      expect(result.status, result.stderr).toBe(0);
      const recorded = calls();
      expect(curls(recorded)).toEqual([]);
      expect(recorded.find((call) => call[0] === "manifest-verify")[1]).toContain("orbit-release-manifest.json");
    });
  });
});
