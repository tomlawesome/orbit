# ADR-0052: Orbit's tests run in CI as named chunks whose inputs are generated

**Status:** Accepted (owner 44a on ai/agent-infra#246, 2026-12-20)
**Date:** 2026-12-21
**Follows:** the shared decision "CI in small chunks, rerun only when their
inputs change" (ai/agent-infra, `docs/decisions/ci-chunks-and-fingerprints.md`)
**Relates to:** [ADR-0028](0028-ci-reuse-keyed-on-tested-artefact.md) (reuse
keyed on the tested artefact, which chunk records will replace for these
jobs); #2128

## Context

Orbit is the pilot for the shared decision: numbered test shards become named
chunks, and later a chunk whose inputs have not changed is skipped. The reasons
and the rules are there and in the tool's `scripts/chunks/SPEC.md`; this ADR
records only what is particular to Orbit.

A chunk is skipped on the word of its input list. A file missing from the list
is a stale pass: the chunk stays green while something it depends on changed.
A file too many only costs a rerun.

## Decision

1. **`ci/chunks-manifest.yml` lists the chunks and `ci/chunks-jobs.yml` holds
   their jobs.** The tests of a chunk are chosen by hand; the rest is
   generated, and `chunks_inputs_check` fails the pipeline when either file is
   stale. It runs on merge requests and batches, not on the landings that
   repeat an already checked tree.
2. **Input lists are generated, never edited.** The shared decision has
   languages other than Go declare theirs. `scripts/ci/chunks-inputs.mjs`
   instead follows what each test imports, names, runs and starts, because
   Orbit's scripts tests reach hundreds of files that nobody would keep listed
   by hand. The script's header states the rules.
3. **A computed name fails.** An import, package script or load with a computed
   name stops the generator, unless the file says what it reads on a
   `chunk-inputs:` comment line. A test file Vitest would run and no chunk
   claims fails the check too. A folder a test names is listed whole, but one
   it reaches by a computed name, or a file list it gets from git, is not seen:
   see Consequences.
4. **When in doubt, list it.** A template such as `scripts/${name}` lists every
   file it could mean.
5. **The CI files are not listed for the job's own sake.** The chunks tool puts
   each chunk's own expanded job in its fingerprint. Listing
   `ci/chunks-jobs.yml`, which names every test file, for every chunk would
   rerun all of them whenever one gained a test. A chunk whose tests read a CI
   file does list that file, and `test:node:whole-tree` lists everything;
   `ci/chunks-manifest.yml` shows which. The scripts a job runs are listed, for
   the chunks whose job runs them.
6. **The tools come from one test image, pinned by digest**
   (`ci/test-image/Dockerfile`), with a second target that adds the Docker
   client for the docker chunks. No chunk installs a system package at run time
   once the image is switched on.

The pattern is content-addressed test caching, as Bazel and Nx do it.

## Consequences

- **Not found by reading:** a path a test builds from variables alone, and files
  it finds by walking a folder or through `git ls-files` or `git grep`. Each
  needs a `chunk-inputs:` line. Running a chunk with only its listed files
  (SPEC 9.5) catches a missing read, but not a search that simply finds less, so
  the runs done by hand for #2128 also logged every look at a removed file or a
  folder that held one.
- **`test:node:whole-tree` runs on every change.** It holds the tests that cover
  every tracked file; they declare `**`, and the chunk's one input is `**`.
- **Some chunks rerun on most changes.** `test:node:scripts`, `test:node:ci`
  and `test:node:unit` list most of the repository. They hold tests that read
  whole directories, and they reach `design/` through the mock-up server the
  browser configuration starts, so a new mock-up reruns them. Splitting those
  tests out is the way to narrow them, not shortening the list.
- Adding a test file means running `node scripts/ci/chunks-jobs.mjs`, then
  `node scripts/ci/chunks-inputs.mjs`, and committing both files.
- Skipping stays off until the shared tool's plan job is adopted (#2128, step
  3). Until then every admitted chunk runs in full.

## Alternatives considered

- **Lists kept by hand.** The shared default. The first stripped runs found
  missing files even in generated lists; a hand-kept list of up to several
  thousand files would go stale unseen.
- **Skip by changed path (`rules: changes`).** The same list in another place,
  with nothing to prove it complete, and no memory of what already passed.
- **Vitest's `--changed`.** It follows imports only: not files read at run
  time, shell scripts, migrations or fixtures.
