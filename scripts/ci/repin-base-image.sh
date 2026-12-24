#!/usr/bin/env bash
# Detects the Orbit base image pin being behind and, when it is, proposes a
# merge request re-pinning it, rather than leaving the freshness gate red
# until a person notices and edits digests by hand (#708).
#
# Two owner rulings bound this script and are not revisited here: nothing is
# rebuilt or committed straight to a branch history someone else owns
# (2026-08-29), and a bot-opened merge request is an acceptable way to
# propose a fix, since the required checks on it are what actually carry the
# safety (2026-09-01). So this script never pushes to `dev`, `preview` or
# `main`, and it never merges anything.
#
# scripts/check-base-image-current.sh already answers "is the build allowed
# to proceed" by resolving the mutable :latest tag itself. That is right for
# refusing a build, but wrong for deciding what to re-pin TO: this script
# instead trusts ai/orbit-base-image's own `published-digest.txt` artifact,
# written by that project's `publish` job the moment its push succeeds.
# Resolving :latest independently here would adopt whatever the tag happens
# to point at right now, which is the exact property pinning exists to
# remove.
#
# The artifact read needs no stored credential at all (#708, narrowed
# 2026-09-06): it authenticates with this job's own CI_JOB_TOKEN, which
# GitLab issues automatically, scopes to the running job, and expires when
# the job ends. This works because ai/orbit-base-image's "CI/CD job token
# allowlist" (Settings > CI/CD > Job token permissions) lists ai/orbit, and
# because the user this schedule runs as already has at least Reporter
# access to ai/orbit-base-image -- job-token cross-project access is
# project-to-project (the allowlist) AND user-scoped (the triggering user's
# own membership and permissions), both are required.
#
# The exact setting: ai/orbit-base-image > Settings > CI/CD > Job token
# permissions > "CI/CD job token allowlist" > Add `ai/orbit`. Create this job's
# schedule (variable BASE_IMAGE_REPIN=true) under the same user as the
# `renovate` and `sidecar_pin_freshness` schedules (currently the assistant's
# GitLab account, already Maintainer on ai/orbit-base-image) and the membership half needs nothing
# further. A group-wide `ai` token was the first cut of this job and was
# narrowed once cross-project job-token access turned out to cover artifact
# downloads (investigated on #708, 2026-09-06).
#
# Pushing the branch and opening the merge request does still need a stored
# token, because CI_JOB_TOKEN's Merge Requests API access is read-only:
# BASE_REPIN_TOKEN, a project access token on ai/orbit ONLY (`api` scope,
# Developer role). See the variable's comment in .gitlab-ci.yml for why a group
# token or a second project token were not adopted.
#
# Two axes, sourced this way:
#
#   1. Tag moved: the artifact's digest differs from what Dockerfile pins.
#      Re-pin every location that holds the digest, in one commit, to the
#      artifact's digest, and open (or refresh) a merge request.
#   2. Packages stale: `apk upgrade --simulate` reports pending upgrades
#      inside the image this run would end up pinning. If the tag also
#      moved, this is noted in the merge request body -- the new build
#      already reflects Alpine's release at build time, so it is
#      informational rather than a reason to hold the pin. If the tag did
#      NOT move, there is nothing to re-pin to: this is logged and the run
#      exits 0. Nothing opens. (Waiting on a rebuild is
#      ai/orbit-base-image's scripts/rebuild-and-publish.sh, not this
#      script's job.)
#
# A failure to *check* -- an unreachable registry, a malformed artifact, a
# corroboration mismatch -- exits 2 and fails the job. Finding the pin stale
# is not a failure: it is the merge request.
#
# Usage:
#   scripts/ci/repin-base-image.sh [--dry-run] [--red]
#
#   --dry-run   Do everything except push a branch or call the merge-request
#               API. Prints the diff it would have committed.
#   --red       Self-test only: proves the digest comparison fires both ways,
#               using a digest rotated in memory. Touches no file, no
#               network, no docker, no git, and needs no token.
#
# Inputs (environment):
#   CI_JOB_TOKEN              GitLab predefined; used to read the artifact
#                             (JOB-TOKEN header) from ai/orbit-base-image.
#                             No owner setup needed beyond the allowlist
#                             entry -- GitLab issues this to every job
#                             automatically. Never printed; passed to curl
#                             only via header file, never logged or put in
#                             argv.
#   BASE_REPIN_TOKEN          Required for a real run (not --red, and not
#                             --dry-run if BASE_IMAGE_DIGEST_FILE is set). A
#                             project access token on ai/orbit ONLY -- `api`
#                             scope, Developer role -- used to push the
#                             re-pin branch and open or refresh the merge
#                             request. It has nothing to do with reading
#                             ai/orbit-base-image; see .gitlab-ci.yml for the
#                             exact grant. Never printed; passed to curl and
#                             git only via a mode-600 file, never logged.
#   CI_API_V4_URL             GitLab predefined; the API base URL.
#   CI_PROJECT_ID             GitLab predefined; this project's numeric id.
#   CI_PROJECT_PATH           GitLab predefined; e.g. ai/orbit.
#   CI_SERVER_HOST            GitLab predefined; used to build the push URL.
#   CI_PIPELINE_URL           GitLab predefined; recorded in the merge
#                             request body.
#   BASE_IMAGE_PROJECT        ai/orbit-base-image's numeric project id.
#                             Defaults to 48. A numeric id survives a rename;
#                             the project is gitlab.tomlawson.io/ai/orbit-base-image.
#   BASE_IMAGE_REF            The ref whose latest `publish` job artifact is
#                             read. Defaults to `main` (that project's
#                             protected default branch).
#   BASE_IMAGE_JOB            The job name that produced the artifact.
#                             Defaults to `publish`.
#   BASE_IMAGE_DIGEST_FILE    Testing seam: a local file holding the trusted
#                             `image@sha256:...` reference, used instead of
#                             fetching the artifact over the network. Lets
#                             this script be exercised without CI_JOB_TOKEN.
#   BASE_IMAGE_PACKAGES_SIMULATION
#                             Testing seam: canned `apk upgrade --simulate`
#                             output, used instead of running docker. Lets
#                             the packages axis be exercised without a real
#                             stale image, which is not something that can be
#                             fabricated to order.
#   BASE_IMAGE_MANIFEST_SIMULATION
#                             Testing seam: canned `docker buildx imagetools
#                             inspect --format '{{json .Manifest}}'` output,
#                             used instead of running docker. Lets the axis-1
#                             corroboration step (#708) be exercised without a
#                             real registry.
#   BASE_REPIN_BRANCH         The branch this script pushes and opens a
#                             merge request from. Defaults to
#                             chore/base-image-repin -- fixed, not per-run,
#                             so a second finding updates the same merge
#                             request instead of opening a duplicate.
#   BASE_REPIN_TARGET_BRANCH  The merge request's target. Defaults to `dev`.
#   BASE_REPIN_PUSH_URL       Testing seam: overrides the URL this script
#                             pushes the re-pin branch to, which is otherwise
#                             always built from CI_SERVER_HOST and
#                             CI_PROJECT_PATH. Lets the commit-and-push half
#                             (#1020's Debt) be exercised against a local bare
#                             repository instead of a real GitLab remote.
#   BASE_REPIN_STOP_AFTER_PUSH
#                             Testing seam: once the push above succeeds, exit
#                             0 immediately rather than checking for or
#                             opening a merge request. Lets the commit-and-push
#                             half be proven without a GitLab API to call.
set -Eeuo pipefail
# Belt and braces on top of never putting a token in argv below: forced off
# regardless of how this script is invoked (a stray `bash -x`, an inherited
# `SHELLOPTS`), because xtrace prints each command after expansion and would
# otherwise echo CI_JOB_TOKEN's or BASE_REPIN_TOKEN's value the moment either
# is read into a variable or a file.
set +x

