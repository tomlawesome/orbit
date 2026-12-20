import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";

import { describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS, failOnProcessDeadline, processGuard } from "../process-budget.mjs";
import { realManifest } from "./release-manifest-fixture.mjs";

/*
 * #2126: the release manifest (write-release-manifest.sh) keeps the image digest at
 * image.digest; it has no top-level imageDigest. publish-channel.sh's hotfix path (a merge
 * commit at `preview`, tested commit = second parent, #2066) fetches the tested commit's
 * signed manifest and must compare image.digest with the digest being tagged.
 *
 * (publish-channel.sh also reads `imageDigest` from the evidence file, near line 144. That is
 * the validation evidence, which does have that field, so it is right and not tested here.)
 *
 * The manifest comes from the real producer. Docker, curl and the two verifiers are stubs,
 * as in scripts/publish-channel.test.mjs; git is real.
 */
vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS });

const IMAGE = "registry.tomlawson.io/ai/orbit";
const DIGEST = `sha256:${"1".repeat(64)}`;
const OTHER_DIGEST = `sha256:${"2".repeat(64)}`;
const VERSION = "v1.4.0-preview.1";
const scriptsDir = new URL("../", import.meta.url).pathname;
const REAL_POLICY = new URL("../../.github/supply-chain-policy.json", import.meta.url).pathname;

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

const DOCKER_STUB = [
  "#!/usr/bin/env bash",
  "set -uo pipefail",
  "sanitize() { printf '%s' \"$1\" | tr '/:@*' '____'; }",
  'case "$1" in',
  "  buildx)",
  '    case "$3" in',
  "      inspect)",
  "        printf 'docker %s\\n' \"$*\" >> \"$STUB_LOG\"",
  '        file="$STUB_DIGESTS_DIR/$(sanitize "$4")"',
  '        if [ -f "$file" ]; then printf \'Digest: %s\\n\' "$(cat "$file")"; exit 0; fi',
  "        exit 1 ;;",
  "      create)",
  "        printf 'docker %s\\n' \"$*\" >> \"$STUB_LOG\"",
  "        shift 3; src=\"\"; tags=()",
  '        while [ "$#" -gt 0 ]; do',
  '          case "$1" in --tag) tags+=("$2"); shift 2 ;; --*) shift ;; *) src="$1"; shift ;; esac',
  "        done",
  '        for t in "${tags[@]}"; do printf \'%s\' "${src#*@}" > "$STUB_DIGESTS_DIR/$(sanitize "$t")"; done',
  "        exit 0 ;;",
  "    esac ;;",
  "  pull) exit 0 ;;",
  "  image)",
  '    case "$4" in',
  "      *revision*) printf '%s' \"$STUB_REVISION\" ;;",
  "      *source-branch*) printf 'hotfix/x' ;;",
  "      *release-stage*) printf 'preview' ;;",
  "      *version*) printf '%s' \"$STUB_VERSION\" ;;",
  "    esac ;;",
  "  run)",
  '    case "${@: -1}" in',
  "      /opt/orbit/VERSION) printf '%s' \"$STUB_VERSION\" ;;",
  "      /opt/orbit/REVISION) printf '%s' \"$STUB_REVISION\" ;;",
  "      /opt/orbit/CHANNEL) printf 'preview' ;;",
  "      --version) printf 'Orbit %s' \"$STUB_VERSION\" ;;",
  "    esac ;;",
  "  *) exit 1 ;;",
  "esac",
  "",
].join("\n");

const VERIFY_STUB = "#!/usr/bin/env bash\nexit 0\n";

// Serves the tested commit's pipeline, its jobs, and the manifest (the file STUB_MANIFEST_FILE)
// and a .sig from the sign_evidence job.
const CURL_STUB = [
  "#!/usr/bin/env bash",
  "set -uo pipefail",
  'out=""; url=""',
  'while [ "$#" -gt 0 ]; do',
  '  case "$1" in',
  '    --output) out="$2"; shift 2; continue ;;',
  "    --header) shift 2; continue ;;",
  "    -*) ;;",
  '    *) url="$1" ;;',
  "  esac",
  "  shift",
  "done",
  'case "$url" in',
  '  *"/pipelines?sha="*) printf \'[{"id":7}]\' ;;',
  '  *"/pipelines/"*"/jobs"*) printf \'[{"id":9001,"name":"record_image","status":"success"},{"id":9002,"name":"sign_evidence","status":"success"}]\' ;;',
  '  *".sig") case "$url" in *"/jobs/9002/"*) printf sig > "$out" ;; *) exit 22 ;; esac ;;',
  '  *"/artifacts/"*) cp "$STUB_MANIFEST_FILE" "$out" ;;',
  "esac",
  "exit 0",
  "",
].join("\n");

function farFuture(node) {
  if (Array.isArray(node)) return node.map(farFuture);
  if (node && typeof node === "object") {
    return Object.fromEntries(
      Object.entries(node).map(([k, v]) => [k, k === "expiresOn" || k === "reviewBy" ? "9999-12-31" : farFuture(v)]),
    );
  }
  return node;
}

