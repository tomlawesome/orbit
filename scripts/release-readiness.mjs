#!/usr/bin/env node
// Release readiness (#1860): every check a promotion into `preview` or `main`
// can be judged by before it starts, run in one go, never stopping at the first
// failure, ending with the full list of what to fix.
//
// Usage: node scripts/release-readiness.mjs --target preview|main [--remote <name>]
//
// The `release_readiness` job runs this first on every promotion merge request
// (.gitlab-ci.yml), and every other job there waits for it. Run it locally
// before opening a promotion (docs/releasing.md, "What you do, in short").
//
// runReadiness() takes everything outside the repository folder -- git, the
// registry, the GitLab and GitHub APIs, the environment, the other scripts --
// as `lookups`, so the checks are tested with stubs
// (scripts/release-readiness.test.mjs). `realLookups()` below wires the real
// ones, reusing the scripts that already decide each question rather than
// copying their logic. A lookup may throw: its check then fails with the
// error's message, and every other check still runs.
//
// The release record (owner design ruling on #1860, 2026-11-16): a DCO-style
// sign-off bound to the guide's content. docs/releases/vX.Y.Z.md carries
// `version:`, `guide-blob:` (git blob id of docs/releasing.md), `guide-commit:`
// (for people; not verified), one `step N:` line per numbered step of the
// guide's "What you do, in short", and a `Signed-off-by: <name>` line, a name
// only (the private-details hook refuses an email), that must equal the author
// name and a Signed-off-by trailer of the last commit touching the record. Template: docs/releases/TEMPLATE.md.
//
// No credential's value is ever printed. Every network call and child process
// has a time limit; running out of time fails that check.
import { spawnSync } from "node:child_process";
import { ORBIT_DIGEST_TOKEN_PATTERN } from "./release-metadata-patterns.mjs";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { plainLog } from "./ci/nightly-browsers.mjs";
import { parseVersion, retractedTagList } from "./calculate-version.mjs";
import { UPGRADE_CELLS } from "./ci/upgrade-cell-key.mjs";
import { blockedFromMap, isBlockedStartingRelease, sameBlockedFrom, stableReleases } from "./ci/upgrade-versions.mjs";
import { EXIT_ONLY_PACKAGE_UPDATES, PACKAGE_UPDATE_MARKER } from "./sidecar-pins.mjs";
import { FETCH_TIMEOUT_MS, MAX_JSON_BYTES, errorText, fetchJson } from "./bounded-fetch.mjs";
import { CI_COMPOSE_FILES, browserUnreachable, composeServiceChange } from "./classify-changed-paths.mjs";

const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url));

export const PREVIEW_CHECKS = Object.freeze([
  "version",
  "tag-free",
  "changelog",
  "in-app-notes",
  "contains-target",
  "base-image",
  "sidecar-pins",
  "upgrade-matrix",
  "slow-gates-green",
  "release-record",
]);
export const MAIN_CHECKS = Object.freeze([
  "tag-free",
  "changelog",
  "in-app-notes",
  "release-record",
  "main-tree-equals-preview",
  "ghcr-image",
  "evidence-window",
  "upgrade-proof",
]);

/**
 * The jobs that must be green before a promotion into preview, in two kinds
 * judged separately (#1953, ADR-0050): the browser gates may stand on an
 * earlier dev pipeline whose tree differs only in paths the browsers cannot
 * reach; the fast gates need a dev pipeline with exactly the source tree.
 */
export const BROWSER_GATES = Object.freeze(["screens_chromium", "smoke"]);
// Every test chunk runs before `fast_coverage`, which fails unless each one that
// writes coverage is green (#2128): it stands for them all.
export const FAST_GATES = Object.freeze(["fast_coverage"]);
export const SLOW_GATES = Object.freeze([...BROWSER_GATES, ...FAST_GATES]);
// Time limits (#1860 review): a hung registry, API or script fails its check.
export const SCRIPT_TIMEOUT_MS = 10 * 60 * 1000;
export const GIT_TIMEOUT_MS = 2 * 60 * 1000;
export { FETCH_TIMEOUT_MS, MAX_JSON_BYTES, fetchJson };
// The GitHub mirror whose owner holds GHCR's image and the handoff repository.
export const GITHUB_REPOSITORY = "tomlawesome/orbit";
export const EVIDENCE_WINDOW_DAYS = 7;
// How far back slow-gates evidence is listed (#2122): pages of this size, up
// to the cap per list, stopping at the first page that reaches past the window.
export const PIPELINE_PAGE_SIZE = 100;
export const PIPELINE_LIST_CAP = 200;
export const GUIDE_PATH = "docs/releasing.md";
export const RECORD_DIR = "docs/releases";
export const GUIDE_CHANGED = "guide changed; re-read docs/releasing.md and regenerate the record";

const STEP_STATUSES = new Set(["done", "not-needed", "after-merge"]);

// --- checks -----------------------------------------------------------------

function readRepoFile(repoDir, path) {
  const full = join(repoDir, path);
  return existsSync(full) ? readFileSync(full, "utf8") : null;
}

/** The release-notes.mjs verdict on the version's section, plus the heading's date and Unreleased. */
function checkChangelog(repoDir, version) {
  const bare = version.replace(/^v/u, "");
  const path = join(repoDir, "CHANGELOG.md");
  const problems = [];
  const notes = spawnSync(process.execPath, [join(SCRIPTS_DIR, "release-notes.mjs"), version, "--changelog", path], {
    encoding: "utf8",
    timeout: GIT_TIMEOUT_MS,
  });
  if (notes.error) throw new Error(`scripts/release-notes.mjs did not finish: ${notes.error.message}`);
  if (notes.status !== 0) {
    const said = (notes.stderr || "").trim().replace(/^release-notes: /u, "");
    problems.push(`${said || "scripts/release-notes.mjs refused"}: rename "## Unreleased" to "## [${bare}] - YYYY-MM-DD" on dev and fill it`);
  }
  const text = readRepoFile(repoDir, "CHANGELOG.md") ?? "";
  const lines = text.split(/\r?\n/u);
  const heading = lines.find((line) => line.startsWith(`## [${bare}]`));
  if (heading && !new RegExp(`^## \\[${bare.replaceAll(".", "\\.")}\\] - \\d{4}-\\d{2}-\\d{2}\\s*$`, "u").test(heading)) {
    problems.push(`the heading "${heading.trim()}" is not "## [${bare}] - YYYY-MM-DD"`);
  }
  lines.forEach((line, index) => {
    if (!/^## \[?unreleased\]?\s*$/iu.test(line)) return;
    let end = lines.findIndex((other, at) => at > index && other.startsWith("## "));
    if (end === -1) end = lines.length;
    if (lines.slice(index + 1, end).some((other) => other.trim() !== "")) {
      problems.push(`"${line.trim()}" still holds entries: move them into the ${bare} section (or out of this release) on dev`);
    }
  });
  return problems.length === 0
    ? { ok: true, message: `CHANGELOG.md has a filled ## [${bare}] section and no unreleased entries` }
    : { ok: false, message: `CHANGELOG.md: ${problems.join("; ")}` };
}

function checkInAppNotes(repoDir, version) {
  const file = `src/release-notes/${version}.ts`;
  const fix = `write ${file} and register it in src/release-notes/index.ts (import its notes and add them to releaseNotes) on dev`;
  if (readRepoFile(repoDir, file) === null) return { ok: false, message: `${file} is missing: ${fix}` };
  const index = readRepoFile(repoDir, "src/release-notes/index.ts");
  if (index === null) return { ok: false, message: `src/release-notes/index.ts is missing: ${fix}` };
  const escaped = version.replaceAll(".", "\\.");
  const imported = new RegExp(
    `import\\s*\\{\\s*notes\\s+as\\s+([A-Za-z_$][\\w$]*)\\s*\\}\\s*from\\s*["']\\./${escaped}(?:\\.(?:ts|js))?["']`,
    "u",
  ).exec(index);
  if (!imported) return { ok: false, message: `src/release-notes/index.ts does not import ./${version}: ${fix}` };
  const list = /export\s+const\s+releaseNotes\b[^=]*=\s*\[([^\]]*)\]/u.exec(index);
  const names = list ? list[1].split(",").map((name) => name.trim()).filter(Boolean) : [];
  if (!names.includes(imported[1])) {
    return { ok: false, message: `src/release-notes/index.ts imports ${imported[1]} but does not list it in releaseNotes: ${fix}` };
  }
  return { ok: true, message: `${file} exists and is listed in releaseNotes` };
}