repo_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
# shellcheck source=scripts/release-metadata-patterns.sh
source "${repo_dir}/scripts/release-metadata-patterns.sh"
dockerfile="${DOCKERFILE:-$repo_dir/Dockerfile}"
policy_path="${POLICY_PATH:-$repo_dir/.github/supply-chain-policy.json}"
check_script="${CHECK_SCRIPT:-$repo_dir/scripts/check-base-image-current.sh}"

base_image_project="${BASE_IMAGE_PROJECT:-48}"
base_image_ref="${BASE_IMAGE_REF:-main}"
base_image_job="${BASE_IMAGE_JOB:-publish}"
branch_name="${BASE_REPIN_BRANCH:-chore/base-image-repin}"
target_branch="${BASE_REPIN_TARGET_BRANCH:-dev}"

dry_run=false
red=false
for arg in "$@"; do
  case "$arg" in
    --dry-run) dry_run=true ;;
    --red) red=true ;;
    *)
      printf 'repin-base-image: unknown argument %s\n' "$arg" >&2
      exit 64
      ;;
  esac
done

log() { printf 'repin-base-image: %s\n' "$1"; }
fail() { printf 'repin-base-image: %s\n' "$1" >&2; exit 2; }

# Every file this script writes a credential or a token into goes through
# here, so there is exactly one cleanup path and it cannot be forgotten on a
# new call site. Registered before anything that could fail, so the trap
# covers every exit this script can take -- success, `fail`'s exit 2, an
# unhandled error under `set -e`, or a signal -- not just the tidy one.
_secret_files=()
_scratch_dirs=()
_cleanup_secret_files() {
  [[ ${#_secret_files[@]} -eq 0 ]] || rm -f "${_secret_files[@]}"
  [[ ${#_scratch_dirs[@]} -eq 0 ]] || rm -rf "${_scratch_dirs[@]}"
}
trap _cleanup_secret_files EXIT INT TERM

# A mode-600 temp file, tracked for cleanup. Never the token itself: callers
# write the secret into the file with a builtin (`printf ... > "$file"`,
# never `command printf` or an external process), so the value is never an
# argv of anything a process listing could show, and `set +x` above keeps it
# out of a trace too.
new_secret_file() {
  local f
  f="$(mktemp)"
  chmod 600 "$f"
  _secret_files+=("$f")
  printf '%s' "$f"
}

# Mirrors scripts/sidecar-pins.mjs's rotateDigest exactly: the last eight hex
# characters each move one place along. A syntactically valid digest that is
# deliberately not the one it started from.
rotate_digest() {
  node -e '
    const HEX = "0123456789abcdef";
    const digest = process.argv[1];
    const head = digest.slice(0, -8);
    const tail = [...digest.slice(-8)]
      .map((c) => HEX[(HEX.indexOf(c) + 1) % HEX.length])
      .join("");
    process.stdout.write(head + tail);
  ' "$1"
}

# The first FROM, wherever it sits -- same extraction as
# scripts/check-base-image-current.sh, for the same reason (#651): a
# Dockerfile may open with comments.
#
# Also resolves `${NAME}` from the `ARG NAME=default` lines above the FROM
# (#1101: the registry is a build arg), so this returns the reference the
# default build pulls, the same one the policy file records.
extract_pinned_reference() {
  awk '
    function replace_all(text, from, to,    out, at) {
      out = ""
      while ((at = index(text, from)) > 0) {
        out = out substr(text, 1, at - 1) to
        text = substr(text, at + length(from))
      }
      return out text
    }
    done { next }
    /^ARG[[:space:]]/ {
      arg = $2
      eq = index(arg, "=")
      if (eq > 1) defaults[substr(arg, 1, eq - 1)] = substr(arg, eq + 1)
      next
    }
    /^FROM[[:space:]]/ {
      ref = $2
      for (name in defaults) ref = replace_all(ref, "${" name "}", defaults[name])
      print ref
      done = 1
    }
  ' "$1"
}

axis1_status() {
  local pinned="$1" trusted="$2"
  if [[ "$pinned" == "$trusted" ]]; then
    printf 'current\n'
  else
    printf 'moved\n'
  fi
}

# OCI's multi-platform index and Docker's older manifest-list are both "an
# index" for this script's purposes. check-base-image-current.sh's own
# comment is explicit that a Dockerfile FROM pins one platform's manifest
# digest, never the index digest that wraps it -- that value lives in
# .github/supply-chain-policy.json's indexDigest field instead. So wherever
# this script expects an index, it must say so plainly if what came back is
# really a single-platform manifest.
is_index_media_type() {
  case "$1" in
    application/vnd.oci.image.index.v1+json | application/vnd.docker.distribution.manifest.list.v2+json) return 0 ;;
    *) return 1 ;;
  esac
}

# A single image manifest, OCI or Docker's older schema 2: what a plain
# `docker push` of one platform publishes (#1483).
is_single_image_media_type() {
  case "$1" in
    application/vnd.oci.image.manifest.v1+json | application/vnd.docker.distribution.manifest.v2+json) return 0 ;;
    *) return 1 ;;
  esac
}

# Classifies a corroboration comparison between the artifact's trusted digest
# (expected to be an index digest) and a live-resolved tag's index digest plus
# its children (the per-platform manifests, including any attestation
# manifest, inside that index):
#
#   match          the trusted digest is the live index's own digest.
#   child-platform the trusted digest is one of that index's *children*
#                  instead -- #708's actual shape: a platform manifest digest
#                  compared against an index digest. Reported distinctly from
#                  a plain mismatch or a race, because re-running never fixes
#                  it -- the thing that produced the trusted digest needs to
#                  record the index digest instead.
#   mismatch       neither: something else is wrong (wrong project/ref/job,
#                  or the tag genuinely moved after the artifact was read).
classify_corroboration() {
  local trusted="$1" live_index="$2" child
  shift 2
  if [[ "$trusted" == "$live_index" ]]; then
    printf 'match\n'
    return 0
  fi
  for child in "$@"; do
    if [[ -n "$child" && "$trusted" == "$child" ]]; then
      printf 'child-platform\n'
      return 0
    fi
  done
  printf 'mismatch\n'
}

if $red; then
  pinned_reference="$(extract_pinned_reference "$dockerfile")"
  pinned_digest="${pinned_reference##*@}"
  if [[ ! "$pinned_digest" =~ $ORBIT_DIGEST_PATTERN ]]; then
    fail "the first FROM in $dockerfile is not a digest-pinned reference; cannot self-test against it"
  fi
  rotated_digest="$(rotate_digest "$pinned_digest")"
  ok=true
  status_same="$(axis1_status "$pinned_digest" "$pinned_digest")"
  if [[ "$status_same" != "current" ]]; then
    printf 'repin-base-image: red self-test: expected "current" for a matching digest, got "%s"\n' "$status_same" >&2
    ok=false
  fi
  status_diff="$(axis1_status "$pinned_digest" "$rotated_digest")"
  if [[ "$status_diff" != "moved" ]]; then
    printf 'repin-base-image: red self-test: expected "moved" for a rotated digest, got "%s"\n' "$status_diff" >&2
    ok=false
  fi

  # #708 itself: an index digest compared against one of its own child
  # platform digests must be reported as the mismatch it is -- not silently
  # passed (it is not the same digest) and not reported as the generic,
  # settling-will-fix-it race. Three synthetic, syntactically valid digests
  # derived from the real pin by the same rotation used above, so this needs
  # no docker, no network and no file beyond the Dockerfile already read.
  fake_index="$pinned_digest"
  fake_child_one="$rotated_digest"
  fake_child_two="$(rotate_digest "$rotated_digest")"

  corrob_match="$(classify_corroboration "$fake_index" "$fake_index")"
  if [[ "$corrob_match" != "match" ]]; then
    printf 'repin-base-image: red self-test: expected "match" comparing an index digest to itself, got "%s"\n' "$corrob_match" >&2
    ok=false
  fi
  corrob_child="$(classify_corroboration "$fake_child_one" "$fake_index" "$fake_child_one" "$fake_child_two")"
  if [[ "$corrob_child" != "child-platform" ]]; then
    printf 'repin-base-image: red self-test: expected "child-platform" comparing an index to one of its own children, got "%s"\n' "$corrob_child" >&2
    ok=false
  fi
  corrob_mismatch="$(classify_corroboration "$fake_child_two" "$fake_index" "$fake_child_one")"
  if [[ "$corrob_mismatch" != "mismatch" ]]; then
    printf 'repin-base-image: red self-test: expected "mismatch" for a digest that is neither the index nor a listed child, got "%s"\n' "$corrob_mismatch" >&2
    ok=false
  fi

  if ! is_index_media_type "application/vnd.oci.image.index.v1+json"; then
    printf 'repin-base-image: red self-test: expected the OCI index media type to be recognised as an index\n' >&2
    ok=false
  fi
  if is_index_media_type "application/vnd.oci.image.manifest.v1+json"; then
    printf 'repin-base-image: red self-test: expected a single-platform manifest media type to NOT be recognised as an index\n' >&2
    ok=false
  fi

  if ! $ok; then
    fail "the comparison did not fire both ways; see above"
  fi
  log "red self-test passed -- axis 1, the index/child corroboration classifier, and the media-type check all fire correctly"
  exit 0
fi

# --- Read the current pin ----------------------------------------------------

pinned_reference="$(extract_pinned_reference "$dockerfile")"
if [[ -z "$pinned_reference" || "$pinned_reference" != *@sha256:* || "$pinned_reference" == *'$'* ]]; then
  fail "the first FROM in $dockerfile is not a digest-pinned reference: '${pinned_reference:-<none>}'"
fi
pinned_tag="${pinned_reference%@*}"
pinned_digest="${pinned_reference##*@}"
image_name="${pinned_tag%%:*}"

log "pinned reference: $pinned_reference"

# --- Read the trusted digest --------------------------------------------------

if [[ -n "${BASE_IMAGE_DIGEST_FILE:-}" ]]; then
  trusted_reference="$(cat "$BASE_IMAGE_DIGEST_FILE")"
else
  # CI_JOB_TOKEN, not a stored credential (#708, narrowed 2026-09-06): GitLab
  # issues this to every job automatically, scopes it to the running job, and
  # expires it when the job ends. It authenticates here because
  # ai/orbit-base-image's CI/CD job token allowlist names ai/orbit, and the
  # user this pipeline runs as already has at least Reporter access there --
  # job-token cross-project access needs both (see the header).
  : "${CI_JOB_TOKEN:?CI_JOB_TOKEN is not set; this must run inside a GitLab CI job}"
  : "${CI_API_V4_URL:?CI_API_V4_URL is not set; this must run inside a GitLab CI job}"
  artifact_url="${CI_API_V4_URL%/}/projects/${base_image_project}/jobs/artifacts/${base_image_ref}/raw/published-digest.txt?job=${base_image_job}"
  # The token goes in a header file, never on curl's command line: `-H
  # "JOB-TOKEN: $TOKEN"` would put it in this process's argv, which a
  # process listing on the shared runner can read for as long as curl runs.
  # `--header @file` is curl's own way to read a header's value from a file.
  # Masked-in-logs (which GitLab already does for CI_JOB_TOKEN) is not the
  # same protection: a process listing is not a log.
  artifact_header_file="$(new_secret_file)"
  printf 'JOB-TOKEN: %s\n' "$CI_JOB_TOKEN" > "$artifact_header_file"
  if ! trusted_reference="$(curl --silent --show-error --fail --location --max-time 60 \
      --header @"$artifact_header_file" "$artifact_url")"; then
    fail "could not fetch published-digest.txt from ai/orbit-base-image (project ${base_image_project}, ref ${base_image_ref}, job ${base_image_job}). Check that ai/orbit is on that project's CI/CD job token allowlist, and that this pipeline's user has at least Reporter access there."
  fi
fi
trusted_reference="$(printf '%s' "$trusted_reference" | tr -d '[:space:]')"

if [[ "$trusted_reference" != "${image_name}@sha256:"* ]]; then
  fail "published-digest.txt did not hold a reference to ${image_name}: got '${trusted_reference:-<empty>}'"
fi
trusted_digest="${trusted_reference##*@}"
if [[ ! "$trusted_digest" =~ $ORBIT_DIGEST_PATTERN ]]; then
  fail "published-digest.txt's digest is not a full sha256 digest: '${trusted_digest}'"
fi

log "trusted reference (from ai/orbit-base-image's publish job): $trusted_reference"

# --- Axis 1: has the tag moved on? -------------------------------------------
#
# trusted_digest is an index digest (the artifact records the multi-platform
# index, not one platform's manifest inside it -- confirmed against the
# registry, #708). The Dockerfile's own pin is deliberately a platform
# manifest digest, per check-base-image-current.sh and this image's
# "platform": "linux/amd64" in the policy, so it is never the right-hand side
# of this comparison: a platform digest can never equal an index digest, so
# comparing pinned_digest here would report "moved" on every run regardless
# of whether anything changed. The policy's own indexDigest field is this
# image's last-corroborated index identity, and that is what compares
# like-for-like against the artifact.
pinned_index_digest="$(node -e '
  const fs = require("fs");
  const [policyPath, imageNamePrefix] = process.argv.slice(1);
  const policy = JSON.parse(fs.readFileSync(policyPath, "utf8"));
  const entry = (policy.containerImages || []).find((e) => e.tag && e.tag.startsWith(imageNamePrefix));
  if (!entry) process.exit(1);
  process.stdout.write(entry.indexDigest || "");
' "$policy_path" "$image_name")" || fail "no containerImages entry in $policy_path starts with $image_name; cannot read its currently pinned index digest"
if [[ ! "$pinned_index_digest" =~ $ORBIT_DIGEST_PATTERN ]]; then
  fail "$policy_path's entry for $image_name does not hold a valid indexDigest: '${pinned_index_digest:-<empty>}'"
fi

axis1="$(axis1_status "$pinned_index_digest" "$trusted_digest")"
tag_moved=false
[[ "$axis1" == "moved" ]] && tag_moved=true

if $tag_moved; then
  log "axis 1: index moved. pinned index $pinned_index_digest, artifact reports $trusted_digest."
else
  log "axis 1: pinned index digest matches the artifact; nothing to re-pin on this axis."
fi

# The reference axis 2 checks: the new one if the tag moved, the existing pin
# otherwise. Either way this is what the resulting Dockerfile would pin.
check_reference="${image_name}@${trusted_digest}"

# --- Axis 2: are the pinned image's own packages behind? ---------------------

if [[ -n "${BASE_IMAGE_PACKAGES_SIMULATION:-}" ]]; then
  simulation="$BASE_IMAGE_PACKAGES_SIMULATION"
else
  if ! simulation="$(
    docker run --rm --entrypoint sh "$check_reference" -c '
      apk update >/dev/null 2>&1 || exit 3
      apk upgrade --simulate 2>&1
    ' 2>&1
  )"; then
    fail "could not query packages inside ${check_reference}; treating that as a failure rather than an all-clear: ${simulation}"
  fi
fi

pending="$(printf '%s\n' "$simulation" | grep -E '^\([0-9]+/[0-9]+\) Upgrading ' || true)"
packages_stale=false
[[ -n "$pending" ]] && packages_stale=true

if $packages_stale; then
  log "axis 2: packages behind inside ${check_reference}:"
  printf '%s\n' "$pending" | while IFS= read -r line; do printf 'repin-base-image:   %s\n' "$line"; done
else
  log "axis 2: packages are current inside ${check_reference}."
fi

# --- Decide --------------------------------------------------------------

if ! $tag_moved && $packages_stale; then
  log "the tag has not moved, so there is nothing to re-pin to. Trigger a base image"
  log "rebuild (ai/orbit-base-image's scripts/rebuild-and-publish.sh) and this will"
  log "find a moved tag on its next scheduled run. See #706. Not opening a merge request."
  exit 0
fi

if ! $tag_moved && ! $packages_stale; then
  log "the pin is current on both axes. Nothing to do."
  exit 0
fi

# --- tag_moved is true from here: corroborate, then propose the re-pin ------

log "corroborating the artifact against the live tag before trusting it..."
manifest_json=""
if [[ -n "${BASE_IMAGE_MANIFEST_SIMULATION:-}" ]]; then
  manifest_json="$BASE_IMAGE_MANIFEST_SIMULATION"
elif ! manifest_json="$(docker buildx imagetools inspect "$pinned_tag" --format '{{json .Manifest}}' 2>/dev/null)"; then
  fail "could not resolve ${pinned_tag} to corroborate the artifact's digest"
fi

# doc.digest is the index's own digest (confirmed against the registry,
# #708: resolving either the tag or the index digest itself back through
# imagetools returns the same top-level "digest"). doc.manifests[] holds
# every child underneath it -- the linux/amd64 platform manifest this repo
# actually pins in the Dockerfile, plus (for this image) an attestation
# manifest. Both are read here: the platform digest is what gets pinned once
# corroboration passes below; the full child list lets classify_corroboration
# tell "the artifact handed us a child digest" apart from "the artifact
# handed us something unrelated".
mapfile -t live_fields < <(printf '%s' "$manifest_json" | node -e '
  let input = "";
  process.stdin.on("data", (c) => (input += c)).on("end", () => {
    const doc = JSON.parse(input);
    const manifests = Array.isArray(doc.manifests) ? doc.manifests : [];
    const platform = manifests.find(
      (m) => m?.platform?.os === "linux" && m?.platform?.architecture === "amd64",
    );
    process.stdout.write([
      doc.mediaType ?? "none",
      doc.digest ?? "none",
      platform?.digest ?? "none",
      manifests.map((m) => m?.digest).filter(Boolean).join(","),
    ].join("\n") + "\n");
  });
')
live_media_type="${live_fields[0]:-none}"
live_index_digest="${live_fields[1]:-none}"
live_platform_digest="${live_fields[2]:-none}"
IFS=',' read -r -a live_children <<<"${live_fields[3]:-}"

# A single image rather than an index (#1483). ai/orbit-base-image publishes
# with a plain `docker push` of one linux/amd64 image, so its tag is one image
# manifest: the artifact's digest, the tag's digest and the pinned digest are
# then all the same value, and there is no index to choose a platform from.
# Corroborate the artifact against that manifest's own digest and pin it.
if is_single_image_media_type "$live_media_type"; then
  if [[ "$live_index_digest" != "$trusted_digest" ]]; then
    fail "the artifact's digest (${trusted_digest}) does not match ${pinned_tag}'s current image digest (${live_index_digest}). Check whether the tag was republished after this run's artifact was read, and whether BASE_IMAGE_PROJECT/BASE_IMAGE_REF/BASE_IMAGE_JOB (currently ${base_image_project}/${base_image_ref}/${base_image_job}) point at the right publish job."
  fi
  live_platform_digest="$live_index_digest"
  log "corroborated: ${pinned_tag} is a single image whose digest (${live_index_digest}) matches the artifact."
else
  if ! is_index_media_type "$live_media_type"; then
    fail "${pinned_tag} resolved to a ${live_media_type} manifest, not a multi-platform index. This image is pinned as an index (.github/supply-chain-policy.json's indexDigest field, platform linux/amd64 chosen from inside it) -- a single-platform manifest here means the tag was published without one. Check ai/orbit-base-image's publish job."
  fi
  if [[ "$live_platform_digest" == "none" ]]; then
    fail "${pinned_tag}'s current index (${live_index_digest}) has no linux/amd64 manifest to pin; .github/supply-chain-policy.json records this image's platform as linux/amd64."
  fi

  corroboration="$(classify_corroboration "$trusted_digest" "$live_index_digest" "${live_children[@]}")"
  case "$corroboration" in
    match)
      log "corroborated: ${pinned_tag}'s current index digest (${live_index_digest}) matches the artifact."
      ;;
    child-platform)
      fail "the artifact's digest (${trusted_digest}) is one of ${pinned_tag}'s own platform-manifest digests inside its current index (${live_index_digest}), not the index digest itself. Whatever wrote published-digest.txt -- ai/orbit-base-image's publish job -- needs to record the index digest, not a platform manifest; re-running this job will not change that."
      ;;
    mismatch)
      fail "the artifact's digest (${trusted_digest}) matches neither ${pinned_tag}'s current index digest (${live_index_digest}) nor any of its platform manifests. Check whether the tag was republished after this run's artifact was read, and whether BASE_IMAGE_PROJECT/BASE_IMAGE_REF/BASE_IMAGE_JOB (currently ${base_image_project}/${base_image_ref}/${base_image_job}) point at the right publish job."
      ;;
  esac
