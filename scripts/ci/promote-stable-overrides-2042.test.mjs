import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";

import { afterAll, describe, expect, it, vi } from "vitest";

import { writeRealManifest } from "./release-manifest-fixture.mjs";
import { jobBlock } from "../test-support/gitlab-ci.mjs";
import { PROCESS_TEST_TIMEOUT_MS, failOnProcessDeadline, processGuard } from "../process-budget.mjs";

/*
 * #2042 (spec note 89754): under GITLAB_CI, promote-stable.sh refuses to start
 * when any PROMOTE_*, ORBIT_PROMOTE_* variable, GHCR_IMAGE or GIT_REMOTE is set
 * (even empty), naming the variable and never its value, before any login,
 * imagetools create or tag request. Without GITLAB_CI every override works as
 * before. PREVIEW_DIGEST and ORBIT_RELEASE_MANIFEST stay allowed. The
 * promote_stable job is offered only on a push pipeline.
 *
 * Same real-Git scratch harness as promote-stable-rerun-update-path-2107; only
 * docker, curl and the two verifiers are fake. The child's environment is built
 * from scratch (never spread from process.env), so GITLAB_CI is present only
 * when a case sets it.
 */
vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS });

const repoRoot = new URL("../../", import.meta.url).pathname;
const IMAGE = "ghcr.io/tomlawesome/orbit";
const REGISTRY_IMAGE = "registry.example.test/group/orbit";
const DIGEST = `sha256:${"1".repeat(64)}`;

const COPIED_FILES = [
  "package.json",
  "scripts/calculate-version.mjs",
  "scripts/release-notes.mjs",
  "scripts/stable-promotion-policy.mjs",
  "scripts/release-metadata-patterns.sh",
  "scripts/release-metadata-patterns.mjs",
  "scripts/retracted-tags.json",
  "scripts/release-line.json",
  "scripts/ci/promote-stable.sh",
  "scripts/ci/upgrade-versions.mjs",
  "scripts/ci/lib-digest.sh",
];
const PRE_TAG_RELEASES = ["v1.3.0", "v1.2.5", "v1.2.4"];

const scratchRoots = [];
afterAll(() => {
  for (const dir of scratchRoots) rmSync(dir, { recursive: true, force: true });
});

const gitEnv = {
  PATH: process.env.PATH,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.test",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.test",
};

function git(cwd, ...args) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", env: gitEnv });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  return result.stdout.trim();
}

const DOCKER_STUB = `#!/usr/bin/env bash
set -uo pipefail
reg="$STUB_REGISTRY_DIR"
key() { printf '%s' "$1" | tr '/:@*' '____'; }
case "$1" in
  buildx)
    case "$3" in
      inspect)
        printf 'docker buildx imagetools inspect %s\\n' "$4" >> "$STUB_LOG"
        case "$4" in *@sha256:*) printf 'Digest: %s\\n' "\${4#*@}"; exit 0 ;; esac
        [ -f "$reg/$(key "$4")" ] || exit 1
        printf 'Digest: %s\\n' "$(cat "$reg/$(key "$4")")"
        ;;
      create)
        printf 'docker %s\\n' "$*" >> "$STUB_LOG"
        shift 3; src=""; tags=()
        while [ "$#" -gt 0 ]; do
          case "$1" in --tag) tags+=("$2"); shift 2 ;; --*) shift ;; *) src="$1"; shift ;; esac
        done
        for t in "\${tags[@]}"; do printf '%s' "\${src#*@}" > "$reg/$(key "$t")"; done
        ;;
    esac
    ;;
  pull) printf 'docker %s\\n' "$*" >> "$STUB_LOG" ;;
  image)
    printf 'docker image inspect\\n' >> "$STUB_LOG"
    case "$4" in
      *revision*) printf '%s' "$STUB_REVISION" ;;
      *release-stage*) printf 'preview' ;;
      *source-branch*) printf 'preview' ;;
      *version*) printf '%s' "$STUB_IMAGE_VERSION" ;;
    esac
    ;;
  run)
    printf 'docker run\\n' >> "$STUB_LOG"
    case "\${@: -1}" in
      /opt/orbit/VERSION) printf '%s' "$STUB_IMAGE_VERSION" ;;
      /opt/orbit/REVISION) printf '%s' "$STUB_REVISION" ;;
      /opt/orbit/CHANNEL) printf 'preview' ;;
      --version) printf 'Orbit %s' "$STUB_IMAGE_VERSION" ;;
    esac
    ;;
  login)
    cat > /dev/null
    printf 'docker login %s\\n' "\${*:2}" >> "$STUB_LOG"
    ;;
  *) exit 1 ;;
esac
`;

const CURL_STUB = `#!/usr/bin/env bash
args="$*"; printf 'curl %s\\n' "\${args//$'\\n'/ }" >> "$STUB_LOG"
printf '{"name":"ok"}'
`;

const VERIFY_STUB = `#!/usr/bin/env bash
printf 'verify-evidence %s %s\\n' "$ORBIT_DIGEST" "$ORBIT_COMMIT" >> "$STUB_LOG"
`;

