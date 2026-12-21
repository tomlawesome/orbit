import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

import { processGuard } from "../process-budget.mjs";

/*
 * Test support (#2126): builds an orbit-release-manifest.json by running the real
 * producer, scripts/ci/write-release-manifest.sh, so tests read the shape record_image
 * really writes (image.digest) rather than a hand-written stub. The producer writes under
 * its own repository root, so it runs in a scratch git repository holding a copy of the
 * scripts and a few stable tags (its updateFrom/releases lists are read from tags).
 */
const scriptsDir = new URL("../", import.meta.url).pathname;

const GIT_ENV = {
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.test",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.test",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
};

function git(cwd, ...args) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, ...GIT_ENV } });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout.trim();
}

let scratch = null;
function scratchRepo() {
  if (scratch) return scratch;
  const dir = mkdtempSync(join(tmpdir(), "release-manifest-fixture-"));
  git(dir, "init", "-q", "-b", "main");
  cpSync(scriptsDir, join(dir, "scripts"), {
    recursive: true,
    filter: (source) => !/\.test\.mjs$|node_modules|\/fixtures(\/|$)/u.test(source),
  });
  cpSync(join(scriptsDir, "../package.json"), join(dir, "package.json"));
  writeFileSync(join(dir, "launcher-linux-amd64.tar.gz"), "amd64 archive\n");
  writeFileSync(join(dir, "launcher-linux-arm64.tar.gz"), "arm64 archive\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "base");
  for (const tag of ["v1.0.0", "v1.0.1", "v1.1.0"]) git(dir, "tag", "-a", tag, "-m", tag);
  scratch = { dir, commit: git(dir, "rev-parse", "HEAD") };
  return scratch;
}

/** Runs the real producer for `digest`; returns the manifest's text. */
export function realManifest({ digest, repository = "registry.example.test/group/orbit", version = "v1.2.0", branch = "preview" }) {
  const { dir, commit } = scratchRepo();
  const result = spawnSync("bash", [join(dir, "scripts/ci/write-release-manifest.sh"), repository, digest], {
    cwd: dir,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      ...GIT_ENV,
      ORBIT_VERSION: version,
      ORBIT_LAUNCHER_TAG: "v0.1.0",
      ORBIT_LAUNCHER_COMMIT: "c".repeat(40),
      ORBIT_LAUNCHER_AMD64_ARCHIVE: join(dir, "launcher-linux-amd64.tar.gz"),
      ORBIT_LAUNCHER_ARM64_ARCHIVE: join(dir, "launcher-linux-arm64.tar.gz"),
      CI_COMMIT_SHA: commit,
      CI_COMMIT_BRANCH: branch,
    },
    ...processGuard(),
  });
  if (result.status !== 0) throw new Error(`write-release-manifest.sh failed: ${result.stderr}`);
  return readFileSync(join(dir, ".orbit-supply-chain/orbit-release-manifest.json"), "utf8");
}

/** Writes a real producer manifest for `digest` to `path`; optional `patch(doc)` edits the parsed JSON. */
export function writeRealManifest(path, { patch, ...options }) {
  const doc = JSON.parse(realManifest(options));
  if (patch) patch(doc);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, JSON.stringify(doc));
}
