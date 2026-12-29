// Per-directory coverage floors (#1099). Read by vitest.config.ts (the lower
// bound Vitest enforces) and by scripts/ci/coverage-floor-check.mjs (which adds
// the upper bound, `headroom`).
//
// Rules:
// - A floor is the measured value rounded down, never an aspiration.
// - Floors only go up. A change that needs a lower floor needs more tests.
// - Measure the way CI's `fast` job does, because a local run with the Docker
//   suites included moves the numbers:
//     ORBIT_TEST_COVERAGE=true ORBIT_TEST_SKIP_DOCKER=true bash scripts/test-backend.sh
//   with ORBIT_TEST_CHANGED_BASE unset (set, it runs only the changed tests
//   and measures nothing), then read coverage/coverage-summary.json. Same
//   command as docs/quality-strategy.md, "Coverage policy".
//
// Keys are directory prefixes relative to the repo root, no trailing slash.

export const headroom = 5;

export const floors = {
  // measured on `dev` 230e6396, pipeline 3049, job `fast` 39963, 2026-10-27;
  // statements, functions and lines raised to batch-a 3fe2b996's 56.48, 63.18
  // and 56.88 (pipeline 4510, job `fast` 54598, 2026-11-17; #1889); branches
  // raised to batch-b 76ec0a7a's 58.54, measured locally (2026-11-18; #1909)
  // statements and lines raised to batch-a 524c26dc's 61.11 and 61.41
  // (pipeline for !1409, job `fast` 57021, 2026-11-19; audit G)
  // functions raised to batch-b + !1456's 68.20, measured locally the way
  // `fast` runs (2026-11-21; the batch-b -> dev MR's HEADROOM check)
  // all four raised to batch-a fd8f7450's 69.03, 67.45, 77.18 and 68.94
  // (pipeline 7225, job `fast_coverage` 85762, 2026-12-12; the batch-a -> dev
  // MR's HEADROOM check, audit G)
  // all four raised to fix/2028-review 92effd246's 75.06, 72.31, 83.17 and
  // 74.81 (pipeline 8888, job `fast_coverage` 107345, 2026-12-28; the
  // HEADROOM check); statements sits a point under, as 75 would leave only
  // 0.06 of room and another open branch shares it
  "scripts": { statements: 74, branches: 72, functions: 83, lines: 74 },
  // measured on `dev` 230e6396, pipeline 3049, job `fast` 39963, 2026-10-27
  // the CLI is exercised by the install acceptance stacks, not unit tests;
  // below the 70-85 band and known
  "src/cli": { statements: 5, branches: 4, functions: 4, lines: 6 },
  // re-measured on `dev` 582a0d58, pipeline 3069, job `fast` 40245, 2026-10-28
  // (#1540): the 2026-10-27 values came from a `dev` without !1102, which added
  // code here; the owner ruled the introduction measurement stale, so this is
  // the floor's true starting value, not a lowering
  // migrations and schema; functions are covered by the `integration`
  // project, which runs without coverage
  // branches raised to 66 from MR pipeline 3284, job `fast` 42754, 2026-10-31
  // (measured 66.15 on fix/v033-eighth-batch 7023c8a3)
  // raised on fix/v037-three-flakes 4d2b91b3, local run the `fast` way,
  // 2026-11-04 (#1066: rewrap-kek.test.ts): measured 62.95/83.08/20.90/62.46
  // functions raised to batch-a fd8f7450's 26.06 (pipeline 7225, job
  // `fast_coverage` 85762, 2026-12-12; audit G)
  "src/db": { statements: 62, branches: 83, functions: 26, lines: 62 },
  // measured on batch/v037-1 a5d0141f, run locally, 2026-11-04 (#1618): new
  // with the what's-new routes; types and constants only, so branches and
  // functions have no totals (the check skips a metric with none)
  "src/release-notes": { statements: 100, branches: 0, functions: 0, lines: 100 },
  // measured on `dev` 230e6396, pipeline 3049, job `fast` 39963, 2026-10-27
  "src/lib": { statements: 87, branches: 82, functions: 89, lines: 89 },
  // measured on `dev` 230e6396, pipeline 3049, job `fast` 39963, 2026-10-27
  // lines raised to 67 from MR pipeline 4182, job `fast`, 2026-11-15 (#1850:
  // the new unit tests; measured 67.09 on batch-a 873db3be)
  // functions raised to 68 on the batch-b -> dev MR's HEADROOM check: batch-b
  // 7a4afc93 plus the #1774 export-job unit tests measured 68.06 (lines 67.89),
  // locally the way `fast` runs (2026-12-07)
  // statements raised to 66 on the API move's first slice 65c5506cd (#1326):
  // measured 66.16, src/ and tests/unit/ locally in ten merged parts, Docker
  // off (2026-12-23; the HEADROOM check)
  // branches raised to 61 from feat/v0315-api-findings-2 314b35d15's 61.16
  // (pipeline 8943, job `fast_coverage` 108463, 2026-12-29; the HEADROOM check)
  "src/server": { statements: 66, branches: 61, functions: 68, lines: 67 },
  // measured on `dev` 230e6396, pipeline 3049, job `fast` 39963, 2026-10-27
  // kept as a sub-floor because it already had its own 75% statements
  // floor; floors only go up
  "src/server/documents": { statements: 76, branches: 74, functions: 77, lines: 78 },
  // measured on fix/v037-three-flakes 4d2b91b3, run the `fast` way locally,
  // 2026-11-04 (#1066): web/src newly in coverage; check it against the first
  // push to `dev` (merge requests run without coverage)
  // functions set to 75 from batch/v037-1 a5d0141f, measured locally the same
  // way, 2026-11-04 (functions 75.91): the batch's other lanes added web/src
  // code; the 76 never reached `dev`, so this is the starting value, not a
  // lowering (as #1540)
  // raised on the API move's first five slices f57824d35 (#1326): the route
  // files left web/src for src/server. Measured 81.74, 77.13, 81.90 and 84.97,
  // src/ and tests/unit/ locally in ten merged parts, Docker off (2026-12-24;
  // the HEADROOM check); set about a point under, as other work shares it
  "web/src": { statements: 80, branches: 76, functions: 80, lines: 83 },
};
