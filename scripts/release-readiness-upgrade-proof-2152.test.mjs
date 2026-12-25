import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { UPGRADE_CELLS } from "./ci/upgrade-cell-key.mjs";
import { realLookups, runReadiness } from "./release-readiness.mjs";

/*
 * `upgrade-proof` (#2152 part 3): before the promotion into `main`, every
 * upgrade cell of the promotion merged into `preview` shows a real pass.
 * Written from the specification alone.
 *
 * THE CONTRACT
 *
 * 1. MAIN_CHECKS gains "upgrade-proof"; PREVIEW_CHECKS does not. It reads one
 *    new lookup, upgradeProof(), which needs no version, and git only for the
 *    release tags: the API, the source commit, the remote and its tags come from where the
 *    other lookups take them. It resolves to
 *      { pipeline, cells: [{ name, ok, reason }] }   one per UPGRADE_CELLS entry
 *    and throws when there is no promotion or pipeline to judge. The check
 *    passes only when all of UPGRADE_CELLS are there with `ok` exactly true.
 *    Its message gives, for each failing cell and no other, the cell's name,
 *    the id of the job at fault when there is one, and what is wrong. It then
 *    says to retry the cell's job in the promotion's pipeline, by its id (the
 *    lookup's `pipeline`), and to make a new promotion if the job only skips
 *    again. It never points at a label: the promotion is merged, so its
 *    pipeline's labels are fixed.
 *
 * 2. The promotion is the one merged merge request into `preview` whose
 *    merge_commit_sha is the source commit (the preview tip), from any source
 *    branch: a fix/* branch has carried a release. None fails, and so does more
 *    than one. One that ran no cells is either a `hotfix/*` merge, whose
 *    proof is its branch's push pipeline at the merge's second parent, or an
 *    empty `main` back-merge, whose proof is read where its first parent's is
 *    (at most 3 merges deep); each only when the files are identical, with a
 *    merge that changed files and ran no cell refused (D-D1 sections 3, 4, 7).
 *    An older promotion never stands in. Its pipeline is the newest
 *    merge_request_event pipeline of that merge request for its final `sha`.
 *    GitLab also lists dev's push and schedule pipelines, and pipelines of
 *    earlier pushes, under the merge request.
 *
 * 3. A cell's job is the latest run with its exact name, read from every page
 *    of the pipeline's jobs. (GitLab leaves retried runs out of that list
 *    unless asked with include_retried.) It must be `success`.
 *
 * 4. Lines come from a job's artefacts, as upgrade-cells-gate.mjs reads them,
 *    never from its log: jobs/<id>/artifacts/upgrade-cells/<slot>-<shape>.line,
 *    and beside it the proof, .json. The promotion's own job may show:
 *      PASS   the cell script's line, for this cell's shape and the release in
 *             its slot (see 7). Enough by itself.
 *      SKIP   upgrade-cell-verdict.sh's line (but see 6), for the release in its
 *             slot, as a PASS is (see 7). The job it names must be
 *             `success`, have this cell's name, belong to the pipeline and
 *             commit the line names, and hold a PASS line for the same release
 *             and shape and a proof with that job, pipeline, commit and line
 *             and the key the line begins.
 *    The named job's pipeline must be a merge_request_event pipeline. For the
 *    four `always` cells its merge request must also be one into `preview`.
 *
 * 5. Everything else fails: anything missing, malformed or unreadable, and any
 *    API error. No age limit (owner 123c).
 *
 * 6. One SKIP that names no job is accepted, on `upgrade_cell_rollback:
 *    [latest-3, rollback]` alone: the line upgrade-cell-rollback.sh writes when
 *    latest-3 needs no rollback onto a stop,
 *      upgrade-cell SKIP version=<v> shape=rollback reason="the latest-3 rollback
 *      cell runs only for a blocked starting release, and <v> is not one (#2113)"
 *    (one line, both <v> the same). It counts only when readiness itself finds
 *    that isBlockedStartingRelease(<v>), from ci/upgrade-versions.mjs, answers
 *    exactly false, and that <v> is the release in latest-3 (see 7). No answer
 *    to either question is a failure.
 *
 * 7. The release in latest-N is the Nth newest of the remote's stable tags, less
 *    the retracted ones, when readiness runs. Tags that cannot be read fail
 *    every cell that needs them.
 *
 * The lines and proofs here are the real scripts' output; GitLab is a fake
 * fetch that answers the listings as GitLab does, whichever route is taken.
 */

// The real answer, unless a test makes the question fail.
const blocked = vi.hoisted(() => ({ answer: undefined }));
vi.mock("./ci/upgrade-versions.mjs", async (importOriginal) => {
  const real = await importOriginal();
  return { ...real, isBlockedStartingRelease: (tag) => (blocked.answer ?? real.isBlockedStartingRelease)(tag) };
});

