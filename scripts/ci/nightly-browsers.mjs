#!/usr/bin/env node
/*
 * The nightly browser run on `dev` (#1412): two small jobs the pipeline gives
 * GitLab, in one file.
 *
 *   moved    Should the nightly run? Prints `yield` when a pipeline on `preview`
 *            or `main` is running or pending (#1546: a promotion and a nightly
 *            on the same runner double each other's time, and the promotion
 *            is the one that matters); `idle` when the last nightly pipeline
 *            that ran the browsers did so on this very commit and passed (a
 *            night that yielded or sat idle is not counted; a last night
 *            on this commit that failed, or has not finished, gives `run`,
 *            #2124); otherwise `run`. Any doubt
 *            prints `run`:
 *            a night that tests twice costs minutes, a night that wrongly
 *            skips costs a day's coverage.
 *   report   File the failure: one issue in the lowest open version milestone, or a
 *            comment on the one already open. The nightly's last job
 *            (`nightly_report`, on_failure) calls it.
 *   tap-floor <log>
 *            File the tap-floor measurement's misses (#1616): one Low issue
 *            listing the screens the log names, or a comment on the open
 *            one. Exit 0 filed; 4 the log names no failing screen (an
 *            install, server or runner fault, not a miss: the job then
 *            fails for real and `report` files it with the night); 1 the
 *            filing failed.
 *   pocket-filing <dir>
 *            The same, from the files `pocket_measure`'s two chunks leave in
 *            <dir> (#2168): `pocket-measure-<i>-of-<n>.log` and, for a chunk
 *            with a miss, `.missed` holding that chunk's job address.
 *            `pocket_measure_filing` calls it in a job that installs nothing,
 *            so a green night never needs the token. The set must be
 *            complete (every index 1 to n, one n, a log for every marker),
 *            else exit 1: a missing chunk is never read as "no miss". No
 *            marker: files nothing, exit 0. Otherwise one issue or comment
 *            lists each failing screen once across the chunks and the job
 *            address of each chunk that missed; exit 4 when a marked log
 *            names no screen.
 *
 * A nightly pipeline is a schedule pipeline on `dev` that has a `classify` job:
 * no other schedule starts one. The other schedules on `dev` (Renovate, base
 * image re-pin, door import) are skipped by that test.
 *
 * Credentials. Deciding whether dev moved (the pipelines API and classify's
 * log) uses ORBIT_REUSE_TOKEN alone (read_api, unprotected), as the reuse
 * lookup does; nothing else is tried. The report -- reading the night's jobs,
 * traces, issues and milestones, and filing -- uses SIDECAR_ISSUE_TOKEN (an
 * `api` project token) and fails clearly without it, naming it on a 401
 * (#1588). A token travels in a header and is never printed.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

/* How many schedule pipelines on `dev` are walked looking for a nightly. */
export const MAX_SCHEDULE_PIPELINES = 40;

/* Cap on failing-test lines quoted per failed job. */
export const MAX_TEST_LINES = 15;

export const ISSUE_TITLE = "Nightly browser run failed on dev";
const ISSUE_LABELS = "ci";

/* The full tap-floor measurement (#1616, owner 2026-11-01): its own nightly
 * job, whose misses are a Low at best, never a required fix. They get their
 * own issue with the priority label, never the red-run issue above. */
export const TAP_FLOOR_NOT_A_MISS = 4;
export const TAP_FLOOR_TITLE = "Nightly tap-floor measurement: screens under the pocket floors";
const TAP_FLOOR_LABELS = "ci,priority: low";
const REQUEST_TIMEOUT_MS = 20_000;

/* Pipelines that never ran the browsers, or were abandoned, say nothing. */
const IGNORED_STATUSES = new Set(["canceled", "cancelled", "skipped", "manual", "scheduled"]);

