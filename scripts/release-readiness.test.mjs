import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// #2128: `fast` is the node chunks, which since step 3 run in a child pipeline, so the fast gates
// are FAST_GATES (fast_coverage alone), not "fast" and its five shards.
import { UPGRADE_CELLS } from "./ci/upgrade-cell-key.mjs";
import { FAST_GATES, MAIN_CHECKS, PREVIEW_CHECKS, realLookups, runReadiness } from "./release-readiness.mjs";

/*
 * scripts/release-readiness.mjs runs every pre-promotion check in one go (#1860).
 * Network, git, environment and other scripts come through `lookups`, stubbed
 * here; CHANGELOG.md and src/release-notes/* are read from a temp repo folder.
 */
const root = mkdtempSync(join(tmpdir(), "release-readiness-test-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const PREVIEW_IDS = [
  "version",
  "tag-free",
  "changelog",
  "in-app-notes",
  "contains-target",
  "main-in-preview",
  "base-image",
  "sidecar-pins",
  "upgrade-matrix",
  "slow-gates-green",
  "release-record",
];
const MAIN_IDS = [
  "tag-free",
  "changelog",
  "in-app-notes",
  "release-record",
  "main-tree-equals-preview",
  "ghcr-image",
  "evidence-window",
  "upgrade-proof",
];
const GOOD_CHANGELOG = [
  "# Changelog",
  "",
  "## Unreleased",
  "",
  "## [0.3.9] - 2026-11-16",
  "",
  "### Added",
  "",
  "- A thing (#1).",
  "",
  "## [0.3.8] - 2026-11-10",
  "",
  "- Older.",
  "",
].join("\n");
const GOOD_INDEX = [
  'import { notes as v0_3_8 } from "./v0.3.8";',
  'import { notes as v0_3_9 } from "./v0.3.9";',
  "export const releaseNotes: ReleaseNotes[] = [v0_3_8, v0_3_9];",
  "",
].join("\n");

let counter = 0;
function repo({ changelog = GOOD_CHANGELOG, index = GOOD_INDEX, notesFile = true } = {}) {
  const dir = join(root, `repo-${counter++}`);
  mkdirSync(join(dir, "src", "release-notes"), { recursive: true });
  writeFileSync(join(dir, "CHANGELOG.md"), changelog);
  writeFileSync(join(dir, "src", "release-notes", "index.ts"), index);
  if (notesFile) {
    writeFileSync(join(dir, "src", "release-notes", "v0.3.9.ts"), 'export const notes = { version: "v0.3.9" };\n');
  }
  return dir;
}

// The slow-gates lookup's shape (#1953 build note): browser gates and fast
// gates each settled by a pipeline, or null; `rejected` names the newest
// candidate turned down for a path that reaches the browsers.
const SOURCE_SHA = "a".repeat(40);
const pipelineRef = (id, sha = SOURCE_SHA) => ({ id, url: `https://gitlab.example.test/ai/orbit/-/pipelines/${id}`, sha });
// #2166: smoke is two chunks, `smoke 1/2` and `smoke 2/2`; the helpers below name a gate and get its jobs.
const SMOKE_CHUNKS = ["smoke 1/2", "smoke 2/2"];
const jobsOf = (names, status = "success") => names.flatMap((name) => (name === "smoke" ? SMOKE_CHUNKS : [name])).map((job) => ({ job, status }));
function exactGates({ id = 500, jobs = jobsOf(["screens_chromium", "smoke", ...FAST_GATES]) } = {}) {
  return {
    browser: { pipeline: pipelineRef(id), match: "exact", unreachable: [], jobs },
    fast: { pipeline: pipelineRef(id), jobs },
    rejected: null,
    unread: null,
  };
}

function goodLookups(overrides = {}) {
  return {
    version: async () => "v0.3.9",
    tagExists: async () => false,
    containsTarget: async () => true,
    previewContainsMain: async () => true, // #2186
    baseImageCurrent: async () => true,
    sidecarPinsCurrent: async () => true,
    upgradeMatrix: async () => ({
      updateFrom: ["v0.3.7", "v0.3.6", "v0.3.5"],
      newestStable: ["v0.3.7", "v0.3.6", "v0.3.5"],
      // #2113 note 86732 (assumed shape): every stable tag, newest first, and
      // the blockedFrom map --manifest-lists writes.
      releases: ["v0.3.7", "v0.3.6", "v0.3.5", "v0.3.4"],
      blockedFrom: {},
    }),
    variableSet: async () => true,
    // #1953: one object, browser and fast gates settled separately.
    slowGates: async () => exactGates(),
    // #2160: the verdict of agent-infra's shared check.
    releaseRecord: async () => ({ ok: true, message: "v0.3.9 is complete" }),
    mainTreeEqualsPreview: async () => true,
    ghcrImage: async () => ({ shaTag: true, previewTag: true, handoff: true }),
    evidenceAgeDays: async () => 2,
    // #2152: the shape is in release-readiness-upgrade-proof-2152.test.mjs.
    upgradeProof: async () => ({ cells: UPGRADE_CELLS.map(({ name }) => ({ name, ok: true, reason: "" })) }),
    ...overrides,
  };
}

async function run(target, overrides = {}, repoOpts = {}) {
  return runReadiness({ target, repoDir: repo(repoOpts), lookups: goodLookups(overrides) });
}

const byId = (report, id) => report.results.find((r) => r.id === id);

// The named check fails and says what to do; all other checks stay as they were.
async function expectFails(id, target, overrides, repoOpts) {
  const report = await run(target, overrides, repoOpts);
  const r = byId(report, id);
  expect(r, `${id} present`).toBeDefined();
  expect(r.ok, `${id} ok`).toBe(false);
  expect(r.message.trim().length, `${id} message`).toBeGreaterThan(0);
  expect(report.ok).toBe(false);
  return report;
}

describe("runReadiness: whole report", () => {
  it("passes every preview check when everything is ready", async () => {
    const report = await run("preview");
    expect(report.results.filter((r) => !r.ok)).toEqual([]);
    expect(report.ok).toBe(true);
    expect(report.results.map((r) => r.id).sort()).toEqual([...PREVIEW_IDS].sort());
  });

  it("passes every main check when everything is ready", async () => {
    const report = await run("main");
    expect(report.results.filter((r) => !r.ok)).toEqual([]);
    expect(report.ok).toBe(true);
  });

  it("runs exactly the main set for target main", async () => {
    const report = await run("main");
    expect(report.results.map((r) => r.id).sort()).toEqual([...MAIN_IDS].sort());
  });

  it("runs every check even when the first fails, and lists all failures", async () => {
    const report = await run("preview", {
      version: async () => {
        throw new Error("no version");
      },
      tagExists: async () => true,
      baseImageCurrent: async () => false,
      sidecarPinsCurrent: async () => false,
      evidenceAgeDays: async () => 99,
    });
    expect(report.results.map((r) => r.id).sort()).toEqual([...PREVIEW_IDS].sort());
    const failed = report.results.filter((r) => !r.ok).map((r) => r.id);
    for (const id of ["version", "base-image", "sidecar-pins"]) expect(failed).toContain(id);
    expect(failed.length).toBeGreaterThanOrEqual(3);
    expect(report.ok).toBe(false);
  });

  it("never throws when a lookup rejects, and fails that check", async () => {
    const report = await run("preview", {
      containsTarget: async () => {
        throw new Error("git unreachable");
      },
    });
    expect(byId(report, "contains-target").ok).toBe(false);
    expect(report.results.length).toBe(PREVIEW_IDS.length);
  });

  it("is not ok when any single check fails, and no failed result has an empty message", async () => {
    const report = await run("preview", { baseImageCurrent: async () => false, slowGates: async () => null });
    expect(report.ok).toBe(false);
    const failed = report.results.filter((r) => !r.ok);
    expect(failed.length).toBeGreaterThanOrEqual(2);
    for (const r of failed) {
      expect(typeof r.message).toBe("string");
      expect(r.message.trim()).not.toBe("");
    }
  });
});

describe("check: version", () => {
  it("fails when the computed version is not vX.Y.Z", async () => {
    await expectFails("version", "preview", { version: async () => "not-a-version" });
  });
  it("fails when the lookup throws (for example release-line.json does not parse)", async () => {
    await expectFails("version", "preview", {
      version: async () => {
        throw new Error("release-line.json: bad JSON");
      },
    });
  });
});

describe("check: tag-free", () => {
  it("fails for preview when the tag already exists", async () => {
    await expectFails("tag-free", "preview", { tagExists: async () => true });
  });
  it("fails for main when the tag already exists", async () => {
    await expectFails("tag-free", "main", { tagExists: async () => true });
  });
  it("asks about the vX.Y.Z tag of the version", async () => {
    const asked = [];
    await run("preview", {
      tagExists: async (tag) => {
        asked.push(tag);
        return false;
      },
    });
    expect(asked).toContain("v0.3.9");
  });
});

describe("check: changelog", () => {
  it("fails when CHANGELOG.md has only an Unreleased section", async () => {
    await expectFails("changelog", "preview", {}, { changelog: "# Changelog\n\n## Unreleased\n\n- Work.\n" });
  });
  it("fails when the version section is empty", async () => {
    const changelog = "# Changelog\n\n## Unreleased\n\n## [0.3.9] - 2026-11-16\n\n## [0.3.8] - 2026-11-10\n\n- Older.\n";
    await expectFails("changelog", "preview", {}, { changelog });
  });
  it("fails when a non-empty Unreleased section sits beside the version section", async () => {
    const changelog = GOOD_CHANGELOG.replace("## Unreleased\n", "## Unreleased\n\n- Still unreleased work.\n");
    await expectFails("changelog", "preview", {}, { changelog });
  });
  it("fails for the bracketed Unreleased heading too", async () => {
    const changelog = GOOD_CHANGELOG.replace("## Unreleased", "## [Unreleased]\n\n- Still unreleased work.");
    await expectFails("changelog", "preview", {}, { changelog });
  });
  it("fails for main when the section is missing", async () => {
    await expectFails("changelog", "main", {}, { changelog: "# Changelog\n\n## Unreleased\n" });
  });
  it("passes with an empty Unreleased heading and a filled version section", async () => {
    expect(byId(await run("preview"), "changelog").ok).toBe(true);
  });
});

describe("check: in-app-notes", () => {
  it("fails when the notes file is missing", async () => {
    await expectFails("in-app-notes", "preview", {}, { notesFile: false });
  });
  it("fails when the notes file exists but index.ts does not list it", async () => {
    const index = 'import { notes as v0_3_8 } from "./v0.3.8";\nexport const releaseNotes: ReleaseNotes[] = [v0_3_8];\n';
    await expectFails("in-app-notes", "preview", {}, { index });
  });
  it("fails when index.ts imports the file but leaves it out of releaseNotes", async () => {
    const index = [
      'import { notes as v0_3_8 } from "./v0.3.8";',
      'import { notes as v0_3_9 } from "./v0.3.9";',
      "export const releaseNotes: ReleaseNotes[] = [v0_3_8];",
      "",
    ].join("\n");
    await expectFails("in-app-notes", "preview", {}, { index });
  });
  it("fails for main when the notes file is missing", async () => {
    await expectFails("in-app-notes", "main", {}, { notesFile: false });
  });
});

describe("check: contains-target", () => {
  it("fails when the source branch does not contain the target branch", async () => {
    await expectFails("contains-target", "preview", { containsTarget: async () => false });
  });
  it("names the preview into dev back-merge when the target is preview", async () => {
    const report = await expectFails("contains-target", "preview", { containsTarget: async () => false });
    const message = byId(report, "contains-target").message;
    expect(message).toContain("preview into dev");
    expect(message).not.toContain("main into preview");
  });
  it("names the main into preview back-merge when the target is main", async () => {
    const report = await expectFails("main-tree-equals-preview", "main", { mainTreeEqualsPreview: async () => false });
    const message = byId(report, "main-tree-equals-preview").message;
    expect(message).toContain("main into preview");
    expect(message).not.toContain("preview into dev");
  });
});

describe("check: main-in-preview (#2186)", () => {
  it("is listed directly after contains-target for preview, and not for main", () => {
    expect(PREVIEW_CHECKS.indexOf("main-in-preview")).toBe(PREVIEW_CHECKS.indexOf("contains-target") + 1);
    expect(PREVIEW_CHECKS.indexOf("contains-target")).toBeGreaterThanOrEqual(0);
    expect(MAIN_CHECKS).not.toContain("main-in-preview");
  });
  it("passes when preview contains main", async () => {
    const report = await run("preview", { previewContainsMain: async () => true });
    expect(byId(report, "main-in-preview")?.ok).toBe(true);
  });
  it("fails when preview does not contain main, and names the missing back-merge", async () => {
    const report = await expectFails("main-in-preview", "preview", { previewContainsMain: async () => false });
    const message = byId(report, "main-in-preview").message;
    expect(message).toContain("main into preview");
    expect(message).toContain("main -> preview back-merge");
    expect(message).not.toContain("preview into dev");
  });
  it("fails as could not check when the lookup throws, and the other checks still run", async () => {
    const report = await run("preview", {
      previewContainsMain: async () => {
        throw new Error("refs/remotes/origin/main is missing");
      },
    });
    const r = byId(report, "main-in-preview");
    expect(r.ok).toBe(false);
    expect(r.message).toContain("could not check");
    expect(r.message).toContain("refs/remotes/origin/main is missing");
    expect(report.ok).toBe(false);
    expect(report.results.map((x) => x.id).sort()).toEqual([...PREVIEW_IDS].sort());
    expect(report.results.filter((x) => !x.ok).map((x) => x.id)).toEqual(["main-in-preview"]);
  });
  it("is not run for the main target, and leaves that list unchanged", async () => {
    let asked = 0;
    const report = await run("main", {
      previewContainsMain: async () => {
        asked += 1;
        return false;
      },
    });
    expect(asked).toBe(0);
    expect(byId(report, "main-in-preview")).toBeUndefined();
    expect(report.results.map((r) => r.id).sort()).toEqual([...MAIN_IDS].sort());
    expect(report.ok).toBe(true);
  });
  it("does not change what contains-target says", async () => {
    const report = await run("preview", { previewContainsMain: async () => false });
    expect(byId(report, "contains-target").ok).toBe(true);
  });
});

describe("check: base-image", () => {
  it("fails when the base image pin is not current", async () => {
    await expectFails("base-image", "preview", { baseImageCurrent: async () => false });
  });
});

describe("check: base-image could not check (#2036)", () => {
  it("is reported as a failure when the lookup rejects (script exit 2)", async () => {
    await expectFails("base-image", "preview", {
      baseImageCurrent: async () => {
        throw new Error("check-base-image-current.sh could not check");
      },
    });
  });
});

describe("check: sidecar-pins", () => {
  it("fails when the sidecar pins are not current", async () => {
    await expectFails("sidecar-pins", "preview", { sidecarPinsCurrent: async () => false });
  });
});

describe("check: upgrade-matrix", () => {
  const matrix = (o) => async () => ({
    updateFrom: ["v0.3.7", "v0.3.6", "v0.3.5"],
    newestStable: ["v0.3.7", "v0.3.6", "v0.3.5"],
    releases: ["v0.3.7", "v0.3.6", "v0.3.5", "v0.3.4"],
    blockedFrom: {},
    ...o,
  });
  // #2152: nothing reads the two skip flags any more, so neither blocks a release.
  it.each(["matrix", "launcher"])("no longer fails when the %s flag is false (#2152)", async (flag) => {
    expect(byId(await run("preview", { upgradeMatrix: matrix({ [flag]: "false" }) }), "upgrade-matrix").ok).toBe(true);
  });
  it("fails when updateFrom is not the newest three stable tags", async () => {
    await expectFails("upgrade-matrix", "preview", {
      upgradeMatrix: matrix({ updateFrom: ["v0.3.6", "v0.3.5", "v0.3.4"] }),
    });
  });
  it("passes when updateFrom matches", async () => {
    expect(byId(await run("preview", { upgradeMatrix: matrix({}) }), "upgrade-matrix").ok).toBe(true);
  });
  // #2113: v0.3.8 is a blocked starting release, left out of updateFrom with no
  // older release in its place. newestStable stays the newest three stable
  // tags as git lists them; the check leaves the blocked one out itself.
  it("passes when updateFrom leaves the blocked v0.3.8 out of the newest three (#2113)", async () => {
    const upgradeMatrix = matrix({
      updateFrom: ["v0.3.10", "v0.3.9"],
      newestStable: ["v0.3.10", "v0.3.9", "v0.3.8"],
      releases: ["v0.3.10", "v0.3.9", "v0.3.8", "v0.3.7"],
      blockedFrom: { "v0.3.8": "v0.3.10" },
    });
    expect(byId(await run("preview", { upgradeMatrix }), "upgrade-matrix").ok).toBe(true);
  });
  it("fails when updateFrom still lists the blocked v0.3.8 (#2113)", async () => {
    await expectFails("upgrade-matrix", "preview", {
      upgradeMatrix: matrix({ updateFrom: ["v0.3.10", "v0.3.9", "v0.3.8"], newestStable: ["v0.3.10", "v0.3.9", "v0.3.8"] }),
    });
  });
  it("fails when updateFrom puts an older release in the blocked one's place (#2113)", async () => {
    await expectFails("upgrade-matrix", "preview", {
      upgradeMatrix: matrix({ updateFrom: ["v0.3.10", "v0.3.9", "v0.3.7"], newestStable: ["v0.3.10", "v0.3.9", "v0.3.8"] }),
    });
  });

  // #2113 note 86732: the manifest carries each blocked release's stop in
  // blockedFrom; readiness fails when it differs from the list's stops for
  // every blocked release still among the stable tags. Assumed shape: the
  // lookup adds `releases` (every stable tag, newest first) and `blockedFrom`.
  const v0312 = {
    updateFrom: ["v0.3.11", "v0.3.10", "v0.3.9"],
    newestStable: ["v0.3.11", "v0.3.10", "v0.3.9"],
    releases: ["v0.3.11", "v0.3.10", "v0.3.9", "v0.3.8", "v0.3.7"],
  };
  it("passes v0.3.12's lists, whose blockedFrom keeps v0.3.8 after it left the window (#2113)", async () => {
    const upgradeMatrix = matrix({ ...v0312, blockedFrom: { "v0.3.8": "v0.3.10" } });
    expect(byId(await run("preview", { upgradeMatrix }), "upgrade-matrix").ok).toBe(true);
  });
  it.each([
    ["is {} while v0.3.8 is a stable tag", {}],
    ["names another stop for v0.3.8", { "v0.3.8": "v0.3.9" }],
    ["names a release the list does not block", { "v0.3.8": "v0.3.10", "v0.3.7": "v0.3.9" }],
  ])("fails when blockedFrom %s (#2113)", async (_name, blockedFrom) => {
    const report = await expectFails("upgrade-matrix", "preview", { upgradeMatrix: matrix({ ...v0312, blockedFrom }) });
    expect(byId(report, "upgrade-matrix").message).toContain("blockedFrom");
  });
});

describe("no secret value in any message", () => {
  afterEach(() => {
    delete process.env.ORBIT_REUSE_TOKEN;
    delete process.env.GITLAB_TOKEN;
  });
  it("never prints an environment value in any message", async () => {
    const secret = "fake-placeholder-value";
    process.env.ORBIT_REUSE_TOKEN = secret;
    process.env.GITLAB_TOKEN = secret;
    const report = await run("preview", {
      baseImageCurrent: async () => false,
      slowGates: async () => {
        throw new Error("GitLab API answered 401");
      },
    });
    expect(report.ok).toBe(false);
    expect(JSON.stringify(report)).not.toContain(secret);
  });
});

// #2124: the lookup itself, against a real HTTP server standing in for GitLab.
// A gate job that printed `skipped: ...` exits 0 and shows as success, but is
// no evidence; its log, read at GET /jobs/<id>/trace, says so.
describe("slowGates lookup: a skipped gate job is not evidence (#2124)", () => {
  const GATES = ["screens_chromium", ...SMOKE_CHUNKS, ...FAST_GATES];
  const CHUNK = FAST_GATES[0]; // fast_coverage, the one fast gate (#2128 step 3)
  const SYSTEM_SKIP = "skipped: no system-risk change, and this is neither a delivery push nor the promotion gate";
  const LANE_SKIP = "skipped: nightly_idle";
  const OK_LOG = "Running with the runner\nall good\nCleaning up\n";
  let server;
  let requests;
  const saved = {};
  const ENV_NAMES = ["CI_API_V4_URL", "CI_PROJECT_ID", "ORBIT_REUSE_TOKEN", "GITLAB_TOKEN", "CI_COMMIT_SHA", "CI_MERGE_REQUEST_SOURCE_BRANCH_SHA"];

  // pipelines: [{ id, jobs: [{ name, status?, log? , unreadable? }] }], newest first. Job ids are id * 100 + index.
  async function serve(pipelines) {
    requests = [];
    const jobsOf = (pipeline) =>
      pipeline.jobs.map((job, index) => ({ id: pipeline.id * 100 + index, name: job.name, status: job.status ?? "success", allow_failure: job.allow_failure, spec: job }));
    server = createServer((request, response) => {
      const url = new URL(request.url, "http://localhost");
      const path = url.pathname.replace("/api/v4/projects/49", "");
      requests.push(`${request.method} ${path}`);
      const json = (body, status = 200) => {
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify(body));
      };
      if (path === "/pipelines") {
        if (url.searchParams.get("ref") !== "dev") return json([]);
        return json(
          pipelines.map((pipeline) => ({
            id: pipeline.id,
            sha: SOURCE_SHA,
            ref: "dev",
            status: "success",
            created_at: new Date().toISOString(),
            web_url: `https://gitlab.example.test/ai/orbit/-/pipelines/${pipeline.id}`,
          })),
        );
      }
      if (path.startsWith("/repository/compare")) return json({ diffs: [] });
      const listing = /^\/pipelines\/(\d+)\/jobs$/u.exec(path);
      if (listing) {
        const pipeline = pipelines.find((candidate) => candidate.id === Number(listing[1]));
        return json(pipeline ? jobsOf(pipeline).map(({ id, name, status, allow_failure }) => ({ id, name, status, allow_failure })) : []);
      }
      const trace = /^\/jobs\/(\d+)\/trace$/u.exec(path);
      if (trace) {
        const id = Number(trace[1]);
        const pipeline = pipelines.find((candidate) => Math.floor(id / 100) === candidate.id);
        const job = pipeline && jobsOf(pipeline).find((candidate) => candidate.id === id);
        if (!job) return json({ message: "404 Not Found" }, 404);
        if (job.spec.unreadable) return json({ message: "boom" }, 500);
        response.writeHead(200, { "content-type": "text/plain" });
        return response.end(job.spec.log ?? OK_LOG);
      }
      return json({ message: "unexpected" }, 404);
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    process.env.CI_API_V4_URL = `http://127.0.0.1:${server.address().port}/api/v4`;
  }

  beforeEach(() => {
    for (const name of ENV_NAMES) saved[name] = process.env[name];
    process.env.CI_PROJECT_ID = "49";
    process.env.ORBIT_REUSE_TOKEN = "TEST-READINESS-TOKEN-NOT-REAL";
    process.env.CI_COMMIT_SHA = SOURCE_SHA;
    delete process.env.CI_MERGE_REQUEST_SOURCE_BRANCH_SHA;
    delete process.env.GITLAB_TOKEN;
  });
  afterEach(async () => {
    for (const name of ENV_NAMES) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
    if (server) await new Promise((resolve) => server.close(resolve));
    server = undefined;
  });

  // An override named `smoke` applies to both chunks; one named `smoke 2/2` to that chunk alone.
  const gates = (overrides = {}) => GATES.map((name) => ({ name, ...(overrides[name] ?? overrides[name.replace(/ \d+\/\d+$/u, "")] ?? {}) }));
  const idleNight = (id) => ({ id, jobs: [{ name: "classify" }, ...gates(Object.fromEntries(GATES.map((name) => [name, { log: `${OK_LOG}${LANE_SKIP}\n` }])))] });
  const failedRun = (id) => ({ id, jobs: gates({ screens_chromium: { status: "failed" } }) });
  const passingRun = (id) => ({ id, jobs: gates() });

  async function lookup() {
    const writes = [];
    const original = process.stderr.write;
    process.stderr.write = (chunk) => (writes.push(String(chunk)), true);
    try {
      const lookups = realLookups({ repoDir: repo(), target: "preview", remote: "origin" });
      const evidence = await lookups.slowGates();
      const report = await run("preview", { slowGates: async () => evidence });
      return { evidence, check: byId(report, "slow-gates-green"), stderr: writes.join("") };
    } finally {
      process.stderr.write = original;
    }
  }

  it("is red, naming the failed run's gates, when an idle nightly with skipped-green gates is newer than a failed real run", async () => {
    await serve([idleNight(400), failedRun(300)]);
    const { evidence, check, stderr } = await lookup();
    expect(evidence.browser.pipeline.id).toBe(300);
    expect(evidence.fast.pipeline.id).toBe(300);
    expect(check.ok).toBe(false);
    expect(check.message).toContain("pipeline 300");
    expect(check.message).toContain("screens_chromium is failed");
    expect(check.message).not.toContain("pipeline 400");
    expect(stderr).toMatch(/pipeline 400\b/u);
    expect(stderr).toMatch(/skipped/u);
  });

  it("is green, standing on the real run, when the idle nightly is in front of a passing real run", async () => {
    await serve([idleNight(400), passingRun(300)]);
    const { evidence, check } = await lookup();
    expect(evidence.browser.pipeline.id).toBe(300);
    expect(evidence.fast.pipeline.id).toBe(300);
    expect(check.ok).toBe(true);
    // Only gate jobs' logs are read: shards included, the classify job never.
    expect(requests).toContain("GET /jobs/40001/trace");
    expect(requests).toContain("GET /jobs/40002/trace");
    expect(requests).not.toContain("GET /jobs/40000/trace");
  });

  it("reports no pipeline found when only an idle nightly has the tree", async () => {
    await serve([idleNight(400)]);
    const { evidence, check } = await lookup();
    expect(evidence.browser).toBeNull();
    expect(evidence.fast).toBeNull();
    expect(check.ok).toBe(false);
    expect(check.message).toContain("no dev pipeline (nightly or merge request) has the same tree as the source branch");
  });

  it("passes over a same-tree pipeline where only smoke skipped, for the browser gates", async () => {
    const skippedSmoke = { id: 400, jobs: gates({ smoke: { log: `${OK_LOG}${SYSTEM_SKIP}\n` } }) };
    await serve([skippedSmoke, passingRun(300)]);
    const { evidence, check } = await lookup();
    expect(evidence.browser.pipeline.id).toBe(300);
    expect(evidence.fast.pipeline.id).toBe(400);
    expect(check.ok).toBe(true);
  });

  it("stops the fast gates counting for a pipeline when fast_coverage skipped", async () => {
    const skippedShard = { id: 400, jobs: gates({ [CHUNK]: { log: `${OK_LOG}${LANE_SKIP}\n` } }) };
    await serve([skippedShard, passingRun(300)]);
    const { evidence } = await lookup();
    expect(evidence.fast.pipeline.id).toBe(300);
    expect(evidence.browser.pipeline.id).toBe(400);
  });

  it.each([
    ["colour codes around the line", `${OK_LOG}\u001b[0;33m${SYSTEM_SKIP}\u001b[0m\n`],
    ["a carriage return and a clear-line code before it", `${OK_LOG}\r\u001b[0K\u001b[33;1m${SYSTEM_SKIP}\u001b[0;m\r\n`],
    ["carriage returns around it", `${OK_LOG}\r${SYSTEM_SKIP}\r\n`],
  ])("sees a skipped line with %s", async (_label, log) => {
    await serve([{ id: 400, jobs: gates({ screens_chromium: { log } }) }, passingRun(300)]);
    const { evidence } = await lookup();
    expect(evidence.browser.pipeline.id).toBe(300);
  });

  it("counts a gate job whose log cannot be read as not run, and says so on stderr", async () => {
    await serve([{ id: 400, jobs: gates({ smoke: { unreadable: true } }) }, passingRun(300)]);
    const { evidence, stderr } = await lookup();
    expect(evidence.browser.pipeline.id).toBe(300);
    expect(stderr).toMatch(/400/u);
    expect(stderr).toMatch(/log|trace/iu);
  });

  it("still counts a job that stood on an earlier pass, and a log that only mentions skipped tests", async () => {
    const standing = "Standing on job 123 from pipeline 456: key abc unchanged";
    await serve([
      {
        id: 400,
        jobs: gates({
          screens_chromium: { log: `${OK_LOG}${standing}\n` },
          smoke: { log: `${OK_LOG}3 tests skipped: not on this platform\n${standing}\n` },
        }),
      },
      failedRun(300),
    ]);
    const { evidence } = await lookup();
    expect(evidence.browser.pipeline.id).toBe(400);
    expect(evidence.fast.pipeline.id).toBe(400);
    // The verdict rests on reading the gate logs (GET /jobs/<id>/trace).
    expect(requests).toContain("GET /jobs/40001/trace");
  });

  // #2124 plan C: real logs carry GitLab's `<time> <nn><O|E>[+] ` prefix on every line.
  const stamped = (text, stream = "01O") => `2026-12-17T02:06:32.843367Z ${stream} ${text}`;
  const stampedLog = (...texts) =>
    ["section_start:1765936900:step_script\r\u001b[0K" + stamped("Executing step_script", "00O"), ...texts.map((text) => stamped(text))].join("\n") + "\n";

  describe("real, timestamped logs (#2124 plan C)", () => {
    it("does not take a gate job whose timestamped log says skipped as evidence", async () => {
      const skipped = stampedLog("skipped: dev has not moved since the last nightly browser run (#1412)");
      await serve([{ id: 400, jobs: gates({ screens_chromium: { log: skipped }, smoke: { log: skipped } }) }, failedRun(300)]);
      const { evidence, check, stderr } = await lookup();
      expect(evidence.browser.pipeline.id).toBe(300);
      expect(check.ok).toBe(false);
      expect(check.message).toContain("screens_chromium is failed");
      expect(stderr).toMatch(/pipeline 400 passed over for .*: (screens_chromium|smoke) skipped itself/u);
    });

    it("passes over a pipeline when a stderr-stream (E) line says skipped", async () => {
      const log = `${stamped("Running with the runner", "00O")}\n${stamped("skipped: nightly_idle", "01E")}\n`;
      await serve([{ id: 400, jobs: gates({ [CHUNK]: { log } }) }, passingRun(300)]);
      const { evidence, stderr } = await lookup();
      expect(evidence.fast.pipeline.id).toBe(300);
      expect(stderr).toContain(`pipeline 400 passed over for ${FAST_GATES.join("")}: ${CHUNK} skipped itself`);
    });

    it("still counts a job whose timestamped log merely has 'skipped:' later in a line", async () => {
      const log = stampedLog("3 tests skipped: not on this platform", "Standing on job 123 from pipeline 456: key abc unchanged");
      await serve([{ id: 400, jobs: gates({ screens_chromium: { log }, smoke: { log } }) }, failedRun(300)]);
      const { evidence } = await lookup();
      expect(evidence.browser.pipeline.id).toBe(400);
    });
  });

  // The log size cap (MAX_TRACE_BYTES, 64 MiB): over it, the job counts as not run.
  describe("the trace size cap (#2124)", () => {
    const CAP = 64 * 1024 * 1024;
    const bodyOf = (bytes) => `${"x".repeat(bytes - 1)}\n`;

    it("counts a gate job whose log is over the cap as not run, naming it on stderr", async () => {
      await serve([{ id: 400, jobs: gates({ smoke: { log: bodyOf(CAP + 1024) } }) }, passingRun(300)]);
      const { evidence, stderr } = await lookup();
      expect(evidence.browser.pipeline.id).toBe(300);
      expect(stderr).toMatch(/pipeline 400 not accepted for .*: the log of smoke \d\/2 could not be read \(.*byte cap\)/u);
    });

    it("counts a gate job whose log is just under the cap", async () => {
      await serve([{ id: 400, jobs: gates({ smoke: { log: bodyOf(CAP - 1024) } }) }, passingRun(300)]);
      const { evidence } = await lookup();
      expect(evidence.browser.pipeline.id).toBe(400);
    });
  });

  // Fake timers cannot reach the real socket and AbortSignal.timeout, so this
  // checks the per-request limit handed to the fetch layer instead.
  describe("a slow trace (#2124 Low)", () => {
    it("allows the trace request at least 120 s, not the default 30 s", async () => {
      await serve([passingRun(300)]);
      const timeouts = [];
      const original = AbortSignal.timeout.bind(AbortSignal);
      const spy = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => (timeouts.push(ms), original(ms)));
      try {
        await lookup();
      } finally {
        spy.mockRestore();
      }
      expect(requests.some((entry) => /\/trace$/u.test(entry))).toBe(true);
      expect(Math.max(...timeouts)).toBeGreaterThanOrEqual(120_000);
    });
  });

  // #2129: GitLab reports a job that ended with an allowed exit code (3, the
  // quarantined fidelity checks) as status failed with allow_failure true.
  describe("a quarantined-only failure (#2129)", () => {
    const quarantined = { status: "failed", allow_failure: true };
    const checkFor = async (overrides, extra = []) => {
      await serve([{ id: 300, jobs: [...gates(overrides), ...extra] }]);
      return (await lookup()).check;
    };

    it.each(["screens_chromium", ...SMOKE_CHUNKS])("counts %s as passed, naming the quarantined failure, when it failed with allow_failure true", async (gate) => {
      const result = await checkFor({ [gate]: quarantined });
      expect(result.ok).toBe(true);
      expect(result.message).toContain(`${gate} passed with quarantined failures`);
    });

    it.each([
      ["screens_chromium", { status: "failed", allow_failure: false }],
      ["screens_chromium", { status: "failed" }],
      ["smoke 1/2", { status: "failed", allow_failure: false }],
      ["smoke 2/2", { status: "failed" }],
    ])("stays red for %s failed with %j", async (gate, spec) => {
      const result = await checkFor({ [gate]: spec });
      expect(result.ok).toBe(false);
      expect(result.message).toContain(`${gate.replace(/ \d+\/\d+$/u, "")} is failed`);
    });

    it("stays red when fast_coverage failed with allow_failure true (only the browser gates have a quarantine exit)", async () => {
      const result = await checkFor({ [CHUNK]: quarantined });
      expect(result.ok).toBe(false);
      expect(result.message).toContain(`${CHUNK} is failed`);
    });

    it("does not report a rig_* job that failed with allow_failure true", async () => {
      const result = await checkFor({}, [{ name: "rig_desktop", ...quarantined }]);
      expect(result.ok).toBe(true);
      expect(result.message).not.toContain("rig_desktop failed");
      expect(result.message).toContain("rig_desktop passed with quarantined failures");
    });

    it("still reports a rig_* job that failed without allow_failure", async () => {
      const result = await checkFor({}, [{ name: "rig_desktop", status: "failed" }]);
      expect(result.ok).toBe(false);
      expect(result.message).toContain("rig_desktop failed");
    });
  });
});

describe("check: slow-gates-green", () => {
  // Today's sentences, which the build note keeps unchanged (#1953), less the test chunks, no longer its jobs (#2128).
  const SUCCESS = "screens_chromium, smoke and fast_coverage are green on a dev pipeline with this tree";
  const NONE =
    "no dev pipeline (nightly or merge request) has the same tree as the source branch, so screens_chromium, smoke and fast_coverage are unproven for it: run a pipeline on dev with ORBIT_NIGHTLY_BROWSERS=true (or wait for the nightly, or put `Cut: release` on the landing) on this exact commit, then re-run this check";
  const RELAXED_SHA = "3c9d0e1f2a3b4c5d6e7f80910111213141516171";
  const BROWSER_JOBS = jobsOf(["screens_chromium", "smoke"]);
  const FAST_JOBS = jobsOf(FAST_GATES);
  const UNREACHABLE = ["docs/flakes.md", ".github/supply-chain-policy.json", "docker-compose.yml [orbit-ollama, orbit-ollama-model-pull]"];
  const relaxedBrowser = ({ id = 410, jobs = BROWSER_JOBS, unreachable = UNREACHABLE } = {}) => ({
    pipeline: pipelineRef(id, RELAXED_SHA),
    match: "relaxed",
    unreachable,
    jobs,
  });
  const exactFast = ({ id = 420, jobs = FAST_JOBS } = {}) => ({ pipeline: pipelineRef(id), jobs });
  const check = async (gates) => byId(await run("preview", { slowGates: async () => gates }), "slow-gates-green");

  it("passes with today's sentence when same-tree pipelines settle both kinds", async () => {
    const result = await check(exactGates());
    expect(result.ok).toBe(true);
    expect(result.message).toBe(SUCCESS);
  });

  it("passes with today's sentence when two same-tree pipelines settle one kind each, shards and rig jobs included", async () => {
    const result = await check({
      browser: { pipeline: pipelineRef(430), match: "exact", unreachable: [], jobs: [...BROWSER_JOBS, ...jobsOf(["rig_desktop"])] },
      fast: exactFast({ id: 400 }),
      rejected: null,
    unread: null,
    });
    expect(result.ok).toBe(true);
    expect(result.message).toBe(SUCCESS);
  });

  // #2163 point 9: screens_chromium is three chunks, `screens_chromium 1/3` to `3/3`; every one must be green.
  describe("screens_chromium in three chunks (#2163)", () => {
    const CHUNKS = [1, 2, 3].map((n) => `screens_chromium ${n}/3`);
    const gatesWith = (chunks) => exactGates({ jobs: [...chunks, ...jobsOf(["smoke", ...FAST_GATES])] });

    it("passes when all three chunks are green", async () => {
      const result = await check(gatesWith(jobsOf(CHUNKS)));
      expect(result.ok).toBe(true);
      expect(result.message).toBe(SUCCESS);
    });

    it.each(CHUNKS)("fails when %s failed, naming screens_chromium", async (red) => {
      const chunks = jobsOf(CHUNKS).map((job) => (job.job === red ? { ...job, status: "failed" } : job));
      const result = await check(gatesWith(chunks));
      expect(result.ok).toBe(false);
      expect(result.message).toContain("screens_chromium");
      expect(result.message).toContain("failed");
    });

    it.each(CHUNKS)("fails when %s is absent from the pipeline, though the other two are green", async (missing) => {
      const result = await check(gatesWith(jobsOf(CHUNKS.filter((name) => name !== missing))));
      expect(result.ok).toBe(false);
      expect(result.message).toContain("screens_chromium");
    });

    it("fails when a chunk was cancelled or skipped rather than green", async () => {
      for (const status of ["canceled", "skipped", "running"]) {
        const chunks = jobsOf(CHUNKS).map((job) => (job.job === CHUNKS[2] ? { ...job, status } : job));
        expect((await check(gatesWith(chunks))).ok, status).toBe(false);
      }
    });
  });

  // #2166 point 19: smoke is two chunks, `smoke 1/2` and `smoke 2/2`; both must be green, and they must agree on the total.
  describe("smoke in two chunks (#2166)", () => {
    const gatesWith = (chunks) => exactGates({ jobs: [...jobsOf(["screens_chromium"]), ...chunks, ...jobsOf(FAST_GATES)] });

    it("passes when both chunks are green, with today's sentence", async () => {
      const result = await check(gatesWith(jobsOf(SMOKE_CHUNKS)));
      expect(result.ok).toBe(true);
      expect(result.message).toBe(SUCCESS);
    });

    it.each(SMOKE_CHUNKS)("fails when %s failed, naming smoke", async (red) => {
      const chunks = jobsOf(SMOKE_CHUNKS).map((job) => (job.job === red ? { ...job, status: "failed" } : job));
      const result = await check(gatesWith(chunks));
      expect(result.ok).toBe(false);
      expect(result.message).toContain("smoke");
      expect(result.message).toContain("failed");
    });

    it.each(SMOKE_CHUNKS)("fails when %s is absent, though the other is green", async (missing) => {
      const result = await check(gatesWith(jobsOf(SMOKE_CHUNKS.filter((name) => name !== missing))));
      expect(result.ok).toBe(false);
      expect(result.message).toContain("smoke");
      expect(result.message).toContain(`${missing} did not run`);
    });

    it("fails when a chunk was cancelled, skipped or still running", async () => {
      for (const status of ["canceled", "skipped", "running"]) {
        const chunks = jobsOf(SMOKE_CHUNKS).map((job) => (job.job === SMOKE_CHUNKS[1] ? { ...job, status } : job));
        expect((await check(gatesWith(chunks))).ok, status).toBe(false);
      }
    });

    it("fails when the chunks disagree about the total", async () => {
      const result = await check(gatesWith(jobsOf(["smoke 1/2", "smoke 2/3"])));
      expect(result.ok).toBe(false);
      expect(result.message).toMatch(/smoke has chunks of different totals/u);
    });

    it("fails for a single job named smoke, which is neither chunk", async () => {
      const result = await check(gatesWith([{ job: "smoke", status: "success" }]));
      expect(result.ok).toBe(false);
      expect(result.message).toContain("smoke 1/2 did not run");
    });
  });

  it("passes on an earlier browser run when the change cannot reach it, naming both pipelines and the paths", async () => {
    const browser = relaxedBrowser();
    const fast = exactFast();
    const result = await check({ browser, fast, rejected: null, unread: null });
    expect(result.ok).toBe(true);
    expect(result.message).toContain(String(browser.pipeline.id));
    expect(result.message).toContain(browser.pipeline.url);
    expect(result.message).toContain(RELAXED_SHA);
    for (const entry of UNREACHABLE) expect(result.message).toContain(entry);
    expect(result.message).toContain(String(fast.pipeline.id));
    expect(result.message).toContain(fast.pipeline.url);
  });

  it("fails on a red relaxed browser pipeline, naming it and the job, and says to fix it on dev", async () => {
    const browser = relaxedBrowser({ jobs: [{ job: "screens_chromium", status: "success" }, { job: "smoke 1/2", status: "success" }, { job: "smoke 2/2", status: "failed" }] });
    const result = await check({ browser, fast: exactFast(), rejected: null, unread: null });
    expect(result.ok).toBe(false);
    expect(result.message).toContain(String(browser.pipeline.id));
    expect(result.message).toContain("smoke");
    expect(result.message).toContain("Fix it on dev");
  });

  it("fails on a red same-tree pipeline for either kind, naming it and the job", async () => {
    const redBrowser = exactGates({ jobs: jobsOf(["screens_chromium", "smoke", ...FAST_GATES]).map((j) => (j.job === "screens_chromium" ? { ...j, status: "failed" } : j)) });
    let result = await check(redBrowser);
    expect(result.ok).toBe(false);
    expect(result.message).toContain("500");
    expect(result.message).toContain("screens_chromium");
    expect(result.message).toContain("Fix it on dev");

    const fast = exactFast({ jobs: [...jobsOf(FAST_GATES.filter((gate) => gate !== "fast_coverage")), { job: "fast_coverage", status: "canceled" }] });
    result = await check({ browser: relaxedBrowser(), fast, rejected: null, unread: null });
    expect(result.ok).toBe(false);
    expect(result.message).toContain(String(fast.pipeline.id));
    expect(result.message).toContain("fast_coverage");
    expect(result.message).toContain("Fix it on dev");
  });

  it("fails when a rig_* job failed on the pipeline accepted for the browser gates", async () => {
    const browser = relaxedBrowser({ jobs: [...BROWSER_JOBS, { job: "rig_desktop", status: "failed" }] });
    const result = await check({ browser, fast: exactFast(), rejected: null, unread: null });
    expect(result.ok).toBe(false);
    expect(result.message).toContain(String(browser.pipeline.id));
    expect(result.message).toContain("rig_desktop");
    expect(result.message).toContain("Fix it on dev");
  });

  it("fails with today's sentence when neither kind is settled and nothing was rejected", async () => {
    const result = await check({ browser: null, fast: null, rejected: null, unread: null });
    expect(result.ok).toBe(false);
    expect(result.message).toBe(NONE);
  });

  it("fails with today's sentence plus the newest rejected candidate and its first reaching path", async () => {
    const rejected = { pipeline: pipelineRef(440, RELAXED_SHA), reaching: "web/src/lib/about/credits.js" };
    let result = await check({ browser: null, fast: null, rejected, unread: null });
    expect(result.ok).toBe(false);
    expect(result.message).toContain(NONE);
    expect(result.message).toContain(String(rejected.pipeline.id));
    expect(result.message).toContain(rejected.pipeline.url);
    expect(result.message).toContain("web/src/lib/about/credits.js");

    const compose = { pipeline: pipelineRef(450, RELAXED_SHA), reaching: "docker-compose.yml (service orbit-app is started by CI)" };
    result = await check({ browser: null, fast: null, rejected: compose, unread: null });
    expect(result.ok).toBe(false);
    expect(result.message).toContain(NONE);
    expect(result.message).toContain("docker-compose.yml (service orbit-app is started by CI)");
  });

  it("fails when only the fast gates are unsettled, naming them as unproven", async () => {
    const result = await check({ browser: relaxedBrowser(), fast: null, rejected: null, unread: null });
    expect(result.ok).toBe(false);
    expect(result.message).not.toBe(NONE);
    expect(result.message).toContain("fast_coverage");
    // fast_coverage is named as unproven, where the single word "fast" was (#2128).
    for (const gate of FAST_GATES) expect(result.message, gate).toContain(gate);
    expect(result.message).toContain("unproven");
  });

  it("fails when only the browser gates are unsettled, naming them as unproven", async () => {
    const result = await check({ browser: null, fast: exactFast(), rejected: null, unread: null });
    expect(result.ok).toBe(false);
    expect(result.message).not.toBe(NONE);
    expect(result.message).toContain("screens_chromium");
    expect(result.message).toContain("smoke");
    expect(result.message).toContain("unproven");
  });

  // #2122: a release landing carrying a `Cut: release` line runs the browser
  // jobs on its own tree, so the messages offer it beside the nightly.
  describe("the landing is offered as a way to get browser evidence (#2122)", () => {
    const HINT = "or put `Cut: release` on the landing";

    it("says so when neither kind is settled", async () => {
      const result = await check({ browser: null, fast: null, rejected: null, unread: null });
      expect(result.ok).toBe(false);
      expect(result.message).toContain(HINT);
    });

    it("says so when only the browser gates are unsettled", async () => {
      const result = await check({ browser: null, fast: exactFast(), rejected: null, unread: null });
      expect(result.ok).toBe(false);
      expect(result.message).toContain(HINT);
    });

    it("never calls it a label", async () => {
      const result = await check({ browser: null, fast: null, rejected: null, unread: null });
      expect(result.message).not.toMatch(/label/iu);
    });

    it("still says the earlier dev pipeline for a relaxed match on dev, as before", async () => {
      const result = await check({ browser: relaxedBrowser(), fast: exactFast(), rejected: null, unread: null });
      expect(result.ok).toBe(true);
      expect(result.message).toContain("the earlier dev pipeline");
    });
  });

  it("fails as no pipeline found for anything but the new shape: the old job array, null, or a missing key", async () => {
    const oldShape = jobsOf(["screens_chromium", "smoke", "fast", "fast_coverage"]);
    const { rejected: _rejected, ...noRejectedKey } = exactGates();
    const { fast: _fast, ...noFastKey } = exactGates();
    const { unread: _unread, ...noUnreadKey } = exactGates();
    for (const value of [oldShape, null, undefined, noRejectedKey, noFastKey, noUnreadKey]) {
      const result = await check(value);
      expect(result.ok, JSON.stringify(value)).toBe(false);
      expect(result.message).toMatch(/^no dev pipeline/u);
    }
  });

  // #1953 ruling (note 74840): a newer dev run whose commit is not in the checkout stops the browser search.
  describe("an unread newer dev run (#1953)", () => {
    const UNREAD = { pipeline: pipelineRef(1234, RELAXED_SHA) };
    const unreadGates = (overrides = {}) => ({ browser: null, fast: exactFast(), rejected: null, unread: UNREAD, ...overrides });

    it("fails, naming the pipeline and its commit, saying the commit is not in this checkout, advising fetch dev, ending with re-run", async () => {
      const result = await check(unreadGates());
      expect(result.ok).toBe(false);
      expect(result.message).toContain("1234");
      expect(result.message).toContain(UNREAD.pipeline.url);
      expect(result.message).toContain(RELAXED_SHA);
      expect(result.message).toContain("screens_chromium");
      expect(result.message).toContain("smoke");
      expect(result.message).toContain("unproven");
      expect(result.message).toContain("not in this checkout");
      expect(result.message).toContain("fetch dev");
      expect(result.message).toContain("ADR-0050");
      expect(result.message.endsWith(", then re-run this check")).toBe(true);
      expect(result.message).not.toContain("no dev pipeline has this tree");
    });

    it("appends the same clause to the no-pipeline-found message when neither kind is settled", async () => {
      const result = await check(unreadGates({ fast: null }));
      expect(result.ok).toBe(false);
      expect(result.message).toContain(NONE);
      expect(result.message).toContain(RELAXED_SHA);
      expect(result.message).toContain("not in this checkout");
      expect(result.message).toContain("fetch dev");
    });

    it("says both when a rejected candidate and an unread one are set", async () => {
      const rejected = { pipeline: pipelineRef(440, RELAXED_SHA), reaching: "web/src/lib/about/credits.js" };
      const result = await check(unreadGates({ rejected }));
      expect(result.ok).toBe(false);
      expect(result.message).toContain("web/src/lib/about/credits.js");
      expect(result.message).toContain("1234");
      expect(result.message).toContain("fetch dev");
    });
  });
});

// #2160: the rules are agent-infra's shared check; this check passes its verdict on.
describe("check: release-record", () => {
  it("T23: passes with the lookup's message, asked about this version", async () => {
    const asked = [];
    const report = await run("preview", {
      releaseRecord: async (version) => {
        asked.push(version);
        return { ok: true, message: "v0.3.9 is complete" };
      },
    });
    expect(byId(report, "release-record")).toEqual({ id: "release-record", ok: true, message: "v0.3.9 is complete" });
    expect(asked).toEqual(["v0.3.9"]);
  });
  it.each(["preview", "main"])("T24: fails with the lookup's message for %s", async (target) => {
    const report = await expectFails("release-record", target, { releaseRecord: async () => ({ ok: false, message: "step 2: missing" }) });
    expect(byId(report, "release-record").message).toBe("step 2: missing");
  });
  it.each([
    ["nothing", undefined],
    ["an empty object", {}],
    ["an ok that is not true", { ok: "yes", message: "x" }],
    ["a pass with no message", { ok: true }],
  ])("T25: fails when the lookup returns %s, and says something readable", async (_name, value) => {
    const report = await expectFails("release-record", "preview", { releaseRecord: async () => value });
    // Not a stringified undefined, nor a crash on the missing answer.
    expect(byId(report, "release-record").message).not.toMatch(/undefined|is not a function/u);
  });
  it("T26: a lookup that throws is 'could not check', and every other check still reports", async () => {
    const report = await expectFails("release-record", "preview", {
      releaseRecord: async () => {
        throw new Error("no network");
      },
    });
    expect(byId(report, "release-record").message).toBe("could not check: no network");
    expect(report.results.map((r) => r.id)).toEqual(PREVIEW_IDS);
    expect(report.results.filter((r) => !r.ok).map((r) => r.id)).toEqual(["release-record"]);
  });
});

describe("check: main-tree-equals-preview", () => {
  it("fails when the merge result's files differ from the preview tip's", async () => {
    await expectFails("main-tree-equals-preview", "main", { mainTreeEqualsPreview: async () => false });
  });
});

describe("check: ghcr-image", () => {
  it("fails when the sha tag is missing", async () => {
    await expectFails("ghcr-image", "main", { ghcrImage: async () => ({ shaTag: false, previewTag: true, handoff: true }) });
  });
  it("fails when :preview does not point at the sha tag", async () => {
    await expectFails("ghcr-image", "main", { ghcrImage: async () => ({ shaTag: true, previewTag: false, handoff: true }) });
  });
  it("fails when the handoff release is missing", async () => {
    await expectFails("ghcr-image", "main", { ghcrImage: async () => ({ shaTag: true, previewTag: true, handoff: false }) });
  });
});

describe("check: evidence-window", () => {
  it("fails when the evidence is 8 days old", async () => {
    await expectFails("evidence-window", "main", { evidenceAgeDays: async () => 8 });
  });
  it("passes at 7 days or fewer", async () => {
    expect(byId(await run("main", { evidenceAgeDays: async () => 7 }), "evidence-window").ok).toBe(true);
  });
});
