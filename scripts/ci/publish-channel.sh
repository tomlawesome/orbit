#!/usr/bin/env bash
#
# Publication, split from validation (#661, implementing the #573 ruling):
# gives an already-validated digest its consumer-visible channel tag
# (`preview`, or `hotfix-*`), and nothing else. It consumes the validation
# evidence -- it can never produce it: the signing key lives in a protected
# environment this job does not declare, so a publishing job that wanted to
# mint its own permission has nothing to mint it with.
#
# Before tagging it refuses, via the shared verifier
# (scripts/ci/verify-validation-evidence.sh), on evidence that is mismatched,
# missing, ambiguous or expired -- and then re-runs the cheap identity and
# policy checks against the pulled digest rather than trusting the
# attestation alone (#573 ruling 24, belt and braces). The expensive checks
# -- the scan, the acceptance suite -- are deliberately not re-run: saving
# them on a re-publish is the point of the split, and their freshness is what
# the seven-day evidence expiry bounds.
#
# One exception (#2066): the preview push that merged a tested `hotfix/*` branch
# has no evidence file, because the skipped record_image made none. The digest is
# then the one `sha-<second parent>` names, for a merge commit whose tree equals
# that parent's, and the verifier judges the parent against the image's own
# source-branch label. The verifier is unchanged and nothing is signed here; the tested
# commit's own signed manifest is fetched by commit (CI_JOB_TOKEN) and verified,
# and its image.digest must equal the digest being tagged.
#
# The tag is created registry-side with `docker buildx imagetools create`: no
# bytes move, so the digest cannot change between validation and publication.
# Retrying this job alone re-publishes a validated digest without re-running
# validation.
#
# Called by the publish_channel job in .gitlab-ci.yml; kept as its own script
# so the refusal paths can be unit tested against stub docker and a stub
# verifier (scripts/publish-channel.test.mjs).
#
# Usage:
#   scripts/ci/publish-channel.sh
#
# Inputs (environment):
#   CI_REGISTRY_IMAGE     The project's registry repository.
#   CI_COMMIT_SHA         }  from the predefined GitLab job environment;
#   CI_COMMIT_BRANCH      }  the commit and branch this publication is for
#   CI_COMMIT_REF_NAME    }
#   ORBIT_EVIDENCE_FILE   Optional; the transport record written by
#                         record_image, default
#                         .orbit-supply-chain/gitlab-tested-image.json. Used
#                         only to discover which digest to verify -- trust
#                         comes from the attestation, not this file.
#   ORBIT_VERIFY_SCRIPT   Optional; the verifier to run, overridable only so
#                         tests can stub it. Real use always takes
#                         scripts/ci/verify-validation-evidence.sh.
#   ORBIT_RELEASE_MANIFEST_FILE  Optional; the signed manifest record_image
#                         wrote (ADR-0031 #1), default
#                         .orbit-supply-chain/orbit-release-manifest.json.
#                         Its signature is expected alongside it as
#                         "<file>.sig" (sign_evidence's artifact).
#   ORBIT_VERIFY_MANIFEST_SCRIPT  Optional; the manifest verifier to run,
#                         overridable only so tests can stub it. Real use
#                         always takes scripts/ci/verify-release-manifest.sh.
#   ORBIT_SUPPLY_CHAIN_POLICY  Optional; the policy to validate, overridable
#                         only so tests can give it one that cannot expire
#                         (#1828). Real use always takes
#                         .github/supply-chain-policy.json.
#   ORBIT_PUBLISH_REHEARSAL  Optional; "true", exactly, only in the publish
#                         rehearsal (#1231, scripts/ci/publish-rehearsal.sh),
#                         which runs this script unchanged against a
#                         disposable registry on the job's own loopback
#                         address. Any other value is no flag. The two halves
#                         are kept apart by refusals, made before anything is
#                         read from a registry: with the flag, a push pipeline
#                         is refused, and so is a CI_REGISTRY_IMAGE that is
#                         not 127.0.0.1:<port>/... or localhost:<port>/...;
#                         without it, a loopback CI_REGISTRY_IMAGE is refused.
#                         Which public key the verifiers trust follows from
#                         the same flag (scripts/ci/lib-trusted-key.sh).
#   CI_PIPELINE_SOURCE    From the predefined GitLab job environment; read
#                         for the rehearsal's push refusal, and by
#                         lib-trusted-key.sh, which trusts a rehearsal's key
#                         only in a merge request pipeline.
#
# The caller must already be logged in to the registry; this script only ever
# reads image content and creates tags, never pushes bytes.
set -Eeuo pipefail

