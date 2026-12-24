import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { OTHER_EVENTS, pipelineOf, workflowOf } from "../test-support/ci-simulate.mjs";
import { CHUNKS_JOBS_PATH, chunkJobsText, jobBlock, jobNamesOf, readCi, stagesOf } from "../test-support/gitlab-ci.mjs";

/*
 * #2066: a `hotfix/*` merge request into `preview` runs a short gate, the
 * `preview` push after its merge skips what the hotfix branch already proved
 * (hotfix_promotion_gate + HOTFIX_PROMOTED), and the `preview` -> `dev`
 * back-merge runs the browser suites. Written from the issue text before the
 * build; simulated with scripts/test-support/ci-simulate.mjs like
 * batch-intake-ci.test.mjs.
 *
 * #2127/#2128 (item 2): the same line also ends the jobs of an empty back-merge
 * (the gate then says HOTFIX_PROMOTED=true as well), except two:
 * `record_image` exits 86, which its allow_failure lists and no other job uses,
 * so its status is not `success` and the carry finds the real build before it;
 * `handoff_to_github` runs scripts/ci/handoff-already-published.sh for
 * HOTFIX_PROMOTED=true on a push and ends with its status. `publish_channel`
 * ends with status 0 only when PREVIEW_ALREADY_PUBLISHED=true on a push, and
 * needs the gate's artifacts. All four early ends hold on branch `preview` only
 * (gate 2): on any other branch, or with none, the job goes on.
 */
// Each simulated pipeline reads the whole CI file: allow for it.
vi.setConfig({ testTimeout: 120_000 });

const ci = readCi();
const templates = [
  readFileSync(new URL("../test-support/fixtures/backmerge-skip-v3-ci-template.yml", import.meta.url), "utf8"),
  readFileSync(new URL("../test-support/fixtures/dev-landing-v1-ci-template.yml", import.meta.url), "utf8"),
];

const mr = (source, target, extra = {}) => ({
  CI_PIPELINE_SOURCE: "merge_request_event",
  CI_MERGE_REQUEST_SOURCE_BRANCH_NAME: source,
  CI_MERGE_REQUEST_TARGET_BRANCH_NAME: target,
  ...extra,
});
const hotfixMr = mr("hotfix/x", "preview");
const pipeline = (env) => pipelineOf(env, ci, templates);
const started = (env) => Object.keys(pipeline(env).jobs ?? {}).sort();

// Enough events to catch a rule that leaks, without simulating all of them in every test.
const SAMPLE_EVENTS = ["mrIntoDev", "mrIntoPreview", "mrIntoMain", "mrIntoHotfix", "backMergePreviewIntoDev", "backMergeMainIntoPreview", "pushDev", "pushMain", "pushHotfix", "pushWorkingBranch", "webOnDev", "scheduleNightlyBrowsers"];

const HOTFIX_MR_JOBS = ["build_image", "gitleaks", "hotfix_tag_free", "private-details", "smoke_local_only"];

describe("workflow sets HOTFIX_PREVIEW_MR (#2066, owner 70a)", () => {
  it("sets it on a merge request from hotfix/* into preview, and creates the pipeline", () => {
    expect(workflowOf(hotfixMr, ci, templates)).toMatchObject({ HOTFIX_PREVIEW_MR: "true" });
    expect(workflowOf(mr("hotfix/1.2.3", "preview"), ci, templates)).toMatchObject({ HOTFIX_PREVIEW_MR: "true" });
  });

  it.each([
    ["dev into preview", mr("dev", "preview")],
    ["a feature into dev", mr("feature/x", "dev")],
    ["hotfix/x into dev", mr("hotfix/x", "dev")],
    ["hotfix/x into main", mr("hotfix/x", "main")],
    ["hotfix/x into a hotfix branch", mr("hotfix/x", "hotfix/y")],
    ["a branch that only contains hotfix/ into preview", mr("feature/hotfix/x", "preview")],
    ["a branch that only starts like hotfix into preview", mr("hotfixes/x", "preview")],
    ["a push to preview", OTHER_EVENTS.pushPreview],
    ["a push to hotfix/x", OTHER_EVENTS.pushHotfix],
  ])("does not set it for %s", (_label, env) => {
    expect(workflowOf(env, ci, templates)?.HOTFIX_PREVIEW_MR).not.toBe("true");
  });
});

