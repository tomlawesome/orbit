import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { describe, expect, it } from "vitest";

import { CI_LANE, CI_RISK, classifyCiLane, pathRisk } from "./classify-changed-paths.mjs";
// A namespace import: a missing export fails the one test that reads it, not the file.
import * as nightlyBrowsers from "./ci/nightly-browsers.mjs";
import { UPGRADE_FROM_COUNT } from "./ci/upgrade-versions.mjs";
import { OTHER_EVENTS, pipelineOf, workflowOf } from "./test-support/ci-simulate.mjs";
import { chunkJobsText, effectiveRules, jobBlocks, readCi } from "./test-support/gitlab-ci.mjs";

// #889: `classify` hands the pipeline a lane, and each job decides for itself
// whether that lane runs it. Nothing else checks the two halves agree -- a
// mistyped job name in `orbit_lane_admits` reads as a job the lane never
// names, so it would skip in every narrow lane and no test would notice until
// somebody wondered where a check had gone. This is that test.
// #2128: with the chunk jobs of ci/chunks-jobs.yml expanded (readCi), which are what `fast`,
// `fast_docker` and `integration` became.
const gitlabCi = readCi();

// Top-level blocks by name: the shared reader (#1362).
const allBlocks = jobBlocks(gitlabCi);
// The text of a job's `rules:` entries, indented four spaces. A job whose
// `rules:` is one alias (`rules: *browser_suite_rules`, #1362) reads it from
// the hidden key that holds the list.
function rulesText(name) {
  const block = allBlocks.get(name);
  const whole = block.match(/\n {2}rules: \*(\S+)\n/u);
  if (whole) {
    const hidden = allBlocks.get(`.${whole[1]}`);
    return hidden
      .split("\n")
      .slice(1)
      .map((line) => (line === "" ? line : `  ${line}`))
      .join("\n");
  }
  return block.match(/\n {2}rules:\n((?: {4}[^\n]*\n| *\n)*)/u)?.[1] ?? null;
}

const jobs = [...allBlocks].filter(([name]) => !name.startsWith("."));

// The lane membership this pipeline is meant to have. `gitleaks` is named in
// both lanes for the record but has no guard of its own to check: it starts
// before `classify`, so it never sees ORBIT_LANE and always runs. So does
// `private-details` (#1562).
const laneMembers = {
  [CI_LANE.IGNORE_POLICY]: ["gitleaks", "licence_policy", "private-details", "supply_chain_source"],
  // #1596: knip_scan beside code_scanners; most of what it reads is scripts.
  [CI_LANE.CI]: ["code_scanners", "fast_checks", "fast_coverage", "gitleaks", "knip_scan", "private-details", "supply_chain_source"],
  // #1597: a proven empty diff runs the same four as the ignore/policy lane.
  // Spelled as a literal, not CI_LANE.NO_CHANGE, so the key means what it says
  // whether or not the classifier exports the constant yet.
  no_change: ["gitleaks", "licence_policy", "private-details", "supply_chain_source"],
};

function guardedJobs() {
  return jobs
    .map(([name, block]) => ({ name, ...withTemplate(name, block) }))
    .filter(({ block }) => /orbit_lane_admits /u.test(block));
}

// A job's text with the hidden template it `extends:`, and the name its lane
// check goes by: the template's, when the check is in the template
// (build_launcher and build_launcher_branch share .build_launcher's script and
// are one job to the lanes, #1608).
function withTemplate(name, block) {
  const parent = block.match(/^ {2}extends: (\.\S+)$/mu);
  if (!parent || !allBlocks.has(parent[1])) return { block, lane: name };
  const template = allBlocks.get(parent[1]);
  const lane = /orbit_lane_admits /u.test(block) ? name : parent[1].slice(1);
  return { block: `${block}\n${template}`, lane };
}

// A job's `needs:` as text, following the shared anchors #898 introduced: the
// gating waits are written once and taken by name, so the list a job really
// has is the anchor's, not the one line that references it.
function needsOf(block) {
  const reference = block.match(/^ {2}needs: \*(\S+)$/mu);
  if (!reference) return block;
  const anchor = allBlocks.get(`.${reference[1]}`);
  expect(anchor, `no hidden key defines *${reference[1]}`).toBeDefined();
  return anchor;
}

// Every `<lane>:<job>)` pattern the shell function matches, as pairs. The
// function is a `case` over "$ORBIT_LANE:$jobname", so its patterns are the
// membership lists themselves.
function admissions() {
  const helper = allBlocks.get(".reach_helpers");
  const body = helper.slice(helper.indexOf("orbit_lane_admits() {"));
  const arms = [...body.matchAll(/^ {6}(\S.*?)\) return 0 ;;$/gmu)];
  return arms.flatMap((arm) =>
    arm[1].split(" | ").map((pattern) => {
      const [lane, job] = pattern.split(":");
      return [lane, job];
    }),
  );
}

// The half of `classify` that turns the classifier's output into the dotenv
// artifact every other job reads: the delivery-branch and promotion collapse
// (#883/#889) and the `ci: acceptance` override (#572) all live in it. Run,
// not read: these are shell decisions, and a regex over them would pass on a
// version that decided the opposite.
function classifyEnvScript() {
  const classify = allBlocks.get("classify");
  const start = classify.indexOf("      set -eu\n      # Runs in a command substitution");
  const end = classify.indexOf("      cat classify.env");
  expect(start, "the classify env block moved").toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  return classify
    .slice(start, end + "      cat classify.env".length)
    .split("\n")
    .map((line) => line.replace(/^ {6}/u, ""))
    .join("\n");
}

