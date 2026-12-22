import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

import { describe, expect, it, vi } from "vitest";

import { calculateReleaseTrainVersion } from "./calculate-version.mjs";
import { UPGRADE_FROM_COUNT } from "./ci/upgrade-versions.mjs";
import { PROCESS_TEST_TIMEOUT_MS, failOnProcessDeadline, processGuard } from "./process-budget.mjs";

/*
 * scripts/ci/promote-stable.sh runs under bash against stub docker/git/curl
 * on PATH; budget and reasoning: scripts/process-budget.mjs. `node` itself is
 * real -- the script calls the repository's actual scripts/calculate-
 * version.mjs and scripts/stable-promotion-policy.mjs, which is what proves
 * the real version-calculation and merge-base/tree-diff policy logic still
 * agrees with the script's other checks. Both of those only ever shell out to
 * `git`, which is on the stubbed PATH too, so no fixture repository is
 * needed. `PROMOTE_NODE` exists in the script for the same purpose a test
 * override always exists for, but is not used here: stubbing `git` is enough
 * to keep this test hermetic without stubbing `node` itself.
 */
vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS });

const script = new URL("./ci/promote-stable.sh", import.meta.url).pathname;
const workflow = readFileSync(new URL("../.gitlab-ci.yml", import.meta.url), "utf8").replaceAll(
  "\r\n",
  "\n",
);

const IMAGE = "ghcr.io/tomlawesome/orbit";
const REGISTRY_IMAGE = "registry.tomlawson.io/ai/orbit";
const GOOD_SHA = "a".repeat(40);
const PREVIEW_DIGEST = `sha256:${"1".repeat(64)}`;
const OTHER_DIGEST = `sha256:${"2".repeat(64)}`;
// The stable tags the git stub lists unless a test says otherwise.
const STABLE_TAGS = "v1.3.0";
// The version the script should calculate from those tags, worked out the way
// the script's own scripts/calculate-version.mjs does and from the same real
// release-line and retracted-tags files, so raising the release line is a
// config edit these tests follow rather than one that breaks them.
function expectedVersion(releaseLine) {
  return calculateReleaseTrainVersion({
    tags: STABLE_TAGS.split("\n"),
    fallbackVersion: JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version,
    channel: "preview",
    retractedTags: JSON.parse(readFileSync(new URL("./retracted-tags.json", import.meta.url), "utf8")).tags,
    releaseLine,
  });
}
const VERSION = expectedVersion(JSON.parse(readFileSync(new URL("./release-line.json", import.meta.url), "utf8")).line);
// #1667: the signed release manifest of the preview being promoted, handed to
// the script by path in ORBIT_RELEASE_MANIFEST; its `updateFrom` must equal
// the newest UPGRADE_FROM_COUNT stable tags at promotion time.
const UPDATE_TAGS = ["v1.3.0", "v1.2.9", "v1.2.8", "v1.2.7", "v1.2.6"];
const GHCR_TOKEN = "TEST-GHCR-TOKEN-NOT-REAL";
const GITLAB_TOKEN = "TEST-GITLAB-TOKEN-NOT-REAL";
const REGISTRY_PASSWORD = "TEST-REGISTRY-PASSWORD-NOT-REAL";

function sanitize(ref) {
  return ref.replace(/[/:@*]/gu, "_");
}

// A single static `docker` stub (its behaviour is driven entirely by
// STUB_*-prefixed environment variables and a shared "digests" directory, not
// by regenerated script text) so every test exercises the same file. A tag's
// digest is looked up from `<digestsDir>/<sanitized ref>`; `imagetools
// create` writes the digest it was given straight into that same directory,
// so a create followed by an inspect of the tag it just created behaves like
// the real registry would.
const DOCKER_STUB = [
  "#!/usr/bin/env bash",
  "set -uo pipefail",
  'log="$STUB_LOG"',
  'digests_dir="$STUB_DIGESTS_DIR"',
  "sanitize() { printf '%s' \"$1\" | tr '/:@*' '____'; }",
  "",
  'case "$1" in',
  "  buildx)",
  '    case "$3" in',
  "      inspect)",
  '        ref="$4"',
  "        printf 'docker\\x1f%s\\x1e' \"$*\" >> \"$log\"",
  '        case "$ref" in',
  "          *@sha256:*)",
  "            printf 'Digest: %s\\n' \"${ref#*@}\"",
  "            exit 0",
  "            ;;",
  "        esac",
  // #1604 D-S1: a registry that cannot be reached at all, as opposed to a tag that is not there.
  '        if [ -n "${STUB_INSPECT_UNREACHABLE:-}" ]; then',
  "          echo 'ERROR: failed to do request: dial tcp: lookup ghcr.io: no such host' >&2",
  "          exit 1",
  "        fi",
  '        file="$digests_dir/$(sanitize "$ref")"',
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
  '        digest="${src#*@}"',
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
  "      *source-branch*) printf '%s' \"${STUB_LABEL_SOURCE_BRANCH:-}\" ;;",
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
  "  login)",
  '    stdin_content="$(cat)"',
  "    printf 'docker\\x1f%s\\x1f<stdin:%s>\\x1e' \"$*\" \"$stdin_content\" >> \"$log\"",
  "    exit 0",
  "    ;;",
  "  *)",
  "    exit 1",
  "    ;;",
  "esac",
  "",
].join("\n");

const GIT_STUB = [
  "#!/usr/bin/env bash",
  "set -uo pipefail",
  'log="$STUB_LOG"',
  'args="$*"',
  "printf 'git\\x1f%s\\x1e' \"$args\" >> \"$log\"",
  // #2066: commits whose tree differs: any `diff --quiet` naming one of them (space separated) fails.
  'if [ -n "${STUB_TREE_BAD:-}" ] && [[ "$args" == "diff --quiet "* ]]; then for bad in $STUB_TREE_BAD; do [[ "$args" == *"$bad^{tree}"* ]] && exit 1; done; fi',
  'case "$args" in',
  '  "ls-remote "*"--tags "*"refs/tags/"*)',
  // #2065: an existing tag lists what ls-remote would: one line for a
  // lightweight tag, the tag object plus its peeled `^{}` commit for an
  // annotated one (STUB_TAG_LS_REMOTE, tab-separated lines as printf text).
  '    if [ "${STUB_TAG_EXISTS_EXIT:-2}" = 0 ] && [ -n "${STUB_TAG_LS_REMOTE:-}" ]; then',
  "      printf '%b\\n' \"$STUB_TAG_LS_REMOTE\"",
  "    fi",
  '    exit "${STUB_TAG_EXISTS_EXIT:-2}"',
  "    ;;",
  '  *"refs/heads/main")',
  "    printf '%s\\trefs/heads/main\\n' \"${STUB_MAIN_HEAD:?}\"",
  "    ;;",
  '  *"refs/heads/preview")',
  "    printf '%s\\trefs/heads/preview\\n' \"${STUB_PREVIEW_HEAD:?}\"",
  "    ;;",
  '  "rev-list --parents -n 1 "*)',
  // #1640: the full line `rev-list --parents -n 1 <main head>` prints, e.g.
  // "<main> <parent1> <parent2>" for a merge commit; unset or empty prints
  // just the commit, the way a root commit would.
  "    [ \"${STUB_REV_LIST_EXIT:-0}\" = 0 ] || exit \"$STUB_REV_LIST_EXIT\"",
  // #2066: one "<commit> <parent1> <parent2>" line per commit, so a walk can ask about several.
  '    if [ -n "${STUB_PARENTS_MAP:-}" ]; then',
  '      line="$(awk -v c="$5" \'$1 == c { print; exit }\' <<< "$STUB_PARENTS_MAP")"',
  '      if [ -n "$line" ]; then printf \'%s\\n\' "$line"; exit 0; fi',
  "    fi",
  "    printf '%s\\n' \"${STUB_MAIN_PARENTS:-${STUB_MAIN_HEAD:?}}\"",
  "    ;;",
  // Only the script's own tree comparison against main's head: the policy
  // module's `diff --quiet <rev>^{tree} origin/main^{tree}` keeps the default.
  '  "diff --quiet "*"^{tree} ${STUB_MAIN_HEAD}^{tree}")',
  '    exit "${STUB_TREE_DIFF_EXIT:-0}"',
  "    ;;",
  '  "tag --list v*")',
  "    printf '%s\\n' \"${STUB_TAGS:-}\"",
  "    ;;",
  "  *)",
  "    exit 0",
  "    ;;",
  "esac",
  "",
].join("\n");

// Records argv, inlining the contents of any --header @file the way
// scripts/sidecar-freshness-issue.test.mjs does, so the test can see what was
// sent without the file surviving the script's own cleanup trap.
const CURL_STUB = [
  "#!/usr/bin/env bash",
  "set -euo pipefail",
  'log="$STUB_LOG"',
  "recorded=()",
  'while [ "$#" -gt 0 ]; do',
  '  arg="$1"',
  '  case "$arg" in',
  "    @*|*'@'/*)",
  '      path="${arg#*@}"',
  '      if [ -f "$path" ]; then',
  '        recorded+=("${arg%%@*}@<$(cat "$path")>")',
  "      else",
  '        recorded+=("$arg")',
  "      fi",
  "      ;;",
  "    *)",
  '      recorded+=("$arg")',
  "      ;;",
  "  esac",
  "  shift",
  "done",
  // #2065: a tag POST that GitLab rejects. Behaves like curl: --fail drops
  // the body and reports only the status; otherwise the body goes to --output
  // (or stdout) and %{http_code} in --write-out is filled in.
  'status="${STUB_TAG_POST_STATUS:-}"',
  'is_tag_post=""; fail_flag=""; out_file=""; write_out=""; prev=""',
  'for a in "${recorded[@]}"; do',
  '  case "$a" in',
  '    */repository/tags) is_tag_post=1 ;;',
  '    --fail|-f|-sSf|-fsS|-fS|-Sf) fail_flag=fail ;;',
  '    --fail-with-body) fail_flag=body ;;',
  "  esac",
  '  case "$prev" in',
  '    --output|-o) out_file="$a" ;;',
  '    --write-out|-w) write_out="$a" ;;',
  "  esac",
  '  prev="$a"',
  "done",
  "printf 'curl\\x1f' >> \"$log\"",
  "printf '%s\\x1f' \"${recorded[@]}\" >> \"$log\"",
  "printf '\\x1e' >> \"$log\"",
  'if [ -n "$is_tag_post" ] && [ -n "$status" ] && [ "$status" -ge 400 ]; then',
  '  body="${STUB_TAG_POST_BODY:-}"',
  '  if [ "$fail_flag" != fail ]; then',
  '    if [ -n "$out_file" ] && [ "$out_file" != - ]; then printf \'%s\' "$body" > "$out_file"; else printf \'%s\' "$body"; fi',
  "  fi",
  '  [ -z "$write_out" ] || printf \'%s\' "${write_out//%\\{http_code\\}/$status}"',
  '  if [ -n "$fail_flag" ]; then',
  "    echo \"curl: (22) The requested URL returned error: $status\" >&2",
  "    exit 22",
  "  fi",
  "  exit 0",
  "fi",
  // #2066: the pipeline and job lookups that find a hotfix's record_image job.
  'url="${recorded[${#recorded[@]}-1]}"',
  'case "$url" in',
  `  *"/pipelines?sha="*) d='[{"id":501,"status":"success"}]'; printf '%s' "\${STUB_PIPELINES:-$d}"; exit 0 ;;`,
  // The .sig is an artifact of sign_evidence (job 9002), not of record_image (9001).
  // STUB_JOBS_<pipeline id> overrides the listing of one pipeline.
  `  *"/pipelines/"*"/jobs"*) d='[{"id":9001,"name":"record_image","status":"success"},{"id":9002,"name":"sign_evidence","status":"success"}]'; pid="\${url#*/pipelines/}"; pid="\${pid%%/*}"; v="STUB_JOBS_$pid"; printf '%s' "\${!v:-\${STUB_JOBS:-$d}}"; exit 0 ;;`,
  "esac",
  // #2097: the release manifest and its .sig as artifacts, only when a test supplies a body.
  'if [ -n "${STUB_MANIFEST_BODY:-}" ] && [ -n "$out_file" ]; then',
  '  case "$url" in',
  "    *orbit-release-manifest.json.sig*)",
  '      if [ -n "${STUB_SIG_FAIL:-}" ]; then echo "curl: (22) The requested URL returned error: 404" >&2; exit 22; fi',
  // Only sign_evidence uploads the .sig: any other job's .sig is a 404.
  '      case "$url" in *"/jobs/9002/artifacts/"*|*"?job=sign_evidence"*) ;; *) echo "curl: (22) The requested URL returned error: 404" >&2; exit 22 ;; esac',
  "      printf '%s' \"${STUB_SIG_BODY:-SIGNATURE}\" > \"$out_file\"; exit 0 ;;",
  // STUB_MANIFEST_BODY_<job id> overrides the manifest of one record_image job.
  "    *orbit-release-manifest.json*) jid=\"${url#*/jobs/}\"; jid=\"${jid%%/*}\"; mv=\"STUB_MANIFEST_BODY_$jid\"; printf '%s' \"${!mv:-$STUB_MANIFEST_BODY}\" > \"$out_file\"; exit 0 ;;",
  "  esac",
  "fi",
  "printf '%s' '{\"name\":\"ok\"}'",
  "exit 0",
  "",
].join("\n");