function checkUpgradeMatrix(state) {
  const problems = [];
  const updateFrom = Array.isArray(state.updateFrom) ? state.updateFrom : [];
  // The newest stable tags less any blocked starting release (#2113), which
  // updateFrom leaves out with no older release in its place.
  const newestStable = Array.isArray(state.newestStable) ? state.newestStable : [];
  const newest = newestStable.filter((tag) => !isBlockedStartingRelease(tag));
  if (newestStable.length === 0 || updateFrom.join() !== newest.join()) {
    problems.push(
      `updateFrom ${JSON.stringify(updateFrom)} is not the newest stable tags less blocked starting releases ${JSON.stringify(newest)}: fetch every tag (git fetch --tags), and check scripts/retracted-tags.json and BLOCKED_STARTING_RELEASES in scripts/ci/upgrade-versions.mjs`,
    );
  }
  // blockedFrom (#2113 note 86732): each blocked release among the stable tags
  // mapped to its stop. The live lookup always gives both fields (null when the
  // line is missing, which fails); a lookup without them checks updateFrom only.
  if ("blockedFrom" in state || "releases" in state) {
    const releases = Array.isArray(state.releases) ? state.releases : newestStable;
    const expected = blockedFromMap(releases);
    if (!sameBlockedFrom(state.blockedFrom, expected)) {
      problems.push(
        `blockedFrom ${JSON.stringify(state.blockedFrom ?? null)} is not each blocked starting release among the stable tags mapped to its stop ${JSON.stringify(expected)}: fetch every tag (git fetch --tags), and check BLOCKED_STARTING_RELEASES in scripts/ci/upgrade-versions.mjs`,
      );
    }
  }
  return problems.length === 0
    ? { ok: true, message: `upgrade matrix will run, updating from ${updateFrom.join(", ")}` }
    : { ok: false, message: problems.join("; ") };
}

/**
 * Judges the upgrade-proof lookup (#2152): `{ cells: [{ name, ok, reason }] }`,
 * one entry for each of UPGRADE_CELLS. It passes only when every cell is there
 * once with `ok` exactly true; anything else, an unexpected or doubled entry
 * included, fails, naming each cell at fault and why.
 */
function checkUpgradeProof(proof) {
  const pipelineId = isIdValue(proof?.pipeline) ? `pipeline ${proof.pipeline}` : "the promotion's pipeline";
  const entries = proof !== null && typeof proof === "object" && Array.isArray(proof.cells) ? proof.cells : null;
  const problems = [];
  if (entries === null) problems.push("the lookup gave no list of cells");
  const known = new Set(UPGRADE_CELLS.map(({ name }) => name));
  for (const cell of UPGRADE_CELLS) {
    const own = (entries ?? []).filter((entry) => entry?.name === cell.name);
    if (own.length === 1 && own[0].ok === true) continue;
    const why = own.length === 1 ? own[0].reason : own.length === 0 ? "no verdict for this cell" : `${own.length} verdicts for this cell, not one`;
    problems.push(`${cell.name}: ${typeof why === "string" && why !== "" ? why : "not proven"}`);
  }
  const stray = (entries ?? []).filter((entry) => !known.has(entry?.name));
  if (stray.length > 0) problems.push(`${stray.length} verdict(s) for cells that are not upgrade cells`);
  return problems.length === 0
    ? { ok: true, message: `all ${UPGRADE_CELLS.length} upgrade cells show a pass on the promotion, or on a pass it stands on` }
    : { ok: false, message: `${problems.join("; ")}. Retry the job in ${pipelineId} (retry build_image first if its image has expired). Make a new promotion if the job is missing, skips again, or ran for another release. Then run this check again` };
}

const isIdValue = (value) => Number.isSafeInteger(value) && value > 0;

const NO_SLOW_GATES_PIPELINE =
  "no dev pipeline (nightly or merge request) has the same tree as the source branch, so screens_chromium, smoke and fast_coverage are unproven for it: run a pipeline on dev with ORBIT_NIGHTLY_BROWSERS=true (or wait for the nightly, or put `Cut: release` on the landing) on this exact commit, then re-run this check";

// A parallel job is named "name i/n"; every shard counts.
const jobBase = (name) => String(name).replace(/ \d+\/\d+$/u, "");
const ranGates = (jobs, gates) => gates.every((gate) => jobs.some((job) => jobBase(job.job) === gate));
const listed = (names) => (names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names.join(""));
const pipelineText = (pipeline) => `pipeline ${pipeline.id} (${pipeline.url})`;

function isSettled(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    value.pipeline !== null &&
    typeof value.pipeline === "object" &&
    Array.isArray(value.jobs)
  );
}

/**
 * What is wrong with the gates on one settled pipeline, as short phrases. With
 * `rig` (the browser gates) a job that failed with allow_failure true, the
 * quarantine exit (#2129), counts as passed and is named in `quarantined`.
 */
function gateProblems(jobs, gates, { rig }, quarantined = []) {
  const problems = [];
  const quarantine = (job) => rig && job.status === "failed" && job.allow_failure === true;
  for (const gate of gates) {
    const runs = jobs.filter((job) => jobBase(job.job) === gate);
    if (runs.length === 0) problems.push(`${gate} did not run`);
    else {
      quarantined.push(...runs.filter(quarantine).map((job) => job.job));
      const bad = runs.filter((job) => job.status !== "success" && !quarantine(job));
      if (bad.length > 0) problems.push(`${gate} is ${[...new Set(bad.map((job) => job.status))].join("/")}`);
    }
  }
  if (rig) {
    for (const job of jobs) {
      if (!/^rig_/u.test(jobBase(job.job)) || job.status !== "failed") continue;
      if (quarantine(job)) quarantined.push(job.job);
      else problems.push(`${job.job} failed`);
    }
  }
  return problems;
}

/**
 * Judges the slow-gates lookup: `{ browser, fast, rejected, unread }`, each
 * settled kind naming the pipeline it stands on (#1953 build note). Anything
 * else, a missing `unread` key included, is "no pipeline found".
 */
function checkSlowGates(gates) {
  const shaped =
    gates !== null &&
    typeof gates === "object" &&
    !Array.isArray(gates) &&
    ["browser", "fast", "rejected", "unread"].every((key) => Object.hasOwn(gates, key)) &&
    (gates.browser === null || isSettled(gates.browser)) &&
    (gates.fast === null || isSettled(gates.fast));
  if (!shaped) return { ok: false, message: NO_SLOW_GATES_PIPELINE };
  const { browser, fast, rejected, unread } = gates;
  const rejectedText =
    rejected && typeof rejected === "object" && rejected.pipeline
      ? `the newest earlier dev pipeline, ${pipelineText(rejected.pipeline)} at ${rejected.pipeline.sha}, was not accepted for the browser gates because ${rejected.reaching} can reach them`
      : null;
  // #1953 ruling (note 74840): a newer dev run whose commit is not in the
  // checkout cannot be judged, so the check fails closed at it.
  const unreadText =
    unread && typeof unread === "object" && unread.pipeline
      ? `dev ${pipelineText(unread.pipeline)} at ${unread.pipeline.sha} is a newer run this check cannot read, because its commit is not in this checkout, and the check does not look past a run it cannot read (ADR-0050); fetch dev`
      : null;
  if (!browser && !fast) {
    const extra = [rejectedText, unreadText].filter(Boolean);
    return { ok: false, message: [NO_SLOW_GATES_PIPELINE, ...extra].join("; ") };
  }

  const failures = [];
  const quarantined = [];
  if (browser) {
    const problems = gateProblems(browser.jobs, BROWSER_GATES, { rig: true }, quarantined);
    if (problems.length > 0) failures.push(`${pipelineText(browser.pipeline)}, accepted for ${listed(BROWSER_GATES)}, is not green: ${problems.join(", ")}`);
  }
  if (fast) {
    const problems = gateProblems(fast.jobs, FAST_GATES, { rig: false });
    if (problems.length > 0) failures.push(`${pipelineText(fast.pipeline)}, accepted for ${listed(FAST_GATES)}, is not green: ${problems.join(", ")}`);
  }
  const unproven = [];
  if (!browser) {
    unproven.push(
      unreadText
        ? `${listed(BROWSER_GATES)} are unproven: ${unreadText}${rejectedText ? `; ${rejectedText}` : ""}`
        : `${listed(BROWSER_GATES)} are unproven: no dev pipeline has this tree, or an earlier one from the last ${EVIDENCE_WINDOW_DAYS} days differing only in paths the browsers cannot reach (ADR-0050), and ran them; run a pipeline on dev with ORBIT_NIGHTLY_BROWSERS=true (or wait for the nightly, or put \`Cut: release\` on the landing)${rejectedText ? `; ${rejectedText}` : ""}`,
    );
  }
  if (!fast) {
    unproven.push(`${listed(FAST_GATES)} is unproven: no dev pipeline with exactly this tree ran them; run a pipeline on dev on this exact commit`);
  }
  if (failures.length > 0 || unproven.length > 0) {
    const parts = [];
    if (failures.length > 0) parts.push(`${failures.join("; ")}. Fix it on dev and re-run the nightly browser pipeline on the new commit`);
    if (unproven.length > 0) parts.push(`${unproven.join("; ")}, then re-run this check`);
    return { ok: false, message: parts.join(". ") };
  }
  const quarantineNote = quarantined.length > 0 ? `; ${[...new Set(quarantined)].join(", ")} passed with quarantined failures (allow_failure)` : "";
  if (browser.match === "exact") {
    return { ok: true, message: `screens_chromium, smoke and fast_coverage are green on a dev pipeline with this tree${quarantineNote}` };
  }
  const paths = Array.isArray(browser.unreachable) ? browser.unreachable : [];
  return {
    ok: true,
    message: `${listed(BROWSER_GATES)} are green on the earlier ${browser.mergeRequest === true ? "merge request pipeline into dev, " : "dev "}${pipelineText(browser.pipeline)} at ${browser.pipeline.sha}, whose tree differs from this one only in paths the browsers cannot reach (ADR-0050): ${paths.join(", ")}; ${listed(FAST_GATES)} is green on dev ${pipelineText(fast.pipeline)} with this tree${quarantineNote}`,
  };
}

