import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS, failOnProcessDeadline, processGuard } from "../process-budget.mjs";

/*
 * #2066: scripts/ci/hotfix-promotion-gate.sh is the first job on a `preview`
 * push. It writes HOTFIX_PROMOTED=true to a dotenv only when HEAD is a merge
 * commit whose second parent P2 has an identical tree, `sha-<P2>` resolves in
 * the registry, the image's source-branch label is hotfix/*, its revision label
 * is P2, and the unchanged verifier passes for ORBIT_COMMIT=P2 and
 * ORBIT_REF=<label>. In every other case, errors included, it writes
 * HOTFIX_PROMOTED=false. It always exits 0 and uses only local git for the
 * parent and tree checks.
 *
 * Driven against a real throwaway git repository (merge commits with identical
 * and different trees) and stub docker and verifier on PATH, the pattern of
 * scripts/publish-channel.test.mjs. The gate script is copied into the
 * repository under test, with the repository's shell helpers, so it finds its
 * own repository root there.
 *
 * Assumed, since the issue does not name them: the dotenv path comes from
 * HOTFIX_GATE_ENV (default hotfix-gate.env in the working directory); the
 * verifier is overridable by ORBIT_VERIFY_SCRIPT (as publish-channel.sh does);
 * the registry is read with `docker buildx imagetools inspect` and `docker
 * image inspect`, as promote-stable.sh does.
 */
vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS });

const REPO_ROOT = new URL("../../", import.meta.url).pathname;
const SCRIPT_REL = "scripts/ci/hotfix-promotion-gate.sh";
const IMAGE = "registry.example.test/ai/orbit";
const DIGEST = `sha256:${"3".repeat(64)}`;

const GIT_ENV = {
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.test",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.test",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
};

const DOCKER_STUB = [
  "#!/usr/bin/env bash",
  "set -uo pipefail",
  'log="$STUB_LOG"',
  "sanitize() { printf '%s' \"$1\" | tr '/:@*' '____'; }",
  "printf 'docker\\x1f%s\\x1e' \"$*\" >> \"$log\"",
  '[ -z "${STUB_DOCKER_FAIL:-}" ] || exit 1',
  'case "$1" in',
  "  buildx)",
  '    case "$3" in',
  "      inspect)",
  '        ref="$4"',
  '        case "$ref" in *@sha256:*) printf "Digest: %s\\n" "${ref#*@}"; exit 0 ;; esac',
  '        file="$STUB_DIGESTS_DIR/$(sanitize "$ref")"',
  '        if [ -f "$file" ]; then printf "Digest: %s\\n" "$(cat "$file")"; exit 0; fi',
  "        exit 1",
  "        ;;",
  "    esac",
  "    ;;",
  "  pull|login) exit 0 ;;",
  "  image)",
  '    [ -z "${STUB_IMAGE_INSPECT_FAIL:-}" ] || exit 1',
  '    fmt="$4"',
  '    case "$fmt" in',
  "      *revision*) printf '%s' \"${STUB_LABEL_REVISION:-}\" ;;",
  "      *release-stage*) printf '%s' \"${STUB_LABEL_RELEASE_STAGE:-}\" ;;",
  "      *source-branch*) printf '%s' \"${STUB_LABEL_SOURCE_BRANCH:-}\" ;;",
  "      *version*) printf '%s' \"${STUB_LABEL_VERSION:-}\" ;;",
  "    esac",
  "    ;;",
  "  *) exit 1 ;;",
  "esac",
  "",
].join("\n");

const VERIFY_STUB = [
  "#!/usr/bin/env bash",
  "set -uo pipefail",
  "printf 'verify\\x1f%s\\x1f%s\\x1f%s\\x1f%s\\x1e' \"${ORBIT_IMAGE:-}\" \"${ORBIT_DIGEST:-}\" \"${ORBIT_COMMIT:-}\" \"${ORBIT_REF:-}\" >> \"$STUB_LOG\"",
  'if [ -n "${STUB_VERIFY_FAIL:-}" ]; then echo "verify-validation-evidence: refused" >&2; exit 13; fi',
  "exit 0",
  "",
].join("\n");

