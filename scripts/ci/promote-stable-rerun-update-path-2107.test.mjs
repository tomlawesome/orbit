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
import { PROCESS_TEST_TIMEOUT_MS, failOnProcessDeadline, processGuard } from "../process-budget.mjs";

/*
 * #2107 (audit finding D-F2 on #2103): a rerun after the release's own Git tag
 * exists must get past the update-path check (#1667).
 *
 * The signed manifest's updateFrom was fixed BEFORE the release tag existed, so
 * on a rerun the stable tags now include the release's own tag and
 * `upgrade-versions.mjs --check-update-from` compares against a list the
 * manifest could never have held. The #2065 resume tests hid this by setting
 * ORBIT_PROMOTE_SKIP_UPDATE_PATH; nothing here sets it.
 *
 * Modelling the rerun: same real-Git harness as promote-stable-resume-2065
 * (bare remote, real calculator, real upgrade-versions.mjs; only docker, curl
 * and the two shared verifiers are fake). The scratch remote holds
 * v1.3.0, v1.2.5 and v1.2.4 (so the "newest three" window is full) and, in the
 * rerun cases, an annotated tag for the release at the tested commit, which the
 * script's `git fetch --tags` brings into the local tag list that
 * `git tag --list` (repositoryTags) reads, exactly as after a real first run.
 * The manifest is handed in by path (ORBIT_RELEASE_MANIFEST) with a .sig beside it.
 */
vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS });

const repoRoot = new URL("../../", import.meta.url).pathname;
const IMAGE = "ghcr.io/tomlawesome/orbit";
const REGISTRY_IMAGE = "registry.example.test/group/orbit";
const DIGEST = `sha256:${"1".repeat(64)}`;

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
  "scripts/ci/upgrade-versions.mjs",
  "scripts/ci/lib-digest.sh",
];

// Stable releases that exist before the one being promoted, newest first.
const PRE_TAG_RELEASES = ["v1.3.0", "v1.2.5", "v1.2.4"];
const OLDER_TAGS = PRE_TAG_RELEASES.slice(1);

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
  updateFrom = "pre",
} = {}) {
  const root = mkdtempSync(join(tmpdir(), "promote-rerun-2107-"));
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
  for (const tag of OLDER_TAGS.slice().reverse()) git(work, "tag", "-a", tag, "-m", tag);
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

  // The signed manifest as record_image made it BEFORE the release tag existed:
  // updateFrom is the newest stable releases then. "withOwn" and "stale" are
  // manifests that do not match that list.
  const updateFromLists = {
    pre: PRE_TAG_RELEASES,
    withOwn: [version, ...PRE_TAG_RELEASES].slice(0, 3),
    stale: PRE_TAG_RELEASES.slice(1),
  };
  const manifestPath = join(root, "orbit-release-manifest.json");
  // Made by the real producer (write-release-manifest.sh, #2126), so the digest is at
  // image.digest as in a real manifest; only the two lists are then set to the case's.
  writeRealManifest(manifestPath, {
    digest: DIGEST,
    version,
    patch: (doc) => {
      doc.updateFrom = updateFromLists[updateFrom];
      // #2113 note 86732: no blocked release among these tags, so blockedFrom is {}.
      doc.blockedFrom = {};
    },
  });
  writeFileSync(`${manifestPath}.sig`, "SIGNATURE");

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
        ORBIT_RELEASE_MANIFEST: manifestPath,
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
const MISMATCH = "updateFrom does not match the stable tags";

describe("promote-stable.sh update-path check on a rerun (#2107)", () => {
  it("S1: finishes a rerun when updateFrom is the stable list from before the release's own tag", () => {
    const s = scenario({ tagAt: "tested", versionDigest: DIGEST, latestDigest: DIGEST });
    expect(s.result.stderr).not.toContain("updateFrom");
    expect(s.result.status, s.result.stderr).toBe(0);
    expect(s.result.stdout).toContain(RESUME_LINE);
    expect(s.writes.creates).toEqual([]);
    expect(s.writes.tagPosts).toEqual([]);
  });

  it("S2: gets past the update-path check when the retag is still owed (no GHCR version tag)", () => {
    const s = scenario({ tagAt: "tested", latestDigest: DIGEST });
    expect(s.result.stderr).not.toContain("updateFrom");
    expect(s.result.status).not.toBe(0);
    expect(s.result.stderr).not.toContain("does not match calculated version");
    expect(s.result.stderr).toContain(`${IMAGE}:${s.version}`);
    expect(s.result.stderr).toMatch(/refusing to overwrite a shipped release/u);
    expect(s.result.stdout).not.toContain(RESUME_LINE);
    expect(s.writes.ghcrLogins).toEqual([]);
    expect(s.writes.creates).toEqual([]);
    expect(s.writes.tagPosts).toEqual([]);
  });

  it.each([
    ["S3a: updateFrom includes the release's own tag (manifest recorded after the tag)", "withOwn"],
    ["S3b: updateFrom is stale (misses the newest pre-tag stable release)", "stale"],
  ])("%s: the rerun is refused with the updateFrom mismatch", (_name, updateFrom) => {
    const s = scenario({ tagAt: "tested", versionDigest: DIGEST, latestDigest: DIGEST, updateFrom });
    expect(s.result.status).not.toBe(0);
    expect(s.result.stderr).toContain(MISMATCH);
    expect(s.result.stdout).not.toContain(RESUME_LINE);
    expect(s.writes.creates).toEqual([]);
    expect(s.writes.tagPosts).toEqual([]);
  });
});
