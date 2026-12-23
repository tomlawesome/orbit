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
 * #2127/#2128 (item 2): the same gate also answers PREVIEW_ALREADY_PUBLISHED.
 * After a release, `main` is merged back into `preview` without changing a
 * file. The dotenv then holds HOTFIX_PROMOTED=true and
 * PREVIEW_ALREADY_PUBLISHED=true when HEAD has two parents that both have
 * HEAD's tree, `:preview` and `sha-<R>` resolve to one digest, the image's
 * source-branch label is `preview` or `hotfix/*`, its revision label R is a
 * full commit id, an ancestor of HEAD with HEAD's tree, and the unchanged
 * verifier accepts the digest for ORBIT_COMMIT=R and ORBIT_REF=<label>. A
 * promoted hotfix gives true/false; everything else and every error gives
 * false/false. An image whose revision is HEAD itself is this push's own, seen
 * again on a pipeline retry, and not an earlier publish: false/false (gate 2). Both lines are always there, exit status is 0, and docker is
 * never asked to tag, push or create.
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
  if (shape.startsWith("backmerge")) return makeBackmerge(shape);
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

// An empty back-merge: HEAD merges `main` into `preview` and changes no file.
// Merges are made with commit-tree so each parent's tree can be chosen.
//   backmerge:             R is the first parent; both parents have HEAD's tree
//   backmerge-hotfix:      R is a hotfix tip below the first parent (a merge of it)
//   backmerge-first-only:  only the first parent has HEAD's tree
//   backmerge-second-only: only the second parent has HEAD's tree
// `r` is the commit the image was built from, `base` an ancestor with another
// tree, `side` a commit with HEAD's tree that is not an ancestor.
function makeBackmerge(shape) {
  const dir = mkdtempSync(join(tmpdir(), "hotfix-gate-"));
  git(dir, "init", "-q", "-b", "preview");
  writeFileSync(join(dir, "app.txt"), "base\n");
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", "base");
  const base = git(dir, "rev-parse", "HEAD");
  // The message counts up: two merges of the same parents in one second would be one commit.
  let merges = 0;
  const merge = (tree, ...parents) => git(dir, "commit-tree", tree, ...parents.flatMap((p) => ["-p", p]), "-m", `merge ${++merges}`);
  let r;
  let p1;
  if (shape === "backmerge-hotfix") {
    git(dir, "checkout", "-q", "-b", "hotfix/x");
    writeFileSync(join(dir, "app.txt"), "fixed\n");
    git(dir, "commit", "-q", "-am", "the fix");
    r = git(dir, "rev-parse", "HEAD");
    git(dir, "checkout", "-q", "preview");
    p1 = merge(`${r}^{tree}`, base, r);
    git(dir, "reset", "-q", "--hard", p1);
  } else {
    writeFileSync(join(dir, "app.txt"), "fixed\n");
    git(dir, "commit", "-q", "-am", "feature");
    r = git(dir, "rev-parse", "HEAD");
    p1 = r;
    if (shape === "backmerge-second-only") {
      writeFileSync(join(dir, "other.txt"), "preview only\n");
      git(dir, "add", ".");
      git(dir, "commit", "-q", "-m", "preview moved");
      p1 = git(dir, "rev-parse", "HEAD");
    }
  }
  const releaseTree = `${r}^{tree}`;
  git(dir, "checkout", "-q", "-b", "main", base);
  let p2;
  if (shape === "backmerge-first-only") {
    writeFileSync(join(dir, "other.txt"), "main only\n");
    git(dir, "add", ".");
    git(dir, "commit", "-q", "-m", "main only");
    p2 = git(dir, "rev-parse", "HEAD");
  } else {
    p2 = merge(releaseTree, base, r);
  }
  git(dir, "checkout", "-q", "preview");
  const tree = shape === "backmerge-first-only" ? `${p1}^{tree}` : `${p2}^{tree}`;
  const head = merge(tree, p1, p2);
  git(dir, "reset", "-q", "--hard", head);
  const side = git(dir, "commit-tree", `${head}^{tree}`, "-m", "side");
  return { dir, head, p1, p2, r, base, side, backmerge: true };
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
  labelRevision: labelRevisionOption = null,
  verifyFail = false,
  dockerFail = false,
  imageInspectFail = false,
  brokenGit = false,
  envFileVar = true,
  previewDigest = DIGEST,
  shaRDigest = DIGEST,
  extraEnv = {},
} = {}) {
  const repo = makeRepo(shape);
  // labelRevision may be a function of the repository, for ids only it knows.
  const revision = typeof labelRevisionOption === "function" ? labelRevisionOption(repo) : labelRevisionOption;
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
  const seed = (ref, digest) => digest && writeFileSync(join(digests, ref.replace(/[/:@*]/gu, "_")), digest);
  if (seedImage && repo.p2 && !repo.backmerge) seed(`${IMAGE}:sha-${repo.p2}`, DIGEST);
  // A back-merge's `sha-<R>` is looked up under the revision label's own value.
  if (repo.backmerge) {
    seed(`${IMAGE}:preview`, previewDigest);
    seed(`${IMAGE}:sha-${revision ?? repo.r}`, shaRDigest);
  }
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
        STUB_LABEL_REVISION: revision ?? repo.r ?? repo.p2 ?? "",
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

  // Both lines are always written, once each.
  const lineValues = (dotenv, key) => (dotenv ?? "").split("\n").filter((line) => line.startsWith(`${key}=`)).map((line) => line.slice(key.length + 1));
  const answer = (dotenv) => [lineValues(dotenv, "HOTFIX_PROMOTED"), lineValues(dotenv, "PREVIEW_ALREADY_PUBLISHED")];
  const registryWrites = (calls) => calls.filter((call) => call[0] === "docker" && /(^|\s)(tag|push|create)(\s|$)/u.test(call[1] ?? ""));
  const BACKMERGE_SHAPES = ["backmerge", "backmerge-hotfix"];

  describe("an empty back-merge (#2127, #2128)", () => {
    it.each(BACKMERGE_SHAPES)("%s: both parents have HEAD's tree and the image checks out: true and true", (shape) => {
      const { result, dotenv, calls, repo } = run({ shape });
      expect(result.status, result.stderr).toBe(0);
      expect(answer(dotenv())).toEqual([["true"], ["true"]]);
      expect(registryWrites(calls)).toEqual([]);
      expect(calls.filter((call) => call[0] === "verify")).toEqual([["verify", IMAGE, DIGEST, repo.r, "hotfix/x"]]);
    });

    it("the image's revision is the first parent, or an older ancestor with the same tree", () => {
      const first = run({ shape: "backmerge" });
      expect(first.repo.r).toBe(first.repo.p1);
      expect(answer(first.dotenv())).toEqual([["true"], ["true"]]);
      const older = run({ shape: "backmerge-hotfix" });
      expect(older.repo.r).not.toBe(older.repo.p1);
      expect(answer(older.dotenv())).toEqual([["true"], ["true"]]);
    });

    it("looks up :preview and sha-<R> in the project registry", () => {
      const { calls, repo } = run({ shape: "backmerge" });
      const lookups = calls.filter((call) => call[0] === "docker" && /imagetools inspect/u.test(call[1] ?? "")).map((call) => call[1]);
      expect(lookups.some((text) => text.includes(`${IMAGE}:preview`))).toBe(true);
      expect(lookups.some((text) => text.includes(`${IMAGE}:sha-${repo.r}`))).toBe(true);
    });

    it("asks the verifier about R and the label's ref, whichever of preview or hotfix/* it is", () => {
      for (const labelSourceBranch of ["preview", "hotfix/x"]) {
        const { result, dotenv, calls, repo } = run({ shape: "backmerge", labelSourceBranch });
        expect(result.status, result.stderr).toBe(0);
        expect(answer(dotenv()), labelSourceBranch).toEqual([["true"], ["true"]]);
        expect(calls.find((call) => call[0] === "verify"), labelSourceBranch).toEqual(["verify", IMAGE, DIGEST, repo.r, labelSourceBranch]);
      }
    });

    it("writes the dotenv to the default file too when HOTFIX_GATE_ENV is not set", () => {
      const { result, repo, dotenv } = run({ shape: "backmerge", envFileVar: false });
      expect(result.status, result.stderr).toBe(0);
      expect(answer(dotenv(join(repo.dir, "hotfix-gate.env")))).toEqual([["true"], ["true"]]);
    });

    // Each condition failing on its own. [name, options, whether the verifier is reached]
    const FAILING = [
      ["only the first parent's tree matches", { shape: "backmerge-first-only" }],
      ["only the second parent's tree matches", { shape: "backmerge-second-only" }],
      ["HEAD has one parent", { shape: "single" }],
      ["sha-<R> is missing", { shaRDigest: null }],
      ["sha-<R> has another digest", { shaRDigest: `sha256:${"4".repeat(64)}` }],
      [":preview is missing", { previewDigest: null }],
      ["the source-branch label is main", { labelSourceBranch: "main" }],
      ["the source-branch label is empty", { labelSourceBranch: "" }],
      ["the source-branch label is feature/x", { labelSourceBranch: "feature/x" }],
      ["the revision label is short", { labelRevision: "abcdef1" }],
      ["the revision label is empty", { labelRevision: "" }],
      ["the revision label is not hex", { labelRevision: "z".repeat(40) }],
      ["the verifier refuses", { verifyFail: true }],
      ["docker fails", { dockerFail: true }],
      ["image inspect fails", { imageInspectFail: true }],
      ["git fails", { brokenGit: true }],
      ["the registry settings are missing", { extraEnv: { CI_REGISTRY_IMAGE: "" } }],
    ];

    it.each(FAILING)("%s: false and false, exit 0", (_name, options) => {
      const { result, dotenv, calls } = run({ shape: "backmerge", ...options });
      expect(result.status, result.stderr).toBe(0);
      expect(answer(dotenv())).toEqual([["false"], ["false"]]);
      expect(registryWrites(calls)).toEqual([]);
    });

    it("R that is not an ancestor of HEAD: false and false, even with HEAD's tree and an image", () => {
      for (const [name, label] of [["a commit outside HEAD's history", (repo) => repo.side], ["an id the repository does not have", () => "9".repeat(40)]]) {
        const { result, dotenv, calls } = run({ shape: "backmerge", labelRevision: label });
        expect(result.status, `${name}: ${result.stderr}`).toBe(0);
        expect(answer(dotenv()), name).toEqual([["false"], ["false"]]);
        expect(registryWrites(calls), name).toEqual([]);
      }
    });

    it("R with another tree than HEAD's: false and false", () => {
      const { result, dotenv } = run({ shape: "backmerge", labelRevision: (repo) => repo.base });
      expect(result.status, result.stderr).toBe(0);
      expect(answer(dotenv())).toEqual([["false"], ["false"]]);
    });

    it.each(BACKMERGE_SHAPES)("%s: R is HEAD itself, this push's own image on a retry: false and false (gate 2)", (shape) => {
      for (const labelSourceBranch of ["preview", "hotfix/x"]) {
        const { result, dotenv, calls } = run({ shape, labelSourceBranch, labelRevision: (repo) => repo.head });
        expect(result.status, result.stderr).toBe(0);
        expect(answer(dotenv()), labelSourceBranch).toEqual([["false"], ["false"]]);
        expect(registryWrites(calls)).toEqual([]);
      }
    });

    it("a promoted hotfix: true and false, with both lines once, and the back-merge image makes no difference", () => {
      const { result, dotenv, calls, repo } = run();
      expect(result.status, result.stderr).toBe(0);
      expect(answer(dotenv())).toEqual([["true"], ["false"]]);
      expect(calls.find((call) => call[0] === "verify")).toEqual(["verify", IMAGE, DIGEST, repo.p2, "hotfix/x"]);
      expect(registryWrites(calls)).toEqual([]);
    });

    it("everything else writes both lines, once each, as false: not a merge, a different tree, no image", () => {
      for (const options of [{ shape: "single" }, { shape: "different-tree" }, { seedImage: false }]) {
        const { result, dotenv } = run(options);
        expect(result.status, `${JSON.stringify(options)}: ${result.stderr}`).toBe(0);
        expect(answer(dotenv()), JSON.stringify(options)).toEqual([["false"], ["false"]]);
      }
    });
  });
});