// Stands in for scripts/ci/verify-validation-evidence.sh (#877's evidence
// gate), which promote-stable.sh now runs before promoting -- the same
// verifier publish-channel.test.mjs stubs the same way for the same reason.
// The verifier's own crafted-input refusals -- one per ground, with the
// specific message asserted -- are driven against the real script in
// scripts/verify-validation-evidence.test.mjs; this stub is not a second
// copy of that. It exists only to prove two things about the new call site
// in promote-stable.sh: that it is invoked with the right image, digest,
// commit and ref (STUB_VERIFY_FAIL unset, happy path -- the default every
// other test in this file relies on to get past the gate), and that a
// refusal from the verifier -- represented here as STUB_VERIFY_FAIL/
// STUB_VERIFY_EXIT -- stops promotion with its message and exit code intact
// rather than being swallowed.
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

// #2097: stands in for scripts/ci/verify-release-manifest.sh. Records its two
// arguments and whether each file exists when it is called.
const VERIFY_MANIFEST_STUB = [
  "#!/usr/bin/env bash",
  "set -uo pipefail",
  'm=no; [ -s "${1:-}" ] && m=yes',
  's=no; [ -f "${2:-}" ] && s=yes',
  "printf 'verify-manifest\\x1f%s\\x1f%s\\x1f%s\\x1f%s\\x1e' \"${1:-}\" \"${2:-}\" \"$m\" \"$s\" >> \"$STUB_LOG\"",
  'if [ -n "${STUB_VERIFY_MANIFEST_FAIL:-}" ]; then',
  "  echo 'verify-release-manifest: signature does not verify' >&2",
  "  exit 1",
  "fi",
  "exit 0",
  "",
].join("\n");

function makeStubs() {
  const dir = mkdtempSync(join(tmpdir(), "promote-stable-stub-"));
  const digestsDir = join(dir, "digests");
  mkdirSync(digestsDir);
  const logFile = join(dir, "calls.log");
  writeFileSync(logFile, "");

  for (const [name, content] of [
    ["docker", DOCKER_STUB],
    ["git", GIT_STUB],
    ["curl", CURL_STUB],
    ["verify", VERIFY_STUB],
    ["verify-manifest", VERIFY_MANIFEST_STUB],
  ]) {
    const stubPath = join(dir, name);
    writeFileSync(stubPath, content);
    chmodSync(stubPath, 0o755);
  }

  return {
    dir,
    digestsDir,
    verifyScript: join(dir, "verify"),
    verifyManifestScript: join(dir, "verify-manifest"),
    seedDigest: (ref, digest) => writeFileSync(join(digestsDir, sanitize(ref)), digest),
    calls: () =>
      readFileSync(logFile, "utf8")
        .split("\x1e")
        .filter(Boolean)
        .map((call) => call.split("\x1f").filter((part) => part.length > 0)),
    logFile,
  };
}

/**
 * Runs the script against a happy-path scenario by default; each option
 * overrides one piece of it so a test can break exactly one check.
 */
function run({
  previewDigestInput = PREVIEW_DIGEST,
  mainHead = GOOD_SHA,
  previewHead = GOOD_SHA,
  previewTagDigest = PREVIEW_DIGEST,
  shaTagDigest = PREVIEW_DIGEST,
  // #1640: the commit whose :sha-<commit> tag exists; main's head unless a
  // test puts the image on a merge commit's second parent instead.
  shaTagCommit = null,
  // #1640: the line `git rev-list --parents -n 1 <main head>` prints; null
  // leaves it unset (just "<main head>", i.e. not a merge commit).
  mainParents = null,
  // #1640: exit code of `git diff --quiet <parent2>^{tree} <main head>^{tree}`.
  treeDiffExit = 0,
  // #1640 review: exit code of `git rev-list --parents -n 1 <main head>`.
  revListExit = 0,
  // #2066: "<commit> <parent1> <parent2>" lines for a walk of several merge
  // commits, and the commits whose tree differs from main's.
  parentsMap = null,
  treeBad = [],
  versionTagDigest = null,
  latestTagDigest = null,
  tagExistsOnGitLab = false,
  // #2065: what `git ls-remote` prints for the existing tag (tab-separated
  // lines, "\n" between them); null prints nothing.
  tagLsRemote = null,
  // #2065: HTTP status and body the tag POST gets back; null means success.
  tagPostStatus = null,
  tagPostBody = "",
  stableTags = STABLE_TAGS,
  labelRevision = GOOD_SHA,
  labelVersion = VERSION,
  labelReleaseStage = "preview",
  labelSourceBranch = "preview",
  embeddedVersion = VERSION,
  embeddedRevision = GOOD_SHA,
  embeddedChannel = "preview",
  reportedVersion = `Orbit ${VERSION}`,
  // #1704: the CHANGELOG.md the release-notes check reads: "good" has a
  // non-empty section for VERSION, "missing" has none, "empty" has the heading
  // with nothing under it.
  changelog = "good",
  env = {},
} = {}) {
  const stubs = makeStubs();
  // The checkout has no fixture changelog to edit, so `node` is wrapped: every
  // call is the real node, except scripts/release-notes.mjs is pointed at this
  // run's fixture file.
  const bare = VERSION.replace(/^v/u, "");
  const changelogBody = {
    good: `# Changelog\n\n## Unreleased\n\n- pending\n\n## [${bare}] - 2026-11-05\n\n- A change.\n`,
    missing: "# Changelog\n\n## Unreleased\n\n- pending\n\n## [0.0.1] - 2020-01-01\n\n- Old.\n",
    empty: `# Changelog\n\n## [${bare}] - 2026-11-05\n\n\n## [0.0.1] - 2020-01-01\n\n- Old.\n`,
  }[changelog];
  const changelogFile = join(stubs.dir, "CHANGELOG.fixture.md");
  writeFileSync(changelogFile, changelogBody);
  const nodeWrapper = join(stubs.dir, "node-wrapper");
  writeFileSync(
    nodeWrapper,
    [
      "#!/usr/bin/env bash",
      'if [ "${1:-}" = scripts/release-notes.mjs ]; then',
      `  exec "${process.execPath}" "$@" --changelog "${changelogFile}"`,
      "fi",
      `exec "${process.execPath}" "$@"`,
      "",
    ].join("\n"),
  );
  chmodSync(nodeWrapper, 0o755);
  stubs.seedDigest(`${IMAGE}:preview`, previewTagDigest);
  if (shaTagDigest) stubs.seedDigest(`${IMAGE}:sha-${shaTagCommit ?? mainHead}`, shaTagDigest);
  if (versionTagDigest) stubs.seedDigest(`${IMAGE}:${labelVersion}`, versionTagDigest);
  if (latestTagDigest) stubs.seedDigest(`${IMAGE}:latest`, latestTagDigest);

  const result = failOnProcessDeadline(
    spawnSync("bash", [script], {
      encoding: "utf8",
      env: {
        PATH: `${stubs.dir}:${process.env.PATH}`,
        // null leaves PREVIEW_DIGEST out of the environment altogether.
        PREVIEW_DIGEST: previewDigestInput ?? undefined,
        CI_COMMIT_BRANCH: "main",
        // The pipeline's own commit; by default main's head, as on a fresh pipeline.
        CI_COMMIT_SHA: mainHead,
        CI_API_V4_URL: "https://gitlab.tomlawson.io/api/v4",
        CI_PROJECT_ID: "49",
        GHCR_PUBLISH_TOKEN: GHCR_TOKEN,
        GITLAB_RELEASE_TOKEN: GITLAB_TOKEN,
        CI_REGISTRY: "registry.tomlawson.io",
        CI_REGISTRY_USER: "gitlab-ci-token",
        CI_REGISTRY_PASSWORD: REGISTRY_PASSWORD,
        CI_REGISTRY_IMAGE: REGISTRY_IMAGE,
        PROMOTE_VERIFY_SCRIPT: stubs.verifyScript,
        PROMOTE_VERIFY_MANIFEST_SCRIPT: stubs.verifyManifestScript,
        PROMOTE_NODE: nodeWrapper,
        STUB_LOG: stubs.logFile,
        STUB_DIGESTS_DIR: stubs.digestsDir,
        STUB_MAIN_HEAD: mainHead,
        STUB_PREVIEW_HEAD: previewHead,
        STUB_MAIN_PARENTS: mainParents ?? undefined,
        STUB_TREE_DIFF_EXIT: String(treeDiffExit),
        STUB_REV_LIST_EXIT: String(revListExit),
        STUB_PARENTS_MAP: parentsMap ? parentsMap.join("\n") : undefined,
        STUB_TREE_BAD: treeBad.length > 0 ? treeBad.join(" ") : undefined,
        STUB_TAG_EXISTS_EXIT: tagExistsOnGitLab ? "0" : "2",
        STUB_TAG_LS_REMOTE: tagLsRemote ?? undefined,
        STUB_TAG_POST_STATUS: tagPostStatus === null ? undefined : String(tagPostStatus),
        STUB_TAG_POST_BODY: tagPostBody,
        STUB_TAGS: stableTags,
        STUB_LABEL_REVISION: labelRevision,
        STUB_LABEL_VERSION: labelVersion,
        STUB_LABEL_RELEASE_STAGE: labelReleaseStage,
        STUB_LABEL_SOURCE_BRANCH: labelSourceBranch,
        STUB_EMBEDDED_VERSION: embeddedVersion,
        STUB_EMBEDDED_REVISION: embeddedRevision,
        STUB_EMBEDDED_CHANNEL: embeddedChannel,
        STUB_REPORTED_VERSION: reportedVersion,
        // Cases that are not about #1667's cross-check opt out of it.
        ORBIT_PROMOTE_SKIP_UPDATE_PATH: "1",
        ...env,
      },
      ...processGuard(),
    }),
    { label: "run" },
  );
  return { result, calls: stubs.calls };
}