function checkReleaseRecord(version, record, guideBlob, guideSteps) {
  const path = `${RECORD_DIR}/${version}.md`;
  if (!record || record.exists !== true) {
    return {
      ok: false,
      message: `${path} is missing: read docs/releasing.md, copy docs/releases/TEMPLATE.md, fill one line per step and commit it with git commit --trailer "Signed-off-by: <your name>"`,
    };
  }
  const problems = [...(Array.isArray(record.problems) ? record.problems : [])];
  if (record.signed !== true) {
    problems.push(
      'it is not signed: its Signed-off-by line (a name, no email) must equal the author name and the Signed-off-by trailer of the last commit touching it (git commit --trailer "Signed-off-by: <your name>")',
    );
  }
  if (record.guideCommit !== guideBlob) problems.push(GUIDE_CHANGED);
  const steps = Array.isArray(record.steps) ? record.steps.map(String) : [];
  const missing = guideSteps.filter((step) => !steps.includes(step));
  const extra = [...new Set(steps.filter((step) => !guideSteps.includes(step)))];
  if (extra.length > 0) problems.push(`it lists step(s) ${extra.join(", ")}, which the guide does not have: one line per guide step, no more`);
  if (missing.length > 0) problems.push(`it leaves out guide step(s) ${missing.join(", ")}`);
  const doubled = guideSteps.filter((step) => steps.filter((other) => other === step).length > 1);
  if (doubled.length > 0) problems.push(`it lists guide step(s) ${doubled.join(", ")} more than once`);
  const order = steps.filter((step) => guideSteps.includes(step));
  if (missing.length === 0 && doubled.length === 0 && order.join() !== guideSteps.join()) {
    problems.push(`its steps are not in the guide's order (${guideSteps.join(", ")})`);
  }
  return problems.length === 0
    ? { ok: true, message: `${path} is signed, names the current docs/releasing.md and covers every step` }
    : { ok: false, message: `${path}: ${problems.join("; ")}` };
}

function checkGhcr(state, version) {
  const problems = [];
  if (state?.shaTag !== true) problems.push("GHCR has no :sha-<preview tip> image: the preview push's publish_channel/handoff did not reach GHCR (#1821); fix the GitHub publish-from-gitlab run first");
  if (state?.previewTag !== true) problems.push("GHCR :preview does not point at :sha-<preview tip>: preview has moved on or the publish did not finish");
  if (state?.handoff !== true) problems.push("the handoff-<preview tip> release is missing from the handoff repository: retry handoff_to_github on the preview push pipeline (#1824)");
  return problems.length === 0
    ? { ok: true, message: `GHCR holds the preview image for ${version} and the handoff release exists` }
    : { ok: false, message: problems.join("; ") };
}

/**
 * The "tag-free" check, shared with the hotfix merge request's `hotfix_tag_free`
 * job (#2066): `{ ok, message }`, false when `lookups.tagExists(tag)` says the
 * GitLab tag is already taken.
 */
export async function checkTagFree(tag, lookups) {
  return (await lookups.tagExists(tag))
    ? { ok: false, message: `the GitLab tag ${tag} already exists: this version has shipped. Fetch the tags (git fetch --tags) and recompute` }
    : { ok: true, message: `the tag ${tag} is free` };
}

/**
 * Runs every check for `target` ("preview" or "main") and returns
 * `{ ok, target, version, results: [{ id, ok, message }] }`. Never throws for
 * a failing lookup: that check fails, naming the error, and the rest run.
 */
export async function runReadiness({ target, repoDir, lookups }) {
  if (target !== "preview" && target !== "main") throw new Error("target must be preview or main");
  const ids = target === "preview" ? PREVIEW_CHECKS : MAIN_CHECKS;

  let version = null;
  let versionError = null;
  try {
    version = String(await lookups.version()).trim();
    if (!parseVersion(version)) {
      versionError = `the computed version "${version}" is not vX.Y.Z`;
      version = null;
    }
  } catch (error) {
    versionError = errorText(error);
  }
  const needVersion = () => {
    if (!version) throw new Error(`cannot check without a version (${versionError}); fix the "version" check first`);
    return version;
  };

  const checks = {
    version: async () => {
      if (!version) {
        return {
          ok: false,
          message: `scripts/calculate-version.mjs --channel preview gave no valid version: ${versionError}. Fix scripts/release-line.json or fetch the tags`,
        };
      }
      return { ok: true, message: `the release is ${version}` };
    },
    "tag-free": async () => checkTagFree(needVersion(), lookups),
    changelog: async () => checkChangelog(repoDir, needVersion()),
    "in-app-notes": async () => checkInAppNotes(repoDir, needVersion()),
    "contains-target": async () =>
      (await lookups.containsTarget())
        ? { ok: true, message: "the source branch contains the target branch" }
        : {
            ok: false,
            message: "the source branch does not contain the target branch, so the semi-linear merge would be refused: merge preview into dev first (the preview -> dev back-merge), then promote from the new dev tip",
          },
    "base-image": async () =>
      (await lookups.baseImageCurrent())
        ? { ok: true, message: "the base image pin is current" }
        : {
            ok: false,
            message: "the base image pin is not current (scripts/check-base-image-current.sh): re-pin the Dockerfile's FROM on dev, or rebuild orbit-base-image, then re-run",
          },
    "sidecar-pins": async () => {
      const current = await lookups.sidecarPinsCurrent();
      // #1996: a lookup may report `{ packageUpdates }` -- unexcepted package
      // updates inside unmoved tags and nothing else -- which passes with a
      // warning. `true` is current and anything else fails, as before.
      if (current && typeof current === "object" && Array.isArray(current.packageUpdates) && current.packageUpdates.length > 0) {
        const named = current.packageUpdates.map((update) => `${update.package} ${update.installedVersion} -> ${update.availableVersion} in ${update.image}`).join("; ");
        return {
          ok: true,
          warning: true,
          message: `WARNING: ${current.packageUpdates.length} package update(s) inside unmoved pinned tags have no named exception: ${named}. The pinned images are unchanged, so this does not block the promotion (the image scan blocks known vulnerabilities); the scheduled sidecar freshness check will fail until each has a stale-package exception in .github/supply-chain-policy.json`,
        };
      }
      return current === true
        ? { ok: true, message: "the sidecar pins are current" }
        : {
            ok: false,
            message: "the sidecar pins are not current (node scripts/sidecar-pins.mjs check --packages): run node scripts/sidecar-pins.mjs sync on dev and merge the re-pin",
          };
    },
    "upgrade-proof": async () => checkUpgradeProof(await lookups.upgradeProof()),
    "upgrade-matrix": async () => checkUpgradeMatrix((await lookups.upgradeMatrix()) ?? {}),
    "slow-gates-green": async () => checkSlowGates(await lookups.slowGates()),
    "release-record": async () => {
      const tag = needVersion();
      const [record, guideBlob, guideSteps] = await Promise.all([
        lookups.releaseRecord(tag),
        lookups.guideCommit(),
        lookups.guideSteps(),
      ]);
      return checkReleaseRecord(tag, record, guideBlob, (guideSteps ?? []).map(String));
    },
    "main-tree-equals-preview": async () =>
      (await lookups.mainTreeEqualsPreview())
        ? { ok: true, message: "main is contained in preview and the merge result's files equal the preview tip's" }
        : {
            ok: false,
            message: "the merge into main would not have the tested preview tip's files: merge main into preview first (the main -> preview back-merge) and let preview's pipeline publish again",
          },
    "ghcr-image": async () => checkGhcr(await lookups.ghcrImage(), needVersion()),
    "evidence-window": async () => {
      const age = Number(await lookups.evidenceAgeDays());
      if (!Number.isFinite(age)) throw new Error("the evidence age could not be read");
      return age <= EVIDENCE_WINDOW_DAYS
        ? { ok: true, message: `the preview tip's validation evidence is ${age.toFixed(1)} days old` }
        : {
            ok: false,
            message: `the preview tip's validation evidence is ${age.toFixed(1)} days old, past the ${EVIDENCE_WINDOW_DAYS}-day window: re-run the preview push pipeline to re-validate before promoting`,
          };
    },
  };

  const results = [];
  for (const id of ids) {
    try {
      const { ok, message, warning } = await checks[id]();
      results.push({ id, ok: ok === true, message: String(message), ...(ok === true && warning === true ? { warning: true } : {}) });
    } catch (error) {
      results.push({ id, ok: false, message: `could not check: ${errorText(error) || "unknown error"}` });
    }
  }
  return { ok: results.every((result) => result.ok), target, version, results };
}