fi

new_reference="${pinned_tag}@${live_platform_digest}"

# --- Edit every location that holds the digest, together ---------------------

# Only the digest changes, and the Dockerfile's FROM lines name the registry
# through a build arg (#1101), so they never contain pinned_reference verbatim.
sed -i "s#${pinned_digest}#${live_platform_digest}#g" "$dockerfile"

today="$(date -u +%Y-%m-%d)"
node -e '
  const fs = require("fs");
  const [policyPath, imageNamePrefix, newReference, newIndexDigest, today] = process.argv.slice(1);
  const policy = JSON.parse(fs.readFileSync(policyPath, "utf8"));
  const entry = (policy.containerImages || []).find((e) => e.tag && e.tag.startsWith(imageNamePrefix));
  if (!entry) {
    console.error(`repin-base-image: no containerImages entry starts with ${imageNamePrefix}`);
    process.exit(1);
  }
  entry.reference = newReference;
  entry.indexDigest = newIndexDigest;
  entry.resolvedOn = today;
  fs.writeFileSync(policyPath, JSON.stringify(policy, null, 2) + "\n", "utf8");
' "$policy_path" "$image_name" "$new_reference" "$trusted_digest" "$today"

log "re-pinned Dockerfile and .github/supply-chain-policy.json to ${new_reference}"