repo_root="$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)"
cd "${repo_root}"
# shellcheck source=scripts/release-metadata-patterns.sh
source "${repo_root}/scripts/release-metadata-patterns.sh"
# shellcheck source=scripts/ci/lib-digest.sh
source "${repo_root}/scripts/ci/lib-digest.sh"

fail() { printf 'publish-channel: %s\n' "$1" >&2; exit 1; }

: "${CI_REGISTRY_IMAGE:?CI_REGISTRY_IMAGE is not set; this script must run inside a GitLab CI job}"
: "${CI_COMMIT_SHA:?CI_COMMIT_SHA is not set; this script must run inside a GitLab CI job}"
: "${CI_COMMIT_BRANCH:?CI_COMMIT_BRANCH is not set; publication runs only on branch pipelines}"

[[ "$CI_COMMIT_SHA" =~ ^[0-9a-f]{40}$ ]] || fail "CI_COMMIT_SHA is not an exact commit SHA: ${CI_COMMIT_SHA}"

# The publish rehearsal (#1231) and a real publication, kept apart before
# anything is read from a registry. A rehearsal publishes only to a loopback
# registry, which exists only inside the rehearsal job, and never in a push
# pipeline, the only kind that publishes for real. A real publication never
# goes to a loopback registry. The rehearsal pattern is anchored on the whole
# host and a port, so a lookalike host (127.0.0.1.evil.example) or a loopback
# address further down the path is not loopback; the refusal without the flag
# is wider on purpose, catching any loopback-looking host.
rehearsal_registry_pattern='^(127\.0\.0\.1|localhost):[0-9]+/'
loopback_looking_pattern='^(localhost|127\.[0-9]+\.[0-9]+\.[0-9]+|\[::1\])(:[0-9]+)?/'
if [[ "${ORBIT_PUBLISH_REHEARSAL:-}" == "true" ]]; then
  [[ "${CI_PIPELINE_SOURCE:-}" != "push" ]] ||
    fail 'a publish rehearsal (ORBIT_PUBLISH_REHEARSAL=true) never runs in a push pipeline: a push is where real publication happens (docs/releasing.md)'
  [[ "$CI_REGISTRY_IMAGE" =~ $rehearsal_registry_pattern ]] ||
    fail "a publish rehearsal (ORBIT_PUBLISH_REHEARSAL=true) publishes only to a loopback registry (127.0.0.1:<port>/... or localhost:<port>/...); CI_REGISTRY_IMAGE is ${CI_REGISTRY_IMAGE}"
elif [[ "$CI_REGISTRY_IMAGE" =~ $loopback_looking_pattern ]]; then
  fail "CI_REGISTRY_IMAGE ${CI_REGISTRY_IMAGE} is a loopback registry, which only a publish rehearsal (ORBIT_PUBLISH_REHEARSAL=true) may use; a real publication goes to the project registry"
fi

# The mapping itself lives in scripts/ci/channel-name.sh, shared with
# write-release-manifest.sh's "channel" field (ADR-0031 #1) so it cannot fork
# into two copies; this script only supplies its own wording for a branch the
# mapping refuses.
channel_tag="$(bash "${repo_root}/scripts/ci/channel-name.sh" "$CI_COMMIT_BRANCH" 2> /dev/null)" ||
  fail "branch ${CI_COMMIT_BRANCH} is not a publishing branch; only preview and hotfix/* take a channel tag"

evidence_file="${ORBIT_EVIDENCE_FILE:-.orbit-supply-chain/gitlab-tested-image.json}"

# The commit whose image is published and the ref its evidence was signed for.
# Normally HEAD, on the branch being pushed.
tested_commit="$CI_COMMIT_SHA"
verify_ref="${CI_COMMIT_REF_NAME:-$CI_COMMIT_BRANCH}"
from_second_parent=false
pulled=false

# A registry tag's digest, or nothing when the tag does not exist.
resolve_digest() {
  docker buildx imagetools inspect "$1" 2> /dev/null |
    first_inspect_digest "$ORBIT_DIGEST_AWK_PATTERN" || true
}

if [[ -f "$evidence_file" ]]; then
  # Discovery only: which digest to put in front of the verifier. Everything
  # this JSON claims is re-established cryptographically or re-measured below.
  digest="$(node -e '
    const doc = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
    process.stdout.write(typeof doc.imageDigest === "string" ? doc.imageDigest : "");
  ' -- "$evidence_file")"
  [[ "$digest" =~ $ORBIT_DIGEST_PATTERN ]] ||
    fail "the evidence file names no immutable manifest digest (got ${digest:-<nothing>})"