// --- the release record and the guide ----------------------------------------

/** The guide's numbered steps under "## What you do, in short", as "1", "2", ... */
export function parseGuideSteps(guide) {
  const lines = guide.split(/\r?\n/u);
  const start = lines.findIndex((line) => /^## What you do, in short\s*$/u.test(line));
  if (start === -1) throw new Error(`${GUIDE_PATH} has no "## What you do, in short" section`);
  const steps = [];
  for (const line of lines.slice(start + 1)) {
    if (line.startsWith("## ")) break;
    const match = /^(\d+)\. \S/u.exec(line);
    if (match) steps.push(match[1]);
  }
  if (steps.length === 0) throw new Error(`${GUIDE_PATH} lists no numbered steps under "What you do, in short"`);
  return steps;
}

const PLACEHOLDER = /^(?:|<[^>]*>|todo|tbd|tbc|\.\.\.|…|-|n\/a|none|x+)$/iu;

/**
 * Parses a record's text. `steps` holds only well-formed step lines; a step
 * with an unknown status or empty or placeholder evidence is in `problems`
 * instead, so it also counts as left out.
 */
export function parseReleaseRecord(text) {
  const problems = [];
  const field = (name) => {
    const match = new RegExp(`^${name}:[ \\t]*(.*?)[ \\t]*$`, "mu").exec(text);
    return match ? match[1] : null;
  };
  const steps = [];
  for (const line of text.split(/\r?\n/u)) {
    const match = /^\s*(?:[-*]\s+)?step\s+(\d+)\s*:\s*(.*?)\s*$/iu.exec(line);
    if (!match) continue;
    const [, id, rest] = match;
    const status = /^([a-z-]+)\s*(?::\s*(.*))?$/u.exec(rest);
    if (!status || !STEP_STATUSES.has(status[1])) {
      problems.push(`step ${id} says "${rest}": it must be "done: <evidence>", "not-needed: <owner decision>" or "after-merge"`);
      continue;
    }
    const evidence = (status[2] ?? "").trim();
    if (status[1] !== "after-merge" && PLACEHOLDER.test(evidence)) {
      problems.push(`step ${id} is ${status[1]} with no real ${status[1] === "done" ? "evidence (a link or job id)" : "owner decision"}`);
      continue;
    }
    steps.push(id);
  }
  const signoffs = [...text.matchAll(/^Signed-off-by:[ \t]*(.+?)[ \t]*$/gmu)].map((match) => match[1]);
  return {
    version: field("version"),
    guideBlob: field("guide-blob"),
    guideCommitId: field("guide-commit"),
    steps,
    signoffs,
    problems,
  };
}

// --- real lookups --------------------------------------------------------------

/** spawnSync with a time limit; a process that runs out of time throws, naming the limit. */
export function runWithLimit(command, args, options = {}) {
  const timeout = options.timeout ?? SCRIPT_TIMEOUT_MS;
  const result = spawnSync(command, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, ...options, timeout });
  if (result.error?.code === "ETIMEDOUT" || (result.signal === "SIGTERM" && result.status === null)) {
    throw new Error(`${command === process.execPath ? "node" : command} ${args.map(String).find((a) => !a.startsWith("-")) ?? ""} did not finish within ${Math.round(timeout / 1000)}s`);
  }
  return result;
}

/** Environment names a child script may see; everything else (tokens included) stays out. */
const CHILD_ENV_NAMES = ["PATH", "HOME", "USER", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "TMPDIR", "XDG_RUNTIME_DIR", "DOCKER_CONFIG", "DOCKER_HOST", "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy", "BASE_REPIN_TARGET_BRANCH", "ORBIT_BASE_IMAGE_DEV_REMOTE", "ORBIT_MAX_EVIDENCE_AGE_DAYS", "COSIGN_PUBLIC_KEY", "ORBIT_COSIGN", "ORBIT_POLICY_VERSION", "SSH_AUTH_SOCK", "GIT_SSH_COMMAND"];

/** The most git config pairs passed through; the pipeline sets one (safe.directory). */
const MAX_GIT_CONFIG_PAIRS = 16;

/**
 * The git config the pipeline sets through the environment (`GIT_CONFIG_COUNT`
 * with `GIT_CONFIG_KEY_<n>`/`GIT_CONFIG_VALUE_<n>`; .gitlab-ci.yml trusts the
 * checkout with it). A child that runs git needs it, or git refuses a
 * checkout an earlier job left owned by another user (#1951). A COUNT that is
 * not a small non-negative integer passes nothing.
 */
function gitConfigEnv() {
  const count = process.env.GIT_CONFIG_COUNT;
  if (count === undefined || !/^(?:0|[1-9]\d?)$/u.test(count) || Number(count) > MAX_GIT_CONFIG_PAIRS) return {};
  const env = { GIT_CONFIG_COUNT: count };
  for (let n = 0; n < Number(count); n += 1) {
    for (const name of [`GIT_CONFIG_KEY_${n}`, `GIT_CONFIG_VALUE_${n}`]) {
      if (process.env[name] !== undefined) env[name] = process.env[name];
    }
  }
  return env;
}

/** The allowlisted environment for a child script, plus any values the lookup sets itself. */
export function scriptEnv(extra = {}) {
  const env = gitConfigEnv();
  for (const name of CHILD_ENV_NAMES) if (process.env[name] !== undefined) env[name] = process.env[name];
  return { ...env, ...extra };
}

function git(repoDir, args) {
  const result = runWithLimit("git", args, { cwd: repoDir, timeout: GIT_TIMEOUT_MS });
  if (result.status !== 0) {
    const said = (result.stderr || "").split("\n").map((line) => line.trim()).filter(Boolean);
    throw new Error(`git ${args[0]} failed: ${said.find((line) => /^(?:fatal|error):/u.test(line)) ?? said.at(-1) ?? `exit ${result.status}`}`);
  }
  return result.stdout.trim();
}

const gitSucceeds = (repoDir, args) => runWithLimit("git", args, { cwd: repoDir, timeout: GIT_TIMEOUT_MS }).status === 0;

function pickRemote(repoDir, requested) {
  if (requested) return requested;
  const remotes = git(repoDir, ["remote"]).split("\n").filter(Boolean);
  if (remotes.includes("origin")) return "origin";
  if (remotes.length === 1) return remotes[0];
  if (remotes.includes("gitlab")) return "gitlab";
  throw new Error("cannot tell which git remote is GitLab: pass --remote <name>");
}

function scriptTail(result) {
  return `${result.stdout ?? ""}\n${result.stderr ?? ""}`.trim().split("\n").filter(Boolean).slice(-3).join(" | ");
}

/** The handoff repository's name, from the publish workflow (a non-secret source; #1824). */
export function handoffRepository(repoDir) {
  const workflow = readFileSync(join(repoDir, ".github", "workflows", "publish-from-gitlab.yml"), "utf8");
  const match = /GITHUB_HANDOFF_REPO:\s*\$\{\{\s*github\.repository_owner\s*\}\}\/([A-Za-z0-9._-]+)/u.exec(workflow);
  if (!match) throw new Error(".github/workflows/publish-from-gitlab.yml no longer names the handoff repository");
  return `${GITHUB_REPOSITORY.split("/")[0]}/${match[1]}`;
}

/** The GitLab API base, project and credential header, from CI or the environment. Never printed. */
function gitlabApi(repoDir, remote) {
  let base = process.env.CI_API_V4_URL;
  let project = process.env.CI_PROJECT_ID;
  if (!base || !project) {
    const url = git(repoDir, ["remote", "get-url", remote]);
    const match = /^(?:https?:\/\/(?:[^@/]+@)?([^/]+)\/|git@([^:]+):)(.+?)(?:\.git)?$/u.exec(url);
    if (!match) throw new Error(`cannot read the GitLab host from remote ${remote}`);
    base ||= `https://${match[1] ?? match[2]}/api/v4`;
    project ||= encodeURIComponent(match[3]);
  }
  // ORBIT_REUSE_TOKEN alone in CI, as the reuse lookup reads it (#898; owner
  // 50a on #1860: the job declares `ci-read-tokens`); a read_api GITLAB_TOKEN
  // for a local run. Never the job token, never printed.
  const token = process.env.ORBIT_REUSE_TOKEN || process.env.GITLAB_TOKEN;
  if (!token) throw new Error("no GitLab credential to read pipelines with (ORBIT_REUSE_TOKEN in CI; GITLAB_TOKEN with read_api locally)");
  const get = async (path, options) =>
    // The token goes to this API only: a redirect would carry the header to another host.
    fetchJson(`${base.replace(/\/+$/u, "")}/projects/${project}${path}`, { "PRIVATE-TOKEN": token }, `GitLab API ${path.split("?")[0]}`, { ...options, redirect: "error" });
  return { get };
}

