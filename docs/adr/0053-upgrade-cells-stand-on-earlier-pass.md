# ADR-0053: An upgrade cell may stand on an earlier pass with the same inputs, checked against GitLab's own job

**Status:** Accepted (owner 123c on #2152, 2026-12-23)
**Date:** 2026-12-24
**Replaces:** [ADR-0040](0040-upgrade-matrix-fresh-install-per-cell.md)
decision 7 (the skip rule), and owner decisions 59a (all cells run on the
promotion merge request) and 60a (rerun only when a listed path changed)
**Relates to:** [ADR-0028](0028-ci-reuse-keyed-on-tested-artefact.md) (reuse
keyed on the tested artefact; its seven-day limit does not apply to these
cells); [ADR-0020](0020-validation-evidence-binds-digest-and-policy.md)
(seven-day evidence); [ADR-0052](0052-ci-test-chunks.md) (the same family: a
result cache keyed on inputs); owner decisions 89a (12 minutes for the
two-hop job) and 126a (cells start on a `dev` merge request that touches the
path list), which stand; #2152, #1665, #1752

## Context

The 18 upgrade cells cost about 92 runner minutes on every promotion
merge request, and again after any later push to it. ADR-0040 decision 7 and
decision 60a let a cell skip when none of a list of paths changed since the
last passed pipeline. That list is not wide enough to be proof. The image
ships `scripts/backup.sh`, `scripts/restore.sh` and `scripts/update.sh`, and an
update runs all three, but none was on the list. Neither were `Dockerfile`,
`package.json`, `pnpm-lock.yaml`, or the startup, health and sign-in code in
`src/` and `web/`. An update that fails loses data or leaves users down, so a
guess at the inputs is not acceptable as proof.

The built image cannot be the key either. ADR-0028 keys on the image content
ID, but two commits with the identical tree built images with different
content IDs, so that key never matches across commits.

A flag, `ORBIT_UPGRADE_MATRIX=false`, also made every cell print SKIP when
none of nine patterns had changed since the newest stable tag, even on a
change under `drizzle/`. It is gone.

## Decision

The pattern is a content-addressed result cache (Bazel's action cache, Nx's
computation hash): a key over everything the cell tests, a lookup by key, and
a check of the recorded result against the system that ran it.

1. **What the key is made of.** Per cell, a SHA-256 over:
   - the cell (job name, slot, shape);
   - all three slots' release tag and the commit the tag points at;
   - the ordered list of stable releases the release manifest is written from;
   - the mode, object id and path of every tracked file except the deny-list.

   The default is everything, so a file nobody thought about is in the key.
   That includes the startup, migration, health and storage code, `drizzle/`,
   the `Dockerfile` with its base image digest, the lock file, every installer
   and backup script, the cell scripts and shapes, `tests/oidc/`,
   `launcher/pin.json`, `scripts/retracted-tags.json`, and `.gitlab-ci.yml`
   with the digest-pinned job image it names. A new stable release, a
   retraction or a moved tag changes the key of every cell.
2. **What the key leaves out.** Exactly `docs/**`, root `*.md`, `.github/**`,
   `**/*.test.ts` and `**/*.test.tsx`. An entry is admissible only when
   `.dockerignore` keeps it out of the build context and no cell script reads
   it; a test holds the list to both. Root `*.md` is kept out of the build
   context for this reason, so the release commit (`CHANGELOG.md`,
   `docs/releases/vX.Y.Z.md`) does not change the key.
3. **What is outside the key, and why that is acceptable.** The old releases'
   images and files as published (fetched by tag and digest), the sidecar
   images they pin, the ClamAV signature download, project-level CI variables
   such as the registry mirror, the runner host and anything a build step
   pulls that the lock file and the base digest do not pin. An omission here
   can only matter if it changes the result without changing the key. Four
   cells run on the first merge request into `preview` with a given key
   (decision 6), so such a change shows there if it came before that run. One
   that comes later, with the key unchanged, is not seen until the key next
   changes. Anything under `scripts/`, `ci/` or `.gitlab-ci.yml` reruns the
   cells, which costs a run and never gives a stale pass.
4. **A record is only a pointer.** A passed cell uploads a small record to the
   project's generic package registry (package `upgrade-cell-pass`, version the
   key, file `<cell>.json`). Any job on any branch can write one, so it is
   believed for nothing but a job id. The reader asks GitLab about that job.
   A cell skips only when all of this holds:
   - the job is in this project, has exactly this cell's name and is `success`;
   - its pipeline is a merge-request pipeline, where no caller can set
     variables (readiness also accepts a hotfix's own push pipeline, decision
     10: a protected branch, the tip's own tree, and no pass stood on);
   - its own artefacts hold this cell's `upgrade-cell PASS` line for the same
     release and shape, and a proof file naming this key, that job, its
     pipeline and commit, and a Docker version;
   - the key the reader computes itself from that job's commit equals its own;
   - for the four cells in decision 6, on a merge request into `preview`, the
     pass came from a merge request into `preview`;
   - the Docker version matches (decision 5).

   `.gitlab-ci.yml` and every cell script are in the key, so a commit that
   matches carries the real job and the real scripts. A wrong or forged record
   can only cause a run.
5. **Docker.** The cells test with the Docker inside their own pinned job
   image (`dockerd` of `ORBIT_ACCEPTANCE_IMAGE`), not the Docker of the runner's
   host. A change to that image changes the key, because `.gitlab-ci.yml`
   pins it by digest. The proof also records the version of that `dockerd`,
   and the cell compares it with its own before the daemon starts: a different
   or unreadable version means the cell runs. Docker on the runner's host is
   neither visible nor counted.
6. **Four cells always run on the promotion.** `upgrade_cell: [latest-1,
   plain]`, `upgrade_cell_rollback: [latest-1, rollback]`,
   `upgrade_cell_two_hop: [latest-3, plain]` and `upgrade_cell_launcher`, one
   per distinct code path, on the release's own image. On a merge request into
   `preview` each may stand only on a pass from a merge request into
   `preview` with the same key, which keeps 60a's intent that a re-push that
   changes no input does not repeat them. The other 14 differ from one of
   these only in shape or in the release they start from, and may stand on a
   pass from any merge-request pipeline with the same key.
7. **A push to `hotfix/*` runs all 18.** A pipeline that is not a merge request
   into `dev` or `preview` never skips a cell, and never reads a record. Those
   18 passes are the hotfix's upgrade proof: readiness reads them from that
   push pipeline (decision 10).
8. **No age limit, and the proof is kept without expiry.** A pass counts for as
   long as its key matches and GitLab still holds the job's proof file. The
   owner's reasoning: if nothing has changed, time does not matter. These
   jobs keep their artefacts without expiry for that reason; nothing bulky may
   be added to them, because GitLab gives a job one expiry. If the proof is
   gone, the cell runs. For everything else (image scans, sidecar scans,
   validation evidence, the jobs readiness reads) seven days stands.
9. **Any doubt means run.** No token, a GitLab or git error, missing tags, a
   missing or unreadable record or proof, a job that is not `success`, the
   `ci: rerun` label, `ORBIT_REUSE=off`, or any check above failing: the cell
   runs. A crash in the verdict step runs the cell, and a failed lookup never
   fails `classify`. The cell scripts also refuse their `UPGRADE_CELL_*` test
   overrides when `CI` is set.
10. **Readiness checks it.** `release-readiness.mjs --target main` has a
    check, `upgrade-proof`. It reads the cells where they ran on exactly the
    files `preview` holds (the tested commit, as stable promotion finds it,
    #1640). The merged merge request whose merge commit is `preview`'s tip is
    taken first. If its own pipeline ran cell jobs, they are read there. If it
    is a `hotfix/*` merge request, which runs none (#2066, 70a), they are read
    from the push pipeline of that branch at the merge's second parent, and
    only when that parent has the tip's tree; there every cell must show its
    own PASS, and the pipeline must have run on the protected branch. If it is
    a back-merge from `main` that ran none, the same rule is applied to its
    first parent, and only when that parent has the tip's tree; at most three
    such merges are walked, a hotfix's merge counted. A merge that changed
    files and ran no cell proves nothing and is refused. In the pipeline so
    found, every cell's latest job must be `success` and show its own PASS line,
    or a SKIP whose named job is itself `success` in a merge-request pipeline, has the
    cell's name, the named pipeline and commit, a PASS line for the same
    release and shape, and a proof with the same key. The release in either
    line must be the one in the cell's slot when readiness runs. For the four
    in decision 6 the named job must also be from a merge request into
    `preview`. The one SKIP that names no
    job is `upgrade_cell_rollback: [latest-3, rollback]` when latest-3 is not a
    blocked starting release (#2113), and readiness confirms that itself.
    Anything missing or unreadable fails, naming the cell and the job at
    fault. The check has no age limit. `upgrade-matrix` keeps its slot and
    release-list checks and loses its two flag checks.

`.upgrade_cell_paths` stays, but only as the trigger that starts the cells
early on a merge request into `dev` (126a). It is no longer proof of anything.
`repair_journeys` and `launcher_install_compat` are not included: they still
key on the image content ID.

## Consequences

- A promotion whose batch's cells already passed on a `dev` merge request, with
  only release notes added since, runs about 21 minutes of cells instead of 92,
  plus a few minutes for the skipped jobs to start. The first pipeline that
  builds a batch's source still runs every cell.
- A skipped cell is a job that starts and ends: the SKIP line names the job it
  stands on, so a person can follow it (see `docs/releasing.md`).
- Any change to a tracked file outside the deny-list reruns every cell, so a
  change to a CI script reruns all 18.
- A hotfix through `preview` and a late back-merge no longer need a new
  promotion to pass `upgrade-proof`.
- The package registry and the proof files become part of the release path.
  Neither is trusted: losing either only costs runs.

## Alternatives considered

- **Cells as chunks in the shared tool (ADR-0052).** A chunk cannot read a
  parent job's artefacts, and the cells need the image and the launcher archive
  from the parent pipeline. The slot tags are read from git tags when the
  pipeline runs, so no tracked file holds them, and the tool's per-image tool
  versions would give a stale pass when a release is added.
- **Widening the path-diff gate to count passes from merge requests into
  `dev`.** About 40 lines and the same saving, on the list shown above to be
  too narrow.
- **The image content ID as key (ADR-0028).** It differs between commits with
  the same tree, so it never matches.
- **A seven-day limit.** The owner removed it: with the same key nothing has
  changed, so age tells nothing.