describe("promote-stable.test.mjs expected version", () => {
  // T-Q28, G4-R3. Raising scripts/release-line.json must move the version every
  // happy-path test expects, not break them. Checked by behaviour, not by a regex
  // over this file's own source: the helper that makes VERSION follows the line it
  // is given, and VERSION is what it gives for the real line.
  it("follows the release line it is given", () => {
    const { major, minor } = /^v(?<major>\d+)\.(?<minor>\d+)\.\d+$/u.exec(VERSION).groups;
    const raised = `v${Number(major) + 1}.0`;
    expect(expectedVersion(raised)).toBe(`v${Number(major) + 1}.0.0`);
    expect(expectedVersion(`v${major}.${minor}`)).toBe(VERSION);
  });
});

describe("scripts/ci/promote-stable.sh", () => {
  // #1704: a tag pushed without notes would fail the GitHub release step after
  // the image is already public, so the script refuses first.
  it("refuses a missing or empty CHANGELOG.md section before tagging anything (#1704)", () => {
    for (const changelog of ["missing", "empty"]) {
      const { result, calls } = run({ changelog });
      expect(result.status, changelog).not.toBe(0);
      expect(result.stderr, changelog).toContain("release-notes");
      expect(result.stderr, changelog).toContain(VERSION.replace(/^v/u, ""));
      const tagging = calls().filter(
        (call) =>
          (call[0] === "docker" && (call[1].startsWith("buildx imagetools create") || call[1].startsWith("login"))) ||
          call[0] === "curl",
      );
      expect(tagging, changelog).toEqual([]);
    }
  });

  it("goes on to promote when the CHANGELOG.md section is present (#1704)", () => {
    const { result, calls } = run({ changelog: "good" });
    expect(result.status, result.stderr).toBe(0);
    expect(calls().some((call) => call[0] === "docker" && call[1].startsWith("buildx imagetools create"))).toBe(true);
  });

  it("refuses a malformed PREVIEW_DIGEST, without calling docker or git", () => {
    // An unset variable is no longer refused (#1482); see the tests below.
    for (const bad of ["not-a-digest", `sha256:${"1".repeat(63)}`, `sha1:${"1".repeat(64)}`]) {
      const { result, calls } = run({ previewDigestInput: bad });
      expect(result.status, bad).not.toBe(0);
      expect(result.stderr, bad).toContain("PREVIEW_DIGEST");
      expect(calls().length, bad).toBe(0);
    }
  });

  // #1482: PREVIEW_DIGEST is optional. Unset, the script takes the digest that
  // :sha-<main's commit> resolves to, and :preview must agree with it.
  describe("with PREVIEW_DIGEST unset (#1482)", () => {
    it("promotes the digest :sha-<commit> resolves to when :preview resolves to the same", () => {
      const { result, calls } = run({ previewDigestInput: null });
      expect(result.status, result.stderr).toBe(0);
      const recordedCalls = calls();
      const createCall = recordedCalls.find(
        (call) => call[0] === "docker" && call[1].startsWith("buildx imagetools create"),
      );
      expect(createCall).toBeDefined();
      expect(createCall[1]).toContain(`--tag ${IMAGE}:${VERSION}`);
      expect(createCall[1]).toContain(`--tag ${IMAGE}:latest`);
      expect(createCall[1]).toContain(`${IMAGE}@${PREVIEW_DIGEST}`);
      // The evidence gate is asked about the digest the script chose.
      const verifyCall = recordedCalls.find((call) => call[0] === "verify");
      expect(verifyCall).toBeDefined();
      expect(verifyCall[2]).toBe(PREVIEW_DIGEST);
      expect(verifyCall[3]).toBe(GOOD_SHA);
      const curlCall = recordedCalls.find((call) => call[0] === "curl");
      expect(curlCall).toBeDefined();
      expect(curlCall.join(" ")).toContain(`Container digest: ${PREVIEW_DIGEST}`);
    });

    it("refuses when :preview resolves to a different digest, without promoting", () => {
      const { result, calls } = run({ previewDigestInput: null, previewTagDigest: OTHER_DIGEST });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain(`${IMAGE}:preview`);
      const recordedCalls = calls();
      expect(recordedCalls.some((call) => call[0] === "docker" && call[1].startsWith("pull "))).toBe(false);
      expect(
        recordedCalls.some((call) => call[0] === "docker" && call[1].startsWith("buildx imagetools create")),
      ).toBe(false);
      expect(recordedCalls.some((call) => call[0] === "curl")).toBe(false);
    });

    it("refuses and names the tag when :sha-<commit> resolves to nothing, without promoting", () => {
      const { result, calls } = run({ previewDigestInput: null, shaTagDigest: null });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain(`${IMAGE}:sha-${GOOD_SHA}`);
      const recordedCalls = calls();
      expect(recordedCalls.some((call) => call[0] === "docker" && call[1].startsWith("pull "))).toBe(false);
      expect(
        recordedCalls.some((call) => call[0] === "docker" && call[1].startsWith("buildx imagetools create")),
      ).toBe(false);
      expect(recordedCalls.some((call) => call[0] === "curl")).toBe(false);
    });

    it("logs that the digest was read from :sha-<commit>, and prints it", () => {
      const { result } = run({ previewDigestInput: null });
      expect(result.status, result.stderr).toBe(0);
      const log = `${result.stdout}\n${result.stderr}`;
      expect(log).toContain(`${IMAGE}:sha-${GOOD_SHA}`);
      expect(log).toContain(PREVIEW_DIGEST);
    });

    // #1482 review: with no digest given, only the pipeline for main's current
    // head may promote; a button on an older main pipeline must not.
    it("refuses when the pipeline's commit is not main's head, naming both, before pulling, tagging or curl", () => {
      const olderSha = "c".repeat(40);
      const { result, calls } = run({ previewDigestInput: null, env: { CI_COMMIT_SHA: olderSha } });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain(olderSha);
      expect(result.stderr).toContain(GOOD_SHA);
      const recordedCalls = calls();
      expect(recordedCalls.some((call) => call[0] === "docker" && call[1].startsWith("pull "))).toBe(false);
      expect(
        recordedCalls.some((call) => call[0] === "docker" && call[1].startsWith("buildx imagetools create")),
      ).toBe(false);
      expect(recordedCalls.some((call) => call[0] === "curl")).toBe(false);
    });

    it("treats an empty PREVIEW_DIGEST as unset: takes :sha-<commit> and promotes it", () => {
      const { result, calls } = run({ previewDigestInput: "" });
      expect(result.status, result.stderr).toBe(0);
      const createCall = calls().find(
        (call) => call[0] === "docker" && call[1].startsWith("buildx imagetools create"),
      );
      expect(createCall).toBeDefined();
      expect(createCall[1]).toContain(`${IMAGE}@${PREVIEW_DIGEST}`);
    });
  });

  it("logs that the digest came from PREVIEW_DIGEST when it is set, and prints it (#1482)", () => {
    const { result } = run();
    expect(result.status, result.stderr).toBe(0);
    const log = `${result.stdout}\n${result.stderr}`;
    expect(log).toContain("PREVIEW_DIGEST");
    expect(log).toContain(PREVIEW_DIGEST);
  });

  it("refuses off main, however the pipeline was started, without calling docker or git (#1564)", () => {
    for (const branch of ["dev", "preview", "hotfix/x", "feature/x", ""]) {
      const { result, calls } = run({ env: { CI_COMMIT_BRANCH: branch } });
      expect(result.status, branch).not.toBe(0);
      expect(result.stderr, branch).toContain("only on main");
      expect(calls().length, branch).toBe(0);
    }
    const unset = run({ env: { CI_COMMIT_BRANCH: undefined } });
    expect(unset.result.status).not.toBe(0);
    expect(unset.result.stderr).toContain("only on main");
    expect(unset.calls().length).toBe(0);
  });

  // #1640: main need not equal preview any more -- a hotfix promoted through a
  // merge request leaves main at a merge commit preview never had.
  it("does not refuse when main and preview are not the same commit (#1640)", () => {
    const { result, calls } = run({ mainHead: GOOD_SHA, previewHead: "b".repeat(40) });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).not.toContain("are not the same commit");
    expect(
      calls().some((call) => call[0] === "docker" && call[1].startsWith("buildx imagetools create")),
    ).toBe(true);
  });

  it("refuses when :preview does not resolve to the accepted digest", () => {
    const { result, calls } = run({ previewTagDigest: OTHER_DIGEST });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(`${IMAGE}:preview`);
    expect(calls().some((call) => call[0] === "docker" && call[1].startsWith("pull "))).toBe(false);
  });

  it("refuses when :sha-<main HEAD> does not resolve to the accepted digest", () => {
    const { result, calls } = run({ shaTagDigest: OTHER_DIGEST });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(`${IMAGE}:sha-${GOOD_SHA}`);
    expect(calls().some((call) => call[0] === "docker" && call[1].startsWith("pull "))).toBe(false);
  });

  it("refuses when the embedded version label disagrees with the reported --version", () => {
    const { result, calls } = run({ reportedVersion: "Orbit v9.9.9" });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("do not match the image version label");
    expect(
      calls().some((call) => call[0] === "docker" && call[1].startsWith("buildx imagetools create")),
    ).toBe(false);
  });

  it("refuses when the embedded revision disagrees with the revision label", () => {
    const { result } = run({ embeddedRevision: "b".repeat(40) });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("Embedded revision does not match");
  });

  it("refuses when the embedded channel disagrees with the release-stage label", () => {
    const { result } = run({ embeddedChannel: "hotfix" });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("Embedded channel does not match");
  });

  it("refuses when the calculated version disagrees with the image's version label", () => {
    // v1.3.0 already stable => the next preview-channel version is VERSION,
    // not the v1.9.0 this image claims.
    const { result } = run({ labelVersion: "v1.9.0", embeddedVersion: "v1.9.0", reportedVersion: "Orbit v1.9.0" });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("does not match calculated version");
  });

  it("refuses when the GitLab tag already exists, without logging into GHCR or tagging", () => {
    const { result, calls } = run({ tagExistsOnGitLab: true });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("already exists on GitLab");
    expect(calls().some((call) => call[0] === "docker" && call[1].startsWith("login ghcr.io"))).toBe(
      false,
    );
  });

  it("refuses when the version tag already exists in GHCR at another digest, without logging into GHCR or tagging", () => {
    const { result, calls } = run({ versionTagDigest: OTHER_DIGEST });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("already exists in GHCR");
    expect(calls().some((call) => call[0] === "docker" && call[1].startsWith("login ghcr.io"))).toBe(
      false,
    );
    expect(
      calls().some((call) => call[0] === "docker" && call[1].startsWith("buildx imagetools create")),
    ).toBe(false);
  });

  it("resumes a half-finished promotion: GHCR tags already on the accepted digest, no GitLab tag, so it only creates the GitLab tag", () => {
    const { result, calls } = run({ versionTagDigest: PREVIEW_DIGEST, latestTagDigest: PREVIEW_DIGEST });
    expect(result.status, result.stderr).toBe(0);
    const recordedCalls = calls();
    expect(
      recordedCalls.some((call) => call[0] === "docker" && call[1].startsWith("buildx imagetools create")),
    ).toBe(false);
    const curlCall = recordedCalls.find((call) => call[0] === "curl");
    expect(curlCall).toBeDefined();
    expect(curlCall.join(" ")).toContain("projects/49/repository/tags");
    expect(curlCall.join(" ")).toContain(`tag_name=${VERSION}`);
  });

  it("still refuses when the version tag in GHCR resolves to a different digest, even if :latest matches", () => {
    const { result, calls } = run({ versionTagDigest: OTHER_DIGEST, latestTagDigest: PREVIEW_DIGEST });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("already exists in GHCR");
    const recordedCalls = calls();
    expect(recordedCalls.some((call) => call[0] === "curl")).toBe(false);
    expect(
      recordedCalls.some((call) => call[0] === "docker" && call[1].startsWith("buildx imagetools create")),
    ).toBe(false);
  });

  // #2065: GitLab's own error text must reach the job log, and never the token.
  it("prints GitLab's error message when the tag request is rejected, and never the token (#2065)", () => {
    const message = "Tag creation rejected: private details";
    const { result } = run({ tagPostStatus: 400, tagPostBody: JSON.stringify({ message }) });
    expect(result.status).not.toBe(0);
    const output = `${result.stdout}\n${result.stderr}`;
    expect(output).toContain(message);
    expect(output).not.toContain(GITLAB_TOKEN);
  });

  // #2065: a rerun after the tag was created (but the job died afterwards)
  // finishes instead of refusing.
  describe("when the GitLab tag already exists (#2065)", () => {
    const OTHER_SHA = "b".repeat(40);
    const lightweight = (commit) => `${commit}\trefs/tags/${VERSION}`;
    const annotated = (commit) =>
      `${"c".repeat(40)}\trefs/tags/${VERSION}\n${commit}\trefs/tags/${VERSION}^{}`;
    const tagPosts = (calls) =>
      calls().filter((call) => call[0] === "curl" && call.join(" ").includes("repository/tags"));
    const ghcrWrites = (calls) =>
      calls().filter((call) => call[0] === "docker" && call[1].startsWith("buildx imagetools create"));

    for (const [kind, listing] of [
      ["lightweight", lightweight(GOOD_SHA)],
      ["annotated", annotated(GOOD_SHA)],
    ]) {
      it(`finishes with exit 0 and writes nothing when the ${kind} tag is at the tested commit and GHCR holds the digest`, () => {
        const { result, calls } = run({
          tagExistsOnGitLab: true,
          tagLsRemote: listing,
          versionTagDigest: PREVIEW_DIGEST,
          latestTagDigest: PREVIEW_DIGEST,
        });
        expect(result.status, result.stderr).toBe(0);
        expect(`${result.stdout}\n${result.stderr}`).toMatch(/resum|already (done|tagged|exists at|released|promoted)/iu);
        expect(tagPosts(calls)).toEqual([]);
        expect(ghcrWrites(calls)).toEqual([]);
      });
    }

    for (const [kind, listing] of [
      ["lightweight", lightweight(OTHER_SHA)],
      ["annotated", annotated(OTHER_SHA)],
    ]) {
      it(`still refuses when the ${kind} tag points at a different commit`, () => {
        const { result, calls } = run({
          tagExistsOnGitLab: true,
          tagLsRemote: listing,
          versionTagDigest: PREVIEW_DIGEST,
          latestTagDigest: PREVIEW_DIGEST,
        });
        expect(result.status).not.toBe(0);
        expect(result.stderr).toMatch(/refusing to overwrite/iu);
        expect(tagPosts(calls)).toEqual([]);
        expect(ghcrWrites(calls)).toEqual([]);
      });
    }

    it("compares the peeled commit, not the annotated tag object", () => {
      // The tag object's id equals the tested commit's id here, but the peeled
      // commit is another one: the tag is at a different commit.
      const { result, calls } = run({
        tagExistsOnGitLab: true,
        tagLsRemote: `${GOOD_SHA}\trefs/tags/${VERSION}\n${OTHER_SHA}\trefs/tags/${VERSION}^{}`,
        versionTagDigest: PREVIEW_DIGEST,
        latestTagDigest: PREVIEW_DIGEST,
      });
      expect(result.status).not.toBe(0);
      expect(tagPosts(calls)).toEqual([]);
    });

    it("refuses when the tag is at the tested commit but GHCR's version tag holds another digest", () => {
      const { result, calls } = run({
        tagExistsOnGitLab: true,
        tagLsRemote: annotated(GOOD_SHA),
        versionTagDigest: OTHER_DIGEST,
      });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toMatch(/refusing to overwrite/iu);
      expect(tagPosts(calls)).toEqual([]);
      expect(ghcrWrites(calls)).toEqual([]);
    });

    it("refuses when the tag is at the tested commit but GHCR has no version tag", () => {
      const { result, calls } = run({ tagExistsOnGitLab: true, tagLsRemote: annotated(GOOD_SHA) });
      expect(result.status).not.toBe(0);
      expect(tagPosts(calls)).toEqual([]);
      expect(ghcrWrites(calls)).toEqual([]);
    });
  });

  it("on the happy path, tags vX.Y.Z and latest in GHCR and creates the GitLab tag", () => {
    const { result, calls } = run();
    expect(result.status, result.stderr).toBe(0);

    const recordedCalls = calls();
    const createCall = recordedCalls.find(
      (call) => call[0] === "docker" && call[1].startsWith("buildx imagetools create"),
    );
    expect(createCall).toBeDefined();
    expect(createCall[1]).toContain(`--tag ${IMAGE}:${VERSION}`);
    expect(createCall[1]).toContain(`--tag ${IMAGE}:latest`);
    expect(createCall[1]).toContain(`${IMAGE}@${PREVIEW_DIGEST}`);
    expect(createCall[1]).not.toContain(":stable");
    // Copy the tested manifest unchanged: without this flag buildx wraps a
    // single-manifest source in a new, unsigned index with a new digest (#1179).
    expect(createCall[1]).toContain("--prefer-index=false");

    // Two logins: registry.tomlawson.io (so the verifier below can read the
    // attestation) then GHCR (to publish). Both piped on stdin, never argv.
    const registryLoginCall = recordedCalls.find(
      (call) => call[0] === "docker" && call[1].startsWith("login registry.tomlawson.io"),
    );
    expect(registryLoginCall).toBeDefined();
    expect(registryLoginCall[2]).toBe(`<stdin:${REGISTRY_PASSWORD}>`);

    const ghcrLoginCall = recordedCalls.find(
      (call) => call[0] === "docker" && call[1].startsWith("login ghcr.io"),
    );
    expect(ghcrLoginCall).toBeDefined();
    expect(ghcrLoginCall[1]).toContain("-u tomlawesome");
    expect(ghcrLoginCall[2]).toBe(`<stdin:${GHCR_TOKEN}>`);

    // The registry login, and so the verifier, run before GHCR is touched.
    expect(recordedCalls.indexOf(registryLoginCall)).toBeLessThan(recordedCalls.indexOf(ghcrLoginCall));

    const curlCall = recordedCalls.find((call) => call[0] === "curl");
    expect(curlCall).toBeDefined();
    const curlArgs = curlCall.join(" ");
    expect(curlArgs).toContain("projects/49/repository/tags");
    expect(curlArgs).toContain(`tag_name=${VERSION}`);
    expect(curlArgs).toContain(`ref=${GOOD_SHA}`);
    expect(curlArgs).toContain(`message=Orbit ${VERSION}`);
    expect(curlArgs).toContain(`PRIVATE-TOKEN: ${GITLAB_TOKEN}`);

    // Tokens only ever show up inlined from a stubbed file (tagged
    // "name@<...>") or as the piped stdin content recorded above -- never as
    // a bare argv word, which is what proves the real script kept them off
    // the command line.
    for (const call of recordedCalls) {
      for (const part of call) {
        if (part.startsWith("<stdin:")) continue;
        if (part.includes("@<")) continue;
        expect(part).not.toBe(GHCR_TOKEN);
        expect(part).not.toBe(GITLAB_TOKEN);
        expect(part).not.toBe(REGISTRY_PASSWORD);
        if (!part.includes("<")) {
          expect(part).not.toContain(GHCR_TOKEN);
          expect(part).not.toContain(GITLAB_TOKEN);
          expect(part).not.toContain(REGISTRY_PASSWORD);
        }
      }
    }
  });

  it("promotes a hotfix/* preview using the hotfix channel", () => {
    const { result, calls } = run({
      labelSourceBranch: "hotfix/1.3.1",
      labelVersion: "v1.3.1",
      embeddedVersion: "v1.3.1",
      reportedVersion: "Orbit v1.3.1",
      stableTags: "v1.3.0",
    });
    expect(result.status, result.stderr).toBe(0);
    const createCall = calls().find(
      (call) => call[0] === "docker" && call[1].startsWith("buildx imagetools create"),
    );
    expect(createCall[1]).toContain(`--tag ${IMAGE}:v1.3.1`);
  });

  it("asks the shared verifier about the exact image, digest, commit and ref being promoted", () => {
    const { result, calls } = run();
    expect(result.status, result.stderr).toBe(0);
    const verifyCall = calls().find((call) => call[0] === "verify");
    expect(verifyCall).toBeDefined();
    const [, image, digest, commit, ref] = verifyCall;
    expect(image).toBe(REGISTRY_IMAGE);
    expect(digest).toBe(PREVIEW_DIGEST);
    expect(commit).toBe(GOOD_SHA);
    expect(ref).toBe("preview");
  });

  // The four grounds the shared verifier refuses on (scripts/ci/
  // verify-validation-evidence.sh); each crafted message here stands in for
  // a real refusal, proving promote-stable.sh passes it through with the
  // ground-specific message and exit code intact, without promoting.
  it("refuses on a mismatch (exit 10), the verifier's message intact, without promoting", () => {
    const { result, calls } = run({
      env: {
        STUB_VERIFY_FAIL:
          `(mismatch): evidence names digest ${OTHER_DIGEST}, not the digest being published (${PREVIEW_DIGEST})`,
        STUB_VERIFY_EXIT: "10",
      },
    });
    expect(result.status).toBe(10);
    expect(result.stderr).toContain(
      `evidence names digest ${OTHER_DIGEST}, not the digest being published (${PREVIEW_DIGEST})`,
    );
    expect(calls().some((call) => call[0] === "docker" && call[1].startsWith("login ghcr.io"))).toBe(
      false,
    );
    expect(
      calls().some((call) => call[0] === "docker" && call[1].startsWith("buildx imagetools create")),
    ).toBe(false);
  });

  it("refuses on missing evidence (exit 11), the verifier's message intact, without promoting", () => {
    const { result, calls } = run({
      env: {
        STUB_VERIFY_FAIL: "(missing): no verifiable validation attestation for this digest",
        STUB_VERIFY_EXIT: "11",
      },
    });
    expect(result.status).toBe(11);
    expect(result.stderr).toContain("no verifiable validation attestation for this digest");
    expect(calls().some((call) => call[0] === "docker" && call[1].startsWith("login ghcr.io"))).toBe(
      false,
    );
    expect(
      calls().some((call) => call[0] === "docker" && call[1].startsWith("buildx imagetools create")),
    ).toBe(false);
  });

  it("refuses on ambiguous evidence (exit 12), the verifier's message intact, without promoting", () => {
    const { result, calls } = run({
      env: {
        STUB_VERIFY_FAIL: "(ambiguous): 2 verified attestations make 2 conflicting claims about what was validated",
        STUB_VERIFY_EXIT: "12",
      },
    });
    expect(result.status).toBe(12);
    expect(result.stderr).toContain(
      "2 verified attestations make 2 conflicting claims about what was validated",
    );
    expect(calls().some((call) => call[0] === "docker" && call[1].startsWith("login ghcr.io"))).toBe(
      false,
    );
    expect(
      calls().some((call) => call[0] === "docker" && call[1].startsWith("buildx imagetools create")),
    ).toBe(false);
  });

  it("refuses on expired evidence (exit 13), the verifier's message intact, without promoting", () => {
    const { result, calls } = run({
      env: {
        STUB_VERIFY_FAIL: "(expired): evidence recorded at 2026-08-01T00:00:00Z is older than 7 days",
        STUB_VERIFY_EXIT: "13",
      },
    });
    expect(result.status).toBe(13);
    expect(result.stderr).toContain(
      "evidence recorded at 2026-08-01T00:00:00Z is older than 7 days",
    );
    expect(calls().some((call) => call[0] === "docker" && call[1].startsWith("login ghcr.io"))).toBe(
      false,
    );
    expect(
      calls().some((call) => call[0] === "docker" && call[1].startsWith("buildx imagetools create")),
    ).toBe(false);
  });
});