// A gate log is text, not JSON: a larger cap than a JSON reply gets.
const MAX_TRACE_BYTES = 64 * 1024 * 1024;
const TRACE_TIMEOUT_MS = 120 * 1000;

const COMMIT_SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u;

/** A file's text at a commit, or null when the commit's tree has no such file. Git failing throws. */
function fileAt(repoDir, sha, path) {
  if (git(repoDir, ["ls-tree", "--name-only", sha, "--", path]) === "") return null;
  const result = runWithLimit("git", ["show", `${sha}:${path}`], { cwd: repoDir, timeout: GIT_TIMEOUT_MS });
  if (result.status !== 0) throw new Error(`git show ${path} failed at ${sha}`);
  return result.stdout;
}

/**
 * Whether the browser gates can tell `candidateSha`'s tree from the source's
 * (#1953): every differing path, from git, judged by browserUnreachable, with
 * docker-compose.yml judged per service. Returns { unreachable, reaching },
 * both ready to print; `reaching` is the first reaching path or null.
 */
function browserReach(repoDir, candidateSha, sourceSha) {
  const paths = git(repoDir, ["diff", "--no-renames", "--name-only", candidateSha, sourceSha]).split("\n").filter(Boolean);
  let compose;
  if (paths.includes("docker-compose.yml")) {
    const otherComposeTexts = [candidateSha, sourceSha].flatMap((sha) => CI_COMPOSE_FILES.map((path) => fileAt(repoDir, sha, path)));
    compose = composeServiceChange(fileAt(repoDir, candidateSha, "docker-compose.yml"), fileAt(repoDir, sourceSha, "docker-compose.yml"), {
      otherComposeTexts: otherComposeTexts.filter((text) => text !== null),
    });
  }
  const verdict = browserUnreachable(paths, { compose });
  const first = verdict.reaching[0];
  return {
    unreachable: verdict.unreachable.map((path) => (path === "docker-compose.yml" ? `${path} [${compose.services.join(", ")}]` : path)),
    reaching: first === undefined ? null : first === "docker-compose.yml" && compose ? `${first} (${compose.reason})` : first,
  };
}

/**
 * The slow-gates evidence for the source tree (#1953 build note): dev's recent
 * pipelines, newest first, each kind of gate settled by the first pipeline
 * that ran it and whose tree that kind cannot tell from the source's. Same
 * tree (ref dev, or a merge request into dev): either kind. Different tree:
 * the browser gates only, from a ref-dev pipeline, or a merge-request pipeline
 * into dev whose commit is an ancestor of the source (ADR-0051, #2122),
 * created within EVIDENCE_WINDOW_DAYS whose commit is in the checkout and
 * whose every differing path the browsers cannot reach. Both lists are read
 * back over the window, up to PIPELINE_LIST_CAP each. A gate counts as run only if no
 * gate job (every shard) has a log line starting `skipped: ` (#2124; the log is
 * read at /jobs/<id>/trace; plainLog removes ANSI codes, CRs and GitLab's
 * per-line timestamp prefix); an unreadable log
 * counts as not run, and stderr names each pipeline passed over. Fail closed (#1953 ruling, note
 * 74840): the first such candidate whose commit is not in the checkout (or
 * whose sha is not a commit id), met before the browser gates are settled, is
 * recorded as `unread` and no later candidate may settle the browser gates;
 * the walk goes on for the fast gates, which use the API alone. Never fetches.
 * Returns `{ browser, fast, rejected, unread }`.
 */
async function slowGateEvidence({ repoDir, remote, sourceSha }) {
  const api = gitlabApi(repoDir, remote);
  // Each list back over the whole window (#2122): page until a pipeline is
  // older than EVIDENCE_WINDOW_DAYS, at most PIPELINE_LIST_CAP per list.
  const recent = async (query) => {
    const pipelines = [];
    for (let page = 1; pipelines.length < PIPELINE_LIST_CAP; page += 1) {
      const batch = await api.get(`/pipelines?${query}&order_by=id&sort=desc&per_page=${PIPELINE_PAGE_SIZE}&page=${page}`);
      pipelines.push(...batch);
      if (batch.length < PIPELINE_PAGE_SIZE || batch.some((pipeline) => !(daysSince(pipeline.created_at) <= EVIDENCE_WINDOW_DAYS))) break;
    }
    return pipelines.slice(0, PIPELINE_LIST_CAP);
  };
  const [onDev, onMergeRequests] = await Promise.all([recent("ref=dev"), recent("source=merge_request_event")]);
  const candidates = [...onDev, ...onMergeRequests].sort((a, b) => b.id - a.id);
  const targets = new Map();
  const readJobs = async (pipeline) => {
    const jobs = [];
    for (let page = 1; page <= 10; page += 1) {
      const batch = await api.get(`/pipelines/${pipeline.id}/jobs?per_page=100&page=${page}`);
      jobs.push(...batch);
      if (batch.length < 100) break;
    }
    process.stderr.write(`slow gates: read pipeline ${pipeline.id} (${pipeline.web_url ?? pipeline.sha})\n`);
    return jobs.map((job) => ({ id: job.id, job: job.name, status: job.status, allow_failure: job.allow_failure }));
  };
  // A gate job that printed `skipped: ...` exits 0 and shows as success, but
  // ran nothing (#2124). Its log is the only place that says so; an unreadable
  // log counts as not run. Gate jobs only, and only for a pipeline that would
  // settle a kind.
  const gatesRan = async (pipeline, jobs, gates) => {
    if (!ranGates(jobs, gates)) return false;
    let ran = true;
    for (const job of jobs.filter((candidate) => gates.includes(jobBase(candidate.job)))) {
      let trace;
      try {
        trace = await api.get(`/jobs/${job.id}/trace`, { text: true, maxBytes: MAX_TRACE_BYTES, timeoutMs: TRACE_TIMEOUT_MS });
      } catch (error) {
        process.stderr.write(`slow gates: pipeline ${pipeline.id} not accepted for ${listed(gates)}: the log of ${job.job} could not be read (${errorText(error)})\n`);
        ran = false;
        continue;
      }
      if (plainLog(trace).split("\n").some((line) => line.startsWith("skipped: "))) {
        process.stderr.write(`slow gates: pipeline ${pipeline.id} passed over for ${listed(gates)}: ${job.job} skipped itself\n`);
        ran = false;
      }
    }
    return ran;
  };
  let browser = null;
  let fast = null;
  let rejected = null;
  let unread = null;
  for (const pipeline of candidates) {
    if ((browser || unread) && fast) break;
    const mr = /^refs\/merge-requests\/(\d+)\//u.exec(pipeline.ref ?? "");
    if (mr) {
      if (!targets.has(mr[1])) targets.set(mr[1], (await api.get(`/merge_requests/${mr[1]}`)).target_branch);
      if (targets.get(mr[1]) !== "dev") continue;
    } else if (pipeline.ref !== "dev") continue;
    const ref = { id: pipeline.id, url: pipeline.web_url ?? `pipeline ${pipeline.id}`, sha: pipeline.sha };
    const compare = await api.get(
      `/repository/compare?from=${pipeline.sha}&to=${sourceSha}&straight=true`,
    );
    if ((compare.diffs ?? []).length === 0) {
      // A same-tree pipeline that ran neither kind (an ordinary merge request
      // into dev) is no evidence either way: look further back.
      const jobs = await readJobs(pipeline);
      if (!browser && !unread && (await gatesRan(pipeline, jobs, BROWSER_GATES))) browser = { pipeline: ref, match: "exact", unreachable: [], jobs };
      if (!fast && (await gatesRan(pipeline, jobs, FAST_GATES))) fast = { pipeline: ref, jobs };
      continue;
    }
    // A merge-request pipeline into dev counts for the relaxed match only when
    // its commit is an ancestor of the source (ADR-0051, amending ADR-0050
    // decision 2): a landing that reached the source, not a branch that never
    // did. It ran the branch's own CI file (ADR-0042 section 1), but every
    // differing path must be browser-unreachable, and `.gitlab-ci.yml` and
    // scripts/ci/** never are, so it ran the source's pipeline definition. A
    // commit the checkout lacks is no ancestor it can show: passed over
    // silently, as before, not `unread`.
    if (browser || unread) continue;
    if (!(daysSince(pipeline.created_at) <= EVIDENCE_WINDOW_DAYS)) continue;
    if (mr && !(COMMIT_SHA.test(String(pipeline.sha)) && gitSucceeds(repoDir, ["merge-base", "--is-ancestor", pipeline.sha, sourceSha]))) continue;
    if (!COMMIT_SHA.test(String(pipeline.sha)) || !gitSucceeds(repoDir, ["cat-file", "-e", `${pipeline.sha}^{commit}`])) {
      process.stderr.write(`slow gates: stopped at pipeline ${pipeline.id} for the browser gates: its commit ${pipeline.sha} is not in this checkout\n`);
      unread = { pipeline: ref };
      continue;
    }
    const reach = browserReach(repoDir, pipeline.sha, sourceSha);
    if (reach.reaching !== null) {
      process.stderr.write(`slow gates: pipeline ${pipeline.id} not accepted for the browser gates: ${reach.reaching} can reach them\n`);
      rejected ??= { pipeline: ref, reaching: reach.reaching };
      continue;
    }
    const jobs = await readJobs(pipeline);
    if (await gatesRan(pipeline, jobs, BROWSER_GATES)) {
      browser = { pipeline: ref, match: "relaxed", unreachable: reach.unreachable, jobs, ...(mr ? { mergeRequest: true } : {}) };
    }
  }
  return { browser, fast, rejected, unread };
}

