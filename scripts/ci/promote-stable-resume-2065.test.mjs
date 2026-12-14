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

import { PROCESS_TEST_TIMEOUT_MS, failOnProcessDeadline, processGuard } from "../process-budget.mjs";

/*
 * #2065: a rerun of scripts/ci/promote-stable.sh after the Git tag for the
 * version exists must finish the job (an idempotent retry), not fail at the
 * version comparison.
 *
 * Why this file exists beside scripts/promote-stable.test.mjs: that file stubs
 * `git`, so the stable tag list the real scripts/calculate-version.mjs reads
 * never contains the tag the promotion itself creates, and the defect (the
 * calculator returns the NEXT version once the tag exists) was unreachable.
 * Here nothing about Git or Node is stubbed. The script and the scripts it
 * calls (calculate-version.mjs, release-notes.mjs, stable-promotion-policy.mjs)
 * are copied into a scratch Git repository that has a bare remote holding
 * main, preview and the tags, so `git ls-remote`, `git fetch --tags`, the
 * version calculation, the changelog check and the promotion policy all run
 * for real. Only the network-facing commands are fake: `docker` (an in-memory
 * registry in a directory), `curl` (records the call) and the two shared
 * verifier scripts the script lets a test replace (evidence gate, manifest
 * signature; the manifest cross-check itself is switched off with
 * ORBIT_PROMOTE_SKIP_UPDATE_PATH, as the sibling tests do).
 */
vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS });

const repoRoot = new URL("../../", import.meta.url).pathname;
const IMAGE = "ghcr.io/tomlawesome/orbit";
const REGISTRY_IMAGE = "registry.example.test/group/orbit";
const DIGEST = `sha256:${"1".repeat(64)}`;
const OTHER_DIGEST = `sha256:${"2".repeat(64)}`;