# --- Verify: the freshness gate must pass on the result ----------------------

log "verifying scripts/check-base-image-current.sh now passes..."
if ! bash "$check_script" "$dockerfile"; then
  fail "the re-pinned Dockerfile still fails its own freshness gate; not committing"
fi

if $dry_run; then
  log "--dry-run: stopping before any commit, push or merge-request call. Diff:"
  git -C "$repo_dir" --no-pager diff -- "$dockerfile" "$policy_path" || true
  exit 0
fi

# --- Commit, push, and open or refresh the merge request ---------------------
#
# Unlike the artifact read above, this half genuinely needs a stored
# credential: CI_JOB_TOKEN cannot open a merge request (its Merge Requests
# API access is read-only) and pushing a branch with it needs a separate,
# project-wide "allow CI job tokens to push" setting this script does not
# ask for. BASE_REPIN_TOKEN is scoped to ai/orbit alone, never
# ai/orbit-base-image.

: "${BASE_REPIN_TOKEN:?BASE_REPIN_TOKEN is not set. See the base_image_repin job in .gitlab-ci.yml for the exact grant this needs.}"
: "${CI_PROJECT_ID:?CI_PROJECT_ID is not set; this must run inside a GitLab CI job}"
: "${CI_PROJECT_PATH:?CI_PROJECT_PATH is not set; this must run inside a GitLab CI job}"
: "${CI_SERVER_HOST:?CI_SERVER_HOST is not set; this must run inside a GitLab CI job}"