/**
 * Scratch repository plus bare remote; runs the real script with `env` merged
 * over the CI variables it needs. `ci` sets GITLAB_CI=true (otherwise the
 * variable is absent). `helpers` adds the verifier stubs through the
 * PROMOTE_* overrides (only valid outside GITLAB_CI).
 */
function run({ ci = false, helpers = false, env = {}, updateFrom = "pre", withManifest = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), "promote-overrides-2042-"));
  scratchRoots.push(root);
  const remote = join(root, "remote.git");
  const work = join(root, "work");
  const stubs = join(root, "stubs");
  const registry = join(root, "registry");
  for (const dir of [work, stubs, registry]) mkdirSync(dir, { recursive: true });
  const log = join(root, "calls.log");
  writeFileSync(log, "");

  git(root, "init", "--bare", "--initial-branch=main", remote);
  git(work, "init", "--initial-branch=main");
  git(work, "remote", "add", "origin", remote);
  for (const file of COPIED_FILES) {
    mkdirSync(dirname(join(work, file)), { recursive: true });
    copyFileSync(join(repoRoot, file), join(work, file));
  }
  git(work, "add", ".");
  git(work, "commit", "-m", "scripts");
  for (const tag of PRE_TAG_RELEASES.slice(1).reverse()) git(work, "tag", "-a", tag, "-m", tag);
  git(work, "tag", "-a", "v1.3.0", "-m", "v1.3.0");

  const calculated = spawnSync("node", ["scripts/calculate-version.mjs", "--channel", "preview"], {
    cwd: work,
    encoding: "utf8",
    env: gitEnv,
  });
  if (calculated.status !== 0) throw new Error(`calculator failed: ${calculated.stderr}`);
  const version = calculated.stdout.trim();
  writeFileSync(
    join(work, "CHANGELOG.md"),
    `# Changelog\n\n## Unreleased\n\n- pending\n\n## [${version.replace(/^v/u, "")}] - 2026-12-01\n\n- A change.\n`,
  );
  writeFileSync(join(work, "feature.txt"), "tested\n");
  git(work, "add", ".");
  git(work, "commit", "-m", "tested change");
  const tested = git(work, "rev-parse", "HEAD");
  git(work, "branch", "preview");
  git(work, "push", "origin", "main", "preview", "--tags");

  const seed = (ref, digest) => writeFileSync(join(registry, ref.replace(/[/:@*]/gu, "_")), digest);
  seed(`${IMAGE}:preview`, DIGEST);
  seed(`${IMAGE}:sha-${tested}`, DIGEST);

  for (const [name, body] of [
    ["docker", DOCKER_STUB],
    ["curl", CURL_STUB],
    ["verify", VERIFY_STUB],
    ["verify-manifest", "#!/usr/bin/env bash\nexit 0\n"],
  ]) {
    writeFileSync(join(stubs, name), body);
    chmodSync(join(stubs, name), 0o755);
  }

  const manifestPath = join(root, "orbit-release-manifest.json");
  writeRealManifest(manifestPath, {
    digest: DIGEST,
    version,
    patch: (doc) => {
      doc.updateFrom = updateFrom === "pre" ? PRE_TAG_RELEASES : PRE_TAG_RELEASES.slice(1);
      doc.blockedFrom = {};
    },
  });
  writeFileSync(`${manifestPath}.sig`, "SIGNATURE");

  const childEnv = {
    ...gitEnv,
    PATH: `${stubs}:${process.env.PATH}`,
    HOME: root,
    CI_COMMIT_BRANCH: "main",
    CI_COMMIT_SHA: tested,
    CI_API_V4_URL: "https://gitlab.example.test/api/v4",
    CI_PROJECT_ID: "1",
    CI_REGISTRY: "registry.example.test",
    CI_REGISTRY_USER: "ci-user",
    CI_REGISTRY_PASSWORD: "TEST-NOT-A-REAL-PASSWORD",
    CI_REGISTRY_IMAGE: REGISTRY_IMAGE,
    GHCR_PUBLISH_TOKEN: "TEST-NOT-A-REAL-GHCR-TOKEN",
    GITLAB_RELEASE_TOKEN: "TEST-NOT-A-REAL-GITLAB-TOKEN",
    STUB_LOG: log,
    STUB_REGISTRY_DIR: registry,
    STUB_REVISION: tested,
    STUB_IMAGE_VERSION: version,
  };
  if (ci) childEnv.GITLAB_CI = "true";
  if (helpers) {
    childEnv.PROMOTE_VERIFY_SCRIPT = join(stubs, "verify");
    childEnv.PROMOTE_VERIFY_MANIFEST_SCRIPT = join(stubs, "verify-manifest");
  }
  if (withManifest) childEnv.ORBIT_RELEASE_MANIFEST = manifestPath;
  Object.assign(childEnv, env);

  const result = failOnProcessDeadline(
    spawnSync("bash", [join(work, "scripts/ci/promote-stable.sh")], {
      cwd: work,
      encoding: "utf8",
      env: childEnv,
      ...processGuard(),
    }),
    { label: "promote-stable.sh" },
  );

  const calls = readFileSync(log, "utf8").split("\n").filter(Boolean);
  return {
    result,
    calls,
    version,
    stubs,
    manifestPath,
    writes: {
      logins: calls.filter((c) => c.startsWith("docker login")),
      creates: calls.filter((c) => c.startsWith("docker buildx imagetools create")),
      tagPosts: calls.filter((c) => c.startsWith("curl") && c.includes("/repository/tags")),
    },
  };
}