// Real files the script needs, copied into each scratch repository.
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
  "scripts/ci/lib-digest.sh",
];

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
 * Builds a scratch repository (the script's own repo root) with a bare remote.
 * History: C0 holds the scripts and the stable tag v1.3.0; T (the tested
 * commit) adds the CHANGELOG section for the version the real calculator
 * returns while only v1.3.0 exists. main and preview both sit at T.
 *
 * tagAt: null (no stable tag for VERSION yet), "tested" (annotated tag at T)
 * or "other" (annotated tag at C0).
 */
function scenario({
  tagAt = null,
  changelog = true,
  versionDigest = null,
  latestDigest = null,
  embeddedVersion = null,
} = {}) {
  const root = mkdtempSync(join(tmpdir(), "promote-resume-2065-"));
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
  const base = git(work, "rev-parse", "HEAD");
  git(work, "tag", "-a", "v1.3.0", "-m", "v1.3.0");

  // The real calculator, with only v1.3.0 present: the version being promoted.
  const calculated = spawnSync("node", ["scripts/calculate-version.mjs", "--channel", "preview"], {
    cwd: work,
    encoding: "utf8",
    env: gitEnv,
  });
  if (calculated.status !== 0) throw new Error(`calculator failed: ${calculated.stderr}`);
  const version = calculated.stdout.trim();

  if (changelog) {
    writeFileSync(
      join(work, "CHANGELOG.md"),
      `# Changelog\n\n## Unreleased\n\n- pending\n\n## [${version.replace(/^v/u, "")}] - 2026-12-01\n\n- A change.\n`,
    );
  }
  writeFileSync(join(work, "feature.txt"), "tested\n");
  git(work, "add", ".");
  git(work, "commit", "-m", "tested change");
  const tested = git(work, "rev-parse", "HEAD");
  git(work, "branch", "preview");
  if (tagAt === "tested") git(work, "tag", "-a", version, "-m", version, tested);
  if (tagAt === "other") git(work, "tag", "-a", version, "-m", version, base);
  git(work, "push", "origin", "main", "preview", "--tags");

  const seed = (ref, digest) => writeFileSync(join(registry, ref.replace(/[/:@*]/gu, "_")), digest);
  seed(`${IMAGE}:preview`, DIGEST);
  seed(`${IMAGE}:sha-${tested}`, DIGEST);
  if (versionDigest) seed(`${IMAGE}:${version}`, versionDigest);
  if (latestDigest) seed(`${IMAGE}:latest`, latestDigest);

  for (const [name, body] of [
    ["docker", DOCKER_STUB],
    ["curl", CURL_STUB],
    ["verify", VERIFY_STUB],
    ["verify-manifest", "#!/usr/bin/env bash\nexit 0\n"],
  ]) {
    writeFileSync(join(stubs, name), body);
    chmodSync(join(stubs, name), 0o755);
  }

  const result = failOnProcessDeadline(
    spawnSync("bash", [join(work, "scripts/ci/promote-stable.sh")], {
      cwd: work,
      encoding: "utf8",
      env: {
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
        PROMOTE_VERIFY_SCRIPT: join(stubs, "verify"),
        PROMOTE_VERIFY_MANIFEST_SCRIPT: join(stubs, "verify-manifest"),
        ORBIT_PROMOTE_SKIP_UPDATE_PATH: "1",
        STUB_LOG: log,
        STUB_REGISTRY_DIR: registry,
        STUB_REVISION: tested,
        STUB_IMAGE_VERSION: embeddedVersion ?? version,
      },
      ...processGuard(),
    }),
    { label: "promote-stable.sh" },
  );

  const calls = readFileSync(log, "utf8").split("\n").filter(Boolean);
  return {
    result,
    calls,
    version,
    tested,
    base,
    // The three kinds of write the script can make.
    writes: {
      logins: calls.filter((c) => c.startsWith("docker login")),
      ghcrLogins: calls.filter((c) => c.startsWith("docker login") && c.includes("ghcr.io")),
      creates: calls.filter((c) => c.startsWith("docker buildx imagetools create")),
      tagPosts: calls.filter((c) => c.startsWith("curl") && c.includes("/repository/tags")),
    },
  };
}

const RESUME_LINE = "resuming, nothing left to do";

describe("promote-stable.sh rerun after the stable tag exists (#2065)", () => {
  // Requirement 1 and 4: tag at the tested commit, GHCR complete.
  it("finishes a rerun with the tag at the tested commit and GHCR complete, writing nothing", () => {
    const s = scenario({ tagAt: "tested", versionDigest: DIGEST, latestDigest: DIGEST });
    expect(s.result.stderr).not.toContain("does not match calculated version");
    expect(s.result.status, s.result.stderr).toBe(0);
    expect(s.result.stdout).toContain(RESUME_LINE);
    expect(s.writes.ghcrLogins).toEqual([]);
    expect(s.writes.creates).toEqual([]);
    expect(s.writes.tagPosts).toEqual([]);
  });

  // Requirement 1: one line, naming the tag, saying it exists at the tested commit and the version check is skipped.
  it("prints one line saying the tag exists at the tested commit and the version check is skipped", () => {
    const s = scenario({ tagAt: "tested", versionDigest: DIGEST, latestDigest: DIGEST });
    expect(s.result.status, s.result.stderr).toBe(0);
    const lines = s.result.stdout
      .split("\n")
      .filter((l) => /already exists/iu.test(l) && /version check/iu.test(l) && /skipped/iu.test(l));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(s.version);
    expect(lines[0]).toMatch(/tested commit/iu);
  });

  // Requirement 1: every other check still runs on the rerun.
  it("still runs the changelog check on a rerun", () => {
    const s = scenario({ tagAt: "tested", changelog: false, versionDigest: DIGEST, latestDigest: DIGEST });
    expect(s.result.status).not.toBe(0);
    expect(s.result.stderr).toContain(`CHANGELOG.md has no non-empty section for ${s.version}`);
    expect(s.writes.creates).toEqual([]);
    expect(s.writes.tagPosts).toEqual([]);
  });

  it("still runs the evidence gate on a rerun", () => {
    const s = scenario({ tagAt: "tested", versionDigest: DIGEST, latestDigest: DIGEST });
    expect(s.result.status, s.result.stderr).toBe(0);
    expect(s.calls).toContain(`verify-evidence ${DIGEST} ${s.tested}`);
  });

  // Requirement 2: the tag at any other commit.
  it("fails naming both commits when the tag is at another commit, and writes nothing", () => {
    const s = scenario({ tagAt: "other", versionDigest: DIGEST, latestDigest: DIGEST });
    expect(s.result.status).not.toBe(0);
    expect(s.result.stderr).toContain(s.base);
    expect(s.result.stderr).toContain(s.tested);
    expect(s.result.stdout).not.toContain(RESUME_LINE);
    expect(s.writes.logins).toEqual([]);
    expect(s.writes.creates).toEqual([]);
    expect(s.writes.tagPosts).toEqual([]);
  });

  // Requirement 3: no such tag, unchanged behaviour.
  it("promotes normally when the tag does not exist yet", () => {
    const s = scenario({});
    expect(s.result.status, s.result.stderr).toBe(0);
    expect(s.result.stdout).not.toMatch(/version check/iu);
    expect(s.result.stdout).not.toContain(RESUME_LINE);
    expect(s.writes.creates).toHaveLength(1);
    expect(s.writes.creates[0]).toContain(`--tag ${IMAGE}:${s.version}`);
    expect(s.writes.creates[0]).toContain(`--tag ${IMAGE}:latest`);
    expect(s.writes.tagPosts).toHaveLength(1);
    expect(s.writes.tagPosts[0]).toContain(`tag_name=${s.version}`);
    expect(s.writes.tagPosts[0]).toContain(`ref=${s.tested}`);
  });

  it("still requires the embedded version to equal the calculated one when the tag does not exist", () => {
    const s = scenario({ embeddedVersion: "v9.9.9" });
    expect(s.result.status).not.toBe(0);
    expect(s.result.stderr).toContain("does not match calculated version");
    expect(s.writes.logins).toEqual([]);
    expect(s.writes.creates).toEqual([]);
    expect(s.writes.tagPosts).toEqual([]);
  });

  // Requirement 5: the tag at the tested commit does not excuse a GHCR version that is missing or elsewhere.
  it("still refuses when the tag is at the tested commit but GHCR has no version tag", () => {
    const s = scenario({ tagAt: "tested", latestDigest: DIGEST });
    expect(s.result.status).not.toBe(0);
    expect(s.result.stderr).not.toContain("does not match calculated version");
    expect(s.result.stderr).toContain(`${IMAGE}:${s.version}`);
    expect(s.result.stderr).toMatch(/refusing to overwrite a shipped release/u);
    expect(s.result.stdout).not.toContain(RESUME_LINE);
    expect(s.writes.ghcrLogins).toEqual([]);
    expect(s.writes.creates).toEqual([]);
    expect(s.writes.tagPosts).toEqual([]);
  });

  it("still refuses when the tag is at the tested commit but GHCR's version tag holds another digest", () => {
    const s = scenario({ tagAt: "tested", versionDigest: OTHER_DIGEST, latestDigest: DIGEST });
    expect(s.result.status).not.toBe(0);
    expect(s.result.stderr).not.toContain("does not match calculated version");
    expect(s.result.stderr).toContain(`${IMAGE}:${s.version} already exists in GHCR`);
    expect(s.result.stdout).not.toContain(RESUME_LINE);
    expect(s.writes.ghcrLogins).toEqual([]);
    expect(s.writes.creates).toEqual([]);
    expect(s.writes.tagPosts).toEqual([]);
  });

  it("does not report a finished rerun when GHCR's latest holds another digest", () => {
    const s = scenario({ tagAt: "tested", versionDigest: DIGEST, latestDigest: OTHER_DIGEST });
    expect(s.result.status).not.toBe(0);
    expect(s.result.stderr).not.toContain("does not match calculated version");
    expect(s.result.stdout).not.toContain(RESUME_LINE);
    expect(s.writes.creates).toEqual([]);
    expect(s.writes.tagPosts).toEqual([]);
  });
});
