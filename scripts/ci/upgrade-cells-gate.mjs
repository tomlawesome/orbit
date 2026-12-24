#!/usr/bin/env node
/*
 * Which upgrade cells may stand on an earlier pass (#2152, owner 123c). A
 * content-addressed result cache: each cell has a key over everything it tests
 * (upgrade-cell-key.mjs), and skips only on a verified pass with the same key.
 *
 *   classify      node scripts/ci/upgrade-cells-gate.mjs .orbit-upgrade/gate.env
 *
 * It writes one line per cell, read in the cell's job by upgrade-cell-verdict.sh:
 *   <id>=run <key, or - when it cannot be computed>
 *   <id>=skip <key> <job id> <pipeline id> <commit> <job url> <docker version>
 *
 * upgrade-cell-record.sh leaves a pointer in the package registry under the key.
 * Any job of any pipeline may write one, so only its job id is used, to ask
 * GitLab about that job. A cell skips when all of this holds:
 *   - the job is this cell's, in this project, and succeeded;
 *   - it ran in a merge-request pipeline, where no caller can set variables;
 *   - its own artefacts hold this cell's PASS line for the same release, and a
 *     proof naming this key, that job and a Docker version (compared later, on
 *     the runner that would run the cell);
 *   - the key computed here from the job's commit is the same key;
 *   - for the four `always` cells on a merge request into preview, the pass came
 *     from a merge request into preview.
 * There is no age limit: a pass counts for as long as GitLab holds its proof.
 *
 * Anything else runs the cell: a push, no ORBIT_REUSE_TOKEN, the label
 * `ci: rerun`, ORBIT_REUSE=off, and any missing data or error. Nothing here may
 * fail the job that calls it. The token is sent as a header, never printed.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { parseVersion, repositoryTags, retractedTagList } from "../calculate-version.mjs";
import { labelled } from "./reuse-lookup.mjs";
import { UPGRADE_CELLS, upgradeCellKey } from "./upgrade-cell-key.mjs";
import { LAUNCHER_PIN, UPGRADE_FROM_COUNT, UPGRADE_MATRIX_PATTERNS, stableReleases, upgradeSlots } from "./upgrade-versions.mjs";

const REPOSITORY_ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const REQUEST_TIMEOUT_MS = 20_000;
/* The whole lookup, so that a GitLab that hangs cannot use up classify's own time. */
const LOOKUP_BUDGET_MS = 120_000;
const GIT_TIMEOUT_MS = 60_000;
const GIT_MAX_BUFFER = 64 * 1024 * 1024;
const MAX_BODY_CHARS = 1024 * 1024;
const MAX_REASON_CHARS = 300;
const PROMOTION_TARGET = "preview";
/* The merge requests that start the cells; no other pipeline may skip one. */
const REUSE_TARGETS = new Set(["dev", PROMOTION_TARGET]);
const MR_REF = /^refs\/merge-requests\/([1-9]\d*)\/(?:head|merge|train)$/u;
const SHA = /^[0-9a-f]{40}$/u;
const TREE_ENTRY = /^([0-7]{6}) [a-z]+ ([0-9a-f]{40,64})\t([^]+)$/u;
const DOCKER_VERSION = /^\d+\.\d+\.\d+[A-Za-z0-9.+~-]*$/u;
const JOB_URL = /^https?:\/\/[A-Za-z0-9._~:/-]+\/-\/jobs\/(\d+)$/u;

/* The paths whose change starts the cells on a merge request into dev (owner
   126a), as tests on a repository path; .upgrade_cell_paths in .gitlab-ci.yml is
   held to them. A trigger only: whether a cell skips is the key's decision. */
const INSTALLER_SCRIPTS = new Set([
  "scripts/install.sh",
  "scripts/installer-ui.sh",
  "scripts/configure.sh",
  "scripts/repair.sh",
  "scripts/get-orbit.sh",
  "scripts/update-and-start.sh",
  "scripts/container-entrypoint.sh",
]);

/* Everything UPGRADE_MATRIX_PATTERNS names is relevant too, read from
   upgrade-versions.mjs rather than listed twice (#1722 D-F4). */