commit_message="Re-pin the Orbit base image to ${live_platform_digest}

ai/orbit-base-image's ${base_image_job} job (ref ${base_image_ref}) recorded
this image's index digest, ${trusted_digest}, the moment its push succeeded;
${pinned_tag} currently resolves that index to ${live_platform_digest} for
linux/amd64, which is what the Dockerfile pins. scripts/check-base-image-current.sh
passes against it.
$(if $packages_stale; then printf '\nPackages inside the new image were still reported behind at build time; see #706.\n'; fi)
Opened automatically by the base_image_repin schedule (#708). Nothing here
merges itself.
"

git -C "$repo_dir" config user.email "base-image-repin@example.invalid"
git -C "$repo_dir" config user.name "base-image-repin"
git -C "$repo_dir" checkout -B "$branch_name"
git -C "$repo_dir" add -- "$dockerfile" "$policy_path"
git -C "$repo_dir" commit -m "$commit_message"

# The token never goes in the push URL: `https://oauth2:$TOKEN@host/...` as an
# argument to `git push` would sit in this process's argv for the life of the
# push, readable by anything else on the shared runner via a process listing,
# and would be echoed verbatim if xtrace were ever on. A mode-600
# credential-store file plays the same role for git that the header files
# above and below play for curl: git reads the secret from a file, and the
# command it execs never contains it. `-c credential.helper=` first clears
# any helper already configured (the same defensive shape as the push pattern
# in the github-credentials skill) so only the one named here is consulted.
# Defensive, and NOT the cause of #1081 -- recording that plainly because the
# commit that added this said it was, and was wrong.
#
# The theory was that GitLab Runner leaves its own CI_JOB_TOKEN in this
# checkout's git config as an `http.<url>.extraheader` AUTHORIZATION line,
# which git would send in place of the credential below. It would have
# explained the 403 exactly. It is not what happens here: on the first run
# after this landed (pipeline 1470) the loop found no such key, logged
# nothing, and the push was refused identically.
#
# Kept because clearing an inherited credential before an authenticated push
# is right whether or not one is present, and because its absence is now
# itself evidence: if this line ever does appear in a log, the config did
# carry one. The key names are logged; the values never are.
while IFS= read -r extraheader_key; do
  [[ -n "$extraheader_key" ]] || continue
  log "clearing an inherited git auth header before the push: ${extraheader_key}"
  git -C "$repo_dir" config --unset-all "$extraheader_key"
done < <(git -C "$repo_dir" config --name-only --get-regexp '^http\..*\.extraheader$' || true)

# Which identity is this token, actually? (#1081)
#
# Two owner rotations and two wrong diagnoses have gone into a 403 that says
# only "you are not allowed", without saying who "you" is. The push cannot be
# made to name its identity, but the API can: this asks the token who it is
# and logs the answer before the push that will be refused.
#
# A username is not a secret; the token stays in a mode-600 header file and
# never reaches argv. If this prints an identity that is not the base-repin
# bot, the stored value is wrong. If it prints the right one, the value is
# right and the refusal is about what that identity may do, not who it is --
# and the next question is the token's scopes, since `api` alone does not
# necessarily carry git push.
# Skipped when CI_API_V4_URL is unset, which is the case in this script's own
# tests: they drive the commit-and-push half against a local bare repo with no
# GitLab behind it. A diagnostic must never be able to fail the thing it is
# diagnosing, so every step here is non-fatal.
if [[ -n "${CI_API_V4_URL:-}" ]]; then
  identity_header="$(new_secret_file)"
  printf 'PRIVATE-TOKEN: %s\n' "$BASE_REPIN_TOKEN" > "$identity_header"
  identity="$(
    curl --silent --max-time 30 --header @"$identity_header" \
      "${CI_API_V4_URL%/}/user" 2>/dev/null |
      node -e 'let i="";process.stdin.on("data",c=>i+=c).on("end",()=>{try{const u=JSON.parse(i);process.stdout.write(`${u.username ?? "?"} (id ${u.id ?? "?"})`)}catch{process.stdout.write("unreadable -- the API refused this token")}})' 2>/dev/null || true
  )"
  log "the push credential authenticates as: ${identity:-unreadable}"