/** A merge of hotfix/x into preview (tree identical to the second parent's), image only at sha-<p2>. */
function runHotfixPublish({ manifestDigest }) {
  const repo = mkdtempSync(join(tmpdir(), "manifest-digest-2126-"));
  git(repo, "init", "-q", "-b", "preview");
  cpSync(scriptsDir, join(repo, "scripts"), {
    recursive: true,
    filter: (source) => !/\.test\.mjs$|node_modules|\/fixtures(\/|$)/u.test(source),
  });
  writeFileSync(join(repo, "app.txt"), "base\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "base");
  git(repo, "checkout", "-q", "-b", "hotfix/x");
  writeFileSync(join(repo, "app.txt"), "fixed\n");
  git(repo, "commit", "-q", "-am", "the fix");
  const p2 = git(repo, "rev-parse", "HEAD");
  git(repo, "checkout", "-q", "preview");
  git(repo, "merge", "-q", "--no-ff", "-m", "Merge hotfix/x", "hotfix/x");
  const head = git(repo, "rev-parse", "HEAD");

  const dir = mkdtempSync(join(tmpdir(), "manifest-digest-2126-stubs-"));
  const digestsDir = join(dir, "digests");
  mkdirSync(digestsDir);
  for (const [name, body] of [["docker", DOCKER_STUB], ["verify", VERIFY_STUB], ["manifest-verify", VERIFY_STUB], ["curl", CURL_STUB]]) {
    writeFileSync(join(dir, name), body);
    chmodSync(join(dir, name), 0o755);
  }
  writeFileSync(join(digestsDir, `${IMAGE}:sha-${p2}`.replace(/[/:@*]/gu, "_")), DIGEST);
  const log = join(dir, "calls.log");
  writeFileSync(log, "");
  const manifestFile = join(dir, "served-manifest.json");
  // The real producer's output, with the digest it was given at image.digest.
  writeFileSync(manifestFile, realManifest({ digest: manifestDigest }));
  const policy = join(dir, "policy.json");
  writeFileSync(policy, JSON.stringify(farFuture(JSON.parse(readFileSync(REAL_POLICY, "utf8")))));

  const result = failOnProcessDeadline(
    spawnSync("bash", [join(repo, "scripts/ci/publish-channel.sh")], {
      encoding: "utf8",
      cwd: repo,
      env: {
        ...GIT_ENV,
        PATH: `${dir}:${process.env.PATH}`,
        CI_REGISTRY_IMAGE: IMAGE,
        CI_COMMIT_SHA: head,
        CI_COMMIT_BRANCH: "preview",
        CI_COMMIT_REF_NAME: "preview",
        ORBIT_EVIDENCE_FILE: join(dir, "no-evidence.json"),
        ORBIT_VERIFY_SCRIPT: join(dir, "verify"),
        ORBIT_VERIFY_MANIFEST_SCRIPT: join(dir, "manifest-verify"),
        ORBIT_SUPPLY_CHAIN_POLICY: policy,
        ORBIT_RELEASE_MANIFEST_FILE: join(dir, "absent", "orbit-release-manifest.json"),
        CI_API_V4_URL: "https://gitlab.example.test/api/v4",
        CI_PROJECT_ID: "49",
        CI_JOB_TOKEN: "TEST-JOB-TOKEN-NOT-REAL",
        STUB_LOG: log,
        STUB_DIGESTS_DIR: digestsDir,
        STUB_MANIFEST_FILE: manifestFile,
        STUB_REVISION: p2,
        STUB_VERSION: VERSION,
      },
      ...processGuard(),
    }),
    { label: "publish-channel" },
  );
  return { result, created: readFileSync(log, "utf8").includes("imagetools create") };
}

describe("publish-channel.sh reads the tested commit's manifest digest from image.digest (#2126)", () => {
  it("the producer's manifest has image.digest and no top-level imageDigest", () => {
    const doc = JSON.parse(realManifest({ digest: DIGEST }));
    expect(doc.image.digest).toBe(DIGEST);
    expect(doc).not.toHaveProperty("imageDigest");
  });

  it("publishes the second parent's image when the real manifest's image.digest matches the digest being tagged", () => {
    const { result, created } = runHotfixPublish({ manifestDigest: DIGEST });
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(`published ${DIGEST} as ${IMAGE}:preview`);
    expect(created).toBe(true);
  });

  it("refuses, tagging nothing, when the real manifest's image.digest differs from the digest being tagged", () => {
    const { result, created } = runHotfixPublish({ manifestDigest: OTHER_DIGEST });
    expect(result.status).not.toBe(0);
    expect(created).toBe(false);
  });

  it("names the manifest's own digest in that refusal, not '<none>'", () => {
    const { result } = runHotfixPublish({ manifestDigest: OTHER_DIGEST });
    expect(result.stderr).toContain(OTHER_DIGEST);
  });
});