async function request(url, { token, tokenName, fetchImpl, method = "GET", body, raw = false }) {
  const headers = { "PRIVATE-TOKEN": token };
  if (body !== undefined) headers["content-type"] = "application/json";
  const response = await fetchImpl(url, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) {
    // A 401 means GitLab refused the token itself (#1588): name the variable, never its value.
    const refused = response.status === 401 && tokenName ? `; GitLab refused ${tokenName}, so check it has not expired or been revoked` : "";
    const error = new Error(`${method} ${url.replace(/\?.*$/u, "")} answered ${response.status}${refused}`);
    error.status = response.status;
    throw error;
  }
  return raw ? response.text() : response.json();
}

function project(base, projectId) {
  return `${base.replace(/\/$/u, "")}/projects/${encodeURIComponent(projectId)}`;
}

function query(parameters) {
  return new URLSearchParams(parameters).toString();
}

export function readToken(env) {
  return env.ORBIT_REUSE_TOKEN || "";
}

/*
 * Nightly pipelines on `dev`, newest first, with the pipelines of other
 * schedules removed. `sha` narrows to one commit when given. `limit` stops
 * after that many counted pipelines, so a caller needing the newest reads one.
 */
export async function nightlyPipelines({ base, projectId, options, sha, skipId, limit = Infinity, log = () => {} }) {
  const parameters = { source: "schedule", per_page: String(MAX_SCHEDULE_PIPELINES), order_by: "id", sort: "desc" };
  if (sha) parameters.sha = sha;
  else parameters.ref = "dev";
  const listed = await request(`${project(base, projectId)}/pipelines?${query(parameters)}`, options);
  const found = [];
  for (const pipeline of Array.isArray(listed) ? listed : []) {
    if (Number(pipeline.id) === Number(skipId)) continue;
    if (IGNORED_STATUSES.has(pipeline.status)) continue;
    if (pipeline.ref && pipeline.ref !== "dev") continue;
    let jobs;
    try {
      jobs = await request(`${project(base, projectId)}/pipelines/${pipeline.id}/jobs?per_page=100`, options);
    } catch (error) {
      log(`  pipeline ${pipeline.id}: its jobs could not be listed (${error.message})`);
      continue;
    }
    const classify = Array.isArray(jobs) ? jobs.find((job) => job.name === "classify") : undefined;
    if (!classify) continue;
    let trace;
    try {
      trace = await request(`${project(base, projectId)}/jobs/${classify.id}/trace`, { ...options, raw: true });
    } catch (error) {
      log(`  pipeline ${pipeline.id}: classify's log could not be read (${error.message}): not counted`);
      continue;
    }
    const verdict = nightlyVerdict(trace);
    if (verdict === "idle" || verdict === "yield") {
      log(`  pipeline ${pipeline.id} tested nothing (${verdict}): not counted`);
      continue;
    }
    found.push(pipeline);
    if (found.length >= limit) break;
  }
  return found;
}

