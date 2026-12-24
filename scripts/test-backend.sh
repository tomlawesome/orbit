#!/usr/bin/env bash
set -Eeuo pipefail

repo_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$repo_dir"

# ORBIT_TEST_PHASE (#1831) splits the run so CI can do the static checks and
# the web build (`checks`) in one job and the tests (`tests`) in another.
# Unset or `all` runs both, in the order below, so a local run is unchanged.
phase="${ORBIT_TEST_PHASE:-all}"
run_checks=false
run_tests=false
case "$phase" in
  checks) run_checks=true ;;
  tests) run_tests=true ;;
  all) run_checks=true; run_tests=true ;;
  *)
    echo "test-backend: unknown ORBIT_TEST_PHASE '$phase'; use checks, tests or all." >&2
    exit 1
    ;;
esac

# The document tests check and draw PDFs with the real poppler tools (#1436).
# Without them 16 tests fail with errors that never name the cause, so stop
# here with one that does (#1793). CI installs both before it calls this.
if [[ "$run_tests" == true ]] && { ! command -v pdfinfo > /dev/null 2>&1 || ! command -v pdftoppm > /dev/null 2>&1; }; then
  echo "test-backend: pdfinfo and pdftoppm (poppler) are not installed; the document tests need them. Install poppler-utils and fonts-liberation, then run again." >&2
  exit 1
fi

# One line when the host is already busy (#1864); never fails the run.
if [[ "$run_tests" == true ]]; then
  bash "$repo_dir/scripts/test-load-warning.sh"
fi

# scripts/greenmail-roots.test.mjs (#1489) reads the GreenMail sidecar image by
# tag and never builds it, so the build happens here, before the suite, as
# fast_docker does in CI. No reachable daemon (or ORBIT_TEST_SKIP_DOCKER set):
# no build, and the test skips and says so. A failed build stops the run: the
# Dockerfile is code under test. The harnesses that copy this script into a
# scratch repository (test-backend-*.test.mjs) carry no tests/greenmail.
if [[ "$run_tests" == true && -z "${ORBIT_TEST_SKIP_DOCKER:-}" && -f "$repo_dir/tests/greenmail/Dockerfile" ]] && docker info > /dev/null 2>&1; then
  docker build -q -t orbit-greenmail-roots:local "$repo_dir/tests/greenmail" > /dev/null || {
    echo "test-backend: building tests/greenmail (the GreenMail sidecar image, #1489) failed; see the docker output above." >&2
    exit 1
  }
fi