const root = mkdtempSync(join(tmpdir(), "release-readiness-upgrade-proof-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const TOKEN = "TEST-READ-TOKEN-NOT-REAL";
const sha = (digit) => digit.repeat(40);
const TIP = sha("a"); // preview's tip: the promotion's merge commit
const PROMOTED = sha("b"); // dev as promoted
const EARLIER_COMMIT = sha("c"); // where the earlier passes ran
const OLD_TIP = sha("d");
const OLD_PROMOTED = sha("e");

const PROMOTION = 1642;
const EARLIER_MR = 1630;
const OLD_PROMOTION = 1619;
const OTHER_MR = 1638; // into preview, merged as another commit
const PIPELINE = 8124;
const EARLIER_PIPELINE = 8100;
const OLD_PIPELINE = 8000;

// v0.3.8 is a blocked starting release, so all eighteen cells really run.
const SLOTS = { "latest-1": "v0.3.10", "latest-2": "v0.3.9", "latest-3": "v0.3.8" };
// Two releases later latest-3 is not blocked, so its rollback cell skips itself.
const LATER_SLOTS = { "latest-1": "v0.3.12", "latest-2": "v0.3.11", "latest-3": "v0.3.10" };
const cellNamed = (name) => UPGRADE_CELLS.find((cell) => cell.name === name);
const MAIL = cellNamed("upgrade_cell: [latest-1, mail]");
const PLAIN = cellNamed("upgrade_cell: [latest-1, plain]");
const BYSTANDER = cellNamed("upgrade_cell: [latest-2, oidc]");
const ROLLBACK = cellNamed("upgrade_cell_rollback: [latest-3, rollback]");
const ALWAYS = UPGRADE_CELLS.filter(({ always }) => always);

const index = (cell) => UPGRADE_CELLS.indexOf(cell);
const ownJob = (cell) => 97_000 + index(cell);
const earlierJob = (cell) => 90_000 + index(cell);
const oldJob = (cell) => 80_000 + index(cell);
const keyOf = (cell) => createHash("sha256").update(cell.id).digest("hex");
const jobUrl = (id) => `https://gitlab.example.test/ai/orbit/-/jobs/${id}`;

// --- the real scripts' output ------------------------------------------------

const script = (name) => fileURLToPath(new URL(`./ci/${name}`, import.meta.url));
const lines = { pass: new Map(), skip: new Map(), proof: new Map() };
let failLine;
let emptySlotLine;
const notBlockedLines = new Map(); // by the version in latest-3
const tagRepo = (slots) => join(root, `tags-${slots["latest-1"]}`);

// Ends a cell as upgrade-cell.sh ends it; only its Docker clean-up is left out.
const END_CELL = `
end_cell() (
  source "$UPGRADE_CELL"
  cell_cleanup() { :; }
  WORK="$PWD" SLOT="$1" SHAPE="$2" VERSION="$3" V_KIND='' SECONDS=0
  trap cell_finish EXIT
  shift 3
  "$@"
)`;

beforeAll(() => {
  const bin = join(root, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "dockerd"), '#!/bin/sh\necho "Docker version 29.6.2, build 0123abc"\n');
  // The rollback cell's clean-up calls docker: never the host's.
  writeFileSync(join(bin, "docker"), "#!/bin/sh\nexit 1\n");
  for (const name of ["dockerd", "docker"]) chmodSync(join(bin, name), 0o755);
  for (const slots of [SLOTS, LATER_SLOTS]) {
    mkdirSync(join(tagRepo(slots), "scripts"), { recursive: true });
    copyFileSync(fileURLToPath(new URL("./retracted-tags.json", import.meta.url)), join(tagRepo(slots), "scripts", "retracted-tags.json"));
  }
  const notBlocked = Object.values(LATER_SLOTS).concat("v0.3.9");
  for (const version of notBlocked) mkdirSync(join(root, `rollback-${version}`));
  const gates = {
    pass: (cell) => `${cell.id}=run ${keyOf(cell)}`,
    skip: (cell) => `${cell.id}=skip ${keyOf(cell)} ${earlierJob(cell)} ${EARLIER_PIPELINE} ${EARLIER_COMMIT} ${jobUrl(earlierJob(cell))} 29.6.2`,
  };
  for (const [name, line] of Object.entries(gates)) {
    mkdirSync(join(root, name, ".orbit-upgrade"), { recursive: true });
    writeFileSync(join(root, name, ".orbit-upgrade", "gate.env"), `${UPGRADE_CELLS.map(line).join("\n")}\n`);
  }
  mkdirSync(join(root, "other"));
  const program = [
    "set -u",
    END_CELL,
    'cd "$ROOT/pass"',
    ...UPGRADE_CELLS.map((cell) =>
      `{ end_cell ${cell.slot} ${cell.shape} ${SLOTS[cell.slot]} true; CI_JOB_ID=${earlierJob(cell)} bash "$RECORD" ${cell.job} ${cell.slot} ${cell.shape}; } &`),
    'cd "$ROOT/skip"',
    ...UPGRADE_CELLS.map((cell) => `bash "$VERDICT" ${cell.job} ${cell.slot} ${cell.shape} &`),
    'cd "$ROOT/other"',
    'end_cell latest-1 mail v0.3.10 fail seed readback-exited-0 "it broke" &',
    `end_cell latest-2 mail '' skip "slot latest-2 is empty" &`,
    ...notBlocked.map((version) => `(cd "$ROOT/rollback-${version}" && SLOT=latest-3 ORBIT_UPGRADE_SLOT_LATEST_3=${version} bash "$ROLLBACK") &`),
    // Each checkout is its own remote. v1.2.0 is a retracted tag.
    ...[SLOTS, LATER_SLOTS].map((slots) => `(cd "${tagRepo(slots)}" && git init -q && git remote add origin "$PWD" \
      && git -c user.name=t -c user.email=t@example.test commit -q --allow-empty -m t \
      && for tag in v0.3.7 v0.3.8 v0.3.9 v1.2.0 ${Object.values(slots).join(" ")}; do git tag -f "$tag" >/dev/null; done) &`),
    "wait",
  ].join("\n");
  const made = spawnSync("bash", ["-c", program], {
    encoding: "utf8",
    env: {
      PATH: `${bin}:${process.env.PATH}`,
      HOME: root,
      ROOT: root,
      RUNNER_TEMP: root,
      TMPDIR: root,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      ROLLBACK: script("upgrade-cell-rollback.sh"),
      UPGRADE_CELL: script("upgrade-cell.sh"),
      RECORD: script("upgrade-cell-record.sh"),
      VERDICT: script("upgrade-cell-verdict.sh"),
      CI_PIPELINE_ID: String(EARLIER_PIPELINE),
      CI_COMMIT_SHA: EARLIER_COMMIT,
      ORBIT_UPGRADE_SLOT_LATEST_1: SLOTS["latest-1"],
      ORBIT_UPGRADE_SLOT_LATEST_2: SLOTS["latest-2"],
      ORBIT_UPGRADE_SLOT_LATEST_3: SLOTS["latest-3"],
    },
  });
  const read = (...path) => {
    try {
      return readFileSync(join(root, ...path), "utf8");
    } catch (error) {
      throw new Error(`the cell scripts wrote no ${path.join("/")}: ${made.stdout}${made.stderr}`, { cause: error });
    }
  };
  for (const cell of UPGRADE_CELLS) {
    const file = `${cell.slot}-${cell.shape}`;
    lines.pass.set(cell, read("pass", "upgrade-cells", `${file}.line`));
    lines.proof.set(cell, read("pass", "upgrade-cells", `${file}.json`));
    lines.skip.set(cell, read("skip", "upgrade-cells", `${file}.line`));
  }
  for (const version of notBlocked) notBlockedLines.set(version, read(`rollback-${version}`, "upgrade-cells", "latest-3-rollback.line"));
  failLine = read("other", "upgrade-cells", "latest-1-mail.line");
  emptySlotLine = read("other", "upgrade-cells", "latest-2-mail.line");
  const built = [SLOTS, LATER_SLOTS].map((slots) => buildShapes(tagRepo(slots)));
  expect(built[1]).toEqual(built[0]);
  Object.assign(shapes, built[0]);
});

// --- the merge shapes: one real repository each, built once, by plumbing -----

const shapes = {};
const GIT_ENV = {
  PATH: process.env.PATH,
  HOME: root,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.test",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.test",
  GIT_AUTHOR_DATE: "2020-01-01T00:00:00Z",
  GIT_COMMITTER_DATE: "2020-01-01T00:00:00Z",
};

// The same commit ids in both repositories (fixed dates), so a tip is one value.
function buildShapes(dir) {
  const run = (args, input) => {
    const result = spawnSync("git", args, { cwd: dir, input, encoding: "utf8", env: GIT_ENV });
    if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
    return result.stdout.trim();
  };
  const tree = (text) => run(["mktree"], `100644 blob ${run(["hash-object", "-w", "--stdin"], text)}\tfile\n`);
  const commit = (treeId, parents, message) => run(["commit-tree", treeId, ...parents.flatMap((parent) => ["-p", parent]), "-m", message]);
  const [promoted, hotfixed, other] = ["promoted files", "hotfix files", "other files"].map(tree);
  const out = {};
  out.BASE = commit(promoted, [], "base");
  out.MAINC = commit(other, [], "main");
  out.PROMO = commit(promoted, [out.BASE], "promotion merge");
  // Empty back-merges of main, one on top of the other: the tree never moves.
  out.BM = [];
  for (let at = 0; at < 4; at += 1) out.BM.push(commit(promoted, [at === 0 ? out.PROMO : out.BM[at - 1], out.MAINC], `back-merge ${at}`));
  out.BMX = commit(other, [out.PROMO, out.MAINC], "back-merge that changed files");
  out.HF = commit(hotfixed, [out.BASE], "hotfix tip");
  out.HM = commit(hotfixed, [out.PROMO, out.HF], "hotfix merge");
  out.HMX = commit(other, [out.PROMO, out.HF], "hotfix merge that changed files");
  out.HM1 = commit(hotfixed, [out.HF], "one parent");
  out.HB = commit(hotfixed, [out.HM, out.MAINC], "back-merge on a hotfix");
  const names = Object.entries(out).flatMap(([name, value]) => (Array.isArray(value) ? value.map((id, at) => [`${name}${at}`, id]) : [[name, value]]));
  run(["update-ref", "--stdin"], `${names.map(([name, id]) => `update refs/shapes/${name} ${id}`).join("\n")}\n`);
  return out;
}

// --- the fake GitLab ---------------------------------------------------------

const mergeRequest = (iid, source, target, change = {}) => ({
  iid, source_branch: source, target_branch: target, state: "merged", sha: sha("9"), merge_commit_sha: sha("8"), squash_commit_sha: null, ...change,
});

/*
 * One released state. `own` are the cells the promotion ran itself; the rest
 * skipped, on passes from a merge request into `earlierTarget`. An older
 * promotion with eighteen passes of its own is always there to be mistaken for
 * the right one.
 */
function world({ own = ALWAYS, earlierTarget = "dev" } = {}) {
  const pipelines = new Map();
  const jobs = new Map();
  const pipeline = (id, commit, ref, source = "merge_request_event", status = "success") => pipelines.set(id, { ...LONG_AGO, id, sha: commit, ref, source, status });
  const job = (id, name, pipelineId, files = {}, change = {}) => jobs.set(id, { id, name, status: "success", allow_failure: false, pipelineId, files, retried: false, ...change });
  pipeline(PIPELINE, PROMOTED, `refs/merge-requests/${PROMOTION}/head`);
  pipeline(PIPELINE - 1, PROMOTED, "dev", "push");
  pipeline(EARLIER_PIPELINE, EARLIER_COMMIT, `refs/merge-requests/${EARLIER_MR}/head`);
  pipeline(OLD_PIPELINE, OLD_PROMOTED, `refs/merge-requests/${OLD_PROMOTION}/head`);
  job(96_000, "classify", PIPELINE);
  job(95_000, "lint", PIPELINE - 1);
  for (const cell of UPGRADE_CELLS) {
    const path = `upgrade-cells/${cell.slot}-${cell.shape}`;
    const passed = () => ({ [`${path}.line`]: lines.pass.get(cell), [`${path}.json`]: lines.proof.get(cell) });
    job(ownJob(cell), cell.name, PIPELINE, own.includes(cell) ? { [`${path}.line`]: lines.pass.get(cell) } : { [`${path}.line`]: lines.skip.get(cell) });
    job(earlierJob(cell), cell.name, EARLIER_PIPELINE, passed());
    job(oldJob(cell), cell.name, OLD_PIPELINE, { [`${path}.line`]: lines.pass.get(cell) });
  }
  return {
    pipelines,
    jobs,
    pipeline,
    job,
    // As GitLab lists them: any merge request that holds the commit, newest first.
    ofCommit: new Map([[TIP, [1650, 1644, PROMOTION, OTHER_MR]], [OLD_TIP, [1650, 1644, PROMOTION, OTHER_MR, OLD_PROMOTION]]]),
    mergeRequests: new Map([
      mergeRequest(1650, "preview", "main", { state: "opened", sha: TIP, merge_commit_sha: null }),
      mergeRequest(1644, "preview", "dev", { sha: TIP }),
      mergeRequest(PROMOTION, "dev", "preview", { sha: PROMOTED, merge_commit_sha: TIP }),
      mergeRequest(1641, "dev", "preview", { state: "closed", sha: PROMOTED, merge_commit_sha: null }),
      mergeRequest(OTHER_MR, "fix/other", "preview"),
      mergeRequest(EARLIER_MR, "batch-a", earlierTarget, { sha: EARLIER_COMMIT }),
      mergeRequest(OLD_PROMOTION, "dev", "preview", { sha: OLD_PROMOTED, merge_commit_sha: OLD_TIP }),
    ].map((entry) => [entry.iid, entry])),
    // Extra pipelines GitLab lists under a merge request, besides those on its own ref.
    alsoListed: new Map([[PROMOTION, [PIPELINE - 1]]]),
    fault: () => undefined,
    repoDir: tagRepo(SLOTS),
  };
}

// A promotion two releases later: latest-3 is not blocked and its rollback cell
// says so; the other seventeen passed.
function laterWorld() {
  const state = world({ own: UPGRADE_CELLS });
  for (const cell of UPGRADE_CELLS) {
    state.jobs.get(ownJob(cell)).files[lineOf(cell)] = lines.pass.get(cell).replace(SLOTS[cell.slot], LATER_SLOTS[cell.slot]);
  }
  state.jobs.get(ownJob(ROLLBACK)).files[lineOf(ROLLBACK)] = notBlockedLines.get(LATER_SLOTS["latest-3"]);
  state.repoDir = tagRepo(LATER_SLOTS);
  return state;
}

const lineOf = (cell) => `upgrade-cells/${cell.slot}-${cell.shape}.line`;
const proofOf = (cell) => `upgrade-cells/${cell.slot}-${cell.shape}.json`;
// Years ago: a pass has no age limit (owner 123c), so every pass here is old.
const LONG_AGO = { created_at: "2020-01-02T03:04:05.000Z", started_at: "2020-01-02T03:04:05.000Z", finished_at: "2020-01-02T03:05:05.000Z" };
const refusal = (status) => ({ ok: false, status, headers: { get: () => null }, json: async () => ({ message: `${status}` }), text: async () => `${status}` });
const body = (text) => ({ ok: true, status: 200, headers: { get: () => null }, json: async () => JSON.parse(text), text: async () => text });

function answer(state, url) {
  const query = url.searchParams;
  const route = decodeURIComponent(url.pathname).replace(/^\/api\/v4\/projects\/49\//u, "");
  const reply = (value) => (value === undefined ? refusal(404) : body(JSON.stringify(value)));
  const paged = (list) => {
    const size = Math.min(Number(query.get("per_page") ?? 20), 100);
    const page = Number(query.get("page") ?? 1);
    return reply(list.slice((page - 1) * size, page * size));
  };
  const matching = (names) => (entry) => names.every((name) => !query.has(name) || query.get(name) === "all" || String(entry[name]) === query.get(name));
  const newestFirst = (list) => [...list].sort((a, b) => b.id - a.id);
  const mergeEvents = (iid) => newestFirst([...state.pipelines.values()].filter(({ ref }) => ref === `refs/merge-requests/${iid}/head`));
  const asJob = ({ id, name, status, allow_failure, pipelineId }) => {
    const pipeline = state.pipelines.get(pipelineId);
    return { ...LONG_AGO, id, name, status, allow_failure, ref: pipeline.ref, web_url: jobUrl(id), commit: { id: pipeline.sha }, pipeline: { ...pipeline } };
  };
  let match;
  if ((match = /^repository\/commits\/([0-9a-f]{40})\/merge_requests$/u.exec(route))) {
    return paged((state.ofCommit.get(match[1]) ?? []).map((iid) => state.mergeRequests.get(iid)));
  }
  if (route === "repository/compare") return reply({ diffs: [] });
  if (/^jobs\/\d+\/trace$/u.test(route)) return body("the gate ran\n");
  if (route === "merge_requests") return paged([...state.mergeRequests.values()].filter(matching(["source_branch", "target_branch", "state"])));
  if ((match = /^merge_requests\/(\d+)$/u.exec(route))) {
    const found = state.mergeRequests.get(Number(match[1]));
    return reply(found && { ...found, head_pipeline: mergeEvents(found.iid)[0] ?? null });
  }
  if ((match = /^merge_requests\/(\d+)\/pipelines$/u.exec(route))) {
    const iid = Number(match[1]);
    return paged([...mergeEvents(iid), ...(state.alsoListed.get(iid) ?? []).map((id) => state.pipelines.get(id))]);
  }
  if (route === "pipelines") return paged(newestFirst([...state.pipelines.values()].filter(matching(["ref", "sha", "source", "status"]))));
  if ((match = /^pipelines\/(\d+)$/u.exec(route))) return reply(state.pipelines.get(Number(match[1])));
  if ((match = /^pipelines\/(\d+)\/jobs$/u.exec(route))) {
    const wanted = Number(match[1]);
    const retried = query.get("include_retried") === "true";
    return paged(newestFirst([...state.jobs.values()].filter((job) => job.pipelineId === wanted && (retried || !job.retried))).map(asJob));
  }
  if ((match = /^jobs\/(\d+)$/u.exec(route))) {
    const found = state.jobs.get(Number(match[1]));
    return reply(found && asJob(found));
  }
  if ((match = /^jobs\/(\d+)\/artifacts\/(.+)$/u.exec(route))) {
    const text = state.jobs.get(Number(match[1]))?.files[match[2]];
    return text === undefined ? refusal(404) : body(text);
  }
  return refusal(404);
}

const ENV = { CI_API_V4_URL: "https://gitlab.example.test/api/v4", CI_PROJECT_ID: "49", CI_COMMIT_SHA: TIP, ORBIT_REUSE_TOKEN: TOKEN };
beforeEach(() => {
  for (const name of ["CI_MERGE_REQUEST_SOURCE_BRANCH_SHA", "GITLAB_TOKEN", "CI_JOB_TOKEN"]) vi.stubEnv(name, undefined);
  for (const [name, value] of Object.entries(ENV)) vi.stubEnv(name, value);
});
afterEach(() => {
  blocked.answer = undefined;
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

// The check's result against a state, and every request it made. The other
// checks have no lookups here, so they fail without starting anything.
async function check(state) {
  const asked = [];
  if (state.tip) vi.stubEnv("CI_COMMIT_SHA", state.tip);
  vi.stubGlobal("fetch", async (input) => {
    const url = new URL(String(input));
    asked.push(`${url.pathname}${url.search}`);
    return state.fault(`${url.pathname}${url.search}`) ?? answer(state, url);
  });
  const { upgradeProof } = realLookups({ repoDir: state.repoDir, target: "main", remote: "origin" });
  const report = await runReadiness({ target: "main", repoDir: root, lookups: { upgradeProof } });
  const result = report.results.find(({ id }) => id === "upgrade-proof");
  expect(result, "no upgrade-proof check ran for --target main").toBeDefined();
  return { ...result, asked };
}

const blamed = ({ message }) => UPGRADE_CELLS.map(({ name }) => name).filter((name) => message.includes(name));

async function expectPass(state) {
  const result = await check(state);
  expect(result.ok, result.message).toBe(true);
  return result;
}

// The untouched state passes and the changed one fails, so a check that always
// fails cannot pass this. The message blames `cell` and says each of `why`.
async function failsAfter(change, { options, base = () => world(options), cell, why = [] } = {}) {
  await expectPass(base());
  const state = base();
  change(state);
  const result = await check(state);
  expect(result.ok, result.message).toBe(false);
  if (cell) {
    expect(result.message).toContain(cell.name);
    expect(result.message, "a cell with its proof is not blamed").not.toContain(BYSTANDER.name);
  }
  for (const part of why) expect(result.message).toContain(String(part));
  return result;
}

const ownLine = (cell, text) => (state) => { state.jobs.get(ownJob(cell)).files[lineOf(cell)] = text; };
const setOwn = (cell, change) => (state) => Object.assign(state.jobs.get(ownJob(cell)), change);
const setNamed = (cell, change) => (state) => Object.assign(state.jobs.get(earlierJob(cell)), change);
const editProof = (cell, change) => (state) => {
  const { files } = state.jobs.get(earlierJob(cell));
  files[proofOf(cell)] = JSON.stringify({ ...JSON.parse(files[proofOf(cell)]), ...change });
};

// --- the check ---------------------------------------------------------------

describe("upgrade-proof accepts", () => {
  it("the usual promotion: four cells passed on it, fourteen stand on a dev merge request's passes", async () => {
    await expectPass(world());
  });

  it("a promotion that ran all eighteen itself", async () => {
    await expectPass(world({ own: UPGRADE_CELLS }));
  });

  // !1560 did this, and became v0.3.10.
  it.each([["ran all eighteen", UPGRADE_CELLS], ["ran four and skipped the rest", ALWAYS]])("a promotion from a fix branch that %s", async (_name, own) => {
    const state = world({ own });
    state.mergeRequests.get(PROMOTION).source_branch = "fix/2051-example-preview";
    await expectPass(state);
  });

  it("all eighteen standing on a pass from a merge request into preview (60a)", async () => {
    await expectPass(world({ own: [], earlierTarget: "preview" }));
  });

  it("the four standing on an earlier pipeline of the promotion itself, after a re-push", async () => {
    const state = world({ own: [] });
    state.pipelines.get(EARLIER_PIPELINE).ref = `refs/merge-requests/${PROMOTION}/head`;
    await expectPass(state);
  });

  it("cells listed past the first hundred jobs of the pipeline", async () => {
    const state = world();
    for (let n = 0; n < 150; n += 1) state.job(98_000 + n, `later job ${n}`, PIPELINE);
    await expectPass(state);
  });
});

describe("upgrade-proof: the promotion's own job", () => {
  it("fails when any one of the eighteen has no job, naming it", async () => {
    await expectPass(world({ own: UPGRADE_CELLS }));
    for (const cell of UPGRADE_CELLS) {
      const state = world({ own: UPGRADE_CELLS });
      state.jobs.delete(ownJob(cell));
      const result = await check(state);
      expect(result.ok, cell.name).toBe(false);
      expect(blamed(result)).toEqual([cell.name]);
    }
  });

  it("fails when any one of the eighteen passed for a release that is not in its slot, naming it", async () => {
    await expectPass(world({ own: UPGRADE_CELLS }));
    for (const cell of UPGRADE_CELLS) {
      const state = world({ own: UPGRADE_CELLS });
      ownLine(cell, lines.pass.get(cell).replace(SLOTS[cell.slot], cell.slot === "latest-1" ? SLOTS["latest-2"] : SLOTS["latest-1"]))(state);
      const result = await check(state);
      expect(result.ok, cell.name).toBe(false);
      expect(blamed(result)).toEqual([cell.name]);
      expect(result.message).toContain(String(ownJob(cell)));
    }
  });

  it("fails when newer releases have moved every slot since the cells passed", async () => {
    await failsAfter((state) => { state.repoDir = tagRepo(LATER_SLOTS); }, { options: { own: UPGRADE_CELLS } });
  });

  it("fails when the release tags that say what is in the slot cannot be read", async () => {
    const result = await failsAfter((state) => { state.repoDir = root; }, { options: { own: UPGRADE_CELLS } });
    expect(blamed(result)).toHaveLength(UPGRADE_CELLS.length);
  });

  it("names every failing cell, not only the first", async () => {
    await failsAfter((state) => {
      state.jobs.delete(ownJob(MAIL));
      state.jobs.delete(ownJob(PLAIN));
    }, { cell: MAIL, why: [PLAIN.name] });
  });

  // A job that did not end well proves nothing, whatever line it left behind.
  it.each(["failed", "canceled", "skipped", "manual", "running", "created"])("fails when the job is %s, even with a PASS line", async (status) => {
    await failsAfter(setOwn(PLAIN, { status }), { cell: PLAIN, why: [ownJob(PLAIN), status] });
  });

  it("fails when the job failed but was allowed to", async () => {
    await failsAfter(setOwn(PLAIN, { status: "failed", allow_failure: true }), { cell: PLAIN });
  });

  // Green with no line: the lane's own skip, or a cell that never started.
  it("fails for a green job that left no line", async () => {
    await failsAfter((state) => { state.jobs.get(ownJob(PLAIN)).files = {}; }, { cell: PLAIN, why: [ownJob(PLAIN)] });
  });

  it.each([
    ["is empty", () => ""],
    ["is a FAIL", () => failLine],
    ["is the SKIP of an empty slot, which names no job", () => emptySlotLine],
    ["is another shape's PASS", () => lines.pass.get(PLAIN)],
    ["is another shape's SKIP", () => lines.skip.get(cellNamed("upgrade_cell: [latest-1, oidc]"))],
    ["is a PASS cut short", () => lines.pass.get(MAIL).replace(/ seconds=\d+/u, "")],
    ["only quotes a PASS", () => `echo ${lines.pass.get(MAIL)}`],
    ["is a SKIP that names no job", () => lines.skip.get(MAIL).replace(/in job \d+, /u, "")],
    ["is a SKIP that names no key", () => lines.skip.get(MAIL).replace(/, key [0-9a-f]+/u, "")],
  ])("fails when the line %s", async (_name, line) => {
    await failsAfter((state) => ownLine(MAIL, line())(state), { cell: MAIL, why: [ownJob(MAIL)] });
  });
});

// The promotion is merged, so its labels are fixed: only a retry or a new one helps.
describe("upgrade-proof: what a failure tells the reader to do", () => {
  it.each([
    ["failed", setOwn(PLAIN, { status: "failed" })],
    ["is missing", (state) => state.jobs.delete(ownJob(PLAIN))],
    ["skipped on a pass that does not count", (state) => ownLine(PLAIN, lines.skip.get(PLAIN))(state)],
  ])("when a cell %s: retry it in the promotion's pipeline, else promote again, never a label", async (_name, change) => {
    const { message } = await failsAfter(change, { cell: PLAIN });
    expect(message).toMatch(/\bretry\b/iu);
    expect(message).toMatch(new RegExp(`\\bpipeline ${PIPELINE}\\b`, "u"));
    expect(message).toMatch(/\bnew promotion\b/iu);
    expect(message).not.toMatch(/rerun|label/iu);
  });
});

describe("upgrade-proof: a retried job counts by its latest run", () => {
  const retry = (cell, first, second) => (state) => {
    Object.assign(state.jobs.get(ownJob(cell)), first, { retried: true });
    state.job(99_000, cell.name, PIPELINE, { [lineOf(cell)]: lines.pass.get(cell) }, second);
  };

  it.each(["failed", "canceled"])("passes when the first run was %s and the retry passed", async (status) => {
    const state = world();
    retry(PLAIN, { status, files: {} }, {})(state);
    await expectPass(state);
  });

  it("fails when the first run passed and the retry failed", async () => {
    await failsAfter(retry(PLAIN, {}, { status: "failed" }), { cell: PLAIN, why: [99_000] });
  });
});

describe("upgrade-proof: the job a SKIP names", () => {
  const named = earlierJob(MAIL);

  it.each(["failed", "canceled", "running"])("fails when it is %s", async (status) => {
    await failsAfter(setNamed(MAIL, { status }), { cell: MAIL, why: [named, status] });
  });

  it("fails when it does not exist", async () => {
    await failsAfter((state) => state.jobs.delete(named), { cell: MAIL, why: [named] });
  });

  it("fails when it is another job, even one with this cell's files", async () => {
    await failsAfter(setNamed(MAIL, { name: "upgrade_cell: [latest-1, plain]" }), { cell: MAIL, why: [named] });
  });

  it.each([
    ["is gone", () => undefined],
    ["is empty", () => ""],
    ["is a FAIL", () => failLine],
    ["is itself a SKIP: a pass is never handed on", () => lines.skip.get(MAIL)],
    ["is another shape's PASS", () => lines.pass.get(PLAIN)],
    ["is a PASS from another release", () => lines.pass.get(MAIL).replace("v0.3.10", "v0.3.9")],
  ])("fails when its line %s", async (_name, line) => {
    await failsAfter((state) => {
      state.jobs.get(named).files[lineOf(MAIL)] = line();
      // The proof agrees, so only the line itself can be what is refused.
      editProof(MAIL, { line: (line() ?? "").split("\n")[0] })(state);
    }, { cell: MAIL, why: [named] });
  });

  it.each([
    ["is gone", (state) => { delete state.jobs.get(named).files[proofOf(MAIL)]; }],
    ["is not JSON", (state) => { state.jobs.get(named).files[proofOf(MAIL)] = "{"; }],
    ["has another key", editProof(MAIL, { key: "f".repeat(64) })],
    ["is another job's", editProof(MAIL, { job: named + 1 })],
    ["is another pipeline's", editProof(MAIL, { pipeline: EARLIER_PIPELINE + 1 })],
    ["is another commit's", editProof(MAIL, { commit: sha("7") })],
    ["has another line", editProof(MAIL, { line: "upgrade-cell PASS version=v0.3.10 shape=mail seconds=999" })],
  ])("fails when its proof %s", async (_name, change) => {
    await failsAfter(change, { cell: MAIL, why: [named] });
  });

  it("fails when GitLab has it in another pipeline, though the SKIP and the proof agree", async () => {
    await failsAfter(setNamed(MAIL, { pipelineId: OLD_PIPELINE }), { cell: MAIL, why: [named] });
  });

  it("fails when it ran in another pipeline than the SKIP says", async () => {
    await failsAfter(ownLine(MAIL, lines.skip.get(MAIL).replace(`pipeline ${EARLIER_PIPELINE}`, "pipeline 8101")), { cell: MAIL, why: [named] });
  });

  it("fails when it ran on another commit than the SKIP says", async () => {
    await failsAfter(ownLine(MAIL, lines.skip.get(MAIL).replace(EARLIER_COMMIT.slice(0, 12), "777777777777")), { cell: MAIL, why: [named] });
  });
});

describe("upgrade-proof: the release a SKIP is about", () => {
  const options = { own: [], earlierTarget: "preview" };

  it("fails when any one of the eighteen skipped for a release that is not in its slot, naming it", async () => {
    await expectPass(world(options));
    for (const cell of UPGRADE_CELLS) {
      // The SKIP, the pass it names and that pass's proof all agree on the release.
      const state = world(options);
      const other = (text) => text.replace(SLOTS[cell.slot], cell.slot === "latest-1" ? SLOTS["latest-2"] : SLOTS["latest-1"]);
      ownLine(cell, other(lines.skip.get(cell)))(state);
      const { files } = state.jobs.get(earlierJob(cell));
      files[lineOf(cell)] = other(files[lineOf(cell)]);
      files[proofOf(cell)] = other(files[proofOf(cell)]);
      const result = await check(state);
      expect(result.ok, cell.name).toBe(false);
      expect(blamed(result)).toEqual([cell.name]);
      expect(result.message).toContain(String(ownJob(cell)));
    }
  });

  it.each([
    ["newer releases have moved every slot since", () => tagRepo(LATER_SLOTS)],
    ["the release tags cannot be read", () => root],
  ])("fails for all eighteen when %s", async (_name, repoDir) => {
    const result = await failsAfter((state) => { state.repoDir = repoDir(); }, { options });
    expect(blamed(result)).toHaveLength(UPGRADE_CELLS.length);
  });
});

describe("upgrade-proof: the pipeline of the job a SKIP names", () => {
  // Only a merge-request pipeline is free of variables a caller could set.
  it.each([["push", "hotfix/1.2"], ["schedule", "dev"], ["web", "dev"], ["api", "dev"]])("fails for each of the fourteen when it is a %s pipeline", async (source, ref) => {
    const result = await failsAfter((state) => Object.assign(state.pipelines.get(EARLIER_PIPELINE), { source, ref }));
    expect(blamed(result)).toEqual(UPGRADE_CELLS.filter(({ always }) => !always).map(({ name }) => name));
  });
});

describe("upgrade-proof: the four that always run", () => {
  const options = { own: [], earlierTarget: "preview" };

  it.each(ALWAYS.map((cell) => [cell.name, cell]))("fails when %s stands on a dev merge request's pass", async (_name, cell) => {
    await expectPass(world({ own: ALWAYS }));
    const result = await check(world({ own: ALWAYS.filter((other) => other !== cell) }));
    expect(result.ok, result.message).toBe(false);
    expect(blamed(result)).toEqual([cell.name]);
    expect(result.message).toContain(String(earlierJob(cell)));
  });

  it("fails when the pass is from a push", async () => {
    const result = await failsAfter((state) => Object.assign(state.pipelines.get(EARLIER_PIPELINE), { source: "push", ref: "hotfix/1.2" }), { options });
    expect(blamed(result)).toEqual(expect.arrayContaining(ALWAYS.map(({ name }) => name)));
  });

  it("fails when the merge request of the pass cannot be found", async () => {
    await failsAfter((state) => state.mergeRequests.delete(EARLIER_MR), { options, cell: PLAIN });
  });

  it("fails when the pass has another key", async () => {
    await failsAfter(editProof(PLAIN, { key: "f".repeat(64) }), { options, cell: PLAIN, why: [earlierJob(PLAIN)] });
  });
});

describe("upgrade-proof: the latest-3 rollback cell that has nothing to do", () => {
  const printed = () => notBlockedLines.get("v0.3.10");
  const refused = (change) => failsAfter(change, { base: laterWorld, cell: ROLLBACK, why: [ownJob(ROLLBACK)] });

  it("is accepted when latest-3 is not a blocked starting release", async () => {
    expect(printed()).toBe('upgrade-cell SKIP version=v0.3.10 shape=rollback reason="the latest-3 rollback cell runs only for a blocked starting release, and v0.3.10 is not one (#2113)"\n');
    await expectPass(laterWorld());
  });

  // v0.3.8 is blocked and is latest-3 here: the cell had to run.
  it("fails when latest-3 is blocked, whatever the line claims", async () => {
    await expectPass(laterWorld());
    await failsAfter((state) => ownLine(ROLLBACK, printed().replaceAll("v0.3.10", "v0.3.8"))(state), { options: { own: UPGRADE_CELLS }, cell: ROLLBACK, why: [ownJob(ROLLBACK)] });
  });

  it("fails for every other cell that shows the same line", async () => {
    await expectPass(laterWorld());
    for (const cell of UPGRADE_CELLS.filter((other) => other !== ROLLBACK)) {
      // In the cell's own shape, so that only the cell can be what is refused.
      const state = laterWorld();
      ownLine(cell, printed().replace("shape=rollback", `shape=${cell.shape}`))(state);
      const result = await check(state);
      expect(result.ok, cell.name).toBe(false);
      expect(blamed(result)).toEqual([cell.name]);
    }
  });

  it.each(["v0.3.9", "v0.3.11", "v0.3.12"])("fails when the line is about %s, which is not latest-3", async (version) => {
    await refused((state) => ownLine(ROLLBACK, notBlockedLines.get(version))(state));
  });

  it.each([
    ["names two releases", (line) => line.replace("and v0.3.10", "and v0.3.9")],
    ["speaks of another slot", (line) => line.replace("the latest-3", "the latest-2")],
    ["has another shape", (line) => line.replace("shape=rollback", "shape=plain")],
    ["gives another reason", (line) => line.replace("is not one (#2113)", "was not tried")],
    ["goes on after the reason", (line) => line.replace("\n", " and more\n")],
    ["is only quoted", (line) => `echo ${line}`],
  ])("fails when the line %s", async (_name, edit) => {
    await refused((state) => ownLine(ROLLBACK, edit(printed()))(state));
  });

  it("fails when the job that shows the line did not succeed", async () => {
    await refused(setOwn(ROLLBACK, { status: "failed" }));
  });

  it.each([
    ["throws", () => { throw new Error("no list"); }],
    ["answers nothing", () => undefined],
    ["answers null", () => null],
    ["says it is blocked", () => true],
  ])("fails when asking whether the release is blocked %s", async (_name, answer) => {
    await refused(() => { blocked.answer = answer; });
  });

  it("fails when the release tags cannot be read", async () => {
    await expectPass(laterWorld());
    const state = laterWorld();
    state.repoDir = root;
    expect((await check(state)).ok).toBe(false);
  });
});

describe("upgrade-proof: which pipeline is judged", () => {
  const brokenPromotion = (state) => {
    for (const cell of UPGRADE_CELLS) state.jobs.delete(ownJob(cell));
  };

  it("is not an older promotion's, however green", async () => {
    await failsAfter(brokenPromotion);
  });

  it.each([
    ["went into another branch", { target_branch: "dev" }],
    ["is not merged", { state: "closed" }],
  ])("fails when the merge request that made the tip %s, and says so", async (_name, change) => {
    const result = await failsAfter((state) => Object.assign(state.mergeRequests.get(PROMOTION), change));
    expect(result.message).toMatch(/promotion|merge request/iu);
  });

  it("fails when two merged merge requests claim the tip, and says so", async () => {
    const result = await failsAfter((state) => { state.mergeRequests.get(OTHER_MR).merge_commit_sha = TIP; });
    expect(result.message).toMatch(/promotion|merge request/iu);
  });

  it("fails when the promotion's merge commit is another commit than the tip", async () => {
    await failsAfter((state) => { state.mergeRequests.get(PROMOTION).merge_commit_sha = sha("6"); });
  });

  it("is the newest one at the merged commit: a red earlier one there does not matter", async () => {
    const state = world();
    state.pipeline(PIPELINE - 10, PROMOTED, `refs/merge-requests/${PROMOTION}/head`, "merge_request_event", "failed");
    state.job(1000, PLAIN.name, PIPELINE - 10, {}, { status: "failed" });
    await expectPass(state);
  });

  it("is the newest one at the merged commit: a green earlier one there does not help", async () => {
    await failsAfter((state) => {
      state.pipeline(PIPELINE + 1, PROMOTED, `refs/merge-requests/${PROMOTION}/head`);
      state.job(1000, "classify", PIPELINE + 1);
    });
  });

  it("is never one for an earlier push of the same merge request", async () => {
    await failsAfter((state) => { state.pipelines.get(PIPELINE).sha = sha("5"); });
  });

  it("is never dev's own newer pipeline on the same commit", async () => {
    const state = world();
    state.pipeline(PIPELINE + 5, PROMOTED, "dev", "schedule");
    state.job(1000, "nightly", PIPELINE + 5);
    state.alsoListed.set(PROMOTION, [PIPELINE + 5, PIPELINE - 1]);
    await expectPass(state);
  });
});

describe("upgrade-proof never passes on doubt", () => {
  const options = { own: [PLAIN], earlierTarget: "preview" };

  // Each answer the check used is spoiled in turn, whatever routes it chose. Of
  // the requests about one job, only those for a cell of each kind: one that
  // passed, one of the four that skipped, one of the fourteen. Each check reads
  // the git tags, so all eighteen would be slow and show nothing more.
  const oneOfEach = [PLAIN, cellNamed("upgrade_cell_rollback: [latest-1, rollback]"), MAIL].flatMap((cell) => [ownJob(cell), earlierJob(cell)]);
  const worthSpoiling = (request) => {
    const job = /\/jobs\/(\d+)/u.exec(request);
    return !job || oneOfEach.includes(Number(job[1]));
  };
  it.each([
    ["a server error", () => refusal(500)],
    ["a refused credential", () => refusal(401)],
    ["an answer of the wrong form", () => body("{}")],
    ["no answer", () => { throw new TypeError("fetch failed"); }],
  ])("fails when any one of its requests gets %s, and never prints the credential", async (_name, spoiled) => {
    const { asked } = await expectPass(world(options));
    expect(asked.length).toBeGreaterThan(UPGRADE_CELLS.length);
    const spoil = [...new Set(asked)].filter(worthSpoiling);
    expect(spoil.length).toBeGreaterThan(oneOfEach.length);
    for (const request of spoil) {
      const state = world(options);
      state.fault = (path) => (path === request ? spoiled() : undefined);
      const result = await check(state);
      expect(result.ok, request).toBe(false);
      expect(result.message.trim()).not.toBe("");
      expect(result.message).not.toContain(TOKEN);
    }
  });

  it("fails with no credential to read GitLab with", async () => {
    await expectPass(world());
    vi.stubEnv("ORBIT_REUSE_TOKEN", undefined);
    expect((await check(world())).ok).toBe(false);
  });

  const report = async (upgradeProof) =>
    (await runReadiness({ target: "main", repoDir: root, lookups: { upgradeProof } })).results.find(({ id }) => id === "upgrade-proof");
  const proven = () => UPGRADE_CELLS.map(({ name }) => ({ name, ok: true, reason: "" }));

  it.each([
    ["nothing", () => null],
    ["no cells", () => ({ cells: [] })],
    ["seventeen cells", () => ({ cells: proven().slice(1) })],
    ["a cell neither passed nor failed", () => ({ cells: proven().map((cell, at) => (at === 0 ? { ...cell, ok: undefined } : cell)) })],
  ])("fails when the lookup gives %s", async (_name, answered) => {
    expect((await report(async () => ({ cells: proven() })))?.ok).toBe(true);
    const result = await report(async () => answered());
    expect(result.ok).toBe(false);
    expect(result.message).toContain(UPGRADE_CELLS[0].name);
  });
});

describe("the GitLab credential", () => {
  // A followed redirect would hand the token's header to whichever host it names.
  // Every real lookup runs, so a new one that asks GitLab is held to this too.
  it.each([["preview", "slow-gates-green"], ["main", "upgrade-proof"]])("is never sent on a request that would follow a redirect: --target %s", async (target, gitlabCheck) => {
    const state = world();
    // What slow-gates-green looks for, on dev's own pipeline.
    ["screens_chromium 1/3", "screens_chromium 2/3", "screens_chromium 3/3", "smoke 1/2", "smoke 2/2", "fast_coverage"].forEach((name, at) => state.job(94_000 + at, name, PIPELINE - 1));
    const calls = [];
    vi.stubGlobal("fetch", async (input, init) => {
      const url = new URL(String(input));
      const gitlab = url.href.startsWith(`${ENV.CI_API_V4_URL}/`);
      if (gitlab) calls.push({ path: url.pathname, redirect: init?.redirect });
      return gitlab ? answer(state, url) : refusal(404);
    });
    // The registry lookups call docker: the stand-in, never the network.
    vi.stubEnv("PATH", `${join(root, "bin")}:${process.env.PATH}`);
    const lookups = realLookups({ repoDir: state.repoDir, target, remote: "origin" });
    const { results } = await runReadiness({ target, repoDir: state.repoDir, lookups });
    // It passes, so it made every one of its requests.
    const asked = results.find(({ id }) => id === gitlabCheck);
    expect(asked?.ok, asked?.message).toBe(true);
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.filter(({ redirect }) => redirect !== "error")).toEqual([]);
  });
});

// --- a hotfix or a back-merge on top (D-D1, D-S1) ----------------------------

const HOTFIX_MR = 1701;
const BACKMERGE_MR = 1702; // main into preview, on the hotfix merge
const HOTFIX_PIPELINE = 8300;
const HOTFIX_BRANCH = "hotfix/1.2";
const SIGN_JOB = 99_900;
const hotfixJob = (cell) => 99_000 + index(cell);
const twelve = (commit) => commit.slice(0, 12);
const rollbackLater = () => notBlockedLines.get(LATER_SLOTS["latest-3"]);

/*
 * Merge requests into preview whose pipelines hold no cell job, and the real
 * commits (shapes) they made. Every shape has its merge request; `tip` picks
 * which one preview points at, so a test moves it with one assignment.
 * `shape` is one of: PROMO, BM0..BM3 (back-merges on the promotion), BMX,
 * HM, HMX, HM1, HB.
 */
function mergedWorld({ shape = "HM", later = false } = {}) {
  const state = later ? laterWorld() : world({ own: ALWAYS });
  const mergeRequestOf = (iid, source, final, merged, pipelineId, jobId) => {
    state.mergeRequests.set(iid, mergeRequest(iid, source, "preview", { sha: final, merge_commit_sha: merged }));
    state.pipeline(pipelineId, final, `refs/merge-requests/${iid}/head`);
    state.job(jobId, "classify", pipelineId);
    state.ofCommit.set(merged, [1650, 1644, iid]);
  };
  state.mergeRequests.get(PROMOTION).merge_commit_sha = shapes.PROMO;
  state.ofCommit.set(shapes.PROMO, [1650, 1644, PROMOTION]);
  shapes.BM.forEach((merged, at) => mergeRequestOf(1710 + at, "main", shapes.MAINC, merged, 8310 + at, 96_510 + at));
  mergeRequestOf(1715, "main", shapes.MAINC, shapes.BMX, 8315, 96_515);
  mergeRequestOf(HOTFIX_MR, HOTFIX_BRANCH, shapes.HF, shapes.HM, 8301, 96_501);
  mergeRequestOf(1716, HOTFIX_BRANCH, shapes.HF, shapes.HMX, 8316, 96_516);
  mergeRequestOf(1717, HOTFIX_BRANCH, shapes.HF, shapes.HM1, 8317, 96_517);
  mergeRequestOf(BACKMERGE_MR, "main", shapes.MAINC, shapes.HB, 8302, 96_502);
  // The hotfix branch's own push: all eighteen ran, on the protected branch.
  state.pipeline(HOTFIX_PIPELINE, shapes.HF, HOTFIX_BRANCH, "push");
  for (const cell of UPGRADE_CELLS) {
    const text = !later
      ? lines.pass.get(cell)
      : cell === ROLLBACK ? rollbackLater() : lines.pass.get(cell).replace(SLOTS[cell.slot], LATER_SLOTS[cell.slot]);
    state.job(hotfixJob(cell), cell.name, HOTFIX_PIPELINE, { [lineOf(cell)]: text });
  }
  state.job(SIGN_JOB, "sign_evidence", HOTFIX_PIPELINE);
  state.tip = shapes[shape] ?? shapes[shape.replace(/\d+$/u, "")][Number(/\d+$/u.exec(shape)[0])];
  state.shape = (name) => { state.tip = shapes[name] ?? shapes[name.replace(/\d+$/u, "")][Number(/\d+$/u.exec(name)[0])]; };
  return state;
}

const hotfixCell = (cell, change) => (state) => Object.assign(state.jobs.get(hotfixJob(cell)), change);
const hotfixLine = (cell, text) => (state) => { state.jobs.get(hotfixJob(cell)).files[lineOf(cell)] = text; };
const onTip = (name) => (state) => state.shape(name);
const hotfixOptions = (extra = {}) => ({ base: () => mergedWorld(), ...extra });

describe("upgrade-proof: a promotion reads no commit from git", () => {
  it("passes though git has no such commit, so the usual path asks it nothing (cases 1, 2, 19)", async () => {
    const git = spawnSync("git", ["cat-file", "-e", TIP], { cwd: tagRepo(SLOTS), env: GIT_ENV });
    expect(git.status, "the tip must be unknown to the repository").not.toBe(0);
    await expectPass(world());
  });

  it("a main back-merge that changed files and ran its own cells is judged in its own pipeline (case 2)", async () => {
    const state = world({ own: UPGRADE_CELLS });
    state.mergeRequests.get(PROMOTION).source_branch = "main";
    await expectPass(state);
  });
});

describe("upgrade-proof: a hotfix merged into preview", () => {
  it("passes on the hotfix branch's push pipeline, and names it (case 3)", async () => {
    const { message } = await expectPass(mergedWorld());
    expect(message).toContain(`pipeline ${HOTFIX_PIPELINE}`);
    expect(message).toContain(HOTFIX_BRANCH);
    expect(message).toContain(twelve(shapes.HF));
    expect(message).toContain(`!${HOTFIX_MR}`);
    expect(message).toContain("18 upgrade cells");
  });

  it("passes two releases later, with the rollback cell's own 'not a blocked release' SKIP (case 4)", async () => {
    const state = mergedWorld({ later: true });
    expect(state.jobs.get(hotfixJob(ROLLBACK)).files[lineOf(ROLLBACK)]).toContain("SKIP");
    await expectPass(state);
  });

  it("passes with a back-merge on top of the hotfix: two merges, one of them empty (case 6)", async () => {
    const { message } = await expectPass(mergedWorld({ shape: "HB" }));
    expect(message).toContain(`pipeline ${HOTFIX_PIPELINE}`);
    expect(message).toMatch(/1 back-merges? above it changed no file/u);
  });

  // Case 7: the old "tip merged from hotfix/1.2 with no cell jobs" case, now with a reason.
  it("is refused with no push pipeline for the hotfix tip, and says what to do (case 7)", async () => {
    const result = await failsAfter((state) => state.pipelines.delete(HOTFIX_PIPELINE), hotfixOptions());
    expect(result.message).toContain(`no push pipeline of ${HOTFIX_BRANCH} at ${twelve(shapes.HF)}`);
    expect(result.message).toContain("dev");
    expect(result.message).toContain("promote");
  });

  it.each([
    ["failed", hotfixCell(MAIL, { status: "failed" }), [hotfixJob(MAIL), "failed"]],
    ["is missing", (state) => state.jobs.delete(hotfixJob(MAIL)), []],
    ["left no line", (state) => { state.jobs.get(hotfixJob(MAIL)).files = {}; }, [hotfixJob(MAIL)]],
  ])("is refused when one cell %s, naming that cell and not one that passed (case 8)", async (_name, change, why) => {
    const result = await failsAfter(change, hotfixOptions({ cell: MAIL, why }));
    expect(blamed(result)).toEqual([MAIL.name]);
    expect(result.message).toContain(`pipeline ${HOTFIX_PIPELINE}`);
  });

  it("is refused when a cell shows a SKIP naming an earlier job, though that pass is fully valid (case 9)", async () => {
    const result = await failsAfter(hotfixLine(PLAIN, lines.skip.get(PLAIN)), hotfixOptions({ cell: PLAIN, why: [hotfixJob(PLAIN)] }));
    expect(result.message).toContain("stands on an earlier pass");
    expect(result.message).toContain("a hotfix push must run every cell itself");
  });

  it.each([
    ["a web pipeline", { source: "web" }],
    ["an api pipeline", { source: "api" }],
    ["a schedule pipeline", { source: "schedule" }],
    ["a merge request pipeline", { source: "merge_request_event" }],
    ["on another ref", { ref: "hotfix/1.3" }],
    ["at another commit than the second parent", { sha: sha("5") }],
  ])("is refused when the pipeline is %s (case 10)", async (_name, change) => {
    const result = await failsAfter((state) => Object.assign(state.pipelines.get(HOTFIX_PIPELINE), change), hotfixOptions());
    expect(result.message).toContain(`no push pipeline of ${HOTFIX_BRANCH} at ${twelve(shapes.HF)}`);
  });

  // `git push -o ci.skip`, which restores a deleted branch for a retry, leaves a `skipped` pipeline at the same commit.
  it("reads past a newer push pipeline that ran nothing, but not past a newer one that failed", async () => {
    const state = mergedWorld();
    state.pipeline(HOTFIX_PIPELINE + 60, shapes.HF, HOTFIX_BRANCH, "push", "skipped");
    const { message } = await expectPass(state);
    expect(message).toContain(`pipeline ${HOTFIX_PIPELINE}`);
    const result = await failsAfter((other) => other.pipeline(HOTFIX_PIPELINE + 60, shapes.HF, HOTFIX_BRANCH, "push", "failed"), hotfixOptions());
    expect(result.message).toContain(`pipeline ${HOTFIX_PIPELINE + 60}`);
  });

  it.each([
    ["missing", (state) => state.jobs.delete(SIGN_JOB), ["protected", "promote dev into preview"], ["retry"]],
    ["failed", (state) => Object.assign(state.jobs.get(SIGN_JOB), { status: "failed" }), ["is failed, not success", "retry it"], ["protected", "promote dev"]],
    ["skipped", (state) => Object.assign(state.jobs.get(SIGN_JOB), { status: "skipped" }), ["is skipped, not success", "retry it"], ["protected", "promote dev"]],
    ["running", (state) => Object.assign(state.jobs.get(SIGN_JOB), { status: "running" }), ["is running, not success", "wait for it"], ["protected", "promote dev"]],
  ])("is refused when sign_evidence is %s, with the step that fits (case 11)", async (_name, change, says, never) => {
    const { message } = await failsAfter(change, hotfixOptions());
    for (const words of ["sign_evidence", ...says]) expect(message).toContain(words);
    for (const words of never) expect(message).not.toContain(words);
  });

  it("is refused when the merge changed files, however green the hotfix pipeline: merge preview into dev and promote (case 12)", async () => {
    const result = await failsAfter(onTip("HMX"), hotfixOptions());
    expect(result.message).toContain("no upgrade cell has run on the files preview now holds");
    expect(result.message).toContain(`!1716`);
    expect(result.message).toContain(twelve(shapes.HMX));
    expect(result.message).toContain(twelve(shapes.HF));
    expect(result.message).toContain("differ");
    expect(result.message).toContain("Merge preview back into dev");
    expect(result.message).toContain("promote dev into preview");
  });

  it("is refused when the tip has one parent (case 13)", async () => {
    const result = await failsAfter(onTip("HM1"), hotfixOptions());
    expect(result.message).toContain("not a merge commit with two parents");
  });

  it("is refused when the second parent is not the merge request's final commit (case 13)", async () => {
    const result = await failsAfter((state) => { state.mergeRequests.get(HOTFIX_MR).sha = sha("4"); }, hotfixOptions());
    expect(result.message).toContain(`second parent is not merge request !${HOTFIX_MR}'s final commit`);
  });

  it("is refused when a cell passed for a release that is no longer in its slot (case 14)", async () => {
    const result = await failsAfter(hotfixLine(MAIL, lines.pass.get(MAIL).replace(SLOTS["latest-1"], SLOTS["latest-2"])), hotfixOptions({ cell: MAIL, why: [hotfixJob(MAIL)] }));
    expect(blamed(result)).toEqual([MAIL.name]);
  });

  it("is refused when git cannot read the tip's parents, never passed (case 18)", async () => {
    const result = await failsAfter((state) => {
      const unknown = sha("7");
      state.mergeRequests.get(HOTFIX_MR).merge_commit_sha = unknown;
      state.ofCommit.set(unknown, [1650, 1644, HOTFIX_MR]);
      state.tip = unknown;
    }, hotfixOptions());
    expect(result.message).toContain(`git cannot read ${twelve(sha("7"))}`);
    expect(result.message).toContain("fetch the whole history of preview");
  });

  it("tells the reader to retry in the hotfix pipeline or push a new commit, never a label", async () => {
    const { message } = await failsAfter(hotfixCell(PLAIN, { status: "failed" }), hotfixOptions({ cell: PLAIN }));
    expect(message).toContain(`These cells are read from pipeline ${HOTFIX_PIPELINE}, the push pipeline of ${HOTFIX_BRANCH} at ${twelve(shapes.HF)}`);
    expect(message).toContain(`merge request !${HOTFIX_MR}`);
    expect(message).toMatch(/\bretry\b/iu);
    expect(message).toMatch(/\bnew commit\b/iu);
    // GitLab merges only a branch that holds preview's tip, and a retry cannot make a missing job or a newer release.
    expect(message).toContain(`bring ${HOTFIX_BRANCH} up to the preview tip`);
    expect(message).toContain("A retry cannot help if the job is missing or ran for another release");
    expect(message).toContain("build_image_release");
    expect(message).not.toMatch(/rerun|label/iu);
  });
});

describe("upgrade-proof: an empty back-merge of main on top", () => {
  it("passes on the promotion's own cells, SKIPs included (case 5)", async () => {
    const state = mergedWorld({ shape: "BM0" });
    expect(state.jobs.get(ownJob(BYSTANDER)).files[lineOf(BYSTANDER)]).toContain("SKIP");
    const { message } = await expectPass(state);
    expect(message).toMatch(/1 back-merges? above it changed no file/u);
  });

  it("passes with three of them walked", async () => {
    const { message } = await expectPass(mergedWorld({ shape: "BM2" }));
    expect(message).toMatch(/3 back-merges? above it changed no file/u);
  });

  it("is refused when its tree differs from its first parent and its pipeline ran no cell (case 15)", async () => {
    const result = await failsAfter(onTip("BMX"), { base: () => mergedWorld({ shape: "BM0" }) });
    expect(result.message).toContain("no upgrade cell has run on the files preview now holds");
    expect(result.message).toContain(twelve(shapes.BMX));
    expect(result.message).toContain(twelve(shapes.PROMO));
    expect(result.message).toContain("Merge preview back into dev");
    expect(result.message).toContain("promote dev into preview");
  });

  it("is refused when the promotion beneath it lacks a cell, naming the cell and the promotion's pipeline (case 16)", async () => {
    const result = await failsAfter((state) => state.jobs.delete(ownJob(MAIL)), { base: () => mergedWorld({ shape: "BM0" }), cell: MAIL });
    expect(result.message).toContain(`pipeline ${PIPELINE}`);
    expect(result.message).toMatch(/\bretry\b/iu);
    expect(result.message).toMatch(/\bnew promotion\b/iu);
  });

  it("is refused with four file-identical back-merges above the promotion: the bound (case 17)", async () => {
    const result = await failsAfter(onTip("BM3"), { base: () => mergedWorld({ shape: "BM0" }) });
    expect(result.message).toContain("more than 3 merges that changed no file lie above the tested commit");
  });

  it("is refused when git cannot read the tip, never passed (case 18)", async () => {
    const result = await failsAfter((state) => {
      const unknown = sha("7");
      state.mergeRequests.get(1710).merge_commit_sha = unknown;
      state.ofCommit.set(unknown, [1650, 1644, 1710]);
      state.tip = unknown;
    }, { base: () => mergedWorld({ shape: "BM0" }) });
    expect(result.message).toContain(`git cannot read ${twelve(sha("7"))}`);
  });
});