else
  # No evidence file: record_image did not run for this commit. That is right
  # only for the push that merged a tested `hotfix/*` branch into `preview`
  # (#2066, the #1640 pattern of scripts/ci/promote-stable.sh): GitLab built no
  # image for the merge commit, but its second parent has one and the same
  # tree. Then the tested commit is that parent, the digest is the one
  # `sha-<parent>` names, and the verifier below judges that parent. Anything
  # else is the refusal it always was.
  no_evidence="no evidence file at ${evidence_file}; record_image writes it as an artifact, and publication has nothing to publish without it"
  [[ -z "$(resolve_digest "${CI_REGISTRY_IMAGE}:sha-${CI_COMMIT_SHA}")" ]] ||
    fail "$no_evidence (${CI_REGISTRY_IMAGE}:sha-${CI_COMMIT_SHA} exists, so the job that should have kept its evidence did not)"
  parents_line="$(git rev-list --parents -n 1 "$CI_COMMIT_SHA" 2> /dev/null)" || parents_line=""
  read -r -a head_line <<< "$parents_line"
  [[ "${#head_line[@]}" -eq 3 ]] ||
    fail "${no_evidence}; and ${CI_REGISTRY_IMAGE}:sha-${CI_COMMIT_SHA} has no image, so there is nothing to publish (HEAD is not a two-parent merge commit)"
  second_parent="${head_line[2]}"
  digest="$(resolve_digest "${CI_REGISTRY_IMAGE}:sha-${second_parent}")"
  [[ -n "$digest" ]] ||
    fail "${no_evidence}; neither ${CI_REGISTRY_IMAGE}:sha-${CI_COMMIT_SHA} nor ${CI_REGISTRY_IMAGE}:sha-${second_parent} (its second parent) has an image"
  git diff --quiet "${second_parent}^{tree}" "${CI_COMMIT_SHA}^{tree}" ||
    fail "${CI_COMMIT_SHA} is a merge commit but its tree differs from the tree of its second parent ${second_parent:0:7}, so that parent's image is not what was merged"
  [[ "$digest" =~ $ORBIT_DIGEST_PATTERN ]] ||
    fail "sha-${second_parent} resolves to no immutable manifest digest (got ${digest})"
  tested_commit="$second_parent"
  from_second_parent=true
fi

pinned="${CI_REGISTRY_IMAGE}@${digest}"