// One run of that block against a synthetic classifier output, returning the
// dotenv it wrote. The output says `fast` and the CI lane throughout, so
// anything that comes back `true` came from an override rather than the diff.
// `classifierLane` is what the classifier said the lane was (#1597 added
// `no_change`, which comes with every axis off).
function runClassifyEnv(environment = {}, classifierLane = "ci") {
  const directory = mkdtempSync(join(tmpdir(), "orbit-classify-env-"));
  try {
    // The block reads the branch table from the repository (#1362), so the
    // scratch directory the job runs in carries that one script.
    mkdirSync(join(directory, "scripts", "ci"), { recursive: true });
    copyFileSync(new URL("./ci/branch-class.sh", import.meta.url), join(directory, "scripts", "ci", "branch-class.sh"));
    writeFileSync(
      join(directory, "classify-output.txt"),
      [
        "risk=fast",
        `lane=${classifierLane}`,
        "build=false",
        "integration=false",
        "system=false",
        "web=false",
        "e2e=false",
        "licence=false",
        "launcher_compat=false",
        "",
      ].join("\n"),
      "utf8",
    );
    const stdout = execFileSync("sh", ["-c", classifyEnvScript()], {
      cwd: directory,
      encoding: "utf8",
      env: { PATH: process.env.PATH, ...environment },
    });
    const written = readFileSync(join(directory, "classify.env"), "utf8");
    return {
      stdout,
      variables: Object.fromEntries(
        written
          .split("\n")
          .filter(Boolean)
          .map((line) => line.split("=")),
      ),
    };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

const everythingOn = {
  ORBIT_RISK: "system",
  ORBIT_BUILD: "true",
  ORBIT_INTEGRATION: "true",
  ORBIT_SYSTEM: "true",
  ORBIT_WEB: "true",
  ORBIT_E2E: "true",
  ORBIT_LICENCE: "true",
  ORBIT_LAUNCHER_COMPAT: "true",
  ORBIT_LANE: "full",
};

describe("pipeline lanes", () => {
  it("guards every job a narrow lane can skip", () => {
    // sidecar_images left this list in #944 (owner ruling on #923 rec 16a,
    // 2026-09-09): it no longer waits for ORBIT_LANE/ORBIT_SYSTEM inside
    // `script:`, and decides entirely from `rules: changes:` instead, which
    // needs no dotenv artifact and so needs no wait for one.
    expect(guardedJobs().map(({ name }) => name).sort()).toEqual([
      "acceptance",
      // #1927: nightly only; stops on the lane the idle/yielding nightly sets.
      "backup_drill",
      "base_image",
      "build_image",
      // #2063: the same build on a push to preview or hotfix/*, kept 7 days.
      "build_image_release",
      // ADR-0031 #3: builds the pinned launcher, but needs nothing from
      // build_image -- it is guarded because it shares *launcher_compat_rules
      // with launcher_install_compat (which does consume build_image), not
      // because it has the #1076 placeholder problem itself.
      "build_launcher",
      // #1608: the same build on every ref but the release branches.
      "build_launcher_branch",
      "code_scanners",
      "fast_checks",
      // #1933: merges the node chunks' shard blobs and runs the floor check.
      // #2128: `fast`, `fast_docker` and `integration` are chunk jobs now, in a child
      // pipeline: `chunks:plan` decides which run, and no gate here admits one by lane.
      "fast_coverage",
      // #1692: the phone film, split out of rig_webkit.
      "film_webkit",
      // #1596: report-only knip, guarded like code_scanners.
      "knip_scan",
      // #1076: it consumes build_image's artifact, so it has to stop on a
      // lane that skipped the build rather than load the placeholder.
      "launcher_install_compat",
      "licence_policy",
      // #1616: the nightly tap-floor measurement.
      "pocket_measure",
      // #2168 point 8: the filing job asks the chunks' admission question, so an idle night passes.
      "pocket_measure_filing",
      "repair_journeys",
      // #1615 (ADR-0039 section 4): the rig jobs replace fidelity and
      // fidelity_webkit; Firefox runs the rig, so smoke_firefox is gone.
      "rig_chromium",
      "rig_firefox",
      "rig_webkit",
      // #2089: the WebKit phone rig, split out of rig_webkit.
      "rig_webkit_phone",
      // #1546: the Chromium pixel screens left rig_chromium and are guarded like it.
      "screens_chromium",
      "smoke",
      "smoke_local_only",
      "smoke_webkit",
      "supply_chain_image",
      "supply_chain_source",
      // #1665: the upgrade matrix (the merge request into preview and hotfix pushes, 59a).
      "upgrade_cell",
      "upgrade_cell_launcher",
      // #1987: the rollback cell, under the same gate as the other upgrade cells.
      "upgrade_cell_rollback",
      // #2113 (owner 89a): the latest-3 two-hop cell, a job of its own for its 12m timeout.
      "upgrade_cell_two_hop",
    ]);
  });

  it("passes each job its own name, so a lane list means what it says", () => {
    for (const { name, block, lane } of guardedJobs()) {
      const calls = [...block.matchAll(/orbit_lane_admits (\S+)/gu)].map((match) => match[1]);
      // #2168 point 8: the filing job gates on the job it files for, not on its own name:
      // the chunks' question is the one that says whether any logs were due. This is the
      // only job allowed to ask for another's name; every other must ask for its own.
      const expected = name === "pocket_measure_filing" ? ["pocket_measure"] : [lane];
      expect(calls, name).toEqual(expected);
    }
  });

  it("defines the helpers before calling them, and waits for the lane", () => {
    for (const { name, block } of guardedJobs()) {
      // Same shell, so *reach_helpers has to come first in `script:`.
      expect(block.indexOf("*reach_helpers"), name).toBeGreaterThan(-1);
      expect(block.indexOf("*reach_helpers"), name).toBeLessThan(block.indexOf("orbit_lane_admits"));
      // ORBIT_LANE arrives as a dotenv artifact, so a job that reads it must
      // need `classify` and take its artifacts.
      expect(/- job: classify\n\s+artifacts: true\n/u.test(needsOf(block)), name).toBe(true);
    }
  });

  it("names the classifier's lanes and only those", () => {
    const named = new Set(admissions().map(([lane]) => lane));
    expect([...named].sort()).toEqual([CI_LANE.CI, CI_LANE.FULL, CI_LANE.IGNORE_POLICY, "no_change"].sort());
  });

  // #1823 D-F2: the Dockerfile fails the image build on an apk licence that
  // supply-chain/licence-policy.yml does not allow, so a change to that file
  // can only be proven by a build. Whichever way the lane is drawn, the lane the
  // classifier hands a policy-only change must admit build_image. Run, not
  // read: the real classifier, then the shell function itself.
  it("a change confined to supply-chain/licence-policy.yml runs in a lane that admits build_image (#1823 D-F2)", () => {
    const dockerfile = readFileSync(new URL("../Dockerfile", import.meta.url), "utf8");
    expect(dockerfile, "the image build reads the licence policy").toMatch(/^COPY supply-chain\/licence-policy\.yml /mu);
    const lane = classifyCiLane(["supply-chain/licence-policy.yml"]);
    const script = `${hiddenBlockScript(".reach_helpers")}\norbit_lane_admits build_image && echo ADMITTED || echo STOPPED`;
    const stdout = execFileSync("sh", ["-c", script], { encoding: "utf8", env: { PATH: process.env.PATH, ORBIT_LANE: lane } });
    expect(stdout, `the ${lane} lane`).toMatch(/ADMITTED/u);
  });

  it("exports no_change as a lane value", () => {
    expect(CI_LANE.NO_CHANGE).toBe("no_change");
  });

  // #1597: the empty-diff lane runs gitleaks, licence_policy, private-details
  // and supply_chain_source, and every other guarded job reports itself
  // skipped. Run, not read: the shell function itself, once per job.
  it("admits exactly four jobs in the no_change lane and no others (#1597)", () => {
    const helpers = hiddenBlockScript(".reach_helpers");
    const verdict = (lane, job) => {
      try {
        const stdout = execFileSync("sh", ["-c", `${helpers}\norbit_lane_admits ${job}`], {
          encoding: "utf8",
          env: { PATH: process.env.PATH, ORBIT_LANE: lane },
        });
        return { admitted: true, stdout };
      } catch (error) {
        return { admitted: false, stdout: String(error.stdout) };
      }
    };
    const everyJob = new Set(["classify", "flake_check", ...jobs.map(([name]) => name), ...laneMembers.no_change]);
    const admitted = [...everyJob].filter((job) => verdict("no_change", job).admitted).sort();
    expect(admitted).toEqual(["gitleaks", "licence_policy", "private-details", "supply_chain_source"]);
    for (const job of ["fast", "fast_checks", "fast_coverage", "fast_docker", "build_image", "integration", "smoke", "acceptance"]) {
      const { admitted: ran, stdout } = verdict("no_change", job);
      expect(ran, job).toBe(false);
      expect(stdout.trim(), job).toBe(`skipped: the no_change lane does not run ${job} (#889)`);
    }
  });

  it("documents the no_change lane in the lane comment block (#1597)", () => {
    const helper = allBlocks.get(".reach_helpers");
    const comment = helper.slice(0, helper.indexOf("orbit_lane_admits() {"));
    expect(comment).toMatch(/^ {2}#\s+no_change\s/mu);
  });

  it("runs exactly the jobs each lane is meant to run", () => {
    for (const [lane, expected] of Object.entries(laneMembers)) {
      const admitted = admissions()
        .filter(([candidate]) => candidate === lane)
        .map(([, job]) => job);
      // #2128 step 3: no chunk job is in the main pipeline and no gate admits one by lane.
      expect([...new Set(admitted)].sort(), lane).toEqual([...expected].sort());
    }
    // The full lane admits everything with one wildcard rather than a list.
    expect(admissions().filter(([lane]) => lane === CI_LANE.FULL)).toEqual([[CI_LANE.FULL, "*"]]);
  });

  /*
   * #572's opt-in half. Everything else here reads the diff, so a merge
   * request could only ever be made cheaper; `ci: acceptance` is how one asks
   * for the whole pipeline back.
   */
  /**
   * #1092, found while building #1078: `orbit_lane_admits` is consulted before
   * `orbit_full_gate` is ever reached, so a promotion sitting in a narrow lane
   * would skip the acceptance stage however emphatically the full gate said
   * yes. That was survivable while a `dev` push ran everything. #1078 moved
   * that catch-all onto this promotion, so a promotion that can still skip is
   * the one thing it cannot afford.
   *
   * Asserted against the lane the classifier actually emits, not against a
   * handed-in `ORBIT_LANE: "full"` -- the gate tests below assume the lane is
   * already full, which is precisely the assumption that was wrong.
   */
  it("collapses the lane to full on both promotions, even on a narrow diff", () => {
    for (const target of ["preview", "main"]) {
      const { variables } = runClassifyEnv({ CI_MERGE_REQUEST_TARGET_BRANCH_NAME: target });
      expect(variables.ORBIT_LANE, `${target}: a promotion must not sit in a narrow lane`).toBe("full");
    }
  });

  it("leaves the classifier's verdict alone without the label", () => {
    for (const labels of [undefined, "", "bug,area: ci", "ci: acceptance-later", "ci"]) {
      const { variables, stdout } = runClassifyEnv(
        labels === undefined ? {} : { CI_MERGE_REQUEST_LABELS: labels },
      );
      expect(variables, String(labels)).toEqual({
        ORBIT_RISK: "fast",
        ORBIT_BUILD: "false",
        ORBIT_INTEGRATION: "false",
        ORBIT_SYSTEM: "false",
        ORBIT_WEB: "false",
        ORBIT_E2E: "false",
        ORBIT_LICENCE: "false",
        // The CI lane does not run launcher_install_compat, and the lane
        // survives because nothing overrode it.
        ORBIT_LAUNCHER_COMPAT: "false",
        ORBIT_LANE: "ci",
      });
      expect(stdout).not.toMatch(/ci: acceptance/u);
    }
  });

  it("turns every flag on for a merge request labelled ci: acceptance", () => {
    for (const labels of [
      "ci: acceptance",
      "bug,ci: acceptance,area: ci",
      // GitLab joins with bare commas today; a spaced join still matches.
      "bug, ci: acceptance, area: ci",
    ]) {
      const { variables, stdout } = runClassifyEnv({ CI_MERGE_REQUEST_LABELS: labels });
      expect(variables, labels).toEqual(everythingOn);
      // It says so, so a full run on a trivial diff is never a mystery.
      expect(stdout).toMatch(/labelled 'ci: acceptance'/u);
    }
  });

  it("still collapses the lane for a delivery push and the promotion gate", () => {
    expect(runClassifyEnv({ CI_COMMIT_BRANCH: "dev" }).variables.ORBIT_LANE).toBe("full");
    expect(runClassifyEnv({ CI_COMMIT_BRANCH: "main" }).variables.ORBIT_LANE).toBe("full");
    expect(runClassifyEnv({ CI_COMMIT_BRANCH: "hotfix/x" }).variables.ORBIT_LANE).toBe("full");
    expect(runClassifyEnv({ CI_MERGE_REQUEST_TARGET_BRANCH_NAME: "main" }).variables.ORBIT_LANE)
      .toBe("full");
    // A delivery push widens the lane without claiming the diff was riskier
    // than it was: only the label rewrites the axes.
    expect(runClassifyEnv({ CI_COMMIT_BRANCH: "dev" }).variables.ORBIT_SYSTEM).toBe("false");
  });

  /*
   * #1597: `no_change` is a merge-request and branch-pipeline economy like the
   * other narrow lanes. The classifier says it with every axis off; the events
   * that run everything must still turn it into `full`.
   */
  it("passes no_change through on an ordinary merge request or branch pipeline (#1597)", () => {
    for (const environment of [
      {},
      { CI_MERGE_REQUEST_TARGET_BRANCH_NAME: "dev" },
      { CI_COMMIT_BRANCH: "feature/x" },
      { CI_MERGE_REQUEST_LABELS: "bug,area: ci" },
    ]) {
      const { variables } = runClassifyEnv(environment, "no_change");
      expect(variables.ORBIT_LANE, JSON.stringify(environment)).toBe("no_change");
      expect(variables.ORBIT_RISK).toBe("fast");
      expect(variables.ORBIT_BUILD).toBe("false");
      expect(variables.ORBIT_INTEGRATION).toBe("false");
      expect(variables.ORBIT_SYSTEM).toBe("false");
      expect(variables.ORBIT_WEB).toBe("false");
      expect(variables.ORBIT_E2E).toBe("false");
      expect(variables.ORBIT_LICENCE).toBe("false");
      expect(variables.ORBIT_LAUNCHER_COMPAT).toBe("false");
    }
  });

  it("collapses no_change to full on every event that runs everything (#1597)", () => {
    for (const environment of [
      { CI_COMMIT_BRANCH: "dev" },
      { CI_COMMIT_BRANCH: "preview" },
      { CI_COMMIT_BRANCH: "main" },
      { CI_COMMIT_BRANCH: "hotfix/x" },
      { CI_MERGE_REQUEST_TARGET_BRANCH_NAME: "preview" },
      { CI_MERGE_REQUEST_TARGET_BRANCH_NAME: "main" },
      { CI_MERGE_REQUEST_LABELS: "ci: acceptance" },
      { CI_MERGE_REQUEST_LABELS: "bug, ci: acceptance" },
      { CI_PIPELINE_SOURCE: "schedule", CI_COMMIT_BRANCH: "dev", ORBIT_NIGHTLY_BROWSERS: "true" },
      { CI_PIPELINE_SOURCE: "schedule", ORBIT_NIGHTLY_BROWSERS: "true" },
    ]) {
      const { variables } = runClassifyEnv(environment, "no_change");
      expect(variables.ORBIT_LANE, JSON.stringify(environment)).toBe("full");
    }
  });

  it("still turns every axis on for the label when the classifier said no_change (#1597)", () => {
    const { variables } = runClassifyEnv({ CI_MERGE_REQUEST_LABELS: "ci: acceptance" }, "no_change");
    expect(variables).toEqual(everythingOn);
  });

  // #1181: the browser suite has its own axis, and every job that runs it
  // reads that axis rather than the front-end one the rig jobs read.
  it("gates every browser-suite job on ORBIT_E2E", () => {
    for (const name of ["smoke", "smoke_webkit"]) {
      const block = allBlocks.get(name);
      const suite = block.indexOf("bash scripts/test-frontend.sh");
      const gate = block.lastIndexOf('if [ "${ORBIT_E2E:-true}" != "true" ]; then', suite);
      expect(gate, `${name}: the browser suite is not behind ORBIT_E2E`).toBeGreaterThan(-1);
      expect(block, name).not.toMatch(/\$\{ORBIT_WEB/u);
    }
    expect(runClassifyEnv().variables.ORBIT_E2E).toBe("false");
  });

  /*
   * #1186: the promotion is where the whole suite runs again (#1078), but the
   * browser checks read their own axes, which came from the diff alone. A
   * promotion with no web change skipped `fidelity` and both browser suites.
   * The events `orbit_full_gate` names now switch those axes on; a `dev` push
   * still tests only what it changed.
   */
  it("runs every browser check on the promotions and on delivery pushes (#1186)", () => {
    for (const environment of [
      { CI_MERGE_REQUEST_TARGET_BRANCH_NAME: "preview" },
      { CI_MERGE_REQUEST_TARGET_BRANCH_NAME: "main" },
      { CI_COMMIT_BRANCH: "preview" },
      { CI_COMMIT_BRANCH: "main" },
      { CI_COMMIT_BRANCH: "hotfix/x" },
    ]) {
      const { variables } = runClassifyEnv(environment);
      const event = JSON.stringify(environment);
      expect(variables.ORBIT_WEB, event).toBe("true");
      expect(variables.ORBIT_E2E, event).toBe("true");
      // Only the browser axes: the rest still say what the diff carried.
      expect(variables.ORBIT_SYSTEM, event).toBe("false");
    }
    for (const environment of [
      { CI_COMMIT_BRANCH: "dev" },
      { CI_MERGE_REQUEST_TARGET_BRANCH_NAME: "dev" },
      { CI_COMMIT_BRANCH: "feature/x" },
    ]) {
      const { variables } = runClassifyEnv(environment);
      expect(variables.ORBIT_WEB, JSON.stringify(environment)).toBe("false");
      expect(variables.ORBIT_E2E, JSON.stringify(environment)).toBe("false");
    }
  });

  /*
   * #1187: a run that skipped its browser suite must leave no reuse evidence,
   * or a later merge-request pipeline with the same key -- the promotion
   * among them -- stands on it and never runs the suite. Run, not read: the
   * gate entry and everything after it share one shell, so what matters is
   * whether the shell gets as far as `*reuse_evidence`.
   */
  it("leaves no reuse evidence when a smoke job skips its browser suite (#1187)", () => {
    for (const name of ["smoke", "smoke_webkit"]) {
      const block = allBlocks.get(name);
      const scriptStart = block.indexOf("\n  script:\n");
      const scriptEnd = block.indexOf("\n  after_script:\n");
      const entries = block
        .slice(scriptStart, scriptEnd)
        .split(/\n {4}- /u)
        .slice(1);
      const gate = entries.findIndex((entry) => entry.includes('"${ORBIT_E2E:-true}" != "true"'));
      expect(gate, `${name}: no ORBIT_E2E gate`).toBeGreaterThan(-1);
      const after = entries.slice(gate + 1);
      expect(after.some((entry) => entry.includes("bash scripts/test-frontend.sh")), name).toBe(true);
      /* Evidence is the last step, but for #1447's warning exit after it. */
      const tail = after.at(-1).startsWith("if [ -f .quarantine-failed ]") ? after.at(-2) : after.at(-1);
      expect(tail.split("\n")[0], name).toBe("*reuse_evidence");
      // The gate entry itself, then a stand-in for every later entry.
      const shell = `${entries[gate].replace(/^\|\n/u, "").replace(/^ {6}/gmu, "")}\necho REACHED_EVIDENCE\n`;
      const run = (value) =>
        execFileSync("sh", ["-c", shell], {
          encoding: "utf8",
          env: { PATH: process.env.PATH, ORBIT_E2E: value },
        });
      expect(run("false"), `${name}: a skipped suite reached *reuse_evidence`).not.toMatch(/REACHED_EVIDENCE/u);
      expect(run("true"), name).toMatch(/REACHED_EVIDENCE/u);
    }
  });

  it("shows a failed quarantined test as a warning, after the gate and its evidence (#1447, owner 13a)", () => {
    for (const name of ["rig_chromium", "rig_firefox", "rig_webkit", "rig_webkit_phone", "film_webkit", "screens_chromium", "smoke", "smoke_webkit"]) {
      const block = allBlocks.get(name);
      expect(block, `${name}: only exit 3 is allowed to fail`).toMatch(/\n  allow_failure:\n    exit_codes:\n      - 3\n/u);
      // Commented-out lines do not run (T-Q37): look for the quarantine run in the
      // job's commands only, so deleting or commenting it out cannot hide behind the word.
      const commands = block.split("\n").filter((line) => !/^\s*#/u.test(line)).join("\n");
      expect(commands, `${name}: the quarantine run marks its failure`).toMatch(/--quarantine|:quarantine/u);
      expect(commands, name).toMatch(/\|\| \{ echo "[a-z_]+: a quarantined test failed[^"]*"; touch \.quarantine-failed; \}/u);
      expect(block, `${name}: the warning exit comes straight after the evidence`)
        .toMatch(/\n {4}- \*reuse_evidence\n(?: {4}#[^\n]*\n)* {4}- if \[ -f \.quarantine-failed \]; then exit 3; fi\n/u);
    }
  });

  /*
   * #1536 G3-R2: `allow_failure: exit_codes: [3]` is the job's whole tolerance
   * (a quarantined test failed). A rule-level `allow_failure: true` on the
   * manual rule replaces it for the pipelines that rule matches, so a failed
   * suite in a manually started smoke job showed as a warning. The rules a job
   * names by anchor (`- *not_scheduled`) are read from their hidden key too.
   */
  it("lets no rule of a smoke job override its allow_failure exit code list (#1536 G3-R2)", () => {
    for (const name of ["smoke", "smoke_webkit"]) {
      const block = allBlocks.get(name);
      expect(block, name).toBeDefined();
      const rules = rulesText(name);
      expect(rules, `${name}: no rules block`).not.toBeNull();
      const entries = rules.split(/\n(?= {4}- )/u);
      for (const entry of entries) {
        const reference = entry.match(/^ {4}- \*(\S+)\s*$/u);
        const text = reference ? (allBlocks.get(`.${reference[1]}`) ?? entry) : entry;
        expect(text, `${name}: rule ${entry.trim()} sets allow_failure: true, which overrides exit_codes: [3]`)
          .not.toMatch(/allow_failure:\s*true\b/u);
      }
      // The job's own list is still what decides.
      expect(block, name).toMatch(/\n {2}allow_failure:\n {4}exit_codes:\n {6}- 3\n/u);
    }
  });

  it("hands the lane on from classify as a dotenv variable", () => {
    const classify = allBlocks.get("classify");
    expect(classify).toMatch(/printf 'ORBIT_LANE=%s\\n' "\$lane" >> classify\.env/u);
    // A lane is a merge-request economy: every delivery push and both
    // promotions collapse it to `full` and run everything. `preview` joined
    // `main` on #1092, because #1078 made that promotion the catch-all.
    expect(classify).toMatch(/dev \| preview \| main \| hotfix\) lane=full ;;/u);
    expect(classify).toMatch(/CI_MERGE_REQUEST_TARGET_BRANCH_NAME:-\}" in\n\s+preview \| main\) lane=full ;;/u);
  });
});

// #1078 (owner ruling 2026-09-21): a push to `dev` now tests what the push
// changed, and the full gate -- the catch-all sanity check against accidental
// drift -- moves to the dev -> preview merge request. These run the real
// `.reach_helpers` and `.system_lane_gate` shell against a synthetic event,
// the same way `runClassifyEnv` above runs `classify`'s own shell: read, not
// re-implemented, so a change to the real gate is what these see.
function hiddenBlockScript(name) {
  return allBlocks
    .get(name)
    .split("\n")
    .slice(1) // drop the "<name>: &<anchor> |" header line
    .map((line) => line.replace(/^ {2}/u, ""))
    .join("\n");
}

// Ends with a marker so a run that falls through the gate (rather than
// hitting its own `exit 0`) is distinguishable from one that never reached
// the marker for some unrelated reason.
function runSystemLaneGate(environment = {}) {
  const script = `${hiddenBlockScript(".reach_helpers")}\n${hiddenBlockScript(".system_lane_gate")}\necho REACHED_AFTER_GATE`;
  return execFileSync("sh", ["-c", script], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, ...environment },
  });
}

describe("orbit_on_delivery_branch / orbit_full_gate / .system_lane_gate (#1078)", () => {
  it("no longer treats a push to dev as the full gate", () => {
    const stdout = runSystemLaneGate({ CI_COMMIT_BRANCH: "dev", ORBIT_LANE: "full", ORBIT_SYSTEM: "false" });
    expect(stdout).toContain("skipped: no system-risk change");
    expect(stdout).not.toContain("REACHED_AFTER_GATE");
  });

  it("still runs the system lane on a dev push that carries system risk", () => {
    const stdout = runSystemLaneGate({ CI_COMMIT_BRANCH: "dev", ORBIT_LANE: "full", ORBIT_SYSTEM: "true" });
    expect(stdout).not.toContain("skipped");
    expect(stdout).toContain("REACHED_AFTER_GATE");
  });

  it("still runs the system lane unconditionally on preview, main and hotfix pushes", () => {
    for (const branch of ["preview", "main", "hotfix/x"]) {
      const stdout = runSystemLaneGate({ CI_COMMIT_BRANCH: branch, ORBIT_LANE: "full", ORBIT_SYSTEM: "false" });
      expect(stdout, branch).not.toContain("skipped");
      expect(stdout, branch).toContain("REACHED_AFTER_GATE");
    }
  });

  it("runs the full gate on the dev -> preview merge request, whatever the diff holds", () => {
    const stdout = runSystemLaneGate({
      CI_MERGE_REQUEST_TARGET_BRANCH_NAME: "preview",
      ORBIT_LANE: "full",
      ORBIT_SYSTEM: "false",
    });
    expect(stdout).not.toContain("skipped");
    expect(stdout).toContain("REACHED_AFTER_GATE");
  });

  it("still runs the full gate on the preview -> main merge request", () => {
    const stdout = runSystemLaneGate({
      CI_MERGE_REQUEST_TARGET_BRANCH_NAME: "main",
      ORBIT_LANE: "full",
      ORBIT_SYSTEM: "false",
    });
    expect(stdout).not.toContain("skipped");
    expect(stdout).toContain("REACHED_AFTER_GATE");
  });

  it("skips an ordinary merge request with no system risk, same as before", () => {
    const stdout = runSystemLaneGate({
      CI_MERGE_REQUEST_TARGET_BRANCH_NAME: "dev",
      ORBIT_LANE: "full",
      ORBIT_SYSTEM: "false",
    });
    expect(stdout).toContain("skipped: no system-risk change");
    expect(stdout).not.toContain("REACHED_AFTER_GATE");
  });
});

// A `dir/**/*` pattern or an exact path, which is all sidecar_images' list
// (below) uses -- enough to check the list against the classifier's own
// verdict without a real glob library.
function matchesChangesPattern(pattern, path) {
  if (!pattern.includes("*")) return pattern === path;
  if (pattern.endsWith("/**/*")) {
    const dir = pattern.slice(0, -"/**/*".length);
    return path === dir || path.startsWith(`${dir}/`);
  }
  throw new Error(`unhandled changes: pattern shape: ${pattern}`);
}

// #944 (owner ruling on #923 rec 16a, 2026-09-09): sidecar_images used to
// queue for a `big` slot and only then, inside `script:`, read ORBIT_SYSTEM
// from classify's dotenv artifact and decide there was nothing to do.
// `rules:` cannot read that artifact -- it is evaluated before any job runs
// -- so the decision moved to `rules: changes:`, which reads the merge diff
// directly.
describe("sidecar_images: the system-lane gate moved into rules: changes: (#944)", () => {
  const sidecarImages = () => allBlocks.get("sidecar_images");

  function changesList(job) {
    const start = job.indexOf("      changes:\n");
    const end = job.indexOf("\n    - when: manual", start);
    expect(start, "no changes: block on sidecar_images' merge-request rule").toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    return [...job.slice(start, end).matchAll(/^ {10}- (\S+)$/gmu)].map((match) => match[1]);
  }

  it("no longer waits on ORBIT_LANE or ORBIT_SYSTEM inside script:", () => {
    const job = sidecarImages();
    const script = job.slice(job.indexOf("\n  script:\n"));
    // Comments above the job still explain the move away from these in
    // prose; only the script's own use of them (now removed) matters here.
    expect(script).not.toContain("orbit_lane_admits sidecar_images");
    expect(script).not.toContain("*system_lane_gate");
    expect(script).not.toContain("*reach_helpers");
  });

  it("always runs on every delivery branch and on a merge request into main, unconditionally", () => {
    const job = sidecarImages();
    // Neither rule carries a `changes:` clause, matching what
    // `orbit_full_gate` gave every job that still calls `.system_lane_gate`.
    expect(job).toMatch(
      /- if: \$CI_COMMIT_BRANCH == "dev" \|\| \$CI_COMMIT_BRANCH == "preview" \|\| \$CI_COMMIT_BRANCH == "main" \|\| \$CI_COMMIT_BRANCH =~ \/\^hotfix\\\/\/\n {4}- if: \$CI_MERGE_REQUEST_TARGET_BRANCH_NAME == "main"\n {4}- if: \$CI_PIPELINE_SOURCE == "merge_request_event"\n/u,
    );
  });

  it("covers every path the classifier calls explicit system risk", () => {
    const listed = changesList(sidecarImages());
    const explicitSystemPaths = [
      ".github/workflows/deploy.yml",
      "Dockerfile",
      "docker-compose.yml",
      "compose/docker-compose.test.yml",
      "config/some-setting.json",
      "package.json",
      "drizzle/0001_init.sql",
      "tests/e2e/some.spec.ts",
      "web/src/App.svelte",
      "src/lib/auth/session.ts",
      "src/server/boot/index.ts",
      "scripts/backup.sh",
    ];
    for (const path of explicitSystemPaths) {
      expect(pathRisk(path), path).toBe(CI_RISK.SYSTEM);
      expect(
        listed.some((pattern) => matchesChangesPattern(pattern, path)),
        `${path} not covered by sidecar_images' changes: list`,
      ).toBe(true);
    }
  });

  it("also covers the classifier's catch-all default, including .gitleaksignore", () => {
    const listed = changesList(sidecarImages());
    // classifyCiRisk defaults an unmatched path to system risk -- the
    // fail-safe `rules:` cannot read (there is no dotenv to fall back to),
    // so the list has to be wide enough to catch it too. .gitleaksignore is
    // the sharpest example: nothing in fastPatterns or systemPatterns names
    // it, so it is system risk by that same default, even though the now-
    // removed `ignore_policy` lane used to keep it away from this job by a
    // different route entirely.
    const catchAllPaths = ["cosign.pub", "tsconfig.json", "demo-tls/ca.pem", "design/notes.fig", ".gitleaksignore"];
    for (const path of catchAllPaths) {
      expect(pathRisk(path), path).toBe(CI_RISK.SYSTEM);
      expect(listed.some((pattern) => matchesChangesPattern(pattern, path)), path).toBe(true);
    }
  });

  it("leaves out only what the classifier calls fast: docs, root markdown, LICENSE, .gitignore", () => {
    const listed = changesList(sidecarImages());
    for (const path of ["docs/setup.md", "README.md", "AGENTS.md", "LICENSE", ".gitignore"]) {
      expect(pathRisk(path), path).not.toBe(CI_RISK.SYSTEM);
      expect(listed.some((pattern) => matchesChangesPattern(pattern, path)), path).toBe(false);
    }
  });
});

/*
 * #1412 (owner ruling 2026-10-22): browsers are slow, so a merge request into
 * `dev` and the push that lands it start none of the seven browser jobs. They
 * run at promotion (the dev -> preview merge request and the `preview` push)
 * and every night on `dev` from one named schedule.
 *
 * Which jobs a pipeline event starts is decided by `workflow:rules` and each
 * job's `rules:`, evaluated here with the small subset of GitLab's rule
 * language this file uses (`==`, `!=`, `=~`, `&&`, `||`, parentheses, bare
 * variables) rather than read as text: a regex over the rules would pass on a
 * rule that said the opposite.
 */
const BROWSER_JOBS = [
  "smoke",
  "smoke_webkit",
  "smoke_local_only",
  // #1615 (ADR-0039 section 4): the rig, on the light runners.
  "rig_chromium",
  "rig_firefox",
  "rig_webkit",
  // #2089: the WebKit phone rig, split out of rig_webkit.
  "rig_webkit_phone",
  // #1692: the phone film, split out of rig_webkit.
  "film_webkit",
  // #1546: the Chromium pixel screens, split out of rig_chromium.
  "screens_chromium",
];
// #1763: these five (#2089) run only in the nightly browser pipeline; the other
// browser jobs keep their promotion rules.
const NIGHTLY_ONLY_JOBS = ["rig_chromium", "rig_firefox", "rig_webkit", "rig_webkit_phone", "film_webkit"];
const PROMOTION_BROWSER_JOBS = BROWSER_JOBS.filter((name) => !NIGHTLY_ONLY_JOBS.includes(name));
// What the nightly needs besides the browsers: the build and the image.
// fast_checks since #1831: it publishes the web/build the rig jobs serve.
// fast_coverage since #1933: the nightly is the dev proof release_readiness
// reads, and the floors are measured there now.
// #2128: `fast` is the node chunks (the docker and integration chunks, like fast_docker and
// integration before them, do not run on the nightly).
const NIGHTLY_SUPPORT_JOBS = ["classify", "chunks:plan", "chunks:run", "fast_checks", "fast_coverage", "build_image"];

// The `rules:` list of a block as [{ if, when }], with `- *alias` entries
// replaced by the hidden key's own rule (or, when the hidden key is itself a
// rules list, by its rules, flattened as GitLab does, #1608), and
// `rules: *alias` followed to the hidden list. A `changes:` condition is not
// evaluated (nothing here asks about one). A job with no `rules:` at all
// starts in every pipeline, as it does in GitLab, so it comes back as one rule
// that always matches.
function rulesOf(name) {
  const block = allBlocks.get(name);
  const lines = block.split("\n");
  const whole = lines.find((line) => /^ {2}rules: \*\S+$/u.test(line));
  if (whole) return listRules(allBlocks.get(`.${whole.match(/\*(\S+)$/u)[1]}`).split("\n").slice(1), 2);
  const start = lines.indexOf("  rules:");
  if (start === -1) return [{}];
  const entries = [];
  for (const line of lines.slice(start + 1)) {
    if (/^ {2}\S/u.test(line)) break; // the next key of the job
    entries.push(line);
  }
  return listRules(entries, 4);
}

function listRules(entries, indent) {
  const lead = " ".repeat(indent);
  const rules = [];
  for (const line of entries) {
    if (/^\s*(#.*)?$/u.test(line)) continue;
    const alias = line.match(new RegExp(`^${lead}- \\*(\\S+)$`, "u"));
    if (alias) {
      const hidden = allBlocks.get(`.${alias[1]}`);
      expect(hidden, `no hidden key defines *${alias[1]}`).toBeDefined();
      const body = hidden.split("\n").slice(1);
      if (body.some((entry) => /^ {2}- /u.test(entry))) {
        rules.push(...listRules(body, 2));
        continue;
      }
      const rule = {};
      for (const entry of hidden.split("\n").slice(1)) {
        const pair = entry.match(/^ {2}(if|when|allow_failure|variables): (.*)$/u);
        if (pair) rule[pair[1]] = pair[2];
      }
      rules.push(rule);
      continue;
    }
    const first = line.match(new RegExp(`^${lead}- (if|when|changes): ?(.*)$`, "u"));
    if (first) {
      rules.push({ [first[1]]: first[2] });
      continue;
    }
    const more = line.match(new RegExp(`^${lead}  (if|when|allow_failure|variables): (.*)$`, "u"));
    if (more && rules.length > 0) rules[rules.length - 1][more[1]] = more[2];
  }
  return rules;
}

function evaluate(expression, env) {
  const value = (name) => {
    const found = env[name];
    return found === undefined || found === "" ? null : found;
  };
  const match = (subject, pattern, negate) => {
    const hit = subject !== null && pattern.test(subject);
    return negate ? !hit : hit;
  };
  const source = expression
    .replace(
      /\$([A-Z][A-Z0-9_]*)\s*(=~|!~)\s*\/((?:\\\/|[^/])*)\//gu,
      (_all, name, operator, pattern) => {
        // RE2 flag groups (`(?m)`, #2122) are JavaScript flags here.
        const flags = /^\(\?([a-z]+)\)/u.exec(pattern);
        const source = pattern.replace(/\\\//gu, "/").replace(/^\(\?[a-z]+\)/u, "");
        return `match(value("${name}"), new RegExp(${JSON.stringify(source)}, ${JSON.stringify(`u${flags ? flags[1] : ""}`)}), ${operator === "!~"})`;
      },
    )
    .replace(/\$([A-Z][A-Z0-9_]*)/gu, (_all, name) => `value("${name}")`);
  return Boolean(new Function("value", "match", `return (${source});`)(value, match));
}

// "run" | "manual" | "failure" | "never" for the first rule that matches.
function verdictOf(rules, env) {
  for (const rule of rules) {
    if (rule.if !== undefined && !evaluate(rule.if, env)) continue;
    const when = rule.when ?? "on_success";
    if (when === "never") return "never";
    if (when === "manual") return "manual";
    if (when === "on_failure") return "failure";
    return "run";
  }
  return "never";
}

// What an event does to a job: no pipeline at all, or the job's own verdict.
function jobVerdict(name, env) {
  if (verdictOf(rulesOf("workflow"), env) === "never") return "never";
  return verdictOf(rulesOf(name), env);
}

const events = {
  devMergeRequest: {
    CI_PIPELINE_SOURCE: "merge_request_event",
    CI_MERGE_REQUEST_TARGET_BRANCH_NAME: "dev",
    CI_MERGE_REQUEST_SOURCE_BRANCH_NAME: "feature/x",
  },
  devPush: { CI_PIPELINE_SOURCE: "push", CI_COMMIT_BRANCH: "dev" },
  promotionMergeRequest: {
    CI_PIPELINE_SOURCE: "merge_request_event",
    CI_MERGE_REQUEST_TARGET_BRANCH_NAME: "preview",
    CI_MERGE_REQUEST_SOURCE_BRANCH_NAME: "dev",
  },
  previewPush: { CI_PIPELINE_SOURCE: "push", CI_COMMIT_BRANCH: "preview" },
  mainPush: { CI_PIPELINE_SOURCE: "push", CI_COMMIT_BRANCH: "main" },
  nightly: { CI_PIPELINE_SOURCE: "schedule", CI_COMMIT_BRANCH: "dev", ORBIT_NIGHTLY_BROWSERS: "true" },
};

describe("the approved job set of a merge request into dev (#1741)", () => {
  const KEPT = [
    "acceptance", "base_image", "build_image", "build_launcher_branch", "classify", "flake_check", "gitleaks",
    "launcher_install_compat", "licence_policy", "private-details", "repair_journeys", "sidecar_images",
    "supply_chain_image", "supply_chain_source",
  ];
  const CHUNK_STARTERS = ["chunks:plan", "chunks:run", "fast_checks", "fast_coverage"];
  // #1755: base_image only warns except on the way to publishing (tested under that number below).
  const WARNS_ONLY = ["base_image"];

  const unquote = (text) => text.replaceAll(/^"([^"\n]+)":[ \t]*$/gmu, "$1:");
  const mainText = unquote(readCi());
  const childText = chunkJobsText();
  const templates = ["backmerge-skip-v3-ci-template.yml", "dev-landing-v1-ci-template.yml"].map((file) =>
    readFileSync(new URL(`./test-support/fixtures/${file}`, import.meta.url), "utf8"),
  );
  const event = OTHER_EVENTS.mrIntoDev;
  const pipeline = pipelineOf(event, mainText, templates);
  const env = { ...event, ...workflowOf(event, mainText, templates) };

  const extendsOf = (block) => {
    const lines = block.split("\n");
    const at = lines.findIndex((line) => /^ {2}extends:/u.test(line));
    if (at < 0) return [];
    const inline = lines[at].replace(/^ {2}extends:\s*/u, "").replace(/\s+#.*$/u, "").trim();
    if (inline) return inline.replace(/^\[|\]$/gu, "").split(",").map((name) => name.trim());
    const names = [];
    for (const line of lines.slice(at + 1)) {
      const item = /^ {4}- (\S+)/u.exec(line);
      if (!item) break;
      names.push(item[1]);
    }
    return names;
  };
  // The job's own `allow_failure:`, else the nearest one it extends: "true", "false", "exit_codes" or null.
  const jobLevelAllowFailure = (name, blocks) => {
    const block = blocks.get(name);
    if (block === undefined) return null;
    const own = /^ {2}allow_failure:[ \t]*(\S*)/mu.exec(block);
    if (own) return own[1] === "" ? "exit_codes" : own[1];
    for (const parent of extendsOf(block).reverse()) {
      const inherited = jobLevelAllowFailure(parent, blocks);
      if (inherited !== null) return inherited;
    }
    return null;
  };
  const mainBlocks = jobBlocks(mainText);
  const childBlocks = jobBlocks(childText);
  const mainAllowsFailure = (name) => {
    const rule = effectiveRules(name, mainText, templates).find((each) => each.if === undefined || evaluate(each.if, env));
    const level = rule?.allow_failure ?? jobLevelAllowFailure(name, mainBlocks);
    return level === "true";
  };
  const childAllowsFailure = (name) => jobLevelAllowFailure(name, childBlocks) === "true";

  it("pipeline: a merge request into dev gets a pipeline", () => {
    expect(pipeline.pipeline).toBe(true);
  });

  it.each(KEPT)("%s runs, neither manual nor never", (name) => {
    expect(pipeline.jobs[name], `${name} is missing or not automatic on a merge request into dev`).toBe("run");
  });

  it.each(CHUNK_STARTERS)("%s runs, as the job or jobs that became fast, fast_docker and integration need it", (name) => {
    expect(pipeline.jobs[name], `${name} is missing or not automatic on a merge request into dev`).toBe("run");
  });

  it("the child pipeline has a node, a docker and an integration chunk job", () => {
    const names = [...childBlocks.keys()].filter((name) => !name.startsWith("."));
    const isDocker = (name) => {
      const seen = new Set();
      const walk = (job) => {
        if (seen.has(job)) return false;
        seen.add(job);
        return job === ".chunk_docker" || extendsOf(childBlocks.get(job) ?? "").some(walk);
      };
      return walk(name);
    };
    expect(names.filter((name) => name.startsWith("test:node:") && !isDocker(name)), "no node chunk job").not.toEqual([]);
    expect(names.filter(isDocker), "no docker chunk job").not.toEqual([]);
    expect(names.filter((name) => name.startsWith("test:integration:")), "no integration chunk job").not.toEqual([]);
  });

  it.each(KEPT.filter((name) => !WARNS_ONLY.includes(name)))("%s does not let a failure pass", (name) => {
    expect(mainAllowsFailure(name), `${name} has allow_failure: true on a merge request into dev`).toBe(false);
  });

  it("chunks:run lets no failure pass", () => {
    expect(mainAllowsFailure("chunks:run"), "chunks:run has allow_failure: true").toBe(false);
  });

  it("no chunk job lets a failure pass", () => {
    const chunkJobs = [...childBlocks.keys()].filter((name) => name.startsWith("test:"));
    expect(chunkJobs).not.toEqual([]);
    for (const name of chunkJobs) expect(childAllowsFailure(name), `${name} has allow_failure: true`).toBe(false);
  });
});

describe("browser jobs by event (#1412)", () => {
  it("starts no browser job on a merge request into dev, or on the push that lands it", () => {
    for (const event of ["devMergeRequest", "devPush"]) {
      for (const name of BROWSER_JOBS) {
        expect(jobVerdict(name, events[event]), `${name} on ${event}`).toBe("never");
      }
    }
  });

  it("keeps the fast checks, the build and the non-browser journeys on a merge request into dev", () => {
    for (const name of ["classify", "chunks:run", "build_image", "acceptance", "repair_journeys", "launcher_install_compat"]) {
      expect(jobVerdict(name, events.devMergeRequest), name).toBe("run");
    }
  });

  it("starts every browser job but the four nightly-only ones at promotion: the preview push and the merge request into main (#1546, #1763)", () => {
    for (const environment of [
      events.previewPush,
      { CI_PIPELINE_SOURCE: "merge_request_event", CI_MERGE_REQUEST_TARGET_BRANCH_NAME: "main" },
    ]) {
      for (const name of PROMOTION_BROWSER_JOBS) {
        // #1692 removed the one-off preview skip of rig_webkit (owner decision 61).
        expect(jobVerdict(name, environment), `${name} on ${JSON.stringify(environment)}`).toBe("run");
      }
    }
  });

  it("runs the short gate on a hotfix push: local smoke only, no other browser or acceptance job (owner decision 48, #1636)", () => {
    const hotfixPush = { CI_PIPELINE_SOURCE: "push", CI_COMMIT_BRANCH: "hotfix/x" };
    for (const name of [...BROWSER_JOBS.filter((job) => job !== "smoke_local_only"), "acceptance", "repair_journeys"]) {
      expect(jobVerdict(name, hotfixPush), name).toBe("never");
    }
    // #2063: a push builds the image in build_image_release, not build_image.
    for (const name of ["classify", "chunks:run", "build_image_release", "supply_chain_image", "smoke_local_only", "build_launcher", "launcher_install_compat", "record_image", "sign_evidence", "publish_channel"]) {
      expect(jobVerdict(name, hotfixPush), name).toBe("run");
    }
    expect(jobVerdict("build_image", hotfixPush), "build_image").toBe("never");
  });

  it("runs the same short gate on the merge request into a hotfix branch (owner decision 48, #1636)", () => {
    const hotfixMergeRequest = {
      CI_PIPELINE_SOURCE: "merge_request_event",
      CI_MERGE_REQUEST_TARGET_BRANCH_NAME: "hotfix/x",
      CI_MERGE_REQUEST_SOURCE_BRANCH_NAME: "fix/y",
    };
    for (const name of [...BROWSER_JOBS.filter((job) => job !== "smoke_local_only"), "acceptance", "repair_journeys"]) {
      expect(jobVerdict(name, hotfixMergeRequest), name).toBe("never");
    }
    // A merge request builds the launcher in build_launcher_branch; build_launcher
    // is the release-branch push job (#1608).
    for (const name of ["classify", "chunks:run", "build_image", "supply_chain_image", "smoke_local_only", "build_launcher_branch", "launcher_install_compat"]) {
      expect(jobVerdict(name, hotfixMergeRequest), name).toBe("run");
    }
  });

  it("starts the same jobs on the dev -> preview merge request as on a merge request into dev (#1546)", () => {
    /* Except the upgrade cells: owner answer 59a (#1665) runs them on this
       merge request alone, overriding #1546 for these two jobs only. Their own
       rules are checked under "upgrade matrix wiring (#1665)". And
       release_readiness, which #1860 runs on promotion merge requests only;
       scripts/ci/release-readiness-ci.test.mjs checks its rules. */
    const everyJob = jobs
      .filter(([, block]) => /^ {2}stage: /mu.test(block))
      .map(([name]) => name)
      .filter((name) => name !== "upgrade_cell" && name !== "upgrade_cell_launcher" && name !== "release_readiness");
    for (const name of everyJob) {
      expect(jobVerdict(name, events.promotionMergeRequest), name).toBe(jobVerdict(name, events.devMergeRequest));
    }
    for (const name of BROWSER_JOBS) {
      expect(jobVerdict(name, events.promotionMergeRequest), name).toBe("never");
    }
  });

  it("starts nothing but promote_stable on a push to main (#1546)", () => {
    const everyJob = jobs.filter(([, block]) => /^ {2}stage: /mu.test(block)).map(([name]) => name);
    const started = everyJob.filter((name) => jobVerdict(name, events.mainPush) !== "never");
    expect(started).toEqual(["promote_stable"]);
    expect(jobVerdict("promote_stable", events.mainPush)).toBe("manual");
  });

  it("leaves a pipeline started by hand on dev as it was, except the four nightly-only jobs (#1763)", () => {
    for (const name of PROMOTION_BROWSER_JOBS) {
      expect(jobVerdict(name, { CI_PIPELINE_SOURCE: "web", CI_COMMIT_BRANCH: "dev" }), name).toBe("run");
    }
    for (const name of NIGHTLY_ONLY_JOBS) {
      expect(jobVerdict(name, { CI_PIPELINE_SOURCE: "web", CI_COMMIT_BRANCH: "dev" }), name).toBe("never");
    }
  });

  // #1763: the nightly-only browser jobs.
  describe("rig and film jobs run only in the nightly browser pipeline (#1763)", () => {
    const elsewhere = {
      "a preview push": events.previewPush,
      "a merge request into dev": events.devMergeRequest,
      "a merge request into preview": events.promotionMergeRequest,
      "a push to dev": events.devPush,
      "a push to main": events.mainPush,
    };

    it.each(NIGHTLY_ONLY_JOBS)("%s is never started outside the nightly", (name) => {
      for (const [kind, environment] of Object.entries(elsewhere)) {
        expect(jobVerdict(name, environment), `${name} on ${kind}`).toBe("never");
      }
    });

    it.each(NIGHTLY_ONLY_JOBS)("%s runs on the nightly browser schedule", (name) => {
      expect(jobVerdict(name, events.nightly)).toBe("run");
    });

    it("keeps screens_chromium running on a preview push and the nightly", () => {
      expect(jobVerdict("screens_chromium", events.previewPush)).toBe("run");
      expect(jobVerdict("screens_chromium", events.nightly)).toBe("run");
    });

    it("leaves record_image needing screens_chromium and none of the four", () => {
      const needs = needsOf(allBlocks.get("record_image"));
      expect(needs).toMatch(/- job: screens_chromium\n/u);
      for (const name of NIGHTLY_ONLY_JOBS) expect(needs, name).not.toMatch(new RegExp(`job: ${name}\\n`, "u"));
    });

    it("has no job with a non-optional need on one of the four (the pipeline stays valid on a preview push)", () => {
      const offenders = [];
      for (const [name, block] of jobs) {
        const lines = needsOf(block).split("\n");
        lines.forEach((line, at) => {
          const need = line.match(/^\s*- job: (\S+)\s*$/u);
          if (!need || !NIGHTLY_ONLY_JOBS.includes(need[1])) return;
          // The entry runs to the next "- " item or a line of lesser indent.
          const indent = line.search(/\S/u);
          let optional = false;
          for (const next of lines.slice(at + 1)) {
            if (/^\s*#/u.test(next) || next.trim() === "") continue;
            if (next.search(/\S/u) <= indent) break;
            if (/^\s*optional: true\s*$/u.test(next)) optional = true;
          }
          if (!optional) offenders.push(`${name} -> ${need[1]}`);
        });
      }
      expect(offenders).toEqual([]);
    });
  });

  it("starts every browser job, and only the jobs they need, on the nightly schedule", () => {
    for (const name of [...BROWSER_JOBS, ...NIGHTLY_SUPPORT_JOBS]) {
      expect(jobVerdict(name, events.nightly), `${name} on the nightly`).toBe("run");
    }
    const everyJob = jobs.filter(([, block]) => /^ {2}stage: /mu.test(block)).map(([name]) => name);
    const started = everyJob.filter((name) => jobVerdict(name, events.nightly) !== "never");
    expect(started.sort()).toEqual([...BROWSER_JOBS, ...NIGHTLY_SUPPORT_JOBS, "pocket_measure", "pocket_measure_filing", "nightly_report", "browser_report", "backup_drill",
      // #2128 gate 2 item 1: chunks_inputs_check runs in every pipeline where any chunk job runs, the nightly included.
      "chunks_inputs_check"].sort());
    // The alarm waits for a failure; it does not run on a green night, so a
    // green night never needs its token. A tap-floor miss is filed by
    // pocket_measure_filing, which installs nothing (#1616, D-SEC2).
    expect(jobVerdict("nightly_report", events.nightly)).toBe("failure");
  });

  it("starts no browser job, and not the nightly's jobs, on any other schedule on dev", () => {
    const others = [
      { RENOVATE: "true" },
      { BASE_IMAGE_REPIN: "true" },
      { DOOR_IMPORT: "true" },
      { SIDECAR_FRESHNESS: "true" },
      { INSTALL_BOOTSTRAP: "true" },
      { TIDY_FRESHNESS: "true" },
      {},
      { ORBIT_NIGHTLY_BROWSERS: "false" },
    ];
    for (const variables of others) {
      const environment = { CI_PIPELINE_SOURCE: "schedule", CI_COMMIT_BRANCH: "dev", ...variables };
      for (const name of [...BROWSER_JOBS, ...NIGHTLY_SUPPORT_JOBS, "pocket_measure", "nightly_report"]) {
        expect(jobVerdict(name, environment), `${name} on ${JSON.stringify(variables)}`).toBe("never");
      }
    }
  });

  it("starts the other schedules' jobs only on their own schedule, not on the nightly", () => {
    for (const name of ["renovate", "sidecar_pin_freshness", "install_bootstrap", "base_image_repin", "door_import", "tidy_freshness"]) {
      expect(jobVerdict(name, events.nightly), name).toBe("never");
    }
    expect(jobVerdict("base_image_repin", { CI_PIPELINE_SOURCE: "schedule", BASE_IMAGE_REPIN: "true" })).toBe("run");
  });

  // #1544 (owner decision 5a): promotion no longer waits on a nightly.
  it("has no nightly_not_red job: the promotion merge request is not gated on a nightly", () => {
    expect(allBlocks.has("nightly_not_red")).toBe(false);
    const uncommented = gitlabCi
      .split("\n")
      .filter((line) => !/^\s*#/u.test(line))
      .filter((line) => line.includes("nightly_not_red"));
    expect(uncommented).toEqual([]);
  });

  it("says nowhere in the docs that promotion waits on, or stops on, a nightly", () => {
    for (const file of ["quality-strategy.md", "releasing.md"]) {
      const text = readFileSync(new URL(`../docs/${file}`, import.meta.url), "utf8");
      expect(text, file).not.toContain("nightly_not_red");
    }
  });

  it("turns every axis on for the nightly, and only for a schedule that names it", () => {
    const nightly = runClassifyEnv({ ...events.nightly });
    expect(nightly.variables).toEqual(everythingOn);
    expect(nightly.stdout).toMatch(/nightly browser run/u);
    const renovate = runClassifyEnv({ CI_PIPELINE_SOURCE: "schedule", CI_COMMIT_BRANCH: "dev", RENOVATE: "true" });
    expect(renovate.variables.ORBIT_WEB).toBe("false");
    expect(renovate.variables.ORBIT_E2E).toBe("false");
    // The variable alone, off a schedule, changes nothing.
    expect(runClassifyEnv({ ORBIT_NIGHTLY_BROWSERS: "true" }).variables.ORBIT_E2E).toBe("false");
  });

  it("stops every job the nightly starts when dev has not moved (the nightly_idle lane)", () => {
    for (const name of [...BROWSER_JOBS, "pocket_measure", "build_image"]) {
      const script = `${hiddenBlockScript(".reach_helpers")}\norbit_lane_admits ${name} && echo ADMITTED || echo STOPPED`;
      const stdout = execFileSync("sh", ["-c", script], {
        encoding: "utf8",
        env: { PATH: process.env.PATH, ORBIT_LANE: "nightly_idle" },
      });
      expect(stdout, name).toMatch(/dev has not moved/u);
      expect(stdout, name).toMatch(/STOPPED/u);
      expect(stdout, name).not.toMatch(/ADMITTED/u);
    }
    // #2128 step 3: no chunk job carries a gate; the plan job decides what runs.
  });

  it("makes classify set that lane only when the nightly script says idle", () => {
    const classify = allBlocks.get("classify");
    const start = classify.indexOf('      if [ "${CI_PIPELINE_SOURCE:-}" = "schedule" ] && [ "${ORBIT_NIGHTLY_BROWSERS:-}" = "true" ]; then\n        verdict=');
    expect(start, "the nightly idle step moved").toBeGreaterThan(-1);
    const end = classify.indexOf("\n  artifacts:", start);
    const step = `set -eu\n${classify
      .slice(start, end)
      .split("\n")
      .map((line) => line.replace(/^ {6}/u, ""))
      .join("\n")}`;
    const run = (verdict, environment) => {
      const directory = mkdtempSync(join(tmpdir(), "orbit-nightly-idle-"));
      try {
        writeFileSync(join(directory, "classify.env"), "ORBIT_WEB=true\nORBIT_LANE=full\n", "utf8");
        writeFileSync(join(directory, "node"), `#!/bin/sh\necho ${verdict}\n`, { mode: 0o755 });
        execFileSync("sh", ["-c", step], {
          cwd: directory,
          encoding: "utf8",
          env: { PATH: `${directory}:${process.env.PATH}`, ...environment },
        });
        return readFileSync(join(directory, "classify.env"), "utf8");
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    };
    const nightly = { CI_PIPELINE_SOURCE: "schedule", ORBIT_NIGHTLY_BROWSERS: "true" };
    expect(run("idle", nightly)).toBe("ORBIT_WEB=true\nORBIT_LANE=nightly_idle\n");
    expect(run("run", nightly)).toBe("ORBIT_WEB=true\nORBIT_LANE=full\n");
    // Not the nightly: even an `idle` answer changes nothing.
    expect(run("idle", { CI_PIPELINE_SOURCE: "merge_request_event" })).toBe("ORBIT_WEB=true\nORBIT_LANE=full\n");
  });
});

// L-S1 (#1584): the next night's `moved` reads classify's log back for the
// verdict, so the line classify prints and the pattern that reads it are one
// contract split across two files.
describe("the nightly verdict line classify prints (L-S1)", () => {
  it("is a line VERDICT_LINE reads back, with the verdict as its first group", () => {
    const classify = allBlocks.get("classify");
    const start = classify.indexOf('      if [ "${CI_PIPELINE_SOURCE:-}" = "schedule" ] && [ "${ORBIT_NIGHTLY_BROWSERS:-}" = "true" ]; then\n        verdict=');
    expect(start, "the nightly idle step moved").toBeGreaterThan(-1);
    const end = classify.indexOf("\n  artifacts:", start);
    const step = `set -eu\n${classify
      .slice(start, end)
      .split("\n")
      .map((line) => line.replace(/^ {6}/u, ""))
      .join("\n")}`;
    const { VERDICT_LINE } = nightlyBrowsers;
    expect(VERDICT_LINE, "nightly-browsers.mjs exports no VERDICT_LINE").toBeInstanceOf(RegExp);
    for (const verdict of ["run", "idle", "yield"]) {
      const directory = mkdtempSync(join(tmpdir(), "orbit-nightly-verdict-"));
      try {
        writeFileSync(join(directory, "classify.env"), "ORBIT_WEB=true\nORBIT_LANE=full\n", "utf8");
        writeFileSync(join(directory, "node"), `#!/bin/sh\necho ${verdict}\n`, { mode: 0o755 });
        const stdout = execFileSync("sh", ["-c", step], {
          cwd: directory,
          encoding: "utf8",
          env: { PATH: `${directory}:${process.env.PATH}`, CI_PIPELINE_SOURCE: "schedule", ORBIT_NIGHTLY_BROWSERS: "true" },
        });
        const match = new RegExp(VERDICT_LINE.source, VERDICT_LINE.flags.replace("g", "")).exec(stdout);
        expect(match, `no line for ${verdict} in: ${stdout}`).not.toBeNull();
        expect(match[1]).toBe(verdict);
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    }
  });
});

// v0.3.2 audit D-F9/D-F18. Fails on current code: build_image starts with
// base_image_from_ghcr=false and flips it to true only inside the branch that
// needs both pull credentials, so with them unset the build points buildx at
// the GitLab registry with a job token that cannot read it.
describe("build_image base image source (D-F9/D-F18)", () => {
  // #2063: the script lives in the template both builds extend.
  const script = allBlocks.get(".build_image");

  it("defaults base_image_from_ghcr to true before the credential check", () => {
    const credentialCheck = script.indexOf('if [ -n "${ORBIT_BASE_IMAGE_PULL_USER');
    const defaultTrue = script.indexOf("base_image_from_ghcr=true");
    expect(credentialCheck).toBeGreaterThan(-1);
    expect(defaultTrue).toBeGreaterThan(-1);
    expect(defaultTrue).toBeLessThan(credentialCheck);
    expect(script.slice(0, credentialCheck)).not.toContain("base_image_from_ghcr=false");
  });

  it("sets base_image_from_ghcr=false only after base_image_pulled=true", () => {
    const pulled = script.indexOf('if [ "$base_image_pulled" = true ]; then');
    const falses = [...script.matchAll(/base_image_from_ghcr=false/gu)].map((match) => match.index);
    expect(pulled).toBeGreaterThan(-1);
    expect(falses.length).toBeGreaterThan(0);
    for (const index of falses) expect(index).toBeGreaterThan(pulled);
  });
});

// v0.3.2 audit security finding, owner decision 11a (2026-10-28). The two
// read-only tokens -- ORBIT_REUSE_TOKEN and the base-image pull pair -- stay
// unprotected and masked, and are scoped in the project's CI/CD settings to
// the `ci-read-tokens` environment, so GitLab hands them only to jobs that
// declare it. A job that reads them without the block silently loses them; a
// job that declares it without reading them is given them for nothing.
describe("read-only tokens reach only the jobs that read them (audit 11a)", () => {
  const TOKEN = /\bORBIT_REUSE_TOKEN\b|\bORBIT_BASE_IMAGE_PULL_(?:USER|TOKEN)\b/u;
  const ciDir = new URL("./ci/", import.meta.url);
  // Helper scripts that read a token, found by reading them rather than listed.
  const readingScripts = readdirSync(ciDir, { withFileTypes: true })
    .filter((entry) => entry.isFile()) // upgrade-shapes/ holds data, not scripts
    .map((entry) => entry.name)
    .filter((file) => !/\.test\.[cm]?[jt]s$/u.test(file))
    .filter((file) => TOKEN.test(readFileSync(new URL(file, ciDir), "utf8")));
  // nightly-browsers.mjs reads ORBIT_REUSE_TOKEN only in `moved`; since #1588
  // `report` uses SIDECAR_ISSUE_TOKEN alone, so it must not be handed the other.
const TOKEN_MODES = { "nightly-browsers.mjs": ["moved"] };

  function code(block) {
    return block
      .split("\n")
      .filter((line) => !/^\s*#/u.test(line))
      .join("\n");
  }

  // Top-level scripts that read a token on a job's behalf (#1830: the signing
  // image lives in the private base-image registry; #1860 owner 50a: release
  // readiness reads earlier pipelines with ORBIT_REUSE_TOKEN).
  const TOKEN_READING_TOP_SCRIPTS = ["check-signing-image-age.sh", "release-readiness.mjs"];

  function readsToken(block) {
    const text = code(block);
    if (TOKEN.test(text)) return true;
    if (TOKEN_READING_TOP_SCRIPTS.some((file) => text.includes(`scripts/${file}`))) return true;
    return readingScripts.some((file) => {
      const calls = [...text.matchAll(new RegExp(`scripts/ci/${file.replace(".", "\\.")}(?:\\s+(\\S+))?`, "gu"))];
      const modes = TOKEN_MODES[file];
      return calls.some((call) => !modes || modes.includes(call[1]));
    });
  }

  const ENVIRONMENT = /^ {2}environment:\n {4}name: ci-read-tokens\n {4}action: prepare$/mu;
  // #2063: build_image and build_image_release take their script and environment from .build_image.
  const readers = jobs.filter(([name, block]) => readsToken(withTemplate(name, block).block)).map(([name]) => name);

  it("finds the scripts and jobs that read the tokens", () => {
    expect(readingScripts).toEqual(expect.arrayContaining(["reuse-lookup.mjs", "nightly-browsers.mjs"]));
    expect(readers).toEqual(expect.arrayContaining(["build_image", "build_image_release"]));
    // Hidden blocks are spliced into jobs by anchor; one reading a token would
    // hand it to jobs this test cannot see.
    const hiddenReaders = [...allBlocks].filter(([name, block]) => name.startsWith(".") && readsToken(block));
    // The one template both builds extend (#2063); each extender is a reader above and checked below.
    expect(hiddenReaders.map(([name]) => name)).toEqual([".build_image"]);
  });

  it("signing_image_age reads the pull pair through its script, so it is a reader (#1830)", () => {
    for (const file of TOKEN_READING_TOP_SCRIPTS) {
      expect(readFileSync(new URL(file, import.meta.url), "utf8"), file).toMatch(TOKEN);
    }
    expect(readers).toContain("signing_image_age");
  });

  it("every job that reads a token declares environment ci-read-tokens with action: prepare", () => {
    const missing = readers.filter((name) => !ENVIRONMENT.test(withTemplate(name, allBlocks.get(name)).block));
    expect(missing).toEqual([]);
  });

  it("no other job declares the ci-read-tokens environment", () => {
    const declaring = jobs.filter(([name, block]) => /ci-read-tokens/u.test(code(withTemplate(name, block).block))).map(([name]) => name);
    expect(declaring.sort()).toEqual([...readers].sort());
  });
});

// #1642 (L1): every file vitest.config.ts excludes under ORBIT_TEST_SKIP_DOCKER must be run by
// the one job that has the docker binary. An excluded file nobody runs is a test that never
// executes.
// #2128: that job is the docker chunk, `test:node:docker`, which takes the place of
// `fast_docker`. No chunk sets ORBIT_TEST_SKIP_DOCKER (the node chunks keep the docker files out
// by not listing them), so the property becomes: every file the config excludes under the
// variable is in the docker chunk's file list, and in no other chunk's.
describe("every docker-skipped vitest file runs in the docker chunk (#1642, #2128)", () => {
  const config = readFileSync(new URL("../vitest.config.ts", import.meta.url), "utf8");
  const start = config.indexOf('process.env.ORBIT_TEST_SKIP_DOCKER === "true"');
  const list = config.slice(start, config.indexOf("]", start));
  const skipped = [...list.matchAll(/^\s*"([^"]+\.test\.[cm]?[jt]sx?)",?\s*$/gmu)].map((m) => m[1]);
  // The files a chunk job runs: its `.chunk-vitest` and `.chunk-node-test` here-documents.
  const filesOf = (block) =>
    [...block.matchAll(/cat > \.chunk-(?:vitest|node-test) <<'EOF'\n([\s\S]*?)\n\s*EOF\n/gu)].flatMap((m) =>
      m[1].split("\n").map((line) => line.trim()).filter(Boolean),
    );
  const chunksText = readFileSync(new URL("../ci/chunks-jobs.yml", import.meta.url), "utf8");
  const chunkFiles = new Map();
  for (const match of chunksText.matchAll(/^"(test:[^"]+)":\n([\s\S]*?)(?=^\S)/gmu)) chunkFiles.set(match[1], filesOf(match[2]));
  const dockerChunk = chunkFiles.get("test:node:docker") ?? [];

  it("finds the skipped files and the docker chunk's file list", () => {
    expect(start).toBeGreaterThan(-1);
    expect(skipped.length).toBeGreaterThan(0);
    expect(dockerChunk.length).toBeGreaterThan(0);
  });

  it("the docker chunk lists every file excluded under ORBIT_TEST_SKIP_DOCKER", () => {
    expect(skipped.filter((file) => !dockerChunk.includes(file))).toEqual([]);
  });

  it("no other chunk lists one of them", () => {
    const elsewhere = [...chunkFiles].filter(([name]) => name !== "test:node:docker").flatMap(([name, files]) => files.filter((file) => skipped.includes(file)).map((file) => `${name}: ${file}`));
    expect(elsewhere).toEqual([]);
  });
});

// #1414 (ADR-0039 section 6): a merge request runs only the tests reachable from
// what it changed (`vitest run --changed <merge base>`), without coverage and
// without the coverage-floor check; the push that lands the merge on `dev`,
// promotion and the nightly run everything, and `fast` keeps the ratchet. These
// are shell decisions, so the job's own script items are run against stubs, not
// pattern-matched: a regex would pass on a version that decided the opposite.
const MERGE_BASE = "0123abcd0123abcd0123abcd0123abcd0123abcd";

// The `script:` items of a job, each as the shell text it runs. An item is a
// `    - ` line (one command, or `|` and an indented block) up to the next item
// or comment at the same indent.
function scriptItems(name) {
  const block = allBlocks.get(name);
  const start = block.search(/^ {2}script:\s*$/mu);
  expect(start, `${name} has no script:`).toBeGreaterThan(-1);
  return scriptItemsOf(block.slice(start).split("\n").slice(1), 4);
}

// The `- ` items of a YAML list whose dashes sit at `indent` columns, each
// as its text (a `|` block's lines without the marker), up to the next key
// (a line with text at `indent - 2`).
function scriptItemsOf(lines, indent) {
  const pad = " ".repeat(indent);
  const items = [];
  let current = null;
  for (const line of lines) {
    if (line.startsWith(" ".repeat(indent - 2)) && /\S/u.test(line[indent - 2] ?? "")) break;
    if (line.startsWith(`${pad}- `)) {
      current = [line.slice(indent + 2)];
      items.push(current);
    } else if (line.startsWith(`${pad}#`) || line.trim() === "") {
      current = null;
    } else if (current) {
      current.push(line.slice(indent + 2));
    }
  }
  return items.map((item) => (item[0] === "|" ? item.slice(1) : item).join("\n"));
}

// What the stubbed program saw, one `key=value` line per variable.
function runItems(items, environment, directory) {
  const result = spawnSync("sh", ["-c", items.join("\n")], {
    cwd: directory,
    encoding: "utf8",
    timeout: 30_000,
    env: { PATH: `${join(directory, "bin")}:${process.env.PATH}`, ...environment },
  });
  expect(result.error, result.stderr).toBeUndefined();
  return result;
}

const mergeRequestEnv = { CI_PIPELINE_SOURCE: "merge_request_event", CI_MERGE_REQUEST_DIFF_BASE_SHA: MERGE_BASE };
const fullRunEvents = {
  "a push to dev": { CI_PIPELINE_SOURCE: "push", CI_COMMIT_BRANCH: "dev" },
  "a push to preview": { CI_PIPELINE_SOURCE: "push", CI_COMMIT_BRANCH: "preview" },
  "a hotfix push": { CI_PIPELINE_SOURCE: "push", CI_COMMIT_BRANCH: "hotfix/1.2" },
  "the nightly schedule": { CI_PIPELINE_SOURCE: "schedule", CI_COMMIT_BRANCH: "dev", ORBIT_NIGHTLY_BROWSERS: "true" },
};

// The `git` the job's scripts see. Only `cat-file -e <sha>^{commit}` is
// answered: it succeeds for the one commit named in GIT_STUB_PRESENT (the
// merge base by default; empty or another sha means "not in the clone"), and
// every call is logged. Anything else fails, as a bare directory would.
const GIT_STUB = `#!/bin/sh
printf '%s\\n' "$*" >> "$STUB_GIT_LOG"
if [ "$1" = "cat-file" ] && [ "$2" = "-e" ] && [ -n "$GIT_STUB_PRESENT" ] && [ "$3" = "$GIT_STUB_PRESENT^{commit}" ]; then
  exit 0
fi
exit 1
`;

// scripts/ci/reuse-evidence.sh stands in as a logger: the observable is whether
// it is called, because the real one writes the evidence the next pipeline reads.
const EVIDENCE_STUB = '#!/bin/sh\nprintf "%s\\n" "$*" >> "$STUB_EVIDENCE_LOG"\n';

// An item that is a YAML alias (`*reuse_evidence`) is the text its anchor holds.
function expandAlias(item) {
  const alias = item.trim().match(/^\*([A-Za-z_][A-Za-z0-9_]*)$/u);
  if (!alias) return item;
  const definition = gitlabCi.match(new RegExp(`^\\.[\\w-]+: &${alias[1]} (.+)$`, "mu"));
  if (definition) return definition[1];
  // A list anchor (#1933 `.fast_run_mode`): its items, joined, as GitLab
  // flattens a nested script list into the job's.
  const list = gitlabCi.match(new RegExp(`^(\\.[\\w-]+): &${alias[1]}$`, "mu"));
  expect(list, `no anchor &${alias[1]}`).not.toBeNull();
  return scriptItemsOf(allBlocks.get(list[1]).split("\n").slice(1), 2).join("\n");
}

function stubBin(directory, extra = {}) {
  mkdirSync(join(directory, "bin"));
  mkdirSync(join(directory, "scripts", "ci"), { recursive: true });
  writeFileSync(join(directory, "bin", "git"), GIT_STUB);
  chmodSync(join(directory, "bin", "git"), 0o755);
  writeFileSync(join(directory, "scripts", "ci", "reuse-evidence.sh"), EVIDENCE_STUB);
  for (const [name, body] of Object.entries(extra)) {
    writeFileSync(join(directory, "bin", name), body);
    chmodSync(join(directory, "bin", name), 0o755);
  }
}

// What a job leaves behind that the tests read: the evidence calls and the text.
function observed(directory, result) {
  const evidenceLog = join(directory, "evidence.log");
  return {
    evidence: existsSync(evidenceLog) ? readFileSync(evidenceLog, "utf8").split("\n").filter(Boolean) : [],
    output: `${result.stdout}\n${result.stderr}`,
  };
}

const jobEnvironment = (directory, environment) => ({
  STUB_GIT_LOG: join(directory, "git.log"),
  STUB_EVIDENCE_LOG: join(directory, "evidence.log"),
  GIT_STUB_PRESENT: MERGE_BASE,
  CI_JOB_NAME: "job",
  ...environment,
});

// The sentence a job prints when it falls back to the whole suite.
const BASE_MISSING_LINE = /merge base.*not in the clone.*whole suite|whole suite.*merge base.*not in the clone/iu;

describe("merge requests run changed-reachable tests, the dev push runs everything (#1414)", () => {
  // #2128: `fast` is the node chunks (ci/chunks-jobs.yml). A chunk takes no run mode: it never
  // narrows to the changed tests, so what #1414 decided per event ("a merge request runs the
  // changed-reachable tests, a push runs everything") is "every event runs the whole chunk".
  // What follows holds the properties that survive that. Removed with no replacement, because
  // the thing they judged is gone: the merge-base checks (a base in the clone, not in the
  // clone, empty), the "ran" and base= observations of test-backend.sh in `fast`, `fast`'s
  // reuse evidence, and the GIT_DEPTH 0 of `fast`/`integration` read as "the merge base is
  // there" (a chunk still clones everything; gitlab-ci-fast-shards-1933.test.mjs holds it).
  const chunksText = readFileSync(new URL("../ci/chunks-jobs.yml", import.meta.url), "utf8");
  // The chunk file without its comment lines: what the chunks run.
  const chunkCode = chunksText.split("\n").filter((line) => !/^\s*#/u.test(line)).join("\n");
  const chunkNamesOf = (extend) =>
    [...chunksText.matchAll(/^"(test:[^"]+)":\n([\s\S]*?)(?=^\S|(?![\s\S]))/gmu)].filter((m) => m[2].includes(`extends: .chunk_${extend}`)).map((m) => m[1]);
  const allEvents = { "a merge request": mergeRequestEnv, ...fullRunEvents };
  // The job's own rules only: a push to dev starts no pipeline at all (the workflow rules, the
  // dev landing), which is not what these ask about.
  const ownVerdict = (name, environment) => verdictOf(rulesOf(name), environment);
  // A chunk job's variables, as written in the chunk file (up to its script).
  const chunkVariablesOf = (name) => {
    const at = chunksText.indexOf(`\n"${name}":\n`);
    return chunksText.slice(at, chunksText.indexOf("  script:", at));
  };

  describe("the node and docker chunks", () => {
    it("never narrow to the changed tests: no --changed, no merge base, no merge request variable in a script", () => {
      expect(chunkCode).not.toMatch(/--changed/u);
      expect(chunkCode).not.toMatch(/ORBIT_TEST_CHANGED_BASE|DIFF_BASE_SHA|cat-file|merge[- ]base/iu);
      // The merge request variables the file does read are in rules (and the gate's promotion
      // case), never in a chunk's test command.
      for (const line of chunkCode.split("\n").filter((text) => /pnpm exec vitest|node --test/u.test(text))) {
        expect(line, line).not.toMatch(/CI_MERGE_REQUEST/u);
      }
    });

    // #2128 step 3: no chunk has rules; `chunks:run` carries fast_coverage's, so the chunks run
    // in the child pipeline on exactly the events fast_coverage runs on.
    it("starts chunks:run on a merge request, and on every event exactly as fast_coverage does", () => {
      expect(ownVerdict("chunks:run", mergeRequestEnv)).toBe("run");
      for (const [event, environment] of Object.entries(allEvents)) {
        expect(ownVerdict("chunks:run", environment), event).toBe(ownVerdict("fast_coverage", environment));
      }
    });

    // #1812: a batch -> dev merge request is the last gate before dev and runs the whole suite
    // with the coverage floors. Every chunk runs whole now, so this holds on every merge request:
    // the writers always write their blob, and fast_coverage always checks the floors.
    it("write their coverage blob on every event, because the writers' setting is not conditional (#1812)", () => {
      const writers = chunkNamesOf("node").filter((name) => /CHUNK_COVERAGE: "true"/u.test(chunkVariablesOf(name)));
      expect(chunkNamesOf("node").length, "the node chunks are read from the chunk file").toBeGreaterThan(15);
      expect(writers.length).toBe(18);
      // The coverage argument is added by the chunk's own variable and nothing else.
      expect(chunkCode).toContain('if [ "$CHUNK_COVERAGE" = "true" ]; then');
      expect(chunkCode.match(/--coverage/gu)).toHaveLength(1);
      expect(chunkCode).not.toMatch(/ORBIT_TEST_COVERAGE/u);
    });

    it("do not skip the docker files with ORBIT_TEST_SKIP_DOCKER, as `fast` did: the node chunks do not list them", () => {
      expect(chunkCode).not.toContain("ORBIT_TEST_SKIP_DOCKER");
    });

  });

  // `fast_coverage` (#1933): merges the blobs and holds the floors. #2128: it has no run mode
  // any more (the narrowed run it had to tell from a whole-suite run does not exist), so it
  // always merges, always checks the floors and always writes evidence, on every event.
  describe("fast_coverage", () => {
    function coverageDecision(environment) {
      const directory = realpathSync(mkdtempSync(join(tmpdir(), "orbit-fast-coverage-decision-")));
      try {
        mkdirSync(join(directory, "scripts"));
        stubBin(directory);
        const items = scriptItems("fast_coverage").map(expandAlias);
        const relevant = items.filter((item) => /--merge-reports|coverage-floor-check|reuse-evidence/u.test(item));
        expect(relevant.length, "the merge, the floor check and the evidence are in fast_coverage").toBe(3);
        const prelude = 'orbit_as_node() { printf "node: %s\\n" "$1"; }';
        const result = runItems([prelude, ...relevant], jobEnvironment(directory, environment), directory);
        expect(result.status, result.stderr).toBe(0);
        return {
          merged: /^node: .*--merge-reports \.vitest\/blob --coverage\.enabled=true/mu.test(result.stdout),
          floors: /^node: node scripts\/ci\/coverage-floor-check\.mjs$/mu.test(result.stdout),
          ...observed(directory, result),
        };
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    }

    it("on a merge request merges, checks the floors and writes evidence: nothing is narrowed", () => {
      const seen = coverageDecision(mergeRequestEnv);
      expect(seen.merged).toBe(true);
      expect(seen.floors).toBe(true);
      expect(seen.evidence).toEqual(["job"]);
      expect(seen.output).not.toMatch(/no floors on a narrowed run/u);
    });

    for (const [event, environment] of Object.entries(fullRunEvents)) {
      it(`on ${event} merges with coverage, checks the floors and writes evidence`, () => {
        const seen = coverageDecision(environment);
        expect(seen.merged).toBe(true);
        expect(seen.floors).toBe(true);
        expect(seen.evidence).toEqual(["job"]);
      });
    }

    for (const batch of ["batch-a", "batch-b"]) {
      it(`on a ${batch} -> dev merge request merges and checks the floors (#1812)`, () => {
        const seen = coverageDecision({ ...mergeRequestEnv, CI_MERGE_REQUEST_SOURCE_BRANCH_NAME: batch, CI_MERGE_REQUEST_TARGET_BRANCH_NAME: "dev" });
        expect(seen.merged).toBe(true);
        expect(seen.floors).toBe(true);
      });
    }

    it("on a merge request whose base is not in the clone merges all the same, and says nothing about a base", () => {
      const seen = coverageDecision({ ...mergeRequestEnv, GIT_STUB_PRESENT: "ffffffffffffffffffffffffffffffffffffffff" });
      expect(seen.output).not.toMatch(BASE_MISSING_LINE);
      expect(seen.merged).toBe(true);
      expect(seen.evidence).toEqual(["job"]);
    });

    it("takes no run mode: the .fast_run_mode anchor is gone from the file and from both jobs", () => {
      expect(gitlabCi).not.toContain("fast_run_mode");
      expect(scriptItems("fast_coverage")).not.toContain("*fast_run_mode");
    });
  });

  // scripts/test-backend.sh: the checks run every time; only the Vitest step narrows.
  // Each test runs the script as a child with a 60 s deadline, so the test's
  // own limit sits above it: Vitest's 5 s default killed passing runs on a
  // busy machine (#1634).
  describe("scripts/test-backend.sh", { timeout: 75_000 }, () => {
    const SCRIPT = new URL("./test-backend.sh", import.meta.url).pathname;
    const STUB = (name) => `#!/bin/sh\nprintf '${name}\\t%s\\n' "$*" >> "$STUB_LOG"\nexit 0\n`;

    // `changed`: files committed after the base commit; when given and the
    // environment has no ORBIT_TEST_CHANGED_BASE, it is set to that base.
    function runBackend(environment, changed = null) {
      const root = realpathSync(mkdtempSync(join(tmpdir(), "orbit-test-backend-")));
      try {
        const repo = join(root, "repo");
        const stubs = join(root, "stubs");
        const log = join(root, "calls.log");
        mkdirSync(join(repo, "scripts"), { recursive: true });
        mkdirSync(join(repo, "web"), { recursive: true });
        mkdirSync(stubs);
        copyFileSync(SCRIPT, join(repo, "scripts", "test-backend.sh"));
        copyFileSync(join(dirname(SCRIPT), "test-load-warning.sh"), join(repo, "scripts", "test-load-warning.sh"));
        mkdirSync(join(repo, "scripts", "ci"), { recursive: true });
        copyFileSync(join(dirname(SCRIPT), "ci", "changed-test-tier.sh"), join(repo, "scripts", "ci", "changed-test-tier.sh"));
        writeFileSync(join(repo, "pnpm-lock.yaml"), "");
        const git = (...args) => execFileSync("git", args, { cwd: repo, stdio: "pipe" });
        git("init", "-q");
        git("add", "pnpm-lock.yaml");
        git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "init");
        let base = null;
        if (changed) {
          base = git("rev-parse", "HEAD").toString().trim();
          for (const file of changed) {
            mkdirSync(dirname(join(repo, file)), { recursive: true });
            writeFileSync(join(repo, file), "changed\n");
            git("add", file);
          }
          git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "change");
        }
        for (const name of ["node", "pnpm"]) {
          writeFileSync(join(stubs, name), STUB(name));
          chmodSync(join(stubs, name), 0o755);
        }
        // test-backend.sh stops at once without poppler (#1793); stubs keep it going.
        for (const name of ["pdfinfo", "pdftoppm"]) {
          writeFileSync(join(stubs, name), "#!/bin/sh\nexit 0\n");
          chmodSync(join(stubs, name), 0o755);
        }
        const env = { ...process.env, PATH: `${stubs}:/usr/bin:/bin`, STUB_LOG: log, ...(base ? { ORBIT_TEST_CHANGED_BASE: base } : {}), ...environment };
        for (const key of ["CI", "ORBIT_TEST_COVERAGE", "ORBIT_TEST_CHANGED_BASE", "ORBIT_TEST_PHASE", "ORBIT_TEST_SHARD"]) if (!(key in environment) && !(key === "ORBIT_TEST_CHANGED_BASE" && base)) delete env[key];
        const result = spawnSync("bash", [join(repo, "scripts", "test-backend.sh")], {
          cwd: repo,
          encoding: "utf8",
          timeout: 60_000,
          killSignal: "SIGKILL",
          env,
        });
        expect(result.status, result.stderr).toBe(0);
        const calls = existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : [];
        return calls.map((line) => line.replace("\t", " "));
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }

    const checks = ["pnpm typecheck", "pnpm lint", "node scripts/check-rolldown-jsdoc-trap.mjs", "node scripts/check-v19-types.mjs"];

    it("with a merge base runs only the changed-reachable default-project tests, no coverage, no floor check", () => {
      const calls = runBackend({ ORBIT_TEST_CHANGED_BASE: MERGE_BASE });
      expect(calls).toContain(`pnpm exec vitest run --changed ${MERGE_BASE}`);
      expect(calls.filter((call) => /coverage/u.test(call) && !/lockfile|test\.mjs/u.test(call))).toEqual([]);
      expect(calls).not.toContain("pnpm test");
      expect(calls.some((call) => call.includes("scripts/ci/coverage-floor-check.mjs"))).toBe(false);
      expect(calls.some((call) => call.includes("--project integration"))).toBe(false);
    });

    it("with a merge base still runs typecheck, lint and the other checks", () => {
      const calls = runBackend({ ORBIT_TEST_CHANGED_BASE: MERGE_BASE });
      for (const check of checks) expect(calls, check).toContain(check);
    });

    it("with a merge base ignores ORBIT_TEST_COVERAGE: a narrowed run never measures coverage", () => {
      const calls = runBackend({ ORBIT_TEST_CHANGED_BASE: MERGE_BASE, ORBIT_TEST_COVERAGE: "true" });
      expect(calls).toContain(`pnpm exec vitest run --changed ${MERGE_BASE}`);
      expect(calls).not.toContain("pnpm test:coverage");
      expect(calls.some((call) => call.includes("scripts/ci/coverage-floor-check.mjs"))).toBe(false);
    });

    it("with no merge base and coverage on runs the coverage suite and then the floor check", () => {
      const calls = runBackend({ ORBIT_TEST_COVERAGE: "true" });
      const coverage = calls.indexOf("pnpm test:coverage");
      const floor = calls.findIndex((call) => call.includes("scripts/ci/coverage-floor-check.mjs"));
      expect(coverage).toBeGreaterThan(-1);
      expect(floor).toBeGreaterThan(coverage);
      expect(calls.some((call) => call.includes("--changed"))).toBe(false);
      for (const check of checks) expect(calls, check).toContain(check);
    });

    // Tests that read non-code files (CI YAML, Dockerfile, compose files) are
    // not reached by `--changed`, so a change to one must run the whole suite.
    for (const file of [".gitlab-ci.yml", "Dockerfile", "docker-compose.yml", "docker-compose.prod.yml"]) {
      it(`with a merge base and a changed ${file} runs the whole suite, not --changed`, () => {
        const calls = runBackend({}, [file, "src/lib/example.ts"]);
        expect(calls.some((call) => call.includes("--changed"))).toBe(false);
        expect(calls).toContain("pnpm test");
      });
    }

    // Owner decision 34b: Markdown files never trigger the whole-suite fallback.
    it("with a merge base and only Markdown files changed keeps --changed", () => {
      const calls = runBackend({}, ["docs/x.md", "README.md"]);
      expect(calls.some((call) => /vitest run --changed [0-9a-f]{40}$/u.test(call))).toBe(true);
      expect(calls).not.toContain("pnpm test");
    });

    it("with a merge base and Markdown plus a source file changed keeps --changed", () => {
      const calls = runBackend({}, ["docs/x.md", "src/a.ts"]);
      expect(calls.some((call) => /vitest run --changed [0-9a-f]{40}$/u.test(call))).toBe(true);
      expect(calls).not.toContain("pnpm test");
    });

    it("with a merge base and Markdown plus .gitlab-ci.yml changed still runs the whole suite", () => {
      const calls = runBackend({}, ["docs/x.md", ".gitlab-ci.yml"]);
      expect(calls.some((call) => call.includes("--changed"))).toBe(false);
      expect(calls).toContain("pnpm test");
    });

    it("with a merge base and only JavaScript, TypeScript and Svelte changes still runs --changed", () => {
      const files = ["a.js", "b.mjs", "c.cjs", "d.ts", "e.mts", "f.cts", "web/g.svelte"];
      const calls = runBackend({}, files);
      expect(calls.some((call) => /vitest run --changed [0-9a-f]{40}$/u.test(call))).toBe(true);
      expect(calls).not.toContain("pnpm test");
    });

    it("with neither set runs the full suite, as today", () => {
      const calls = runBackend({});
      expect(calls).toContain("pnpm test");
      expect(calls.some((call) => call.includes("--changed"))).toBe(false);
    });
  });

  // `integration`: one shell item, branching on the pipeline source.
  // #2128: the integration chunks (test:integration:*) replace `integration`'s five shards.
  describe("integration", () => {
    const items = () => {
      const lines = chunksText.split("\n");
      const start = lines.findIndex((line) => /^ {2}integration_run: &chunk_integration_run$/u.test(line));
      expect(start, "no integration_run in .chunk_scripts").toBeGreaterThan(-1);
      return scriptItemsOf(lines.slice(start + 1), 4);
    };
    const STUB_LOGGER = (name) => `#!/bin/sh\nprintf '${name}\\t%s\\n' "$*" >> "$STUB_LOG"\nexit 0\n`;
    function integrationRun(environment) {
      const directory = realpathSync(mkdtempSync(join(tmpdir(), "orbit-integration-decision-")));
      try {
        const log = join(directory, "calls.log");
        stubBin(directory, { pnpm: STUB_LOGGER("pnpm"), node: STUB_LOGGER("node") });
        writeFileSync(join(directory, ".chunk-vitest"), "tests/integration/a.test.ts\ntests/integration/b.test.ts\n");
        const vitest = items().filter((text) => /vitest run --project integration/u.test(text));
        expect(vitest, "integration_run has one vitest step").toHaveLength(1);
        const result = runItems(vitest, jobEnvironment(directory, { STUB_LOG: log, ...environment }), directory);
        const calls = existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : [];
        return {
          vitest: calls.filter((call) => call.startsWith("pnpm\texec vitest")).map((call) => call.split("\t")[1]),
          ...observed(directory, result),
        };
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    }
    // Every event, a merge request included, runs the chunk's whole file list: no --changed, no --shard.
    const WHOLE = ["exec vitest run --project integration tests/integration/a.test.ts tests/integration/b.test.ts"];

    it("on a merge request runs the chunk's whole file list, not only the changed-reachable tests", () => {
      expect(integrationRun(mergeRequestEnv).vitest).toEqual(WHOLE);
    });

    for (const [event, environment] of Object.entries(fullRunEvents)) {
      it(`on ${event} runs the whole integration chunk`, () => {
        expect(integrationRun(environment).vitest).toEqual(WHOLE);
      });
    }

    it("never adds coverage to any run", () => {
      for (const environment of [mergeRequestEnv, ...Object.values(fullRunEvents)]) {
        expect(integrationRun(environment).vitest.join("\n")).not.toMatch(/--coverage/u);
      }
      expect(chunksText.match(/CHUNK_COVERAGE: "true"/gu).length).toBe(18);
      for (const name of chunkNamesOf("integration")) {
        expect(chunkVariablesOf(name), name).not.toContain("CHUNK_COVERAGE");
      }
    });

    it("takes no shard: the file list is the chunk, and no integration chunk uses parallel: (#1806 is the manifest's)", () => {
      expect(chunksText).not.toMatch(/^\s*parallel:/mu);
      expect(chunkCode).not.toMatch(/--shard/u);
    });

    // The job's real `script:` entries, in order, with each alias entry expanded to the text of its anchor.
    const jobScriptSteps = (name) => {
      const lines = chunksText.split("\n");
      const at = lines.findIndex((line) => line === `"${name}":`);
      expect(at, `${name} is in the chunk file`).toBeGreaterThan(-1);
      const rest = lines.slice(at + 1);
      const end = rest.findIndex((line) => /^\S/u.test(line));
      const block = end === -1 ? rest : rest.slice(0, end);
      const script = block.findIndex((line) => line === "  script:");
      expect(script, `${name} has a script`).toBeGreaterThan(-1);
      return scriptItemsOf(block.slice(script + 1), 4).flatMap(expandChunkAlias);
    };
    const expandChunkAlias = (item) => {
      const alias = item.trim().match(/^\*([A-Za-z_]\w*)$/u);
      if (!alias) return [item];
      const lines = chunksText.split("\n");
      const at = lines.findIndex((line) => new RegExp(`^ {2}[\\w-]+: &${alias[1]}( \\|)?$`, "u").test(line));
      expect(at, `no anchor &${alias[1]}`).toBeGreaterThan(-1);
      if (lines[at].endsWith("|")) {
        const body = [];
        for (const line of lines.slice(at + 1)) {
          if (line.trim() !== "" && !line.startsWith("    ")) break;
          body.push(line.slice(4));
        }
        return [body.join("\n")];
      }
      return scriptItemsOf(lines.slice(at + 1), 4).flatMap(expandChunkAlias);
    };
    const THE_JOB = "test:integration:workspace";
    function runJobScript(environment, vitestExit) {
      const directory = realpathSync(mkdtempSync(join(tmpdir(), "orbit-integration-evidence-")));
      try {
        const log = join(directory, "calls.log");
        const pnpm = `#!/bin/sh\nprintf 'pnpm\\t%s\\n' "$*" >> "$STUB_LOG"\ncase "$*" in "exec vitest run"*) exit ${vitestExit} ;; esac\nexit 0\n`;
        stubBin(directory, { pnpm, node: STUB_LOGGER("node") });
        const steps = jobScriptSteps(THE_JOB);
        // The runner stops a job at the first failing command, as `set -e` does here.
        const result = runItems(["set -e", ...steps], jobEnvironment(directory, { STUB_LOG: log, CI_JOB_NAME: THE_JOB, ...environment }), directory);
        const calls = existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : [];
        return { vitest: calls.filter((call) => call.startsWith("pnpm\texec vitest run --project integration ")), status: result.status, ...observed(directory, result) };
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    }

    // #2128 step 3: a chunk writes no reuse evidence; the template's after_script records a job
    // that passed, so what must hold is that the job passes only when its tests ran and passed.
    it("passes only when the integration tests ran and passed, on any event, and writes no reuse evidence", () => {
      for (const environment of [mergeRequestEnv, { ...mergeRequestEnv, GIT_STUB_PRESENT: "" }, ...Object.values(fullRunEvents)]) {
        const failed = runJobScript(environment, 1);
        expect(failed.vitest).toHaveLength(1);
        expect(failed.status).not.toBe(0);
        expect(failed.evidence).toEqual([]);
        const passed = runJobScript(environment, 0);
        expect(passed.vitest).toHaveLength(1);
        expect(passed.status).toBe(0);
        expect(passed.evidence).toEqual([]);
      }
    });
  });

  it("docs/quality-strategy.md states the accepted gap of the narrowed merge request run", () => {
    const text = readFileSync(new URL("../docs/quality-strategy.md", import.meta.url), "utf8");
    expect(text).toContain("--changed");
    expect(text).toMatch(/without importing/iu);
  });
});

// #1620: `fast` carries lint, typecheck, the web build and the coverage run, so
// its timeout is a hang detector sized to about 1.5x its slowest green run, not
// the shared 15m. `fast_docker` is a smaller job and keeps 15m.
// #2128: those three are chunk jobs; see the notes in each test.
describe("job timeouts (#1620)", () => {
  const timeoutOf = (name) => allBlocks.get(name).match(/^ {2}timeout: (\S+)\s*$/mu)?.[1];
  // #2128: `fast`, `fast_docker` and `integration` are chunk jobs, which take their timeout from
  // the chunk templates of ci/chunks-jobs.yml: `.orbit_chunk` 30m (node), `.chunk_docker` 20m,
  // `.chunk_integration` 25m. The templates are not jobs, so they are read from the chunk file.
  const chunkFile = readFileSync(new URL("../ci/chunks-jobs.yml", import.meta.url), "utf8");
  const templateBlock = (name) => {
    const at = chunkFile.indexOf(`\n${name}:\n`);
    expect(at, `${name} is in the chunk file`).toBeGreaterThan(-1);
    const rest = chunkFile.slice(at + 1);
    return rest.slice(0, rest.search(/\n\S/u) + 1);
  };
  const templateTimeout = (name) => templateBlock(name).match(/^ {2}timeout: (\S+)\s*(?:#.*)?$/mu)?.[1];

  it("gives the node chunks a 30m timeout (#1861)", () => {
    expect(templateTimeout(".orbit_chunk")).toBe("30m");
    // The node chunks take it unchanged: .chunk_node sets none of its own.
    expect(templateBlock(".chunk_node")).toMatch(/^ {2}extends: \.orbit_chunk$/mu);
    expect(templateTimeout(".chunk_node")).toBeUndefined();
  });

  it("documents the chunks' 30m timeout with its measured basis and hang-detector role (#1861)", () => {
    const lines = templateBlock(".orbit_chunk").split("\n");
    const at = lines.findIndex((line) => /^ {2}timeout: /u.test(line));
    const above = lines.slice(Math.max(0, at - 4), at).join("\n");
    expect(above).toContain("measured timings");
    expect(above).toContain("hang detector");
  });

  it("documents fast_checks' 20m timeout with its measured basis, hang-detector role and #2127", () => {
    const lines = allBlocks.get("fast_checks").split("\n");
    const at = lines.findIndex((line) => /^ {2}timeout: /u.test(line));
    expect(at).toBeGreaterThan(0);
    const above = lines.slice(Math.max(0, at - 4), at).join("\n");
    expect(above).toMatch(/hang detector/iu);
    expect(above).toMatch(/\d+\s*(?:min|minutes?|m|s|sec|seconds?)\b/iu);
    expect(above).toContain("#2127");
  });

  it("gives fast_checks a 20m timeout (#2127, was 10m under #1831)", () => {
    expect(timeoutOf("fast_checks")).toBe("20m");
  });

  it("gives fast_coverage a 10m timeout (#1933)", () => {
    expect(timeoutOf("fast_coverage")).toBe("10m");
  });

  it("gives the docker chunk a 20m timeout, below the node chunks' 30m (#2128, was fast_docker's 15m)", () => {
    expect(templateTimeout(".chunk_docker")).toBe("20m");
  });

  it("gives each integration chunk a 25m timeout (#2128, was each shard's 15m, #1806)", () => {
    expect(templateTimeout(".chunk_integration")).toBe("25m");
  });

  it("gives no chunk job a timeout of its own: the kind's template decides", () => {
    // The three are the templates' above, so no job has one.
    expect(chunkFile.match(/^ {2}timeout:/gmu)).toHaveLength(3);
  });
});

/*
 * #1615 (ADR-0039 sections 4-6): CI jobs by runner. The rig runs on the
 * `light` runners with no Docker, in three jobs extending `fidelity`'s old
 * shape; `fidelity_webkit` folds into `rig_webkit` and `smoke_firefox`
 * retires (Firefox runs the rig). The full tap-floor measurement runs in
 * its own job, `pocket_measure`, on the nightly only, and never fails it (#1616).
 */
describe("rig jobs by runner (#1615, ADR-0039)", () => {
  // #1692: film_webkit is rig_webkit's phone film, split out to fit the timeout.
  // #1546: the Chromium pixel screens left rig_chromium and are their own job.
  // #2089: rig_webkit_phone is rig_webkit's phone project, split out to five shards.
  const RIG_JOBS = ["rig_chromium", "rig_firefox", "rig_webkit", "rig_webkit_phone", "film_webkit", "screens_chromium"];
  const RETIRED = ["smoke_firefox", "fidelity", "fidelity_webkit"];
  const commandsOf = (name) =>
    allBlocks
      .get(name)
      .split("\n")
      .filter((line) => !/^\s*#/u.test(line))
      .join("\n");

  // The job's `needs:` as [{job, artifacts, optional}], resolving a YAML alias
  // (the file has no YAML parser in scope). Plain `- job: x` / `artifacts:` /
  // `optional:` entries are all the pipeline uses.
  const jobNeeds = (name) => {
    const listAfter = (text, headRe) => {
      const lines = text.split("\n");
      const start = lines.findIndex((line) => headRe.test(line));
      if (start < 0) return null;
      const out = [];
      for (const line of lines.slice(start + 1)) {
        if (/^\s*#/u.test(line)) continue;
        if (!/^\s*(- |\S)/u.test(line) || (line.trim() !== "" && !/^\s{2,}/u.test(line))) break;
        out.push(line);
      }
      return out;
    };
    const block = allBlocks.get(name) ?? "";
    // #2128: a name that starts with `*` is the anchor itself (`*needs_gated`).
    const alias = name.startsWith("*") ? [null, name.slice(1)] : /^ {2}needs: \*(\S+)$/mu.exec(block);
    let lines;
    if (alias) lines = listAfter(gitlabCi, new RegExp(`^\\.[\\w]+: &${alias[1]}$`, "u"));
    else {
      lines = listAfter(block, /^ {2}needs:\s*$/u);
      if (lines) lines = lines.filter((line) => /^ {4}/u.test(line));
    }
    expect(lines, `${name}: needs is a list or an alias`).not.toBeNull();
    const needs = [];
    for (const line of lines) {
      const job = /^\s*- job: (\S+)$/u.exec(line);
      if (job) needs.push({ job: job[1] });
      const flag = /^\s+(artifacts|optional): (true|false)$/u.exec(line);
      if (flag && needs.length) needs[needs.length - 1][flag[1]] = flag[2] === "true";
    }
    return needs;
  };

  it("retires smoke_firefox, fidelity and fidelity_webkit everywhere the pipeline names a job", () => {
    for (const name of RETIRED) expect(allBlocks.has(name), name).toBe(false);
    const commands = gitlabCi
      .split("\n")
      .filter((line) => !/^\s*#/u.test(line))
      .join("\n");
    expect(commands).not.toMatch(/smoke_firefox|fidelity_webkit|job: fidelity\b|orbit_lane_admits fidelity\b/u);
    const inputs = JSON.parse(readFileSync(new URL("./ci/job-inputs.json", import.meta.url), "utf8"));
    for (const name of RETIRED) expect(Object.keys(inputs.jobs), name).not.toContain(name);
    for (const name of RIG_JOBS) expect(Object.keys(inputs.jobs), name).toContain(name);
  });

  it("runs each rig job on the light runners in the Playwright image, with no Docker and the fast-built web app", () => {
    for (const name of RIG_JOBS) {
      const block = allBlocks.get(name);
      expect(block, `${name} is not defined`).toBeDefined();
      expect(block, name).toMatch(/^ {2}stage: acceptance$/mu);
      expect(block, name).toMatch(/^ {2}tags: \[light\]$/mu);
      expect(block, name).toMatch(/^ {4}name: \$PLAYWRIGHT_IMAGE$/mu);
      // Behaviour, not spelling (see jobNeeds): every need the gated set has, kept as it is.
      // #2128: the gated set is `.needs_gated_with_fast_artifacts`, which `integration` took as its own `needs:`.
      const gated = jobNeeds("*needs_gated_with_fast_artifacts");
      expect(gated.length, "the gated set").toBeGreaterThan(0);
      const needs = jobNeeds(name);
      for (const need of gated) expect(needs, `${name}: keeps need ${need.job}`).toContainEqual(need);
      expect(needs.find((need) => need.job === "fast_checks"), `${name}: fast_checks with artifacts (#1831)`).toMatchObject({ artifacts: true });
      expect(block, `${name}: no Docker`).not.toMatch(/^ {2}(extends|services):/mu);
      expect(commandsOf(name), `${name}: no Docker`).not.toMatch(/docker/u);
      // Workers are set, not taken from the host's CPU count: os.cpus() in a
      // job container sees the whole host, not the per-job cap (ADR-0039 section 5).
      // film_webkit runs the film project, which keeps its own one worker (#1692);
      // screens_chromium runs the pixel screens, one worker a chunk by design (#1148, #1546, #2163);
      // rig_webkit_phone's project runs one test at a time (#2089).
      if (name === "film_webkit" || name === "screens_chromium" || name === "rig_webkit_phone") expect(block, `${name}: no rig workers`).not.toMatch(/ORBIT_RIG_WORKERS/u);
      else expect(block, `${name}: the configured workers`).toMatch(/^ {4}ORBIT_RIG_WORKERS: "\d+"$/mu);
      // Gated on the front end, before any Playwright run.
      const commands = commandsOf(name);
      const gate = commands.indexOf('if [ "${ORBIT_WEB:-true}" != "true" ]; then');
      expect(gate, `${name}: no ORBIT_WEB gate`).toBeGreaterThan(-1);
      expect(gate, name).toBeLessThan(commands.search(/pnpm --filter orbit-web (rig|fidelity)\b/u));
    }
  });

  it("makes each rig job wait for fast_coverage, without its artifacts, and name no chunk (#1615, pipeline 3494, #2128)", () => {
    // #2128 step 3: the integration chunks run in the child pipeline; a rig job waits for the
    // tests through fast_coverage and fast_checks only and names no chunk.
    for (const name of RIG_JOBS) {
      const needs = jobNeeds(name).map((need) => need.job.replaceAll('"', ""));
      expect(needs.filter((job) => job.startsWith("test:")), `${name}: names a chunk`).toEqual([]);
      const wait = jobNeeds(name).find((need) => need.job === "fast_coverage");
      expect(wait, `${name}: needs fast_coverage`).toBeDefined();
      expect(wait, `${name}: fast_coverage`).toMatchObject({ artifacts: false });
    }
  });

  // #1546 review: Playwright's blob reporter empties web/blob-report at the start
  // of each run, so the quarantine run that follows the main run would wipe the
  // main run's blob on a passing shard. PWTEST_BLOB_DO_NOT_REMOVE=1 stops that.
  it("keeps the main run's blob when the quarantine run starts (#1546 review)", () => {
    for (const name of RIG_JOBS) {
      const lines = commandsOf(name).split("\n");
      const at = lines.findIndex((line) => /pnpm --filter orbit-web \S+:quarantine\b/u.test(line));
      expect(at, `${name}: has a quarantine run`).toBeGreaterThan(-1);
      const before = lines.slice(0, at).join("\n");
      const sameLine = /\bPWTEST_BLOB_DO_NOT_REMOVE=1\b.*pnpm --filter orbit-web/u.test(lines[at]);
      const exported = /^\s*(?:- )?export PWTEST_BLOB_DO_NOT_REMOVE=1\s*$/mu.test(before);
      expect(sameLine || exported, `${name}: the quarantine run sets PWTEST_BLOB_DO_NOT_REMOVE=1`).toBe(true);
    }
  });

  it("relies on a Playwright that honours PWTEST_BLOB_DO_NOT_REMOVE (1.63)", () => {
    const runner = new URL("../node_modules/.pnpm/playwright@1.63.0/node_modules/playwright/lib/runner/index.js", import.meta.url);
    expect(readFileSync(runner, "utf8")).toContain("PWTEST_BLOB_DO_NOT_REMOVE");
  });

  it("runs the projects ADR-0039 section 4 names in each rig job", () => {
    // The package scripts each job runs (`exec svelte-kit sync` is preparation).
    const runs = (name) =>
      [...commandsOf(name).matchAll(/pnpm --filter orbit-web (\S+)/gu)].map((match) => match[1]).filter((script) => script !== "exec");
    // Chromium desktop and phone journeys; the pixel screens are their own job
    // since #1546 (in three chunks since #2163), and the measurement is another
    // nightly job (next test).
    expect(runs("rig_chromium")).toEqual(["rig:chromium", "rig:chromium:quarantine"]);
    expect(runs("screens_chromium")).toEqual(["fidelity", "fidelity:quarantine"]);
    expect(runs("rig_firefox")).toEqual(["rig:firefox", "rig:firefox:quarantine"]);
    // #1692: the pocket-webkit film (folded into rig_webkit by #1615) is its own job,
    // so each of the two fits its timeout.
    // #2089 changed this from rig:webkit: each WebKit project is its own job.
    expect(runs("rig_webkit")).toEqual(["rig:webkit:desktop", "rig:webkit:desktop:quarantine"]);
    expect(runs("rig_webkit_phone")).toEqual(["rig:webkit:phone", "rig:webkit:phone:quarantine"]);
    expect(runs("film_webkit")).toEqual(["fidelity:webkit", "fidelity:webkit:quarantine"]);
    const { scripts } = JSON.parse(readFileSync(new URL("../web/package.json", import.meta.url), "utf8"));
    expect(scripts["rig:chromium"]).toMatch(/--project=rig-desktop --project=rig-phone /u);
    // #1546: changed from "... and --project=fidelity": the screens left for screens_chromium.
    expect(scripts["rig:chromium"]).not.toMatch(/--project=fidelity\b/u);
    expect(scripts["rig:chromium:quarantine"]).not.toMatch(/--project=fidelity\b/u);
    expect(scripts["rig:chromium"]).not.toMatch(/pocket-measure/u);
    expect(scripts["rig:webkit"]).toMatch(/--project=rig-webkit-desktop --project=rig-webkit-phone/u);
    expect(scripts["fidelity:webkit"]).toMatch(/--project=pocket-webkit/u);
    expect(scripts["pocket-measure"]).toMatch(/--project=pocket-measure/u);
    // No job but pocket_measure runs the measurement.
    for (const [name] of jobs) {
      // The filer only reads pocket_measure's log (D-SEC2).
      if (name === "pocket_measure" || name === "pocket_measure_filing") continue;
      expect(commandsOf(name), name).not.toMatch(/pocket-measure/u);
    }
  });

  /*
   * #1616 item 3 (owner, 2026-11-01): the full tap-floor measurement is its
   * own job, nightly only, and nowhere else. A miss is a Low: the job files
   * the screens itself and ends as an allowed warning (exit 3). Any other
   * failure -- install, server, runner, a log that names no screen -- fails
   * the job for real, so nightly_report files it with the night.
   */
  it("measures the tap floor in its own nightly-only job (#1616)", () => {
    const block = allBlocks.get("pocket_measure");
    expect(block, "pocket_measure is not defined").toBeDefined();
    expect(block).toMatch(/^ {2}tags: \[light\]$/mu);
    expect(block).toMatch(/^ {4}name: \$PLAYWRIGHT_IMAGE$/mu);
    expect(block).toMatch(/^ {2}needs: \*needs_gated_with_fast_artifacts$/mu);
    expect(block).toMatch(/\n {2}allow_failure:\n {4}exit_codes:\n {6}- 3\n/u);
    expect(block).not.toMatch(/allow_failure: true/u);
    expect(commandsOf("pocket_measure")).toMatch(/pnpm --filter orbit-web pocket-measure\b/u);
    // It stops on an idle or yielding night like the others, and never stands
    // on an earlier run: no other job measures, so no evidence could cover it.
    expect(commandsOf("pocket_measure")).toMatch(/orbit_lane_admits pocket_measure \|\| exit 0/u);
    expect(commandsOf("pocket_measure")).not.toMatch(/reuse_gate|reuse-gate|reuse_evidence|reuse-evidence/u);
    expect(jobVerdict("pocket_measure", events.nightly)).toBe("run");
    for (const [event, environment] of Object.entries({
      ...events,
      hotfixPush: { CI_PIPELINE_SOURCE: "push", CI_COMMIT_BRANCH: "hotfix/x" },
      mainMergeRequest: { CI_PIPELINE_SOURCE: "merge_request_event", CI_MERGE_REQUEST_TARGET_BRANCH_NAME: "main" },
      byHand: { CI_PIPELINE_SOURCE: "web", CI_COMMIT_BRANCH: "dev" },
      labelled: { ...events.devMergeRequest, CI_MERGE_REQUEST_LABELS: "ci: acceptance" },
    })) {
      if (event === "nightly") continue;
      expect(jobVerdict("pocket_measure", environment), event).toBe("never");
    }
  });

  /*
   * #2168: pocket_measure is two `parallel:` chunks. Run, not read: the chunk's
   * steps with a stub `pnpm` (and `npm`), the variables GitLab sets for a chunk
   * and a job address. `installFails` makes `pnpm install` fail.
   */
  function runChunk({ main = 0, quarantine = 0, index = 1, total = 2, installFails = false } = {}) {
    const directory = realpathSync(mkdtempSync(join(tmpdir(), "orbit-pocket-chunk-")));
    try {
      stubBin(directory, {
        npm: "#!/bin/sh\nexit 0\n",
        pnpm: `#!/bin/sh
echo "$*" >> calls.log
case "$*" in
  *install*) exit ${installFails ? 1 : 0} ;;
  *pocket-measure:quarantine*) echo "quarantine output"; exit ${quarantine} ;;
  *pocket-measure*) echo "  1) [pocket-measure] › x.spec.js:1:1 › a › /inbox · empty meets the pocket floors"; echo "main output"; exit ${main} ;;
esac
exit 0
`,
      });
      writeFileSync(join(directory, "package.json"), JSON.stringify({ packageManager: "pnpm@0.0.0" }));
      const items = scriptItems("pocket_measure").filter((item) => /\bpnpm\b|\bnpm\b/u.test(item));
      expect(items.join("\n"), "the chunk's steps are found").toMatch(/pocket-measure/u);
      const result = spawnSync("bash", ["-e", "-c", `${items.join("\n")}\nexit 0`], {
        cwd: directory,
        encoding: "utf8",
        timeout: 30_000,
        env: {
          PATH: `${join(directory, "bin")}:${process.env.PATH}`,
          CI_NODE_INDEX: String(index),
          CI_NODE_TOTAL: String(total),
          CI_JOB_URL: `https://gitlab.example.test/ai/orbit/-/jobs/${900 + index}`,
        },
      });
      expect(result.error, result.stderr).toBeUndefined();
      const read = (name) => (existsSync(join(directory, name)) ? readFileSync(join(directory, name), "utf8") : null);
      const slug = `${index}-of-${total}`;
      return {
        status: result.status,
        stdout: result.stdout,
        jobUrl: `https://gitlab.example.test/ai/orbit/-/jobs/${900 + index}`,
        files: readdirSync(directory).filter((name) => /^pocket-measure/u.test(name)).sort(),
        marker: read(`pocket-measure-${slug}.missed`),
        calls: (read("calls.log") ?? "").trim().split("\n").filter(Boolean),
        mainLog: read(`pocket-measure-${slug}.log`),
        quarantineLog: read(`pocket-measure-quarantine-${slug}.log`),
      };
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }

  it("ends a tap-floor miss as a warning, leaves its own log and a marker holding its job's address, and files nothing itself (#1616 D-SEC2, #2168 points 6, 7)", () => {
    const green = runChunk({ main: 0 });
    expect(green.status).toBe(0);
    expect(green.marker, "a chunk with no miss writes no marker").toBeNull();
    expect(green.files.filter((name) => name.endsWith(".missed")), "no marker file at all").toEqual([]);
    // The log is shown in the job, and handed to the filer.
    expect(green.stdout).toMatch(/\/inbox · empty/u);
    expect(green.mainLog, "the chunk's own log exists").not.toBeNull();
    expect(green.mainLog, "the chunk's own log").toContain("main output");
    const missed = runChunk({ main: 1 });
    expect(missed.status, "a miss is exit 3").toBe(3);
    expect(missed.marker, "the marker is named for the chunk").not.toBeNull();
    expect(missed.marker, "the marker holds its job's address").toContain(missed.jobUrl);
    expect(missed.mainLog, "the chunk's own log exists").not.toBeNull();
    expect(missed.mainLog).toContain("main output");
  });

  it("names every file by the chunk's index and total, so the second chunk's files do not replace the first's (#2168 points 6, 7)", () => {
    for (const [index, total] of [[1, 2], [2, 2]]) {
      const run = runChunk({ main: 1, index, total });
      expect(run.status, `chunk ${index}/${total}`).toBe(3);
      expect(run.files, `chunk ${index}/${total}`).toEqual(
        [`pocket-measure-${index}-of-${total}.log`, `pocket-measure-${index}-of-${total}.missed`, `pocket-measure-quarantine-${index}-of-${total}.log`].sort(),
      );
      expect(run.marker, `chunk ${index}/${total}`).toContain(run.jobUrl);
    }
  });

  it("still fails the chunk for any other failure: a failed install is neither a pass nor a tap-floor miss, and leaves no marker (#2168 point 7)", () => {
    const run = runChunk({ main: 1, installFails: true });
    expect(run.status, "not a pass").not.toBe(0);
    expect(run.status, "not the warning").not.toBe(3);
    expect(run.files.filter((name) => name.endsWith(".missed")), "no marker").toEqual([]);
    expect(run.calls.filter((call) => /pocket-measure/u.test(call)), "no measurement ran").toEqual([]);
  });

  it("also runs the quarantined tests after the main measurement, in their own log, without changing the verdict (#1670 W-F3, #2168 point 6)", () => {
    for (const [main, quarantine, status, missed] of [
      [0, 0, 0, false],
      [0, 1, 0, false],
      [1, 0, 3, true],
      [1, 1, 3, true],
    ]) {
      const label = `main ${main}, quarantine ${quarantine}`;
      const run = runChunk({ main, quarantine });
      expect(run.calls.filter((call) => /pocket-measure/u.test(call)), label).toEqual([
        "--filter orbit-web pocket-measure",
        "--filter orbit-web pocket-measure:quarantine",
      ]);
      expect(run.status, label).toBe(status);
      expect(run.marker !== null, label).toBe(missed);
      expect(run.mainLog, `${label}: the chunk's own main log exists`).not.toBeNull();
      expect(run.quarantineLog, `${label}: the chunk's own quarantine log exists`).not.toBeNull();
      expect(run.quarantineLog, label).toContain("quarantine output");
      expect(run.quarantineLog, label).not.toContain("main output");
      expect(run.mainLog, label).toContain("main output");
      expect(run.mainLog, label).not.toContain("quarantine output");
    }
  });

  // The paths the job declares as artifacts, with the variables a runner expands.
  const artifactPaths = (name, env) => {
    const block = allBlocks.get(name);
    const start = block.search(/^ {2}artifacts:\s*$/mu);
    expect(start, `${name} declares artifacts`).toBeGreaterThan(-1);
    const lines = block.slice(start).split("\n").slice(1);
    const paths = [];
    let inPaths = false;
    for (const line of lines) {
      if (/^ {4}paths:\s*$/u.test(line)) inPaths = true;
      else if (/^ {4}\S/u.test(line)) inPaths = false;
      else if (/^ {2}\S/u.test(line)) break;
      else if (inPaths) {
        const entry = /^ {6}- (\S+)\s*$/u.exec(line);
        if (entry) paths.push(entry[1].replaceAll(/\$\{?CI_NODE_INDEX\}?/gu, env.index).replaceAll(/\$\{?CI_NODE_TOTAL\}?/gu, env.total));
      }
    }
    return paths;
  };
  const globToRegex = (glob) => new RegExp(`^${glob.replaceAll(/[.+^${}()|[\]\\]/gu, "\\$&").replaceAll("*", "[^/]*")}$`, "u");

  it("hands the filer every file a chunk writes, the same chunk's files under no fixed name another chunk would replace (#2168 point 6)", () => {
    const run = runChunk({ main: 1, index: 2, total: 2 });
    expect(run.files.length, "the chunk wrote files").toBeGreaterThan(0);
    const paths = artifactPaths("pocket_measure", { index: "2", total: "2" });
    expect(paths, "declares artifact paths").not.toEqual([]);
    for (const file of run.files) {
      expect(
        paths.some((path) => globToRegex(path).test(file)),
        `${file} is not covered by the artifact paths ${JSON.stringify(paths)}`,
      ).toBe(true);
    }
    for (const fixed of ["pocket-measure.log", "pocket-measure-quarantine.log", "pocket-measure.missed"]) {
      expect(paths, `${fixed} would be replaced by the other chunk's`).not.toContain(fixed);
    }
  });

  it("splits pocket_measure into two `parallel:` chunks with a 20 minute limit, keeping its resource group and interruptible: false (#2168 points 1, 4, 5)", () => {
    const block = allBlocks.get("pocket_measure");
    expect(block.match(/^ {2}parallel: (\S+)\s*(?:#.*)?$/mu)?.[1], "parallel:").toBe("2");
    expect(block).toMatch(/^ {2}timeout: 20m\s*$/mu);
    expect(block).not.toMatch(/^ {2}timeout: 30m/mu);
    expect(block).toMatch(/^ {2}resource_group: rig-slot-chromium$/mu);
    expect(block).toMatch(/^ {2}interruptible: false$/mu);
    expect(block).toMatch(/^ {4}- \*nightly_browsers$/mu);
    // No flag of the job's own shards it, retries it or sets its workers: the config's shard and
    // four workers stand, and the job adds no retry (point 3).
    expect(commandsOf("pocket_measure")).not.toMatch(/--(shard|retries|workers)\b|ORBIT_RIG_WORKERS|PLAYWRIGHT_RETRIES/u);
  });

  it("keeps pocket_measure and its filing job off every other event, with no reuse evidence of the job's own (#2168 point 15)", () => {
    for (const name of ["pocket_measure", "pocket_measure_filing"]) {
      expect(jobVerdict(name, events.nightly), name).not.toBe("never");
      for (const [event, environment] of Object.entries({
        ...events,
        hotfixPush: { CI_PIPELINE_SOURCE: "push", CI_COMMIT_BRANCH: "hotfix/x" },
        mainMergeRequest: { CI_PIPELINE_SOURCE: "merge_request_event", CI_MERGE_REQUEST_TARGET_BRANCH_NAME: "main" },
        byHand: { CI_PIPELINE_SOURCE: "web", CI_COMMIT_BRANCH: "dev" },
      })) {
        if (event === "nightly") continue;
        expect(jobVerdict(name, environment), `${name}: ${event}`).toBe("never");
      }
    }
    expect(JSON.parse(readFileSync(new URL("./ci/job-inputs.json", import.meta.url), "utf8")).jobs.pocket_measure, "no entry in job-inputs.json: no evidence stands in for it").toBeUndefined();
    expect(commandsOf("pocket_measure")).not.toMatch(/reuse_gate|reuse-gate|reuse_evidence|reuse-evidence/u);
  });

  // #2168 (review): a chunk that really failed ends in a failed stage, and a plain rule would then
  // leave the filing job unrun and lose the other chunk's misses.
  it("runs the filing job on the nightly even when a chunk failed (`when: always`), and on no other event (#2168 review)", () => {
    const whenOf = (name, env) => {
      for (const rule of rulesOf(name)) {
        if (rule.if !== undefined && !evaluate(rule.if, env)) continue;
        return rule.when ?? "on_success";
      }
      return undefined;
    };
    expect(whenOf("pocket_measure_filing", events.nightly)).toBe("always");
    expect(whenOf("pocket_measure", events.nightly), "the chunks themselves stop on a failure").toBe("on_success");
    for (const [event, environment] of Object.entries({
      ...events,
      hotfixPush: { CI_PIPELINE_SOURCE: "push", CI_COMMIT_BRANCH: "hotfix/x" },
      mainMergeRequest: { CI_PIPELINE_SOURCE: "merge_request_event", CI_MERGE_REQUEST_TARGET_BRANCH_NAME: "main" },
      byHand: { CI_PIPELINE_SOURCE: "web", CI_COMMIT_BRANCH: "dev" },
    })) {
      if (event === "nightly") continue;
      expect(jobVerdict("pocket_measure_filing", environment), event).toBe("never");
      expect(whenOf("pocket_measure_filing", environment), event).not.toBe("always");
    }
    const block = allBlocks.get("pocket_measure_filing");
    expect(block).toMatch(/- job: pocket_measure\n {6}artifacts: true/u);
    expect(block).toMatch(/- job: classify\n {6}artifacts: true/u);
  });

  it("holds the filing token in the filing job alone, and the filing job installs nothing (#2168 point 12)", () => {
    // The job's lines without comments (the next job's comment sits at the end of this block).
    const measuring = commandsOf("pocket_measure");
    expect(measuring).toMatch(/pnpm install/u); // the thing that must not meet the token is really there
    expect(measuring).not.toMatch(/SIDECAR_ISSUE_TOKEN|ci-issue-token/u);
    expect(measuring).not.toMatch(/^ {2}environment:/mu);
    const filing = allBlocks.get("pocket_measure_filing");
    expect(filing).toMatch(/^ {2}environment:\n {4}name: ci-issue-token\n {4}action: prepare$/mu);
    const commands = commandsOf("pocket_measure_filing");
    expect(commands, "the filing job has a script").toMatch(/nightly-browsers\.mjs/u);
    expect(commands).not.toMatch(/\b(pnpm|npm|npx|yarn|corepack|pip|apt-get|apk)\b/u);
    expect(commands).not.toMatch(/\binstall\b/u);
    expect(filing).toMatch(/^ {4}name: \$NODE_IMAGE$/mu);
    // It still gets every chunk's files.
    expect(filing).toMatch(/needs:\n {4}- job: pocket_measure\n {6}artifacts: true/u);
  });

  it("keeps the quarantine logs as artifacts and no longer says the main run includes the quarantined tests (#1670 W-F3)", () => {
    const paths = artifactPaths("pocket_measure", { index: "1", total: "2" });
    expect(paths.some((path) => globToRegex(path).test("pocket-measure-quarantine-1-of-2.log")), JSON.stringify(paths)).toBe(true);
    const block = allBlocks.get("pocket_measure");
    const comments = block
      .split("\n")
      .filter((line) => /^\s*#/u.test(line))
      .join("\n");
    expect(comments).not.toMatch(/the quarantined ones too|every test/iu);
  });

  it("describes two chunks, not one measuring job, in the comments and documents (#2168 point 16)", () => {
    const start = gitlabCi.search(/^pocket_measure:/mu);
    const comment = gitlabCi.slice(gitlabCi.lastIndexOf("\n\n", start), start);
    expect(comment.trim().length, "the comment above the job is found").toBeGreaterThan(200);
    expect(comment).toMatch(/two chunks|2 chunks|`parallel: 2`/u);
    expect(comment, "the 11 minute on four workers figure of the single job").not.toMatch(/about 11 minutes on four workers/u);
    const filingStart = gitlabCi.search(/^pocket_measure_filing:/mu);
    const filingComment = gitlabCi.slice(gitlabCi.lastIndexOf("\n\n", filingStart), filingStart);
    expect(filingComment, "the filing comment speaks of the chunks' logs").toMatch(/chunks?/u);
    expect(filingComment).not.toMatch(/files from the log\b|`pocket_measure`'s log\b/u);
    const strategy = readFileSync(new URL("../docs/quality-strategy.md", import.meta.url), "utf8");
    expect(strategy, "the 30 minute limit of the single job").not.toMatch(/runs the measurement alone, with a 30-minute limit/u);
    expect(strategy).toMatch(/pocket_measure[^\n]*\n?[^\n]*(two chunks|2 chunks)|(two chunks|2 chunks)[^\n]*pocket_measure/u);
    const testing = readFileSync(new URL("../docs/testing.md", import.meta.url), "utf8");
    const section = testing.slice(testing.indexOf("**Everything, nightly only.**"), testing.indexOf("**Everything, nightly only.**") + 1600);
    expect(section.length, "the testing.md section is found").toBeGreaterThan(500);
    expect(section).toMatch(/two chunks|2 chunks/u);
    expect(section).not.toMatch(/about 500 boxes, about 11\s+minutes\./u);
    const header = readFileSync(new URL("./ci/nightly-browsers.mjs", import.meta.url), "utf8").slice(0, 3000);
    expect(header, "the filer's header").not.toMatch(/from `pocket_measure`'s\s+log,/u);
  });

  it("keeps rig_chromium off merge requests into dev until three measured runs under 10 minutes are recorded (#1412, #1517)", () => {
    for (const environment of [
      events.devMergeRequest,
      { ...events.devMergeRequest, ORBIT_WEB: "true" },
    ]) {
      expect(jobVerdict("rig_chromium", environment)).toBe("never");
    }
    // The rule is written, switched off, with its condition beside it.
    const rules = rulesText("rig_chromium");
    const off = rules.split("\n").filter((line) => /^\s*#/u.test(line)).join("\n");
    expect(off).toMatch(/#\s*- if: .*\$CI_PIPELINE_SOURCE == "merge_request_event".*\$CI_MERGE_REQUEST_TARGET_BRANCH_NAME == "dev"/u);
    expect(off).toMatch(/three/u);
    expect(off).toMatch(/10 minutes/u);
    expect(off).toMatch(/#1517/u);
  });

  it("gates publication on the promotion job list of ADR-0039 section 4", () => {
    const needs = needsOf(allBlocks.get("record_image"));
    // #1763: the four rig and film jobs left the list; screens_chromium stays.
    for (const name of ["screens_chromium", "smoke", "smoke_webkit"]) {
      expect(needs, name).toMatch(new RegExp(`- job: ${name}\\n\\s+optional: true\\n`, "u"));
    }
    expect(needs).toMatch(/- job: smoke_local_only\n/u);
    for (const name of NIGHTLY_ONLY_JOBS) expect(needs, name).not.toMatch(new RegExp(`job: ${name}\\n`, "u"));
    for (const name of RETIRED) expect(needs, name).not.toMatch(new RegExp(`job: ${name}\\n`, "u"));
  });

  // #1546 changed this: "gives rig_webkit and film_webkit 35 minutes each" (#1692).
  // Sharded, no browser job comes near a limit (the worst shard is about 11 minutes).
  it("gives each browser job its sharded timeout, and leaves no one-off skip in any job's rules (#1546, #1692)", () => {
    const timeout = (name) => allBlocks.get(name)?.match(/^ {2}timeout: (\S+)\s*$/mu)?.[1];
    expect(timeout("rig_chromium")).toBe("15m");
    expect(timeout("rig_firefox")).toBe("15m");
    expect(timeout("rig_webkit")).toBe("20m");
    expect(timeout("rig_webkit_phone")).toBe("20m");
    expect(timeout("film_webkit")).toBe("20m");
    expect(timeout("screens_chromium")).toBe("15m");
    for (const [name] of jobs) {
      expect(rulesText(name) ?? "", `${name}: rules still carry owner decision 61`).not.toMatch(/decision 61/u);
    }
    expect(rulesText("rig_webkit")).toBe(rulesText("film_webkit"));
    expect(rulesText("rig_webkit_phone")).toBe(rulesText("rig_webkit"));
  });

  // #1546 changed this from eight (#1692): screens_chromium is the ninth browser job.
  // #2089 changed it from nine: rig_webkit_phone is the tenth.
  // #2165 changed it from ten: the second WebKit smoke job is folded into the first.
  it("counts nine browser jobs in the nightly's and the hotfix gate's comments (#1546, #2089)", () => {
    for (const hidden of [".nightly_browsers", ".not_on_hotfix"]) {
      const start = gitlabCi.indexOf(`${hidden}: &`);
      const text = gitlabCi.slice(gitlabCi.lastIndexOf("\n\n", start), start);
      expect(text, hidden).toMatch(/nine browser jobs/u);
      expect(text, hidden).not.toMatch(/(seven|eight|ten) browser jobs/u);
    }
  });

  it("names the rig jobs in the nightly's and the hotfix gate's job lists", () => {
    for (const hidden of [".nightly_browsers", ".not_on_hotfix"]) {
      const start = gitlabCi.indexOf(`${hidden}: &`);
      const text = gitlabCi.slice(gitlabCi.lastIndexOf("\n\n", start), start);
      for (const name of RIG_JOBS) expect(text, `${hidden}: ${name}`).toContain(`\`${name}\``);
      expect(text, hidden).not.toMatch(/smoke_firefox|fidelity_webkit/u);
    }
  });

  it("marks docs/quality-strategy.md's \"What runs where\" table live", () => {
    const text = readFileSync(new URL("../docs/quality-strategy.md", import.meta.url), "utf8");
    const start = text.indexOf("### What runs where");
    expect(start).toBeGreaterThan(-1);
    const section = text.slice(start, text.indexOf("\n#", start + 4));
    expect(section).not.toMatch(/The target once/u);
    expect(section).toMatch(/[Ll]ive/u);
    for (const name of RIG_JOBS) expect(section, name).toContain(`\`${name}\``);
  });

  /*
   * #1546 (design note 52876, owner decision 97a): the browser jobs are
   * GitLab `parallel:` shards, Playwright's own `--shard` set from CI_NODE_*
   * by web/playwright.config.js. job-inputs.json holds the count the evidence
   * machinery expands to `name 1/N` ... `name N/N`, so the two must agree or
   * evidence would name jobs the pipeline never runs.
   */
  // #2163: the pixel screens are three chunks, each one test at a time, as `parallel: 3`.
  const BROWSER_SHARDED = { rig_chromium: 3, rig_firefox: 2, rig_webkit: 4, rig_webkit_phone: 5, film_webkit: 2, screens_chromium: 3 };
  // #1933 (103a): `fast` was Vitest shards, its blobs going to fast_coverage, not browser_report.
  // #2128: the node chunks replace those shards and chunks use no `parallel:` (see the next test).
  // #2166: `smoke` is two chunks (`parallel: 2`), each with its own stack; its artefact is the Playwright report, not a blob.
  // #2165: `smoke_webkit` is two chunks, one per device, each on its own stack.
  // #1741: `launcher_install_compat` is two chunks too (the two longest installs, then everything else).
  const SHARDED = { ...BROWSER_SHARDED, smoke: 2, smoke_webkit: 2, launcher_install_compat: 2 };
  const inputsJson = () => JSON.parse(readFileSync(new URL("./ci/job-inputs.json", import.meta.url), "utf8"));
  const parallelOf = (name) => allBlocks.get(name).match(/^ {2}parallel: (\S+)\s*(?:#.*)?$/mu)?.[1];

  it("gives each sharded job a `parallel:` count equal to its `shards` in job-inputs.json (#1546)", () => {
    for (const [name, count] of Object.entries(SHARDED)) {
      expect(inputsJson().jobs[name]?.shards, `${name}: shards in job-inputs.json`).toBe(count);
      expect(parallelOf(name), `${name}: parallel:`).toBe(String(count));
    }
  });

  // #1806 split integration into five `parallel:` shards. #2128: the seven integration chunks are
  // that split, as named jobs; no chunk is a `parallel:` job and none has a `shards` count.
  it("splits integration into named chunk jobs, none of them `parallel:` or sharded in job-inputs.json (#1806, #2128)", () => {
    const chunkFile = readFileSync(new URL("../ci/chunks-jobs.yml", import.meta.url), "utf8");
    const chunks = [...chunkFile.matchAll(/^"(test:integration:[^"]+)":/gmu)].map((m) => m[1]);
    expect(chunks).toHaveLength(7);
    expect(chunkFile).not.toMatch(/^\s*parallel:/mu);
    for (const name of chunks) {
      expect(inputsJson().jobs[name]?.shards, `${name}: shards`).toBeUndefined();
    }
    expect(inputsJson().jobs.integration, "the replaced job has no entry").toBeUndefined();
  });

  it("shards no other job by `shards` (#2163: screens_chromium is one of the sharded jobs)", () => {
    for (const [name, declared] of Object.entries(inputsJson().jobs)) {
      if (name in SHARDED) continue;
      expect(declared.shards, `${name}: shards`).toBeUndefined();
    }
  });

  it("splits screens_chromium into three `parallel:` chunks, each one test at a time, with its resource group and 15m limit (#2163 points 1, 2, 5)", () => {
    const block = allBlocks.get("screens_chromium");
    expect(parallelOf("screens_chromium")).toBe("3");
    expect(inputsJson().jobs.screens_chromium.shards).toBe(3);
    expect(block).toMatch(/^ {2}resource_group: rig-slot-chromium$/mu);
    expect(block).toMatch(/^ {2}timeout: 15m\s*$/mu);
    // No rig workers: the fidelity project's own `workers: 1` stands (web-playwright-config.test.mjs).
    expect(block).not.toMatch(/ORBIT_RIG_WORKERS/u);
    // Each chunk runs the project through the same scripts, which Playwright shards from CI_NODE_*.
    expect(commandsOf("screens_chromium")).toMatch(/pnpm --filter orbit-web fidelity$/mu);
    const { scripts } = JSON.parse(readFileSync(new URL("../web/package.json", import.meta.url), "utf8"));
    expect(scripts.fidelity, "the script takes no --shard of its own").not.toMatch(/--shard/u);
  });

  it("no longer says in a comment that the pixel screens cannot be split (#2163 point 13)", () => {
    const comments = (text) =>
      text
        .split("\n")
        .filter((line) => /^\s*#/u.test(line))
        .join("\n");
    const before = (name) => {
      const start = gitlabCi.search(new RegExp(`^${name}:`, "mu"));
      return gitlabCi.slice(gitlabCi.lastIndexOf("\n\n", start), start + allBlocks.get(name).length);
    };
    for (const name of ["screens_chromium", "rig_chromium"]) {
      expect(comments(before(name)), name).not.toMatch(/cannot shard|cannot be split|cannot be sharded|with no `parallel:`/u);
    }
    const strategy = readFileSync(new URL("../docs/quality-strategy.md", import.meta.url), "utf8");
    expect(strategy).not.toMatch(/pixel screens cannot shard/u);
  });

  it("puts the rig's gate, rules, needs and evidence on screens_chromium as on the other rig jobs (#1546)", () => {
    const block = allBlocks.get("screens_chromium");
    expect(block, "screens_chromium is defined").toBeDefined();
    expect(block).toMatch(/^ {2}rules: \*rig_rules$/mu);
    expect(block).toMatch(/^ {2}needs: \*needs_rig$/mu);
    expect(commandsOf("screens_chromium")).toMatch(/orbit_lane_admits screens_chromium \|\| exit 0/u);
    expect(commandsOf("screens_chromium")).toMatch(/^\s+- \*reuse_gate$/mu);
    expect(block, "no Docker").not.toMatch(/^ {2}(extends|services):/mu);
    expect(block).toMatch(/\n {2}allow_failure:\n {4}exit_codes:\n {6}- 3\n/u);
    expect(commandsOf("screens_chromium")).toMatch(/^\s+- \*reuse_evidence$/mu);
    expect(commandsOf("screens_chromium")).toMatch(/- if \[ -f \.quarantine-failed \]; then exit 3; fi/u);
  });

  it("starts screens_chromium on a preview push, unlike the nightly-only rig jobs (#1546, #1763)", () => {
    expect(jobVerdict("screens_chromium", events.previewPush)).toBe("run");
    expect(rulesText("screens_chromium")).not.toBe(rulesText("rig_webkit"));
  });

  it("makes every sharded rig job and screens_chromium resource-peak-aware: the `resource peak` trap, before the browsers run (#1546, b0a12513)", () => {
    for (const name of [...RIG_JOBS, "pocket_measure"]) {
      const commands = commandsOf(name);
      expect(commands, `${name}: the resource peak trap`).toMatch(/^\s+- \*resource_peak$/mu);
      expect(commands.search(/- \*resource_peak/u), `${name}: trap set before any browser run`)
        .toBeLessThan(commands.search(/pnpm --filter orbit-web (rig|fidelity|pocket-measure)\b/u));
    }
    // The anchor is the existing one: it prints the line the design reads back.
    expect(allBlocks.get(".resource_peak")).toMatch(/resource peak: memory=/u);
  });

  it("adds the blob reporter's directory, web/blob-report/, to every shard's and screens_chromium's artifacts (#1546)", () => {
    for (const name of [...Object.keys(BROWSER_SHARDED), "screens_chromium"]) {
      const block = allBlocks.get(name);
      const paths = block.match(/\n {2}artifacts:\n(?:(?: {4,}[^\n]*)?\n)*/u)?.[0] ?? "";
      expect(paths, `${name}: artifacts`).toMatch(/^ {6}- web\/blob-report\/$/mu);
      expect(paths, `${name}: keeps test-results and evidence`).toMatch(/^ {6}- web\/test-results\/$/mu);
      expect(paths, `${name}: keeps evidence`).toMatch(/^ {6}- ci-evidence\/$/mu);
      expect(paths, `${name}: when: always`).toMatch(/^ {4}when: always$/mu);
    }
  });

  describe("browser_report (#1546)", () => {
    const REPORTED = [...Object.keys(BROWSER_SHARDED), "screens_chromium"];

    it("is an acceptance-stage light job with a 5m limit that is no reuse candidate", () => {
      const block = allBlocks.get("browser_report");
      expect(block, "browser_report is defined").toBeDefined();
      expect(block).toMatch(/^ {2}stage: acceptance$/mu);
      expect(block).toMatch(/^ {2}tags: \[light\]$/mu);
      expect(block).toMatch(/^ {2}timeout: 5m\s*$/mu);
      expect(inputsJson().jobs.browser_report).toBeUndefined();
      expect(commandsOf("browser_report")).not.toMatch(/reuse_gate|reuse-gate|reuse_evidence|reuse-evidence/u);
    });

    it("needs every rig-lane job for its artifacts", () => {
      const needs = jobNeeds("browser_report");
      for (const name of REPORTED) {
        expect(needs.find((need) => need.job === name), `needs ${name}`).toMatchObject({ artifacts: true });
      }
    });

    it("always runs, and is always allowed to fail", () => {
      const block = allBlocks.get("browser_report");
      expect(block).toMatch(/^ {2}when: always$/mu);
      expect(block).toMatch(/^ {2}allow_failure: true$/mu);
    });

    it("merges the blobs into one html and junit report, and publishes the junit for the Tests tab", () => {
      const block = allBlocks.get("browser_report");
      expect(commandsOf("browser_report")).toMatch(/playwright merge-reports\b.*--reporter[= ]html,junit|merge-reports.*html,junit/u);
      expect(commandsOf("browser_report")).toMatch(/web\/blob-report|blob-report/u);
      expect(block).toMatch(/\n {4}reports:\n {6}junit: \S*\.xml\n/u);
    });

    it("is needed by nothing", () => {
      const needing = gitlabCi
        .split("\n")
        .filter((line) => !/^\s*#/u.test(line))
        .filter((line) => /job: browser_report\b/u.test(line));
      expect(needing).toEqual([]);
      expect(allBlocks.get("browser_report"), "defined, so the check above means something").toBeDefined();
    });
  });
});

/*
 * #1665 (part of #1647, design note 50439 "Job graph"): the upgrade matrix is
 * wired into the promotion pipeline. `classify` fetches the tags and appends
 * the matrix keys to its dotenv artefact; `upgrade_cell` is one job per
 * SLOT x SHAPE; `upgrade_cell_launcher` is the one job for #1647f. Both run on
 * the merge request into `preview` and on pushes to `hotfix/*`, nowhere else.
 */
describe("upgrade matrix wiring (#1665)", () => {
  // #2113 (owner 89a): upgrade_cell_two_hop is upgrade_cell's latest-3 slot as a job of its own (12m timeout).
  const UPGRADE_JOBS = ["upgrade_cell", "upgrade_cell_two_hop", "upgrade_cell_launcher"];
  const MATRIX_JOBS = ["upgrade_cell", "upgrade_cell_two_hop"];
  const TIMEOUTS = { upgrade_cell: "8m", upgrade_cell_two_hop: "12m", upgrade_cell_rollback: "8m" };
  // The rollback cell (#2020, L-F1) runs on upgrade_cell's rules, so the rule tests cover it too; the
  // lane-gate and matrix tests above and below keep to UPGRADE_JOBS.
  const CELL_JOBS = [...UPGRADE_JOBS, "upgrade_cell_rollback"];
  const DEV_MR_JOBS = ["upgrade_cell", "upgrade_cell_two_hop", "upgrade_cell_rollback"];
  const SHAPES = ["plain", "mail", "secrets-file", "oidc", "all-keys"];

  const blockOf = (name) => {
    const block = allBlocks.get(name);
    expect(block, `${name} is not defined in .gitlab-ci.yml`).toBeDefined();
    return block;
  };
  const withoutComments = (text) =>
    text
      .split("\n")
      .filter((line) => !/^\s*#/u.test(line))
      .join("\n");
  // One key's value inside the job's `parallel: matrix:` entry, flow list
  // (`[a, b]`) or block list (`- a`).
  const matrixValues = (block, key) => {
    const text = withoutComments(block);
    const flow = text.match(new RegExp(`^\\s+(?:- )?${key}: \\[([^\\]]*)\\]\\s*$`, "mu"));
    if (flow) return flow[1].split(",").map((item) => item.trim().replace(/^["']|["']$/gu, ""));
    const listed = text.match(new RegExp(`^(\\s+)(?:- )?${key}:\\s*\\n((?:\\1 +- .*\\n?)+)`, "mu"));
    expect(listed, `no ${key} list in the matrix`).not.toBeNull();
    return [...listed[2].matchAll(/- (.*)$/gmu)].map((item) => item[1].trim().replace(/^["']|["']$/gu, ""));
  };
  const needsJobs = (block) => [...needsOf(block).matchAll(/- job: (\S+)/gu)].map((match) => match[1]);

  const allEvents = {
    ...events,
    hotfixPush: { CI_PIPELINE_SOURCE: "push", CI_COMMIT_BRANCH: "hotfix/1.2" },
    hotfixMergeRequest: {
      CI_PIPELINE_SOURCE: "merge_request_event",
      CI_MERGE_REQUEST_TARGET_BRANCH_NAME: "hotfix/1.2",
      CI_MERGE_REQUEST_SOURCE_BRANCH_NAME: "fix/y",
    },
    mainMergeRequest: { CI_PIPELINE_SOURCE: "merge_request_event", CI_MERGE_REQUEST_TARGET_BRANCH_NAME: "main" },
    byHand: { CI_PIPELINE_SOURCE: "web", CI_COMMIT_BRANCH: "dev" },
    labelledDevMergeRequest: { ...events.devMergeRequest, CI_MERGE_REQUEST_LABELS: "ci: acceptance" },
    scheduleOnMain: { CI_PIPELINE_SOURCE: "schedule", CI_COMMIT_BRANCH: "main" },
  };
  // Owner answer 59a (supersedes 43a, which ran the cells on the preview push): the merge
  // request into preview, and pushes to hotfix/*. Nothing else.
  // #1752 (owner 126a): and the merge request into dev. The `changes:` filter is GitLab's, not evaluated here.
  const RUNS_ON = ["promotionMergeRequest", "hotfixPush", "devMergeRequest", "labelledDevMergeRequest"];

  it.each(CELL_JOBS)("%s exists, in the acceptance stage", (name) => {
    expect(blockOf(name)).toMatch(/^ {2}stage: acceptance$/mu);
  });

  it.each(MATRIX_JOBS)("gives %s the settings #1665 lists, with its own timeout (#2113, owner 89a)", (name) => {
    const block = blockOf(name);
    expect(block).toMatch(/^ {2}extends: \.privileged_runner$|^ {2}extends:\n {4}- \.privileged_runner$/mu);
    expect(block).toMatch(/^ {2}image: \$ORBIT_ACCEPTANCE_IMAGE$|^ {2}image:\n {4}name: \$ORBIT_ACCEPTANCE_IMAGE$/mu);
    expect(block).not.toMatch(/^ {2}resource_group:/mu);
    expect(block).toMatch(new RegExp(`^ {2}timeout: ${TIMEOUTS[name]}$`, "mu"));
    // interruptible: true comes from `default:`; job-inputs.test.mjs keeps that the only place it is written.
    expect(block).not.toMatch(/^ {2}interruptible:/mu);
    expect(block).toMatch(/^ {2}allow_failure: false$/mu);
  });

  it.each(["upgrade_cell_rollback"])("keeps %s at its 8m timeout (#2113, owner 89a)", (name) => {
    expect(blockOf(name)).toMatch(/^ {2}timeout: 8m$/mu);
  });

  it("gives upgrade_cell_launcher its own 25m timeout (#1666 note 52634)", () => {
    expect(blockOf("upgrade_cell_launcher")).toMatch(/^ {2}timeout: 25m$/mu);
  });

  it.each(MATRIX_JOBS)("%s starts the in-job Docker daemon and tears it down, as every *docker_in_job job does (#823)", (name) => {
    blockOf(name);
    const items = scriptItems(name);
    expect(items).toContain("*reach_helpers");
    expect(items).toContain("*docker_in_job");
    expect(items.indexOf("*reach_helpers")).toBeLessThan(items.indexOf("*docker_in_job"));
    const after = blockOf(name).match(/\n {2}after_script:\n((?: {4}.*\n?)+)/u);
    expect(after, "after_script is missing").not.toBeNull();
    expect([...after[1].matchAll(/^ {4}- (.*)$/gmu)].map((match) => match[1].trim()).at(-1)).toBe("*docker_in_job_teardown");
  });

  it.each(MATRIX_JOBS)("%s runs scripts/ci/upgrade-cell.sh", (name) => {
    expect(withoutComments(blockOf(name))).toMatch(/scripts\/ci\/upgrade-cell\.sh/u);
  });

  it.each(CELL_JOBS)("%s needs classify (with its artefacts) and build_image or build_image_release", (name) => {
    const needs = needsJobs(blockOf(name));
    expect(needs).toContain("classify");
    expect(needs).toContain("build_image");
    // #2063: a push to preview or hotfix/* has build_image_release instead; both are optional.
    expect(needs).toContain("build_image_release");
    expect(/- job: classify\n\s+artifacts: true\n/u.test(needsOf(blockOf(name)))).toBe(true);
    expect(/- job: build_image\n\s+artifacts: true\n\s+optional: true\n/u.test(needsOf(blockOf(name)))).toBe(true);
    expect(/- job: build_image_release\n\s+artifacts: true\n\s+optional: true\n/u.test(needsOf(blockOf(name)))).toBe(true);
  });

  it.each(MATRIX_JOBS)("keeps upgrade-cells/ always, and the JUnit report, as %s artefacts", (name) => {
    const section = blockOf(name).match(/\n {2}artifacts:\n((?: {4}.*\n|[ \t]*\n)+)/u);
    expect(section, "artifacts: is missing").not.toBeNull();
    const text = withoutComments(section[1]);
    expect(text).toMatch(/^ {4}when: always$/mu);
    expect(text).toMatch(/^ {6}- upgrade-cells\/$/mu);
    expect(text).toMatch(/^ {4}reports:\n {6}junit: \S*upgrade-cells\//mu);
  });

  it.each(MATRIX_JOBS)("runs %s over SLOT x SHAPE in one matrix entry", (name) => {
    const text = withoutComments(blockOf(name));
    expect(text).toMatch(/^ {2}parallel:\n {4}matrix:\n/mu);
    expect(text.match(/^\s+- SLOT:/gmu), "one matrix entry").toHaveLength(1);
  });

  // The one place in CI that repeats UPGRADE_FROM_COUNT.
  // #2113 (owner 89a): latest-3 updates in two hops and needs 12m; GitLab sets timeout per job, so it is a job of its own.
  it("splits the matrix SLOT: upgrade_cell [latest-1, latest-2], upgrade_cell_two_hop [latest-3], each of latest-1 .. latest-UPGRADE_FROM_COUNT in exactly one", () => {
    const expected = Array.from({ length: UPGRADE_FROM_COUNT }, (_, index) => `latest-${index + 1}`);
    const first = matrixValues(blockOf("upgrade_cell"), "SLOT");
    const second = matrixValues(blockOf("upgrade_cell_two_hop"), "SLOT");
    expect(first).toEqual(["latest-1", "latest-2"]);
    expect(second).toEqual(["latest-3"]);
    expect([...first, ...second].sort()).toEqual(expected);
  });

  it("gives upgrade_cell_two_hop the rules, needs, variables and script of upgrade_cell, but the lane name (#2113)", () => {
    const one = blockOf("upgrade_cell");
    const two = blockOf("upgrade_cell_two_hop");
    expect(rulesOf("upgrade_cell_two_hop")).toEqual(rulesOf("upgrade_cell"));
    const section = (block, key) => withoutComments(block).match(new RegExp(`\\n {2}${key}:\\n((?: {4}.*\\n?)+)`, "u"))?.[1];
    // needsOf returns the whole block when needs is written inline, so compare the section itself.
    expect(section(two, "needs"), "needs").toBeDefined();
    expect(section(two, "needs")).toBe(section(one, "needs"));
    expect(section(two, "variables"), "variables").toBeDefined();
    expect(section(two, "variables")).toBe(section(one, "variables"));
    expect(scriptItems("upgrade_cell_two_hop").map((item) => item.replace("upgrade_cell_two_hop", "upgrade_cell"))).toEqual(scriptItems("upgrade_cell"));
  });

  it("lists the five shapes as the matrix SHAPE, each with a shape file", () => {
    const listed = matrixValues(blockOf("upgrade_cell"), "SHAPE");
    expect([...listed].sort()).toEqual([...SHAPES].sort());
    expect(matrixValues(blockOf("upgrade_cell_two_hop"), "SHAPE")).toEqual(listed);
    const directory = new URL("./ci/upgrade-shapes/", import.meta.url);
    const files = readdirSync(directory).filter((file) => file.endsWith(".sh") && file !== "lib.sh");
    expect(files.map((file) => file.replace(/\.sh$/u, "")).sort()).toEqual([...listed].sort());
  });

  /*
   * #2113 (Done-when 3): the rollback cell also runs for latest-3, in the same
   * job as a second matrix value; the script skips it unless latest-3's
   * release is blocked (upgrade-versions.mjs --is-blocked), as upgrade_cell
   * decides its two hops. latest-1 stays the first value, with shape rollback.
   */
  it("runs upgrade_cell_rollback over SLOT latest-1 and latest-3, shape rollback, in one matrix entry (#2113)", () => {
    const block = blockOf("upgrade_cell_rollback");
    const text = withoutComments(block);
    expect(text).toMatch(/^ {2}parallel:\n {4}matrix:\n/mu);
    expect(text.match(/^\s+- SLOT:/gmu), "one matrix entry").toHaveLength(1);
    expect(matrixValues(block, "SLOT")).toEqual(["latest-1", "latest-3"]);
    expect(text).toMatch(/^\s+SHAPE: \[?rollback\]?$/mu);
    expect(text, "SLOT comes from the matrix, not a fixed variable").not.toMatch(/^ {4}SLOT: latest-1$/mu);
    expect(text).toMatch(/scripts\/ci\/upgrade-cell-rollback\.sh/u);
  });

  it.each(MATRIX_JOBS)("runs the upgrade cells in parallel: %s has no resource_group (#1751, replaces owner 39a)", (name) => {
    expect(blockOf(name)).not.toMatch(/^ {2}resource_group:/mu);
  });

  it("leaves upgrade_cell_launcher without a resource_group, as before (#1751)", () => {
    expect(blockOf("upgrade_cell_launcher")).not.toMatch(/^ {2}resource_group:/mu);
  });

  it.each(CELL_JOBS)("starts %s on the merge request into preview and on a hotfix push, and on no other event, except upgrade_cell, upgrade_cell_two_hop and upgrade_cell_rollback on dev merge requests (59a, 126a, #1752)", (name) => {
    blockOf(name);
    const runsOn = DEV_MR_JOBS.includes(name) ? RUNS_ON : RUNS_ON.filter((event) => !/^(labelled)?devMergeRequest$/iu.test(event));
    for (const [event, environment] of Object.entries(allEvents)) {
      expect(jobVerdict(name, environment), `${name} on ${event}`).toBe(runsOn.includes(event) ? "run" : "never");
    }
  });

  it("runs scripts/ci/upgrade-cell-launcher.sh in upgrade_cell_launcher, not a stub (#1666)", () => {
    const text = withoutComments(blockOf("upgrade_cell_launcher"));
    expect(text).toMatch(/scripts\/ci\/upgrade-cell-launcher\.sh/u);
    expect(text).not.toMatch(/blocked on ai\/orbit-launcher#331/u);
    expect(needsJobs(blockOf("upgrade_cell_launcher"))).toContain("build_launcher");
  });

  it("starts the in-job daemon in upgrade_cell_launcher, after the helpers (#1666)", () => {
    const items = scriptItems("upgrade_cell_launcher");
    expect(items).toContain("*docker_in_job");
    expect(items.indexOf("*reach_helpers")).toBeLessThan(items.indexOf("*docker_in_job"));
  });

  it("keeps upgrade-cells/ always, and the JUnit report, as upgrade_cell_launcher artefacts (#1666)", () => {
    const section = blockOf("upgrade_cell_launcher").match(/\n {2}artifacts:\n((?: {4}.*\n|[ \t]*\n)+)/u);
    expect(section, "artifacts: is missing").not.toBeNull();
    const text = withoutComments(section[1]);
    expect(text).toMatch(/^ {4}when: always$/mu);
    expect(text).toMatch(/^ {6}- upgrade-cells\/$/mu);
    expect(text).toMatch(/^ {4}reports:\n {6}junit: \S*upgrade-cells\//mu);
  });

  // The seven pipeline kinds the spec names, spelled out so a new event in allEvents cannot hide a gap.
  it.each(CELL_JOBS)("%s: the verdict on each of the seven pipeline kinds (59a, 126a)", (name) => {
    const expected = {
      "a merge request into preview": [allEvents.promotionMergeRequest, "run"],
      "a push to hotfix/*": [allEvents.hotfixPush, "run"],
      "a push to preview": [allEvents.previewPush, "never"],
      "a push to main": [allEvents.mainPush, "never"],
      "a schedule": [allEvents.nightly, "never"],
      "a merge request into dev": [allEvents.devMergeRequest, DEV_MR_JOBS.includes(name) ? "run" : "never"],
      "a merge request into hotfix/*": [allEvents.hotfixMergeRequest, "never"],
    };
    for (const [kind, [environment, verdict]] of Object.entries(expected)) {
      expect(jobVerdict(name, environment), `${name} on ${kind}`).toBe(verdict);
    }
    // Any merge request into preview, whatever its source branch.
    const fromFeature = { ...allEvents.promotionMergeRequest, CI_MERGE_REQUEST_SOURCE_BRANCH_NAME: "feature/z" };
    expect(jobVerdict(name, fromFeature), `${name} on a merge request into preview from a feature branch`).toBe("run");
  });

  it("gives upgrade_cell_launcher the rules of upgrade_cell without the dev merge request rule (#1752)", () => {
    blockOf("upgrade_cell_launcher");
    blockOf("upgrade_cell");
    const withoutDev = rulesOf("upgrade_cell").filter((rule) => !/== "dev"/u.test(rule.if ?? ""));
    expect(rulesOf("upgrade_cell_launcher")).toEqual(withoutDev);
  });

  it("names both jobs in the lane gate, guarded by their own names", () => {
    const guarded = guardedJobs();
    for (const name of UPGRADE_JOBS) {
      const found = guarded.find((job) => job.name === name);
      expect(found, `${name} does not call orbit_lane_admits`).toBeDefined();
      expect(found.lane).toBe(name);
    }
    // Narrow lanes skip them (the lane lists name neither); the full lane admits them by wildcard.
    const named = admissions().map(([, job]) => job);
    for (const name of UPGRADE_JOBS) expect(named, name).not.toContain(name);
  });

  describe("skip guard (#1665, 60a)", () => {
    const admitsIndex = (items, name) => items.findIndex((item) => new RegExp(`^orbit_lane_admits ${name}( |$)`, "u").test(item.trim()));
    const guardIndex = (items) => items.findIndex((item) => /UPGRADE_CELLS\b/u.test(item) && /upgrade-cell SKIP/u.test(item));
    const SKIP_REASON = (since) => `reason="nothing update-relevant changed since ${since} (#1665)"`;

    // The items between the lane gate and the point that must come after the guard (inclusive of the guard,
    // exclusive of that point), then a marker that only prints if nothing exited. Run in one shell, as GitLab does.
    const runGuard = (name, stop, environment) => {
      const items = scriptItems(name);
      const from = admitsIndex(items, name);
      const to = stop(items);
      expect(from, `${name} does not call orbit_lane_admits`).toBeGreaterThan(-1);
      expect(to, `${name}: the point the guard must precede is missing`).toBeGreaterThan(from);
      const directory = realpathSync(mkdtempSync(join(tmpdir(), "orbit-skip-guard-")));
      try {
        stubBin(directory);
        const marker = "GUARD-FELL-THROUGH";
        const result = runItems([...items.slice(from + 1, to), `echo ${marker}`], jobEnvironment(directory, environment), directory);
        return { result, ranCell: result.stdout.includes(marker), out: result.stdout };
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    };
    // upgrade_cell: the guard must precede the daemon. upgrade_cell_launcher has no daemon: it must precede the cell body.
    const CELLS = {
      upgrade_cell: { stop: (items) => items.indexOf("*docker_in_job"), shape: "oidc", slot: "latest-2", version: "v0.3.5" },
      upgrade_cell_two_hop: { stop: (items) => items.indexOf("*docker_in_job"), shape: "oidc", slot: "latest-3", version: "v0.3.8" },
      upgrade_cell_launcher: {
        stop: (items) => items.indexOf("*docker_in_job"),
        shape: "launcher",
        slot: undefined,
        version: "-",
      },
      upgrade_cell_rollback: { stop: (items) => items.indexOf("*docker_in_job"), shape: "rollback", slot: "latest-1", version: "v0.3.4" },
    };

    it.each(CELL_JOBS)("%s: the guard follows orbit_lane_admits and precedes the Docker daemon", (name) => {
      const items = scriptItems(name);
      const admits = admitsIndex(items, name);
      const guard = guardIndex(items);
      expect(admits, `${name} does not call orbit_lane_admits`).toBeGreaterThan(-1);
      expect(guard, `${name} has no UPGRADE_CELLS skip guard`).toBeGreaterThan(-1);
      expect(guard).toBeGreaterThan(admits);
      const docker = items.findIndex((item) => item === "*docker_in_job" || /\bdockerd\b/u.test(item));
      if (docker !== -1) expect(guard).toBeLessThan(docker);
      expect(guard, "the guard comes before the cell itself").toBeLessThan(CELLS[name].stop(items));
    });

    it.each(UPGRADE_JOBS)("%s: UPGRADE_CELLS=skip prints the SKIP line and ends the job green", (name) => {
      const cell = CELLS[name];
      const environment = {
        UPGRADE_CELLS: "skip",
        UPGRADE_CELLS_SINCE: "9f8e7d6c",
        SHAPE: name === "upgrade_cell_launcher" ? "" : cell.shape,
        ...(cell.slot ? { SLOT: cell.slot, [`ORBIT_UPGRADE_SLOT_${cell.slot.toUpperCase().replace("-", "_")}`]: cell.version } : {}),
      };
      const { result, ranCell, out } = runGuard(name, cell.stop, environment);
      expect(result.status, result.stderr).toBe(0);
      expect(ranCell, "the job went on past the guard").toBe(false);
      expect(out).toContain(`upgrade-cell SKIP version=${cell.version} shape=${cell.shape} ${SKIP_REASON("9f8e7d6c")}`);
    });

    it("upgrade_cell_rollback: UPGRADE_CELLS=skip prints the SKIP line with shape=rollback and ends the job green (#2020)", () => {
      const cell = CELLS.upgrade_cell_rollback;
      const { result, ranCell, out } = runGuard("upgrade_cell_rollback", cell.stop, {
        UPGRADE_CELLS: "skip",
        UPGRADE_CELLS_SINCE: "9f8e7d6c",
        SLOT: cell.slot,
        SHAPE: cell.shape,
        ORBIT_UPGRADE_SLOT_LATEST_1: cell.version,
      });
      expect(result.status, result.stderr).toBe(0);
      expect(ranCell, "the job went on past the guard").toBe(false);
      expect(out).toContain(`upgrade-cell SKIP version=${cell.version} shape=rollback ${SKIP_REASON("9f8e7d6c")}`);
    });

    // #2113 (Done-when 3): the latest-3 rollback cell skips with its own slot's release.
    it("upgrade_cell_rollback: UPGRADE_CELLS=skip on SLOT=latest-3 names latest-3's release, not latest-1's (#2113)", () => {
      const cell = CELLS.upgrade_cell_rollback;
      const { result, ranCell, out } = runGuard("upgrade_cell_rollback", cell.stop, {
        UPGRADE_CELLS: "skip",
        UPGRADE_CELLS_SINCE: "9f8e7d6c",
        SLOT: "latest-3",
        SHAPE: "rollback",
        ORBIT_UPGRADE_SLOT_LATEST_1: "v0.3.10",
        ORBIT_UPGRADE_SLOT_LATEST_3: "v0.3.8",
      });
      expect(result.status, result.stderr).toBe(0);
      expect(ranCell, "the job went on past the guard").toBe(false);
      expect(out).toContain(`upgrade-cell SKIP version=v0.3.8 shape=rollback ${SKIP_REASON("9f8e7d6c")}`);
    });

    it("upgrade_cell: a slot with no tag prints version=-", () => {
      const { result, ranCell, out } = runGuard("upgrade_cell", CELLS.upgrade_cell.stop, {
        UPGRADE_CELLS: "skip",
        UPGRADE_CELLS_SINCE: "abc123",
        SLOT: "latest-3",
        SHAPE: "mail",
      });
      expect(result.status, result.stderr).toBe(0);
      expect(ranCell).toBe(false);
      expect(out).toContain(`upgrade-cell SKIP version=- shape=mail ${SKIP_REASON("abc123")}`);
    });

    it("upgrade_cell: with no SHAPE the line says shape=plain", () => {
      const { result, out } = runGuard("upgrade_cell", CELLS.upgrade_cell.stop, {
        UPGRADE_CELLS: "skip",
        UPGRADE_CELLS_SINCE: "abc123",
        SLOT: "latest-1",
        ORBIT_UPGRADE_SLOT_LATEST_1: "v0.3.4",
      });
      expect(result.status, result.stderr).toBe(0);
      expect(out).toContain(`upgrade-cell SKIP version=v0.3.4 shape=plain ${SKIP_REASON("abc123")}`);
    });

    const NOT_SKIP = { "unset": undefined, "empty": "", run: "run", SKIP: "SKIP", Skip: "Skip", "skip with a space": "skip ", skipped: "skipped", "true": "true", "0": "0" };
    it.each(CELL_JOBS)("%s: any value but exactly 'skip' runs the cell", (name) => {
      for (const [label, value] of Object.entries(NOT_SKIP)) {
        const environment = { UPGRADE_CELLS_SINCE: "abc123", SLOT: "latest-1", SHAPE: "plain", ORBIT_UPGRADE_SLOT_LATEST_1: "v0.3.6" };
        if (value !== undefined) environment.UPGRADE_CELLS = value;
        const { result, ranCell, out } = runGuard(name, CELLS[name].stop, environment);
        expect(result.status, `${name} with UPGRADE_CELLS ${label}: ${result.stderr}`).toBe(0);
        expect(ranCell, `${name} with UPGRADE_CELLS ${label} must run the cell`).toBe(true);
        expect(out, `${name} with UPGRADE_CELLS ${label}`).not.toMatch(/upgrade-cell SKIP[^\n]*#1665/u);
      }
    });
  });

  describe("classify", () => {
    it("fetches the tags and appends the upgrade-versions output to classify.env, in that order", () => {
      const script = withoutComments(blockOf("classify"));
      const fetch = script.search(/git fetch\b[^\n]*--tags\b/u);
      const append = script.search(/node scripts\/ci\/upgrade-versions\.mjs >> classify\.env/u);
      expect(fetch, "classify does not run git fetch --tags").toBeGreaterThan(-1);
      expect(append, "classify does not append upgrade-versions.mjs output to classify.env").toBeGreaterThan(-1);
      expect(fetch).toBeLessThan(append);
      // After classify.env exists: the lane line is the last of its base keys.
      expect(script.indexOf("printf 'ORBIT_LANE=%s\\n' \"$lane\" >> classify.env")).toBeLessThan(append);
    });

    // 59a/60a gate. Run, not read, for the shell decisions; text for the artefact list.
    const GATE_ARGS = "scripts/ci/upgrade-cells-gate.mjs .orbit-upgrade/gate.env";
    const gateItems = () => scriptItems("classify").filter((item) => /upgrade-cells-gate\.mjs/u.test(item));

    // node stub: logs its arguments; `upgrade-cells-gate.mjs` does what GATE_MODE says; anything else prints nothing.
    const NODE_GATE_STUB = [
      "#!/bin/sh",
      'printf "%s\\n" "node $*" >> "$STUB_GIT_LOG"',
      'case "$1" in',
      "  scripts/ci/upgrade-cells-gate.mjs)",
      '    case "$GATE_MODE" in',
      '      skip) mkdir -p "$(dirname "$2")"; printf "UPGRADE_CELLS=skip\\nUPGRADE_CELLS_SINCE=feedface\\n" > "$2" ;;',
      '      run) mkdir -p "$(dirname "$2")"; printf "UPGRADE_CELLS=run\\n" > "$2" ;;',
      '      skip-then-fail) mkdir -p "$(dirname "$2")"; printf "UPGRADE_CELLS=skip\\nUPGRADE_CELLS_SINCE=feedface\\n" > "$2"; exit 1 ;;',
      "      fail) exit 1 ;;",
      "      nothing) exit 0 ;;",
      "    esac ;;",
      "esac",
      "exit 0",
      "",
    ].join("\n");

    const runGate = (mode) => {
      const step = gateItems();
      expect(step, "classify has no step that runs upgrade-cells-gate.mjs").toHaveLength(1);
      const directory = realpathSync(mkdtempSync(join(tmpdir(), "orbit-classify-gate-")));
      try {
        stubBin(directory, { node: NODE_GATE_STUB });
        writeFileSync(join(directory, "classify.env"), "ORBIT_LANE=full\n", "utf8");
        const result = runItems(step, jobEnvironment(directory, { GATE_MODE: mode }), directory);
        const calls = readFileSync(join(directory, "git.log"), "utf8").split("\n").filter(Boolean);
        return { result, calls, env: readFileSync(join(directory, "classify.env"), "utf8") };
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    };

    it("runs the gate with .orbit-upgrade/gate.env after the upgrade-versions step", () => {
      const items = scriptItems("classify");
      const versions = items.findIndex((item) => /upgrade-versions\.mjs/u.test(item));
      const gate = items.findIndex((item) => /upgrade-cells-gate\.mjs/u.test(item));
      expect(gate, "classify never runs upgrade-cells-gate.mjs").toBeGreaterThan(-1);
      expect(gate).toBeGreaterThanOrEqual(versions);
      if (gate === versions) {
        expect(items[gate].search(/upgrade-versions\.mjs/u)).toBeLessThan(items[gate].search(/upgrade-cells-gate\.mjs/u));
      }
      const { calls } = runGate("run");
      expect(calls).toContain(`node ${GATE_ARGS}`);
    });

    it("appends what the gate wrote to classify.env, keeping the lines already there", () => {
      const { result, env } = runGate("skip");
      expect(result.status, result.stderr).toBe(0);
      expect(env).toBe("ORBIT_LANE=full\nUPGRADE_CELLS=skip\nUPGRADE_CELLS_SINCE=feedface\n");
    });

    it("appends a run verdict as the gate wrote it", () => {
      const { result, env } = runGate("run");
      expect(result.status, result.stderr).toBe(0);
      expect(env).toBe("ORBIT_LANE=full\nUPGRADE_CELLS=run\n");
    });

    it("falls back to UPGRADE_CELLS=run when the gate exits non-zero, and does not fail the job", () => {
      const { result, env } = runGate("fail");
      expect(result.status, result.stderr).toBe(0);
      expect(env).toBe("ORBIT_LANE=full\nUPGRADE_CELLS=run\n");
    });

    it("falls back to run when the gate exits non-zero after writing a skip: a failed gate is never a skip", () => {
      const { result, env } = runGate("skip-then-fail");
      expect(result.status, result.stderr).toBe(0);
      expect(env).not.toMatch(/UPGRADE_CELLS=skip/u);
      expect(env).not.toMatch(/UPGRADE_CELLS_SINCE/u);
      expect(env).toMatch(/^UPGRADE_CELLS=run$/mu);
    });

    it("falls back to UPGRADE_CELLS=run when the gate exits 0 but writes no file", () => {
      const { result, env } = runGate("nothing");
      expect(result.status, result.stderr).toBe(0);
      expect(env).toBe("ORBIT_LANE=full\nUPGRADE_CELLS=run\n");
    });

    it("keeps .orbit-upgrade/gate.env as a classify artefact, next to the reuse file and the dotenv report", () => {
      const section = blockOf("classify").match(/\n {2}artifacts:\n((?: {4}.*\n|[ \t]*\n)+)/u);
      expect(section, "classify has no artifacts:").not.toBeNull();
      const paths = withoutComments(section[1]).match(/^ {4}paths:\n((?: {6}- .*\n)+)/mu);
      expect(paths, "classify artifacts has no paths:").not.toBeNull();
      const listed = [...paths[1].matchAll(/- (.*)$/gmu)].map((item) => item[1].trim());
      expect(listed).toContain(".orbit-upgrade/gate.env");
      expect(listed).toContain(".orbit-reuse/reuse.env");
      expect(section[1]).toMatch(/^ {6}dotenv: classify\.env$/mu);
    });

    // The tag fetch, run with a git whose fetch fails (or succeeds). Strict means the step fails.
    const fetchItems = () => scriptItems("classify").filter((item) => /git fetch\b[^\n]*--tags\b/u.test(item));
    const runFetch = (environment, fetchSucceeds) => {
      const items = fetchItems();
      expect(items.length, "classify does not run git fetch --tags").toBeGreaterThan(0);
      const directory = realpathSync(mkdtempSync(join(tmpdir(), "orbit-classify-fetch-")));
      try {
        stubBin(directory, {
          git: `#!/bin/sh\nprintf '%s\\n' "$*" >> "$STUB_GIT_LOG"\n[ "$1" = fetch ] && exit ${fetchSucceeds ? 0 : 1}\nexit 1\n`,
          node: NODE_GATE_STUB,
        });
        writeFileSync(join(directory, "classify.env"), "ORBIT_LANE=full\n", "utf8");
        return runItems(items, jobEnvironment(directory, { GATE_MODE: "run", ...environment }), directory);
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    };
    const FETCH_EVENTS = {
      "a merge request into preview": [allEvents.promotionMergeRequest, true],
      "a push to hotfix/*": [allEvents.hotfixPush, true],
      "a push to preview": [allEvents.previewPush, false],
      "a push to main": [allEvents.mainPush, false],
      "a push to dev": [allEvents.devPush, false],
      "a schedule": [allEvents.nightly, false],
      "a merge request into dev": [allEvents.devMergeRequest, true],
      "a merge request into hotfix/*": [allEvents.hotfixMergeRequest, false],
    };

    for (const [kind, [environment, strict]] of Object.entries(FETCH_EVENTS)) {
      it(`${strict ? "fails" : "does not fail"} classify on a failed tag fetch on ${kind}`, () => {
        const result = runFetch(environment, false);
        if (strict) expect(result.status, `${kind}: classify must fail on a failed fetch`).not.toBe(0);
        else expect(result.status, `${kind}: the fetch is best effort\n${result.stderr}`).toBe(0);
      });

      it(`leaves classify green on a good tag fetch on ${kind}`, () => {
        const result = runFetch(environment, true);
        expect(result.status, `${kind}\n${result.stderr}`).toBe(0);
      });
    }

    it("still hands classify.env to the pipeline as a dotenv artefact", () => {
      expect(blockOf("classify")).toMatch(/^ {6}dotenv: classify\.env$/mu);
    });

    // Run, not read: the step with a stub git and node.
    it("adds the keys the script prints to the file it already wrote, after fetching tags", () => {
      const step = scriptItems("classify").filter((item) => /upgrade-versions\.mjs/u.test(item));
      expect(step, "one step runs upgrade-versions.mjs").toHaveLength(1);
      const directory = realpathSync(mkdtempSync(join(tmpdir(), "orbit-classify-upgrade-")));
      try {
        stubBin(directory, {
          node: '#!/bin/sh\nprintf "%s\\n" "node $*" >> "$STUB_GIT_LOG"\nprintf "ORBIT_UPGRADE_MATRIX=true\\nORBIT_UPGRADE_LATEST_1=v0.3.5\\nORBIT_UPGRADE_LATEST_2=\\n"\n',
        });
        writeFileSync(join(directory, "classify.env"), "ORBIT_LANE=full\n", "utf8");
        const result = runItems(step, jobEnvironment(directory, {}), directory);
        expect(result.status, result.stderr).toBe(0);
        expect(readFileSync(join(directory, "classify.env"), "utf8")).toBe(
          "ORBIT_LANE=full\nORBIT_UPGRADE_MATRIX=true\nORBIT_UPGRADE_LATEST_1=v0.3.5\nORBIT_UPGRADE_LATEST_2=\n",
        );
        const calls = readFileSync(join(directory, "git.log"), "utf8").split("\n").filter(Boolean);
        const fetch = calls.findIndex((call) => /^fetch\b.*--tags\b/u.test(call));
        expect(fetch, calls.join("\n")).toBeGreaterThan(-1);
        expect(fetch).toBeLessThan(calls.findIndex((call) => call === "node scripts/ci/upgrade-versions.mjs"));
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    });
  });
});

/*
 * #1752 (owner answer 126a): the upgrade cells also run on merge requests into
 * `dev`, but only when the merge request changes something an update depends
 * on -- GitLab's `rules:changes` with `compare_to: refs/heads/dev`, one path
 * list shared by both jobs as a YAML anchor.
 *
 * Interface assumed: a hidden key `.upgrade_cell_paths: &upgrade_cell_paths`
 * holding a plain list of globs; in each job a rule
 *   - if: <merge_request_event && target branch == "dev">
 *     changes:
 *       paths: *upgrade_cell_paths
 *       compare_to: refs/heads/dev
 * placed after `*batch_intake_skip`. The gate exports only `updateRelevant`
 * (INSTALLER_SCRIPTS is private), so the gate's list is tested through it.
 */
describe("upgrade cells on merge requests into dev (#1752)", () => {
  const UPGRADE_JOBS = ["upgrade_cell", "upgrade_cell_two_hop", "upgrade_cell_launcher", "upgrade_cell_rollback"];
  // The jobs that start on a dev merge request, through the shared anchor (#1987, #2020, #2113).
  const DEV_MR_JOBS = ["upgrade_cell", "upgrade_cell_two_hop", "upgrade_cell_rollback"];
  const ANCHOR = "upgrade_cell_paths";

  const blockOfJob = (name) => {
    const block = allBlocks.get(name);
    expect(block, `${name} is not defined`).toBeDefined();
    return block;
  };
  // The rule entries of a job's `rules:` as raw text, one string per `- ` entry.
  const ruleEntries = (name) => {
    const text = rulesText(name);
    expect(text, `${name} has no rules:`).not.toBeNull();
    return text.split(/\n(?= {4}- )/u).map((entry) => entry.replace(/\n+$/u, ""));
  };
  const devRule = (name) => {
    const found = ruleEntries(name).filter((entry) => /merge_request_event/u.test(entry) && /== "dev"/u.test(entry));
    expect(found, `${name}: exactly one rule for the merge request into dev`).toHaveLength(1);
    return found[0];
  };

  // The anchor's globs, with quotes and trailing comments dropped.
  const anchorGlobs = () => {
    const block = allBlocks.get(`.${ANCHOR}`);
    expect(block, `.${ANCHOR} is not defined in .gitlab-ci.yml`).toBeDefined();
    expect(block.split("\n")[0], "the hidden key carries the anchor").toMatch(new RegExp(`^\\.${ANCHOR}:\\s*&${ANCHOR}\\b`, "u"));
    const globs = block
      .split("\n")
      .slice(1)
      .filter((line) => /^\s*- /u.test(line))
      .map((line) => line.replace(/^\s*- /u, "").replace(/\s+#.*$/u, "").trim().replace(/^["']|["']$/gu, ""));
    expect(globs.length, "the anchor lists paths").toBeGreaterThan(0);
    return globs;
  };

  // GitLab's fnmatch, enough for this list: `**`, `*`, `?`.
  const globToRegExp = (glob) => {
    let out = "";
    for (let i = 0; i < glob.length; i += 1) {
      const rest = glob.slice(i);
      if (rest.startsWith("**/")) { out += "(?:.*/)?"; i += 2; }
      else if (rest.startsWith("**")) { out += ".*"; i += 1; }
      else if (glob[i] === "*") out += "[^/]*";
      else if (glob[i] === "?") out += "[^/]";
      else out += glob[i].replace(/[.+^${}()|[\]\\]/gu, "\\$&");
    }
    return new RegExp(`^${out}$`, "u");
  };
  const globMatches = (globs, path) => globs.some((glob) => globToRegExp(glob).test(path));
  // A concrete path a glob matches.
  const sampleOf = (glob) => glob.replace(/\*\*\//gu, "deep/").replace(/\*\*/gu, "deep/x").replace(/\*/gu, "x").replace(/\?/gu, "x");

  it.each(DEV_MR_JOBS)("%s: a rule for merge requests into dev with changes: paths from the shared anchor, compared to dev", (name) => {
    const rule = devRule(name);
    expect(rule).toMatch(/^ {4}- if: .*\$CI_PIPELINE_SOURCE == "merge_request_event"/mu);
    expect(rule).toMatch(/\$CI_MERGE_REQUEST_TARGET_BRANCH_NAME == "dev"/u);
    expect(rule).toMatch(/^ {6}changes:\s*$/mu);
    expect(rule).toMatch(new RegExp(`^ {8}paths: \\*${ANCHOR}\\s*$`, "mu"));
    expect(rule).toMatch(/^ {8}compare_to: ['"]?refs\/heads\/dev['"]?\s*$/mu);
    expect(rule).not.toMatch(/when: never/u);
  });

  it.each(DEV_MR_JOBS)("%s: the dev rule comes after .batch_intake_skip, so batch intake still runs no cells", (name) => {
    const entries = ruleEntries(name);
    const skip = entries.findIndex((entry) => /^ {4}- \*batch_intake_skip\s*$/u.test(entry));
    expect(skip, `${name} keeps *batch_intake_skip`).toBeGreaterThan(-1);
    expect(entries.indexOf(devRule(name))).toBeGreaterThan(skip);
  });

  it.each(UPGRADE_JOBS)("%s: a batch-intake merge request into batch-a or batch-b still starts no cells", (name) => {
    for (const target of ["batch-a", "batch-b"]) {
      const environment = {
        CI_PIPELINE_SOURCE: "merge_request_event",
        CI_MERGE_REQUEST_TARGET_BRANCH_NAME: target,
        CI_MERGE_REQUEST_SOURCE_BRANCH_NAME: "feature/x",
        BATCH_INTAKE: "true",
      };
      expect(jobVerdict(name, environment), `${name} into ${target}`).toBe("never");
    }
  });

  it.each(UPGRADE_JOBS)("%s: the preview and hotfix rules are unchanged: no changes: filter, same conditions", (name) => {
    const entries = ruleEntries(name);
    expect(entries).toContain('    - if: $CI_PIPELINE_SOURCE == "merge_request_event" && $CI_MERGE_REQUEST_TARGET_BRANCH_NAME == "preview"');
    expect(entries).toContain('    - if: $CI_PIPELINE_SOURCE == "push" && $CI_COMMIT_BRANCH =~ /^hotfix\\//');
    expect(entries.at(-1)).toBe("    - when: never");
  });

  it("upgrade_cell_launcher stays promotion-only: no rule for merge requests into dev, no use of the anchor (#1752)", () => {
    const block = blockOfJob("upgrade_cell_launcher");
    expect(block).not.toMatch(new RegExp(`\\*${ANCHOR}\\b`, "u"));
    expect(block).not.toMatch(/^ {6}changes:/mu);
    expect(ruleEntries("upgrade_cell_launcher").some((entry) => /== "dev"/u.test(entry))).toBe(false);
  });

  // #1987 (owner, answer 4a): the rollback cell runs on upgrade_cell's gate, so it is the second user.
  it("defines the path list once, as an anchor, and only upgrade_cell, upgrade_cell_two_hop and upgrade_cell_rollback use it, by alias, not by copy", () => {
    anchorGlobs();
    expect(gitlabCi.match(new RegExp(`&${ANCHOR}\\b`, "gu"))).toHaveLength(1);
    expect(gitlabCi.match(new RegExp(`\\*${ANCHOR}\\b`, "gu"))).toHaveLength(3);
    for (const name of ["upgrade_cell", "upgrade_cell_two_hop", "upgrade_cell_rollback"]) {
      expect(blockOfJob(name), name).toMatch(new RegExp(`paths: \\*${ANCHOR}\\b`, "u"));
    }
  });

  it("lists the cell's own files and the launcher pin, and not unrelated paths", () => {
    const globs = anchorGlobs();
    for (const path of [
      "scripts/ci/upgrade-cell.sh",
      "scripts/ci/upgrade-cell-launcher.sh",
      "scripts/ci/upgrade-shapes/plain.sh",
      "scripts/ci/upgrade-shapes/lib.sh",
      "scripts/ci/upgrade-seed.sh",
      "scripts/ci/start-installer-registry.sh",
      "scripts/ci/write-test-manifest.sh",
      "tests/oidc/some/deep/file.ts",
      "launcher/pin.json",
    ]) {
      expect(globMatches(globs, path), `${path} is covered`).toBe(true);
    }
    for (const path of ["README.md", "docs/setup.md", "src/app/page.tsx", "scripts/ci/classify.sh"]) {
      expect(globMatches(globs, path), `${path} is not covered`).toBe(false);
    }
  });

  it("says in the comment above upgrade_cell that the cells run on dev merge requests, citing #1752", () => {
    const comment = gitlabCi.slice(0, gitlabCi.indexOf("\nupgrade_cell:\n")).split("\n").slice(-30).join("\n");
    expect(comment).toMatch(/#1752/u);
    expect(comment).toMatch(/\bdev\b/u);
  });

  // --- drift between the YAML list and the scripts' lists ---------------------
  // A sample path for each UPGRADE_MATRIX_PATTERNS regex, by its source. A new
  // pattern without a sample fails here and must be given one.
  const MATRIX_SAMPLES = {
    "^scripts\\/install\\.sh$": "scripts/install.sh",
    "^scripts\\/configure\\.sh$": "scripts/configure.sh",
    "^scripts\\/installer-ui\\.sh$": "scripts/installer-ui.sh",
    "^scripts\\/configuration[^/]*\\.sh$": "scripts/configuration-defaults.sh",
    "^\\.env-orbit\\.example$": ".env-orbit.example",
    "^docker-compose[^/]*\\.yml$": "docker-compose.prod.yml",
    "^src\\/db\\/migrations\\/": "src/db/migrations/0001_init.sql",
    "^src\\/lib\\/install-orchestrator\\.ts$": "src/lib/install-orchestrator.ts",
    "^src\\/lib\\/install-orchestrator\\/": "src/lib/install-orchestrator/steps.ts",
  };
  // What the gate watches, through its exported updateRelevant (its installer-script set is private).
  const GATE_SAMPLES = [
    "scripts/get-orbit.sh",
    "scripts/repair.sh",
    "scripts/update-and-start.sh",
    "scripts/container-entrypoint.sh",
    "docker-compose.yml",
    "compose/base.yml",
    "drizzle/0001_x.sql",
    ".env-orbit.example",
    "config/defaults.json",
    "scripts/ci/upgrade-cell.sh",
    "scripts/ci/write-test-manifest.sh",
    "scripts/ci/checkout-launcher-source.sh",
  ];
  // The cell's own files named by the spec; the gate must watch them too (D-F3).
  const CELL_OWN_SAMPLES = [
    "scripts/ci/upgrade-cell.sh",
    "scripts/ci/upgrade-cell-launcher.sh",
    "scripts/ci/upgrade-shapes/plain.sh",
    "scripts/ci/upgrade-seed.sh",
    "scripts/ci/start-installer-registry.sh",
    "scripts/ci/write-test-manifest.sh",
    "tests/oidc/a.ts",
  ];

  // The drift check as a function of a glob list, so it can be run on a broken one.
  const driftOf = (globs, { matrix, updateRelevant, launcherPin }) => {
    const problems = [];
    for (const pattern of matrix) {
      const sample = MATRIX_SAMPLES[pattern.source];
      if (sample === undefined) { problems.push(`no sample for UPGRADE_MATRIX_PATTERNS ${pattern.source}`); continue; }
      if (!pattern.test(sample)) problems.push(`sample ${sample} does not match its own pattern ${pattern.source}`);
      else if (!globMatches(globs, sample)) problems.push(`script path not in YAML list: ${sample}`);
    }
    if (!globMatches(globs, launcherPin)) problems.push(`script path not in YAML list: ${launcherPin}`);
    for (const sample of GATE_SAMPLES) {
      if (!updateRelevant(sample)) problems.push(`sample ${sample} is not update-relevant per the gate`);
      else if (!globMatches(globs, sample)) problems.push(`script path not in YAML list: ${sample}`);
    }
    for (const sample of CELL_OWN_SAMPLES) {
      if (!globMatches(globs, sample)) problems.push(`script path not in YAML list: ${sample}`);
      // D-F3: the gate answers skip on a promotion for anything it does not list,
      // so a path that starts the cells on a dev merge request must be in it too.
      if (!updateRelevant(sample)) problems.push(`sample ${sample} is in the YAML list but not update-relevant per the gate`);
    }
    for (const glob of globs) {
      const sample = sampleOf(glob);
      const known = matrix.some((pattern) => pattern.test(sample)) || sample === launcherPin || updateRelevant(sample)
        || CELL_OWN_SAMPLES.some((own) => globToRegExp(glob).test(own));
      if (!known) problems.push(`YAML glob not in the scripts' lists: ${glob}`);
    }
    return problems;
  };

  let versions;
  let gate;
  const loadScripts = async () => {
    versions ??= await import("./ci/upgrade-versions.mjs");
    gate ??= await import("./ci/upgrade-cells-gate.mjs");
    return { matrix: versions.UPGRADE_MATRIX_PATTERNS, updateRelevant: gate.updateRelevant, launcherPin: versions.LAUNCHER_PIN };
  };

  it("no drift: every script path is matched by a YAML glob, and every YAML glob by a script path", async () => {
    expect(driftOf(anchorGlobs(), await loadScripts())).toEqual([]);
  });

  it("drift check, script side: dropping the YAML glob for scripts/install.sh or the launcher pin is reported", async () => {
    const scripts = await loadScripts();
    const globs = anchorGlobs();
    const without = globs.filter((glob) => !globToRegExp(glob).test("scripts/install.sh"));
    expect(without.length, "some glob covers scripts/install.sh").toBeLessThan(globs.length);
    expect(driftOf(without, scripts)).toContain("script path not in YAML list: scripts/install.sh");
    const noPin = globs.filter((glob) => !globToRegExp(glob).test("launcher/pin.json"));
    expect(noPin.length, "some glob covers launcher/pin.json").toBeLessThan(globs.length);
    expect(driftOf(noPin, scripts)).toContain("script path not in YAML list: launcher/pin.json");
  });

  it("drift check, gate side: a YAML path the gate does not watch (tests/oidc) is reported (D-F3)", async () => {
    const scripts = await loadScripts();
    const blind = (path) => !path.startsWith("tests/oidc/") && scripts.updateRelevant(path);
    expect(driftOf(anchorGlobs(), { ...scripts, updateRelevant: blind })).toContain(
      "sample tests/oidc/a.ts is in the YAML list but not update-relevant per the gate",
    );
  });

  it("drift check, YAML side: an extra glob no script list covers is reported", async () => {
    const scripts = await loadScripts();
    const problems = driftOf([...anchorGlobs(), "src/unrelated/**/*"], scripts);
    expect(problems).toContain("YAML glob not in the scripts' lists: src/unrelated/**/*");
  });

  it("drift check: a new UPGRADE_MATRIX_PATTERNS entry the YAML lacks is reported", async () => {
    const scripts = await loadScripts();
    const extra = /^src\/new-install-thing\//u;
    MATRIX_SAMPLES[extra.source] = "src/new-install-thing/a.ts";
    try {
      expect(driftOf(anchorGlobs(), { ...scripts, matrix: [...scripts.matrix, extra] })).toContain("script path not in YAML list: src/new-install-thing/a.ts");
    } finally {
      delete MATRIX_SAMPLES[extra.source];
    }
  });
});

// D-SEC1 / D-SEC2: two CI-policy findings, read from .gitlab-ci.yml the same
// way as above.
function secScriptLines(block) {
  return block
    .split("\n")
    .filter((line) => !/^\s*#/u.test(line))
    .join("\n");
}

function secRulesOf(block) {
  const start = block.search(/^ {2}rules:\s*$/mu);
  if (start < 0) return "";
  const rest = block.slice(start).split("\n").slice(1);
  const body = [];
  for (const line of rest) {
    if (/^ {2}\S/u.test(line) && !/^ {2}-/u.test(line)) break;
    body.push(line);
  }
  return body.join("\n");
}

const SEC_INSTALL = /\b(pnpm install|npm install|npm i|npm ci|yarn install|pip3? install|apk add|apk_add|apt(-get)? install)\b/u;

describe("D-SEC1: hotfix images keep the runtime and deployment checks", () => {
  const scripts = [
    "verify-nonroot-runtime.sh",
    "verify-privacy-boundary.sh",
    "validate-deployment-assets.sh",
    "validate-compose.sh",
  ];

  function hotfixJobs() {
    return jobs
      .map(([name, block]) => ({ name, block: withTemplate(name, block).block }))
      .filter(({ block }) => {
        const rules = secRulesOf(block);
        return rules !== "" && !rules.includes("*not_on_hotfix") && /hotfix/u.test(rules);
      });
  }

  function recordImageNeeds() {
    const block = allBlocks.get("record_image");
    const needs = block.slice(block.search(/^ {2}needs:\s*$/mu));
    const entries = needs.split(/^ {4}- job: /mu).slice(1);
    return new Map(
      entries.map((entry) => {
        const [name] = entry.split("\n");
        const optional = /^\s*optional: true\s*$/mu.test(entry.split("\n").slice(1, 3).join("\n"));
        return [name.trim(), { optional }];
      }),
    );
  }

  for (const script of scripts) {
    it(`${script} runs in a job a hotfix push admits, which record_image requires`, () => {
      const carriers = hotfixJobs().filter(({ block }) => secScriptLines(block).includes(script));
      expect(carriers.map(({ name }) => name), `no job admitting hotfix/* runs ${script}`).not.toEqual([]);
      const needs = recordImageNeeds();
      const required = carriers.filter(({ name }) => needs.has(name) && !needs.get(name).optional);
      expect(
        required.map(({ name }) => name),
        `record_image does not need a hotfix-admitting job running ${script} non-optionally`,
      ).not.toEqual([]);
    });
  }
});

describe("D-SEC2: the tap-floor filing token never meets a dependency install", () => {
  const usesToken = (text) =>
    /SIDECAR_ISSUE_TOKEN/u.test(text.replace(/-u SIDECAR_ISSUE_TOKEN/gu, "")) || /nightly-browsers\.mjs\s+(?!moved\b)\S/u.test(text);

  it("no job that installs dependencies reads SIDECAR_ISSUE_TOKEN or files via nightly-browsers", () => {
    const offenders = jobs
      .map(([name, block]) => ({ name, text: secScriptLines(withTemplate(name, block).block) }))
      .filter(({ text }) => SEC_INSTALL.test(text) && usesToken(text))
      .map(({ name }) => name);
    expect(offenders).toEqual([]);
  });

  it("pocket_measure does not run the tap-floor filing", () => {
    expect(secScriptLines(allBlocks.get("pocket_measure"))).not.toMatch(/nightly-browsers\.mjs/u);
  });

  // #2168: the filer is the one job, other than the chunks, that takes the chunks' artifacts and
  // runs nightly-browsers.mjs. What it does is pinned by running it, not by the name of its command.
  it("a separate small job files the tap-floor misses from the chunks' files, installing nothing", () => {
    const filers = jobs
      .filter(([name]) => name !== "pocket_measure")
      .map(([name, block]) => ({ name, block: withTemplate(name, block).block }))
      .filter(({ block }) => /- job: pocket_measure\s*\n\s*artifacts: true/u.test(block) && /nightly-browsers\.mjs/u.test(secScriptLines(block)));
    expect(filers.length, "exactly one job files the tap-floor misses").toBe(1);
    const [{ name, block }] = filers;
    expect(name).toBe("pocket_measure_filing");
    expect(secScriptLines(block)).not.toMatch(SEC_INSTALL);
    expect(block).toMatch(/^ {2}environment:\n {4}name: ci-issue-token/mu);
  });

  /* Run, not read: the filing job's script over a complete set of two chunks' files, with the real
     filer behind a `node` that logs its calls. The GitLab address is a closed local port, so a filing
     attempt fails to connect and never reaches a real server: a miss that is filed makes the job fail
     here, a green night does not touch it. */
  function filingRun({ marker, lane = "full" }) {
    const directory = realpathSync(mkdtempSync(join(tmpdir(), "orbit-pocket-filing-")));
    try {
      stubBin(directory, { node: `#!/bin/sh\necho "$@" >> node.log\nexec "${process.execPath}" "$@"\n` });
      for (const i of [1, 2]) writeFileSync(join(directory, `pocket-measure-${i}-of-2.log`), "  1) [pocket-measure] › x.spec.js:1:1 › a › /inbox · empty\n");
      if (marker) writeFileSync(join(directory, "pocket-measure-1-of-2.missed"), "https://gitlab.example.test/job/1\n");
      const script = scriptItems("pocket_measure_filing")
        .map((item) => (item.trim() === "*reach_helpers" ? hiddenBlockScript(".reach_helpers") : item))
        .join("\n")
        .replaceAll("scripts/ci/", new URL("./ci/", import.meta.url).pathname);
      // GitLab runs a job's script with errexit.
      const result = spawnSync("sh", ["-ec", script], {
        cwd: directory,
        encoding: "utf8",
        timeout: 30_000,
        env: {
          PATH: `${join(directory, "bin")}:${process.env.PATH}`,
          ORBIT_LANE: lane,
          ORBIT_NIGHTLY_API_URL: "http://127.0.0.1:1/api/v4",
          CI_PROJECT_ID: "49",
          CI_PIPELINE_URL: "https://gitlab.example.test/ai/orbit/-/pipelines/100",
          CI_COMMIT_SHA: "a".repeat(40),
          CI_JOB_URL: "https://gitlab.example.test/job/777",
          SIDECAR_ISSUE_TOKEN: "TEST-NOT-A-REAL-TOKEN",
        },
      });
      expect(result.error, result.stderr).toBeUndefined();
      const log = join(directory, "node.log");
      return { status: result.status, filed: existsSync(log) ? readFileSync(log, "utf8").trim() : null };
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }

  it("files nothing on a green night, files a miss, and fails when the filer fails (#1616, D-SEC2, #2168)", () => {
    const green = filingRun({ marker: false });
    expect(green.status).toBe(0);
    expect(green.status, "a green night files nothing, so it needs no GitLab").toBe(0);
    // A miss is filed, so the job reaches for GitLab; it cannot here, and the job fails with the filer.
    const missed = filingRun({ marker: true });
    expect(missed.filed, "a miss calls the filer").toMatch(/nightly-browsers\.mjs\b/u);
    expect(missed.status, "a filing that fails fails the job").not.toBe(0);
  });

  it("calls nothing on an idle night even when files are present (#2168 point 8)", () => {
    for (const lane of ["nightly_idle", "nightly_yield"]) {
      const run = filingRun({ marker: true, lane });
      expect(run.status, lane).toBe(0);
      expect(run.filed, lane).toBeNull();
    }
  });
});

// #1755: base_image blocks only on the way to publishing; elsewhere it warns.
// The rule shape assumed: the four skip rules first, in their order, then
// rules for the publishing pipelines with no allow_failure key (#2036: the
// job-level `exit_codes: 3` applies, so they block except on exit 3), and a last
// `when: on_success` with `allow_failure: true` for everything else.
describe("base_image blocks only on the way to publishing (#1755)", () => {
  const kinds = {
    "a merge request into preview": [{ CI_PIPELINE_SOURCE: "merge_request_event", CI_MERGE_REQUEST_TARGET_BRANCH_NAME: "preview", CI_MERGE_REQUEST_SOURCE_BRANCH_NAME: "dev" }, "blocks"],
    "a merge request into preview from a feature branch": [{ CI_PIPELINE_SOURCE: "merge_request_event", CI_MERGE_REQUEST_TARGET_BRANCH_NAME: "preview", CI_MERGE_REQUEST_SOURCE_BRANCH_NAME: "feature/z" }, "blocks"],
    "a push to preview": [{ CI_PIPELINE_SOURCE: "push", CI_COMMIT_BRANCH: "preview" }, "blocks"],
    "a merge request into main": [{ CI_PIPELINE_SOURCE: "merge_request_event", CI_MERGE_REQUEST_TARGET_BRANCH_NAME: "main", CI_MERGE_REQUEST_SOURCE_BRANCH_NAME: "preview" }, "blocks"],
    "a push to hotfix/*": [{ CI_PIPELINE_SOURCE: "push", CI_COMMIT_BRANCH: "hotfix/1.2" }, "blocks"],
    "a merge request into dev": [events.devMergeRequest, "warns"],
    "a labelled merge request into dev": [{ ...events.devMergeRequest, CI_MERGE_REQUEST_LABELS: "ci: acceptance" }, "warns"],
    "a push to dev (starts no pipeline)": [events.devPush, "never"],
    "a merge request into hotfix/*": [{ CI_PIPELINE_SOURCE: "merge_request_event", CI_MERGE_REQUEST_TARGET_BRANCH_NAME: "hotfix/1.2", CI_MERGE_REQUEST_SOURCE_BRANCH_NAME: "fix/y" }, "warns"],
    "a pipeline started by hand": [{ CI_PIPELINE_SOURCE: "web", CI_COMMIT_BRANCH: "dev" }, "warns"],
    "a pipeline started through the API on a feature branch": [{ CI_PIPELINE_SOURCE: "api", CI_COMMIT_BRANCH: "feature/x" }, "warns"],
    "a push to a feature branch (starts no pipeline)": [{ CI_PIPELINE_SOURCE: "push", CI_COMMIT_BRANCH: "feature/x" }, "never"],
    "a push to main": [events.mainPush, "never"],
    "a schedule": [events.nightly, "never"],
    "a merge request into a batch under intake": [{ CI_PIPELINE_SOURCE: "merge_request_event", CI_MERGE_REQUEST_TARGET_BRANCH_NAME: "batch-a", BATCH_INTAKE: "true" }, "never"],
  };

  // "never" | "blocks" | "warns" for the first rule that matches.
  const outcome = (env) => {
    if (verdictOf(rulesOf("workflow"), env) === "never") return "never";
    for (const rule of rulesOf("base_image")) {
      if (rule.if !== undefined && !evaluate(rule.if, env)) continue;
      if ((rule.when ?? "on_success") === "never") return "never";
      // #2036: a publishing rule carries no allow_failure key, so the job-level
      // `exit_codes: 3` applies and every other failure blocks. An explicit
      // `allow_failure: false` is not accepted: it would replace the job-level
      // value and make exit 3 block too.
      if (rule.allow_failure === undefined) return "blocks";
      return String(rule.allow_failure).trim() === "true" ? "warns" : "explicit-false";
    }
    return "never";
  };

  it.each(Object.entries(kinds))("%s", (kind, [environment, expected]) => {
    expect(outcome(environment), `base_image on ${kind}`).toBe(expected);
  });

  it("starts base_image the same way as before wherever it starts", () => {
    for (const [kind, [environment, expected]] of Object.entries(kinds)) {
      const starts = jobVerdict("base_image", environment) !== "never";
      expect(starts, kind).toBe(expected !== "never");
    }
  });

  it("keeps the four skip rules first, in their order", () => {
    const text = allBlocks.get("base_image");
    const at = ["!reference [.backmerge-skip, job_rule]", "- *batch_intake_skip", "- *not_on_main_push", "- *not_scheduled"].map((item) => text.indexOf(item));
    expect(at.every((index) => index !== -1)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    expect(text.indexOf("allow_failure: true")).toBeGreaterThan(at[3]);
  });

  it("leaves no job taking base_image's artefacts", () => {
    for (const [name, block] of allBlocks) {
      expect(block, name).not.toMatch(/- job: base_image\n\s+artifacts: true/u);
    }
  });

  it("says where base_image blocks and cites #1755 in the comment above it", () => {
    const above = gitlabCi.slice(0, gitlabCi.indexOf("\nbase_image:\n")).split("\n").slice(-14).join("\n");
    expect(above).toContain("#1755");
    expect(above).toMatch(/preview/u);
    expect(above).toMatch(/hotfix/u);
    expect(above).toMatch(/main/u);
    expect(above).not.toMatch(/^# Blocking, like the old workflow's job/mu);
  });
});

// #2036: base_image passes with a warning on exit 3 (a stale base image) and
// fails on any other non-zero exit, on every pipeline. As signing_image_age:
// the tolerance is job-level only, since a rule-level allow_failure replaces it.
describe("base_image tolerates exit 3 and only exit 3 (#2036)", () => {
  const block = () => allBlocks.get("base_image") ?? "";

  it("allows exit code 3 at job level", () => {
    expect(block()).toMatch(/^ {2}allow_failure:\s*\n\s+exit_codes:\s*(?:3|\[\s*3\s*\])\s*$/mu);
  });

  // GitLab's rules:allow_failure is boolean and replaces the job-level value.
  // So the publishing rules must carry no allow_failure key (job-level exit_codes
  // applies: exit 3 passes, anything else fails), and only the catch-all rule
  // keeps `allow_failure: true`, as ordinary branches never fail on this job.
  it("only the last, catch-all rule sets allow_failure, and it is true", () => {
    const rules = block().match(/^ {2}rules:\n((?: {4}.*\n| *\n)+)/mu)?.[1] ?? "";
    const entries = rules.split(/^ {4}- /mu).slice(1);
    expect(entries.length).toBeGreaterThan(1);
    entries.slice(0, -1).forEach((entry) => expect(entry).not.toMatch(/allow_failure/u));
    const last = entries[entries.length - 1];
    expect(last).toMatch(/when:\s*on_success/u);
    expect(last).toMatch(/allow_failure:\s*true/u);
  });
});

// #1831: `fast` is split by phase. `fast_checks` runs the static checks, the web
// build and the render proof and publishes web/build; `fast` keeps the tests.
describe("the fast job is split by phase (#1831)", () => {
  const code = (name) =>
    (allBlocks.get(name) ?? "")
      .split("\n")
      .filter((line) => !/^\s*#/u.test(line))
      .join("\n");
  const needsText = (name) => code(name).match(/\n {2}needs:\n((?: {4}[^\n]*\n| *\n)*)/u)?.[1] ?? null;
  const artifactPaths = (name) => {
    const section = code(name).match(/\n {2}artifacts:\n((?: {4}[^\n]*\n| *\n)*)/u)?.[1] ?? "";
    return [...section.matchAll(/^ {6}- (\S+)\s*$/gmu)].map((m) => m[1]);
  };

  // Every list of `- job: x` entries in the file, anchors and inline needs alike.
  function needLists() {
    const lists = [];
    let current = null;
    let indent = -1;
    for (const line of gitlabCi.split("\n")) {
      const entry = /^(\s*)- job: (\S+)\s*$/u.exec(line);
      if (entry) {
        if (current === null || entry[1].length !== indent) {
          current = [];
          indent = entry[1].length;
          lists.push(current);
        }
        current.push({ job: entry[2].replace(/^"|"$/gu, ""), artifacts: undefined });
        continue;
      }
      const flag = /^\s+artifacts: (true|false)\s*$/u.exec(line);
      if (flag && current?.length) {
        current[current.length - 1].artifacts = flag[1] === "true";
        continue;
      }
      if (/^\s*(#.*)?$/u.test(line) || /^\s+optional: /u.test(line)) continue;
      current = null;
    }
    return lists;
  }

  it("defines fast_checks in stage fast", () => {
    expect(allBlocks.has("fast_checks")).toBe(true);
    expect(code("fast_checks")).toMatch(/^ {2}stage: fast$/mu);
  });

  // #2128: `fast` is the node chunks (ci/chunks-jobs.yml). The chunk jobs are not read out of
  // allBlocks with their scripts and artifacts (it holds only what the rule and script readers use of
  // them), so the chunk file is read here.
  const chunkFileText = readFileSync(new URL("../ci/chunks-jobs.yml", import.meta.url), "utf8");
  const chunkHeads = [...chunkFileText.matchAll(/^"(test:[^"]+)":\n/gmu)];
  const chunkTexts = new Map(
    chunkHeads.map((head, index) => [head[1], chunkFileText.slice(head.index, index + 1 < chunkHeads.length ? chunkHeads[index + 1].index : chunkFileText.length)]),
  );
  const fixtureTemplates = ["backmerge-skip-v3-ci-template.yml", "dev-landing-v1-ci-template.yml"].map((file) =>
    readFileSync(new URL(`./test-support/fixtures/${file}`, import.meta.url), "utf8"),
  );

  it("gives fast_checks the same rules as fast_coverage and chunks:run, which are fast's", () => {
    const rules = effectiveRules("fast_checks", gitlabCi, fixtureTemplates);
    expect(rules.length).toBeGreaterThan(0);
    expect(effectiveRules("fast_coverage", gitlabCi, fixtureTemplates)).toEqual(rules);
  });

  // `fast` had `needs: classify` (artifacts) and the release-readiness wait, and fast_checks the
  // same. A chunk has no `needs:`: it is in a child pipeline, waits for `chunks:kit`
  // there and takes nothing from `classify`. Removed with no replacement: "the needs text is identical".
  it("gives fast_checks a classify need with artifacts, and the chunks no needs; classify is in a stage before fast", () => {
    expect(needsText("fast_checks")).not.toBeNull();
    expect(needsText("fast_checks")).toMatch(/- job: classify\n\s+artifacts: true/u);
    for (const [name, text] of chunkTexts) expect(text, name).not.toMatch(/^ {2}needs:/mu);
    const stages = [...gitlabCi.match(/^stages:\n((?: {2}- \S+\n)+)/mu)[1].matchAll(/- (\S+)/gu)].map((match) => match[1]);
    const stageOf = (name) => allBlocks.get(name).match(/^ {2}stage: (\S+)/mu)?.[1];
    expect(stages.indexOf(stageOf("classify")), "classify's stage").toBeGreaterThan(-1);
    expect(stages.indexOf(stageOf("classify"))).toBeLessThan(stages.indexOf("fast"));
    expect(stageOf("fast_checks")).toBe("fast");
  });

  it("keeps fast_checks at 20m (#2127); the chunks' 30m is held under \"job timeouts\"", () => {
    expect(code("fast_checks")).toMatch(/^ {2}timeout: 20m\s*$/mu);
  });

  // #2128 step 3: the lists that waited for the test chunks wait through fast_coverage and
  // fast_checks only, so no chunk is named in any list.
  it("names fast_checks in every needs list that names fast_coverage, and no list names a chunk (#2128)", () => {
    const withCoverage = needLists().filter((list) => list.some((need) => need.job === "fast_coverage"));
    expect(withCoverage.length, "lists naming fast_coverage").toBeGreaterThan(0);
    for (const list of withCoverage) expect(list.map((need) => need.job), JSON.stringify(list)).toContain("fast_checks");
    for (const list of needLists()) expect(list.filter((need) => String(need.job).replaceAll('"', "").startsWith("test:")), JSON.stringify(list)).toEqual([]);
  });

  it("makes every job that takes fast_checks' artifacts take fast_coverage only as a wait (#1831, #1933)", () => {
    const takers = needLists().filter((list) => list.some((need) => need.job === "fast_checks" && need.artifacts === true));
    expect(takers.length, "lists taking fast_checks' artifacts").toBeGreaterThan(0);
    for (const list of takers.filter((candidate) => candidate.some((need) => need.job === "fast_coverage"))) {
      expect(list.find((need) => need.job === "fast_coverage"), JSON.stringify(list)).toMatchObject({ artifacts: false });
    }
  });

  const chunkArtifactPaths = (text) => {
    const section = text.match(/^ {2}artifacts:\n((?: {4}[^\n]*\n| *\n)*)/mu)?.[1] ?? "";
    return [...section.matchAll(/^ {6}- (\S+)\s*$/gmu)].map((m) => m[1]);
  };

  it("publishes web/build from fast_checks and not from any chunk", () => {
    expect(artifactPaths("fast_checks")).toContain("web/build/");
    for (const [name, text] of chunkTexts) expect(chunkArtifactPaths(text), name).not.toContain("web/build/");
    expect(chunkFileText).not.toMatch(/web\/build\/\s*$/mu);
  });

  // #1933: the shards publish blobs; fast_coverage merges them into coverage/.
  it("publishes coverage/ from fast_coverage, and the blobs from the coverage-writing node chunks", () => {
    expect(artifactPaths("fast_coverage")).toContain("coverage/");
    const writers = [...chunkTexts].filter(([, text]) => /CHUNK_COVERAGE: "true"/u.test(text));
    expect(writers).toHaveLength(18);
    // #2128 step 3: each writer publishes its own blob, and no other chunk publishes one.
    const publishers = [...chunkTexts].filter(([, text]) => chunkArtifactPaths(text).includes(".vitest/blob/"));
    expect(publishers.map(([name]) => name)).toEqual(writers.map(([name]) => name));
    expect(chunkFileText).not.toMatch(/^\s+- coverage\/\s*$/mu);
  });

  // #1831: the checks ran in one job and the tests in the other, so every check ran exactly once.
  // #2128: the chunks never call test-backend.sh at all (they run test files, not its phases), so the
  // checks phase is fast_checks' alone.
  it("calls test-backend.sh with ORBIT_TEST_PHASE=checks in fast_checks, and no chunk calls it or sets a phase", () => {
    expect(code("fast_checks")).toMatch(/ORBIT_TEST_PHASE=['"]?checks\b[^\n]*test-backend\.sh|ORBIT_TEST_PHASE: ["']?checks/u);
    expect(code("fast_checks")).not.toMatch(/ORBIT_TEST_PHASE=['"]?tests/u);
    const chunkCommands = chunkFileText.split("\n").filter((line) => !/^\s*#/u.test(line)).join("\n");
    expect(chunkCommands).not.toMatch(/ORBIT_TEST_PHASE/u);
    expect(chunkCommands).not.toMatch(/scripts\/test-backend\.sh/u);
  });

  it("lists ci:fast_checks in the lane case list", () => {
    expect(gitlabCi).toMatch(/\bci:fast_checks\b/u);
  });
});

// #1830: Orbit warns, and never fails, when the pinned signing image is stale.
// Same placement as base_image (a dind job on the fast stage) but it only
// warns: exit code 3 from scripts/check-signing-image-age.sh is the warning,
// and `allow_failure: exit_codes: 3` keeps the pipeline passing on it.
describe("signing_image_age warns without failing the pipeline (#1830)", () => {
  const block = () => allBlocks.get("signing_image_age") ?? "";

  it("defines the job", () => {
    expect(allBlocks.has("signing_image_age")).toBe(true);
  });

  it("runs the check script", () => {
    expect(block()).toContain("scripts/check-signing-image-age.sh");
  });

  it("tolerates the warning exit code, and only that one", () => {
    expect(block()).toMatch(/allow_failure:\s*\n\s+exit_codes:\s*3\s*$/mu);
  });

  // #1823 D-F1 / X-F3: in GitLab a rule-level `allow_failure` replaces the
  // job-level one, so a rule saying `allow_failure: true` makes exit codes 1 and
  // 2 (a broken check) non-blocking too, whatever `exit_codes: 3` says.
  it("no rule sets allow_failure, so the job-level exit_codes: 3 is the only tolerance (#1823 D-F1)", () => {
    const rules = block().match(/^ {2}rules:\n((?: {4}.*\n| *\n)+)/mu)?.[1] ?? "";
    const entries = rules.split(/^ {4}- /mu).slice(1);
    expect(entries.length).toBeGreaterThan(0);
    for (const entry of entries) expect(entry).not.toMatch(/allow_failure/u);
  });

  it("has no rule that makes it block", () => {
    expect(block()).not.toMatch(/allow_failure:\s*false/u);
  });

  it("is not guarded by a narrow lane, and takes nothing from base_image", () => {
    expect(block()).not.toMatch(/- job: base_image\n\s+artifacts: true/u);
  });

  it("cites #1830 and orbit-base-image #33 in the comment above it", () => {
    const above = gitlabCi.slice(0, gitlabCi.indexOf("\nsigning_image_age:\n")).split("\n").slice(-14).join("\n");
    expect(above).toContain("#1830");
    expect(above).toContain("orbit-base-image #33");
  });
});

/*
 * #1853: `integration` builds the web application when `fast_checks` left none
 * (the "build if the artefact is missing or stale" stamp check, as fast_checks
 * and the rig jobs use). Only a job that really tests builds.
 *
 * #2128: `integration` is the test:integration:* chunks. The build is in the
 * `integration_run` script every integration chunk shares, behind CHUNK_WEB_BUILD
 * (the chunks that serve web/build set it); the install runs before it, in
 * `.orbit_chunk`'s before_script. Step 3 removed the chunks' lane gate,
 * ORBIT_INTEGRATION skip and reuse gate, so nothing else has to come first.
 */
describe("integration builds a missing web artefact (#1853, #2128)", () => {
  const BUILD = "node scripts/web-build-stamp.mjs check || pnpm --filter orbit-web build";
  const chunkFile = readFileSync(new URL("../ci/chunks-jobs.yml", import.meta.url), "utf8");
  // The chunk file's lines with comments dropped, trimmed of the YAML list dash.
  const lines = () =>
    chunkFile
      .split("\n")
      .filter((line) => !/^\s*#/u.test(line))
      .map((line) => line.trim().replace(/^- /u, ""));
  const at = (matcher) => lines().findIndex((line) => matcher.test(line));
  // The integration run script's own lines.
  const runLines = () => {
    const text = lines();
    const start = text.findIndex((line) => line === "integration_run: &chunk_integration_run");
    expect(start, "integration_run").toBeGreaterThan(-1);
    const end = text.findIndex((line, index) => index > start && line === ".orbit_chunk:");
    expect(end, ".orbit_chunk, the end of the run scripts").toBeGreaterThan(start);
    return { text, start, end };
  };

  it("runs the stamp check with the build fallback, once, as its own command", () => {
    expect(lines().filter((line) => line === BUILD)).toHaveLength(1);
  });

  it("builds only when the chunk says so, and only some integration chunks do", () => {
    const { text, start, end } = runLines();
    const build = text.indexOf(BUILD);
    expect(build).toBeGreaterThan(start);
    expect(build).toBeLessThan(end);
    expect(text[build - 1]).toBe('if [ "$CHUNK_WEB_BUILD" = "true" ]; then');
    const flags = [...chunkFile.matchAll(/CHUNK_WEB_BUILD: "(true|false)"/gu)].map((match) => match[1]);
    expect(flags).toContain("true");
    expect(flags).toContain("false");
    // Only the integration chunks carry the flag.
    for (const [name, text2] of [...chunkFile.matchAll(/^"(test:[^"]+)":\n([\s\S]*?)(?=^\S)/gmu)].map((m) => [m[1], m[2]])) {
      if (/CHUNK_WEB_BUILD/u.test(text2)) expect(name, name).toMatch(/^test:integration:/u);
    }
  });

  it("runs it after pnpm install --frozen-lockfile, which .orbit_chunk's before_script runs (the template's own, the parent-variable check, the job token unset, setup) before any script", () => {
    const build = lines().indexOf(BUILD);
    const install = at(/pnpm install --frozen-lockfile$/u);
    expect(install).toBeGreaterThan(-1);
    expect(build).toBeGreaterThan(install);
    const blockOf = (name) => {
      const rest = chunkFile.split(`\n${name}:\n`)[1];
      expect(rest, name).toBeDefined();
      return rest.split(/\n(?=\S)/u)[0];
    };
    expect(blockOf(".orbit_chunk")).toMatch(/^ {2}before_script:\n {4}- !reference \[\.chunk, before_script\]\n {4}- \*chunk_no_parent\n {4}- \*chunk_no_token\n {4}- \*chunk_setup$/mu);
    // The install is chunk_setup's, and the integration chunks take that before_script as it is.
    const setup = lines().indexOf("setup: &chunk_setup |");
    expect(setup).toBeGreaterThan(-1);
    expect(install).toBeGreaterThan(setup);
    expect(install).toBeLessThan(lines().indexOf("vitest_list: &chunk_vitest_list |"));
    expect(blockOf(".chunk_integration")).toMatch(/^ {2}extends: \.orbit_chunk$/mu);
    expect(blockOf(".chunk_integration")).not.toMatch(/^ {2}before_script:/mu);
  });

  it("runs it before the first vitest run of the integration chunks", () => {
    const { text, start, end } = runLines();
    const build = text.indexOf(BUILD);
    const vitest = text.findIndex((line, index) => index > start && index < end && /vitest run/u.test(line));
    expect(vitest).toBeGreaterThan(-1);
    expect(build).toBeGreaterThan(-1);
    expect(build).toBeLessThan(vitest);
  });

  it("the comment beside fast_checks' web/build artefact says integration builds too", () => {
    const comment = allBlocks.get("fast_checks").match(/((?:[ \t]*#.*\n)+)[ \t]*- web\/build\//u);
    expect(comment, "no comment above the web/build artefact").not.toBeNull();
    expect(comment[1]).toMatch(/integration/u);
  });
});

// #1921: the nightly's rig jobs run through two resource_group slots, and the
// stack jobs say so when the runner starves them or the daemon goes away.
describe("nightly browser slots and starved-run messages (#1921)", () => {
  const SLOT_OF = {
    rig_webkit: "rig-slot-webkit",
    rig_webkit_phone: "rig-slot-webkit",
    film_webkit: "rig-slot-webkit",
    rig_chromium: "rig-slot-chromium",
    rig_firefox: "rig-slot-chromium",
    screens_chromium: "rig-slot-chromium",
    pocket_measure: "rig-slot-chromium",
  };
  const STACK_JOBS = ["smoke", "smoke_webkit", "smoke_local_only"];
  const groupOf = (name) => allBlocks.get(name)?.match(/^ {2}resource_group: *(\S+)/mu)?.[1];

  it.each(Object.entries(SLOT_OF))("%s has resource_group %s", (name, slot) => {
    expect(allBlocks.get(name), `${name} is not defined`).toBeDefined();
    expect(groupOf(name)).toBe(slot);
  });

  it("has exactly two distinct rig-slot-* names in the file", () => {
    const names = new Set(gitlabCi.match(/rig-slot-[A-Za-z0-9_-]+/gu) ?? []);
    expect([...names].sort()).toEqual(["rig-slot-chromium", "rig-slot-webkit"]);
  });

  it("shares one slot between rig_webkit, rig_webkit_phone and film_webkit and the other between the other four", () => {
    expect(groupOf("rig_webkit")).toBeDefined();
    expect(groupOf("film_webkit")).toBe(groupOf("rig_webkit"));
    expect(groupOf("rig_webkit_phone")).toBe(groupOf("rig_webkit"));
    const other = ["rig_chromium", "rig_firefox", "screens_chromium", "pocket_measure"].map(groupOf);
    expect(new Set(other).size).toBe(1);
    expect(other[0]).toBeDefined();
    expect(other[0]).not.toBe(groupOf("rig_webkit"));
  });

  it("gives no other job a rig-slot-* group", () => {
    for (const [name, block] of jobs) {
      if (name in SLOT_OF) continue;
      expect(block, `${name}: no rig slot`).not.toMatch(/^ {2}resource_group: *rig-slot-/mu);
    }
  });

  // #2166: each `smoke` chunk has its own group, so chunk 1 queues behind an earlier pipeline's chunk 1 only.
  it.each(STACK_JOBS)("%s keeps its own resource_group", (name) => {
    // #2166, #2165: the two chunked jobs have one group per chunk.
    expect(groupOf(name)).toBe(name === "smoke" ? "heavy-smoke-$CI_NODE_INDEX" : name === "smoke_webkit" ? "heavy-smoke_webkit-$CI_NODE_INDEX" : `heavy-${name}`);
  });

  it.each(STACK_JOBS)("%s caps the suite under its own timeout and names #1921", (name) => {
    const block = allBlocks.get(name);
    const jobMinutes = Number(block.match(/^ {2}timeout: (\d+)m$/mu)?.[1]);
    expect(jobMinutes, `${name}: timeout`).toBeGreaterThan(0);
    // smoke_local_only runs Playwright directly, not test-frontend.sh.
    const call = name === "smoke_local_only"
      ? String.raw`node node_modules\/@playwright\/test\/cli\.js test --config tests\/e2e\/playwright\.config\.ts`
      : String.raw`bash scripts\/test-frontend\.sh(?! --quarantine)(?=\s|$|\))`;
    const wrapped = block.match(new RegExp(String.raw`timeout -k 30s (\d+)m ${call}`, "mu"));
    expect(wrapped, `${name}: the suite call is wrapped in timeout -k 30s Nm`).not.toBeNull();
    expect(Number(wrapped[1]), `${name}: N at least 5 below the job timeout`).toBeLessThanOrEqual(jobMinutes - 5);
    expect(block, `${name}: failure message`).toMatch(/#1921[^\n]*starved|starved[^\n]*#1921/u);
  });

  it("makes show-stack-diagnostics.sh check the Docker daemon and say so (#1921)", () => {
    const script = readFileSync(new URL("./ci/show-stack-diagnostics.sh", import.meta.url), "utf8");
    expect(script).toMatch(/docker info/u);
    expect(script).toContain("Docker daemon lost during the job (#1921)");
  });

  it("bounds the daemon check, so a wedged daemon cannot hang show-stack-diagnostics.sh (#1921)", () => {
    const script = readFileSync(new URL("./ci/show-stack-diagnostics.sh", import.meta.url), "utf8");
    const bound = script.match(/^[^#\n]*\btimeout (?:-k \d+s? )?(\d+)s? docker info\b/mu);
    expect(bound, "docker info runs under timeout <N>").not.toBeNull();
    expect(Number(bound[1]), "N seconds").toBeLessThanOrEqual(30);
  });

  it.each(STACK_JOBS)("%s keeps the suite's exit code through the wrap and says starved only for 124 or 137 (#1921)", (name) => {
    const block = allBlocks.get(name);
    const call = "timeout -k 30s";
    const line = block
      .split("\n")
      .find((l) => !/^\s*#/u.test(l) && l.includes(call) && (name === "smoke_local_only" ? l.includes("playwright") : /test-frontend\.sh(?! --quarantine)/u.test(l)));
    expect(line, `${name}: wrapped suite call`).toBeDefined();
    const handler = line.slice(line.indexOf("||"));
    expect(line, `${name}: no || true on the suite call`).not.toMatch(/\|\|\s*(true|:)\b/u);
    expect(handler, `${name}: has a failure handler`).toMatch(/^\|\| \{/u);
    expect(handler, `${name}: handler passes the status on`).toMatch(/exit "\$rc"; ?\}\s*$/u);
    const starved = handler.indexOf("starved");
    expect(starved, `${name}: names starved`).toBeGreaterThan(-1);
    const guard = handler.match(/if \[ "\$rc" = 124 \] \|\| \[ "\$rc" = 137 \]; then/u);
    expect(guard, `${name}: starved only for 124 or 137`).not.toBeNull();
    expect(guard.index, `${name}: guard before the message`).toBeLessThan(starved);
    expect(handler.indexOf("fi;", starved), `${name}: message inside the if`).toBeGreaterThan(-1);
  });
});

// #1943 (owner decision 83a, note 68859): a smoke job's `timeout:` is its inner
// suite cap plus the 8-minute quarantine run that follows the gate.
describe("smoke job timeouts (#1943, owner decision 83a)", () => {
  const smokeJobNames = ["smoke", "smoke_webkit"];
  const timeoutText = (name) => allBlocks.get(name).match(/^ {2}timeout: (\S+)\s*$/mu)?.[1];
  // The suite's own cap: the `timeout -k 30s <N>m bash scripts/test-frontend.sh ||`
  // line. The quarantine run has `--quarantine` before its `||`, so it does not match.
  const innerCapMinutes = (name) => {
    const commands = allBlocks
      .get(name)
      .split("\n")
      .filter((line) => !/^\s*#/u.test(line))
      .join("\n");
    const match = commands.match(/timeout -k \S+ (\d+)m bash scripts\/test-frontend\.sh \|\|/u);
    return match ? Number(match[1]) : null;
  };

  it("sets each smoke job's timeout to its inner suite cap plus the 8-minute quarantine run", () => {
    for (const name of smokeJobNames) {
      const cap = innerCapMinutes(name);
      expect(cap, `${name}: no inner suite cap found in its script`).not.toBeNull();
      expect(timeoutText(name), name).toBe(`${cap + 8}m`);
    }
  });

  // #2165: smoke_webkit is two chunks, one per device; its suite cap is 12m, so its job limit 20m (the general rule, suite + 8, is kept).
  // #2166: smoke is two chunks and its suite cap goes from 35m to 25m, so its job limit from 43m to 33m.
  it("pins the smoke timeout to 33m and the smoke_webkit timeout to 20m (#1943, owner decision 83a; #2165, #2166)", () => {
    expect(timeoutText("smoke")).toBe("33m");
    expect(timeoutText("smoke_webkit")).toBe("20m");
  });

  it("does not describe the smoke timeout as 30m plus the quarantine run (#1943)", () => {
    const lines = allBlocks.get("smoke").split("\n");
    const at = lines.findIndex((line) => /^ {2}timeout: /u.test(line));
    expect(at, "smoke has a timeout line").toBeGreaterThan(-1);
    const comment = [];
    for (let i = at - 1; i >= 0 && /^ {2}#/u.test(lines[i]); i--) comment.unshift(lines[i]);
    expect(comment.join("\n")).not.toMatch(/30m \+ the quarantine run/u);
  });
});

/*
 * #2122: the release landing proves the browser checks, so a promotion needs no
 * separate browser run. An interim rule (it comes off when the #2128 chunk
 * skipping is live): a merge request into `dev` whose description has a
 * `Cut: release` line runs `smoke` and `screens_chromium` for real on its own
 * tree. GitLab cuts the description variable off at 2,700 characters, so a
 * truncated one fires the rule too (any doubt gives run). The rule sets
 * ORBIT_BROWSER_EVIDENCE on `build_image`, `smoke` and `screens_chromium` only,
 * and those jobs then pass the lane, system, ORBIT_E2E and ORBIT_WEB skips.
 * Rules are evaluated, job gates are run, as above.
 */
describe("the release landing runs the two browser jobs (#2122)", () => {
  const CUT_BODY = "Release v0.4.0.\n\nWhat changed:\n- one\n- two\n\nCut: release\n\nNotes below.";
  const landing = (description, extra = {}) => ({
    ...events.devMergeRequest,
    ...(description === undefined ? {} : { CI_MERGE_REQUEST_DESCRIPTION: description }),
    ...extra,
  });
  const EVIDENCE_JOBS = ["build_image", "smoke", "screens_chromium"];
  const NEVER_ON_LANDING = ["smoke_webkit", "smoke_local_only", ...NIGHTLY_ONLY_JOBS];
  const setsEvidence = (rule) => /ORBIT_BROWSER_EVIDENCE:\s*"?true"?/u.test(rule.variables ?? "");
  // The first rule that matches decides, variables and all, as in GitLab.
  function decision(name, env) {
    if (verdictOf(rulesOf("workflow"), env) === "never") return { verdict: "never", evidence: false };
    const rules = rulesOf(name);
    const first = rules.find((rule) => rule.if === undefined || evaluate(rule.if, env));
    return { verdict: verdictOf(rules, env), evidence: first !== undefined && setsEvidence(first) };
  }

  describe("which pipelines start the jobs", () => {
    it("runs smoke, screens_chromium and build_image on a merge request into dev with a `Cut: release` line, with the evidence variable", () => {
      for (const name of EVIDENCE_JOBS) {
        expect(decision(name, landing(CUT_BODY)), name).toEqual({ verdict: "run", evidence: true });
      }
    });

    it("starts none of the other browser jobs on that landing: no WebKit, local-only or rig job, no film", () => {
      for (const name of NEVER_ON_LANDING) {
        expect(jobVerdict(name, landing(CUT_BODY)), name).toBe("never");
      }
    });

    it.each([
      ["a line alone", "Cut: release"],
      ["the last line", "Body\nCut: release"],
      ["the first line", "Cut: release\nBody"],
      ["a line in the middle", CUT_BODY],
    ])("matches %s", (_name, description) => {
      expect(decision("smoke", landing(description))).toEqual({ verdict: "run", evidence: true });
      expect(decision("screens_chromium", landing(description))).toEqual({ verdict: "run", evidence: true });
    });

    it.each([
      ["no description", undefined],
      ["an empty description", ""],
      ["a near miss, `Cut: release-notes`", "Body\nCut: release-notes\nMore"],
      ["a longer word, `Cut: releases`", "Cut: releases"],
      ["the words inside a sentence", "Please do not Cut: release this yet."],
      ["the words after a bullet", "- Cut: release"],
      ["another case", "cut: release"],
      ["another cut", "Cut: batch"],
    ])("does not match %s, so neither job starts and no variable is set", (_name, description) => {
      for (const name of ["smoke", "screens_chromium"]) {
        expect(decision(name, landing(description)), name).toEqual({ verdict: "never", evidence: false });
      }
      expect(decision("build_image", landing(description)).evidence).toBe(false);
    });

    it("fires on a truncated description, whatever it holds, so a long release landing is never silently skipped", () => {
      for (const name of EVIDENCE_JOBS) {
        const env = landing("No cut line in the first 2,700 characters.", { CI_MERGE_REQUEST_DESCRIPTION_IS_TRUNCATED: "true" });
        expect(decision(name, env), name).toEqual({ verdict: "run", evidence: true });
      }
      for (const name of NEVER_ON_LANDING) {
        expect(jobVerdict(name, landing("x", { CI_MERGE_REQUEST_DESCRIPTION_IS_TRUNCATED: "true" })), name).toBe("never");
      }
    });

    it.each(["false", "", undefined])("does not fire when the truncated flag is %j", (flag) => {
      const env = landing("short", flag === undefined ? {} : { CI_MERGE_REQUEST_DESCRIPTION_IS_TRUNCATED: flag });
      expect(decision("smoke", env)).toEqual({ verdict: "never", evidence: false });
    });

    it("changes nothing for a merge request into any other branch, whatever its description", () => {
      const targets = ["batch-a", "batch-b", "preview", "main", "hotfix/x"];
      const marks = [
        { CI_MERGE_REQUEST_DESCRIPTION: CUT_BODY },
        { CI_MERGE_REQUEST_DESCRIPTION: "short", CI_MERGE_REQUEST_DESCRIPTION_IS_TRUNCATED: "true" },
      ];
      const everyJob = jobs.filter(([, block]) => /^ {2}stage: /mu.test(block)).map(([name]) => name);
      for (const target of targets) {
        const plain = { CI_PIPELINE_SOURCE: "merge_request_event", CI_MERGE_REQUEST_TARGET_BRANCH_NAME: target, CI_MERGE_REQUEST_SOURCE_BRANCH_NAME: "feature/x" };
        for (const mark of marks) {
          for (const name of everyJob) {
            expect(decision(name, { ...plain, ...mark }), `${name} into ${target}`).toEqual(decision(name, plain));
          }
        }
      }
    });

    it("changes nothing on the preview -> dev back-merge, a push to dev, the nightly or a pipeline started by hand", () => {
      const everyJob = jobs.filter(([, block]) => /^ {2}stage: /mu.test(block)).map(([name]) => name);
      const others = [
        { ...events.devMergeRequest, CI_MERGE_REQUEST_SOURCE_BRANCH_NAME: "preview" },
        events.devPush,
        events.nightly,
        { CI_PIPELINE_SOURCE: "web", CI_COMMIT_BRANCH: "dev" },
      ];
      for (const env of others) {
        for (const name of everyJob) {
          const marked = { ...env, CI_MERGE_REQUEST_DESCRIPTION: CUT_BODY, CI_MERGE_REQUEST_DESCRIPTION_IS_TRUNCATED: "true" };
          const { verdict } = decision(name, marked);
          expect(verdict, `${name} on ${JSON.stringify(env)}`).toBe(decision(name, env).verdict);
        }
      }
    });

    it("sets the variable on no pipeline but the landing: not on the nightly, a push or the promotion", () => {
      for (const env of [events.nightly, events.devPush, events.previewPush, events.mainPush, events.promotionMergeRequest, landing("short")]) {
        for (const name of EVIDENCE_JOBS) {
          expect(decision(name, env).evidence, `${name} on ${JSON.stringify(env)}`).toBe(false);
        }
      }
    });

    it("still starts every smoke job and screens_chromium for ci: acceptance, alone or with a Cut line", () => {
      for (const labels of ["ci: acceptance", "bug,ci: acceptance"]) {
        for (const description of [undefined, CUT_BODY]) {
          const env = landing(description, { CI_MERGE_REQUEST_LABELS: labels });
          for (const name of ["smoke", "smoke_webkit", "screens_chromium"]) {
            expect(decision(name, env).verdict, `${name} with ${labels}`).toBe("run");
          }
        }
      }
    });

    it("starts the same jobs for a landing whose merge request into dev comes from a release branch", () => {
      const env = landing(CUT_BODY, { CI_MERGE_REQUEST_SOURCE_BRANCH_NAME: "release/v0.4.0" });
      for (const name of EVIDENCE_JOBS) expect(decision(name, env), name).toEqual({ verdict: "run", evidence: true });
    });
  });

  describe("rule lists", () => {
    const suiteRules = () => listRules(allBlocks.get(".browser_suite_rules").split("\n").slice(1), 2);

    it("gives smoke its own list: the shared browser-suite list plus one rule that sets the variable, before the dev skip", () => {
      const own = rulesOf("smoke");
      const added = own.filter(setsEvidence);
      expect(added, "smoke has no rule that sets ORBIT_BROWSER_EVIDENCE").toHaveLength(1);
      expect(own.filter((rule) => !setsEvidence(rule))).toEqual(suiteRules());
      const skip = own.findIndex((rule) => /ci:\[ \]acceptance/u.test(rule.if ?? "") && rule.when === "never");
      expect(skip, "the dev skip rule").toBeGreaterThan(-1);
      expect(own.indexOf(added[0])).toBeLessThan(skip);
    });

    it("leaves the one WebKit smoke job (#2165) on the shared list, without the rule", () => {
      for (const name of ["smoke_webkit"]) {
        expect(rulesOf(name).some(setsEvidence), name).toBe(false);
        expect(rulesOf(name), name).toEqual(suiteRules());
      }
    });

    it("puts the rule before the dev skip in screens_chromium and before the rehearsal rules in build_image", () => {
      const screens = rulesOf("screens_chromium");
      const at = screens.findIndex(setsEvidence);
      expect(at, "screens_chromium has no such rule").toBeGreaterThan(-1);
      expect(at).toBeLessThan(screens.findIndex((rule) => /ci:\[ \]acceptance/u.test(rule.if ?? "") && rule.when === "never"));
      const build = rulesOf("build_image");
      const first = build.findIndex(setsEvidence);
      expect(first, "build_image has no such rule").toBeGreaterThan(-1);
      expect(first).toBeLessThan(build.findIndex((rule) => /ORBIT_BUILD_FOR_REHEARSAL/u.test(rule.variables ?? "")));
    });

    it("sets ORBIT_BROWSER_EVIDENCE by rules on exactly three jobs: build_image, smoke and screens_chromium", () => {
      const setting = jobs.filter(([name]) => rulesOf(name).some(setsEvidence)).map(([name]) => name);
      expect(setting.sort()).toEqual([...EVIDENCE_JOBS].sort());
    });

    it("keeps the rule marked as interim, tied to #2128 and the Cut: release line", () => {
      const text = gitlabCi;
      const at = text.search(/ORBIT_BROWSER_EVIDENCE: "true"/u);
      expect(at, "no rule sets the variable").toBeGreaterThan(-1);
      const around = text.slice(Math.max(0, at - 2500), at + 200);
      expect(around).toMatch(/#2128/u);
      expect(around).toMatch(/Cut: release/u);
      expect(around).toMatch(/interim|temporary|comes off/iu);
    });
  });

  describe("what the three jobs do with the variable (run, not read)", () => {
    const helpers = hiddenBlockScript(".reach_helpers");
    const admits = (job, environment) => {
      const result = spawnSync("sh", ["-c", `${helpers}\norbit_lane_admits ${job}`], {
        encoding: "utf8",
        env: { PATH: process.env.PATH, ...environment },
      });
      return { admitted: result.status === 0, output: result.stdout.trim() };
    };
    const ON = { ORBIT_BROWSER_EVIDENCE: "true" };
    const NARROW = [CI_LANE.CI, CI_LANE.IGNORE_POLICY, "no_change"];

    it.each(EVIDENCE_JOBS)("admits %s in the ci, ignore_policy and no_change lanes with the variable, and not without it", (job) => {
      for (const lane of NARROW) {
        expect(admits(job, { ...ON, ORBIT_LANE: lane }).admitted, `${job} in ${lane} with it`).toBe(true);
        expect(admits(job, { ORBIT_LANE: lane }).admitted, `${job} in ${lane} without it`).toBe(false);
      }
    });

    it("still refuses every other job in those lanes, even with the variable", () => {
      for (const lane of NARROW) {
        for (const job of ["acceptance", "smoke_webkit", "smoke_local_only", "integration", "repair_journeys", "rig_chromium", "build_launcher", "record_image"]) {
          const { admitted, output } = admits(job, { ...ON, ORBIT_LANE: lane });
          expect(admitted, `${job} in ${lane}`).toBe(false);
          expect(output, `${job} in ${lane}`).toMatch(/^skipped: /u);
        }
      }
    });

    it("still skips the three jobs in the nightly lanes when the variable is set: the nightly cases come first", () => {
      for (const lane of ["nightly_idle", "nightly_yield"]) {
        for (const job of EVIDENCE_JOBS) {
          const { admitted, output } = admits(job, { ...ON, ORBIT_LANE: lane });
          expect(admitted, `${job} in ${lane}`).toBe(false);
          expect(output, `${job} in ${lane}`).toMatch(/^skipped: /u);
        }
      }
    });

    it("lets the system gate pass with the variable when no system risk changed, and still skips without it", () => {
      const environment = { CI_MERGE_REQUEST_TARGET_BRANCH_NAME: "dev", ORBIT_LANE: "full", ORBIT_SYSTEM: "false" };
      const on = runSystemLaneGate({ ...environment, ...ON });
      expect(on).not.toContain("skipped");
      expect(on).toContain("REACHED_AFTER_GATE");
      const off = runSystemLaneGate(environment);
      expect(off).toContain("skipped: no system-risk change");
      expect(off).not.toContain("REACHED_AFTER_GATE");
    });

    it.each([".build_image", "smoke"])("%s runs the system gate in its script, so the variable reaches it", (name) => {
      expect(scriptItems(name)).toContain("*system_lane_gate");
    });

    // The jobs' own skip blocks, run: the `if` that prints `skipped:` and exits.
    const skipBlock = (name, variable) => {
      const item = scriptItems(name).find((text) => text.includes(`${variable}:-`));
      expect(item, `${name} has no ${variable} check`).toBeDefined();
      const lines = item.split("\n");
      const start = lines.findIndex((line) => line.includes(`${variable}:-`));
      const end = lines.findIndex((line, index) => index > start && /^\s*fi\s*$/u.test(line));
      return lines.slice(start, end + 1).join("\n");
    };
    const runSkip = (name, variable, environment) => {
      const result = spawnSync("sh", ["-c", `${helpers}\n${skipBlock(name, variable)}\necho REACHED_THE_SUITE`], {
        encoding: "utf8",
        env: { PATH: process.env.PATH, ...environment },
      });
      return result.stdout;
    };

    it.each([
      ["smoke", "ORBIT_E2E"],
      ["screens_chromium", "ORBIT_WEB"],
    ])("%s does not skip on %s=false with the variable, and still skips without it", (name, variable) => {
      const on = runSkip(name, variable, { ...ON, [variable]: "false" });
      expect(on).toContain("REACHED_THE_SUITE");
      expect(on).not.toContain("skipped:");
      const off = runSkip(name, variable, { [variable]: "false" });
      expect(off).toContain("skipped:");
      expect(off).not.toContain("REACHED_THE_SUITE");
    });

    it.each(["smoke", "screens_chromium"])("%s still stands on an earlier run when the reuse gate has a verdict, with the variable and a narrow lane", (name) => {
      // The real script items up to the reuse gate, with the gate's script
      // replaced by a stand-in that says it found a verdict.
      const known = { reach_helpers: hiddenBlockScript(".reach_helpers"), system_lane_gate: hiddenBlockScript(".system_lane_gate"), reuse_gate: hiddenBlockScript(".reuse_gate"), hotfix_promoted_skip: hiddenBlockScript(".hotfix_promoted_skip") };
      const items = scriptItems(name);
      const stop = items.findIndex((item) => item.trim() === "*reuse_gate");
      expect(stop, `${name} has no *reuse_gate`).toBeGreaterThan(-1);
      const prefix = items
        .slice(0, stop + 1)
        .map((item) => {
          const alias = /^\*(\w+)$/u.exec(item.trim());
          if (alias) return known[alias[1]] ?? ":";
          return item;
        })
        .join("\n");
      const directory = mkdtempSync(join(tmpdir(), "orbit-evidence-reuse-"));
      try {
        mkdirSync(join(directory, "scripts", "ci"), { recursive: true });
        writeFileSync(join(directory, "scripts", "ci", "reuse-gate.sh"), "echo 'Standing on job 12 from pipeline 3: key k unchanged'\nexit 0\n");
        const result = spawnSync("sh", ["-c", `${prefix}\necho REACHED_THE_WORK`], {
          cwd: directory,
          encoding: "utf8",
          env: { PATH: process.env.PATH, ...ON, ORBIT_LANE: "ci", CI_JOB_NAME: name, ORBIT_SYSTEM: "false" },
        });
        expect(result.stdout).toContain("Standing on job");
        expect(result.stdout).not.toContain("REACHED_THE_WORK");
        expect(result.stdout).not.toContain("skipped:");
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    });
  });
});