export function updateRelevant(path) {
  return path === LAUNCHER_PIN
    || UPGRADE_MATRIX_PATTERNS.some((pattern) => pattern.test(path))
    || INSTALLER_SCRIPTS.has(path)
    || /^docker-compose[^/]*\.yml$/u.test(path)
    || path.startsWith("compose/")
    || path.startsWith("drizzle/")
    || path === ".env-orbit.example"
    || path.startsWith("config/")
    /* a pattern, not a quoted prefix: the CI input scan (job-inputs.mjs)
       reads a bare "scripts/ci/..." string in code as a file it must hash */
    || /^scripts\/ci\/upgrade-/u.test(path)
    || path === "scripts/ci/write-test-manifest.sh"
    || path === "scripts/ci/checkout-launcher-source.sh"
    || path === "scripts/ci/start-installer-registry.sh"
    /* the sidecar the oidc cell builds (upgrade-cell.sh) */
    || path.startsWith("tests/oidc/");
}

const isId = (value) => Number.isSafeInteger(value) && value > 0;
const parseJson = (body) => JSON.parse(body);
const asText = (body) => body;

function git(args, cwd) {
  return execFileSync("git", args, {
    cwd,
    encoding: "buffer",
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    maxBuffer: GIT_MAX_BUFFER,
    stdio: ["ignore", "pipe", "ignore"],
    timeout: GIT_TIMEOUT_MS,
  });
}

/* Every tracked path of a commit. A path that is not valid UTF-8 throws. */
function treeEntries(commit, cwd) {
  const listing = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(git(["ls-tree", "-r", "-z", "--full-tree", commit], cwd));
  const entries = listing.split("\0").filter(Boolean).map((row) => {
    const match = TREE_ENTRY.exec(row);
    if (!match) throw new Error("git listed a tracked path in an unknown form");
    return { mode: match[1], oid: match[2], path: match[3] };
  });
  if (entries.length === 0) throw new Error("the commit tracks no files");
  return entries;
}

/* The old releases the cells update from: each slot's tag and commit, and the
   whole list. The slots come from the environment, as the cells read them, and
   must be the ones the tags give. */
function releaseInputs(env, cwd) {
  const tags = repositoryTags(cwd);
  const retractedTags = retractedTagList(REPOSITORY_ROOT);
  const expected = upgradeSlots({ tags, retractedTags, count: UPGRADE_FROM_COUNT });
  const slots = Object.entries(expected).map(([slot, tag]) => {
    const name = `ORBIT_UPGRADE_SLOT_${slot.toUpperCase().replaceAll("-", "_")}`;
    if (parseVersion(tag) === null) throw new Error(`no release for slot ${slot}`);
    if (env[name] !== tag) throw new Error(`${name} is not the release the tags give`);
    const commit = git(["rev-parse", "--verify", "--quiet", `refs/tags/${tag}^{commit}`], cwd).toString("utf8").trim();
    if (!SHA.test(commit)) throw new Error(`the tag ${tag} names no commit`);
    return { slot, tag, commit };
  });
  return { slots, releases: stableReleases({ tags, retractedTags }) };
}

/* This checkout's inputs. HEAD must be the commit the pipeline is for. */
function currentInputs(env, cwd) {
  const head = git(["rev-parse", "--verify", "HEAD^{commit}"], cwd).toString("utf8").trim();
  if (!SHA.test(head)) throw new Error("HEAD is not a commit");
  if (env.CI_COMMIT_SHA && env.CI_COMMIT_SHA !== head) throw new Error("the checkout is not the pipeline's commit");
  return { ...releaseInputs(env, cwd), entries: treeEntries(head, cwd) };
}

/* Why this pipeline may stand on no pass at all, or "". */
function neverReuses(env) {
  if (env.CI_PIPELINE_SOURCE !== "merge_request_event" || !REUSE_TARGETS.has(env.CI_MERGE_REQUEST_TARGET_BRANCH_NAME)) {
    return "not a merge-request pipeline into dev or preview";
  }
  if (!env.ORBIT_REUSE_TOKEN) return "no read-only token (ORBIT_REUSE_TOKEN)";
  if (labelled(env, "ci: rerun")) return "the merge request is labelled 'ci: rerun'";
  if (String(env.ORBIT_REUSE ?? "").toLowerCase() === "off") return "ORBIT_REUSE=off";
  if (!env.CI_API_V4_URL || !env.CI_PROJECT_ID) return "the API URL or the project is unknown";
  return "";
}

