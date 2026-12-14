#!/usr/bin/env bash
# Speed benchmarks, by hand, on a quiet host. No pipeline runs this (#2039,
# owner answer 46). Needs the same tooling as `node scripts/test-integration.mjs`
# (rootless Docker for the database) and the Playwright browsers for the
# launch-timing project.
set -eu
cd "$(dirname "$0")/../.."

# 1. Launch frame timings: the `launch-timing` Playwright project.
pnpm --filter orbit-web launch-timing

# 2. The three speed tests under tests/benchmarks/.
ORBIT_MEASURE_KEK_ROTATION=1 ORBIT_MEASURE_KEPT_PREVIEWS=1 ORBIT_MEASURE_TIER2=1 \
  node scripts/test-integration.mjs --project benchmarks \
  tests/benchmarks/document-kek-rotation-measure.test.ts \
  tests/benchmarks/document-kept-previews-measure.test.ts \
  tests/benchmarks/metadata-tier2-measure.test.ts

# 3. The launch-timing report.
node scripts/ci/launch-timing-report.mjs web/test-results/launch-timing