// --- upgrade-proof (#2152) -----------------------------------------------------

const UPGRADE_PAGE_CAP = 50;
const UPGRADE_FILE_MAX_BYTES = 64 * 1024;
const PROMOTION_TARGET = "preview";
const FULL_SHA = /^[0-9a-f]{40}$/u;
const VERSION_TAG = "v\\d+\\.\\d+\\.\\d+";
const MERGE_REQUEST_REF = /^refs\/merge-requests\/([1-9]\d*)\/(?:head|merge|train)$/u;
const JOB_PAGE_URL = /^https?:\/\/[A-Za-z0-9._~:/-]+\/-\/jobs\/([1-9]\d*)$/u;
const isId = (value) => Number.isSafeInteger(value) && value > 0;
const asId = (text) => (/^[1-9]\d{0,14}$/u.test(text) ? Number(text) : null);

/** The first line a cell script wrote, when that is all the file holds (one line, newline-ended). */
const passLine = (shape) => new RegExp(`^upgrade-cell PASS version=(${VERSION_TAG}) shape=${shape} seconds=\\d+$`, "u");
const skipLine = (shape) =>
  new RegExp(
    `^upgrade-cell SKIP version=(${VERSION_TAG}) shape=${shape} reason="same inputs passed in job ([1-9]\\d*), pipeline ([1-9]\\d*), commit ([0-9a-f]{12}), key ([0-9a-f]{12})"$`,
    "u",
  );
const NO_ROLLBACK_LINE = new RegExp(
  `^upgrade-cell SKIP version=(${VERSION_TAG}) shape=rollback reason="the latest-3 rollback cell runs only for a blocked starting release, and (${VERSION_TAG}) is not one \\(#2113\\)"$`,
  "u",
);
/** Splits a verdict file into lines; a file without its final newline or with an empty line is no verdict. */
function verdictLines(text) {
  if (typeof text !== "string" || !text.endsWith("\n")) return null;
  const lines = text.slice(0, -1).split("\n");
  return lines.every((line) => line !== "" && !line.includes("\r")) ? lines : null;
}

/**
 * Whether each upgrade cell shows a real pass on the merged
 * promotion whose merge commit is `sourceSha`. Returns `{ pipeline, cells: [{ name, ok,
 * reason }] }`; throws when there is no promotion or pipeline to judge. A cell
 * is never ok on doubt: whatever is missing, unreadable, unexpected or an API
 * error fails that cell, naming it and why. Reads GitLab only, with ids and
 * hashes checked before they go into a path; the credential stays in a header.
 */