/* Reads from this project's API; an answer that is not a success throws. */
function projectApi({ env, fetchImpl, deadline }) {
  const base = `${env.CI_API_V4_URL.replace(/\/+$/u, "")}/projects/${encodeURIComponent(env.CI_PROJECT_ID)}`;
  const seen = new Map();
  const request = async (path, what, parse) => {
    const left = deadline - Date.now();
    if (left <= 0) throw new Error("the lookup ran out of time");
    const response = await fetchImpl(`${base}/${path}`, {
      headers: { "PRIVATE-TOKEN": env.ORBIT_REUSE_TOKEN },
      // The token goes to this API only: fetch would carry the header to another host.
      redirect: "error",
      signal: AbortSignal.timeout(Math.min(left, REQUEST_TIMEOUT_MS)),
    });
    if (!response.ok) throw new Error(`GitLab answered ${response.status} for ${what}`);
    const body = await response.text();
    if (body.length > MAX_BODY_CHARS) throw new Error(`${what} is over ${MAX_BODY_CHARS} characters`);
    try {
      return parse(body);
    } catch {
      throw new Error(`${what} is not JSON`);
    }
  };
  // Many cells ask about the same pipeline, so each path is read once.
  return (path, what, parse) => {
    if (!seen.has(path)) seen.set(path, request(path, what, parse));
    return seen.get(path);
  };
}

/* The tracked paths of an earlier commit, fetched when the checkout lacks it. */
function commitReader({ cwd, deadline }) {
  const seen = new Map();
  const readTree = (commit) => {
    try {
      git(["cat-file", "-e", `${commit}^{commit}`], cwd);
    } catch {
      if (Date.now() >= deadline) throw new Error("the lookup ran out of time");
      try {
        git(["fetch", "--quiet", "--no-tags", "origin", commit], cwd);
      } catch {
        // Not git's own message: it can quote the remote's credentials.
        throw new Error(`the commit ${commit} is not in the checkout and cannot be fetched`);
      }
    }
    return treeEntries(commit, cwd);
  };
  return (commit) => {
    if (!seen.has(commit)) {
      try {
        seen.set(commit, { entries: readTree(commit) });
      } catch (error) {
        seen.set(commit, { error });
      }
    }
    const { entries, error } = seen.get(commit);
    if (error) throw error;
    return entries;
  };
}

/*
 * The verified pass this cell may stand on; throws the reason to run. Every
 * value returned was read from GitLab's own record of the job or from the job's
 * artefacts, and checked against a pattern: it goes into a file a shell reads.
 */
async function verifiedPass(cell, key, { env, api, entriesOf, inputs }) {
  const refuse = (why) => { throw new Error(why); };
  const pointer = await api(`packages/generic/upgrade-cell-pass/${key}/${cell.id}.json`, "a recorded pass with this key", parseJson);
  const id = pointer?.job;
  if (!isId(id)) refuse("the record names no job");

  const job = await api(`jobs/${id}`, `job ${id}`, parseJson);
  if (job?.id !== id || job.name !== cell.name) refuse(`job ${id} is not this cell's job`);
  if (job.status !== "success") refuse(`job ${id} did not succeed`);
  const commit = job.commit?.id;
  if (typeof commit !== "string" || !SHA.test(commit)) refuse(`job ${id} names no commit`);
  if (!isId(job.pipeline?.id)) refuse(`job ${id} names no pipeline`);
  const url = job.web_url;
  if (typeof url !== "string" || JOB_URL.exec(url)?.[1] !== String(id) || new URL(url).origin !== new URL(env.CI_API_V4_URL).origin) {
    refuse(`job ${id} has no usable URL`);
  }

  const pipeline = await api(`pipelines/${job.pipeline.id}`, `pipeline ${job.pipeline.id}`, parseJson);
  if (pipeline?.id !== job.pipeline.id || pipeline.sha !== commit) refuse(`pipeline ${job.pipeline.id} is not for job ${id}'s commit`);
  if (pipeline.source !== "merge_request_event") refuse(`job ${id} did not run in a merge-request pipeline`);
  if (cell.always && env.CI_MERGE_REQUEST_TARGET_BRANCH_NAME === PROMOTION_TARGET) {
    const iid = MR_REF.exec(String(pipeline.ref))?.[1] ?? refuse(`pipeline ${pipeline.id} names no merge request`);
    const mergeRequest = await api(`merge_requests/${iid}`, `merge request ${iid}`, parseJson);
    if (mergeRequest?.target_branch !== PROMOTION_TARGET) refuse(`this cell always runs on the promotion, and job ${id} was not on a merge request into ${PROMOTION_TARGET}`);
  }

  const files = `jobs/${id}/artifacts/upgrade-cells/${cell.slot}-${cell.shape}`;
  const line = (await api(`${files}.line`, `job ${id}'s verdict line`, asText)).trimEnd();
  const [word, verdict, version, shape, seconds, ...more] = line.split(" ");
  const release = inputs.slots.find(({ slot }) => slot === cell.slot).tag;
  if (word !== "upgrade-cell" || verdict !== "PASS" || version !== `version=${release}` || shape !== `shape=${cell.shape}`
    || !/^seconds=\d+$/u.test(seconds) || more.length > 0) {
    refuse(`job ${id}'s verdict line is not a pass of this cell from ${release}`);
  }
  const proof = await api(`${files}.json`, `job ${id}'s proof`, parseJson);
  if (proof?.key !== key || proof.job !== id || proof.pipeline !== pipeline.id || proof.commit !== commit || proof.line !== line) {
    refuse(`job ${id}'s proof is not for this key and job`);
  }
  if (typeof proof.docker !== "string" || !DOCKER_VERSION.test(proof.docker)) refuse(`job ${id}'s proof names no Docker version`);

  if (upgradeCellKey(cell, { ...inputs, entries: entriesOf(commit) }) !== key) refuse(`job ${id}'s commit has other inputs`);
  return { job: id, pipeline: pipeline.id, commit, url, docker: proof.docker };
}