describe("main at a merge commit (#1640)", () => {
  // A hotfix promoted through merge requests leaves main at a merge commit M
  // whose second parent P2 is the commit GitLab tested and built the image for.
  // M itself has no :sha-<M> image; the script takes P2 as the tested commit
  // when the trees are identical.
  const P1 = "d".repeat(40);
  const P2 = "e".repeat(40);
  const MERGE = "f".repeat(40);
  const merge = {
    mainHead: MERGE,
    previewHead: MERGE,
    mainParents: `${MERGE} ${P1} ${P2}`,
    shaTagCommit: P2,
    labelRevision: P2,
    embeddedRevision: P2,
  };
  const pulled = (calls) => calls.some((call) => call[0] === "docker" && call[1].startsWith("pull "));
  const created = (calls) =>
    calls.some((call) => call[0] === "docker" && call[1].startsWith("buildx imagetools create"));
  const tagged = (calls) => calls.some((call) => call[0] === "curl");
  /** One form field of the GitLab tag request, e.g. `ref` or `message`. */
  const field = (calls, name) =>
    calls.find((call) => call[0] === "curl")?.find((part) => part.startsWith(`${name}=`));

  it("with no PREVIEW_DIGEST, promotes what :sha-<second parent> resolves to, with the second parent as the tested commit", () => {
    const { result, calls } = run({ ...merge, previewDigestInput: null });
    expect(result.status, result.stderr).toBe(0);
    const recordedCalls = calls();
    const createCall = recordedCalls.find(
      (call) => call[0] === "docker" && call[1].startsWith("buildx imagetools create"),
    );
    expect(createCall).toBeDefined();
    expect(createCall[1]).toContain(`--tag ${IMAGE}:${VERSION}`);
    expect(createCall[1]).toContain(`--tag ${IMAGE}:latest`);
    expect(createCall[1]).toContain(`${IMAGE}@${PREVIEW_DIGEST}`);
    // The evidence gate is asked about the tested commit, not the merge commit.
    const verifyCall = recordedCalls.find((call) => call[0] === "verify");
    expect(verifyCall).toBeDefined();
    expect(verifyCall[2]).toBe(PREVIEW_DIGEST);
    expect(verifyCall[3]).toBe(P2);
    // The GitLab tag points at the tested commit.
    expect(field(recordedCalls, "ref")).toBe(`ref=${P2}`);
    expect(field(recordedCalls, "message")).toContain(`Container digest: ${PREVIEW_DIGEST}`);
    // The log says which commit was taken.
    const lines = `${result.stdout}\n${result.stderr}`.split("\n");
    expect(lines.some((line) => /tested commit/iu.test(line) && line.includes(P2))).toBe(true);
  });

  it("with PREVIEW_DIGEST set, promotes it when :sha-<second parent> and :preview both resolve to it", () => {
    const { result, calls } = run({ ...merge, previewDigestInput: PREVIEW_DIGEST });
    expect(result.status, result.stderr).toBe(0);
    const recordedCalls = calls();
    expect(created(recordedCalls)).toBe(true);
    expect(recordedCalls.find((call) => call[0] === "verify")[3]).toBe(P2);
    expect(field(recordedCalls, "ref")).toBe(`ref=${P2}`);
  });

  it("with PREVIEW_DIGEST set, refuses when :sha-<second parent> resolves to another digest, naming it, without promoting", () => {
    const { result, calls } = run({ ...merge, previewDigestInput: PREVIEW_DIGEST, shaTagDigest: OTHER_DIGEST });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(`${IMAGE}:sha-${P2}`);
    const recordedCalls = calls();
    expect(pulled(recordedCalls)).toBe(false);
    expect(created(recordedCalls)).toBe(false);
    expect(tagged(recordedCalls)).toBe(false);
  });

  it("refuses when the second parent's tree differs from main's, naming the mismatch and the parent, before pulling, tagging or curl", () => {
    const { result, calls } = run({ ...merge, previewDigestInput: null, treeDiffExit: 1 });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/tree/iu);
    expect(result.stderr).toContain(P2.slice(0, 7));
    const recordedCalls = calls();
    expect(pulled(recordedCalls)).toBe(false);
    expect(created(recordedCalls)).toBe(false);
    expect(tagged(recordedCalls)).toBe(false);
    expect(recordedCalls.some((call) => call[0] === "verify")).toBe(false);
  });

  it("compares the second parent's tree with main head's tree", () => {
    const { result, calls } = run({ ...merge, previewDigestInput: null });
    expect(result.status, result.stderr).toBe(0);
    expect(
      calls().some((call) => call[0] === "git" && call[1] === `diff --quiet ${P2}^{tree} ${MERGE}^{tree}`),
    ).toBe(true);
  });

  it("refuses naming :sha-<main head> when the merge commit's second parent has no image, without promoting", () => {
    const { result, calls } = run({ ...merge, previewDigestInput: null, shaTagDigest: null });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(`${IMAGE}:sha-${MERGE}`);
    const recordedCalls = calls();
    expect(pulled(recordedCalls)).toBe(false);
    expect(created(recordedCalls)).toBe(false);
    expect(tagged(recordedCalls)).toBe(false);
  });

  it("refuses naming :sha-<main head> when main is not a merge commit and has no image", () => {
    // One parent only: its image does not count, because only a merge commit's
    // second parent can be the tested commit.
    const { result, calls } = run({
      mainHead: MERGE,
      previewHead: MERGE,
      mainParents: `${MERGE} ${P1}`,
      shaTagCommit: P1,
      previewDigestInput: null,
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(`${IMAGE}:sha-${MERGE}`);
    const recordedCalls = calls();
    expect(pulled(recordedCalls)).toBe(false);
    expect(created(recordedCalls)).toBe(false);
    expect(tagged(recordedCalls)).toBe(false);
  });

  it("refuses an octopus merge (three parents) without an image on main's head, without promoting", () => {
    const P3 = "9".repeat(40);
    const { result, calls } = run({ ...merge, mainParents: `${MERGE} ${P1} ${P2} ${P3}`, previewDigestInput: null });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(`${IMAGE}:sha-${MERGE}`);
    const recordedCalls = calls();
    expect(created(recordedCalls)).toBe(false);
    expect(tagged(recordedCalls)).toBe(false);
  });

  // Review findings on the first cut: a failing parent lookup must say so,
  // and the first parent's image never counts.
  it("refuses with its own message when the parents of main's head cannot be read, without promoting", () => {
    const { result, calls } = run({ ...merge, previewDigestInput: null, revListExit: 128 });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/parents of main/u);
    expect(result.stderr).toContain(MERGE);
    const recordedCalls = calls();
    expect(pulled(recordedCalls)).toBe(false);
    expect(created(recordedCalls)).toBe(false);
    expect(tagged(recordedCalls)).toBe(false);
  });

  it("refuses a two-parent merge whose first parent alone has the image, naming :sha-<main head>", () => {
    const { result, calls } = run({ ...merge, shaTagCommit: P1, previewDigestInput: null });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(`${IMAGE}:sha-${MERGE}`);
    const recordedCalls = calls();
    expect(pulled(recordedCalls)).toBe(false);
    expect(created(recordedCalls)).toBe(false);
    expect(tagged(recordedCalls)).toBe(false);
  });

  it("still takes main's own commit when :sha-<main head> has the image, even if main is a merge commit", () => {
    const { result, calls } = run({
      mainHead: MERGE,
      previewHead: MERGE,
      mainParents: `${MERGE} ${P1} ${P2}`,
      labelRevision: MERGE,
      embeddedRevision: MERGE,
      previewDigestInput: null,
    });
    expect(result.status, result.stderr).toBe(0);
    const recordedCalls = calls();
    expect(recordedCalls.find((call) => call[0] === "verify")[3]).toBe(MERGE);
    expect(field(recordedCalls, "ref")).toBe(`ref=${MERGE}`);
  });

  it("with no PREVIEW_DIGEST, still refuses a pipeline whose commit is not main's head, naming both, even when main is a merge commit", () => {
    for (const pipelineSha of ["c".repeat(40), P2]) {
      const { result, calls } = run({ ...merge, previewDigestInput: null, env: { CI_COMMIT_SHA: pipelineSha } });
      expect(result.status, pipelineSha).not.toBe(0);
      expect(result.stderr, pipelineSha).toContain(pipelineSha);
      expect(result.stderr, pipelineSha).toContain(MERGE);
      const recordedCalls = calls();
      expect(pulled(recordedCalls), pipelineSha).toBe(false);
      expect(created(recordedCalls), pipelineSha).toBe(false);
      expect(tagged(recordedCalls), pipelineSha).toBe(false);
    }
  });

  it("still refuses when :preview does not resolve to the promoted digest, even on a merge commit", () => {
    const { result, calls } = run({ ...merge, previewDigestInput: null, previewTagDigest: OTHER_DIGEST });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(`${IMAGE}:preview`);
    expect(created(calls())).toBe(false);
    expect(tagged(calls())).toBe(false);
  });

  describe("the tag message's Tested on line", () => {
    const lastLine = (message) => message.replace(/\n+$/u, "").split("\n").at(-1);

    it("names the source branch for a hotfix-sourced image", () => {
      const { result, calls } = run({
        previewDigestInput: null,
        labelSourceBranch: "hotfix/1643-compose-file",
        labelVersion: "v1.3.1",
        embeddedVersion: "v1.3.1",
        reportedVersion: "Orbit v1.3.1",
      });
      expect(result.status, result.stderr).toBe(0);
      const message = field(calls(), "message");
      expect(message).toContain("Container digest: ");
      expect(lastLine(message)).toBe("Tested on: hotfix/1643-compose-file");
    });

    it("names the source branch for a preview-sourced image", () => {
      const { result, calls } = run();
      expect(result.status, result.stderr).toBe(0);
      const message = field(calls(), "message");
      expect(message).toContain(`Container digest: ${PREVIEW_DIGEST}`);
      expect(lastLine(message)).toBe("Tested on: preview");
    });
  });
});