async function upgradeProofEvidence({ repoDir, remote, sourceSha, remoteTags }) {
  if (!FULL_SHA.test(String(sourceSha))) throw new Error(`the source commit "${sourceSha}" is not a commit id`);
  const api = gitlabApi(repoDir, remote);
  const seen = new Map();
  const once = (path, _what, options) => {
    if (!seen.has(path)) seen.set(path, api.get(path, options));
    return seen.get(path);
  };
  const object = (value, what) => {
    if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error(`${what} is not an object`);
    return value;
  };
  const listAll = async (path, what) => {
    const joined = path.includes("?") ? "&" : "?";
    const all = [];
    for (let page = 1; page <= UPGRADE_PAGE_CAP; page += 1) {
      const batch = await once(`${path}${joined}per_page=100&page=${page}`, what);
      if (!Array.isArray(batch)) throw new Error(`${what} is not a list`);
      all.push(...batch);
      if (batch.length < 100) return all.map((entry) => object(entry, `an entry of ${what}`));
    }
    throw new Error(`${what} runs past ${UPGRADE_PAGE_CAP} pages`);
  };

  // The promotion: the merged merge request into preview (from any source branch) whose merge commit is the tip.
  const holding = await listAll(`/repository/commits/${sourceSha}/merge_requests`, "the merge requests of the preview tip");
  const promotions = holding.filter((mr) => mr.target_branch === PROMOTION_TARGET && mr.state === "merged" && mr.merge_commit_sha === sourceSha);
  if (promotions.length !== 1 || !isId(promotions[0].iid) || !FULL_SHA.test(String(promotions[0].sha))) {
    throw new Error(
      `no single merged promotion (merge request into ${PROMOTION_TARGET}) has the preview tip ${sourceSha} as its merge commit (found ${promotions.length}): an older promotion's passes do not stand in for it`,
    );
  }
  const { iid, sha: promotedSha } = promotions[0];

  // Its pipeline: the newest merge-request-event pipeline of that merge request at its final commit.
  const pipelines = (await listAll(`/merge_requests/${iid}/pipelines`, `the pipelines of merge request ${iid}`))
    .filter((pipeline) => pipeline.source === "merge_request_event" && pipeline.sha === promotedSha && MERGE_REQUEST_REF.exec(String(pipeline.ref))?.[1] === String(iid))
    .filter((pipeline) => isId(pipeline.id))
    .sort((a, b) => b.id - a.id);
  if (pipelines.length === 0) throw new Error(`merge request ${iid} has no merge-request pipeline for its final commit ${promotedSha}`);
  const promotionPipeline = pipelines[0].id;

  // Every run of every job, so that the latest of each name is known.
  const jobs = (await listAll(`/pipelines/${promotionPipeline}/jobs?include_retried=true`, `the jobs of pipeline ${promotionPipeline}`)).map((job) => {
    if (!isId(job.id) || typeof job.name !== "string" || typeof job.status !== "string") throw new Error(`pipeline ${promotionPipeline} lists a job in an unknown form`);
    return job;
  });
  const latestOf = (name) => jobs.filter((job) => job.name === name).sort((a, b) => b.id - a.id)[0];

  // The remote's tags are read once per run; a failure is kept and fails every cell that asks.
  let stable;
  const slotRelease = (slot) => {
    stable ??= (() => {
      try {
        return { list: stableReleases({ tags: remoteTags(), retractedTags: retractedTagList(repoDir) }) };
      } catch (error) {
        return { error };
      }
    })();
    if (stable.error) throw new Error(`the release in ${slot} cannot be known: ${errorText(stable.error)}`);
    const release = stable.list[Number(/^latest-(\d+)$/u.exec(slot)?.[1]) - 1];
    if (typeof release !== "string") throw new Error(`the release tags give no release for ${slot}`);
    return release;
  };

  const artefact = (id, cell, extension, options) => once(`/jobs/${id}/artifacts/upgrade-cells/${cell.slot}-${cell.shape}.${extension}`, `job ${id}'s ${extension} file`, options);
  const text = { text: true, maxBytes: UPGRADE_FILE_MAX_BYTES };
  const small = { maxBytes: UPGRADE_FILE_MAX_BYTES };

  // A SKIP is accepted only on a verified pass of the same cell; throws the reason it is not.
  async function standsOn(cell, own, lines) {
    const skip = skipLine(cell.shape).exec(lines[0]);
    const link = lines.length === 2 ? JOB_PAGE_URL.exec(lines[1]) : null;
    if (!skip || !link) throw new Error(`job ${own.id}'s line is not this cell's PASS or a SKIP naming an earlier job`);
    const [, version, jobText, pipelineText, commit12, key12] = skip;
    const id = asId(jobText);
    const pipelineId = asId(pipelineText);
    if (id === null || pipelineId === null || link[1] !== jobText) throw new Error(`job ${own.id}'s SKIP names no usable job`);
    const release = slotRelease(cell.slot);
    if (version !== release) throw new Error(`job ${own.id} skipped for ${version}, but the release in ${cell.slot} is ${release}`);
    const refuse = (why) => {
      throw new Error(`job ${id}, which the SKIP of job ${own.id} names, ${why}`);
    };
    let named;
    try {
      named = object(await once(`/jobs/${id}`, `job ${id}`), `job ${id}`);
    } catch (error) {
      return refuse(`could not be read (${errorText(error)})`);
    }
    if (named.id !== id || named.name !== cell.name) refuse("is not this cell's job");
    if (named.status !== "success") refuse(`is ${String(named.status)}, not success`);
    const commit = named.commit?.id;
    if (typeof commit !== "string" || !FULL_SHA.test(commit) || commit.slice(0, 12) !== commit12) refuse("is not on the commit the SKIP names");
    if (named.pipeline?.id !== pipelineId) refuse("is not in the pipeline the SKIP names");
    // Only a merge-request pipeline is free of variables a caller could set.
    let pipeline;
    try {
      pipeline = object(await once(`/pipelines/${pipelineId}`, `pipeline ${pipelineId}`), `pipeline ${pipelineId}`);
    } catch (error) {
      return refuse(`has a pipeline that could not be read (${errorText(error)})`);
    }
    if (pipeline.id !== pipelineId || pipeline.sha !== commit) refuse("is not in a pipeline of that commit");
    if (pipeline.source !== "merge_request_event") refuse("did not run in a merge-request pipeline");
    // The four that always run stand only on a merge request into preview.
    if (cell.always) {
      const mr = MERGE_REQUEST_REF.exec(String(pipeline.ref))?.[1];
      if (!mr) refuse("is in a pipeline that names no merge request, and this cell always runs on the promotion");
      let mergeRequest;
      try {
        mergeRequest = object(await once(`/merge_requests/${mr}`, `merge request ${mr}`), `merge request ${mr}`);
      } catch (error) {
        return refuse(`is in merge request ${mr}, which could not be read (${errorText(error)})`);
      }
      if (mergeRequest.target_branch !== PROMOTION_TARGET) refuse(`was not on a merge request into ${PROMOTION_TARGET}, and this cell always runs on the promotion`);
    }
    let passed;
    let proof;
    try {
      passed = await artefact(id, cell, "line", text);
      proof = object(await artefact(id, cell, "json", small), `job ${id}'s proof`);
    } catch (error) {
      return refuse(`has no readable verdict line and proof (${errorText(error)})`);
    }
    const earlier = verdictLines(passed);
    const passMatch = earlier?.length === 1 ? passLine(cell.shape).exec(earlier[0]) : null;
    if (!passMatch || passMatch[1] !== version) refuse("has no PASS line of this cell for the same release");
    if (
      typeof proof.key !== "string" || !/^[0-9a-f]{64}$/u.test(proof.key) || !proof.key.startsWith(key12)
      || proof.job !== id || proof.pipeline !== pipelineId || proof.commit !== commit || proof.line !== earlier[0]
    ) {
      refuse("has a proof that is not for this key, job, pipeline, commit and line");
    }
  }

  async function judge(cell) {
    const own = latestOf(cell.name);
    if (!own) return `no job named ${cell.name} ran in pipeline ${promotionPipeline}`;
    if (own.status !== "success") return `job ${own.id} is ${own.status}, not success`;
    let written;
    try {
      written = await artefact(own.id, cell, "line", text);
    } catch (error) {
      return `job ${own.id} has no readable verdict line (${errorText(error)})`;
    }
    const lines = verdictLines(written);
    if (lines === null) return `job ${own.id} left no readable verdict line`;
    const passed = lines.length === 1 ? passLine(cell.shape).exec(lines[0]) : null;
    if (passed) {
      const release = slotRelease(cell.slot);
      return passed[1] === release ? "" : `job ${own.id} passed for ${passed[1]}, but the release in ${cell.slot} is ${release}`;
    }
    if (lines.length === 1 && cell.id === "upgrade_cell_rollback-latest-3-rollback") {
      const none = NO_ROLLBACK_LINE.exec(lines[0]);
      if (none && none[1] === none[2]) {
        try {
          if (isBlockedStartingRelease(none[1]) !== false) return `job ${own.id} says latest-3 ${none[1]} needs no rollback, but it is, or may be, a blocked starting release`;
          if (slotRelease("latest-3") !== none[1]) return `job ${own.id} says latest-3 is ${none[1]}, but the release tags give ${slotRelease("latest-3")}`;
        } catch (error) {
          return `job ${own.id} says latest-3 ${none[1]} needs no rollback, which could not be confirmed (${errorText(error)})`;
        }
        return "";
      }
    }
    await standsOn(cell, own, lines);
    return "";
  }

  const secrets = [process.env.ORBIT_REUSE_TOKEN, process.env.GITLAB_TOKEN, process.env.CI_JOB_TOKEN].filter(Boolean);
  const printable = (value) =>
    secrets.reduce((text, secret) => text.split(secret).join("***"), String(value)).replaceAll(/[\p{Cc}\s]+/gu, " ").trim().slice(0, 400);
  const cells = await Promise.all(
    UPGRADE_CELLS.map(async (cell) => {
      try {
        const why = await judge(cell);
        return why === "" ? { name: cell.name, ok: true, reason: "" } : { name: cell.name, ok: false, reason: printable(why) };
      } catch (error) {
        return { name: cell.name, ok: false, reason: printable(`could not be checked: ${errorText(error)}`) };
      }
    }),
  );
  return { pipeline: promotionPipeline, cells };
}

function resolveDigest(reference) {
  const result = runWithLimit("docker", ["buildx", "imagetools", "inspect", reference], { timeout: 2 * 60 * 1000 });
  if (result.error) throw new Error("docker buildx is not available to read GHCR");
  const match = new RegExp(`^Digest:\\s+(${ORBIT_DIGEST_TOKEN_PATTERN.source})\\s*$`, "mu").exec(result.stdout ?? "");
  return match ? match[1] : null;
}

const daysSince = (iso) => (Date.now() - Date.parse(iso)) / 86_400_000;

