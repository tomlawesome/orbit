import { fileURLToPath } from "node:url";
import { testWorkers } from "./scripts/test-workers.mjs";
import { floors } from "./supply-chain/coverage-floors.mjs";
import { configDefaults, defineConfig, type TestUserConfig } from "vitest/config";

// The aliases both projects need. The engine's own tests reach it through "@",
// and the ported API routes reach two SvelteKit-isms that nothing resolves
// outside SvelteKit: a sibling through `$lib`, and the environment through the
// virtual `$env/dynamic/private` module (#735). Shared here so the two projects
// below cannot drift apart on them, which is what a second config file made
// easy.
const sharedAliases = {
  "@": fileURLToPath(new URL("./src", import.meta.url)),
  // The package-name form web/src files import the engine through
  // ("orbit/server/boot" etc, matching the root package.json `exports` map).
  // Both projects need it, and for two separate reasons (#895):
  //
  //  - it resolves at all. The specifier only works once a real `pnpm install`
  //    links the workspace self-reference, and a worktree deliberately has
  //    none (#784), the same reason $lib and $env/dynamic/private are aliased
  //    (#717).
  //  - it resolves to THIS checkout. The self-reference link is
  //    `web/node_modules/orbit`, and it points at whichever tree pnpm
  //    installed. Run the suite from a worktree borrowing that node_modules
  //    and the link leads back to the main checkout, so a route imported
  //    through it loads a SECOND copy of the engine. Every module-level
  //    switch the suite sets -- `setReadinessDependenciesForTests` is the one
  //    that caught this -- is then set on a module the route never reads, and
  //    the test passes vacuously or fails for the wrong reason. Aliasing the
  //    specifier makes the route and its test share one module either way.
  orbit: fileURLToPath(new URL("./src", import.meta.url)),
  // SvelteKit's own alias, so the v19 unit tests in tests/unit can import a
  // web/ module that imports a sibling through $lib (#410). web/ test FILES
  // stay excluded below; only their subjects are reachable.
  $lib: fileURLToPath(new URL("./web/src/lib", import.meta.url)),
  // A virtual module SvelteKit generates, so nothing resolves it here; the
  // stub exposes the same live process environment the real one does.
  "$env/dynamic/private": fileURLToPath(
    new URL("./tests/support/env-dynamic-private.ts", import.meta.url),
  ),
  // Another virtual module, for the service worker (#1329); see the stub.
  "$app/manifest": fileURLToPath(
    new URL("./tests/support/app-manifest-module.ts", import.meta.url),
  ),
};

// A CI `fast` shard (#1933 103a), e.g. "1/5": see reporters and thresholds below.
const sharded = Boolean(process.env.ORBIT_TEST_SHARD);