describe("a hotfix/* merge request into preview (#2066, owner 70a)", () => {
  it("runs exactly build_image, gitleaks, private-details, smoke_local_only and hotfix_tag_free", () => {
    expect(started(hotfixMr)).toEqual(HOTFIX_MR_JOBS);
  });

  it("starts each of them automatically", () => {
    const { jobs } = pipeline(hotfixMr);
    for (const name of HOTFIX_MR_JOBS) expect(jobs?.[name], name).toBe("run");
  });

  it("starts no other job: every job of the file is checked", () => {
    const { jobs } = pipeline(hotfixMr);
    const others = jobNamesOf(ci).filter((name) => !HOTFIX_MR_JOBS.includes(name));
    expect(others.length).toBeGreaterThan(20);
    for (const name of others) expect(jobs?.[name], name).toBeUndefined();
    for (const name of ["release_readiness", "test:node:scripts", "test:node:docker", "test:integration:workspace", "upgrade_cell", "publish_rehearsal", "acceptance", "repair_journeys", "classify"]) {
      expect(jobs?.[name], name).toBeUndefined();
    }
  });

  it("runs the same set even when the merge request carries an acceptance label", () => {
    expect(started(mr("hotfix/x", "preview", { CI_MERGE_REQUEST_LABELS: "ci: acceptance" }))).toEqual(HOTFIX_MR_JOBS);
  });

  it("is not narrowed by a hand-set HOTFIX_PREVIEW_MR elsewhere: the flag alone changes nothing", () => {
    for (const env of [
      mr("feature/x", "dev"),
      mr("dev", "preview"),
      mr("hotfix/x", "dev"),
      mr("hotfix/x", "main"),
      OTHER_EVENTS.pushPreview,
      OTHER_EVENTS.pushDev,
      OTHER_EVENTS.pushHotfix,
      OTHER_EVENTS.backMergePreviewIntoDev,
    ]) {
      expect(pipeline({ ...env, HOTFIX_PREVIEW_MR: "true" }), JSON.stringify(env)).toEqual(pipeline(env));
    }
  });

  it("starts hotfix_tag_free on no other event", () => {
    for (const event of SAMPLE_EVENTS) {
      expect(pipeline(OTHER_EVENTS[event]).jobs?.hotfix_tag_free, event).toBeUndefined();
    }
    expect(pipeline({ ...OTHER_EVENTS.mrIntoPreview, HOTFIX_PREVIEW_MR: "true" }).jobs?.hotfix_tag_free).toBeUndefined();
  });
});