fi

credential_file="$(new_secret_file)"
printf 'https://oauth2:%s@%s\n' "$BASE_REPIN_TOKEN" "$CI_SERVER_HOST" > "$credential_file"
push_url="${BASE_REPIN_PUSH_URL:-https://${CI_SERVER_HOST}/${CI_PROJECT_PATH}.git}"

# The push, from a scratch repository rather than the runner's checkout
# (#1081, 2026-09-23). Pipeline 1527 showed the stored token is the right
# identity (the probe above named the base-repin bot, a Developer) and the
# push was still refused with the wording GitLab uses for a *job token*,
# which may read this project but never write it. Nothing in the checkout's
# config explained it (no extraheader key, no helper), so the checkout is
# not trusted for the push at all: the commit is fetched into a fresh
# `git init` with no config of its own, no global or system gitconfig, and a
# HOME nothing else has written to. The only credential that can reach this
# push is the store file above.
#
# `push_trace` records the HTTP exchange so a refusal can finally say what
# was sent. Git redacts every Authorization value in that trace by default
# (GIT_TRACE_REDACT) and the printout below keeps only status lines and
# header names, never values; each line is scrubbed again before printing.
push_repo="$(mktemp -d)"
push_home="$(mktemp -d)"
_scratch_dirs+=("$push_repo" "$push_home")
git init -q "$push_repo"
# The checkout is a shallow clone (GIT_DEPTH), and a push out of one is a
# "shallow update" the receiving side refuses by default -- pipeline 1553.
# Allowing it makes the scratch repository shallow at the same boundary,
# which the onward push does not mind: GitLab already holds that history.
git -C "$push_repo" config receive.shallowUpdate true
# Pushed from the checkout into the scratch repository, not fetched out of
# it: a fetch runs upload-pack inside "$repo_dir/.git", and git's ownership
# check matches that path against the `safe.directory` the pipeline sets
# for "$repo_dir" alone, so it refused with "dubious ownership" on
# pipeline 1547. A push runs receive-pack in the scratch repository, which
# this job created and owns.
git -C "$repo_dir" push -q "$push_repo" "refs/heads/${branch_name}:refs/heads/${branch_name}"
push_trace="$(new_secret_file)"
push_status=0
GIT_TRACE_CURL="$push_trace" GIT_TRACE_CURL_NO_DATA=1 GIT_TRACE_REDACT=1 \
GIT_TERMINAL_PROMPT=0 HOME="$push_home" GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null \
git -C "$push_repo" \
  -c credential.helper= \
  -c "credential.helper=store --file=${credential_file}" \
  push --force "$push_url" "refs/heads/${branch_name}:refs/heads/${branch_name}" || push_status=$?