// Written as a typed constant rather than inline: `project` below is declared
// on TestUserConfig, while a config file's `test` field is typed as the
// narrower InlineConfig, which omits it. Vitest resolves both out of the same
// merged configuration.
const test: TestUserConfig = {
  // Two projects, one config (#442). `default` is everything an ordinary
  // `pnpm exec vitest run` runs; `integration` is the suite that needs a real
  // PostgreSQL, and used to live in its own vitest.integration.config.ts.
  // Reaching it is deliberate -- `pnpm exec vitest run --project integration`,
  // which is what scripts/test-integration.mjs and the pipeline's
  // `integration` job call.
  //
  // `project` is why that suite does not join the default run: Vitest runs
  // every project when nothing filters them, and a plain `vitest run` has to
  // keep meaning what it meant before this fold -- no database required. A
  // --project on the command line overrides it.
  project: ["default"],
  // The local worker cap (#1864). Root level on purpose: Vitest falls back to
  // the root maxWorkers for every project that sets none, and an explicit
  // `--maxWorkers` on the command line replaces the root value, which a cap
  // written inside each project would shadow. CI sets no cap (see the helper).
  ...testWorkers(),
  projects: [
    {
      resolve: {
        alias: {
          ...sharedAliases,
          // hooks.server.js's `init` reads this to skip booting while the
          // adapter prerenders (#717); outside SvelteKit it is just a constant.
          "$app/env": fileURLToPath(
            new URL("./tests/support/app-env.ts", import.meta.url),
          ),
          // home.behaviour.js navigates to the create form (#1243); no unit
          // test follows it, but every test that mounts home loads it.
          "$app/navigation": fileURLToPath(
            new URL("./tests/support/app-navigation.ts", import.meta.url),
          ),
          "$app/paths": fileURLToPath(
            new URL("./tests/support/app-paths.ts", import.meta.url),
          ),
        },
      },
      test: {
        name: "default",
        environment: "node",
        // Builds the orbit CLI once per run for the test shims (#1861).
        globalSetup: ["./scripts/vitest-global-setup.mjs", "./tests/support/svelte-compiled-global-setup.mjs"],
        // One temporary root per test file, removed when the file ends (#654).
        // The suites leaked every mkdtemp they made: ~88k directories filled
        // this host's /tmp and started failing runs with ENOSPC.
        // The second gives every file a usable encryption key verdict (#1405);
        // a file about the key sets its own.
        // The third keeps the machine's git settings, and so its commit hook,
        // out of the throwaway repositories tests commit in (#1990).
        // The fourth drops the tour veil's pending fade timer after every test,
        // so none can fire after its file's window is gone (#1994).
        setupFiles: [
          "./tests/support/temp-root.ts",
          "./tests/support/key-usable.ts",
          "./tests/support/throwaway-git.ts",
          "./tests/support/veil-teardown.mjs",
          "./scripts/vitest-cli-bundle-setup.mjs",
        ],
        // Vitest's defaults (5s / 10s) already fail a hung test rather than the
        // whole job — pinned here so intent is explicit and can't silently
        // drift. A handful of tests that spawn real subprocesses already
        // declare their own longer `timeout` and are unaffected.
        // In CI the test limit is 15 s (#1933, owner decision 81a): the shared
        // runner is overcommitted and ordinary tests ran past 5 s there. It is
        // a hang guard, sized like the integration project's below; locally it
        // stays 5 s so a slow test still shows while it is being written.
        testTimeout: process.env.CI === "true" ? 15_000 : 5_000,
        hookTimeout: 10_000,
        exclude: [
          ...configDefaults.exclude,
          ".agents/worktrees/**",
          // Speed benchmarks never run in CI (#2039, owner answer 46); the
          // by-hand scripts/dev/run-benchmarks.sh names them through the
          // `benchmarks` project below.
          "tests/benchmarks/**",
          // Same reason as .agents/worktrees/** above: a parallel agent's
          // checkout nested under here must never be collected as if it were
          // part of this tree — its state is someone else's in-progress work,
          // not this run's subject, and can otherwise fail or hang for reasons
          // that have nothing to do with this change (#572).
          ".claude/worktrees/**",
          "tests/e2e/**",
          "tests/integration/**",
          // Scratch prototypes (#995), for the same reason tsconfig excludes
          // and eslint ignores them: docs/extraction-method.md sends agents to tmp/ to
          // prototype, the directory is gitignored, and a *.test.ts left
          // there is collected and run like any other — failing the suite
          // over work that was never meant to ship. Guarded by
          // scripts/scratch-dir-ignored.test.mjs.
          "tmp/**",
          // web/ is a separate project with its own runners: its fidelity and
          // behaviour suites are Playwright, so collecting them here calls
          // Playwright's test() outside a Playwright runner and fails to
          // load (#425).
          "web/**",
          // Uses node:test, not vitest globals (#901): run standalone with
          // `node --test scripts/lockfile-no-pnpm-exe.test.mjs`. Collecting
          // it here would import it for its side effect of running the
          // check immediately, without a vitest test to attach the result to.
          "scripts/lockfile-no-pnpm-exe.test.mjs",
          // Same reason (#921): uses node:test, not vitest globals. Run
          // standalone with `node --test
          // scripts/compose-project-name-resolution.test.mjs`.
          "scripts/compose-project-name-resolution.test.mjs",
          // Same reason (#995): uses node:test. Run standalone with
          // `node --test scripts/scratch-dir-ignored.test.mjs`.
          "scripts/scratch-dir-ignored.test.mjs",
          // Same reason (#1020): uses node:test. Run by
          // scripts/test-backend.sh alongside the three above -- it was the
          // only one of the four that nothing invoked, so it ran nowhere
          // between #1020 and #1090.
          "scripts/ci/repin-base-image.test.mjs",
          // Same reason (ADR-0031 #2): uses node:test, against a local git
          // repository standing in for the launcher's GitHub mirror. Run
          // standalone with `node --test scripts/bump-launcher-pin.test.mjs`.
          "scripts/bump-launcher-pin.test.mjs",
          // Same reason (#1374): uses node:test. Run by scripts/test-backend.sh.
          "scripts/corpus/stages-rerun.test.mjs",
          // Same reason: uses node:test. Run by scripts/test-backend.sh.
          "scripts/read-environment-value.test.mjs",
          // Same reason (A-F4, #1789): uses node:test. Run by scripts/test-backend.sh.
          "scripts/read-environment-value-blanks.test.mjs",
          // Same reason (#1557): uses node:test. Run by scripts/test-backend.sh.
          "scripts/test-backend-build-path.test.mjs",
          // Same reason (#1793): uses node:test. Run by scripts/test-backend.sh.
          "scripts/test-backend-poppler-precheck.test.mjs",
          // Same reason (#1099): uses node:test. Run by scripts/test-backend.sh.
          "scripts/ci/coverage-floor-check.test.mjs",
          // Same reason (#1841): uses node:test. Run by scripts/test-backend.sh.
          "scripts/ci/check-cosign-calls.test.mjs",
          // Same reason (#1681): uses node:test, against the e2e stack's DKIM
          // key stand-in started as a child process. Run by scripts/test-backend.sh.
          "tests/dkim-dns/server.test.mjs",
          // ORBIT_TEST_SKIP_DOCKER (#950): the CI `fast` job runs on the
          // unprivileged `big` lane, which has no `docker` binary on PATH.
          // test-e2e-local-reuse.test.mjs joined the list on #947: it drives
          // the real script, whose preconditions demand docker.
          // install-script-adapters.test.ts left the list with #1210: it
          // drives configure.sh through scripts/engine-docker-shim.mjs.
          // `--exclude` on the CLI does not reach a project defined through
          // `test.projects` -- verified directly: passing it alongside this
          // same list left both files collected and red -- so the exclusion
          // has to live in the project's own array instead, gated on the
          // variable `fast_docker` sets. `fast_docker` runs both.
          ...(process.env.ORBIT_TEST_SKIP_DOCKER === "true"
            ? [
                "src/lib/recovery-bundle.parity.test.ts",
                "scripts/test-e2e-local-reuse.test.mjs",
                // #1429: renders `docker compose config`.
                "scripts/app-memory-limit-contract.test.mjs",
                // #1158, #1445: renders the test bed's `docker compose config`.
                "scripts/dev/test-bed-compose.test.mjs",
                // #1489: builds tests/greenmail and runs it.
                "scripts/greenmail-roots.test.mjs",
              ]
            : []),
        ],
      },
    },
    {
      resolve: { alias: sharedAliases },
      test: {
        name: "integration",
        environment: "node",
        exclude: [...configDefaults.exclude],
        include: ["tests/integration/**/*.test.ts"],
        fileParallelism: false,
        /* Not the 5s default: every test here creates a real PostgreSQL database
           and migrates it, so the default was never a plausible budget and the
           suite only passed while the runner was quiet. On pipeline 605 the
           migration baseline test took 5,764ms against it and failed, naming a
           timeout rather than the contention that actually caused it (#880).

           15s is sized as a hang detector, not a performance budget: measured on
           a green run, the median test takes 403ms and the 95th percentile 1.2s,
           and a loaded host stretches that by about 4x. So no honest test can
           reach 15s, and a genuinely stuck one still reports promptly.

           A test whose *duration is the assertion* keeps its own explicit value
           instead -- notification-worker's blackholed-SMTP test at `}, 20_000)`
           is the pattern, and 32 tests already follow it. Tightening this default
           per test would buy nothing but reintroduce the flake above. */
        testTimeout: 15_000,
        hookTimeout: 15_000,
      },
    },
    {
      // Speed benchmarks (#2039): only `--project benchmarks`, run by hand on a
      // quiet host through scripts/dev/run-benchmarks.sh. The root `project`
      // filter keeps this out of every default run, and no CI job names it.
      resolve: { alias: sharedAliases },
      test: {
        name: "benchmarks",
        environment: "node",
        exclude: [...configDefaults.exclude],
        include: ["tests/benchmarks/**/*.test.ts"],
        fileParallelism: false,
        testTimeout: 15_000,
        hookTimeout: 15_000,
      },
    },
  ],
  // Reporters and coverage are root-only options -- Vitest rejects either
  // inside a project -- so they apply to whichever projects run.
  //
  // Diagnose stalls instead of letting them die silently on the CI job
  // timeout (#572). "default" is the normal pass/fail report; the other
  // two only add output when something is actually stuck:
  //  - the local progress reporter prints each file/test as it *starts*,
  //    so the last line in a stalled log names the culprit directly;
  //  - "hanging-process" is Vitest's own built-in diagnostic for the case
  //    where every test finished but the process still won't exit (an
  //    open handle — timer, socket, child process). Vitest recommends it
  //    by name for exactly that symptom.
  //
  // A `fast` shard in CI (#1933 103a: ORBIT_TEST_SHARD set) adds "blob", the
  // file `fast_coverage` merges with `--merge-reports`. The merge run itself
  // must not set ORBIT_TEST_SHARD: `--merge-reports` refuses "blob".
  reporters: ["default", "hanging-process", "./scripts/vitest-progress-reporter.mjs", ...(sharded ? ["blob"] : [])],
  coverage: {
    provider: "v8",
    // web/src (#1066): the app's own JavaScript and TypeScript. Svelte
    // components are measured by the fidelity and rig suites, not here.
    include: ["src/**/*.{ts,tsx}", "scripts/*.mjs", "web/src/**/*.{js,ts}"],
    // install-test-support.mjs is the install tests' shared fixtures (#1377):
    // test code, so it must not count towards what the tests cover.
    // web/src/lib/door/ is imported from orbit-site (scripts/ci/import-door.sh)
    // and is that repository's to test.
    exclude: [
      "src/**/*.test.ts",
      "scripts/*.test.mjs",
      "scripts/install-test-support.mjs",
      "web/src/lib/door/**",
      "web/src/**/*.d.ts",
    ],
    // A shard's own report covers part of the suite, so it writes only the
    // summary line; the merge run writes the three as an unsharded run does.
    reporter: sharded ? ["text-summary"] : ["text-summary", "json-summary", "html"],
    reportsDirectory: "coverage",
    // Ratchet, not target (#302): floors sit at the measured value rounded
    // down, so CI fails on regression and no percentage is a goal in itself.
    // The numbers now live in supply-chain/coverage-floors.mjs, per directory
    // (#1099); scripts/ci/coverage-floor-check.mjs adds the upper bound, so a
    // gain has to be locked in by raising the floor. Never lower one to make
    // a change pass. Vitest evaluates glob thresholds independently, so the
    // nested src/server/documents/** beside src/server/** is fine.
    //
    // Off in a shard run only (#1933 103a): Vitest enforces thresholds on every
    // run that writes coverage, and a shard sees only part of the suite. The
    // floors are enforced, unchanged, on the merged map: `fast_coverage`'s
    // `--merge-reports` run reads this config with no shard set.
    thresholds: sharded
      ? undefined
      : Object.fromEntries(Object.entries(floors).map(([key, metrics]) => [`${key}/**`, { ...metrics }])),
  },
};

export default defineConfig({ test });