# The merged branch's name is the image's own source-branch label: the verifier
# checks the evidence was signed for exactly that ref. Only a hotfix branch is
# ever promoted this way.
if [[ "$from_second_parent" == "true" ]]; then
  docker pull "$pinned" > /dev/null
  pulled=true
  verify_ref="$(docker image inspect --format '{{ index .Config.Labels "io.github.tomlawesome.orbit.source-branch" }}' "$pinned")"
  [[ "$verify_ref" == hotfix/* ]] ||
    fail "the image of ${tested_commit:0:7} was built from '${verify_ref:-<none>}', not a hotfix/* branch; only a merged hotfix is published without a build of its own"
fi

# The four refusals -- mismatch, missing, ambiguous, expired -- live in the
# shared verifier, nowhere else. Its message and exit code pass through
# untouched.
ORBIT_IMAGE="$CI_REGISTRY_IMAGE" \
ORBIT_DIGEST="$digest" \
ORBIT_COMMIT="$tested_commit" \
ORBIT_REF="$verify_ref" \
  bash "${ORBIT_VERIFY_SCRIPT:-${repo_root}/scripts/ci/verify-validation-evidence.sh}"

# --- The cheap checks, re-run against the digest itself (#573 ruling 24) ---

[[ "$pulled" == "true" ]] || docker pull "$pinned" > /dev/null

revision="$(docker image inspect --format '{{ index .Config.Labels "org.opencontainers.image.revision" }}' "$pinned")"
version="$(docker image inspect --format '{{ index .Config.Labels "org.opencontainers.image.version" }}' "$pinned")"
release_stage="$(docker image inspect --format '{{ index .Config.Labels "io.github.tomlawesome.orbit.release-stage" }}' "$pinned")"
embedded_version="$(docker run --rm --entrypoint cat "$pinned" /opt/orbit/VERSION)"
embedded_revision="$(docker run --rm --entrypoint cat "$pinned" /opt/orbit/REVISION)"
embedded_channel="$(docker run --rm --entrypoint cat "$pinned" /opt/orbit/CHANNEL)"
reported_version="$(docker run --rm "$pinned" --version)"

[[ "$revision" == "$tested_commit" ]] ||
  fail "the image's revision label (${revision:-<none>}) is not the commit being published (${tested_commit})"
[[ "$embedded_version" == "$version" && "$reported_version" == "Orbit ${version}" ]] ||
  fail 'embedded and reported versions do not match the image version label'
[[ "$embedded_revision" == "$revision" ]] ||
  fail 'embedded revision does not match the image revision label'
[[ "$embedded_channel" == "$release_stage" ]] ||
  fail 'embedded channel does not match the image release-stage label'

node scripts/supply-chain-policy.mjs validate --policy "${ORBIT_SUPPLY_CHAIN_POLICY:-.github/supply-chain-policy.json}"

# ADR-0031 #4/#5: the release manifest's signature, verified both with cosign
# and with openssl (scripts/ci/verify-release-manifest.sh) before this job
# gives the digest its consumer-visible name -- the same "before it creates
# the channel tag" placement the ADR specifies. Both checks must pass; either
# one failing refuses publication the same way a failing cheap check above
# does.
manifest_file="${ORBIT_RELEASE_MANIFEST_FILE:-.orbit-supply-chain/orbit-release-manifest.json}"
manifest_sig=""
fetched_dir=""
if [[ "$from_second_parent" == "true" ]]; then
  # The merge commit has no manifest of its own (#2066); the tested commit's
  # record_image signed one, which is fetched by commit (its branch is gone)
  # with the job token alone, from a mode-600 header file, never on argv.
  : "${CI_JOB_TOKEN:?CI_JOB_TOKEN is not set; this script must run inside a GitLab CI job}"
  : "${CI_API_V4_URL:?CI_API_V4_URL is not set; this script must run inside a GitLab CI job}"
  : "${CI_PROJECT_ID:?CI_PROJECT_ID is not set; this script must run inside a GitLab CI job}"
  fetched_dir="$(umask 077 && mktemp -d "${TMPDIR:-/tmp}/publish-channel-manifest.XXXXXX")" ||
    fail "could not create a folder for the tested commit's manifest"
  trap 'rm -rf -- "$fetched_dir"' EXIT
  (umask 077 && printf 'JOB-TOKEN: %s\n' "$CI_JOB_TOKEN" > "${fetched_dir}/header") ||
    fail "could not write the token header file"
  bash "${repo_root}/scripts/ci/fetch-tested-manifest.sh" "$tested_commit" "$fetched_dir" "${fetched_dir}/header" "$digest" ||
    fail "the signed release manifest of the tested commit ${tested_commit} could not be fetched, so it is not published"
  manifest_file="${fetched_dir}/orbit-release-manifest.json"
  manifest_sig="${manifest_file}.sig"
fi
bash "${ORBIT_VERIFY_MANIFEST_SCRIPT:-${repo_root}/scripts/ci/verify-release-manifest.sh}" \
  "$manifest_file" ${manifest_sig:+"$manifest_sig"}
if [[ "$from_second_parent" == "true" ]]; then
  # The manifest must describe exactly the image being tagged.
  manifest_digest="$(node -e '
    try {
      const doc = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
      process.stdout.write(typeof doc.image?.digest === "string" ? doc.image.digest : "");
    } catch {}
  ' -- "$manifest_file")"
  [[ "$manifest_digest" == "$digest" ]] ||
    fail "the tested commit's signed release manifest has image.digest '${manifest_digest:-<none>}', not the digest being tagged (${digest})"
fi

# --- Publication: the tag is the only thing this script creates ------------

channel_reference="${CI_REGISTRY_IMAGE}:${channel_tag}"

# --prefer-index=false copies the validated manifest as it is. By default buildx
# wraps a single-manifest source in a new OCI index, which has a new digest, so
# the tag would land on something nobody validated or signed (#1179). The check
# below still refuses if the tag ever resolves anywhere else, but by then the
# tag has already moved; the flag is what stops it moving.
docker buildx imagetools create --prefer-index=false --tag "$channel_reference" "$pinned"

# Post-publication re-check: the tag must resolve to the exact digest that
# was verified, or something moved underneath this job. Same awk shape as
# scripts/ci/promote-stable.sh, for the same mawk and SIGPIPE reasons.
resolved="$(
  docker buildx imagetools inspect "$channel_reference" 2> /dev/null |
    first_inspect_digest "$ORBIT_DIGEST_AWK_PATTERN"
)"
[[ "$resolved" == "$digest" ]] ||
  fail "${channel_reference} did not retain the validated digest (resolves to ${resolved:-<nothing>}, expected ${digest})"

printf 'publish-channel: published %s as %s\n' "$digest" "$channel_reference"