// A value no real message would contain by accident.
const SECRET_VALUE = "zq-distinct-override-value-9f3a71";

describe("promote-stable.sh refuses overrides under GITLAB_CI (#2042)", () => {
  it.each([
    "PROMOTE_NODE",
    "PROMOTE_VERIFY_SCRIPT",
    "PROMOTE_VERIFY_MANIFEST_SCRIPT",
    "ORBIT_PROMOTE_SKIP_UPDATE_PATH",
    "GHCR_IMAGE",
    "GIT_REMOTE",
    "PROMOTE_ANYTHING",
  ])("%s set under GITLAB_CI=true: refused by name, value not echoed, nothing written", (name) => {
    const s = run({ ci: true, env: { [name]: SECRET_VALUE } });
    expect(s.result.status).not.toBe(0);
    expect(s.result.stderr).toContain(name);
    expect(s.result.stderr).not.toContain(SECRET_VALUE);
    expect(s.result.stdout).not.toContain(SECRET_VALUE);
    expect(s.writes.logins).toEqual([]);
    expect(s.writes.creates).toEqual([]);
    expect(s.writes.tagPosts).toEqual([]);
  });

  it("a variable set to the empty string is still refused, by name", () => {
    const s = run({ ci: true, env: { PROMOTE_NODE: "" } });
    expect(s.result.status).not.toBe(0);
    expect(s.result.stderr).toContain("PROMOTE_NODE");
    expect(s.writes.logins).toEqual([]);
    expect(s.writes.creates).toEqual([]);
    expect(s.writes.tagPosts).toEqual([]);
  });

  it("names every override found, and no value", () => {
    const s = run({ ci: true, env: { PROMOTE_NODE: SECRET_VALUE, GIT_REMOTE: SECRET_VALUE } });
    expect(s.result.status).not.toBe(0);
    expect(s.result.stderr).toContain("PROMOTE_NODE");
    expect(s.result.stderr).toContain("GIT_REMOTE");
    expect(s.result.stderr).not.toContain(SECRET_VALUE);
  });

  it("PREVIEW_DIGEST under GITLAB_CI=true is not refused for being set", () => {
    const s = run({ ci: true, env: { PREVIEW_DIGEST: DIGEST } });
    // It gets past the override guard: the digest line is printed.
    expect(s.result.stdout).toContain("digest from PREVIEW_DIGEST");
  });

  it("ORBIT_RELEASE_MANIFEST under GITLAB_CI=true is not refused for being set", () => {
    const s = run({ ci: true, withManifest: true });
    expect(s.result.stderr).not.toContain("ORBIT_RELEASE_MANIFEST is set");
    // Not refused as an override: the run reaches the digest resolution step.
    expect(s.result.stdout).toContain("digest from");
  });
});

describe("promote-stable.sh overrides still work without GITLAB_CI (#2042)", () => {
  it("PROMOTE_VERIFY_* overrides carry a full promotion to the end", () => {
    const s = run({ helpers: true, withManifest: true });
    expect(s.result.stderr).not.toMatch(/PROMOTE_VERIFY/u);
    expect(s.result.status, s.result.stderr).toBe(0);
    expect(s.writes.creates.length).toBeGreaterThan(0);
    expect(s.writes.tagPosts.length).toBeGreaterThan(0);
  });

  it("ORBIT_PROMOTE_SKIP_UPDATE_PATH, GHCR_IMAGE-free default and GIT_REMOTE=origin are accepted", () => {
    const s = run({
      helpers: true,
      withManifest: true,
      env: { ORBIT_PROMOTE_SKIP_UPDATE_PATH: "true", GIT_REMOTE: "origin", GHCR_IMAGE: IMAGE },
    });
    expect(s.result.stderr).not.toMatch(/ORBIT_PROMOTE_SKIP_UPDATE_PATH|GIT_REMOTE|GHCR_IMAGE/u);
    expect(s.result.status, s.result.stderr).toBe(0);
  });
});

describe("promote_stable job rule (#2042)", () => {
  it("the main-branch rule requires $CI_PIPELINE_SOURCE == \"push\"", () => {
    const block = jobBlock("promote_stable");
    const rulesText = block.slice(block.indexOf("\n  rules:"), block.indexOf("\n  script:"));
    const mainRule = rulesText.split(/\n    - /u).find((r) => r.includes('$CI_COMMIT_BRANCH == "main"'));
    expect(mainRule).toBeDefined();
    expect(mainRule).toContain('$CI_PIPELINE_SOURCE == "push"');
  });
});
