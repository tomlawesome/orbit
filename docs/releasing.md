# Orbit preview lane and stable promotion

Orbit identifies a build by its **digest**: a fingerprint that names exactly
one container image and nothing else. A tag such as `preview` or `latest` is a
name that can be moved to point at a different image tomorrow, so it helps
people find an image but is never what gets deployed, accepted or promoted.
Those steps always use the digest.

Three more words this document uses:

- An **attestation** is a signed statement about an image: "this digest
  passed these checks under this policy". It is a proof file, kept beside
  the image, that anyone can check.
- **cosign** is the tool that makes and checks those signatures.
- **Keyless signing** is a cosign mode where, instead of a key file, the
  signature is tied to the job that signed it (here, a workflow in the
  `tomlawesome/orbit` GitHub repository) through a short-lived certificate.

GitLab (the project's own GitLab host, project `ai/orbit`) is where Orbit is built, tested and
merged. GitHub (`tomlawesome/orbit`) is a one-way push mirror: it carries the
same history and tags, and GHCR (`ghcr.io/tomlawesome/orbit`) is the public
image source. Nothing about stable promotion happens on GitHub; it only
receives what GitLab already decided (#821). The path of an image: `record_image`
pushes the tested image to the GitLab host's container registry and records its digest,
`sign_evidence` attests it from the dedicated signing runner, `publish_channel`
adds the channel tag (#661, ADR-0020), and `.github/workflows/publish-from-gitlab.yml`
copies that digest to GHCR when the mirror delivers the `preview` push. Nothing
built on GitHub reaches a registry. The mirror itself (GitLab Settings >
Repository > Mirroring) is owner-managed, and a red GitHub run never blocks a
GitLab merge.

## What you do, in short

To ship a stable release:

Before step 1, on `dev`: write `src/release-notes/v<version>.ts` (for everyone / for administrators; empty parts show nothing), then register it in `src/release-notes/index.ts`: import its `notes` and add them to `releaseNotes`. It ships in the image, so it must be merged before the preview is built. In the same change, rename `## Unreleased` in `CHANGELOG.md` to `## [X.Y.Z] - YYYY-MM-DD`: `promote_stable` reads that heading on `main` and refuses without it (#1704), and `main`'s files must match the tested preview's.

Then, still before step 1 (#1860):

- Read this whole guide, write the release record `docs/releases/vX.Y.Z.md`
  from [the template](releases/TEMPLATE.md), and commit it on `dev` signed
  off by name (`git commit --trailer "Signed-off-by: <your name>"`). See [Release readiness](#release-readiness-and-the-signed-release-record).
- Fetch (`git fetch --tags <remote> dev preview main`), then run
  `node scripts/release-readiness.mjs --target preview` on `dev` (and
  `--target main` on `preview` before step 4). Open the promotion merge
  request only when it ends "Ready". The `release_readiness` job runs the same
  checks first on the merge request, and nothing else in its pipeline starts
  until it is green.

1. Merge `dev` into `preview`. CI tests the build, signs the evidence and
   publishes the image to GHCR as `:preview`. Straight after the merge, open
   the `preview` -> `dev` back-merge, while `preview`'s pipeline runs: Orbit
   merges semi-linearly, so without it the next promotion is refused as
   needing a rebase (v0.3.8 lost a round to this; #1758 automates it).
2. Deploy that preview by its digest and do release acceptance: the
   charter's list ([v1 charter](v1-charter.md#release-acceptance), item 4),
   checked off on the release's acceptance issue. The update through the
   launcher on Ubuntu is proven by `upgrade_cell_launcher`, the matrix's
   launcher cell on the `dev` -> `preview` merge request (#1666; see
   [Upgrade matrix](#upgrade-matrix)). That cell always runs on the promotion,
   so its own `upgrade-cell PASS … shape=launcher` line is normally in this
   release's pipeline. Link that merge request's green pipeline on the
   acceptance issue. Green is not enough: the job also exits green when it
   does not run the cell. Open the job log and find the cell's PASS line. That
   line is the proof. A lane's `skipped: …` line, or no verdict line at all,
   means the cell did not prove the update. An `upgrade-cell SKIP` line (see
   [What a SKIP line means](#what-a-skip-line-means)) names the job it stands
   on: open that job, link its pipeline instead, and check that it shows the
   PASS line. On the promotion it may stand only on a pass from an earlier
   merge request into `preview`. A SKIP that names no job (the latest-1 slot
   is empty) proves nothing: fill the slot, re-run the pipeline, and link the
   run that shows the PASS line. The
   matrix does not cover Fedora, so the
   launcher's `live-fedora` update leg is still run by hand (#1601). Start an
   `ai/orbit-launcher` pipeline by hand on `dev` with `RUN_LIVE=true` and four
   `ai/orbit` job IDs:
   - `ORBIT_TO_RECORD_IMAGE_JOB` and `ORBIT_TO_SIGN_EVIDENCE_JOB`: this
     preview's `record_image` and `sign_evidence` jobs.
   - `ORBIT_FIRST_RECORD_IMAGE_JOB` and `ORBIT_FIRST_SIGN_EVIDENCE_JOB`: the
     same two jobs of the release it updates from.

   Set all four: without the `FIRST` pair the "from" release is the launcher
   branch's own previous build. `RUN_LIVE=true` starts both live legs; the
   one this step needs is `live-fedora`. It installs the earlier release,
   seeds a household, an item and a document, updates to this preview, and
   fails naming anything that changed. Link the green `live-fedora` job on
   the acceptance issue.
3. Update [the roadmap](roadmap.md) for the release: set each row's status
   and evidence to what the accepted code does, mark kept promises
   `delivered`, and add a row for any promise found anywhere new. A promise
   that will not be kept is marked `dropped` and removed from where it was
   made.
4. Merge `preview` into `main` with the merge request's Merge button. Its
   reviewer checks the notes against the issues merged since the last release.
   The merge request cannot change any file: `promote_stable` needs `main`'s
   files to equal the tested preview's, so the `CHANGELOG.md` heading is set on
   `dev` before step 1 (see above). Straight after the merge, open the
   `main` -> `preview` back-merge, for the same reason as in step 1.
5. On GitLab, run the manual `promote_stable` job in the pipeline the merge
   started on `main`. It promotes the image built for `main`'s commit, tags
   it `vX.Y.Z` and `latest`, and creates the `vX.Y.Z` tag.
6. Straight away, run the **Countersign a stable release** workflow on GitHub
   with that tag. This adds the owner's second signature.

The rest of this document says what each step checks and why.

## Release readiness and the signed release record

v0.3.9's release lost two days to checks that only ran at the end of the
release path (#1860). `scripts/release-readiness.mjs` runs every check that
can be made from the repository, the registry or earlier pipelines before a
promotion starts, all in one go, and ends with the list of every failure and
what to do about it. It exits 0 only when every check passes.

For a promotion into `preview` (`--target preview`):

- `version`: `scripts/calculate-version.mjs --channel preview` gives a valid
  `vX.Y.Z` and `scripts/release-line.json` parses.
- `tag-free`: the GitLab tag `vX.Y.Z` does not exist yet.
- `changelog`: `CHANGELOG.md` has a filled `## [X.Y.Z] - YYYY-MM-DD` section
  (`scripts/release-notes.mjs`) and no `## Unreleased` section holds entries.
- `in-app-notes`: `src/release-notes/vX.Y.Z.ts` exists and
  `src/release-notes/index.ts` imports it and lists it in `releaseNotes`.
- `contains-target`: the source branch contains the target branch, so the
  semi-linear merge is not refused as needing a rebase.
- `base-image`: `scripts/check-base-image-current.sh` could run. A moved tag or
  stale packages only warn (exit 3; the readiness check passes and prints the
  warning), because the scan of the built image blocks HIGH and CRITICAL
  findings. A check that could not run (exit 2) fails.
- `sidecar-pins`: `node scripts/sidecar-pins.mjs check --packages
  --warn-package-updates` finds every pin current, or finds only package
  updates. Package updates that have no `stale-package` exception, inside
  pinned tags that were checked and have not moved, only warn (exit 3; the
  readiness check passes with a WARNING, #1996). The WARNING names each
  update, is repeated below the check lines, and the summary line counts it.
  The pinned images are unchanged, and the image scans still block HIGH and
  CRITICAL findings in every image that ships; findings in a test-only image
  (`"shipped": false` in `.github/supply-chain-policy.json`) only warn. The
  scheduled `sidecar_pin_freshness` job runs without the flag, so it keeps
  failing until each update has a `stale-package` exception in that file.
  Anything else fails the check and shows the last lines of the script's
  output: a moved tag, a tag behind on releases or a pin that differs between
  its files (exit 1), or an image that could not be checked (exit 2).
  For a moved or behind tag, move the pin first, then run
  `node scripts/sidecar-pins.mjs sync`, and merge the re-pin before promoting.
- `upgrade-matrix`: `updateFrom` is the newest three stable tags on GitLab
  (less any blocked starting release), and `blockedFrom` is the stops of the
  blocked releases among the stable tags.
- `slow-gates-green`: on the newest `dev` pipeline (nightly or merge request)
  whose commit has the same tree as the source branch and that ran them,
  `screens_chromium`, `smoke` and `fast_coverage` (which runs after every unit
  and integration test, and holds the coverage floors and headroom) are
  green and no `rig_*` job failed. A gate job whose log has a line starting
  `skipped: ` (a lane, the system gate or the nightly stopped it, though GitLab
  shows it as success), or whose log cannot be read or is over the size cap,
  does not count as run, and the check looks at an older pipeline. A browser
  gate or `rig_*` job that failed with `allow_failure` true (the quarantine
  exit 3) counts as passed, and the result names it as passed with quarantined
  failures; `fast_coverage` gets no such pass. `smoke` runs in two chunks (#2166):
  `smoke 1/2` and `smoke 2/2` must both be there and green, and an undivided
  `smoke` does not count. The browser gates (`screens_chromium` and
  `smoke`) may instead stand on an earlier `dev` pipeline from the last 7 days
  when every file changed since it is one the browsers cannot see
  ([ADR-0050](adr/0050-readiness-accepts-earlier-browser-run.md)); a merged
  landing's merge request pipeline into `dev` counts for that too when its
  commit is an ancestor of the source
  ([ADR-0051](adr/0051-readiness-accepts-release-landing-pipeline.md)). Both
  lists of pipelines are read back over the whole 7 days, up to 200 each.
  `fast_coverage` still needs a pipeline on
  exactly the source tree. With none, it says which pipeline to run first.

  The release landing is the usual evidence (#2122; interim until the #2128
  chunk skipping is live): a merge request into `dev` whose description has a
  line `Cut: release` runs `smoke` (both chunks) and `screens_chromium` for real on its own
  tree, whatever its diff holds, so the promotion that follows needs no
  separate browser run. Put the line in the description when you open the
  landing. The description is read when a pipeline is created, so a line added
  later needs a new pipeline on the merge request (the reuse gate keeps the
  other jobs cheap). The line must start the line and be followed by nothing
  or a space: `Cut: release-notes` or the words inside a sentence do not
  count. GitLab cuts the description off at 2,700 characters for the pipeline;
  a cut-off description runs the two jobs too, so a long release landing is
  never silently skipped. A red `smoke` there fails the landing pipeline and
  blocks the merge. Without it (the line forgotten and already merged), the
  nightly or a pipeline on `dev` with `ORBIT_NIGHTLY_BROWSERS=true` still
  gives the evidence. A stale
  checkout, missing the commit of a newer `dev` pipeline, fails the check with
  "fetch dev". It reads the
  pipelines API with the read-only `ORBIT_REUSE_TOKEN` in CI (the job declares
  the `ci-read-tokens` environment, as `classify` does; owner 50a on #1860);
  locally, set `GITLAB_TOKEN` to a `read_api` token first. That token must also
  be able to read ai/agent-infra, for the next check.
- `release-record`: the signed record below, judged by ai/agent-infra's shared
  check, which the script fetches at a pinned commit (#2160). The
  `release-record` job on the same merge requests runs the same check.

For a promotion into `main` (`--target main`): `tag-free`, `changelog`,
`in-app-notes` and `release-record` again for the version on `preview`, and:

- `main-tree-equals-preview`: `main` is contained in `preview`, and the merge
  result's files equal the `preview` tip's (what
  `scripts/stable-promotion-policy.mjs` requires after the merge).
- `ghcr-image`: GHCR holds `:sha-<tested commit>`, `:preview` points at it, and
  the `handoff-<tested commit>` release exists in the handoff repository
  (#1821, #1824). The tested commit is the `preview` tip when GHCR has its
  image; after a merged hotfix or an empty back-merge it is the commit
  `promote_stable` would find: the first one with an image along identical-tree
  second parents, at most two hops from the tip (`promote_stable` allows three,
  counted from `main`'s merge commit, one above the tip; #2179). The repository's name comes from
  `.github/workflows/publish-from-gitlab.yml`, never from the protected
  variable.
- `evidence-window`: the same tested commit's validation evidence is no more
  than 7 days old (`scripts/ci/verify-validation-evidence.sh`). When that is not
  the tip itself, the image's labels must name that commit and `preview` or a
  `hotfix/*` branch, and that branch must still hold the commit on GitLab.
- `upgrade-proof`: every upgrade cell shows a real pass on exactly the files
  `preview` holds (#2152, #2178, [ADR-0053](adr/0053-upgrade-cells-stand-on-earlier-pass.md)).
  The cells are read from the newest pipeline, for its final commit, of the
  merged merge request whose merge commit is the `preview` tip, when that
  pipeline ran cells. When it ran none, a `hotfix/*` merge request's cells are
  read from that branch's own push pipeline, where each must show its own PASS,
  and a back-merge from `main` is read as the `preview` tip beneath it, each
  only if the merge changed no file (at most three such merges, a hotfix's
  merge counted). In that pipeline, each of the 18 cells'
  latest job must be `success` and show its own PASS line, or a SKIP line whose
  named job is `success`, has that cell's name, the pipeline and commit the
  line names, and holds a PASS line for the same release and shape and a proof
  with the same key. The named job must come from a merge-request pipeline,
  and for the four cells that always run, from one into `preview`. The release
  in the line must be the one in the cell's slot now, so a stable release
  tagged after the promotion fails this check. The lines are read from the
  jobs' `upgrade-cells/` artefacts, not the logs. One SKIP names no job and
  is accepted: `upgrade_cell_rollback: [latest-3, rollback]` when latest-3 is
  not a blocked starting release. Anything missing, unreadable or an API error
  fails, naming each cell at fault and its job. There is no age limit. The fix,
  before running the check again, depends on what the message says:
  - **A promotion's pipeline**, also when a back-merge sits on it: retry the job
    there (retry `build_image` first if its image has expired, as it keeps
    `image.tar` for only 4 hours). Make a new promotion if the job is missing,
    skips again, or ran for another release; if `dev` has nothing new, merge
    `preview` back into `dev` first, which gives `dev` a commit to promote.
  - **A hotfix's push pipeline:** retry a failed job there. If the branch was deleted
    at the merge, restore it at the same commit first with
    `git push -o ci.skip`; retry `build_image_release` first if its image has
    expired (7 days). A retry cannot help if the job is missing or ran for
    another release: bring the hotfix branch up to the `preview` tip, push a new
    commit on it (an empty one will do), which runs all 18 again, and merge it
    into `preview` again. If `sign_evidence` is what is not green, wait for it
    or retry it.
  - **No cell ran on these files** (a hotfix merged onto an unreleased
    promotion, or a conflict resolved in the merge), or their run cannot be
    found: merge `preview` back into `dev`, run
    `release-readiness.mjs --target preview`, and promote `dev` into `preview`.

### The signed release record

Running the checks is not proof that the guide was read, so the agent running
the release signs a record for the version: a pre-flight checklist sign-off
(DCO-style sign-off bound to this guide's content; owner design ruling on
#1860). The rules for the record are those of the shared check,
[`scripts/release-record/`](https://gitlab.tomlawson.io/ai/agent-infra/-/tree/primary/scripts/release-record)
in ai/agent-infra. Copy [docs/releases/TEMPLATE.md](releases/TEMPLATE.md) to
`docs/releases/vX.Y.Z.md` and fill it in:

- `version:` the version, `vX.Y.Z`.
- `guide-blob:` this guide's git blob id, `git rev-parse HEAD:docs/releasing.md`,
  and `guide-commit:` the last commit that changed it,
  `git log -1 --format=%H -- docs/releasing.md`. Both lines are required, once
  each. The commit is for people: the check compares the blob id, which a
  rebase does not change.
- One `step N:` line for every numbered step of "What you do, in short", in
  order: `done: <link or job id>`, `not-needed: <the owner decision that says
  so>`, or `after-merge` for a step that comes after the promotion. Each line
  starts in the first column, in lowercase, exactly `step N: `: no bullet, no
  indent. No other line may start with "step ". The evidence may not hold
  `<...>` anywhere, so replace every one, brackets included.
- `Signed-off-by: <name>`: a name only, no email (the private-details check
  refuses an email in a file or a commit message), equal to the commit's
  author name. Commit it with
  `git commit --trailer "Signed-off-by: <name>"`, which adds the same trailer
  (`git commit -s` would add the email). The trailer must stand in the
  message's last paragraph, and that paragraph may hold only trailers.

The check lists every problem it finds and what to write instead. Any edit to
this guide changes its blob id, so it needs a new record. The record is written
once, on `dev`, before step 1: the promotion into `main` cannot change a file
(step 4), so its check reads the same record from `preview`. Steps that come later say `after-merge`, and their
evidence goes where each step says (the acceptance issue, the merge request).

### What the job cannot check

These steps are not checked by `release_readiness` and stay manual. The
record names each one's evidence:

- Release acceptance on the deployed preview (step 2): the release agent
  does it on the acceptance issue, with the `upgrade-cell PASS … shape=launcher`
  line and the `live-fedora` leg; only the owner waives it.
- The roadmap update (step 3): the release agent.
- Checking the notes against the issues merged since the last release
  (step 4): the promotion merge request's reviewer.
- Approving the promotion merge request into `preview` or `main`: the owner.
- Running `promote_stable` on `main` (step 5): the owner, or whoever the owner
  names, on protected `main`.
- The countersign workflow on GitHub (step 6): the owner.
- The `preview` -> `dev` back-merge after step 1, and the `main` -> `preview`
  back-merge after step 4: the release agent.
- The handoff token (`GITHUB_HANDOFF_TOKEN`) is set and not expired: the
  owner, before step 4. The job cannot read a protected variable.
- Other owner-side setup the repository cannot see: the
  `orbit-signing` runner and its key files, protected branches, and the
  GitHub mirror: the owner.

## Protected branch flow

- Ordinary issue branches start from and target `dev`.
- Merge `dev` into `preview` to start or update an ordinary release train.
- The `preview` push runs the full CI gate and publishes the tested image to
  GHCR as `:preview` and `:sha-<commit>`. On GitHub's mirror, the
  `publish-from-gitlab` workflow copies the digest GitLab already built and
  tested; it never rebuilds, and it never connects to GitLab (#1824). GitLab
  hands the build over instead: see "The release handoff" below. The
  workflow waits for that handoff (`scripts/ci/github-await-handoff.sh`) and
  copies the digest only once it is complete and GitLab's attestation
  verifies. If a GitLab job fails by chance and is retried, the workflow picks
  the handoff up as soon as it lands within the wait window
  (`ORBIT_WAIT_MINUTES`, default 120 minutes); nobody needs to re-run
  anything. Only if the window passes with no handoff do you re-run the
  GitHub run by hand, with `gh run rerun <run-id> --failed`.
- After digest-based acceptance, merge `preview` into `main`.
- A `hotfix/*` branch starts from `main`, publishes and accepts a patch, is
  merged into `main` with the merge request's Merge button, promoted, and
  then merged back into `dev`. Its push, and the merge request into it, run a
  short gate (owner decision 48, #1636): the fast, policy, integration, image,
  image-scan, local-smoke and launcher jobs and, on the push, the publish
  jobs; both skip `smoke`, `smoke_webkit`,
  `rig_chromium`, `rig_firefox`, `rig_webkit`, `rig_webkit_phone`, `film_webkit`, `screens_chromium`, `acceptance` and
  `repair_journeys`.
- After every promotion, back-merge (`preview` into `dev`, `main` into
  `preview`), and an empty back-merge MR runs only `backmerge-check` (#1698).
  The push after an empty `main` -> `preview` back-merge publishes nothing
  either: see "The push after an empty back-merge" below.
- A merge request into `batch-a` or `batch-b` runs the static checks,
  `gitleaks`, `private-details` and `flake_check` (#1720), and the
  tests whose inputs changed (`chunks:plan`, `chunks:run`, `fast_coverage`; #2128),
  with the `classify` job they need (#1776, owner 14a, 2026-11-07), so a batch
  never takes in a failing unit test unseen.
  The batch's own merge request into `dev`, after its audit, runs the full
  pipeline, so nothing reaches `dev` untested. "Pipelines must succeed" still
  holds: the small pipeline is what lets the batch merge request merge.

Stable promotion needs `main`'s head to be the tested commit, or the merge
commit of it with an identical tree. Never squash or rebase a promotion merge
request: that makes a new commit nothing tested.

### Hotfix into preview (#2066)

A `hotfix/*` branch can also go through `preview` before `main` (owner
decisions 70a and 71a). The hotfix branch's own pipeline is the full hotfix
gate and it signs the evidence; the steps after it only avoid repeating that.
The hotfix branch carries the changelog section, the in-app notes and the signed
release record for its version; step 4's readiness checks need them.

1. **Merge request `hotfix/*` into `preview`.** It runs `build_image`,
   `gitleaks`, `private-details`, `smoke_local_only` (the app boots and
   answers) and `hotfix_tag_free`, which fails if the tag the hotfix would get
   (`calculate-version.mjs --channel hotfix`) already exists. Nothing else
   starts, and `release_readiness` is not one of them: it stays for the
   promotions (`dev` into `preview`, `preview` into `main`), and its
   `slow-gates-green` check is unchanged. You approve and merge by hand. Keep the hotfix branch: leave
   the merge request's delete-source-branch option off.
2. **The `preview` push after the merge.** `hotfix_promotion_gate` runs first.
   It says the push is a promoted hotfix only if all of these hold, read from
   git and the registry (never the merge message or the merge request API):
   HEAD is a merge with two parents; the second parent has HEAD's tree;
   `sha-<second parent>` is in the GitLab registry, built from a `hotfix/*`
   branch with that parent as its revision; and
   `scripts/ci/verify-validation-evidence.sh`, unchanged, accepts its evidence
   (so the policy-version and seven-day checks still apply, and the signing
   runner proves the branch was a protected `hotfix/*`). Any other case, or
   any error, runs the full lane. The gate never fails the pipeline.
3. **If promoted,** every test, build and publish job ends at the top of its
   script, before any reuse evidence is written, except `gitleaks`,
   `private-details`, `flake_check` and `publish_channel`. `handoff_to_github`
   only tells GitHub there is nothing to publish, and `record_image` ends with
   exit code 86, shown as an allowed failure, so the next push does not take it
   for a recorded build (#2127).
   Nothing new is signed, no `sha-<merge commit>` tag is made and no new release
   manifest is written. `publish_channel` moves the GitLab `preview` tag to the
   hotfix image: it finds the tested commit as promote-stable does (the second
   parent, with an identical tree), and runs the same verifier for it. On this
   second-parent path `publish_channel` fetches the tested commit's signed release
   manifest and `.sig` by commit (with the job token), verifies them with
   `verify-release-manifest.sh`, and requires the manifest's `imageDigest` to equal
   the digest being tagged; a miss refuses before the tag is made. Stable
   promotion then verifies the manifest's signature the same way, requires its
   `imageDigest` to equal the digest being promoted, and checks its `updateFrom`
   (#2097); on a rerun (the release's tag already exists) that check compares
   against the stable tags from before the release's own tag (#2107). GHCR's
   `preview` is not moved here: that is the job of the hotfix push's own GitHub
   run. What the merge's run checks is under "The release handoff".
4. **Merge `preview` into `main`.** `promote_stable` follows identical-tree
   second parents up to three hops: `main`, then the preview merge commit (no
   image), then the hotfix tip (the image). `promote-stable` finds the
   signed release manifest by commit, not by branch, for every source: it looks
   up the tested commit's pipeline and fetches the manifest from its successful
   `record_image` job. The newest `preview` pipeline has no manifest after an
   empty back-merge.
   Keep the hotfix branch until `promote_stable` has finished: it refuses
   unless the branch still holds the tested commit. If the branch is gone,
   restore it at that commit with
   `git push -o ci.skip <remote> <commit>:refs/heads/hotfix/<name>`. A plain push
   would run the whole hotfix gate again, and its new build can move the digest.
   `upgrade-proof` reads the 18 cells from the hotfix branch's own push
   pipeline, so link that pipeline on the acceptance issue for the launcher
   cell. If the merge into `preview` changed any file, promote through `dev`
   instead (see `upgrade-proof`).
5. **Back-merge `preview` into `dev`.** If it changes any file it runs `smoke`,
   `smoke_webkit`, `acceptance`, `repair_journeys` and
   `screens_chromium`, the suites the hotfix skipped. A failure files the same
   issue, titled for the back-merge and naming its merge request and head commit (`nightly_report`, the existing token); it never touches the nightly issue. An
   empty back-merge still runs only `backmerge-check`.

### The push after an empty back-merge (#2127)

Merging `main` back into `preview` after a release usually changes no file. On
that push `hotfix_promotion_gate` also asks whether `preview` already published
these files, and says yes only if all of these hold:

- HEAD is a merge with two parents, and both have HEAD's tree;
- the GitLab registry's `:preview` image was built from `preview` or `hotfix/*`,
  from a commit in HEAD's history with HEAD's tree;
- that commit's `sha-` tag names the same image; and
- `scripts/ci/verify-validation-evidence.sh` accepts its evidence, so an image
  tested over seven days ago is built and tested again.

Then the push ends as a promoted hotfix's does, and `publish_channel` ends too:
`:preview` keeps naming the tested image, so a `promote_stable` not yet pressed
still works. Any other case, or any error, runs the full lane.

## Automatic preview version

Each `preview` build carries one calculated version number.
`scripts/calculate-version.mjs` reads the highest existing stable
`vMAJOR.MINOR.PATCH` Git tag and increments the patch, for an ordinary
`preview` train and a `hotfix/*` train alike (v0.3.0, then v0.3.1). Nobody
types the version in, at preview time or at promotion time. Stable promotion
reads it back out of the accepted image and runs the same calculation again
to confirm the two agree.

**Starting a new minor or major line.** `scripts/release-line.json` names the
line releases from `dev` belong to, for example `"line": "v0.3"`. To start
v0.4, set it to `"v0.4"` on `dev` before promoting: the next `preview` train
is then v0.4.0, and the ones after it v0.4.1, v0.4.2 with the same setting, so
it never needs resetting. A line at or below the latest release changes
nothing, and a `hotfix/*` train ignores it. A missing or malformed file stops
the build rather than guessing (#1499).

Because both kinds of train now take the next patch, a hotfix and a preview
can compute the same version. Whichever is promoted second is refused at step
5 below (its version no longer matches the recalculation) and is rebuilt.

## Validation evidence and the publication split

No single job both judges an image and ships it
([ADR-0020](adr/0020-validation-evidence-binds-digest-and-policy.md), #661).
On a `preview`/`hotfix-*` push, three jobs run in turn:

- `record_image` pushes the tested image as `sha-<commit>` only, and records
  its digest and the version of the policy that judged it.
- `sign_evidence` makes the cosign attestation that binds those two together.
  It is the one job that runs on the dedicated `orbit-signing` runner, whose
  host holds the key pair and mounts it read-only into its jobs.
- `publish_channel` checks that attestation with the committed `cosign.pub`,
  re-runs the cheap identity and policy checks against the digest, and only
  then creates the channel tag.

The signing key never enters GitLab at all. It lives on the runner host, and
only the job tagged `orbit-signing` can reach it. The reason: this GitLab is
the Community Edition, which has no protected environments. It does scope a
variable to an environment, but any branch can declare that environment in
its own `.gitlab-ci.yml`, so a CI/CD variable would in the end be readable by
any job in a protected-branch pipeline (ADR-0020). The runner is registered as protected (it
refuses jobs from unprotected refs) and locked to this project.

### Which public key is trusted (#1231)

Every script that checks a release signature -- `verify-validation-evidence.sh`,
`verify-release-manifest.sh` and `carry-previous-release.sh`, all in
`scripts/ci/` -- takes the key from one shared rule,
`scripts/ci/lib-trusted-key.sh`:

- The release key is the committed `cosign.pub` at the repository root. No
  variable can name another one.
- `COSIGN_PUBLIC_KEY` is refused whenever it is set, even empty. It used to
  name a key; now a variable of that name would only look as if it changed the
  trusted key. Do not create any `COSIGN_*` variables.
- A publish rehearsal names its throwaway key in `ORBIT_REHEARSAL_PUBLIC_KEY`.
  That counts only beside `ORBIT_PUBLISH_REHEARSAL=true`, exactly. On its own,
  or beside any other value, it is refused, not ignored.
- `ORBIT_PUBLISH_REHEARSAL=true` is honoured only when `CI_PIPELINE_SOURCE` is
  exactly `merge_request_event`, where the rehearsal runs. Any other source,
  and none at all (GitHub's workflows run the verifiers with no pipeline
  source), is refused with the flag set, and so is the flag without a
  rehearsal key. Every real publication runs on a push, so a push only ever
  trusts `cosign.pub`.

Retired keys are not a variable either. `verify-release-manifest.sh <manifest>
<signature> --retired-key <file name>` checks against that one file in
`cosign-retired/` beside the trusted key, and nothing else: a manifest signed
by the trusted key fails that call. The name must be a bare file name ending
`.pub`; a slash, `..`, another ending or a missing file is refused. Only the
carry passes it (see the key rotation steps below).

### The publish rehearsal (#1231)

The publish stage's scripts used to run for the first time on a `preview`
push, and the v0.3.0 train failed twice in them (#1228, #1230). The
`publish_rehearsal` job runs them first, on the merge request, end to end and
unchanged, through `scripts/ci/publish-rehearsal.sh`:

1. It loads the image `build_image` built and starts a throwaway registry on
   the job's own loopback address, from the pipeline's
   `ORBIT_INSTALLER_REGISTRY_IMAGE` pin (the script holds none of its own and
   refuses to start without it). The registry container is removed when the
   job ends, even when its start failed half-way. `publish-image.sh` pushes `sha-<commit>`
   there, and `gitlab-record-tested-image.sh` records the digest it got back.
2. It makes a throwaway cosign key pair, with a random password, in a fresh
   directory outside the checkout. The key is deleted when the job ends.
3. `attest-tested-image.sh` attests the digest with that key (with the SBOM,
   when `supply_chain_image` ran; where it skipped it hands over no SBOM, or
   an empty file, and the attestation is made without one).
4. `write-release-manifest.sh` writes the release manifest, from the image's
   version label, `launcher/pin.json` and `build_launcher_branch`'s archives.
5. `sign-release-manifest.sh` signs it with the same key.
6. `publish-channel.sh` verifies everything and creates the channel tag, in
   the throwaway registry, with `ORBIT_PUBLISH_REHEARSAL=true` and
   `ORBIT_REHEARSAL_PUBLIC_KEY` set to the throwaway public key.

`write-release-manifest.sh` and `publish-channel.sh` take only a publishing
branch, so the script tells those two, and no other step, that the branch is
`preview`. The first step that fails stops the job and names itself.

When it runs: on every merge request into `preview` or a `hotfix/*` branch,
and on any other merge request that changes the publish path (the
`.publish_path` list in `.gitlab-ci.yml`: the CI file, `scripts/ci/`, the
policy, the launcher pin, `cosign.pub`, the installers and the `Dockerfile`).
Never on a merge request into `batch-a` or `batch-b`, never on a push and
never on a schedule, so it is never in a pipeline that publishes. It is never a
manual job: wherever it runs, `build_image` and `build_launcher_branch` run
too. The three rules are written once (`.rehearsal_rules`) and taken by the
two builds as well (`.rehearsal_build_rules`, the same rules setting
`ORBIT_BUILD_FOR_REHEARSAL=true`), so the builds run in any lane where the
rehearsal does: a merge request that changes only `.gitlab-ci.yml` or
`scripts/ci/` is in the `ci` lane, where they would otherwise skip, and is the
commonest way the publish path changes. The jobs that test the image still
skip there. If the script is handed no image anyway (`build_image`'s
placeholder `ORBIT_IMAGE_BUILT=false`), it fails: a green rehearsal that
published nothing is what #1231 exists to stop.

It runs its own Docker daemon in its own container (`.privileged_runner` and
`*docker_in_job`, like `acceptance`), on the `docker:29.6.2-dind` image the
dind service pins. A daemon in a service container would publish the
registry's loopback port where cosign, `docker buildx imagetools` and curl,
which run in the job, cannot reach it.

Why it cannot publish or sign for real:

- It is given no signing key and no environment, and it logs in to no
  registry. The job's own short-lived token and project CI/CD variables that
  are neither protected nor scoped to an environment still reach it, as they
  reach every job; nothing in it reads them. Before any step runs, the script removes
  every `COSIGN_*` and `SIGSTORE_*` variable and `ORBIT_SIGNING_DIR`, and it
  refuses to run where the signing key mount `/etc/orbit-signing` exists.
- Every step is told that the registry is the throwaway one
  (`127.0.0.1:5000/<project path>`), never the project registry.
- `publish-channel.sh` keeps the two apart itself: with the rehearsal flag it
  refuses a push pipeline and any registry that is not `127.0.0.1:<port>/` or
  `localhost:<port>/` (a lookalike host is refused too); without the flag it
  refuses a loopback registry.

`ORBIT_PUBLISH_REHEARSAL` and `ORBIT_REHEARSAL_PUBLIC_KEY` are set by the
script for its own steps only. Never create them as CI/CD variables.

### The release handoff (#1824)

GitHub's workflows never connect to GitLab. GitLab pushes what they need, as
offline image transfer: on a `preview` or `hotfix/*` push, after
`record_image`, `sign_evidence` and `build_launcher`,
the `handoff_to_github` job:

1. saves the tested image by digest, with GitLab's attestations (the
   validation record and the SBOM, which `sign_evidence` attests as
   `spdxjson`, #1848), as one OCI-layout archive, `orbit-image.oci.tar`
   (`cosign save`), and checks offline, with the committed `cosign.pub`, that
   both are in it;
2. uploads that archive with `gitlab-tested-image.json`,
   `orbit-release-manifest.json`, its `.sig` and the two launcher archives to
   a release named `handoff-<commit>` in the separate public handoff
   repository, `<owner>/orbit-handoff`, named by the `GITHUB_HANDOFF_REPO`
   CI/CD variable (`scripts/ci/github-upload-handoff.sh`). The release is made
   as a **draft**, the files go up, `handoff-complete.json` (every file's
   sha256 and size) goes up last, and only then is the draft published. A
   failed upload leaves an unpublished draft that GitHub's side cannot see. A
   re-run turns the same release back into a draft, replaces its files and
   publishes it again; it never makes a second one;
3. deletes handoff releases older than 14 days, and their tags
   (`scripts/ci/github-prune-handoffs.sh`). No GitHub workflow writes to or
   prunes the handoff repository.

The job is not allowed to fail: a build GitHub cannot publish is not
releasable, and this is where that shows. It fails at once, naming the
variable, if `GITHUB_HANDOFF_TOKEN` or `GITHUB_HANDOFF_REPO` is unset.

After a merged hotfix or an empty back-merge there is nothing to publish
(#2127). The job then hands over one file, `already-published.json`
(`scripts/ci/handoff-already-published.sh`). GitHub's `wait` job checks that the
commit really is a two-parent merge holding exactly the files of the branch it
merged, and that GHCR's `:preview` image was built from the same files. The
earlier build's own GitHub run may still be going, so it waits for that within
its two hours. If a newer commit with other files has reached `preview`
meanwhile, that commit's run owns the tag and this one accepts; GitHub must
say that the newer commit descends from this one. Then the run
ends green with `publish` skipped. A push GitLab does build sends no such file,
so its publish is not skipped.

Known limit: nothing here checks that the newer commit's run published. If that
run was skipped or cancelled, this one is still green while `:preview` holds an
older build. Rerun the newer commit's run.

If it ends red saying GHCR's preview image is still another build, look at the
commit it names:

- **An older one:** the earlier build's own GitHub run failed. Rerun that one
  first, then this one. If it was a hotfix whose branch is already deleted,
  restore the branch at the same commit first, pushing it to GitLab with
  `git push -o ci.skip`: without the branch the run cannot move `:preview`, and
  a plain push starts a GitLab pipeline that can move the digest.
- **A newer hotfix, published before it was merged:** nothing failed. Leave
  `:preview` alone, and do not rerun the earlier build, which would move it back.

If it says instead that GHCR or GitHub could not be read, that says nothing about
the earlier build: rerun this run.

The handoff release is only the carrier, not a trust anchor: anyone can read
it, and each file must be under 2 GiB. Trust stays in the key:

- `publish-from-gitlab.yml` waits for the published release with its
  `handoff-complete.json` (a draft, or a release without it, is not there),
  reading with the run's own read-only token: the repository is public, so
  the workflow holds `contents: read` only, in every job (#1107 option 21a).
  It downloads the files, checks each against its listed sha256 and size,
  and checks the evidence names this commit, branch and pipeline. It loads
  the archive into a throwaway `crane registry serve` on localhost, runs
  `scripts/ci/verify-validation-evidence.sh` there, and only then copies the
  image and the attestation to GHCR, checking the pushed digest equals the
  evidence digest. Nothing unverified reaches GHCR. The verifier, given
  `ORBIT_SBOM_OUT`, also writes out the SBOM from GitLab's verified spdxjson
  attestation, and that is the SBOM GitHub attests: the newest by its signed
  SPDX `creationInfo.created` (an RFC 3339 date-time, compared as an
  instant), refusing two different SBOMs at the same instant, or one without
  a valid `created` (ADR-0020, 43a amendment). An SBOM attestation whose
  subject is another digest is refused with exit 10. The logged SBOM sha256
  is of the written file, the re-serialised SPDX document, so it matches
  `sha256sum` of `ORBIT_SBOM_OUT`, not GitLab's `image.spdx.json`. The SBOM
  attestations are copied to GHCR with the validation ones, and the GHCR
  check demands them. Digests attested before 43a have no SBOM attestation,
  so GitHub refuses to publish them: re-validate them on GitLab.
  The wait is its own job (`wait`), outside the `publish-from-gitlab-<ref>`
  concurrency group, so a run whose handoff never comes (the wait gives up
  after 120 minutes) delays no other commit's publish (#2130). The `publish`
  job holds the group, never cancelling, and covers only the GHCR writes; it
  loads the handoff itself. Just before the channel tag moves,
  `scripts/ci/github-channel-tags.sh` gives `:preview` to a commit that is the
  branch head or has the head's tree (a back-merge that changed no file),
  unless `:preview` already names the image of `sha-<head>` (#2134): the head's
  own run has moved it, so that late run gets its `sha-` tag only, with a
  workflow warning. GHCR is asked with `crane digest`; only "not found" counts
  as no image, and any other failure stops the step before a tag is chosen. A
  different head tree gets the `sha-` tag only, with a workflow warning.
- `release-on-tag.yml` takes the launcher archives, manifest and `.sig` from
  the same handoff release, read-only, and runs every check it ran before.
- `countersign.yml` verifies GitLab's attestation on GHCR, where the publish
  workflow copied it. A release published before #1824 has no attestation on
  GHCR, so countersign refuses it; countersign such a release before this
  change lands, or re-publish it.

Why a separate repository (owner, 2026-11-12, answer 11d; ADR-0031): a key
that can write to Orbit's own GitHub repository could push a commit that
swaps `cosign.pub`, and the workflows read that file from the pushed commit.
So the handoff key has no power there. In `orbit-handoff` it can only add,
change or delete handoff files, and a changed file fails the checks above and
publishes nothing.

#### The GitHub handoff token

The owner creates and renews this; agents cannot.

1. On GitHub, create a new **public** repository named `orbit-handoff` under
   the same account as Orbit's mirror, with one first commit (tick "Add a
   README"), so releases have a commit to tag. It holds no code, only
   handoff releases.
2. Create a **fine-grained** personal access token: Settings > Developer
   settings > Fine-grained tokens. Resource owner: that account; repository
   access **Only select repositories**: `orbit-handoff` only, never Orbit's
   own repository. Repository permissions: **Contents: Read and write**
   (Metadata: Read is added automatically); nothing else. Give it an expiry
   date, at most a year.
3. On GitLab, `ai/orbit` > Settings > CI/CD > Variables, add
   `GITHUB_HANDOFF_TOKEN` with the token as its value, **protected** and
   **masked**, with **Environment scope** `github-handoff`. Protected keeps
   it to protected branches, where `handoff_to_github` runs. The environment
   scope keeps it from every other job in those pipelines: only
   `handoff_to_github` declares `github-handoff`, and GitLab gives an
   environment-scoped variable only to jobs that declare its environment.
   Protected branches here include `dev` and the batch branches, whose jobs
   run merged code and its dependencies, so without the scope all of them
   would receive it. What the scope does not do on this CE instance (19.5.3,
   checked 2026-11-12): CE has no protected environments, so a change to
   `.gitlab-ci.yml` that declares `github-handoff` in another job would give
   that job the token. That change has to be reviewed and merged to reach a
   protected branch; the scope limits reach, it is not a fence (ADR-0020).
   The live-test job also strips the token from its environment (`env -u`).
4. Add a second variable, `GITHUB_HANDOFF_REPO`, set to
   `<owner>/orbit-handoff` with your account as the owner (protected; it is
   not a secret, so it need not be masked). It is a variable so that no owner
   name is written in a tracked file.
5. Put the expiry in your calendar and renew before it, every year: create a
   new token the same way and replace the variable's value. An expired token
   turns `handoff_to_github` red, and nothing publishes until it is replaced.
6. Once a `preview` push has published through the handoff, delete the two
   old GitHub Actions secrets, `GITLAB_READ_TOKEN` and
   `GITLAB_READ_TOKEN_NAME` (Orbit's GitHub repository > Settings > Secrets
   and variables > Actions), and revoke the GitLab token they held. No
   workflow reads them any more.

**Re-publishing:** if publication fails, or a tag needs recreating, retry
`publish_channel` alone. It re-checks and re-tags without re-running
validation. Evidence is valid for seven days from `recordedAt`; after that the
verifier refuses with an "expired" message and the commit must go through
validation again (re-run the pipeline). That cost is intended.

**Owner setup (agents cannot create these — do not create any `COSIGN_*`
CI/CD variables; if any exist from the earlier draft of this section, delete
them):**

1. Run `cosign generate-key-pair` locally, with a password. Commit the public
   half as `cosign.pub` at the repository root; the private key and password
   never enter chat or the repository. (Already done: the committed
   `cosign.pub` stays valid under this design.)
2. On the `gitlab-runners` host, as root, give signing its own Docker: a
   separate user, `gitlab-signer`, running its own rootless Docker that no
   other runner and no job can reach (#1373). Every other runner on the host
   uses `gitlab-runner`'s Docker, and two of them hand that Docker to their
   jobs, so key material that user can read is in reach of any job:

   ```sh
   useradd -m -s /usr/sbin/nologin gitlab-signer   # Debian gives it a subuid range
   grep gitlab-signer /etc/subuid /etc/subgid      # both must print a range
   loginctl enable-linger gitlab-signer
   ```

   Put the key material where the signing runner will mount it, owned by
   `gitlab-signer`:

   ```sh
   install -d -m 0700 -o gitlab-signer -g gitlab-signer /etc/orbit-signing
   install -m 0600 -o gitlab-signer -g gitlab-signer /path/to/cosign.key /etc/orbit-signing/cosign.key
   ( umask 077 && IFS= read -r -s -p 'key password: ' p && \
     printf '%s' "$p" > /etc/orbit-signing/password ); echo
   chown gitlab-signer:gitlab-signer /etc/orbit-signing/password
   ```

   The `read -s` keeps the password off the command line and out of shell
   history. The signing Docker is **rootless**, run by `gitlab-signer`: root
   inside the job container is that user on the host, so root-owned 0600
   files would be unreadable there (they read as `nobody`), and
   `gitlab-runner`'s Docker cannot read these at all. Nothing else on the
   host needs to read them, and no other runner mounts the directory.

   Then start that user's Docker. Rootless Docker takes a snapshot of `/etc`
   when its daemon starts, so a directory created under `/etc` afterwards is
   invisible to it (the job sees an empty mount and fails with "no password
   file"): create the directory first, or restart the daemon after.

   ```sh
   U=$(id -u gitlab-signer)
   sudo -u gitlab-signer XDG_RUNTIME_DIR=/run/user/$U \
     DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/$U/bus \
     dockerd-rootless-setuptool.sh install
   ```

   Later reboots need nothing: the directory exists before Docker starts.
   (The snapshot was found on the first `preview` run, pipeline 791,
   2026-09-09.)
3. Register a second project runner on that host (the first is `orbit-build`),
   docker executor, tag `orbit-signing`, **protected** (Settings > CI/CD >
   Runners: "Protected" ticked, so it refuses jobs from unprotected refs),
   **locked to this project**, "run untagged jobs" off. In its
   `config.toml` entry add the mount, and `gitlab-signer`'s rootless socket,
   never `gitlab-runner`'s (without a `host` the executor looks for
   `/var/run/docker.sock`, which does not exist):

   ```toml
   [runners.docker]
     host = "unix:///run/user/<gitlab-signer's uid>/docker.sock"
     volumes = ["/etc/orbit-signing:/etc/orbit-signing:ro", "/cache"]
   ```

4. Confirm `preview` and `hotfix/*` are protected branches. Otherwise the
   protected runner will not pick up the `sign_evidence` job, and the
   pipeline sits with the job stuck rather than naming the cause.

Until this setup exists, `sign_evidence` either finds no runner (no
`orbit-signing` runner registered) or stops, naming the missing file in
`/etc/orbit-signing`, and nothing publishes.

`sign_evidence` installs and downloads nothing while the key is mounted
(#1368). Its tools, cosign included, come baked into `$ORBIT_SIGNING_IMAGE`,
which ai/orbit-base-image's `publish_signing` builds and scans; pin the
digest from that job's `published-signing-digest.txt`. If the image's cosign
is not exactly the version `scripts/ci/ensure-cosign.sh` pins, the job stops
naming both versions rather than fetching one, so a cosign bump here means
rebuilding that image and re-pinning. The pin is the digest from base-image's
`publish_signing` run (first published 2026-10-10).

**Key rotation:** generate a new pair, replace the two files on the runner
host, commit the new `cosign.pub` (and keep the old public key, see the next
paragraph), then re-sign the manifest that `latest`
points at with the new key and replace its `.sig` asset. Until that third
step is done the one-line installer refuses every install and update: the
`get-orbit.sh` on `main` carries only the committed key, and nothing re-signs
a published manifest by itself (signing only runs inside a release pipeline).
Keep the old public key as a retired key, in the same commit as the new
`cosign.pub`, so no commit exists where the release carry cannot verify its
predecessor (the build before it was signed with the old key):

```sh
mkdir -p cosign-retired
git mv cosign.pub cosign-retired/YYYY-MM-DD.pub   # the day of the rotation
cp /path/to/new/cosign.pub cosign.pub
git add cosign.pub
```

`scripts/ci/carry-previous-release.sh` verifies a predecessor's pair against
`cosign.pub` first, then against each file in `cosign-retired/` in name order
(asking the verifier with `--retired-key <file name>`, one key per call; see
"Which public key is trusted" above), and the log names the file that
verified. A retired key is a public key: keep
it. Delete one only if it is compromised. A deleted key blocks only the next
release's own predecessor pair, which then fails verification and needs an entry
in `scripts/ci/carry-accepted-gap` (see "Carrying the previous build's manifest"
below). A carried pair signed by it never blocks a push: it is judged only when a
rebuild picks it, and a new commit is never a rebuild. Nothing else reads
`cosign-retired/`: `get-orbit.sh` and the release checks verify the re-signed
`latest`, not old builds.

Re-sign on the runner host in three steps, with `vX.Y.Z` the current `latest`
release. Only `gitlab-signer` can read the key, but it has no login shell and
no GitHub credential (giving it one would undo the isolation above), so you
download and upload with your own `gh` login and `gitlab-signer` only signs.

First, as yourself, download the manifest into a fresh directory:

```sh
cd "$(mktemp -d)"
gh release download vX.Y.Z -R tomlawesome/orbit -p orbit-release-manifest.json
```

Then, from that directory, copy it into a directory only `gitlab-signer` can
write, sign there as `gitlab-signer` exactly as
`scripts/ci/sign-release-manifest.sh` does (same flags, password read from
`/etc/orbit-signing/password`), and copy the signature back out.
`gitlab-signer` cannot write your directory and you cannot read the key, hence
the hand-over:

```sh
d=/var/tmp/orbit-resign
sudo install -d -m 0700 -o gitlab-signer -g gitlab-signer "$d"
sudo install -m 0600 -o gitlab-signer -g gitlab-signer orbit-release-manifest.json "$d/"
sudo -u gitlab-signer bash -c 'cd /var/tmp/orbit-resign &&
  export COSIGN_PASSWORD="$(< /etc/orbit-signing/password)" &&
  cosign sign-blob --key /etc/orbit-signing/cosign.key \
    --tlog-upload=false --use-signing-config=false --yes \
    --new-bundle-format=false \
    --output-signature orbit-release-manifest.json.sig orbit-release-manifest.json'
sudo install -m 0644 -o "$USER" "$d/orbit-release-manifest.json.sig" .
sudo rm -r "$d"
```

Last, as yourself again, upload it over the old signature:

```sh
gh release upload vX.Y.Z orbit-release-manifest.json.sig -R tomlawesome/orbit --clobber
```

The keyless `.sigstore.json` countersignature covers the manifest, not the
`.sig`, so it is unaffected. Attestations made under the old key stop
verifying, so any digest not yet published must go through validation again
after a rotation.

### Carrying the previous build's manifest (#1480, #1607)

`record_image` also saves the build before this one, its signed release
manifest and signature, as `.orbit-supply-chain/previous/`, so the launcher's
live update test can find the previous preview build by branch. After an empty
back-merge or a merged hotfix the newest `preview` pipeline recorded no build
(#2127), so a lookup by branch finds nothing until the next build; use the job
ids of the last pipeline whose `record_image` passed.
`scripts/ci/carry-previous-release.sh` does it in two calls. `--prepare` runs
before the image is pushed: it finds the predecessor, fetches its manifest and
signature, verifies them against `cosign.pub` and stages them, so a failure
stops the job before anything is published. It verifies the predecessor's own
carried `previous/` pair too, but only records the verdict: that pair is judged
when it is used (see the rebuild entry below). The second call, with the pushed
digest, moves the staged pair into `previous/` in one rename. It is fail-loud
and idempotent: a missing or mismatched predecessor fails `record_image` with
a message naming the cause, and nothing is written under `previous/`.

The predecessor is the newest successful `record_image` job on the ref, found
from the project's job list, so a pipeline that ran no `record_image` (a
schedule, a run started by hand) never hides it. Its manifest comes from that
job and its signature from the `sign_evidence` job of the same pipeline, both
by job id, so the two always belong to one build. A build whose signing finally
failed (its newest `sign_evidence` job failed, was canceled or skipped) is never
signed and so not a release: the carry skips it and carries the build before it,
the `previous/` pair of that job, fetched by its job id and verified. On a
rebuild of the digest being pushed, the predecessor's own `previous/` pair is
carried instead.

Beside the pair, `previous/` also carries that build's two launcher archives,
`orbit-launcher_linux_amd64.tar.gz` and `_arm64.tar.gz` (#1556), so
orbit-launcher's update leg never depends on `build_launcher` artifacts, which
expire after 90 days. They come from the newest successful `build_launcher`
job of the predecessor's pipeline; for a rebuild or a never-signed predecessor,
from the `previous/` of the `record_image` job whose pair is carried. Each is
kept only if its sha256 equals the carried manifest's `files` entry, and they
are carried both or neither. Leaving them out never fails the job: one line on
stderr says why (`not carrying the launcher archives ...`), and orbit-launcher
checks the sha256 itself and falls back to `build_launcher`. An API error on
them still fails, as for the pair.

`record_image` and `sign_evidence` keep their artifacts for ever
(`expire_in: never`: a few KB per release for the pair and the signature, plus
the two launcher archives, a few MB), so the next release can always read
them. A stuck preview or hotfix release recovers by an ordinary push, a
job retry or waiting, never by a hand-started pipeline or a CI variable.

A ref's first release is recognised automatically: when the whole job list
holds no successful `record_image` job on the ref, the carry logs `first
release, nothing carried`, saves nothing and passes. No variable or setting is
needed. A job list too long to search (the page cap is reached with no match)
fails instead, and is never read as a first release. The same holds when the
newest `record_image` job was never signed (its `sign_evidence` failed, was
canceled or skipped): the carry takes the build before it, and reads it as a
first release only if that job has no `previous/` pair and its own manifest is
still there. If its manifest is gone too, that is a missing build, not a first
release.

When it fails, the message names the cause:

- The predecessor's pipeline has a `sign_evidence` job (the newest one counts)
  that is still running, pending or otherwise in flight: the carry polls
  every 30 seconds (`ORBIT_CARRY_POLL_SECONDS`, a whole number of seconds from 0
  to 60; anything else fails the job naming the variable) for 20 polls, then
  fails saying it is still running. Wait for that job to finish, then run the failed
  job again.
- The newest `sign_evidence` job of the predecessor's pipeline failed, was
  canceled or was skipped: this is not a failure. That `record_image` job was
  never signed, so it is not a release, and the carry logs `record_image job N
  was never signed (sign_evidence <status>): not a release, carrying the build
  before it` and carries job N's own `previous/` pair in its place, verified like
  any predecessor pair. If job N has no `previous/` pair and its own manifest is
  still there, nothing before it was ever signed and the carry logs a first
  release, carrying nothing; if its own manifest is gone too, the carry treats
  it as a missing build, as below. A line in
  `carry-accepted-gap` for job N excuses the pair that stands in for it, never
  an API error or a `sign_evidence` job still in flight (which is waited for).
- The predecessor's pipeline has no `sign_evidence` job at all: retry that
  pipeline's `sign_evidence` job if it can be, then run the failed job again;
  the carry does not fall back to an older build.
- The predecessor's manifest or signature answered 404. The message says either
  that the job's artifacts had an expiry date and have expired (a build made
  before `expire_in: never`), or, when the job list gives no expiry date, that
  they are gone (deleted, or never kept). Either way the build before this one is
  lost. Add a line to `scripts/ci/carry-accepted-gap`, commit it through the
  normal review and push: `<ref> <record_image job id> <reason>`, for example
  `preview 123456 artifacts of the pre-#1607 build expired`. The failure message
  names the ref and job id. The carry honours the line only when the
  predecessor it found is that job on that ref, and the failure concerns that
  predecessor's own pair: a 404 on it, or a verifier that ran and rejected its
  signature. It then logs `gap accepted for record_image job N on <ref>
  (<reason>)`, carries nothing and treats the ref as a first release. A line
  never excuses the carried `previous/` pair (it is not needed: that pair is
  judged only on a rebuild, and a push escapes it), a tooling failure (see
  below), an API error or a missing `sign_evidence` job. A line for another job or ref is logged as stale and
  ignored, and a malformed line fails the job naming it. Remove the entry once
  the next release on the ref has landed. The owner may also press Keep on the
  artifacts of the one predecessor built before this change, which makes the
  entry unnecessary.
- HTTP 401 or 403 on an API call: check that the job token's allowlist
  includes this project with read jobs.
- A transport error (a curl exit other than 0 and the size cap's own 63) or an
  HTTP 408, 429 or 5xx on an API call: the carry makes at most 3 attempts,
  `ORBIT_CARRY_RETRY_SECONDS` apart (a whole number of seconds from 0 to 30,
  default 2; anything else fails the job naming the variable). Each attempt
  reads into a fresh buffer, never curl's own `--retry`, so a failed attempt's
  body can never be mixed into the next answer, and only the last attempt's body
  and status are used. When the attempts run out, the message names the status
  or curl exit, the URL and `after 3 attempts`. Run the job again once the API
  answers.
- Any other HTTP status (a redirect, or a 404 on a job list) or a job list that
  is not JSON: never retried, the carry fails at once naming the status and
  URL. The carry could not ask, which is not the same as nothing being there.
- An empty signature file (the predecessor's) fails as its own error before the
  verifier runs, naming the file. It is never a verdict, so no
  `carry-accepted-gap` line excuses it. An empty carried signature is a bad
  carried pair (see the rebuild entry below).
- A job list page whose `X-Page` is missing or is not the page asked for, or
  whose `X-Total-Pages` is greater than `X-Page` with no `X-Next-Page`: the
  carry fails saying `pagination headers missing, so the end of the list cannot
  be known: not a first release`. A dropped header is never read as the end of
  the list. Run the job again.
- An answer larger than the limit (1 MiB for an artifact, 16 MiB for a job
  list page): the carry reads at most limit + 1 bytes, whether or not the server
  declared a length, and fails naming the URL and the limit.
- The manifest and signature verify against neither `cosign.pub` nor any key in
  `cosign-retired/` (the message names every file tried), or a manifest has no
  readable image digest: the predecessor's artifacts are bad and need the owner;
  the recovery is the `scripts/ci/carry-accepted-gap` entry above, for a
  verification failure of the predecessor's own pair (or of the pair standing in
  for a never-signed one). The same failure on the predecessor's carried
  `previous/` pair never fails a push: it is only recorded.
- A tooling failure, which the message says is "not a verdict" and which names
  the tool: `cosign` could not be downloaded (`scripts/ci/ensure-cosign.sh`
  failed), `cosign` exited with a status other than 0 or 1 (for example 2, or
  127 for a missing command), `openssl` or `base64` is not installed, or the
  verifier failed before `cosign` ran (a full `TMPDIR`: its `mktemp` fails). Only a
  verifier that ran and rejected the signature counts as "does not verify";
  a tool that could not run says nothing about the signature, so no gap line
  excuses it. Fix the tool and run the job again.
- A re-run of an already-published digest whose build carried no `previous/`
  pair fails after the push.
- A rebuild (a retry of `record_image` for an already recorded commit) picks the
  predecessor's carried `previous/` pair, and that pair is bad (it does not
  verify, a half pair, a malformed digest or an empty signature): the job fails
  after the push, naming the cause and saying `push a new commit; a retry of this
  commit cannot carry`. A new commit is never a rebuild, so an ordinary push
  recovers; no gap line is needed or honoured.

## Upgrade matrix

The matrix jobs exist (#1665): `upgrade_cell` (one job per slot and shape:
latest-1 and latest-2, 10 cells, 8 minutes each), `upgrade_cell_two_hop`
(latest-3, whose 5 cells update twice through the stop, 12 minutes each: owner
decision 89a, #2113), `upgrade_cell_rollback` (latest-1 and latest-3) and
`upgrade_cell_launcher`: 18 cells in all. They start on a merge request into
`preview` (from any branch but `hotfix/*`), on `hotfix/*` pushes, and, all but
`upgrade_cell_launcher`, on a merge request into `dev` that changes a path in
`.upgrade_cell_paths` (owner decision 126a). The launcher cell runs only into
`preview` and on `hotfix/*` pushes. They run in the
`acceptance` stage, after `classify` and the build (`build_image`, or
`build_image_release` on a push). `classify` fetches the tags and adds the
`ORBIT_UPGRADE_*` slot keys to its dotenv file. The launcher job runs the
launcher update cell (#1666) as an unprivileged user. The decision is
[ADR-0040](adr/0040-upgrade-matrix-fresh-install-per-cell.md), and the skip
rule is [ADR-0053](adr/0053-upgrade-cells-stand-on-earlier-pass.md).

A failed job in a `preview` or `hotfix/*` push pipeline can be retried for 7
days without a new commit (#2063). On those two pushes the image is built by
`build_image_release`, whose artifacts, and those of `classify` and
`hotfix_promotion_gate`, are kept 7 days. Every other pipeline builds with
`build_image` and keeps the image 4 hours, as before (#832).

The matrix checks that an existing install can be updated to the candidate. It
never runs on the `preview` push, a schedule, `main` or a merge request into
any other branch.

A cell may stand on an earlier pass (#2152, owner decision 123c). `classify`
gives each cell a key: a hash of every tracked file except `docs/**`, root
`*.md`, `.github/**` and the `*.test.ts` and `*.test.tsx` files, plus each
slot's release tag and commit and the list of stable releases. A cell whose key
matches an earlier cell of the same name that passed in a merge-request
pipeline prints a SKIP line and ends green. A new stable release, a retraction
or any other change to a tracked file gives a new key, so the cell runs. A
release commit that adds only the changelog and release record does not.

- **Four cells always run on the promotion:** `upgrade_cell: [latest-1, plain]`,
  `upgrade_cell_rollback: [latest-1, rollback]`, `upgrade_cell_two_hop:
  [latest-3, plain]` and `upgrade_cell_launcher`. On a merge request into
  `preview` each stands only on a pass from a merge request into `preview`
  with the same key, so a re-push that changes no input does not repeat it.
  The other 14 may stand on a pass from any merge-request pipeline.
- **A push to `hotfix/*` runs all 18**, every time, and those passes are what
  `upgrade-proof` reads for a hotfix.
- **There is no age limit.** With the same key nothing has changed, so time
  does not matter. The jobs keep `upgrade-cells/` without expiry, and a pass
  counts as long as GitLab holds it. Seven days still applies to everything
  else in this guide.
- **The cell's own Docker counts, the host's does not.** The cells test with the
  Docker inside their pinned job image. A change to that image changes the key,
  and the Docker version is compared too: a pass stands only on the same
  version. Docker on the runner's host is neither visible nor counted.
- **Any doubt means run:** no token, a GitLab or git error, a job that is not
  `success`, a missing or unreadable proof, or a different key.
- **To force a full run,** add the `ci: rerun` label to the merge request
  (`ORBIT_REUSE=off` does the same).

A record of a pass in the package registry is only a pointer. The reader
believes GitLab's own answer for the job it names, and works out the key again
from that job's commit.

Each cell is one old release times one configuration shape. The old releases
are the last three stable tags (`UPGRADE_FROM_COUNT`, in
`scripts/ci/upgrade-versions.mjs`). The shapes are plain, mail, secrets-file,
oidc and all-keys. A cell installs the old release fresh, seeds one item and
one document, updates with the candidate's `scripts/install.sh`, then checks
that the update was accepted, that the running image is the candidate, that the
shape survived and that the item and document still read back. One more job
updates the plain shape through the launcher and has a longer budget (about 12
minutes).

### When a cell fails

A failing cell turns the promotion merge request's pipeline (or the hotfix
pipeline) red, so the merge request into `preview` cannot merge until it is
fixed. Its last log line says what failed:

```text
upgrade-cell FAIL version=v0.3.4 shape=mail step=update assertion=preflight-accepted detail="..."
```

Read the version, the shape, the step (`install`, `seed`, `shape`, `update`,
`stop` (a blocked release's first hop, below) or `assert`) and the assertion. The same line is in the cell's
`upgrade-cells/<slot>-<shape>.line` artefact and is the JUnit failure message.
To reproduce, run `scripts/ci/upgrade-cell.sh` with the environment shown in
the job (`SLOT`, `SHAPE` and the `ORBIT_UPGRADE_*` values from `classify.env`).
A failure is an update that real operators would hit, so fix the candidate; do
not rerun until it passes.

### What a SKIP line means

A cell prints a `SKIP` line and exits 0 in two cases. The first is a pass it
stands on:

```text
upgrade-cell SKIP version=v0.3.12 shape=mail reason="same inputs passed in job 1234, pipeline 567, commit 0123456789ab, key 0123456789ab"
```

The next line is that job's URL, and both are in
`upgrade-cells/<slot>-<shape>.line`. To follow it, open the URL: the job must be
green, have the same name and show the cell's PASS line in its log (or in its
`upgrade-cells/` artefacts). `classify` prints one line per cell, `run` or
`skip`, with the reason, so a cell that ran when you expected a skip says why.

The second names no job: a slot with no release to update from, or
`upgrade_cell_rollback: [latest-3, rollback]`, which runs only when latest-3 is
a blocked starting release (#2113). `upgrade-proof` accepts only the second.

`release-readiness.mjs --target main` checks all of this
(`upgrade-proof`, above), so a promotion cannot reach `main` on a SKIP that
does not lead to a real pass.

### The release list

The release manifest carries three fields: `updateFrom` (the last three stable
releases, less any blocked starting release) and `releases` (all stable
releases), newest first, then `blockedFrom` (each blocked starting release in
`releases` mapped to its stop, `{}` when there is none). They are written from the same `stableReleases()`
list the matrix uses (#1667), and the installer allows an update only from a
release `updateFrom` names; it refuses any other and names the release to
update to first. Retracted tags are in neither list. `record_image` needs the
tags fetched to write them. `promote_stable` downloads the signed manifest of
the build it promotes (from the tested commit's own pipeline), checks its signature, requires its
`imageDigest` to be the promoted digest, and refuses when its `updateFrom` is
no longer the newest three stable tags less blocked ones, when its
`blockedFrom` is not the stops of the blocked releases among the tags, or when
the manifest cannot be had. A rerun after the release's own tag exists leaves
that tag out of the list (#2107). `release-readiness.mjs`'s upgrade-matrix
check compares the same way.

### Blocked starting releases (required upgrade stops)

A release whose own update cannot work is a blocked starting release, listed
with its reason and its stop in `BLOCKED_STARTING_RELEASES` in
`scripts/ci/upgrade-versions.mjs` (#2113). Today that is v0.3.8: its own backup
refuses every started deployment (#1838), and from v0.3.11 an update takes a
backup first, so no update from it, and no rollback onto it, can work. A
blocked release stays in `releases` and is left out of `updateFrom`, with no
older release in its place: v0.3.11's `updateFrom` is v0.3.10 and v0.3.9. It
is not a retraction and does not go in `scripts/retracted-tags.json`.

The signed manifest carries each blocked release's stop in `blockedFrom`
(`"blockedFrom": {"v0.3.8": "v0.3.10"},` on one line after `releases`), and
keeps it after the blocked release leaves the last three. The installer
refuses an update from a blocked release before anything is pulled or
changed, with a non-zero exit, and names the stop `blockedFrom` gives with
its command: on v0.3.8, `ORBIT_VERSION=v0.3.10 ./update.sh` first, then the
update to the new release. Any other refused release goes through the newest
`updateFrom` release whose own window (three releases, blocked ones included)
held it, so on v0.3.11's manifest v0.3.7 also goes through v0.3.10 and v0.3.6
through v0.3.9; when none did, through the newest release in that window
that `blockedFrom` does not name, so on v0.3.12's manifest v0.3.5 goes
through v0.3.7 (a blocked one only when every release there is blocked; its
own refusal then names its stop). A malformed `blockedFrom` refuses every
update. A manifest without the field (from before it) keeps the earlier rule,
which took the stop from positions.

While a blocked release is in the last three, its `latest-3` cells have two
hops: the candidate's direct update must be refused with nothing changed, the
old release still running and its data readable, no install backup, staging
folder or backup file left behind, and naming the stop's command; then the
stop's own installer updates to the stop (the `latest-1` release, pinned with
`ORBIT_CHANNEL=<tag>` as the old install is), and the document and its page
preview are read back; then the candidate updates as in every other cell.
Their failures report `step=update` (`direct-update-refused`,
`refusal-names-stop`, `refusal-changed-nothing`, `refusal-left-app-running`)
or `step=stop` (`stop-release-named` and `stop-tree-fetched` are
`step=install`; `stop-update-exited-0`, `stop-version-applied`, then the
seed's own id such as `preview-readable`, else `stop-readback-exited-0`). The
`latest-1` and `latest-2` cells are unchanged.

The seed has the app draw the document's page preview and records its sha256
(`step=seed assertion=preview-drawn` when it cannot); every readback checks
the preview byte for byte (`preview-readable`). The rollback cell,
`upgrade_cell_rollback`, runs for `SLOT` `latest-1` and `latest-3`; `latest-3`
SKIPs, naming #2113, unless its release is blocked. Then it updates to the
stop as above, and the candidate's failing update must roll back onto the
stop: its image running, `.env-orbit` and `scripts/` byte for byte the stop's
(`step=assert assertion=stop-files-restored`), and the data read back.
`ORBIT_PROMOTE_SKIP_UPDATE_PATH=1` skips the check for local runs and tests
only; it is refused in CI (#2042).

## Stable promotion (on GitLab)

Promotion is a manual GitLab CI job, `promote_stable` in `.gitlab-ci.yml`. It
only appears, as a manual step, on a pipeline running on `main`: the push to
`main` (which starts nothing else, #1546) or one you start yourself on `main`.
A pipeline on any other branch has no such
job, and `promote-stable.sh` refuses to run off `main` as well (#1564), so
only someone who can press a manual job on protected `main` can promote.
Nothing runs it automatically: accepting a release is a human decision.

It needs no input (#1482). The digest it promotes is the one GHCR's
`:sha-<tested commit>` tag names. The tested commit is `main`'s head, or, when
`main`'s head is the Merge button's merge commit with the same files as the
commit merged in, that merged-in commit (#1640). Pressing the button on the
pipeline for `main`'s head is the acceptance; the checks below hold the digest
to the same standard a typed one meets.

An optional `PREVIEW_DIGEST` job variable (`sha256:<64 hex>`) still
overrides that, for a re-run against a digest you name: it must then equal
both tags as well. The job log says which route chose the digest, and prints
it.

To run it:

1. Deploy the accepted preview digest and complete release acceptance.
2. Merge the `preview` -> `main` merge request once acceptance is done.
3. Open the pipeline that merge started on `main`
   (the project's pipelines page on the GitLab host, filtered to `main`), find the
   `promote_stable` job and click Run.


The job (`scripts/ci/promote-stable.sh`) then does the following, in order:

1. If `PREVIEW_DIGEST` is given, checks it is `sha256:<64 hex>`.
2. Finds the tested commit: `main`'s head if GHCR has `:sha-<main HEAD>`.
   Otherwise `main`'s head must be a two-parent merge commit whose second
   parent has a `:sha-` tag and whose files (tree) are identical to
   `main`'s; that parent is then the tested commit. Anything else, such as a
   squash, a rebase, an octopus merge or a merge that changed files, is
   refused.
3. Resolves GHCR's `:preview` tag and `:sha-<tested commit>` tag. With no
   `PREVIEW_DIGEST`, the `:sha-<tested commit>` digest is the one promoted,
   and the job refuses if that tag does not exist, or if the pipeline you
   pressed it in is not for main's current commit. It then confirms both
   tags equal the digest. It refuses if `preview` has moved on, or the
   digest never reached the tested commit.
4. Checks that everything the image says about its own version agrees. It
   reads the image's `org.opencontainers.image.version` and `.revision`
   labels, its `io.github.tomlawesome.orbit.release-stage` and
   `.source-branch` labels, its embedded `/opt/orbit/VERSION`,
   `/opt/orbit/REVISION` and `/opt/orbit/CHANNEL` files, and its `--version`
   output, and refuses if any of them disagree.
5. Recalculates the expected version with `scripts/calculate-version.mjs` for
   the image's channel (`hotfix` if its source branch is `hotfix/*`,
   otherwise `preview`) and refuses if it disagrees with the image's own
   version label.
6. Refuses to go on if `CHANGELOG.md` has no non-empty `## [X.Y.Z]` section
   (#1704): a tag pushed without notes would fail the GitHub release step
   after the image is already public.
7. Refuses if the GitLab tag `vX.Y.Z` already exists: a version does not
   ship twice.
8. Runs `scripts/stable-promotion-policy.mjs`, which refuses unless the
   image's revision is an ancestor of both `main` and its source branch and
   the tree at that revision exactly matches `main`'s tree.
9. Refuses if `ghcr.io/tomlawesome/orbit:vX.Y.Z` already resolves in GHCR,
   unless it already resolves to the exact digest being promoted, in which
   case the job carries on from there: it skips step 10 and still checks both
   tags hold that digest before step 11. This lets a rerun finish a
   promotion that failed after tagging GHCR but before creating the GitLab
   tag (for example, an expired `GITLAB_RELEASE_TOKEN`).
10. Tags that exact digest `vX.Y.Z` and `latest` in GHCR, by digest, without
   rebuilding anything (`latest`, not `stable`: `install.sh` defaults
   `ORBIT_CHANNEL` to `latest`).
11. Creates the annotated tag `vX.Y.Z` on the tested commit through the API.
    Its message ends with a `Tested on: <branch>` line naming the image's
    source branch (`preview` or the `hotfix/*` branch).

GitLab's push mirror carries the new tag to GitHub within minutes.
`.github/workflows/release-on-tag.yml` there watches for `v*` tags and runs
`gh release create --verify-tag`, so the GitHub Releases page keeps working
for the public. A stable release's body is the version's `CHANGELOG.md`
section plus a compare link to the previous stable tag, made by
`scripts/release-notes.mjs`; there is no hand step. GitHub makes no decision of
its own, except that it refuses a tag that is not a plain `vX.Y.Z` before
publishing anything (#1848). It verifies first, then publishes: the release is
created as a draft only after the manifest and launcher checks pass, the files
are attached, and only then is it published, so a failed check leaves no
half-made public release. If a release for that tag already exists it is not
created again. The workflow reads the
`Tested on:` line to find the pipeline whose launcher, manifest and signature
it attaches, so a hotfix release gets its files without anyone fetching them
by hand (#1640). A tag made before that line existed falls back to searching
the mirrored branches.

### Countersign the release (#1075)

Straight after `promote_stable` finishes, add the second signature:

1. Open the **Countersign a stable release** workflow in the GitHub Actions
   tab: https://github.com/tomlawesome/orbit/actions/workflows/countersign.yml
2. Click **Run workflow** and enter the release tag, for example `v0.3.0`.


It resolves the release's digest in GHCR and the tag's commit. Then it checks
GitLab's key-based evidence for them with the same shared verifier every
publishing hop uses, and refuses if that fails. Only then does it sign the
digest keyless and check the new signature.

Why it exists: `sign_evidence` signs automatically with a key on the
`orbit-signing` runner host. Whoever controlled that host could also push to
the registry, and sign whatever they pushed. The countersignature can only be
started from the owner's GitHub login, so a bad release needs two separate
break-ins on two hosts. Previews don't get one: a preview is for testing, not
for trusting.

Three limits:

- **Within seven days.** The verifier refuses evidence older than seven days,
  so countersign right after promoting.
- **Needs `main`.** GitHub only offers the workflow once the file is on
  `main`, so it's available from the first stable release that contains it.
- **Not a release published before #1824.** Its attestation was never copied
  to GHCR, so the workflow refuses it as missing. Re-publish it first, then
  countersign (see "The release handoff (#1824)" above).

### Check both signatures on a release

A stable release is only trustworthy if **both** signatures verify. Treat
either one missing as a reason not to use it. Each `cosign verify` below
proves that the named image was signed by the expected party and has not
changed since. With
[cosign](https://docs.sigstore.dev/cosign/system_config/installation/):

```sh
# 1. The owner's keyless countersignature, made on GitHub.
cosign verify ghcr.io/tomlawesome/orbit@sha256:... \
  --certificate-identity-regexp '^https://github.com/tomlawesome/orbit/' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com

# 2. GitLab's key-based validation evidence, with the committed cosign.pub.
#    The publish workflow copies it to GHCR with the image (#1824); releases
#    published before that have it only in the GitLab registry.
cosign verify-attestation --key cosign.pub \
  --type https://tomlawson.io/attestations/orbit-validation/v1 \
  --insecure-ignore-tlog=true \
  ghcr.io/tomlawesome/orbit@sha256:...
```

A user's own machine runs the first of these checks automatically: see "The
launcher and signed release manifest" below.

## The launcher and signed release manifest (ADR-0031)

A user's first command,
`curl -fsSL https://raw.githubusercontent.com/tomlawesome/orbit/main/scripts/get-orbit.sh | bash`,
installs a signed launcher, not just a signed image. This is what makes that
possible.

**The manifest.** Every `preview`/`hotfix/*` pipeline's `record_image` job
writes `orbit-release-manifest.json`. It lists the version, channel, Orbit
commit, the image's repository and digest, the launcher pin
(`launcher/pin.json`'s tag and commit), and the sha256 of every file shipped
alongside it: the two launcher archives, `install.sh` and `get-orbit.sh`. It
is one statement, "this launcher and these scripts go with this image",
covering all of them at once. One signature per file would prove each file is
ours without proving they belong together.

`sign_evidence` signs the manifest the same way it attests the image: a
cosign key-based signature of the file, with the same committed key and no
transparency log, written to `orbit-release-manifest.json.sig`. Every
consumer checks it two ways, with cosign and with
`openssl dgst -sha256 -verify`, through the one shared script,
`scripts/ci/verify-release-manifest.sh`.

**Where it travels.** Only `release-on-tag.yml` publishes these files. It
downloads the manifest, its `.sig` and the two launcher archives from the
`handoff-<commit>` release GitLab published in the handoff repository for the
commit a stable tag points at (see "The release handoff"), checks them,
checks each file's sha256 against the manifest, and attaches them to the
release. It never rebuilds anything. It uploads `install.sh` and
`get-orbit.sh` from its own checkout, which is safe only because that is a
checkout of the exact tested commit: the same commit SHA can only ever mean
the same file bytes, and the workflow's file check proves that rather than
assuming it.

`publish-from-gitlab.yml`, which runs automatically on every push to
`preview` or a `hotfix/*` branch, only copies the tested image digest to
GHCR. It never publishes the launcher, manifest or a release (owner
decision, 2026-09-24, #1107 option 21a), and holds `contents: read` only, in
every job: since #1824 it reads the handoff from the separate public handoff
repository, which needs no write access, and never writes there. There is no
automatically published preview launcher; a preview install needs a
verified manifest handed to `install.sh` directly, via
`ORBIT_RELEASE_MANIFEST`.

**Second signature.** Straight after countersigning a stable release's image
(above), the **Countersign a stable release** workflow also countersigns the
manifest. It downloads the manifest and `.sig` already on the release, checks
them, refuses if the manifest names a different image digest than the one it
just countersigned, then signs the manifest keyless
(`cosign sign-blob --bundle`) and uploads
`orbit-release-manifest.json.sigstore.json` to the release. Preview releases
never get this bundle: a preview is for testing, not for trusting.

**What a user's machine checks.** `scripts/get-orbit.sh` downloads the
manifest and `.sig` for the requested stable channel (`latest`, the default,
or a `vX.Y.Z` pin), checks the signature with `openssl` against a key built
into the script, downloads the launcher archive and `install.sh`, checks
their sha256s against the manifest, and only then runs the launcher.
`ORBIT_CHANNEL=preview` refuses at once, before any download, with a message
pointing at `ORBIT_RELEASE_MANIFEST` for a preview install instead. If
`cosign` is installed, `get-orbit.sh` also checks the keyless
countersignature bundle, and refuses without one: the self-fetch path is
stable-only, so the bundle is always expected. `install.sh` run on its own
does the same manifest fetch, check and stable-only restriction for whichever
channel it is given, so a direct run is signature-checked too, although
the launcher is the only supported install entry (ADR-0031, amendment
2026-10-04). Passing `ORBIT_RELEASE_MANIFEST` directly still works
for any channel, including `preview`; only the self-fetch is restricted. It does not check the manifest's signature itself; [Installing a preview build](installing-preview.md) gives the checks to run by hand first.

**Key fingerprint.** The key built into `get-orbit.sh` and `install.sh` is
`cosign.pub`, byte for byte; a test fails if either drifts. To check the
fingerprint yourself:

```sh
openssl pkey -pubin -in cosign.pub -outform DER | openssl dgst -sha256
```

```
SHA2-256(stdin)= ed183527165c366de2a4005d8b20c3df687ea2e35d488de7961806867c9d1a11
```

**Rotation.** Follows "Key rotation" above, plus one thing specific to the
launcher path: the scripts on `main` only accept manifests signed after the
rotation, since they carry only the current key. `latest` carries a
manifest signed under the current key only once the re-sign step above is
done. A user who pins an older
`ORBIT_VERSION` must also fetch `get-orbit.sh` from that version's own tag
(`…/orbit/vX.Y.Z/scripts/get-orbit.sh`), which still carries the key that
release was actually signed with. That holds only for releases left signed
under their original key: the release that was `latest` at rotation was
re-signed in "Key rotation" above and now verifies only with the current key,
so its own tag's `get-orbit.sh` (old key) refuses it; pin that release with
`main`'s `get-orbit.sh` instead.

**A limit worth stating plainly:** on the `latest` channel there is no
freshness check. Whoever controls what `get-orbit.sh` downloads from could
serve an *older*, correctly signed release instead of the newest one. A
signature proves a release is real, not that it is the newest. Pinning to a
specific release closes this, but the variable depends on which script is
doing the fetching: `get-orbit.sh` reads `ORBIT_VERSION=vX.Y.Z`; `install.sh`
has no such variable and is instead pinned by setting
`ORBIT_CHANNEL=vX.Y.Z` directly (the default is `latest`). Either way, the
script refuses a manifest whose own `version` field does not match the pin,
so an older release can only be installed by asking for it by name, never
served silently in place of a newer one. See `docs/installer-guarantees.md`
for the full list of what is and is not checked.

### Orbit and launcher release order (#1231)

Orbit and orbit-launcher each release from their own pipeline, and each reads
something the other produced. Release them in this order, every time, so
neither side waits for the other (the v0.3.0 train lost an evening to each
waiting for the other's release):

1. **The Orbit change the launcher needs lands on Orbit's `dev` first.** The
   launcher does not wait for an Orbit release.
2. **The launcher tags from its own `dev`** (`vX.Y.Z`) once that change is on
   Orbit's `dev`.
3. **Orbit pins the tag.** `scripts/bump-launcher-pin.sh` writes the tag and
   its commit into `launcher/pin.json`; that change lands on Orbit's `dev`
   like any other. `build_launcher` builds the two archives from the pinned
   tag, and `record_image` copies the pin's tag and commit into the manifest.
4. **One `dev` -> `preview` run.** It produces the pair the launcher proves
   against.
5. **The launcher proves against that preview's manifest and signature**: its
   live job reads them from that `preview` pipeline, not from a release.

What each side reads:

| Side | Reads | From |
| --- | --- | --- |
| Orbit | the launcher tag and its commit | `launcher/pin.json` (written by `scripts/bump-launcher-pin.sh` from the launcher's tag) |
| Orbit | `orbit-launcher_linux_amd64.tar.gz`, `orbit-launcher_linux_arm64.tar.gz` | `build_launcher`, built from the pinned tag |
| Launcher | `orbit-release-manifest.json` | the `record_image` job artifact of the `preview` pipeline (`.orbit-supply-chain/orbit-release-manifest.json`) |
| Launcher | `orbit-release-manifest.json.sig` | the `sign_evidence` job artifact of the same pipeline (`.orbit-supply-chain/orbit-release-manifest.json.sig`) |

"The `preview` pipeline" is the newest one whose `record_image` job passed: after
an empty back-merge or a merged hotfix the newest pipeline has neither file
(#2127).

The launcher never needs an Orbit release to tag, and Orbit never needs a
launcher run to promote: the launcher's proof follows the preview run rather
than gating it.

## Required CI/CD variables

The owner creates these under GitLab Settings > CI/CD > Variables, masked,
protected (the jobs only ever run on a protected ref):

- `GITHUB_HANDOFF_TOKEN` -- a fine-grained GitHub token for the
  `orbit-handoff` repository only, Contents read and write, with an expiry.
  Read by `handoff_to_github`; see "The GitHub handoff token".
- `GITHUB_HANDOFF_REPO` -- `<owner>/orbit-handoff`, the handoff repository
  (not a secret; masking is optional). Read by `handoff_to_github`.

- `GHCR_PUBLISH_TOKEN` -- a GitHub token (fine-grained or classic) scoped to
  `write:packages` only. Nothing else: it can push and tag container images
  in GHCR and cannot read or write repository code, issues or releases.
- `GITLAB_RELEASE_TOKEN` -- a GitLab project access token on `ai/orbit`,
  Maintainer role, `api` scope, named `release-tagging`. It is what lets the
  job create the tag through the API; a lower role or a `read_api`-only scope
  cannot.

Set Environment scope = `release-tokens` on both of these variables and mark
both Protected (#2041). `promote_stable` is the only job in that environment,
so no other job receives them.

Promotion to `preview` does not wait on the nightly browser run, and does not
run the full browser set either (owner answer 125, #1763): the push to
`preview` runs `smoke` in its two chunks, the kept journeys and `screens_chromium`, and that run is
the promotion proof. `rig_chromium`, `rig_firefox`, `rig_webkit`,
`rig_webkit_phone` and `film_webkit` run in the nightly browser pipeline only. The `dev -> preview`
merge request runs the quick checks only. `ORBIT_REUSE_TOKEN`
(read-only, unprotected, masked, environment scope `ci-read-tokens`, so only the
jobs that read it receive it -- see "Who starts a pipeline, and where it runs"
in `docs/quality-strategy.md`) is still read by the jobs that look up earlier
pipelines' evidence.

No token is ever a command-line argument or printed: the GHCR token is
piped to `docker login` on stdin, and the GitLab and GitHub handoff tokens
travel to `curl` as a header file. Rotate any of them by replacing the CI/CD
variable; nothing else needs to change.

The signing key material is stricter still. It is not a CI/CD variable at
all, but files on the `orbit-signing` runner's host that only the signing
job's runner mounts; see "Validation evidence and the publication split"
above.

Never create these, and delete any that exist:

- `COSIGN_PUBLIC_KEY`, or any other `COSIGN_*` variable. The release key is
  the committed `cosign.pub`; every verifier refuses to run while
  `COSIGN_PUBLIC_KEY` is set, even empty (see "Which public key is trusted").
- `ORBIT_PUBLISH_REHEARSAL` or `ORBIT_REHEARSAL_PUBLIC_KEY`. Only
  `scripts/ci/publish-rehearsal.sh` sets them, for its own steps; set
  anywhere else they make the verifiers refuse.

## Supported install targets

The operator tooling supports installing v0.3.0 and later; earlier published
releases, and the retracted v1.0.0 to v1.2.0 tags, are not supported install
targets
([ADR-0016](adr/0016-release-identity-and-installer-era-boundary.md)), and the
installer refuses them. Pinning a version tag requires
the image's own embedded version to name that release, so a moved tag cannot
pass an image off as a version it is not. Moving tags such as `preview` make
no version claim and are unaffected; `latest` always points at the newest
promoted release.

Tags can move; digests cannot. Compose does not default to any discovery tag.
Always set `ORBIT_IMAGE` to the accepted digest, and record that digest.