/* One { cell, key, reason, pass? } per cell; without a pass the cell runs. */
async function decide({ env, fetchImpl, cwd }) {
  let inputs;
  let keyed;
  try {
    inputs = currentInputs(env, cwd);
    keyed = UPGRADE_CELLS.map((cell) => ({ cell, key: upgradeCellKey(cell, inputs) }));
  } catch (error) {
    return UPGRADE_CELLS.map((cell) => ({ cell, key: "-", reason: `no key (${error.message})` }));
  }
  const never = neverReuses(env);
  if (never) return keyed.map((entry) => ({ ...entry, reason: never }));

  const deadline = Date.now() + LOOKUP_BUDGET_MS;
  const context = { env, inputs, api: projectApi({ env, fetchImpl, deadline }), entriesOf: commitReader({ cwd, deadline }) };
  return Promise.all(keyed.map(async (entry) => {
    try {
      const pass = await verifiedPass(entry.cell, entry.key, context);
      return { ...entry, pass, reason: `same inputs passed in job ${pass.job}, pipeline ${pass.pipeline}, commit ${pass.commit.slice(0, 12)}` };
    } catch (error) {
      return { ...entry, reason: error.message };
    }
  }));
}

/* An error's text on one line, with no secret and no control character in it. */
function printable(text, env) {
  const secrets = [env.ORBIT_REUSE_TOKEN, env.CI_JOB_TOKEN].filter(Boolean);
  return secrets.reduce((value, secret) => value.split(secret).join("***"), String(text))
    .replaceAll(/[\p{Cc}\s]+/gu, " ")
    .slice(0, MAX_REASON_CHARS);
}

export async function run({
  env = process.env,
  argv = process.argv.slice(2),
  fetchImpl = fetch,
  cwd = process.cwd(),
  log = console.log,
} = {}) {
  const outcomes = await decide({ env, fetchImpl, cwd });
  const lines = outcomes.map(({ cell, key, pass }) => pass
    ? `${cell.id}=skip ${key} ${pass.job} ${pass.pipeline} ${pass.commit} ${pass.url} ${pass.docker}\n`
    : `${cell.id}=run ${key}\n`);
  const destination = argv[0];
  if (destination) {
    mkdirSync(dirname(destination), { recursive: true });
    writeFileSync(destination, lines.join(""));
  }
  for (const { cell, pass, reason } of outcomes) log(`${cell.name}: ${pass ? "skip" : "run"}, ${printable(reason, env)}`);
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  try {
    await run();
  } catch (error) {
    // classify empties the file and goes on: no verdict means the cells run.
    process.exitCode = 1;
    console.log(`the upgrade-cells check failed (${printable(error.message, process.env)}): the cells run`);
  }
}
