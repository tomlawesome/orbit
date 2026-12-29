import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, describe, expect, it } from "vitest";

import { readConfig, shardNames, jobNames } from "./ci/job-inputs.mjs";
import { jobBlocks, jobNamesOf, readCi } from "./test-support/gitlab-ci.mjs";

/*
 * #1741: `launcher_install_compat` is two chunks (`parallel: 2`) that run side
 * by side. Chunk 1 runs the launcher's two longest installs by exact name,
 * chunk 2 runs everything else (`-skip` of the same two names), so a test the
 * launcher adds later always runs somewhere. Standard pattern: the same one
 * `smoke`, `smoke_webkit` and `screens_chromium` already use -- a GitLab
 * `parallel:` count that equals `shards` in job-inputs.json, evidence and
 * reuse under the chunk's own name (`launcher_install_compat 1/2`), a limit
 * and artefact name per chunk.
 *
 * What is run is the real thing where it can be: the job's own script steps
 * that choose and check the tests (the ones naming CI_NODE_INDEX,
 * CI_NODE_TOTAL or `go test`) are executed in bash, in a scratch project
 * directory, with stand-ins on PATH for what needs a host: `go` (which applies
 * Go's own -run and -skip rules to a list of test names and prints what it
 * ran), `setpriv`, `docker`, `node`, `curl` and `sleep`. The job must therefore
 * keep the selection, the `go test` and the check of what ran in steps that
 * can run on their own: they may call scripts under scripts/ (linked into the
 * scratch directory) and read CI_NODE_INDEX, CI_NODE_TOTAL, CI_PROJECT_DIR and
 * the job's own variables, and nothing from the steps that were not chosen.
 * What only a real CI run can prove (the time of a chunk, GitLab expanding
 * `$CI_NODE_INDEX` in `name:`) is not asserted here.
 */
const repo = (path) => fileURLToPath(new URL(`../${path}`, import.meta.url));
const ci = readCi();
const blocks = jobBlocks(ci);
const job = blocks.get("launcher_install_compat") ?? "";

const HEALTHY = "TestLive_InstallHealthyEndpointThenRemove";
const PORT = "TestLive_InstallPortConflictFailsCleanly";
const CHUNK_ONE = [HEALTHY, PORT];

const isComment = (line) => /^\s*#/u.test(line);
const code = (text) => text.split("\n").filter((line) => !isComment(line)).join("\n");

// The entries of a job's `script:`, one string each (a `- |` block is one entry), comments removed.
function scriptSteps(block) {
  const lines = block.split("\n");
  const start = lines.indexOf("  script:");
  if (start < 0) return [];
  const steps = [];
  let current = null;
  for (const line of lines.slice(start + 1)) {
    if (/^ {2}\S/u.test(line) || /^\S/u.test(line)) break;
    if (/^ {4}- /u.test(line)) {
      if (current) steps.push(current);
      current = [line.slice(6)];
    } else if (current) current.push(line.replace(/^ {6}/u, ""));
  }
  if (current) steps.push(current);
  return steps
    .map((step) => (/^\|[-+]?\s*$/u.test(step[0]) ? step.slice(1) : step))
    .map((step) => step.filter((line) => !isComment(line)).join("\n").trim())
    .filter(Boolean);
}