// A `git` that fails every call: "any command error" must mean full lane.
const GIT_BROKEN_STUB = ["#!/usr/bin/env bash", "echo 'fatal: stub git failure' >&2", "exit 128", ""].join("\n");

const git = (cwd, ...args) => execFileSync("/usr/bin/git", args, { cwd, env: { ...process.env, ...GIT_ENV }, encoding: "utf8" }).trim();

// A repository whose HEAD is a merge commit (or not), plus the commits' names.
function makeRepo(shape) {
  const dir = mkdtempSync(join(tmpdir(), "hotfix-gate-"));
  git(dir, "init", "-q", "-b", "preview");
  writeFileSync(join(dir, "app.txt"), "base\n");
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", "base");
  const out = { dir };
  if (shape === "single") {
    writeFileSync(join(dir, "app.txt"), "one parent\n");
    git(dir, "commit", "-q", "-am", "plain commit");
    out.head = git(dir, "rev-parse", "HEAD");
    out.p2 = null;
    return out;
  }
  git(dir, "checkout", "-q", "-b", "hotfix/x");
  writeFileSync(join(dir, "app.txt"), "fixed\n");
  git(dir, "commit", "-q", "-am", "the fix");
  out.p2 = git(dir, "rev-parse", "HEAD");
  git(dir, "checkout", "-q", "preview");
  if (shape === "different-tree") {
    // preview moved on after the hotfix branched, so the merge has a tree P2 lacks.
    writeFileSync(join(dir, "other.txt"), "preview only\n");
    git(dir, "add", ".");
    git(dir, "commit", "-q", "-m", "preview moved");
  }
  git(dir, "merge", "-q", "--no-ff", "-m", "Merge hotfix/x", "hotfix/x");
  out.head = git(dir, "rev-parse", "HEAD");
  out.p1 = git(dir, "rev-parse", "HEAD^1");
  return out;
}

// HOTFIX_GATE_SCRIPT points the suite at another copy of the script (a
// reviewer's draft, say) without touching the tree.
const SCRIPT_SOURCE = process.env.HOTFIX_GATE_SCRIPT ?? join(REPO_ROOT, SCRIPT_REL);

function installScript(dir) {
  for (const sub of ["scripts", "scripts/ci"]) {
    mkdirSync(join(dir, sub), { recursive: true });
    for (const file of readdirSync(join(REPO_ROOT, sub))) {
      if (file.endsWith(".sh")) copyFileSync(join(REPO_ROOT, sub, file), join(dir, sub, file));
    }
  }
  if (existsSync(SCRIPT_SOURCE)) copyFileSync(SCRIPT_SOURCE, join(dir, SCRIPT_REL));
}