describe(".gitlab-ci.yml promote_stable job", () => {
  const jobStart = workflow.indexOf("\npromote_stable:\n");
  const jobEnd = workflow.indexOf("\n# --- maintenance", jobStart);
  const job = workflow.slice(jobStart, jobEnd > 0 ? jobEnd : undefined);

  it("exists, extends .dind and runs the script", () => {
    expect(jobStart).toBeGreaterThan(0);
    expect(job).toContain("extends: .dind");
    expect(job).toContain("bash scripts/ci/promote-stable.sh");
  });

  it("is manual and never runs in a scheduled pipeline", () => {
    expect(job).toContain("*not_scheduled");
    expect(job).toContain("when: manual");
    expect(job).toContain("allow_failure: false");
  });

  // #1564: the job is reachable from a pipeline on `main` and from nowhere
  // else. The old second route (any web/api pipeline carrying PREVIEW_DIGEST,
  // on any branch) let a Developer press it on `dev` or a feature branch,
  // where the role change that stops them pressing it on protected `main`
  // does not apply. The rules are evaluated here the way GitLab does, over
  // the job's own `rules:` block, so a new route cannot hide behind a
  // substring that still matches.
  const rulesBlock = job.slice(job.indexOf("  rules:\n"), job.indexOf("  script:\n"));
  const rules = rulesBlock
    .split("\n")
    .slice(1)
    .join("\n")
    .split(/^ {4}- /mu)
    .filter(Boolean)
    .map((text) => text.trim());

  // The back-merge skip (#1698) and the dev landing (#1737) only ever say `when: never`, so neither can start the job.
  const isAlias = (rule) => rule.startsWith("*") || rule.startsWith("!reference [.backmerge-skip, job_rule]") || rule.startsWith("!reference [.dev-landing, job_rule]");

  /** Does this rule's `if:` hold for a pipeline with these variables? */
  function holds(rule, variables) {
    const condition = rule.match(/^if: (.*)$/mu)?.[1];
    if (condition === undefined) return true;
    // Only one shape this job may use: `$VAR == "value"` tests joined by
    // `&&` (#2042 adds the push-source test). Anything else fails loudly,
    // not silently true.
    return condition.split(" && ").every((part) => {
      const equals = part.match(/^\$(\w+) == "([^"]*)"$/u);
      if (!equals) throw new Error(`promote_stable has a rule this test cannot evaluate: ${condition}`);
      return variables[equals[1]] === equals[2];
    });
  }

  /** The `when:` GitLab would give the job in this pipeline, or "never". */
  function whenFor(variables) {
    for (const rule of rules) {
      if (isAlias(rule)) continue; // the *not_scheduled alias, and the back-merge skip (#1698; inert off a back-merge)
      if (holds(rule, variables)) return rule.match(/^ *when: (\w+)$/mu)?.[1] ?? "on_success";
    }
    return "never";
  }

  it("is reachable only from a main pipeline (#1564)", () => {
    expect(job).toContain('$CI_COMMIT_BRANCH == "main"');
    // The one rule that can start it is the `main` rule, and it is manual.
    expect(rules.filter((rule) => !isAlias(rule))).toHaveLength(1);
    expect(whenFor({ CI_COMMIT_BRANCH: "main", CI_PIPELINE_SOURCE: "push" })).toBe("manual");
    // #2042: a hand-started pipeline on main cannot reach it either; values
    // the operator may give (PREVIEW_DIGEST) go on the manual job instead.
    for (const source of ["web", "api", "pipeline", "trigger"]) {
      expect(whenFor({ CI_COMMIT_BRANCH: "main", CI_PIPELINE_SOURCE: source, PREVIEW_DIGEST: "x" })).toBe("never");
    }
    expect(job).not.toContain("$VERSION");
  });

  it("cannot be reached from a hand-started pipeline off main, digest or not (#1564)", () => {
    for (const branch of ["dev", "preview", "hotfix/x", "feature/x", "primary"]) {
      for (const source of ["web", "api", "push", "pipeline", "trigger"]) {
        for (const digest of [undefined, `sha256:${"1".repeat(64)}`]) {
          const variables = { CI_COMMIT_BRANCH: branch, CI_PIPELINE_SOURCE: source };
          if (digest) variables.PREVIEW_DIGEST = digest;
          expect(whenFor(variables), JSON.stringify(variables)).toBe("never");
        }
      }
    }
    // A merge request pipeline has no branch name at all.
    expect(
      whenFor({ CI_PIPELINE_SOURCE: "merge_request_event", PREVIEW_DIGEST: `sha256:${"1".repeat(64)}` }),
    ).toBe("never");
    expect(job).not.toContain("PREVIEW_DIGEST");
  });

  it("never authenticates with the job's own CI_JOB_TOKEN", () => {
    expect(job).not.toContain("CI_JOB_TOKEN");
  });

  it("does not use crane", () => {
    expect(job).not.toContain("crane");
  });
});