// The `variables:` of a job, as the job sets them.
function variablesOf(block) {
  const lines = block.split("\n");
  const start = lines.indexOf("  variables:");
  if (start < 0) return {};
  const found = {};
  for (const line of lines.slice(start + 1)) {
    if (/^ {2}\S/u.test(line) || /^\S/u.test(line)) break;
    const match = /^ {4}([A-Z0-9_]+): (.*)$/u.exec(line);
    if (match) found[match[1]] = match[2].replace(/\s+#.*$/u, "").replace(/^"(.*)"$/u, "$1");
  }
  return found;
}

// `needs:` entries of the job: { job, artifacts, optional }.
function needsOf(block) {
  const lines = block.split("\n");
  const at = lines.indexOf("  needs:");
  const items = [];
  for (const line of lines.slice(at + 1)) {
    if (/^ {2}\S/u.test(line)) break;
    let match;
    if ((match = /^ {4}- job: (\S+)/u.exec(line))) items.push({ job: match[1] });
    else if ((match = /^ {6}(artifacts|optional): (\w+)/u.exec(line)) && items.length) items.at(-1)[match[1]] = match[2];
  }
  return items;
}

/* ---- the Go stand-in -------------------------------------------------------- */

// `go test` as far as the job uses it: -run and -skip by Go's rules (the first
// element of a slash-separated pattern, matched anywhere in the name unless
// anchored), -v, -json and -list output, the exit status, and a record of every
// call in $FAKE_GO_LOG: one JSON line with the arguments, the environment the
// job set for the suite and the tests that ran.
const FAKE_GO = `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "version") { console.log("go version go1.24.0 linux/amd64"); process.exit(0); }
const value = (flag) => {
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === flag || args[i] === "-" + flag || args[i] === "--" + flag) return args[i + 1];
    const eq = /^--?([a-z]+)=(.*)$/s.exec(args[i]);
    if (eq && eq[1] === flag) return eq[2];
  }
  return undefined;
};
const first = (pattern) => pattern.split("/")[0];
const matches = (pattern, name) => new RegExp(first(pattern)).test(name);
const all = (process.env.FAKE_GO_TESTS ?? "").split("\\n").map((s) => s.trim()).filter(Boolean);
const failing = (process.env.FAKE_GO_FAIL ?? "").split("\\n").filter(Boolean);
const list = value("list");
const run = value("run");
const skip = value("skip");
let chosen;
if (list !== undefined) chosen = all.filter((name) => matches(list, name));
else chosen = all.filter((name) => (run === undefined || run === "" || matches(run, name)) && !(skip !== undefined && skip !== "" && matches(skip, name)));
const entry = { args, cwd: process.cwd(), rawLog: process.env.ORBIT_LAUNCHER_LIVE_RAW_LOG ?? null, ran: list === undefined ? chosen : [] };
fs.appendFileSync(process.env.FAKE_GO_LOG, JSON.stringify(entry) + "\\n");
const verbose = args.includes("-v");
const json = args.includes("-json");
if (list !== undefined) {
  for (const name of chosen) console.log(name);
  console.log("ok  \\t./test/live\\t0.002s");
  process.exit(0);
}
let failed = false;
for (const name of chosen) {
  const bad = failing.includes(name);
  failed ||= bad;
  if (json) {
    console.log(JSON.stringify({ Action: "run", Test: name }));
    console.log(JSON.stringify({ Action: bad ? "fail" : "pass", Test: name }));
  } else if (verbose) {
    console.log("=== RUN   " + name);
    console.log("--- " + (bad ? "FAIL" : "PASS") + ": " + name + " (0.00s)");
  }
}
if (chosen.length === 0 && !json) console.log("testing: warning: no tests to run");
console.log(failed ? "FAIL" : "PASS");
console.log((failed ? "FAIL" : "ok") + "  \\t./test/live\\t0.003s" + (chosen.length === 0 ? " [no tests to run]" : ""));
process.exit(failed ? 1 : 0);
`;

const SETPRIV = `#!/usr/bin/env bash
while [ "$#" -gt 0 ] && [ "$1" != "--" ]; do shift; done
shift
exec "$@"
`;
const FAKE_NODE = `#!/usr/bin/env bash
echo 4242 > "\${@: -1}"
`;
const FAKE_CURL = `#!/usr/bin/env bash
url="\${@: -1}"
path="\${url#http://*/}"
cat "$CI_PROJECT_DIR/$path"
`;
const FAKE_DOCKER = `#!/usr/bin/env bash
exit 1
`;
const FAKE_SLEEP = `#!/usr/bin/env bash
# shell-sleep-ok -- the fake that shortens the waits of the job under test
exec /bin/sleep 0.05
`;

// The launcher's own top-level tests (orbit-launcher test/live), plus names that would catch a pattern that is not anchored.
const LAUNCHER_TESTS = [
  "TestLive_UpdateExistingDeployment",
  HEALTHY,
  "TestMemoryLimitDefaults_ReadsComposeAndExample",
  "TestLive_InstallLocalAccountsThenRemove",
  PORT,
  "TestLive_InstallNotEmptyFolderNamesItAndInstallsAgain",
  "TestLive_HangDiagnosisProducesAGoroutineDump",
  "TestDiagnose_FindsASessionDetachedDescendant",
  "TestExpectWithin_TimeoutProducesTheHangDiagnosis",
  "TestMemoryDefaultProblems",
  "TestSentinelFile_IsWhereTheDocumentStoreKeepsIt",
  "TestLive_UpdateReconfiguresOnTheNewImage",
  "TestParseContainerCreates",
  "TestDigestOf",
];
const DECOYS = [`${HEALTHY}Twice`, `${PORT}AndMore`, `Old${HEALTHY}`, `Old${PORT}`];

const scratch = [];
afterAll(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), "orbit-compat-chunk-"));
  scratch.push(root);
  const bin = join(root, ".fake-bin");
  mkdirSync(bin);
  // shell-sleep-ok -- a fake command's name and its text, not a call
  for (const [name, text] of [["go", FAKE_GO], ["setpriv", SETPRIV], ["node", FAKE_NODE], ["curl", FAKE_CURL], ["docker", FAKE_DOCKER], ["sleep", FAKE_SLEEP]]) {
    writeFileSync(join(bin, name), text);
    chmodSync(join(bin, name), 0o755);
  }
  for (const dir of [".orbit-launcher-src", ".orbit-launcher-live"]) mkdirSync(join(root, dir));
  symlinkSync(repo("scripts"), join(root, "scripts"));
  copyFileSync(repo(".env-orbit.example"), join(root, ".env-orbit.example"));
  return { root, bin };
}