function run({
  shape = "identical",
  seedImage = true,
  labelSourceBranch = "hotfix/x",
  labelRevision = null,
  verifyFail = false,
  dockerFail = false,
  imageInspectFail = false,
  brokenGit = false,
  envFileVar = true,
  extraEnv = {},
} = {}) {
  const repo = makeRepo(shape);
  installScript(repo.dir);
  const bin = mkdtempSync(join(tmpdir(), "hotfix-gate-bin-"));
  const digests = join(bin, "digests");
  mkdirSync(digests);
  const log = join(bin, "calls.log");
  writeFileSync(log, "");
  const stubs = { docker: DOCKER_STUB, verify: VERIFY_STUB };
  if (brokenGit) stubs.git = GIT_BROKEN_STUB;
  for (const [name, text] of Object.entries(stubs)) {
    writeFileSync(join(bin, name), text);
    chmodSync(join(bin, name), 0o755);
  }
  if (seedImage && repo.p2) writeFileSync(join(digests, `${IMAGE}:sha-${repo.p2}`.replace(/[/:@*]/gu, "_")), DIGEST);
  const envFile = join(repo.dir, "gate-out", "gate.env");
  mkdirSync(join(repo.dir, "gate-out"));
  const script = join(repo.dir, SCRIPT_REL);
  const result = failOnProcessDeadline(
    spawnSync("bash", [script], {
      cwd: repo.dir,
      encoding: "utf8",
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        HOME: repo.dir,
        ...GIT_ENV,
        CI_REGISTRY_IMAGE: IMAGE,
        CI_REGISTRY: "registry.example.test",
        CI_REGISTRY_USER: "gitlab-ci-token",
        CI_REGISTRY_PASSWORD: "TEST-PASSWORD-NOT-REAL",
        CI_COMMIT_SHA: repo.head,
        CI_COMMIT_BRANCH: "preview",
        CI_COMMIT_REF_NAME: "preview",
        CI_PIPELINE_SOURCE: "push",
        ...(envFileVar ? { HOTFIX_GATE_ENV: envFile } : {}),
        ORBIT_VERIFY_SCRIPT: join(bin, "verify"),
        HOTFIX_VERIFY_SCRIPT: join(bin, "verify"),
        STUB_LOG: log,
        STUB_DIGESTS_DIR: digests,
        STUB_LABEL_SOURCE_BRANCH: labelSourceBranch,
        STUB_LABEL_REVISION: labelRevision ?? repo.p2 ?? "",
        STUB_LABEL_RELEASE_STAGE: "hotfix",
        STUB_LABEL_VERSION: "v1.2.4-hotfix.1",
        ...(verifyFail ? { STUB_VERIFY_FAIL: "1" } : {}),
        ...(dockerFail ? { STUB_DOCKER_FAIL: "1" } : {}),
        ...(imageInspectFail ? { STUB_IMAGE_INSPECT_FAIL: "1" } : {}),
        ...extraEnv,
      },
      ...processGuard(),
    }),
    { label: "hotfix-promotion-gate" },
  );
  const calls = readFileSync(log, "utf8")
    .split("\x1e")
    .filter(Boolean)
    .map((call) => call.split("\x1f").filter(Boolean));
  const dotenv = (path = envFile) => (existsSync(path) ? readFileSync(path, "utf8") : null);
  return { result, calls, dotenv, repo, envFile };
}

const promoted = (dotenv) => /^HOTFIX_PROMOTED=true$/mu.test(dotenv ?? "");
const notPromoted = (dotenv) => /^HOTFIX_PROMOTED=false$/mu.test(dotenv ?? "") && !/HOTFIX_PROMOTED=true/u.test(dotenv);