if [[ "$push_status" -ne 0 ]]; then
  log "push refused (exit ${push_status}); the HTTP exchange, status lines and header names only:"
  grep -E 'Send header: (POST|GET|Authorization)|Recv header: HTTP/' "$push_trace" |
    sed -E 's/^[^=<]*//; s/(Authorization:).*/\1 [value withheld]/; s/[?].*//; s/^/repin-base-image:   /'
  exit "$push_status"
fi

if [[ -n "${BASE_REPIN_STOP_AFTER_PUSH:-}" ]]; then
  log "BASE_REPIN_STOP_AFTER_PUSH set: stopping after the push (testing seam); not checking for or opening a merge request."
  exit 0
fi

header_file="$(new_secret_file)"
body_file="$(new_secret_file)"
printf 'PRIVATE-TOKEN: %s\n' "$BASE_REPIN_TOKEN" > "$header_file"
api_call() { curl --silent --show-error --fail --max-time 60 --header @"$header_file" "$@"; }
api="${CI_API_V4_URL%/}/projects/${CI_PROJECT_ID}"

json_field() {
  node -e 'let input = ""; process.stdin.on("data", (chunk) => { input += chunk; }).on("end", () => { const value = new Function("input", process.argv[2])(input); process.stdout.write(String(value ?? "")); });' -- "$1" "$2"
}

