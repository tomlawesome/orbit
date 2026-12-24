import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { FAST_GATES, SLOW_GATES, runReadiness } from "./release-readiness.mjs";

/*
 * #1933 (103a): fast_coverage is a slow gate; all five fast shards count.
 * #2128: `fast` and its five shards are the node chunk jobs of ci/chunks-jobs.yml, so "all five
 * shards" was "every node chunk". Since step 3 those are jobs of a child pipeline: the main pipeline
 * has `fast_coverage`, which needs the plan's run and stands for them, and FAST_GATES is it alone. A single chunk that is
 * red or did not run settles nothing, as a single shard did.
 * Written from the ruling alone. Run: pnpm exec vitest run scripts/release-readiness-fast-coverage-1933.test.mjs
 */
const root = mkdtempSync(join(tmpdir(), "rr-fast-coverage-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const GUIDE = ["acceptance", "roadmap", "notes-review", "owner-approval", "promote-stable", "countersign"];
function repoDir() {
  const dir = join(root, "repo");
  mkdirSync(join(dir, "src", "release-notes"), { recursive: true });
  writeFileSync(join(dir, "CHANGELOG.md"), "# Changelog\n\n## Unreleased\n\n## [0.3.9] - 2026-11-16\n\n### Added\n\n- A thing (#1).\n\n## [0.3.8] - 2026-11-10\n\n- Older.\n");
  writeFileSync(
    join(dir, "src", "release-notes", "index.ts"),
    'import { notes as v0_3_8 } from "./v0.3.8";\nimport { notes as v0_3_9 } from "./v0.3.9";\nexport const releaseNotes: ReleaseNotes[] = [v0_3_8, v0_3_9];\n',
  );
  writeFileSync(join(dir, "src", "release-notes", "v0.3.9.ts"), 'export const notes = { version: "v0.3.9" };\n');
  return dir;
}
const lookups = (jobs) => ({
  version: async () => "v0.3.9",
  tagExists: async () => false,
  containsTarget: async () => true,
  baseImageCurrent: async () => true,
  sidecarPinsCurrent: async () => true,
  upgradeMatrix: async () => ({ matrix: "true", launcher: "true", updateFrom: ["v0.3.7", "v0.3.6", "v0.3.5"], newestStable: ["v0.3.7", "v0.3.6", "v0.3.5"] }),
  variableSet: async () => true,
  slowGates: async () => jobs,
  releaseRecord: async () => ({ exists: true, signed: true, guideCommit: "abc123", steps: [...GUIDE] }),
  guideCommit: async () => "abc123",
  guideSteps: async () => [...GUIDE],
  mainTreeEqualsPreview: async () => true,
  ghcrImage: async () => ({ shaTag: true, previewTag: true, handoff: true }),
  evidenceAgeDays: async () => 2,
});
const ok = (job) => ({ job, status: "success" });
const GREEN = [ok("screens_chromium"), ok("smoke 1/2"), ok("smoke 2/2"), ...FAST_GATES.map(ok)];
// #1953: the lookup returns one object; a same-tree pipeline that ran these
// jobs settles each kind whose gates it ran (fast_coverage missing leaves the
// fast gates unsettled).
const pipeline = { id: 77, url: "https://gitlab.example.test/p/77", sha: "a".repeat(40) };
const ran = (jobs, names) => names.every((name) => jobs.some((j) => j.job.replace(/ \d+\/\d+$/u, "") === name));
const shape = (jobs) =>
  jobs === null
    ? null
    : {
        browser: ran(jobs, ["screens_chromium", "smoke"]) ? { pipeline, match: "exact", unreachable: [], jobs } : null,
        fast: ran(jobs, FAST_GATES) ? { pipeline, jobs } : null,
        rejected: null,
        unread: null,
      };
async function gate(jobs) {
  const report = await runReadiness({ target: "preview", repoDir: repoDir(), lookups: lookups(shape(jobs)) });
  return report.results.find((r) => r.id === "slow-gates-green");
}

describe("release-readiness slow gates with sharded fast (#1933)", () => {
  it("lists fast_coverage in SLOW_GATES", () => {
    expect(SLOW_GATES).toContain("fast_coverage");
  });

  it("passes when fast_coverage is green", async () => {
    expect(SLOW_GATES).toContain("fast_coverage");
    expect((await gate(GREEN)).ok).toBe(true);
  });

  it("fails when fast_coverage did not run", async () => {
    const r = await gate(GREEN.filter((j) => j.job !== "fast_coverage"));
    expect(r.ok).toBe(false);
    expect(r.message).toContain("fast_coverage");
    expect(r.message).toContain("unproven");
  });

  it("fails when fast_coverage failed", async () => {
    const r = await gate(GREEN.map((j) => (j.job === "fast_coverage" ? { ...j, status: "failed" } : j)));
    expect(r.ok).toBe(false);
    expect(r.message).toContain("fast_coverage");
    expect(r.message).toContain("Fix it on dev");
  });

  it("names fast_coverage in its success and no-pipeline messages", async () => {
    expect((await gate(GREEN)).message).toContain("fast_coverage");
    expect((await gate(null)).message).toContain("fast_coverage");
  });
});

// #2128 step 3, point 21.
describe("release-readiness waits for fast_coverage alone, not for chunk jobs (#2128 step 3, point 21)", () => {
  it("FAST_GATES is [fast_coverage]", () => {
    expect([...FAST_GATES]).toEqual(["fast_coverage"]);
  });

  it("SLOW_GATES holds no chunk job: the browser gates, then fast_coverage", () => {
    expect(SLOW_GATES.filter((gate) => gate.startsWith("test:"))).toEqual([]);
    expect(SLOW_GATES).toContain("screens_chromium");
    expect(SLOW_GATES).toContain("smoke");
    expect(SLOW_GATES.at(-1)).toBe("fast_coverage");
  });

  it("passes on a pipeline that has fast_coverage and no chunk job at all", async () => {
    const jobs = [ok("screens_chromium"), ok("smoke 1/2"), ok("smoke 2/2"), ok("fast_coverage")];
    expect(jobs.some((j) => j.job.startsWith("test:"))).toBe(false);
    expect((await gate(jobs)).ok).toBe(true);
  });

  it("asks nothing of a chunk job a pipeline happens to list (they are not gates)", async () => {
    const r = await gate([...GREEN, { job: "test:node:ci", status: "failed" }]);
    expect(r.ok).toBe(true);
  });

  it("its messages stop naming the test chunks as jobs of the pipeline", async () => {
    const green = (await gate(GREEN)).message;
    const none = (await gate(null)).message;
    const unproven = (await gate(GREEN.filter((j) => j.job !== "fast_coverage"))).message;
    for (const message of [green, none, unproven]) {
      expect(message).not.toMatch(/test chunks?|chunk jobs?|test:node|test:integration/iu);
      expect(message).toContain("fast_coverage");
    }
  });

  it("docs/releasing.md stops naming the test chunks as jobs of the main pipeline", () => {
    const docs = readFileSync(new URL("../docs/releasing.md", import.meta.url), "utf8");
    expect(docs).not.toMatch(/test:node:\*|`test:node:docker`|every `test:node/u);
    expect(docs).toContain("fast_coverage");
  });
});