// GitLab starts every log line with `<RFC 3339 time> <2 hex digits><O|E>[+] `
// (#2124): removed from each line, so the checks see the job's own text. A line
// without it is left alone.
const LINE_PREFIX = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}) [0-9a-f]{2}[OE]\+? /u;
export const plainLog = (trace) =>
  String(trace)
    .replace(/\u001b\[[0-9;]*[A-Za-z]/gu, "")
    .replace(/\r/gu, "")
    .split("\n")
    .map((line) => line.replace(LINE_PREFIX, ""))
    .join("\n");

/* The verdict classify prints. The next night reads it back: a night that
 * yielded to a promotion, or sat idle, ran classify and nothing else yet
 * finished green, and counted as the last run it would hide the commit
 * from every later night until dev moved. The source line in the log,
 * `echo "nightly browser run: ${verdict}"`, does not match. */
export const VERDICT_LINE = /^nightly browser run: (run|idle|yield)$/mu;
export function nightlyVerdict(trace) {
  const match = VERDICT_LINE.exec(plainLog(trace).split("\n").map((line) => line.trim()).join("\n"));
  return match ? match[1] : null;
}

/*
 * The first running or pending pipeline on `preview` or `main` that is not this
 * one, or null. Four small requests; the first hit answers.
 */
export const PROMOTION_LIVE_MS = 12 * 60 * 60 * 1000;

/* A pipeline touched within the last twelve hours; one stuck for days (a
 * signing runner down, a job never played) must not cost every night's
 * coverage. No `updated_at` reads as live. */
function isLive(pipeline, now) {
  if (typeof pipeline.updated_at !== "string") return true;
  const updated = Date.parse(pipeline.updated_at);
  return Number.isNaN(updated) || now - updated <= PROMOTION_LIVE_MS;
}

export async function promotionInFlight({ base, projectId, options, skipId, now = Date.now(), log = () => {} }) {
  for (const ref of ["preview", "main"]) {
    for (const status of ["running", "pending"]) {
      const listed = await request(`${project(base, projectId)}/pipelines?${query({ ref, status })}`, options);
      for (const pipeline of Array.isArray(listed) ? listed : []) {
        if (Number(pipeline.id) === Number(skipId)) continue;
        if (!isLive(pipeline, now)) {
          log(`pipeline ${pipeline.id} on ${ref} has been ${status} since ${pipeline.updated_at}: stale, not yielded to`);
          continue;
        }
        return pipeline;
      }
    }
  }
  return null;
}

/*
 * `yield` while a promotion is in flight; else `idle` when the newest earlier
 * nightly ran on this commit and its status is `success`; else `run` (#2124:
 * a failed or unfinished run on this commit is not a reason to skip).
 */
export async function moved({ base, projectId, pipelineId, sha, token, fetchImpl = fetch, log = () => {} }) {
  const options = { token, fetchImpl };
  try {
    const promotion = await promotionInFlight({ base, projectId, options, skipId: pipelineId, log });
    if (promotion) {
      log(`pipeline ${promotion.id} on ${promotion.ref} is ${promotion.status}: the nightly yields to it (#1546)`);
      return "yield";
    }
  } catch (error) {
    log(`the preview and main pipelines could not be listed (${error.message}): going on to the nightly check`);
  }
  let nightlies;
  try {
    nightlies = await nightlyPipelines({ base, projectId, options, skipId: pipelineId, limit: 1, log });
  } catch (error) {
    log(`the schedule pipelines could not be listed (${error.message}): running`);
    return "run";
  }
  const [last] = nightlies;
  if (!last) {
    log("no earlier nightly run: running");
    return "run";
  }
  if (last.sha === sha && last.status !== "success") {
    log(`the last nightly on ${sha.slice(0, 12)}, pipeline ${last.id}, did not pass (status ${last.status}): running`);
    return "run";
  }
  if (last.sha === sha) {
    log(`dev is still at ${sha.slice(0, 12)}, where nightly pipeline ${last.id} (${last.status}) ran: nothing new to test`);
    return "idle";
  }
  log(`dev has moved since nightly pipeline ${last.id} (${String(last.sha).slice(0, 12)}): running`);
  return "run";
}

/* Failing test titles out of a job log: Playwright's `  1) [project] › ...`
 * and Vitest's ` FAIL  file > test` lines, ANSI colour removed. */
export function failingTests(trace) {
  const lines = plainLog(trace)
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => /^\d+\) \[[^\]]+\] › /u.test(line) || /^FAIL {1,2}\S/u.test(line));
  return [...new Set(lines)].slice(0, MAX_TEST_LINES);
}

/* The screens a pocket-measure log reports failing: each Playwright failure
 * line's title (`describe › test`), without its number, project or spec
 * location, once each and in order. No cap: the issue is the whole list. */
export function failingScreens(trace) {
  const titles = plainLog(trace)
    .split("\n")
    .map((line) => line.trim())
    .map((line) => /^\d+\) \[[^\]]+\] › \S+:\d+:\d+ › (.+)$/u.exec(line))
    .filter(Boolean)
    .map((match) => match[1].trim());
  return [...new Set(titles)];
}

