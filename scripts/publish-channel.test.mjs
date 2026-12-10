import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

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
  "printf 'manifest-verify\\x1f%s\\x1e' \"$1\" >> \"$STUB_LOG\"",
  'if [ -n "${STUB_MANIFEST_VERIFY_FAIL:-}" ]; then',
  "  printf 'verify-release-manifest: %s\\n' \"$STUB_MANIFEST_VERIFY_FAIL\" >&2",
  '  exit 1',
  "fi",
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
  ]) {
    writeFileSync(join(dir, name), content);
    chmodSync(join(dir, name), 0o755);
  }
  const evidenceFile = join(dir, "gitlab-tested-image.json");
  if (!noEvidenceFile) writeFileSync(evidenceFile, JSON.stringify(evidence));
  const policyFile = join(dir, "supply-chain-policy.json");
  writeFileSync(policyFile, JSON.stringify(policy));
  const manifestFile = join(dir, "orbit-release-manifest.json");
  writeFileSync(manifestFile, JSON.stringify({ image: { digest: DIGEST } }));

  const result = failOnProcessDeadline(
    spawnSync("bash", [script], {
      encoding: "utf8",
      env: {
        PATH: `${dir}:${process.env.PATH}`,
        CI_REGISTRY_IMAGE: IMAGE,
        CI_COMMIT_SHA: COMMIT,
        CI_COMMIT_BRANCH: branch,
        CI_COMMIT_REF_NAME: branch,
        ORBIT_EVIDENCE_FILE: evidenceFile,
        ORBIT_VERIFY_SCRIPT: join(dir, "verify"),
        ORBIT_SUPPLY_CHAIN_POLICY: policyFile,
        ORBIT_RELEASE_MANIFEST_FILE: manifestFile,
        ORBIT_VERIFY_MANIFEST_SCRIPT: join(dir, "manifest-verify"),
        STUB_LOG: logFile,
        STUB_DIGESTS_DIR: digestsDir,
        STUB_LABEL_REVISION: labelRevision,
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