/*
 * Chunk `index` of `total` as the job runs it. `tests` is what the launcher's
 * suite holds; `fail` names tests that fail. Returns the exit status, the
 * output and the calls the job made to `go`.
 */
function chunkRun(index, { tests = [...LAUNCHER_TESTS, ...DECOYS], fail = [], total = "2" } = {}) {
  const steps = scriptSteps(job).filter((step) => /\bgo test\b|CI_NODE_INDEX|CI_NODE_TOTAL/u.test(step));
  if (steps.length === 0) return { found: false, status: 1, output: "the job has no step that chooses the tests from CI_NODE_INDEX", calls: [] };
  const { root, bin } = sandbox();
  const log = join(root, "go-calls.jsonl");
  writeFileSync(log, "");
  const run = spawnSync("bash", ["-c", `orbit_output() { printf x; }\n${steps.join("\n")}`], {
    cwd: root,
    encoding: "utf8",
    timeout: 120_000,
    env: {
      PATH: `${bin}:${process.env.PATH}`,
      HOME: root,
      ...variablesOf(job),
      CI_PROJECT_DIR: root,
      CI_NODE_INDEX: String(index),
      CI_NODE_TOTAL: total,
      CI_JOB_NAME: `launcher_install_compat ${index}/${total}`,
      GITHUB_OUTPUT: join(root, ".orbit-step-outputs"),
      ORBIT_IMAGE_TAG: "orbit:test",
      IMAGE_NAME: "example/orbit",
      FAKE_GO_LOG: log,
      FAKE_GO_TESTS: tests.join("\n"),
      FAKE_GO_FAIL: fail.join("\n"),
    },
  });
  const calls = readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  return { found: true, status: run.status, output: `${run.stdout}${run.stderr}`, calls };
}

// What the chunk ran, from the calls that ran tests (not a -list call).
const ranBy = (run) => run.calls.flatMap((call) => call.ran);
// The call that runs the suite.
const suiteCall = (run) => run.calls.find((call) => !call.args.includes("-list"));

