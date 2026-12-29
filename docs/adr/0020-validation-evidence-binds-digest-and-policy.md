# ADR-0020: Validation evidence is a cosign attestation binding digest and policy version; publication only consumes it

**Status:** Accepted (ratified by the owner, 2026-09-08). §4–§5 and the
owner setup were corrected the same day: the ratified text fenced the key
with protected environments, which are an EE feature this GitLab CE instance
(19.3.1, verified 2026-09-08) does not have — the fence as ratified would have
parsed and enforced nothing. (Wording corrected 2026-10-28: CE does scope a
variable to an environment, verified on 19.5.1; what it lacks is the
protection that stops a branch declaring the environment itself.)
The correction — the dedicated signing runner below — was ratified by the
owner on 2026-09-08, after the original ratification and on the same day.
**Date:** 2026-09-08
**Relates to:** issue #661 (whose thread carries the full specification this
records the durable part of), the #573 ruling it implements, #877 (stable
promotion adopting the same verifier), #801 (the GitLab move that made the
question concrete)

## Context

The #573 ruling: validation and publication are separate jobs. Validation
binds its evidence to the image's immutable content identity (the digest) and
to the policy version that judged it; publication consumes that evidence,
re-runs the cheap checks, and refuses on mismatch, absence, ambiguity, or
evidence older than seven days. After the GitLab move (#801), the proven
four-point fail-closed exemplar (`promote-container.yml`) was gone and
`publish_gitlab` both judged the image and shipped it, with only unsigned
JSON (`gitlab-tested-image.json`) as evidence — integrity resting on GitLab
API auth, exactly the "relies on nobody editing the job" property #573
rejected.

## Decision

1. **The evidence is a cosign key-based attestation**, predicate type
   `https://tomlawson.io/attestations/orbit-validation/v1`, minted by
   `scripts/ci/attest-tested-image.sh` the moment the pushed digest exists,
   pushed to `registry.tomlawson.io` beside the image. Predicate:
   `{commit, ref, pipelineId, pipelineUrl, imageDigest, policyVersion,
   recordedAt}`. The `sbomSha256` field added on 2026-11-12 (#1824) was
   removed by 43a (#1848): the SBOM is now attested itself; see the
   amendment below.
   Signed with a long-lived owner-held key pair; the public key
   is committed as `cosign.pub` at the repository root. `gitlab-tested-image.json`
   remains as transport and discovery, never trust.
   Rejected: keyless Sigstore (the public trust root will not accept a
   self-hosted CE OIDC issuer), private Fulcio/Rekor (disproportionate),
   unsigned JSON as trust (see above), GitLab Runner artifact metadata
   (ephemeral per-build key, verifier learns nothing).

2. **The policy version** is `scripts/ci/policy-version.sh`: SHA-256 over the
   sorted per-file SHA-256s of the explicit policy file list. Minted into the
   predicate at validation; every verifier recomputes it from its own
   checkout and refuses on drift, so a digest validated under older rules
   cannot ship under newer ones.

3. **One shared verifier**, `scripts/ci/verify-validation-evidence.sh`, runs
   at every hop that gives a validated digest a consumer-visible name, and
   refuses with a distinct message and exit code per ground: mismatch (10),
   missing (11), ambiguous (12), expired/future (13). Identical claims
   differing only in `recordedAt` are one item of evidence (a retried
   attesting job), newest governing the seven-day expiry; any disagreement on
   `(imageDigest, commit, ref, pipelineId, policyVersion)` is ambiguity
   nobody downstream may resolve. No caller re-implements any of this — that
   drift is what #877 exists to prevent.

4. **The split on GitLab:** `record_image` (was `publish_gitlab`) pushes
   only the immutable anchor `sha-<commit>` and records it; `sign_evidence`
   attests it; the new `publish_channel` verifies, re-runs the cheap identity and policy checks
   against the pulled digest (#573 ruling 24, belt and braces — the scan and
   acceptance suite deliberately excluded; their freshness is what the expiry
   bounds), then creates the channel tag registry-side
   (`docker buildx imagetools create` — no bytes move). Retrying
   `publish_channel` alone re-publishes without re-validating.
   "Digest-only, no tag" from the ruling is realised as "no *channel* tag":
   GitLab's registry garbage collection deletes untagged manifests, so a
   literally untagged validated image could be destroyed inside its own
   evidence window by routine disk maintenance (#832 makes that likely). The
   anchor tag is only ever consumed through digest comparison.

5. **The key is unreachable from publication — fenced by a dedicated
   runner, not by GitLab configuration.** The key pair and its password
   exist only as files on the CI host, mounted read-only into jobs of a
   second project runner tagged `orbit-signing`: protected (it refuses jobs
   from unprotected refs — a CE-enforced boundary), locked to this project,
   and used by exactly one job, `sign_evidence`, whose surface is the pinned
   cosign binary and this repository's scripts — not the image build or the
   test suites. Publishers hold only `cosign.pub`.
   Why not CI/CD variables, as first ratified: this instance is GitLab CE,
   which has no protected environments (EE;
   `projects/49/protected_environments` returns 404). CE does scope a
   variable to an environment, but any branch can declare that environment
   in its own `.gitlab-ci.yml` and receive the variable, so the fence would
   have been silently absent while appearing present; and a
   project-level variable is readable by every job in every protected-branch
   pipeline, handing the key to the whole acceptance suite's dependency
   tree — a wider exposure than the theatre criterion 6 forbids. Keeping the
   key out of GitLab's variable store entirely is the strongest fence CE
   offers without new infrastructure.
   What review must still stop: a protected-branch `.gitlab-ci.yml` edit
   moving the `orbit-signing` tag to another job. That is the same
   review-plus-settings boundary the first text accepted for environment
   edits; the shape tests
   (`scripts/validation-evidence-split.test.mjs`) make such an edit loud.
   Rejected for this correction: a separate signing project triggered
   cross-project (a real CE project boundary, but it needs its own repository
   of verification logic, cross-project tokens and a registry-write
   credential held outside this project — disproportionate for this
   instance, the same judgement made on private Fulcio/Rekor above); plain
   project-level variables (the silent exposure just described); public
   Sigstore keyless (already rejected above, and a self-hosted CE issuer
   cannot join the public trust root). Revisit if the instance ever gains
   protected environments or another project must share this trust model.
   The `ci-read-tokens` environment added for the v0.3.2 audit scopes three
   read-only tokens, not the key: it narrows which jobs see them and is
   not a fence, for the reason above. The same holds for the
   `github-handoff` environment (#1824, checked on 19.5.3, 2026-11-12):
   `GITHUB_HANDOFF_TOKEN` is protected and scoped to it, so only
   `handoff_to_github` on a protected ref receives it, but a reviewed change
   to `.gitlab-ci.yml` that declared it elsewhere would hand the token on.
   The token can only write to the handoff repository (ADR-0031), so that
   reach is accepted; the signing key is not.

6. **cosign is pinned** (version + SHA-256) in one place,
   `scripts/ci/ensure-cosign.sh`, used by attestor and verifiers alike.
   Amended 2026-10-10 (#1368): the attestor no longer downloads it. It runs
   on `$ORBIT_SIGNING_IMAGE`, which bakes in the same version and SHA-256
   (ai/orbit-base-image `Dockerfile.signing`), and `ensure-cosign.sh`
   refuses to sign with any other version. So the pin is still decided here,
   but a bump means rebuilding and re-pinning that image too.

### Amendment (2026-11-16, #1848, D-S6 43a: the SBOM is attested itself)

Owner decisions 43a and 45a (#1848). `sign_evidence` attests the image's
SBOM, `image.spdx.json`, as a second cosign attestation over the same digest
(`cosign attest --type spdxjson`), with the same key and flags as the
validation record, which no longer carries `sbomSha256`. The SBOM travels to
GitHub inside the saved image layout (`cosign save` keeps every attestation
as an OCI referrer, checked on the pinned 3.1.4), so `handoff_to_github`
checks it is there and no longer hands the file over separately.

The shared verifier gains one optional output, `ORBIT_SBOM_OUT`. Only when
it is set does it verify the spdxjson attestations too and write the chosen
SPDX document there, for publishing; on any refusal it writes nothing.
Countersign and stable promotion leave it unset and are unchanged. Validation
records of other predicate types in cosign's output are ignored and counted;
the ambiguity and mismatch checks run on the matching ones.

**Newest-SBOM rule.** A retried `sign_evidence` leaves several SBOM
attestations, and with no transparency log there is no trusted signing time,
so the verifier orders them by the signed SPDX `creationInfo.created`, which
must be an RFC 3339 date-time, compared as an instant. The newest wins.
Identical documents at that instant are one; different documents at it are
refused as ambiguous, naming both sha256 digests; a missing or unparseable
`created` on any of them, or no SBOM attestation, is refused as missing.
Rejected: having the validation record carry the SBOM's digest (the field
43a removes).

**Addendum (inline review).** An SBOM attestation whose in-toto subject is
another digest is refused with exit 10, naming both digests. A cosign SBOM
output over 64 MiB is refused unread (exit 11), and echoed cosign stderr is
cut to 4096 bytes. The logged SBOM sha256 is of the written file, the
re-serialised SPDX document, so it matches `sha256sum` of `ORBIT_SBOM_OUT`,
not GitLab's `image.spdx.json`. `publish-from-gitlab.yml` copies the SBOM
attestations to GHCR with the validation ones and its GHCR check sets
`ORBIT_SBOM_OUT`, so GHCR readers keep a GitLab-key binding of the SBOM.
Digests attested before 43a have no SBOM attestation, so GitHub refuses to
publish them; re-validate them on GitLab.

### Amendment (2026-12-09, #2066)

A hotfix may pass through `preview` without a build of its own. When the
`preview` push merges a `hotfix/*` tip whose tree is identical to HEAD's, the
GitLab `preview` tag may be moved to that tip's image, under the unchanged
verifier: it is asked about the tip (`ORBIT_COMMIT` is the tip, `ORBIT_REF` the
image's source-branch label), so the evidence's digest, policy-version and
seven-day checks all apply. No new evidence is minted and no `sha-<merge
commit>` tag is made; the merge commit is never itself validated, and the
tree-identity check is what lets the tip's evidence stand for it. The verifier
gains no "accept mismatch" mode. On the second-parent path, `publish_channel`
also verifies the tested commit's signed release manifest (fetched by commit
with the job token), and its `imageDigest` must equal the tagged digest. Owner
decisions 70a and 71a.

## Consequences

- A validated digest can be re-published for seven days without
  re-validation; after that it must revalidate. That cost is intended.
- The GitHub lane (`publish-from-gitlab.yml` split into copy/attest with
  disjoint permissions, both running the shared verifier; since #1824 it
  verifies a copy GitLab hands over as a release in the separate public
  `orbit-handoff` repository, on a throwaway local registry, before copying
  image and attestation to GHCR; ADR-0031 says why that repository is not
  Orbit's own) and stable
  promotion (#877) adopt the same verifier in their own changes; the full
  target shape is specified on #661.
- Owner setup is required before the split can run: key pair, the key files
  on the runner host, and the protected `orbit-signing` runner
  (docs/releasing.md). Until then `sign_evidence` finds no runner or fails
  closed naming the missing file, and nothing publishes. The committed
  `cosign.pub` is unaffected by the CE correction.
- Key rotation: new pair, replace the files on the runner host, commit new
  `cosign.pub`; old attestations become unverifiable, so anything
  unpublished revalidates.

## Note, 2026-12-24 (#2152)

The seven-day limit is for validation evidence and publication. The 18 upgrade
cell jobs are the exception: a pass of theirs has no age limit, because with
the same key nothing has changed. See
[ADR-0053](0053-upgrade-cells-stand-on-earlier-pass.md). Seven days stands for
everything else.