# "<iid> current" when the open merge request's title and description both name
# this digest, "<iid> stale" when either does not, empty when none is open.
existing="$(
  api_call -G --data-urlencode "state=opened" --data-urlencode "source_branch=${branch_name}" "${api}/merge_requests" |
    json_field "$live_platform_digest" 'const [first] = JSON.parse(input); if (!first) return ""; const names = (text) => String(text ?? "").includes(process.argv[1]); return `${first.iid} ${names(first.title) && names(first.description) ? "current" : "stale"}`;'
)"
existing_iid="${existing%% *}"

if [[ "$existing" == *" current" ]]; then
  log "merge request !${existing_iid} is already open from ${branch_name} and names this digest; the push above updated it."
  exit 0
fi

merge_request_title="Re-pin the Orbit base image to ${live_platform_digest}"
{
  printf 'Reported by the weekly `base_image_repin` GitLab job.\n'
  printf 'Run: %s\n\n' "${CI_PIPELINE_URL:-<unknown>}"
  printf 'Re-pins the Orbit base image from `%s` to `%s` (linux/amd64), the\n' "$pinned_digest" "$live_platform_digest"
  printf 'platform manifest inside index `%s`, sourced from\n' "$trusted_digest"
  printf 'ai/orbit-base-image'"'"'s own %s job artifact rather than an independently\n' "$base_image_job"
  printf 'resolved tag.\n\n'
  if $packages_stale; then
    printf 'Packages inside the new image were still reported behind at build time (see #706):\n\n'
    printf '%s\n\n' "$pending"
  fi
  printf '`scripts/check-base-image-current.sh` passes on this branch.\n\n'
  printf 'Nothing here merges itself. The normal required checks still gate this merge request.\n\n'
  printf 'Cut: risk -- a base image re-pin is a dependency change and belongs on its own.\n'
} > "$body_file"

# An open merge request that names an older digest would tell its reader to
# approve an image the diff no longer pins (#2144).
if [[ -n "$existing_iid" ]]; then
  api_call -X PUT \
    --data-urlencode "title=${merge_request_title}" \
    --data-urlencode "description@${body_file}" \
    "${api}/merge_requests/${existing_iid}" > /dev/null
  log "merge request !${existing_iid} is already open from ${branch_name}; its title and description now name this digest."
  exit 0
fi

created_iid="$(
  api_call -X POST \
    --data-urlencode "source_branch=${branch_name}" \
    --data-urlencode "target_branch=${target_branch}" \
    --data-urlencode "title=${merge_request_title}" \
    --data-urlencode "description@${body_file}" \
    --data-urlencode "labels=security,dependencies" \
    --data-urlencode "remove_source_branch=true" \
    "${api}/merge_requests" |
    json_field '' 'return JSON.parse(input).iid ?? "";'
)"
[[ -n "$created_iid" ]] || fail "merge request creation did not return an iid"
log "opened merge request !${created_iid}"