# The lockfile guard (#901): catches the pnpm 11 -> 12.3.4 handoff writing an
# @pnpm/exe block back into the lockfile. Runs via `node --test`, not Vitest --
# see vitest.config.ts's exclude entry for why.
#
# Fatal against the COMMITTED lockfile; advisory against the working tree
# (#1024). The block is written by any local `pnpm` command, including the ones
# further down this very script, so while this ran fatally against the working
# copy it mostly caught pollution the previous local run had caused:
# `set -Eeuo pipefail` then aborted before a single test ran, and the developer
# read a failure about a file they had never edited. Every agent and developer
# hit it, restored the lockfile and ran again, losing a run each time.
#
# What must never happen is the block being IN the repository, and that is a
# property of the commit, not of the working copy. So the fatal reading is of
# `HEAD:pnpm-lock.yaml`. In CI the checkout is the commit, so this is exactly
# the check that ran before, with the same outcome; locally it stays quiet
# about pollution the run itself is about to cause, and the advisory reading at
# the end of this script reports that instead.
#
# Deliberately not a test of an environment variable: `su node -c` decides
# whether CI= survives into the job's unprivileged half, and a guard that
# quietly stops being fatal because a variable was dropped is worse than no
# guard.
#
# It and the node --test guards after it run in the `tests` phase (#1831).
#
# ORBIT_TEST_SHARD (#1933 103a): CI's `fast` runs the Vitest suite as five
# shards, "1/5" to "5/5". The guards are not split, so they run in shard 1
# only (or unsharded), and every check still runs in exactly one job (#1831).
shard="${ORBIT_TEST_SHARD:-}"
run_guards=false
if [[ -z "$shard" || "$shard" == 1/* ]]; then
  run_guards=true
fi
shard_args=()
if [[ -n "$shard" ]]; then
  shard_args=("--shard=$shard")
fi
if [[ "$run_tests" == true && "$run_guards" == true ]]; then
  committed_lockfile="$(mktemp)"
  trap 'rm -f "$committed_lockfile"' EXIT
  if git show HEAD:pnpm-lock.yaml > "$committed_lockfile" 2>/dev/null; then
    ORBIT_LOCKFILE_PATH="$committed_lockfile" node --test scripts/lockfile-no-pnpm-exe.test.mjs
  else
    # No git, or no lockfile in HEAD: fail closed by judging what is on disk.
    node --test scripts/lockfile-no-pnpm-exe.test.mjs
  fi

  # Same reason: uses node:test, not vitest globals (#921) -- see
  # vitest.config.ts's exclude entry for this file too.
  node --test scripts/compose-project-name-resolution.test.mjs

  # Also node_modules-free, and it belongs before `pnpm typecheck` below: it
  # guards the configuration that decides whether typecheck reads tmp/ at all
  # (#995). If that guard has been lost, the next step is what fails, naming a
  # scratch prototype instead of the real cause.
  node --test scripts/scratch-dir-ignored.test.mjs

  # Same reason again (#1020), and it was the only one of the four that no
  # runner ever picked up: vitest.config.ts excludes it and nothing invoked it,
  # so the regression test #1020 wrote to prove the commit-and-push half works,
  # and #1081's proof that the runner's inherited auth header is cleared before
  # the push, both ran nowhere. A test that has never run proves nothing.
  node --test scripts/ci/repin-base-image.test.mjs

  # Same reason (ADR-0031 #2): uses node:test -- see vitest.config.ts's exclude
  # entry for this file too.
  node --test scripts/bump-launcher-pin.test.mjs

  # Same reason (#1557): uses node:test, with stub node and pnpm on PATH.
  node --test scripts/test-backend-build-path.test.mjs

  # Same reason (#1793): uses node:test, with stub node and pnpm on PATH.
  node --test scripts/test-backend-poppler-precheck.test.mjs

  # Same reason (#1374): uses node:test, with a stub docker on PATH.
  node --test scripts/corpus/stages-rerun.test.mjs

  # Same reason: uses node:test; cuts read_environment_value out of the seven
  # scripts that carry a copy and runs each.
  node --test scripts/read-environment-value.test.mjs

  # Same reason (A-F4, #1789): blanks between "=" and the value, in repair.sh
  # and end-maintenance.sh, read as Compose and the TypeScript reader do.
  node --test scripts/read-environment-value-blanks.test.mjs

  # Same reason (#1099): uses node:test -- the per-directory coverage gate's own
  # tests. The gate itself runs after each coverage run below.
  node --test scripts/ci/coverage-floor-check.test.mjs

  # Same reason (#1841): uses node:test -- the cosign call checker's own tests.
  node --test scripts/ci/check-cosign-calls.test.mjs

  # Same reason (#1681): uses node:test -- the e2e stack's DKIM key stand-in
  # (tests/dkim-dns/server.mjs), started as a child process and queried over UDP.
  node --test tests/dkim-dns/server.test.mjs
fi

# Static analysis covers the full-stack boundary; Vitest exercises all fast
# server, authentication, database, domain, and reducer tests without Docker.
#
# The v19 front end compiles here too (#620). `pnpm typecheck` cannot see it --
# the root tsconfig sets allowJs false and web/src holds no TypeScript -- so
# before this, a .svelte file that did not compile first failed at the container
# build on the preview push, long after it merged green. The build is ~10s.
# check-v19-types.mjs is a plain svelte-check gate (#624): zero errors, no
# per-file tolerance left anywhere.
#
# ORBIT_TEST_SKIP_DOCKER (#950): the CI `fast` job runs on the unprivileged
# `big` lane, which has no `docker` binary on PATH at all -- confirmed by
# running every test file that mentions Docker with a PATH built from
# /usr/bin minus `docker`. One file fails that way since #1210 moved VAPID key
# generation into the engine (install-script-adapters.test.ts no longer builds
# an image): src/lib/recovery-bundle.parity.test.ts, whose "no Docker daemon reachable"
# blocks are true to their name -- they never reach a live daemon -- but
# still spawn the real import-recovery-bundle.sh/backup.sh, and both scripts
# gate on `command -v docker`/`docker compose version` in their own preflight
# before the archive-validation logic these tests exercise. `fast_docker`,
# on the privileged `orbit-build` lane, runs it.
#
# The exclusion itself is read straight from this variable by
# vitest.config.ts, not passed here as a CLI `--exclude`: that flag is
# silently ignored for a project declared through `test.projects` (verified
# directly against this repo's config), so passing it here would look correct
# and run both excluded files anyway. Unset locally, where a daemon is
# normally present and the full suite runs.
# A worktree that shares the main checkout's dependencies through symlinked
# node_modules takes the direct-node path even with pnpm installed (#1557):
# pnpm refuses a symlinked node_modules as its task-state directory
# (ERR_PNPM_UNSAFE_TASK_RUN_STATE_PATH) and stops before a test runs.
# A merge request selects tests with `--changed`, which follows imports only
# (#1934): test impact analysis with conservative over-selection by partition.
# Two tiers widen it, chosen by scripts/ci/changed-test-tier.sh from the changed
# paths. `whole`: a non-source file changed (CI YAML, a Dockerfile, a compose
# file), so the whole suite runs. `unit`: app code under web/src/ or src/
# changed, so the --changed selection runs and then all of tests/unit/, because
# the tests that read .svelte or fixture files as text are not reached by
# imports. Markdown stays narrow. A diff that fails or lists nothing keeps
# `--changed`: CI has already checked the base exists before it sets it.
# --no-renames lists a renamed file's old name too, so renaming a Dockerfile to
# x.ts still counts.
changed_base="${ORBIT_TEST_CHANGED_BASE:-}"
changed_tier=changed
if [[ -n "$changed_base" ]]; then
  if changed_files="$(git diff --no-renames --name-only "$changed_base"...HEAD 2>/dev/null)"; then
    changed_tier="$(printf '%s\n' "$changed_files" | bash scripts/ci/changed-test-tier.sh)"
    case "$changed_tier" in
      whole)
        printf 'Orbit tests: a non-source file changed (%s): the whole suite runs\n' \
          "$(printf '%s\n' "$changed_files" | grep -Evm1 '^$|\.(js|mjs|cjs|ts|mts|cts|svelte|md)$' || true)"
        changed_base=""
        ;;
      unit)
        printf 'Orbit tests: app code changed: all of tests/unit runs as well as the changed selection\n'
        ;;
    esac
  fi
fi
use_pnpm=false
if command -v pnpm >/dev/null 2>&1 && [[ ! -L node_modules && ! -L web/node_modules ]]; then
  use_pnpm=true
fi
if [[ "$use_pnpm" == true ]]; then
  # The tests that run this script put a stub pnpm on PATH that only logs its
  # arguments, so the package scripts below read nothing but package.json.
  # chunk-inputs: package.json
  if [[ "$run_checks" == true ]]; then
    pnpm typecheck
    pnpm lint
    # Shell `sleep` inside test strings, which ESLint cannot see (#2039).
    node scripts/ci/check-shell-sleep.mjs
    node scripts/check-rolldown-jsdoc-trap.mjs
    node scripts/check-svelte-server-parse.mjs
    # Only when there is not already a build of these exact sources (#1061). The
    # web app used to be built three times in one pipeline; it is now built once
    # and shared. Locally this is still a plain rebuild, because a clean checkout
    # has no build to stand on and any edit moves the stamp.
    #
    # `svelte-kit sync` in the other branch because check-v19-types.mjs below
    # runs svelte-check, and web/tsconfig.json extends ./.svelte-kit/tsconfig.json
    # -- a generated, gitignored file the build happens to produce. Skipping the
    # build without it leaves svelte-check with no tsconfig to read.
    if node scripts/web-build-stamp.mjs check; then
      pnpm --filter orbit-web exec svelte-kit sync
    else
      pnpm --filter orbit-web build
    fi
    node scripts/check-v19-types.mjs
  fi
  if [[ "$run_tests" == true ]]; then
    if [[ -n "$changed_base" && -n "$shard" ]]; then
      # A narrowed shard may be handed no files at all (#1933).
      pnpm exec vitest run --changed "$changed_base" "${shard_args[@]}" --passWithNoTests
      # The unit tier (#1934), split across the shards like the rest.
      if [[ "$changed_tier" == unit ]]; then
        pnpm exec vitest run tests/unit "${shard_args[@]}" --passWithNoTests
      fi
    elif [[ -n "$changed_base" ]]; then
      # A merge request (#1414): only the tests that import a changed file, and
      # never coverage -- a partial run cannot measure the floors, so neither the
      # coverage run nor the floor check happens, whatever ORBIT_TEST_COVERAGE says.
      pnpm exec vitest run --changed "$changed_base"
      # vitest intersects --changed with a path filter, so the unit tier is a
      # second call (a test both changed and in tests/unit runs twice).
      if [[ "$changed_tier" == unit ]]; then
        pnpm exec vitest run tests/unit
      fi
    elif [[ "${ORBIT_TEST_COVERAGE:-false}" == "true" && -n "$shard" ]]; then
      # A shard measures part of the suite (#1933): it writes its coverage into
      # its Vitest blob, and `fast_coverage` merges the blobs and runs the
      # floor check on the whole.
      pnpm exec vitest run --coverage "${shard_args[@]}"
    elif [[ "${ORBIT_TEST_COVERAGE:-false}" == "true" ]]; then
      pnpm test:coverage
      node scripts/ci/coverage-floor-check.mjs
    elif [[ -n "$shard" ]]; then
      pnpm exec vitest run "${shard_args[@]}"
    else
      pnpm test
    fi
  fi
elif command -v node >/dev/null 2>&1 && [[ -d node_modules ]]; then
  # A direct local fallback avoids reinstalling dependencies solely to obtain
  # a package-manager shim; CI continues to use the locked pnpm workflow.
  if [[ "$run_checks" == true ]]; then
    node node_modules/typescript/bin/tsc --noEmit
    node node_modules/eslint/bin/eslint.js . --concurrency auto
    node scripts/ci/check-shell-sleep.mjs
    node scripts/check-rolldown-jsdoc-trap.mjs
    node scripts/check-svelte-server-parse.mjs
    # Mirrors web/package.json's own `build`: the licence collector writes
    # static/licenses, which the SvelteKit build then bundles, and the stamp
    # records what it was built from (#1061).
    # vite and svelte-kit are web/'s dependencies, so they run from
    # web/node_modules (#1557). The sync mirrors the pnpm branch: the type check
    # below needs the tsconfig it generates.
    if node scripts/web-build-stamp.mjs check; then
      (cd web && node node_modules/@sveltejs/kit/svelte-kit.js sync)
    else
      (cd web && node scripts/collect-font-licences.mjs \
        && node node_modules/vite/bin/vite.js build \
        && node ../scripts/web-build-stamp.mjs write)
    fi
    node scripts/check-v19-types.mjs
  fi
  if [[ "$run_tests" == true ]]; then
    # See the pnpm branch above (#1414, #1933).
    if [[ -n "$changed_base" && -n "$shard" ]]; then
      node node_modules/vitest/vitest.mjs run --changed "$changed_base" "${shard_args[@]}" --passWithNoTests
      if [[ "$changed_tier" == unit ]]; then
        node node_modules/vitest/vitest.mjs run tests/unit "${shard_args[@]}" --passWithNoTests
      fi
    elif [[ -n "$changed_base" ]]; then
      node node_modules/vitest/vitest.mjs run --changed "$changed_base"
      if [[ "$changed_tier" == unit ]]; then
        node node_modules/vitest/vitest.mjs run tests/unit
      fi
    elif [[ "${ORBIT_TEST_COVERAGE:-false}" == "true" && -n "$shard" ]]; then
      node node_modules/vitest/vitest.mjs run --coverage "${shard_args[@]}"
    elif [[ "${ORBIT_TEST_COVERAGE:-false}" == "true" ]]; then
      node node_modules/vitest/vitest.mjs run --coverage
      node scripts/ci/coverage-floor-check.mjs
    else
      node node_modules/vitest/vitest.mjs run "${shard_args[@]}"
    fi
  fi
else
  printf 'Orbit tests: pnpm, or Node.js with installed dependencies, is required.\n' >&2
  exit 1
fi

# The local half of the lockfile guard above (#1024). Advisory by design: this
# names a self-inflicted, already-understood pollution and tells the developer
# how to undo it. It never restores the file itself -- a lockfile edit can be
# real work, and discarding one to save a message would be the worse fault --
# and it never changes this script's exit code, because the tests above are
# what the run was for.
if ! node --test scripts/lockfile-no-pnpm-exe.test.mjs >/dev/null 2>&1; then
  printf '\n' >&2
  printf 'NOTE: pnpm-lock.yaml now carries a bare @pnpm/exe block.\n' >&2
  printf '      A local pnpm command writes it while handing over to the pinned 12.3.4;\n' >&2
  printf '      it is not your change, and CI rejects it. Restore before committing:\n' >&2
  printf '\n' >&2
  printf '        git checkout -- pnpm-lock.yaml\n' >&2
  printf '\n' >&2
  printf '      If you did mean to change the lockfile, remove just that block instead.\n' >&2
fi