export function tapFloorBody({ pipelineUrl, sha, jobUrl, jobUrls = [jobUrl], screens }) {
  const lines = [
    `The nightly tap-floor measurement (\`pocket_measure\`) found screens under the pocket floors on \`dev\` at ${String(sha).slice(0, 12)}.`,
    `Pipeline: ${pipelineUrl}`,
    ...jobUrls.map((url) => `Job: ${url}`),
    "",
    "A Low (owner, 2026-11-01, #1616): fix when convenient; this never fails the pipeline.",
    "",
    "Screens that missed a floor:",
  ];
  // Titles come from a log third-party code can write to: as code, they make no link and name no one.
  for (const screen of screens) lines.push(`- \`${screen.replaceAll("`", "'")}\``);
  lines.push("", "Re-run one screen with `POCKET_SCREEN=<route> pnpm --filter orbit-web exec playwright test --project=pocket-measure` (docs/testing.md, \"The 44px tap floor\").");
  return lines.join("\n");
}

/* File one issue with this title, or comment on the open one. */
async function fileOrComment({ api, options, title, labels, body, log }) {
  const open = await request(`${api}/issues?${query({ state: "opened", search: title, in: "title", per_page: "20" })}`, options);
  const existing = (Array.isArray(open) ? open : []).find((issue) => issue.title === title);
  if (existing) {
    await request(`${api}/issues/${existing.iid}/notes`, { ...options, method: "POST", body: { body } });
    log(`nightly: commented on issue #${existing.iid}`);
    return { action: "commented", iid: existing.iid };
  }
  let milestone = null;
  try {
    milestone = nearestMilestone(await request(`${api}/milestones?${query({ state: "active", per_page: "100" })}`, options));
  } catch (error) {
    log(`nightly: milestones could not be read (${error.message}); filing without one`);
  }
  if (!milestone) log("nightly: no open version milestone found; filing without one");
  const created = await request(`${api}/issues`, {
    ...options,
    method: "POST",
    body: { title, description: body, labels, ...(milestone ? { milestone_id: milestone.id } : {}) },
  });
  log(`nightly: created issue #${created.iid}${milestone ? ` in ${milestone.title}` : ""}`);
  return { action: "created", iid: created.iid };
}

/* The open version milestone with the lowest version: the nearest one
   (#1827). A version milestone's title starts `v<major>.<minor>.<patch>`,
   all three numbers (`v0.3.9 — Running Orbit`, `v0.3.10`), compared as
   numbers. `v0.3.x`, `v0.4`, `Parked` and `Waiting on upstream` are not. */
export function nearestMilestone(milestones) {
  let best = null;
  for (const milestone of Array.isArray(milestones) ? milestones : []) {
    const match = /^v(\d+)\.(\d+)\.(\d+)(?![\w.])/u.exec(String(milestone.title ?? ""));
    if (!match) continue;
    const version = match.slice(1, 4).map(Number);
    if (!best || compareVersions(version, best.version) < 0) best = { version, id: milestone.id, title: milestone.title };
  }
  return best;
}

/** Negative when `a` is the lower version, by major, then minor, then patch. */
function compareVersions(a, b) {
  for (let index = 0; index < 3; index += 1) {
    if (a[index] !== b[index]) return a[index] - b[index];
  }
  return 0;
}

export function issueBody({ pipelineUrl, sha, failed }) {
  const lines = [
    `The nightly browser run on \`dev\` failed at ${String(sha).slice(0, 12)}.`,
    `Pipeline: ${pipelineUrl}`,
    "",
    "Failed jobs:",
  ];
  for (const job of failed) {
    lines.push(`- \`${job.name}\` (${job.failure_reason ?? "script failure"}): ${job.web_url}`);
    for (const test of job.tests ?? []) lines.push(`  - ${test}`);
  }
  lines.push(
    "",
    "The promotion to `preview` stops while this run is red on the same commit. Fix, then retry the failed job; the check reads the pipeline's status as it is now.",
  );
  return lines.join("\n");
}

export const BACKMERGE_TITLE = "Jobs failed on the preview \u2192 dev back-merge";

export function backmergeBody({ pipelineUrl, mergeRequest, failed }) {
  const lines = [
    `Jobs failed on the preview \u2192 dev back-merge, merge request !${mergeRequest.iid} (${mergeRequest.url}), at head ${String(mergeRequest.sha).slice(0, 12)}.`,
    `Pipeline: ${pipelineUrl}`,
    "",
    "Failed jobs:",
  ];
  for (const job of failed) {
    lines.push(`- \`${job.name}\` (${job.failure_reason ?? "script failure"}): ${job.web_url}`);
    for (const test of job.tests ?? []) lines.push(`  - ${test}`);
  }
  return lines.join("\n");
}

export async function report({ base, projectId, pipelineId, pipelineUrl, sha, token, mergeRequest = null, fetchImpl = fetch, log = () => {} }) {
  const options = { token, tokenName: "SIDECAR_ISSUE_TOKEN", fetchImpl };
  const api = project(base, projectId);

  const jobs = await request(`${api}/pipelines/${pipelineId}/jobs?${query({ "scope[]": "failed", per_page: "100" })}`, options);
  const failed = (Array.isArray(jobs) ? jobs : []).filter((job) => !job.allow_failure);
  for (const job of failed) {
    try {
      job.tests = failingTests(await request(`${api}/jobs/${job.id}/trace`, { ...options, raw: true }));
    } catch (error) {
      log(`  ${job.name}: its log could not be read (${error.message})`);
      job.tests = [];
    }
  }
  if (mergeRequest) {
    const body = backmergeBody({ pipelineUrl, mergeRequest, failed });
    return fileOrComment({ api, options, title: BACKMERGE_TITLE, labels: ISSUE_LABELS, body, log });
  }
  const body = issueBody({ pipelineUrl, sha, failed });
  return fileOrComment({ api, options, title: ISSUE_TITLE, labels: ISSUE_LABELS, body, log });
}

export async function tapFloor({ base, projectId, pipelineUrl, jobUrl, jobUrls, sha, token, screens, fetchImpl = fetch, log = () => {} }) {
  const options = { token, tokenName: "SIDECAR_ISSUE_TOKEN", fetchImpl };
  const body = tapFloorBody({ pipelineUrl, sha, jobUrl, jobUrls, screens });
  return fileOrComment({ api: project(base, projectId), options, title: TAP_FLOOR_TITLE, labels: TAP_FLOOR_LABELS, body, log });
}

/* What `pocket_measure`'s chunks left in a directory (#2168). Returns
 * `{ total, chunks }` with each chunk's index, log text and marker text (null
 * with no marker), and `problem` when a chunk left no log. When the set makes
 * no sense at all, returns `{ problem }` alone. A quarantine log never
 * matches: its name has `quarantine` where the index is. */
export function readPocketChunks(dir) {
  const names = readdirSync(dir);
  const logs = names.map((name) => /^pocket-measure-(\d+)-of-(\d+)\.log$/u.exec(name)).filter(Boolean);
  const markers = names.map((name) => /^pocket-measure-(\d+)-of-(\d+)\.missed$/u.exec(name)).filter(Boolean);
  if (logs.length === 0) return { problem: "no chunk left a log" };
  const totals = new Set([...logs, ...markers].map((match) => Number(match[2])));
  if (totals.size !== 1) return { problem: `the chunks disagree on how many there are (${[...totals].sort().join(", ")})` };
  const [total] = totals;
  const have = new Set(logs.map((match) => Number(match[1])));
  const absent = [];
  for (let index = 1; index <= total; index++) if (!have.has(index)) absent.push(index);
  const stray = markers.find((match) => Number(match[1]) < 1 || Number(match[1]) > total);
  if (stray) return { problem: `${stray[0]} is no chunk of ${total}` };
  const chunks = [];
  for (let index = 1; index <= total; index++) {
    if (!have.has(index)) continue;
    const stem = `pocket-measure-${index}-of-${total}`;
    chunks.push({
      index,
      log: readFileSync(join(dir, `${stem}.log`), "utf8"),
      marker: names.includes(`${stem}.missed`) ? readFileSync(join(dir, `${stem}.missed`), "utf8").trim() : null,
    });
  }
  return { ...(absent.length > 0 ? { problem: `chunk ${absent.join(", ")} of ${total} left no log` } : {}), total, chunks };
}

function missing(env, names) {
  return names.filter((name) => !env[name]);
}

export async function main(argv, env = process.env, { fetchImpl = fetch, out = console.log, err = console.error } = {}) {
  const [command] = argv;
  const base = env.ORBIT_NIGHTLY_API_URL || env.CI_API_V4_URL;
  const projectId = env.CI_PROJECT_ID;
  const log = (message) => err(`nightly-browsers: ${message}`);

  if (command === "moved") {
    // Never fails: a doubt is a run.
    const gaps = missing({ base, projectId, CI_COMMIT_SHA: env.CI_COMMIT_SHA, token: readToken(env) }, ["base", "projectId", "CI_COMMIT_SHA", "token"]);
    if (gaps.length > 0) {
      log(`cannot ask GitLab (${gaps.join(", ")} unknown): running`);
      out("run");
      return 0;
    }
    out(await moved({ base, projectId, pipelineId: env.CI_PIPELINE_ID, sha: env.CI_COMMIT_SHA, token: readToken(env), fetchImpl, log }));
    return 0;
  }

  if (command === "report") {
    const token = env.SIDECAR_ISSUE_TOKEN;
    if (!token) {
      err("nightly-browsers: SIDECAR_ISSUE_TOKEN is not set. Create a project access token on ai/orbit (scope: api) and set it as a masked CI/CD variable named SIDECAR_ISSUE_TOKEN before the nightly can file an issue. The night is still red.");
      return 1;
    }
    const gaps = missing(
      { base, projectId, CI_PIPELINE_ID: env.CI_PIPELINE_ID, CI_PIPELINE_URL: env.CI_PIPELINE_URL, CI_COMMIT_SHA: env.CI_COMMIT_SHA },
      ["base", "projectId", "CI_PIPELINE_ID", "CI_PIPELINE_URL", "CI_COMMIT_SHA"],
    );
    if (gaps.length > 0) {
      err(`nightly-browsers: ${gaps.join(", ")} not set; this must run inside a GitLab job.`);
      return 1;
    }
    try {
      await report({
        base,
        projectId,
        pipelineId: env.CI_PIPELINE_ID,
        pipelineUrl: env.CI_PIPELINE_URL,
        sha: env.CI_COMMIT_SHA,
        token,
        mergeRequest:
          env.CI_PIPELINE_SOURCE === "merge_request_event" &&
          env.CI_MERGE_REQUEST_SOURCE_BRANCH_NAME === "preview" &&
          env.CI_MERGE_REQUEST_TARGET_BRANCH_NAME === "dev"
            ? {
                iid: env.CI_MERGE_REQUEST_IID,
                url: `${env.CI_MERGE_REQUEST_PROJECT_URL}/-/merge_requests/${env.CI_MERGE_REQUEST_IID}`,
                // Empty unless the pipeline runs on a merged result (#1990).
                sha: env.CI_MERGE_REQUEST_SOURCE_BRANCH_SHA || env.CI_COMMIT_SHA,
              }
            : null,
        fetchImpl,
        log,
      });
    } catch (error) {
      err(`nightly-browsers: could not file the issue (${error.message})`);
      return 1;
    }
    return 0;
  }

  if (command === "tap-floor" || command === "pocket-filing") {
    let screens = [];
    let jobUrls = [env.CI_JOB_URL ?? ""];
    let result = 0; // what the command returns once the screens are filed
    if (command === "tap-floor") {
      // The screens first: a log that names none needs no token and files nothing.
      try {
        screens = failingScreens(readFileSync(argv[1] ?? "", "utf8"));
      } catch (error) {
        err(`nightly-browsers: the measurement log could not be read (${error.message})`);
      }
    } else {
      let set;
      try {
        set = readPocketChunks(argv[1] ?? ".");
      } catch (error) {
        err(`nightly-browsers: the chunks' files could not be read (${error.message})`);
        return 1;
      }
      if (set.problem) {
        err(`nightly-browsers: the measurement's files are not a complete set (${set.problem}), so no miss can be ruled out.`);
        if (!set.chunks) return 1;
        result = 1;
      }
      const marked = set.chunks.filter((chunk) => chunk.marker !== null);
      if (marked.length === 0) {
        if (result !== 0) return result;
        out(`nightly-browsers: ${set.total} chunk(s) measured, none missed: nothing to file`);
        return 0;
      }
      screens = [...new Set(marked.flatMap((chunk) => failingScreens(chunk.log)))];
      // A chunk whose marker has no screen in its log broke for another reason. It still fails the job once the others' screens are filed.
      const unnamed = marked.filter((chunk) => failingScreens(chunk.log).length === 0);
      if (unnamed.length > 0) {
        err(`nightly-browsers: the log of chunk ${unnamed.map((chunk) => chunk.index).join(", ")} of ${set.total} names no failing screen: not a tap-floor miss, so this is the night's ordinary failure.`);
        result ||= TAP_FLOOR_NOT_A_MISS;
      }
      if (screens.length === 0) return result;
      // The chunks run third-party code, so a marker is used only when it is the address of a job in this project, like this job's own.
      const jobs = /^(https:\/\/\S+\/-\/jobs\/)\d+$/u.exec(env.CI_JOB_URL ?? "")?.[1];
      jobUrls = marked.map((chunk) => chunk.marker).filter((marker) => jobs !== undefined && marker.startsWith(jobs) && /^\d+$/u.test(marker.slice(jobs.length)));
    }
    if (screens.length === 0) {
      err("nightly-browsers: the measurement log names no failing screen: not a tap-floor miss, so this is the night's ordinary failure.");
      return TAP_FLOOR_NOT_A_MISS;
    }
    const token = env.SIDECAR_ISSUE_TOKEN;
    if (!token) {
      err(`nightly-browsers: SIDECAR_ISSUE_TOKEN is not set, so the ${screens.length} screen(s) under the pocket floors cannot be filed. Create a project access token on ai/orbit (scope: api) and set it as a masked CI/CD variable named SIDECAR_ISSUE_TOKEN.`);
      return 1;
    }
    const gaps = missing({ base, projectId, CI_PIPELINE_URL: env.CI_PIPELINE_URL, CI_COMMIT_SHA: env.CI_COMMIT_SHA }, ["base", "projectId", "CI_PIPELINE_URL", "CI_COMMIT_SHA"]);
    if (gaps.length > 0) {
      err(`nightly-browsers: ${gaps.join(", ")} not set; this must run inside a GitLab job.`);
      return 1;
    }
    try {
      await tapFloor({ base, projectId, pipelineUrl: env.CI_PIPELINE_URL, jobUrl: env.CI_JOB_URL ?? "", jobUrls, sha: env.CI_COMMIT_SHA, token, screens, fetchImpl, log });
    } catch (error) {
      err(`nightly-browsers: could not file the issue (${error.message})`);
      return 1;
    }
    return result;
  }

  err("usage: nightly-browsers.mjs moved | report | tap-floor <log> | pocket-filing <dir>");
  return 2;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  process.exitCode = await main(process.argv.slice(2));
}