/* ---- the job definition ------------------------------------------------------ */

describe("the job (#1741)", () => {
  it("is one definition run as two parallel chunks, and no second job", () => {
    expect(job, "launcher_install_compat block").not.toBe("");
    expect(job).toMatch(/^ {2}parallel: 2\s*(?:#.*)?$/mu);
    expect(jobNamesOf(ci).filter((name) => name.startsWith("launcher_install_compat"))).toEqual(["launcher_install_compat"]);
  });

  it("keeps its rules, needs, image, user and failure mode as they were", () => {
    expect(job).toMatch(/^ {2}rules: \*launcher_compat_rules\s*$/mu);
    expect(job).toMatch(/^ {2}extends: \.privileged_runner\s*$/mu);
    expect(job).toMatch(/^ {2}image: \$ORBIT_ACCEPTANCE_IMAGE\s*$/mu);
    expect(job).toMatch(/^ {2}allow_failure: false\s*$/mu);
    expect(needsOf(job)).toEqual([
      { job: "classify", artifacts: "true" },
      { job: "build_image", artifacts: "true", optional: "true" },
      { job: "build_image_release", artifacts: "true", optional: "true" },
      { job: "fast_checks", artifacts: "false", optional: "true" },
      { job: "fast_coverage", artifacts: "false", optional: "true" },
      { job: "build_launcher", artifacts: "false", optional: "true" },
      { job: "build_launcher_branch", artifacts: "false", optional: "true" },
      { job: "hotfix_promotion_gate", artifacts: "true", optional: "true" },
    ]);
    expect(code(job)).toContain("useradd --create-home --shell /bin/bash --groups docker orbit-ci");
    expect(code(job)).toMatch(/setpriv --reuid=orbit-ci --regid=orbit-ci --init-groups -- env -u CI_JOB_TOKEN\b[\s\S]*?\bgo test -tags live -count=1 -v\b/u);
  });

  it("limits the suite to 15 minutes and the job to 23 (owner's rule 83a: suite plus 8); nothing else is raised", () => {
    expect(job).toMatch(/^ {2}timeout: 23m\s*$/mu);
    expect(code(job)).not.toMatch(/-timeout 30m/u);
    expect(code(job)).not.toMatch(/^ {2}timeout: 35m/mu);
    const comment = job.slice(0, job.indexOf("\n  timeout:")).split("\n").filter(isComment).join("\n");
    expect(comment, "the comment above the timeout no longer states the old pair").not.toMatch(/\b30m\b|\b35m\b/u);
  });

  it("names the two tests of chunk 1 once each in the job, so the two chunks cannot be edited apart", () => {
    const text = code(job);
    for (const name of CHUNK_ONE) expect(text.split(name).length - 1, `${name} appears once`).toBe(1);
  });

  it("names each chunk's artefact differently, keeping everything it collected", () => {
    const artifacts = job.slice(job.indexOf("\n  artifacts:\n"));
    const name = /^ {4}name: (.+)$/mu.exec(artifacts)?.[1];
    expect(name, "the artifacts have a name").toBeDefined();
    expect(name).toMatch(/\$\{?CI_NODE_INDEX\}?/u);
    expect(name).toMatch(/orbit-launcher-compat/u);
    expect(artifacts).toMatch(/^ {6}- \.orbit-launcher-live\/\s*$/mu);
    expect(artifacts).toMatch(/^ {6}- \.orbit-launcher-diagnostics\/\s*$/mu);
    expect(artifacts).toMatch(/^ {6}- ci-evidence\/\s*$/mu);
    expect(artifacts).toMatch(/^ {4}when: always\s*$/mu);
  });

  it("decides reuse for the chunk under its own name (CI_JOB_NAME), with the evidence written last", () => {
    const steps = scriptSteps(job);
    expect(steps).toContain("*reuse_gate");
    expect(steps.at(-1)).toBe("*reuse_evidence");
    expect(steps.indexOf("*reuse_gate")).toBeLessThan(steps.findIndex((step) => /\bgo test\b/u.test(step)));
    expect(ci).toMatch(/reuse-gate\.sh "\$CI_JOB_NAME"/u);
    expect(ci).toMatch(/reuse-evidence\.sh "\$CI_JOB_NAME"/u);
    // The lane gate and the promoted-hotfix skip still ask by the bare name, as smoke_webkit's do.
    expect(code(job)).toMatch(/orbit_lane_admits launcher_install_compat \|\| exit 0/u);
    expect(steps[0]).toBe("*hotfix_promoted_skip");
  });

  it("is still needed, by its bare name and not optional, by the job that records the image", () => {
    const record = blocks.get("record_image");
    expect(record, "record_image").toBeDefined();
    expect(record).toMatch(/^ {4}- job: launcher_install_compat\s*\n(?! {6}optional)/mu);
  });
});

describe("job-inputs.json (#1741)", () => {
  const raw = JSON.parse(readFileSync(repo("scripts/ci/job-inputs.json"), "utf8"));

  it("declares two chunks, named in order, as smoke_webkit does", () => {
    expect(raw.jobs.launcher_install_compat.shards).toBe(2);
    expect(shardNames(readConfig(), "launcher_install_compat")).toEqual(["launcher_install_compat 1/2", "launcher_install_compat 2/2"]);
    expect(jobNames(readConfig())).toContain("launcher_install_compat");
  });

  it("keeps the image artefact, the deny-list and the definition axis it had", () => {
    expect(raw.jobs.launcher_install_compat).toMatchObject({ artefact: "image", deny: ["@image"], definitionCoversPipeline: true });
  });
});

describe("docs/quality-strategy.md (#1741)", () => {
  const text = readFileSync(repo("docs/quality-strategy.md"), "utf8");
  const start = text.indexOf("`launcher_install_compat` (`.gitlab-ci.yml`) installs Orbit");

  it("describes the two chunks: the two named tests, everything else, and the limits", () => {
    expect(start, "the paragraph that describes the job").toBeGreaterThan(-1);
    const end = text.indexOf("\n\n", text.indexOf("\n\n", start) + 2);
    const section = text.slice(start, end > start ? end : undefined);
    expect(section).toMatch(/two chunks/iu);
    for (const name of CHUNK_ONE) expect(section, name).toContain(name);
    expect(section).toMatch(/launcher_install_compat 1\/2/u);
    expect(section).toMatch(/launcher_install_compat 2\/2/u);
    expect(section).toMatch(/everything (?:else|except)|all (?:the )?other/iu);
    expect(section).toMatch(/15 minutes|15m/u);
    expect(section).toMatch(/23 minutes|23m/u);
  });
});

/* ---- what the chunks run, executed ------------------------------------------ */

describe("chunk 1 runs the two named installs and only those (#1741)", () => {
  const run = chunkRun(1);

  it("starts, and passes when both ran", () => {
    expect(run.found, run.output).toBe(true);
    expect(run.status, run.output).toBe(0);
  });

  it("ran exactly the two names, not tests that merely contain them", () => {
    expect([...ranBy(run)].sort()).toEqual([...CHUNK_ONE].sort());
  });

  it("selects by name with -run, not -skip", () => {
    const call = suiteCall(run);
    expect(call, "a call that ran the suite").toBeDefined();
    expect(call.args).toContain("-run");
    expect(call.args).not.toContain("-skip");
  });
});

describe("chunk 2 runs everything else (#1741)", () => {
  const run = chunkRun(2);

  it("starts, and passes when something ran", () => {
    expect(run.found, run.output).toBe(true);
    expect(run.status, run.output).toBe(0);
  });

  it("ran every test but the two, including names that merely contain them", () => {
    const expected = [...LAUNCHER_TESTS, ...DECOYS].filter((name) => !CHUNK_ONE.includes(name));
    expect([...ranBy(run)].sort()).toEqual(expected.sort());
  });

  it("selects by -skip of the two names, with no -run", () => {
    const call = suiteCall(run);
    expect(call, "a call that ran the suite").toBeDefined();
    expect(call.args).toContain("-skip");
    expect(call.args).not.toContain("-run");
  });

  it("picks up a test the launcher adds later", () => {
    const added = chunkRun(2, { tests: [...LAUNCHER_TESTS, "TestLive_BrandNewScenario"] });
    expect(ranBy(added)).toContain("TestLive_BrandNewScenario");
    expect(ranBy(chunkRun(1, { tests: [...LAUNCHER_TESTS, "TestLive_BrandNewScenario"] }))).not.toContain("TestLive_BrandNewScenario");
  });

  it("with chunk 1, covers every test once and none twice", () => {
    const tests = [...LAUNCHER_TESTS, ...DECOYS, "TestLive_BrandNewScenario"];
    const both = [...ranBy(chunkRun(1, { tests })), ...ranBy(chunkRun(2, { tests }))];
    expect([...both].sort()).toEqual([...tests].sort());
  });
});

describe("both chunks run the suite as the job always has, with the new limit (#1741)", () => {
  for (const index of [1, 2]) {
    it(`chunk ${index}: -tags live -count=1 -v -timeout 15m over ./test/live/... from the launcher checkout`, () => {
      const run = chunkRun(index);
      const call = suiteCall(run);
      expect(call, run.output).toBeDefined();
      expect(call.args.slice(0, 1)).toEqual(["test"]);
      for (const flag of ["-tags", "live", "-count=1", "-v", "./test/live/..."]) expect(call.args, flag).toContain(flag);
      expect(call.args[call.args.indexOf("-timeout") + 1]).toBe("15m");
      expect(call.cwd.endsWith(".orbit-launcher-src")).toBe(true);
    });
  }

  it("keeps each chunk's raw log under its own name, inside the one directory orbit-ci may write", () => {
    const logs = [1, 2].map((index) => suiteCall(chunkRun(index))?.rawLog);
    expect(logs[0]).toBeTruthy();
    expect(logs[1]).toBeTruthy();
    expect(logs[0]).not.toBe(logs[1]);
    for (const log of logs) expect(log).toMatch(/\.orbit-launcher-live\/[^/]+$/u);
  });
});

describe("a chunk that selected nothing, or lost a test, fails (#1741)", () => {
  const without = (name) => [...LAUNCHER_TESTS, ...DECOYS].filter((test) => test !== name);

  it("chunk 1 fails when its healthy-endpoint test has been renamed, though go itself reports a pass", () => {
    const run = chunkRun(1, { tests: without(HEALTHY) });
    expect(run.status, run.output).not.toBe(0);
  });

  it("chunk 1 fails when its port-conflict test has been renamed", () => {
    const run = chunkRun(1, { tests: without(PORT) });
    expect(run.status, run.output).not.toBe(0);
  });

  it("chunk 1 fails when neither name exists, so nothing ran", () => {
    const run = chunkRun(1, { tests: without(HEALTHY).filter((name) => name !== PORT && !DECOYS.includes(name)) });
    expect(run.status, run.output).not.toBe(0);
  });

  it("chunk 2 fails when everything it would run is gone, so nothing ran", () => {
    const run = chunkRun(2, { tests: CHUNK_ONE });
    expect(run.status, run.output).not.toBe(0);
  });

  it("chunk 2 fails when the suite has no tests at all", () => {
    expect(chunkRun(2, { tests: [] }).status).not.toBe(0);
    expect(chunkRun(1, { tests: [] }).status).not.toBe(0);
  });

  for (const index of [1, 2]) {
    it(`chunk ${index} still fails when a test it ran fails`, () => {
      const run = chunkRun(index, { fail: [index === 1 ? PORT : "TestLive_InstallLocalAccountsThenRemove"] });
      expect(run.status, run.output).not.toBe(0);
    });
  }
});