describe("scripts/ci/hotfix-promotion-gate.sh (#2066)", () => {
  it("exists", () => {
    expect(existsSync(SCRIPT_SOURCE), `${SCRIPT_REL} is missing`).toBe(true);
  });

  it("promotes: a merge commit whose second parent has an identical tree, an image, a hotfix/* label, the right revision and a passing verifier", () => {
    const { result, dotenv, calls, repo } = run();
    expect(result.status, result.stderr).toBe(0);
    expect(promoted(dotenv()), dotenv()).toBe(true);
    // The unchanged verifier is asked about P2 and the label's ref.
    const verify = calls.find((call) => call[0] === "verify");
    expect(verify).toEqual(["verify", IMAGE, DIGEST, repo.p2, "hotfix/x"]);
  });

  it("writes the dotenv to hotfix-gate.env in the working directory when HOTFIX_GATE_ENV is not set", () => {
    const { result, repo, dotenv } = run({ envFileVar: false });
    expect(result.status, result.stderr).toBe(0);
    expect(promoted(dotenv(join(repo.dir, "hotfix-gate.env")))).toBe(true);
  });

  it("looks the image up as sha-<P2> in the project registry, never sha-<merge commit>", () => {
    const { calls, repo } = run();
    const lookups = calls.filter((call) => call[0] === "docker" && /imagetools inspect/u.test(call[1] ?? "")).map((call) => call[1]);
    expect(lookups.some((text) => text.includes(`${IMAGE}:sha-${repo.p2}`))).toBe(true);
    expect(lookups.some((text) => text.includes(`sha-${repo.head}`))).toBe(false);
  });

  it("full lane when the second parent's tree differs from HEAD's, without asking the registry", () => {
    const { result, dotenv, calls } = run({ shape: "different-tree" });
    expect(result.status, result.stderr).toBe(0);
    expect(notPromoted(dotenv()), dotenv()).toBe(true);
    expect(calls.filter((call) => call[0] === "docker" || call[0] === "verify")).toEqual([]);
  });

  it("full lane when HEAD has one parent, without asking the registry", () => {
    const { result, dotenv, calls } = run({ shape: "single" });
    expect(result.status, result.stderr).toBe(0);
    expect(notPromoted(dotenv()), dotenv()).toBe(true);
    expect(calls.filter((call) => call[0] === "docker" || call[0] === "verify")).toEqual([]);
  });

  it("full lane when sha-<P2> has no image", () => {
    const { result, dotenv, calls } = run({ seedImage: false });
    expect(result.status, result.stderr).toBe(0);
    expect(notPromoted(dotenv()), dotenv()).toBe(true);
    expect(calls.some((call) => call[0] === "verify")).toBe(false);
  });

  it("full lane when the image's source-branch label is not hotfix/*", () => {
    for (const labelSourceBranch of ["feature/x", "preview", "", "xhotfix/x"]) {
      const { result, dotenv, calls } = run({ labelSourceBranch });
      expect(result.status, `${labelSourceBranch}: ${result.stderr}`).toBe(0);
      expect(notPromoted(dotenv()), `${labelSourceBranch}: ${dotenv()}`).toBe(true);
      expect(calls.some((call) => call[0] === "verify"), labelSourceBranch).toBe(false);
    }
  });

  it("full lane when the image's revision label is not P2", () => {
    const { result, dotenv, calls } = run({ labelRevision: "b".repeat(40) });
    expect(result.status, result.stderr).toBe(0);
    expect(notPromoted(dotenv()), dotenv()).toBe(true);
    expect(calls.some((call) => call[0] === "verify")).toBe(false);
  });

  it("full lane when the verifier fails, and the gate itself still exits 0", () => {
    const { result, dotenv, calls } = run({ verifyFail: true });
    expect(result.status, result.stderr).toBe(0);
    expect(notPromoted(dotenv()), dotenv()).toBe(true);
    expect(calls.some((call) => call[0] === "verify")).toBe(true);
  });

  it("full lane, exit 0, when a command errors: registry commands failing", () => {
    for (const options of [{ dockerFail: true }, { imageInspectFail: true }]) {
      const { result, dotenv } = run(options);
      expect(result.status, `${JSON.stringify(options)}: ${result.stderr}`).toBe(0);
      expect(notPromoted(dotenv()), `${JSON.stringify(options)}: ${dotenv()}`).toBe(true);
    }
  });

  it("full lane, exit 0, when git itself errors", () => {
    const { result, dotenv } = run({ brokenGit: true });
    expect(result.status, result.stderr).toBe(0);
    expect(notPromoted(dotenv()), dotenv()).toBe(true);
  });

  it("full lane, exit 0, when the registry settings are missing", () => {
    const { result, dotenv } = run({ extraEnv: { CI_REGISTRY_IMAGE: "" } });
    expect(result.status, result.stderr).toBe(0);
    expect(notPromoted(dotenv()), dotenv()).toBe(true);
  });

  it("never keys on the merge message or the merge request API: no curl or API call is made", () => {
    const { calls } = run();
    expect(calls.some((call) => call[0] === "curl")).toBe(false);
    expect(readFileSync(SCRIPT_SOURCE, "utf8")).not.toMatch(/curl|CI_API_V4_URL|merge_requests/u);
  });

  it("is a bash script with strict mode and shellcheck-clean shape: it declares a shebang", () => {
    expect(readFileSync(SCRIPT_SOURCE, "utf8").startsWith("#!/usr/bin/env bash")).toBe(true);
  });
});