describe("a dev -> preview merge request is unchanged (#2066)", () => {
  it("still runs release_readiness there, and not on the hotfix merge request", () => {
    expect(pipeline(OTHER_EVENTS.mrIntoPreview).jobs?.release_readiness).toBe("run");
    expect(pipeline(hotfixMr).jobs?.release_readiness).toBeUndefined();
    expect(pipeline(OTHER_EVENTS.mrIntoMain).jobs?.release_readiness).toBe("run");
  });

  it("runs the dev merge request's jobs plus the three promotion-only ones, and nothing of the hotfix lane", () => {
    const base = pipeline(OTHER_EVENTS.mrIntoDev).jobs;
    const promotion = pipeline(OTHER_EVENTS.mrIntoPreview).jobs;
    const extra = Object.keys(promotion).filter((name) => !(name in base)).sort();
    expect(extra).toEqual(["release-record", "release_readiness", "upgrade_cell_launcher"]);
    for (const name of Object.keys(base)) expect(promotion[name], name).toBe(base[name]);
    expect(promotion.hotfix_tag_free).toBeUndefined();
    expect(promotion.hotfix_promotion_gate).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// The preview push after a hotfix merge.
// ---------------------------------------------------------------------------

// The text a script entry stands for: inline, `*alias`, or `!reference [.x, script]`.
function anchorText(name) {
  const lines = ci.split("\n");
  const at = lines.findIndex((line) => !line.trim().startsWith("#") && new RegExp(`&${name}(?=\\s|$)`, "u").test(line));
  if (at === -1) return null;
  const after = lines[at].split(`&${name}`)[1].trim();
  if (!/^[|>][-+]?$/u.test(after)) return after;
  const indent = lines[at].search(/\S/u);
  const body = [];
  for (const line of lines.slice(at + 1)) {
    if (line.trim() !== "" && line.search(/\S/u) <= indent) break;
    body.push(line);
  }
  const pad = Math.min(...body.filter((line) => line.trim() !== "").map((line) => line.search(/\S/u)));
  return body.map((line) => line.slice(pad)).join("\n");
}

// #2128 step 3: no chunk job is in the main pipeline; the tests run in the child
// pipeline of `chunks:run`, so `fast_coverage` is the job that holds the snippet.
function scriptEntries(name, seen = new Set()) {
  if (seen.has(name)) return null;
  seen.add(name);
  const lines = jobBlock(name, ci).split("\n");
  const key = name.startsWith("test:") ? "before_script" : "script";
  const start = lines.findIndex((line) => new RegExp(`^ {2}${key}:\\s*$`, "u").test(line));
  if (start === -1) {
    const extend = lines.find((line) => /^ {2}extends:/u.test(line));
    if (!extend) return null;
    const parents = extend.replace(/^ {2}extends:\s*/u, "").replace(/[[\]]/gu, "").split(",").map((p) => p.trim()).filter(Boolean);
    for (const parent of parents.reverse()) {
      const found = scriptEntries(parent, seen);
      if (found) return found;
    }
    return null;
  }
  const entries = [];
  for (const line of lines.slice(start + 1)) {
    if (/^ {2}\S/u.test(line)) break;
    if (/^ {4}- /u.test(line)) entries.push([line.slice(6)]);
    else if (/^ {4}#/u.test(line)) continue; // a comment between entries
    else if (entries.length && line.trim() !== "") entries.at(-1).push(line);
  }
  return entries.map((entry) => {
    const [head, ...rest] = entry;
    if (/^[|>][-+]?$/u.test(head.trim())) {
      const pad = Math.min(...rest.filter((l) => l.trim() !== "").map((l) => l.search(/\S/u)));
      return rest.map((l) => l.slice(pad)).join("\n");
    }
    const alias = /^\*(\S+)\s*(?:#.*)?$/u.exec(head);
    if (alias) return anchorText(alias[1]) ?? `<unresolved *${alias[1]}>`;
    const reference = /^!reference\s*\[\s*([^,\s]+)\s*,\s*script\s*\]/u.exec(head);
    if (reference) return (scriptEntries(reference[1], new Set()) ?? [`<unresolved ${reference[1]}>`]).join("\n");
    return head;
  });
}

const GATE = "hotfix_promotion_gate";
const NEVER_SKIPPED = ["gitleaks", "private-details", "flake_check", "publish_channel", GATE];

describe("hotfix_promotion_gate on the preview push (#2066, rulings 1 and 2)", () => {
  const push = OTHER_EVENTS.pushPreview;

  it("exists, starts on a preview push only, and has needs: []", () => {
    expect(jobNamesOf(ci)).toContain(GATE);
    expect(pipeline(push).jobs?.[GATE]).toBe("run");
    for (const event of SAMPLE_EVENTS) {
      expect(pipeline(OTHER_EVENTS[event]).jobs?.[GATE], event).toBeUndefined();
    }
    expect(pipeline(hotfixMr).jobs?.[GATE]).toBeUndefined();
    expect(jobBlock(GATE, ci)).toMatch(/^ {2}needs: \[\]/mu);
  });

  it("is the first thing on the push: in the first stage, and hands HOTFIX_PROMOTED on as a dotenv report", () => {
    const block = jobBlock(GATE, ci);
    const stage = /^ {2}stage: (\S+)/mu.exec(block)?.[1];
    expect([stagesOf(ci)[0], ".pre"]).toContain(stage);
    expect(block).toMatch(/dotenv:\s*\S+/u);
    expect(block).toContain("scripts/ci/hotfix-promotion-gate.sh");
  });

  it("is started by nothing that could make it block the merge: a gate failure never fails the pipeline", () => {
    expect(jobBlock(GATE, ci)).not.toMatch(/allow_failure:\s*false/u);
  });

  const skipping = () => Object.keys(pipeline(push).jobs).filter((name) => !NEVER_SKIPPED.includes(name));

  it("is named by every job that skips, so the dotenv variable reaches it", () => {
    expect(skipping().length).toBeGreaterThan(15);
    for (const name of skipping()) {
      const block = jobBlock(name, ci);
      const needs = /^ {2}needs:/mu.test(block);
      // A job with no needs: of its own takes the artifacts of earlier stages,
      // the gate's among them; one with a needs: list must name the gate.
      if (needs && !/^ {2}needs: \*/mu.test(block)) {
        expect(block, name).toMatch(new RegExp(`job: ${GATE}\\b`, "u"));
      }
    }
  });

  // #2128 step 3: these two carry no skip line. chunks:plan's script is the shared chunks
  // template's, chunks:run is a trigger and has no script, and on a hotfix push the chunks'
  // green records do the skipping: a chunk the hotfix branch proved does not run again.
  const SKIPPED_BY_RECORDS = ["chunks:plan", "chunks:run"];

  it("chunks:plan and chunks:run start on the push with no skip line or script of their own", () => {
    for (const name of SKIPPED_BY_RECORDS) {
      expect(skipping(), name).toContain(name);
      const code = jobBlock(name, ci).split("\n").filter((line) => !/^\s*#/u.test(line)).join("\n");
      expect(code, name).not.toMatch(/HOTFIX_PROMOTED|hotfix_promoted_skip/u);
      expect(code, name).not.toMatch(/^ {2}(before_script|script|extends):/mu);
    }
  });

  // The two jobs with a first entry of their own (see the header comment).
  const OWN_ENTRY = ["record_image", "handoff_to_github"];
  const plainSkippers = () => skipping().filter((job) => !SKIPPED_BY_RECORDS.includes(job) && !OWN_ENTRY.includes(job));

  it("every other job that skips has the skip snippet as the first entry of its script, before any reuse_evidence line", () => {
    for (const name of plainSkippers()) {
      const entries = scriptEntries(name);
      expect(entries, `${name} has a script (own or extended)`).not.toBeNull();
      expect(entries[0], `${name}: first script entry`).toMatch(/HOTFIX_PROMOTED/u);
      expect(entries[0], `${name}: first script entry`).toMatch(/exit 0/u);
      const reuse = entries.findIndex((entry) => /reuse-evidence\.sh|reuse_evidence/u.test(entry));
      if (reuse !== -1) expect(reuse, name).toBeGreaterThan(0);
    }
  });

  it("record_image and handoff_to_github keep their own first entry that looks at HOTFIX_PROMOTED, before any reuse_evidence line", () => {
    for (const name of OWN_ENTRY) {
      expect(skipping(), name).toContain(name);
      const entries = scriptEntries(name);
      expect(entries?.[0], `${name}: first script entry`).toMatch(/HOTFIX_PROMOTED/u);
      const reuse = entries.findIndex((entry) => /reuse-evidence\.sh|reuse_evidence/u.test(entry));
      if (reuse !== -1) expect(reuse, name).toBeGreaterThan(0);
    }
  });

  // Runs a script entry the way a job would: then says whether the job went on.
  // source: null leaves CI_PIPELINE_SOURCE unset, branch: null CI_COMMIT_BRANCH.
  const runEntry = (snippet, { promoted, source = "push", branch = "preview", files = {}, extra = {} } = {}) => {
    const cwd = mkdtempSync(join(tmpdir(), "hotfix-lane-"));
    for (const [rel, text] of Object.entries(files)) {
      mkdirSync(join(cwd, rel, ".."), { recursive: true });
      writeFileSync(join(cwd, rel), text);
      chmodSync(join(cwd, rel), 0o755);
    }
    return spawnSync("bash", ["-c", `${snippet}\necho REACHED-THE-JOB`], {
      cwd,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        ...(promoted === undefined ? {} : { HOTFIX_PROMOTED: promoted }),
        ...(source === null ? {} : { CI_PIPELINE_SOURCE: source }),
        ...(branch === null ? {} : { CI_COMMIT_BRANCH: branch }),
        ...extra,
      },
    });
  };

  it("the snippet exits 0 at once only with HOTFIX_PROMOTED=true on a push pipeline, says `skipped: `, and lets the job go on otherwise", () => {
    for (const name of plainSkippers()) {
      const snippet = scriptEntries(name)[0];
      const promoted = runEntry(snippet, { promoted: "true" });
      expect(promoted.status, `${name}: ${promoted.stderr}`).toBe(0);
      expect(promoted.stdout, name).not.toContain("REACHED-THE-JOB");
      expect(`${promoted.stdout}${promoted.stderr}`.trimStart(), name).toMatch(/^skipped: /u);
      for (const other of ["false", "", undefined]) {
        expect(runEntry(snippet, { promoted: other }).stdout, `${name}: HOTFIX_PROMOTED=${other}`).toContain("REACHED-THE-JOB");
      }
    }
  });

  it("a hand-set HOTFIX_PROMOTED=true or PREVIEW_ALREADY_PUBLISHED=true on a web, api, trigger, schedule or merge request pipeline skips no job", () => {
    const jobs = [...plainSkippers(), "record_image", "handoff_to_github", "publish_channel"];
    const stub = { "scripts/ci/handoff-already-published.sh": "#!/usr/bin/env bash\necho CALLED-THE-HANDOFF-SCRIPT\nexit 7\n" };
    for (const source of ["web", "api", "trigger", "schedule", "merge_request_event", null]) {
      for (const name of jobs) {
        const first = scriptEntries(name)[0];
        const result = runEntry(first, { promoted: "true", source, files: stub, extra: { PREVIEW_ALREADY_PUBLISHED: "true" } });
        const label = `${name} on CI_PIPELINE_SOURCE=${source}`;
        expect(result.stdout, label).toContain("REACHED-THE-JOB");
        expect(result.stdout, label).not.toContain("CALLED-THE-HANDOFF-SCRIPT");
        expect(result.status, label).toBe(0);
      }
    }
  });

  it("on a push to any branch but preview, or with no branch, HOTFIX_PROMOTED=true and PREVIEW_ALREADY_PUBLISHED=true end no job (gate 2)", () => {
    const jobs = [...plainSkippers(), "record_image", "handoff_to_github", "publish_channel"];
    const stub = { "scripts/ci/handoff-already-published.sh": "#!/usr/bin/env bash\necho CALLED-THE-HANDOFF-SCRIPT\nexit 7\n" };
    // Many jobs share one snippet: each different one is run once a branch.
    const bySnippet = new Map();
    for (const name of jobs) {
      const first = scriptEntries(name)[0];
      bySnippet.set(first, [...(bySnippet.get(first) ?? []), name]);
    }
    expect(bySnippet.size).toBeGreaterThanOrEqual(4);
    const wrong = [];
    for (const [snippet, names] of bySnippet) {
      const run = (branch) => runEntry(snippet, { promoted: "true", branch, files: stub, extra: { PREVIEW_ALREADY_PUBLISHED: "true" } });
      expect(run("preview").stdout, `${names[0]} on preview ends early`).not.toContain("REACHED-THE-JOB");
      for (const branch of ["hotfix/x", "dev", "main", "preview-2", "", null]) {
        const result = run(branch);
        if (result.status !== 0 || !result.stdout.includes("REACHED-THE-JOB") || result.stdout.includes("CALLED-THE-HANDOFF-SCRIPT")) {
          wrong.push(`${names[0]} on CI_COMMIT_BRANCH=${branch}`);
        }
      }
    }
    expect(wrong).toEqual([]);
  });

  it("record_image's first entry ends the job with exit 86, only for HOTFIX_PROMOTED=true on a push, and says `skipped: `", () => {
    const snippet = scriptEntries("record_image")[0];
    const promoted = runEntry(snippet, { promoted: "true" });
    expect(promoted.status, promoted.stderr).toBe(86);
    expect(promoted.stdout).not.toContain("REACHED-THE-JOB");
    expect(`${promoted.stdout}${promoted.stderr}`.trimStart()).toMatch(/^skipped: /u);
    for (const other of ["false", "", undefined]) {
      const result = runEntry(snippet, { promoted: other });
      expect(result.status, `HOTFIX_PROMOTED=${other}`).toBe(0);
      expect(result.stdout, `HOTFIX_PROMOTED=${other}`).toContain("REACHED-THE-JOB");
    }
  });

  it("handoff_to_github runs handoff-already-published.sh for HOTFIX_PROMOTED=true on a push and ends with its status, whatever that is", () => {
    const snippet = scriptEntries("handoff_to_github")[0];
    for (const code of [0, 1, 7]) {
      const files = { "scripts/ci/handoff-already-published.sh": `#!/usr/bin/env bash\necho CALLED-THE-HANDOFF-SCRIPT\nexit ${code}\n` };
      const result = runEntry(snippet, { promoted: "true", files });
      expect(result.stdout, `exit ${code}`).toContain("CALLED-THE-HANDOFF-SCRIPT");
      expect(result.stdout, `exit ${code}`).not.toContain("REACHED-THE-JOB");
      expect(result.status, `exit ${code}`).toBe(code);
    }
  });

  it("handoff_to_github goes on to its own work, and calls nothing, unless HOTFIX_PROMOTED=true on a push", () => {
    const snippet = scriptEntries("handoff_to_github")[0];
    const files = { "scripts/ci/handoff-already-published.sh": "#!/usr/bin/env bash\necho CALLED-THE-HANDOFF-SCRIPT\nexit 7\n" };
    for (const other of ["false", "", undefined]) {
      const result = runEntry(snippet, { promoted: other, files });
      expect(result.stdout, `HOTFIX_PROMOTED=${other}`).toContain("REACHED-THE-JOB");
      expect(result.stdout, `HOTFIX_PROMOTED=${other}`).not.toContain("CALLED-THE-HANDOFF-SCRIPT");
      expect(result.status, `HOTFIX_PROMOTED=${other}`).toBe(0);
    }
  });

  it("gitleaks, private-details and flake_check do not have the snippet", () => {
    for (const name of ["gitleaks", "private-details", "flake_check"]) {
      const entries = scriptEntries(name) ?? [];
      expect(entries.join("\n"), name).not.toMatch(/HOTFIX_PROMOTED/u);
    }
  });

  it("publish_channel needs the gate's artifacts, optionally", () => {
    const block = jobBlock("publish_channel", ci);
    const at = block.search(/job:\s*hotfix_promotion_gate\b/u);
    expect(at, "a need on hotfix_promotion_gate").toBeGreaterThanOrEqual(0);
    // The need is a small mapping, inline or over a few lines.
    const entry = block.slice(Math.max(0, block.lastIndexOf("- ", at)), at + 120).split(/\n\s*- /u)[0];
    expect(entry).toMatch(/artifacts:\s*true/u);
    expect(entry).toMatch(/optional:\s*true/u);
  });

  it("publish_channel's first entry ends the job with status 0 only when PREVIEW_ALREADY_PUBLISHED=true on a push", () => {
    const snippet = scriptEntries("publish_channel")[0];
    expect(snippet).toMatch(/PREVIEW_ALREADY_PUBLISHED/u);
    const done = runEntry(snippet, { extra: { PREVIEW_ALREADY_PUBLISHED: "true" } });
    expect(done.status, done.stderr).toBe(0);
    expect(done.stdout).not.toContain("REACHED-THE-JOB");
    for (const value of ["false", "", undefined]) {
      const result = runEntry(snippet, { extra: value === undefined ? {} : { PREVIEW_ALREADY_PUBLISHED: value } });
      expect(result.stdout, `PREVIEW_ALREADY_PUBLISHED=${value}`).toContain("REACHED-THE-JOB");
      expect(result.status).toBe(0);
    }
  });

  it("publish_channel runs as before for a promoted hotfix: HOTFIX_PROMOTED=true alone does not end it", () => {
    const snippet = scriptEntries("publish_channel")[0];
    const result = runEntry(snippet, { promoted: "true", extra: { PREVIEW_ALREADY_PUBLISHED: "false" } });
    expect(result.stdout).toContain("REACHED-THE-JOB");
    expect(runEntry(snippet, { promoted: "true" }).stdout).toContain("REACHED-THE-JOB");
  });

  it("publish_channel's PREVIEW_ALREADY_PUBLISHED=true on a pipeline that is not a push goes on", () => {
    const snippet = scriptEntries("publish_channel")[0];
    for (const source of ["web", "api", "trigger", "schedule", "merge_request_event", null]) {
      const result = runEntry(snippet, { source, extra: { PREVIEW_ALREADY_PUBLISHED: "true" } });
      expect(result.stdout, `CI_PIPELINE_SOURCE=${source}`).toContain("REACHED-THE-JOB");
    }
  });

  it("handoff_to_github does not skip plainly: its first entry is not the skip snippet that exits 0", () => {
    expect(scriptEntries("handoff_to_github")?.[0]).toMatch(/handoff-already-published\.sh/u);
  });

  it("publish_channel still runs on the preview push", () => {
    expect(pipeline(push).jobs.publish_channel).toBe("run");
  });
});

// ---------------------------------------------------------------------------
// The preview -> dev back-merge.
// ---------------------------------------------------------------------------

const BACKMERGE_BROWSER_JOBS = ["smoke", "smoke_webkit", "smoke_webkit_mobile", "acceptance", "repair_journeys", "screens_chromium"];

describe("the preview -> dev back-merge runs the browser suites (#2066, owner 70a)", () => {
  it("starts the browser suites and acceptance when it is not empty", () => {
    const { jobs } = pipeline(OTHER_EVENTS.backMergePreviewIntoDev);
    for (const name of BACKMERGE_BROWSER_JOBS) expect(jobs?.[name], name).toBe("run");
  });

  it("an empty one still runs only backmerge-check", () => {
    expect(started(OTHER_EVENTS.backMergePreviewIntoDevEmpty)).toEqual(["backmerge-check"]);
  });

  it("a normal feature -> dev merge request still starts none of the four browser-only suites", () => {
    const { jobs } = pipeline(OTHER_EVENTS.mrIntoDev);
    for (const name of ["smoke", "smoke_webkit", "smoke_webkit_mobile", "screens_chromium"]) {
      expect(jobs?.[name], name).toBeUndefined();
    }
  });

  it("the main -> preview back-merge and a hotfix -> dev merge request do not start them either", () => {
    for (const env of [OTHER_EVENTS.backMergeMainIntoPreview, mr("hotfix/x", "dev")]) {
      const { jobs } = pipeline(env);
      for (const name of ["smoke", "smoke_webkit", "smoke_webkit_mobile", "screens_chromium"]) {
        expect(jobs?.[name], `${name} on ${JSON.stringify(env)}`).toBeUndefined();
      }
    }
  });
});

// ---------------------------------------------------------------------------
// Exit code 86: a record_image that ended early is not a recorded build.
// ---------------------------------------------------------------------------

// The exit codes a job's allow_failure lists, or null when it lists none.
function allowedExitCodes(text) {
  const lines = text.split("\n");
  const at = lines.findIndex((line) => /^ {2}allow_failure:/u.test(line));
  if (at === -1) return null;
  const body = [lines[at].replace(/^ {2}allow_failure:/u, "")];
  for (const line of lines.slice(at + 1)) {
    if (line.trim() !== "" && !/^ {3,}/u.test(line) && !/^\s*#/u.test(line)) break;
    body.push(line);
  }
  const code = body.map((line) => line.replace(/#.*$/u, "")).join("\n");
  const listed = /exit_codes:\s*([^\n]*(?:\n\s+-\s*\d+[^\n]*)*)/u.exec(code);
  return listed ? (listed[1].match(/\d+/gu) ?? []).map(Number) : null;
}

const withoutComments = (text) => text.split("\n").filter((line) => !/^\s*#/u.test(line)).join("\n");

describe("record_image's exit code 86 (#2127, #2128)", () => {
  it("record_image's allow_failure lists exactly 86, so any other failure still fails the job", () => {
    expect(allowedExitCodes(jobBlock("record_image", ci))).toEqual([86]);
    expect(jobBlock("record_image", ci)).not.toMatch(/^ {2}allow_failure:\s*true/mu);
  });

  it("only record_image has exit code 86: no other job exits with it or allows it to fail", () => {
    const others = jobNamesOf(ci).filter((name) => name !== "record_image");
    expect(others.length).toBeGreaterThan(20);
    for (const name of others) {
      expect(allowedExitCodes(jobBlock(name, ci)) ?? [], `${name}: allow_failure`).not.toContain(86);
      expect(withoutComments(jobBlock(name, ci)), name).not.toMatch(/\bexit\s+86\b/u);
      expect((scriptEntries(name) ?? []).join("\n"), `${name}: script`).not.toMatch(/\bexit\s+86\b/u);
    }
    // The chunk jobs are in their own file.
    const chunks = withoutComments(chunkJobsText(CHUNKS_JOBS_PATH));
    expect(chunks).not.toMatch(/\bexit\s+86\b/u);
    expect(chunks).not.toMatch(/exit_codes:[^\n]*\b86\b/u);
  });

  it("record_image's first entry is the one that exits 86", () => {
    expect(scriptEntries("record_image")[0]).toMatch(/exit 86\b/u);
  });
});