/** The lookups the CLI and the job use. */
export function realLookups({ repoDir, target, remote: requestedRemote }) {
  const remote = pickRemote(repoDir, requestedRemote);
  const targetRef = `${remote}/${target}`;
  const sourceSha =
    process.env.CI_MERGE_REQUEST_SOURCE_BRANCH_SHA || process.env.CI_COMMIT_SHA || git(repoDir, ["rev-parse", "HEAD"]);
  const requireTarget = () => {
    if (!gitSucceeds(repoDir, ["rev-parse", "--verify", "--quiet", `${targetRef}^{commit}`])) {
      throw new Error(`${targetRef} is not fetched: run git fetch ${remote} ${target} first`);
    }
  };
  const show = (path) => {
    const result = runWithLimit("git", ["show", `HEAD:${path}`], { cwd: repoDir, timeout: GIT_TIMEOUT_MS });
    return result.status === 0 ? result.stdout : null;
  };
  const stableTags = (tags) => {
    const retracted = new Set(JSON.parse(readFileSync(join(repoDir, "scripts", "retracted-tags.json"), "utf8")).tags);
    return tags
      .filter((tag) => !retracted.has(tag) && parseVersion(tag))
      .sort((a, b) => {
        const [x, y] = [parseVersion(a), parseVersion(b)];
        return y[0] - x[0] || y[1] - x[1] || y[2] - x[2];
      });
  };

  const remoteTags = () =>
    git(repoDir, ["ls-remote", "--tags", "--refs", remote, "refs/tags/v*"])
      .split("\n")
      .map((line) => line.split("\t")[1]?.replace(/^refs\/tags\//u, ""))
      .filter(Boolean);

  return {
    version: async () => {
      const result = runWithLimit(process.execPath, [join(repoDir, "scripts", "calculate-version.mjs"), "--channel", "preview"], {
        cwd: repoDir,
        env: scriptEnv(),
      });
      if (result.status !== 0) throw new Error(scriptTail(result) || "calculate-version.mjs failed");
      JSON.parse(readFileSync(join(repoDir, "scripts", "release-line.json"), "utf8"));
      return result.stdout.trim();
    },
    tagExists: async (tag) => git(repoDir, ["ls-remote", "--tags", remote, `refs/tags/${tag}`]) !== "",
    containsTarget: async () => {
      requireTarget();
      return gitSucceeds(repoDir, ["merge-base", "--is-ancestor", targetRef, sourceSha]);
    },
    baseImageCurrent: async () => {
      const result = runWithLimit("bash", [join(repoDir, "scripts", "check-base-image-current.sh")], { cwd: repoDir, env: scriptEnv(), stdio: ["ignore", "pipe", "pipe"] });
      // Exit 3 is the script's warning (#2036): stale, but the scan of the built image blocks vulnerabilities.
      if (result.status === 2) throw new Error(`check-base-image-current.sh could not check: ${scriptTail(result)}`);
      if (result.status !== 0) process.stderr.write(`base image: ${scriptTail(result)}\n`);
      return result.status === 0 || result.status === 3;
    },
    sidecarPinsCurrent: async () => {
      const result = runWithLimit(process.execPath, [join(repoDir, "scripts", "sidecar-pins.mjs"), "check", "--packages", "--warn-package-updates"], { cwd: repoDir, env: scriptEnv() });
      if (result.status === 2) throw new Error(`sidecar-pins.mjs could not check every image: ${scriptTail(result)}`);
      if (result.status === EXIT_ONLY_PACKAGE_UPDATES) {
        // Exit 3 only ever means unexcepted package updates in unmoved tags (#1996). A missing or unreadable findings line is a failure, never a pass.
        const line = String(result.stdout ?? "").split("\n").find((text) => text.startsWith(PACKAGE_UPDATE_MARKER));
        const updates = line ? parsePackageUpdates(line.slice(PACKAGE_UPDATE_MARKER.length)) : null;
        if (updates) return { packageUpdates: updates };
      }
      if (result.status !== 0) process.stderr.write(`sidecar pins: ${scriptTail(result)}\n`);
      return result.status === 0;
    },
    upgradeMatrix: async () => {
      const lists = runWithLimit(process.execPath, [join(repoDir, "scripts", "ci", "upgrade-versions.mjs"), "--manifest-lists"], { cwd: repoDir, env: scriptEnv() });
      if (lists.status !== 0) throw new Error(scriptTail(lists) || "upgrade-versions.mjs --manifest-lists failed");
      const updateFrom = JSON.parse(/"updateFrom": (\[.*\]),/u.exec(lists.stdout)?.[1] ?? "[]");
      // #2113 note 86732: a missing blockedFrom line is null, which the check fails.
      const blockedFrom = JSON.parse(/"blockedFrom": (\{.*\}),/u.exec(lists.stdout)?.[1] ?? "null");
      const tags = remoteTags();
      return {
        updateFrom,
        newestStable: stableTags(tags).slice(0, 3),
        releases: stableTags(tags),
        blockedFrom,
      };
    },
    slowGates: async () => slowGateEvidence({ repoDir, remote, sourceSha }),
    upgradeProof: async () => upgradeProofEvidence({ repoDir, remote, sourceSha, remoteTags }),
    releaseRecord: async (version) => {
      const path = `${RECORD_DIR}/${version}.md`;
      const text = show(path);
      if (text === null) return { exists: false, signed: false, guideCommit: null, steps: [] };
      const record = parseReleaseRecord(text);
      if (record.version !== version) record.problems.push(`its version: line says ${record.version ?? "nothing"}, not ${version}`);
      let signed = false;
      if (record.signoffs.length !== 1) {
        record.problems.push(`it has ${record.signoffs.length} Signed-off-by lines, not one`);
      } else if (/[@<>]/u.test(record.signoffs[0])) {
        record.problems.push("its Signed-off-by line must be a name only, with no email");
      } else {
        const [author, trailers] = git(repoDir, [
          "log", "-1", "--format=%an%x00%(trailers:key=Signed-off-by,valueonly,separator=%x01)", "HEAD", "--", path,
        ]).split("\0");
        const signoff = record.signoffs[0];
        signed = author === signoff && (trailers ?? "").split("\x01").map((t) => t.trim()).includes(signoff);
      }
      return { exists: true, signed, guideCommit: record.guideBlob, steps: record.steps, problems: record.problems };
    },
    // The ruling pins the guide by blob id; the interface calls it guideCommit.
    guideCommit: async () => git(repoDir, ["rev-parse", `HEAD:${GUIDE_PATH}`]),
    guideSteps: async () => {
      const guide = show(GUIDE_PATH);
      if (guide === null) throw new Error(`${GUIDE_PATH} is not in HEAD`);
      return parseGuideSteps(guide);
    },
    // The pre-merge form of stable-promotion-policy.mjs's evidence (which
    // needs the merge to exist already): main is an ancestor of the preview
    // tip, and the merge result's tree is the preview tip's.
    mainTreeEqualsPreview: async () => {
      requireTarget();
      if (!gitSucceeds(repoDir, ["merge-base", "--is-ancestor", targetRef, sourceSha])) return false;
      const merged = git(repoDir, ["merge-tree", "--write-tree", targetRef, sourceSha]).split("\n")[0];
      return merged === git(repoDir, ["rev-parse", `${sourceSha}^{tree}`]);
    },
    ghcrImage: async () => {
      const image = `ghcr.io/${GITHUB_REPOSITORY}`;
      const sha = resolveDigest(`${image}:sha-${sourceSha}`);
      const preview = resolveDigest(`${image}:preview`);
      const repo = handoffRepository(repoDir);
      let handoff = false;
      try {
        const release = await fetchJson(
          `https://api.github.com/repos/${repo}/releases/tags/handoff-${sourceSha}`,
          { Accept: "application/vnd.github+json" },
          `the handoff-${sourceSha} release in ${repo}`,
        );
        handoff = release?.draft === false;
      } catch (error) {
        // A missing release is a 404, which is the answer "no"; anything else is not an answer.
        if (!/answered 404$/u.test(errorText(error))) throw error;
      }
      return { shaTag: Boolean(sha), previewTag: Boolean(sha) && preview === sha, handoff };
    },
    evidenceAgeDays: async () => {
      const digest = resolveDigest(`ghcr.io/${GITHUB_REPOSITORY}:sha-${sourceSha}`);
      if (!digest) throw new Error(`GHCR has no :sha-${sourceSha} image to read evidence for`);
      const result = runWithLimit("bash", [join(repoDir, "scripts", "ci", "verify-validation-evidence.sh")], {
        cwd: repoDir,
        env: scriptEnv({ ORBIT_IMAGE: `ghcr.io/${GITHUB_REPOSITORY}`, ORBIT_DIGEST: digest, ORBIT_COMMIT: sourceSha, ORBIT_REF: "preview" }),
      });
      const recorded = /recorded(?: at)? (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z)/u.exec(`${result.stdout}\n${result.stderr}`);
      if ((result.status === 0 || result.status === 13) && recorded) return daysSince(recorded[1]);
      throw new Error(`verify-validation-evidence.sh exited ${result.status}: ${scriptTail(result)}`);
    },
  };
}

/** The findings line behind sidecar-pins exit 3, or null unless every entry names an image, a package and both versions. */
function parsePackageUpdates(text) {
  try {
    const updates = JSON.parse(text);
    const valid =
      Array.isArray(updates) &&
      updates.length > 0 &&
      updates.every((update) => ["image", "package", "installedVersion", "availableVersion"].every((key) => typeof update?.[key] === "string" && update[key] !== ""));
    return valid ? updates : null;
  } catch {
    return null;
  }
}

// --- CLI ----------------------------------------------------------------------

export function parseCliArguments(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag !== "--target" && flag !== "--remote") throw new Error(`unknown option ${flag}`);
    const value = argv[index + 1];
    if (!value || value.startsWith("--")) throw new Error(`${flag} needs a value`);
    options[flag.slice(2)] = value;
    index += 1;
  }
  if (options.target !== "preview" && options.target !== "main") {
    throw new Error("usage: node scripts/release-readiness.mjs --target preview|main [--remote <name>]");
  }
  return options;
}

export function renderReport(report) {
  const lines = [`Release readiness for a promotion into ${report.target}${report.version ? ` (${report.version})` : ""}:`];
  for (const result of report.results) lines.push(`  ${result.ok ? "ok  " : "FAIL"} ${result.id}: ${result.message}`);
  const failed = report.results.filter((result) => !result.ok);
  const warned = report.results.filter((result) => result.warning === true);
  // A warning must not scroll past unseen (#1996): repeat it apart from the check lines, and carry it into the summary.
  if (warned.length > 0) {
    lines.push("", "!!! WARNING !!!");
    for (const result of warned) lines.push(`  ${result.id}: ${result.message}`);
    lines.push("");
  }
  const count = `${warned.length} warning${warned.length === 1 ? "" : "s"}`;
  lines.push(
    failed.length === 0
      ? warned.length === 0
        ? "Ready: every check passed."
        : `Ready, with ${count} (${warned.map((result) => result.id).join(", ")}): every check passed, but read the WARNING above.`
      : `Not ready: ${failed.length} of ${report.results.length} checks failed (${failed.map((result) => result.id).join(", ")}). Fix each and run again; do not open the promotion until this passes.`,
  );
  return `${lines.join("\n")}\n`;
}

async function runCli() {
  const options = parseCliArguments(process.argv.slice(2));
  const repoDir = resolve(SCRIPTS_DIR, "..");
  const lookups = realLookups({ repoDir, target: options.target, remote: options.remote });
  const report = await runReadiness({ target: options.target, repoDir, lookups });
  process.stdout.write(renderReport(report));
  process.exitCode = report.ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runCli().catch((error) => {
    process.stderr.write(`release-readiness: ${errorText(error)}\n`);
    process.exitCode = 2;
  });
}