describe("scripts/ci/promote-stable.sh with GHCR unreachable (#1604 D-S1)", () => {
  it("says the registry could not be reached, not that main's commit has no published image, and promotes nothing", () => {
    const { result, calls } = run({ previewDigestInput: null, env: { STUB_INSPECT_UNREACHABLE: "1" } });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/unreachable|could not (?:be )?reach|cannot reach|could not contact|no such host/iu);
    expect(result.stderr).not.toMatch(/resolves to nothing|has no published image/iu);
    expect(calls().some((call) => call[0] === "docker" && call[1].startsWith("buildx imagetools create"))).toBe(false);
  });

  it("still says a tag that is simply missing resolves to nothing, when the registry answers", () => {
    const { result } = run({ previewDigestInput: null, shaTagDigest: null });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/resolves to nothing/u);
  });
});

describe("scripts/ci/promote-stable.sh update-path cross-check (#1667)", () => {
  // #2113 note 86732: the signed manifest also carries blockedFrom, each
  // blocked release still in releases mapped to its stop; null leaves it out.
  function manifestWith(updateFrom, omitField = false, blockedFrom = {}) {
    const path = join(mkdtempSync(join(tmpdir(), "promote-stable-manifest-")), "orbit-release-manifest.json");
    const manifest = { schema: "https://tomlawson.io/schemas/orbit-release-manifest/v1", version: VERSION, image: { digest: PREVIEW_DIGEST }, releases: UPDATE_TAGS };
    if (!omitField) manifest.updateFrom = updateFrom;
    if (blockedFrom !== null) manifest.blockedFrom = blockedFrom;
    writeFileSync(path, JSON.stringify(manifest));
    // #2097: the signature sits beside the manifest; the verifier stub decides pass or fail.
    writeFileSync(`${path}.sig`, "SIGNATURE");
    return path;
  }
  const newest = UPDATE_TAGS.slice(0, UPGRADE_FROM_COUNT);
  const promoted = (calls) =>
    calls().some((call) => call[0] === "docker" && call[1].startsWith("buildx imagetools create")) ||
    calls().some((call) => call[0] === "curl");

  it("promotes when updateFrom equals the newest UPGRADE_FROM_COUNT stable tags", () => {
    const { result, calls } = run({ stableTags: UPDATE_TAGS.join("\n"), env: { ORBIT_RELEASE_MANIFEST: manifestWith(newest) } });
    expect(result.status, result.stderr).toBe(0);
    expect(promoted(calls)).toBe(true);
  });

  it("does not count a retracted tag among the newest stable tags", () => {
    // v1.2.0 is in the real retracted-tags.json; git lists it, but it is not a stable release.
    // Only UPGRADE_FROM_COUNT - 1 real stable tags sit above it, so it falls inside the newest
    // window unless the retraction filter drops it.
    const stable = UPDATE_TAGS.slice(0, UPGRADE_FROM_COUNT - 1);
    const tags = [...stable, "v1.2.0"].join("\n");
    const { result } = run({ stableTags: tags, env: { ORBIT_RELEASE_MANIFEST: manifestWith(stable) } });
    expect(result.status, result.stderr).toBe(0);
  });

  // #2113: v0.3.8 is a blocked starting release, left out of updateFrom with
  // no older release in its place. v1.3.0 stays newest so the calculated
  // version is unchanged.
  const BLOCKED_TAGS = ["v1.3.0", "v0.3.10", "v0.3.8", "v0.3.7"];
  const BLOCKED_FROM = { "v0.3.8": "v0.3.10" };
  it("promotes when updateFrom leaves the blocked v0.3.8 out of the newest stable tags (#2113)", () => {
    const { result, calls } = run({ stableTags: BLOCKED_TAGS.join("\n"), env: { ORBIT_RELEASE_MANIFEST: manifestWith(["v1.3.0", "v0.3.10"], false, BLOCKED_FROM) } });
    expect(result.status, result.stderr).toBe(0);
    expect(promoted(calls)).toBe(true);
  });

  it("refuses, before promoting anything, when updateFrom still lists the blocked v0.3.8 (#2113)", () => {
    const { result, calls } = run({ stableTags: BLOCKED_TAGS.join("\n"), env: { ORBIT_RELEASE_MANIFEST: manifestWith(["v1.3.0", "v0.3.10", "v0.3.8"], false, BLOCKED_FROM) } });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("updateFrom");
    expect(promoted(calls)).toBe(false);
  });

  // #2113 note 86732: promotion also fails when the signed blockedFrom differs
  // from the list's stops for the blocked releases still in the tags.
  it.each([
    ["blockedFrom is {} while v0.3.8 is a stable tag", BLOCKED_TAGS, ["v1.3.0", "v0.3.10"], {}],
    ["blockedFrom names another stop for v0.3.8", BLOCKED_TAGS, ["v1.3.0", "v0.3.10"], { "v0.3.8": "v0.3.9" }],
    ["blockedFrom is missing while v0.3.8 is a stable tag", BLOCKED_TAGS, ["v1.3.0", "v0.3.10"], null],
    ["blockedFrom names a release the list does not block", UPDATE_TAGS, UPDATE_TAGS.slice(0, UPGRADE_FROM_COUNT), { "v1.2.6": "v1.2.8" }],
  ])("refuses, before promoting anything, when %s (#2113)", (_name, tags, updateFrom, blockedFrom) => {
    const { result, calls } = run({ stableTags: tags.join("\n"), env: { ORBIT_RELEASE_MANIFEST: manifestWith(updateFrom, false, blockedFrom) } });
    expect(result.status).not.toBe(0);
    expect(promoted(calls)).toBe(false);
    expect(calls().some((call) => call[0] === "docker" && call[1].startsWith("login ghcr.io"))).toBe(false);
  });

  it.each([
    ["it names a tag the repository does not have (the tag set moved after signing)", () => ["v1.3.1", ...newest].slice(0, UPGRADE_FROM_COUNT)],
    ["it lists an older window", () => UPDATE_TAGS.slice(1, 1 + UPGRADE_FROM_COUNT)],
    ["it lists a tag that is not stable", () => [...newest.slice(0, -1), "v1.2.0"]],
    ["it is empty", () => []],
  ])("refuses, before promoting anything, when %s", (_name, updateFrom) => {
    const { result, calls } = run({ stableTags: UPDATE_TAGS.join("\n"), env: { ORBIT_RELEASE_MANIFEST: manifestWith(updateFrom()) } });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("updateFrom");
    expect(promoted(calls)).toBe(false);
    expect(calls().some((call) => call[0] === "docker" && call[1].startsWith("login ghcr.io"))).toBe(false);
  });

  it("downloads preview's manifest when none is given, and refuses before promoting when that yields no valid manifest", () => {
    const { result, calls } = run({ stableTags: UPDATE_TAGS.join("\n"), env: { ORBIT_PROMOTE_SKIP_UPDATE_PATH: undefined } });
    expect(result.status).not.toBe(0);
    // The curl stub writes no manifest, so the download yields nothing usable.
    expect(result.stderr).toMatch(/release manifest/u);
    // #2127: by the tested commit's own pipeline, for a preview source too.
    const download = calls().find((call) => call[0] === "curl" && call.some((part) => part.includes("/jobs/9001/artifacts/")));
    expect(download, JSON.stringify(calls())).toBeDefined();
    // The token travels only in the header file (the stub shows it as @<...>), never as an argument.
    expect(download.filter((part) => !part.startsWith("@<")).join(" ")).not.toContain(GITLAB_TOKEN);
    expect(calls().some((call) => call[0] === "docker" && call[1].startsWith("buildx imagetools create"))).toBe(false);
  });

  // #2066: a hotfix branch may be deleted after its merge, so its manifest is
  // found through the record_image job of the tested commit's pipeline.
  describe("the manifest of a hotfix/* source (#2066)", () => {
    const hotfix = {
      labelSourceBranch: "hotfix/1.3.1",
      labelVersion: "v1.3.1",
      embeddedVersion: "v1.3.1",
      reportedVersion: "Orbit v1.3.1",
      stableTags: "v1.3.0",
    };
    const urls = (calls) => calls().filter((call) => call[0] === "curl").map((call) => call.find((part) => part.startsWith("http")) ?? "");
    const runHotfix = (extraEnv = {}) =>
      run({ ...hotfix, env: { ORBIT_PROMOTE_SKIP_UPDATE_PATH: undefined, ...extraEnv } });

    it("looks up the tested commit's pipelines, then its jobs, then fetches that job's artifact, never the branch route", () => {
      const { calls } = runHotfix();
      const all = urls(calls);
      expect(all.some((url) => url.includes(`/pipelines?sha=${GOOD_SHA}`)), JSON.stringify(all)).toBe(true);
      expect(all.some((url) => /\/pipelines\/501\/jobs/u.test(url)), JSON.stringify(all)).toBe(true);
      const fetched = all.find((url) => url.includes("/jobs/9001/artifacts/.orbit-supply-chain/orbit-release-manifest.json"));
      expect(fetched, JSON.stringify(all)).toBeDefined();
      expect(all.some((url) => url.includes("jobs/artifacts/")), JSON.stringify(all)).toBe(false);
    });

    it("sends the same token header, never as an argument, and follows no redirect", () => {
      const { calls } = runHotfix();
      const lookups = calls().filter((c) => c[0] === "curl" && c.some((part) => part.includes("/pipelines")));
      expect(lookups.length, "the pipeline lookups happen").toBeGreaterThanOrEqual(2);
      for (const call of lookups) {
        expect(call.some((part) => part.startsWith("@<") && part.includes(GITLAB_TOKEN)), JSON.stringify(call)).toBe(true);
        expect(call.filter((part) => !part.startsWith("@<")).join(" ")).not.toContain(GITLAB_TOKEN);
        expect(call).not.toContain("--location");
      }
    });

    it("fails closed, naming the tested commit, when the pipeline has no successful record_image job", () => {
      const jobs = JSON.stringify([
        { id: 9001, name: "record_image", status: "failed" },
        { id: 9002, name: "fast", status: "success" },
      ]);
      const { result, calls } = runHotfix({ STUB_JOBS: jobs });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain(GOOD_SHA);
      expect(result.stderr).toMatch(/record_image/u);
      expect(calls().some((call) => call[0] === "docker" && call[1].startsWith("buildx imagetools create"))).toBe(false);
    });
  });

  it("#2102: a preview source takes the manifest from the record_image job and its .sig from the sign_evidence job of the tested commit's pipeline", () => {
    const body = JSON.stringify({ schema: "https://tomlawson.io/schemas/orbit-release-manifest/v1", version: VERSION, image: { digest: PREVIEW_DIGEST }, releases: UPDATE_TAGS, updateFrom: UPDATE_TAGS.slice(0, UPGRADE_FROM_COUNT), blockedFrom: {} });
    const { result, calls } = run({ stableTags: UPDATE_TAGS.join("\n"), env: { ORBIT_PROMOTE_SKIP_UPDATE_PATH: undefined, STUB_MANIFEST_BODY: body } });
    expect(result.status, result.stderr).toBe(0);
    const all = calls().filter((call) => call[0] === "curl").map((call) => call.find((part) => part.startsWith("http")) ?? "");
    expect(all.some((url) => url.includes("/jobs/9001/artifacts/") && url.endsWith("orbit-release-manifest.json")), JSON.stringify(all)).toBe(true);
    expect(all.some((url) => url.includes("/jobs/9002/artifacts/") && url.endsWith("orbit-release-manifest.json.sig")), JSON.stringify(all)).toBe(true);
    // Only sign_evidence uploads the .sig (#2102).
    expect(all.some((url) => url.includes("/jobs/9001/artifacts/") && url.endsWith(".sig"))).toBe(false);
  });

  // #2102 D-F8: the hotfix lookup passes PREVIEW_DIGEST on, as publish-channel.sh does.
  it("#2102: a hotfix skips a newer pipeline whose record_image manifest names another digest and promotes from the one that matches", () => {
    const manifest = (digest) => JSON.stringify({ schema: "https://tomlawson.io/schemas/orbit-release-manifest/v1", version: "v1.3.1", image: { digest }, releases: UPDATE_TAGS, updateFrom: ["v1.3.0"], blockedFrom: {} });
    const { result, calls } = run({
      labelSourceBranch: "hotfix/1.3.1",
      labelVersion: "v1.3.1",
      embeddedVersion: "v1.3.1",
      reportedVersion: "Orbit v1.3.1",
      stableTags: "v1.3.0",
      env: {
        ORBIT_PROMOTE_SKIP_UPDATE_PATH: undefined,
        STUB_PIPELINES: JSON.stringify([{ id: 502 }, { id: 501 }]),
        STUB_JOBS_502: JSON.stringify([
          { id: 9003, name: "record_image", status: "success" },
          { id: 9004, name: "sign_evidence", status: "success" },
        ]),
        STUB_MANIFEST_BODY: manifest(PREVIEW_DIGEST),
        STUB_MANIFEST_BODY_9003: manifest(OTHER_DIGEST),
      },
    });
    expect(result.status, result.stderr).toBe(0);
    const all = calls().filter((call) => call[0] === "curl").map((call) => call.find((part) => part.startsWith("http")) ?? "");
    expect(all.some((url) => url.includes("/jobs/9001/artifacts/") && url.endsWith("orbit-release-manifest.json")), JSON.stringify(all)).toBe(true);
    expect(all.some((url) => url.includes("/jobs/9002/artifacts/") && url.endsWith("orbit-release-manifest.json.sig")), JSON.stringify(all)).toBe(true);
    expect(all.some((url) => url.includes("/jobs/9004/")), JSON.stringify(all)).toBe(false);
  });

  it("a preview source looks up the tested commit's pipelines and never uses the branch route (#2127)", () => {
    const { calls } = run({ stableTags: UPDATE_TAGS.join("\n"), env: { ORBIT_PROMOTE_SKIP_UPDATE_PATH: undefined } });
    const all = calls().filter((call) => call[0] === "curl").map((call) => call.find((part) => part.startsWith("http")) ?? "");
    expect(all.some((url) => url.includes(`/pipelines?sha=${GOOD_SHA}`)), JSON.stringify(all)).toBe(true);
    expect(all.some((url) => url.includes("jobs/artifacts/")), JSON.stringify(all)).toBe(false);
    expect(all.some((url) => url.includes("?job="))).toBe(false);
  });

  // After an empty back-merge the newest pipeline of the commit's branch has no
  // manifest; a pipeline of the commit whose record_image did not succeed is passed over.
  it("a preview source passes over a newer pipeline whose record_image did not succeed and promotes from the one that did (#2127)", () => {
    const body = JSON.stringify({ schema: "https://tomlawson.io/schemas/orbit-release-manifest/v1", version: VERSION, image: { digest: PREVIEW_DIGEST }, releases: UPDATE_TAGS, updateFrom: UPDATE_TAGS.slice(0, UPGRADE_FROM_COUNT), blockedFrom: {} });
    const { result, calls } = run({
      stableTags: UPDATE_TAGS.join("\n"),
      env: {
        ORBIT_PROMOTE_SKIP_UPDATE_PATH: undefined,
        STUB_PIPELINES: JSON.stringify([{ id: 502 }, { id: 501 }]),
        STUB_JOBS_502: JSON.stringify([
          { id: 9003, name: "record_image", status: "failed" },
          { id: 9004, name: "sign_evidence", status: "success" },
        ]),
        STUB_MANIFEST_BODY: body,
      },
    });
    expect(result.status, result.stderr).toBe(0);
    const all = calls().filter((call) => call[0] === "curl").map((call) => call.find((part) => part.startsWith("http")) ?? "");
    expect(all.some((url) => url.includes("/jobs/9001/artifacts/") && url.endsWith("orbit-release-manifest.json")), JSON.stringify(all)).toBe(true);
    expect(all.some((url) => url.includes("/jobs/9003/") || url.includes("/jobs/9004/")), JSON.stringify(all)).toBe(false);
  });

  it("D-SEC1a: the manifest download sends the release token without following redirects (no --location / -L)", () => {
    const { calls } = run({ stableTags: UPDATE_TAGS.join("\n"), env: { ORBIT_PROMOTE_SKIP_UPDATE_PATH: undefined } });
    const download = calls().find((call) => call[0] === "curl" && call.some((part) => part.includes("/jobs/9001/artifacts/")));
    expect(download, JSON.stringify(calls())).toBeDefined();
    expect(download).not.toContain("--location");
    expect(download).not.toContain("-L");
  });

  it("D-SEC1a: no curl call in promote-stable.sh or its manifest helper that sends the release token header follows redirects", () => {
    const helper = new URL("./ci/fetch-tested-manifest.sh", import.meta.url).pathname;
    const source = [script, helper].map((file) => readFileSync(file, "utf8")).join("\n").replace(/\\\n/gu, " ");
    const curlLines = source.split("\n").filter((line) => /^\s*curl\s/u.test(line));
    const tokenCurls = curlLines.filter((line) => /--header\s+"?@/u.test(line) || line.includes("PRIVATE-TOKEN"));
    expect(tokenCurls.length).toBeGreaterThanOrEqual(2);
    for (const line of tokenCurls) {
      expect(line, "token-carrying curl must not follow redirects").not.toMatch(/(^|\s)(--location|-[A-Za-z]*L[A-Za-z]*)(\s|$)/u);
    }
  });

  it("#2066: the hotfix lookup goes through the shared scripts/ci/fetch-tested-manifest.sh, not an inline pipelines?sha= lookup", () => {
    const source = readFileSync(script, "utf8");
    expect(source).toContain("fetch-tested-manifest.sh");
    expect(source).not.toContain("pipelines?sha=");
  });

  it("tells the reader who cannot re-run record_image that the tested build's manifest can be given through ORBIT_RELEASE_MANIFEST", () => {
    // The downloaded manifest does not name the digest being promoted (preview has moved on).
    const body = JSON.stringify({ schema: "https://tomlawson.io/schemas/orbit-release-manifest/v1", version: VERSION, image: { digest: OTHER_DIGEST }, releases: UPDATE_TAGS, updateFrom: UPDATE_TAGS.slice(0, UPGRADE_FROM_COUNT), blockedFrom: {} });
    const { result } = run({ stableTags: UPDATE_TAGS.join("\n"), env: { ORBIT_PROMOTE_SKIP_UPDATE_PATH: undefined, STUB_MANIFEST_BODY: body } });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("is for another build");
    expect(result.stderr).toContain("ORBIT_RELEASE_MANIFEST");
  });

  it("checks a given manifest even when the run has opted out", () => {
    const { result, calls } = run({ stableTags: UPDATE_TAGS.join("\n"), env: { ORBIT_RELEASE_MANIFEST: manifestWith([]) } });
    expect(result.status).not.toBe(0);
    expect(promoted(calls)).toBe(false);
  });

  it("refuses a manifest with no updateFrom field", () => {
    const { result, calls } = run({ stableTags: UPDATE_TAGS.join("\n"), env: { ORBIT_RELEASE_MANIFEST: manifestWith(null, true) } });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("updateFrom");
    expect(promoted(calls)).toBe(false);
  });
});


describe("scripts/ci/promote-stable.sh tells an unreachable registry from a missing tag (group 6 D-S1)", () => {
  it("says GHCR is unreachable when inspect fails for a network reason", () => {
    const dir = mkdtempSync(join(tmpdir(), "promote-stable-unreachable-"));
    const bashEnv = join(dir, "bash-env.sh");
    writeFileSync(
      bashEnv,
      [
        "docker() {",
        '  if [ "$1" = buildx ] && [ "$2" = imagetools ] && [ "$3" = inspect ]; then',
        '    echo "ERROR: failed to do request: Head \"https://ghcr.io/v2/x/manifests/y\": dial tcp: lookup ghcr.io: no such host" >&2',
        "    return 1",
        "  fi",
        '  command docker "$@"',
        "}",
        "",
      ].join("\n"),
    );
    try {
      const { result } = run({ env: { BASH_ENV: bashEnv } });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toMatch(/unreachable/iu);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// #2066: after a hotfix is merged into preview and preview into main, main's
// second parent is the preview merge commit, which has no image; its own
// second parent is the hotfix tip, which does. The walk follows identical-tree
// second parents, at most 3 hops, instead of one.
describe("main at a merge of a merge (#2066)", () => {
  const sha = (letter) => letter.repeat(40);
  const MAIN = sha("f");
  const TIP = sha("e");
  const pulled = (calls) => calls.some((call) => call[0] === "docker" && call[1].startsWith("pull "));
  const created = (calls) =>
    calls.some((call) => call[0] === "docker" && call[1].startsWith("buildx imagetools create"));
  const tagged = (calls) => calls.some((call) => call[0] === "curl");
  const verified = (calls) => calls.some((call) => call[0] === "verify");

  // A chain main -> m1 -> ... -> TIP, `hops` second-parent steps long; each
  // merge's first parent is a different commit that is never an image.
  function chain(hops) {
    const names = [MAIN, ...["a", "b", "c", "d"].slice(0, hops - 1).map((l) => sha(l)), TIP];
    const parentsMap = names.slice(0, -1).map((commit, at) => `${commit} ${sha(String(at + 1))} ${names[at + 1]}`);
    return { names, parentsMap };
  }
  const walk = (hops, extra = {}) => {
    const { names, parentsMap } = chain(hops);
    return {
      names,
      ...run({
        mainHead: MAIN,
        previewHead: MAIN,
        parentsMap,
        shaTagCommit: TIP,
        labelRevision: TIP,
        embeddedRevision: TIP,
        previewDigestInput: null,
        ...extra,
      }),
    };
  };

  it("two hops: main -> the preview merge (no image) -> the hotfix tip (image) resolves the hotfix tip", () => {
    const { result, calls } = walk(2);
    expect(result.status, result.stderr).toBe(0);
    const recorded = calls();
    const create = recorded.find((call) => call[0] === "docker" && call[1].startsWith("buildx imagetools create"));
    expect(create).toBeDefined();
    expect(create[1]).toContain(`${IMAGE}@${PREVIEW_DIGEST}`);
    // The evidence gate is asked about the hotfix tip, and the GitLab tag points at it.
    expect(recorded.find((call) => call[0] === "verify")[3]).toBe(TIP);
    expect(recorded.find((call) => call[0] === "curl").find((part) => part.startsWith("ref="))).toBe(`ref=${TIP}`);
    const lines = `${result.stdout}\n${result.stderr}`.split("\n");
    expect(lines.some((line) => /tested commit/iu.test(line) && line.includes(TIP))).toBe(true);
  });

  it("two hops, with PREVIEW_DIGEST set: promotes it when :sha-<hotfix tip> and :preview resolve to it", () => {
    const { result, calls } = walk(2, { previewDigestInput: PREVIEW_DIGEST });
    expect(result.status, result.stderr).toBe(0);
    expect(created(calls())).toBe(true);
  });

  it("compares each hop's tree: a merge commit whose tree differs is refused, naming the tree", () => {
    const { names } = chain(2);
    for (const bad of [names[1], TIP]) {
      const { result, calls } = walk(2, { treeBad: [bad] });
      expect(result.status, `bad tree at ${bad}`).not.toBe(0);
      expect(result.stderr, `bad tree at ${bad}`).toMatch(/tree/iu);
      const recorded = calls();
      expect(pulled(recorded), bad).toBe(false);
      expect(created(recorded), bad).toBe(false);
      expect(tagged(recorded), bad).toBe(false);
      expect(verified(recorded), bad).toBe(false);
    }
  });

  it("three hops still resolve the hotfix tip", () => {
    const { result, calls } = walk(3);
    expect(result.status, result.stderr).toBe(0);
    expect(calls().find((call) => call[0] === "verify")[3]).toBe(TIP);
  });

  it("four hops are refused: the bound is 3, and the refusal names :sha-<main head>", () => {
    const { result, calls } = walk(4);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(`${IMAGE}:sha-${MAIN}`);
    const recorded = calls();
    expect(pulled(recorded)).toBe(false);
    expect(created(recorded)).toBe(false);
    expect(tagged(recorded)).toBe(false);
  });

  it("refuses when the walk meets a commit with one parent before any image", () => {
    const { result, calls } = run({
      mainHead: MAIN,
      previewHead: MAIN,
      parentsMap: [`${MAIN} ${sha("1")} ${sha("a")}`, `${sha("a")} ${sha("2")}`],
      shaTagCommit: TIP,
      previewDigestInput: null,
    });
    expect(result.status).not.toBe(0);
    expect(created(calls())).toBe(false);
    expect(tagged(calls())).toBe(false);
  });
});

// #2097: promote-stable.sh verifies the release manifest's signature, then
// requires its image.digest to equal PREVIEW_DIGEST exactly (#2126).
describe("scripts/ci/promote-stable.sh verifies the release manifest's signature (#2097)", () => {
  const manifestBody = (over = {}) =>
    JSON.stringify({
      schema: "https://tomlawson.io/schemas/orbit-release-manifest/v1",
      version: VERSION,
      image: { digest: PREVIEW_DIGEST },
      releases: UPDATE_TAGS,
      updateFrom: UPDATE_TAGS.slice(0, UPGRADE_FROM_COUNT),
      blockedFrom: {},
      ...over,
    });
  // The right digest appears in the file, but not as image.digest.
  const decoyBody = () => manifestBody({ image: { digest: OTHER_DIGEST }, notes: `built from ${PREVIEW_DIGEST}` });
  const given = (body, { sig = true } = {}) => {
    const path = join(mkdtempSync(join(tmpdir(), "promote-stable-given-")), "orbit-release-manifest.json");
    writeFileSync(path, body);
    if (sig) writeFileSync(`${path}.sig`, "SIGNATURE");
    return path;
  };
  const hotfix = {
    labelSourceBranch: "hotfix/1.3.1",
    labelVersion: "v1.3.1",
    embeddedVersion: "v1.3.1",
    reportedVersion: "Orbit v1.3.1",
  };
  // Each path gets the manifest and the .sig its own way.
  const paths = {
    branch: (body, { sigFail = false } = {}) => ({
      opts: {},
      env: { STUB_MANIFEST_BODY: body, STUB_SIG_FAIL: sigFail ? "1" : undefined },
    }),
    hotfix: (body, { sigFail = false } = {}) => ({
      opts: hotfix,
      env: { STUB_MANIFEST_BODY: body, STUB_SIG_FAIL: sigFail ? "1" : undefined },
    }),
    given: (body, { sigFail = false } = {}) => {
      const path = given(body, { sig: !sigFail });
      return { opts: {}, env: { ORBIT_RELEASE_MANIFEST: path }, path };
    },
  };
  const go = (name, body, flags = {}, extraEnv = {}) => {
    const p = paths[name](body, flags);
    const r = run({
      ...p.opts,
      stableTags: UPDATE_TAGS.join("\n"),
      env: { ORBIT_PROMOTE_SKIP_UPDATE_PATH: name === "given" ? "1" : undefined, ...p.env, ...extraEnv },
    });
    return { ...r, path: p.path };
  };
  const promoted = (calls) =>
    calls().some((call) => call[0] === "docker" && call[1].startsWith("buildx imagetools create")) ||
    calls().some((call) => call[0] === "curl" && call.some((part) => part.endsWith("/repository/tags")));
  const verifyCalls = (calls) => calls().filter((call) => call[0] === "verify-manifest");

  describe.each(["branch", "hotfix", "given"])("the %s path", (name) => {
    it("good signature and matching image.digest: verifies manifest and <manifest>.sig, then promotes", () => {
      const { result, calls, path } = go(name, manifestBody());
      expect(result.status, result.stderr).toBe(0);
      const v = verifyCalls(calls);
      expect(v.length).toBe(1);
      expect(v[0][1]).toMatch(/orbit-release-manifest\.json$/u);
      expect(v[0][2]).toBe(`${v[0][1]}.sig`);
      expect(v[0][3]).toBe("yes");
      expect(v[0][4]).toBe("yes");
      if (path) expect(v[0][1]).toBe(path);
      expect(promoted(calls)).toBe(true);
    });

    it("verifier exits non-zero: refuses before any field is read or acted on", () => {
      // updateFrom is wrong too, so a field read first would name updateFrom.
      const { result, calls } = go(name, manifestBody({ updateFrom: [] }), {}, { STUB_VERIFY_MANIFEST_FAIL: "1" });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain("signature");
      expect(result.stderr).not.toContain("updateFrom");
      expect(result.stderr).not.toContain("is for another build");
      expect(verifyCalls(calls).length).toBe(1);
      expect(promoted(calls)).toBe(false);
      expect(calls().some((call) => call[0] === "docker" && call[1].startsWith("login ghcr.io"))).toBe(false);
    });

    it("missing .sig: refuses, naming the .sig, and promotes nothing", () => {
      const { result, calls } = go(name, manifestBody(), { sigFail: true });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toMatch(/\.sig/u);
      expect(promoted(calls)).toBe(false);
    });

    it("image.digest differs from PREVIEW_DIGEST though PREVIEW_DIGEST is elsewhere in the file: refuses naming both", () => {
      const { result, calls } = go(name, decoyBody());
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain(PREVIEW_DIGEST);
      expect(result.stderr).toContain(OTHER_DIGEST);
      expect(promoted(calls)).toBe(false);
    });

    it("a manifest with no image.digest field: refuses", () => {
      const { result, calls } = go(name, manifestBody({ image: undefined, notes: PREVIEW_DIGEST }));
      expect(result.status).not.toBe(0);
      expect(promoted(calls)).toBe(false);
    });
  });

  it("ORBIT_PROMOTE_SKIP_UPDATE_PATH=1 with no manifest still skips the block and never calls the verifier", () => {
    const { result, calls } = run();
    expect(result.status, result.stderr).toBe(0);
    expect(verifyCalls(calls).length).toBe(0);
  });

  it("branch path: the .sig is downloaded from sign_evidence's artifact of the tested commit, with the same header and options as the manifest, no --location", () => {
    const { calls } = go("branch", manifestBody());
    const all = calls().filter((call) => call[0] === "curl");
    const manifestCall = all.find((call) => call.some((part) => part.includes("/jobs/9001/artifacts/") && !part.includes(".sig")));
    const sigCall = all.find((call) => call.some((part) => part.includes("orbit-release-manifest.json.sig")));
    expect(manifestCall, JSON.stringify(all)).toBeDefined();
    expect(sigCall, JSON.stringify(all)).toBeDefined();
    const url = (call) => call.find((part) => part.startsWith("http"));
    // Only sign_evidence uploads the .sig (#2102): job 9002, not record_image's 9001.
    expect(url(sigCall)).toBe(url(manifestCall).replace("/jobs/9001/", "/jobs/9002/").replace(/orbit-release-manifest\.json$/u, "orbit-release-manifest.json.sig"));
    const shape = (call) => call.filter((part) => part.startsWith("-") || part.startsWith("@<"));
    expect(shape(sigCall)).toEqual(shape(manifestCall));
    expect(sigCall.some((part) => part.startsWith("@<") && part.includes(GITLAB_TOKEN))).toBe(true);
    expect(sigCall).not.toContain("--location");
    expect(sigCall).not.toContain("-L");
    expect(sigCall.filter((part) => !part.startsWith("@<")).join(" ")).not.toContain(GITLAB_TOKEN);
  });

  it("the sources say the signature is verified: no #2097 caveat in the script or docs/releasing.md", () => {
    const source = readFileSync(script, "utf8");
    const docs = readFileSync(new URL("../docs/releasing.md", import.meta.url), "utf8");
    expect(source).not.toContain("No signature check here");
    expect(source).not.toContain("tracked in #2097");
    expect(source).toContain("PROMOTE_VERIFY_MANIFEST_SCRIPT");
    expect(source).toContain("verify-release-manifest.sh");
    expect(docs).not.toContain("tracked in #2097");
  });
});
