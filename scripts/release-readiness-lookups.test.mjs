import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { UPGRADE_CELLS } from "./ci/upgrade-cell-key.mjs";
// A namespace import, so a missing constant fails its own test, not the whole file.
import * as readiness from "./release-readiness.mjs";

const { FAST_GATES, realLookups, runReadiness } = readiness;

/*
 * The real lookups behind scripts/release-readiness.mjs (#1860), run against
 * temporary git repositories made here, with the GitLab API stubbed through
 * fetch. No network, no real remote: a remote-tracking ref is made by hand.
 */
const root = mkdtempSync(join(tmpdir(), "release-readiness-lookups-test-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function git(dir, args, env = {}) {
  const result = spawnSync("git", args, {
    cwd: dir,
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", ...env },
  });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

let counter = 0;
function newRepo() {
  const dir = join(root, `repo-${counter++}`);
  mkdirSync(dir, { recursive: true });
  git(dir, ["init", "-q", "-b", "dev"]);
  git(dir, ["config", "user.name", "Ada Agent"]);
  git(dir, ["config", "user.email", "ada@example.test"]);
  git(dir, ["config", "commit.gpgsign", "false"]);
  git(dir, ["remote", "add", "origin", join(root, "no-such-remote.git")]);
  return dir;
}

function write(dir, path, content) {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), content);
}

function commit(dir, message, { trailer, author } = {}) {
  git(dir, ["add", "-A"]);
  const args = ["commit", "-q", "-m", message];
  if (trailer) args.push("--trailer", `Signed-off-by: ${trailer}`);
  const env = author ? { GIT_AUTHOR_NAME: author, GIT_COMMITTER_NAME: author } : {};
  git(dir, args, env);
  return git(dir, ["rev-parse", "HEAD"]);
}

const lookupsFor = (dir, target = "preview") => realLookups({ repoDir: dir, target, remote: "origin" });

const savedEnv = {};
const ENV_NAMES = ["CI_MERGE_REQUEST_SOURCE_BRANCH_SHA", "CI_COMMIT_SHA", "CI_API_V4_URL", "CI_PROJECT_ID", "CI_SERVER_URL", "CI_JOB_TOKEN", "ORBIT_REUSE_TOKEN", "GITLAB_TOKEN"];
beforeEach(() => {
  for (const name of ENV_NAMES) {
    savedEnv[name] = process.env[name];
    delete process.env[name];
  }
});
afterEach(() => {
  for (const name of ENV_NAMES) {
    if (savedEnv[name] === undefined) delete process.env[name];
    else process.env[name] = savedEnv[name];
  }
  vi.unstubAllGlobals();
});

// --- the release record, through agent-infra's shared check (#2160) ------------

const VERSION = "v0.3.9";
const RECORD = `docs/releases/${VERSION}.md`;
const SCRIPT_PATH = "scripts/release-record/release-record.sh";
// An unchanged copy of agent-infra's script, for these tests only.
const SHARED_SCRIPT = readFileSync(new URL("./test-support/fixtures/release-record.sh", import.meta.url), "utf8");
const JOB_TOKEN = "fake-job-word";
const API_TOKEN = "fake-api-word";
const REUSE_TOKEN = "fake-reuse-word";
// Each starts many git processes; the host may be busy.
const RECORD_TIMEOUT = 60_000;

const GUIDE = ["# R", "", "## What you do, in short", "", "1. a", "2. b", "", "## Rest", ""].join("\n");

/** The spec's good case: a guide and a record, both committed by Ada. Each option changes one thing. */
function goodRepo({ record = true, version = VERSION, step1 = "step 1: done: job 12", step2 = true, author = "Ada", trailer = "Ada" } = {}) {
  const dir = newRepo();
  write(dir, "docs/releasing.md", GUIDE);
  commit(dir, "guide", { author: "Ada" });
  if (!record) return dir;
  const lines = [
    `version: ${version}`,
    `guide-blob: ${git(dir, ["rev-parse", "HEAD:docs/releasing.md"])}`,
    `guide-commit: ${git(dir, ["rev-parse", "HEAD"])}`,
    "",
    step1,
    ...(step2 ? ["step 2: after-merge"] : []),
    "",
    "Signed-off-by: Ada",
    "",
  ];
  write(dir, RECORD, lines.join("\n"));
  commit(dir, "record", { author, trailer });
  return dir;
}

function blobIdOf(text) {
  const result = spawnSync("git", ["hash-object", "--no-filters", "--stdin"], { input: text, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`git hash-object: ${result.stderr}`);
  return result.stdout.trim();
}

/** A repository standing in for ai/agent-infra, holding `text` as the shared script. */
function agentInfra(text = SHARED_SCRIPT) {
  const dir = newRepo();
  write(dir, SCRIPT_PATH, text);
  const sha = commit(dir, "the shared script");
  return { gitUrl: pathToFileURL(dir).href, commit: sha, blob: blobIdOf(text) };
}

/** The CI route: a job token, and a git repository to fetch from. */
function ciRoute(sharedCheck = agentInfra()) {
  process.env.CI_JOB_TOKEN = JOB_TOKEN;
  return sharedCheck;
}

/** The local route: no job token, a GitLab-style remote on a made-up host, and the files API stubbed. */
function localRoute(dir, { status = 200, content = SHARED_SCRIPT, blob = blobIdOf(SHARED_SCRIPT), token = API_TOKEN } = {}) {
  git(dir, ["remote", "set-url", "origin", "https://gitlab.made-up.example/ai/orbit.git"]);
  if (token) process.env.GITLAB_TOKEN = token;
  const body = { file_path: SCRIPT_PATH, encoding: "base64", content: Buffer.from(content).toString("base64"), blob_id: blob };
  const requests = stubFetch(async () => ({ ok: status === 200, status, headers: new Headers(), json: async () => (status === 200 ? body : { message: "refused" }) }));
  return { requests, sharedCheck: { gitUrl: "https://git.made-up.invalid/never-asked.git", commit: "c".repeat(40), blob } };
}

function stubFetch(answer) {
  const requests = [];
  vi.stubGlobal("fetch", async (input, init = {}) => {
    requests.push({ url: new URL(String(input)), init });
    return answer();
  });
  return requests;
}

const recordLookups = (dir, sharedCheck) => realLookups({ repoDir: dir, target: "main", remote: "origin", sharedCheck });
const verdictOf = (dir, sharedCheck) => recordLookups(dir, sharedCheck).releaseRecord(VERSION);

/** The whole readiness report for `main`, everything else ready, with the real record lookup. */
async function reportWith(dir, sharedCheck) {
  const ready = join(root, `ready-${counter++}`);
  write(ready, "CHANGELOG.md", "# Changelog\n\n## Unreleased\n\n## [0.3.9] - 2026-11-16\n\n### Added\n\n- A thing (#1).\n");
  write(ready, "src/release-notes/index.ts", 'import { notes as v0_3_9 } from "./v0.3.9";\nexport const releaseNotes: ReleaseNotes[] = [v0_3_9];\n');
  write(ready, "src/release-notes/v0.3.9.ts", 'export const notes = { version: "v0.3.9" };\n');
  const lookups = {
    version: async () => VERSION,
    tagExists: async () => false,
    releaseRecord: recordLookups(dir, sharedCheck).releaseRecord,
    mainTreeEqualsPreview: async () => true,
    ghcrImage: async () => ({ shaTag: true, previewTag: true, handoff: true }),
    evidenceAgeDays: async () => 2,
    upgradeProof: async () => ({ cells: UPGRADE_CELLS.map(({ name }) => ({ name, ok: true, reason: "" })) }),
  };
  return runReadiness({ target: "main", repoDir: ready, lookups });
}

/** The lookup throws, the check reports "could not check", the release is not ready. Returns the error's message. */
async function couldNotCheck(dir, sharedCheck) {
  const outcome = await verdictOf(dir, sharedCheck).then((value) => ({ value }), (error) => ({ error }));
  expect(outcome.error, `the lookup must throw; it returned ${JSON.stringify(outcome.value)}`).toBeInstanceOf(Error);
  const report = await reportWith(dir, sharedCheck);
  const result = report.results.find((r) => r.id === "release-record");
  expect(result.ok).toBe(false);
  expect(result.message).toMatch(/^could not check: /u);
  expect(report.ok).toBe(false);
  expect(report.results.filter((r) => !r.ok).map((r) => r.id)).toEqual(["release-record"]);
  return outcome.error.message;
}

describe("the shared release-record check's pin (#2160)", () => {
  it("names the reviewed commit and blob, and the test copy of the script is that blob", () => {
    expect(readiness.RELEASE_RECORD_COMMIT).toBe("351f757fd207c086d6ef6545a78aa1e1fc44f207");
    expect(readiness.RELEASE_RECORD_BLOB).toBe("38ee6adafd153bfe61859e7700389a828976395f");
    expect(blobIdOf(SHARED_SCRIPT)).toBe(readiness.RELEASE_RECORD_BLOB);
  });

  it("writes each value once in release-readiness.mjs, so a pin cannot move in one place only", () => {
    const text = readFileSync(new URL("./release-readiness.mjs", import.meta.url), "utf8");
    for (const value of ["351f757fd207c086d6ef6545a78aa1e1fc44f207", "38ee6adafd153bfe61859e7700389a828976395f"]) {
      expect(text.split(value).length - 1, value).toBe(1);
    }
  });
});

describe("releaseRecord, through the real shared script (#2160)", { timeout: RECORD_TIMEOUT }, () => {
  it("T1: accepts a complete, signed record with the script's own line, and the release is ready", async () => {
    const dir = goodRepo();
    const shared = ciRoute();
    const verdict = await verdictOf(dir, shared);
    expect(verdict.ok).toBe(true);
    expect(verdict.message).toContain("v0.3.9 is complete: 2 steps, 1 after the merge");
    expect(verdict.message).not.toContain("release-record: ");
    expect((await reportWith(dir, shared)).results.filter((r) => !r.ok)).toEqual([]);
  });

  it.each([
    ["T2: no record file", { record: false }, "docs/releases/v0.3.9.md does not exist at this commit"],
    ["T3: a step left out", { step2: false }, "step 2: missing"],
    ["T5: committed by someone else", { author: "Bob" }, "is not the author of the commit that last changed the record"],
    ["T6: no trailer on the commit", { trailer: null }, "must end with the trailer Signed-off-by: Ada"],
    ["T7: another release's version", { version: "v0.3.8" }, "is not this release"],
  ])("%s is refused with the script's reason", async (_name, change, reason) => {
    const verdict = await verdictOf(goodRepo(change), ciRoute());
    expect(verdict.ok).toBe(false);
    expect(verdict.message).toContain(reason);
    expect(verdict.message).not.toContain("release-record: ");
  });

  // ai/agent-infra#261: a step line that is bulleted, indented or hidden behind a blank was not judged,
  // and evidence of nothing but a Unicode space counted as evidence.
  it.each([
    ["a bulleted step line", "- step 1: done: job 12"],
    ["an indented step line", "  step 1: done: job 12"],
    ["a step line behind a no-break space", "\u00a0step 1: done: job 12"],
    ["a numbered-list step line", "1. step 1: done: job 12"],
  ])("T32: %s is refused, asking for the first column", async (_name, step1) => {
    const verdict = await verdictOf(goodRepo({ step1 }), ciRoute());
    expect(verdict.ok).toBe(false);
    expect(verdict.message).toContain("write step lines in the first column");
  });

  it.each([
    ["an em space", "\u2003"],
    ["an ideographic space", "\u3000"],
    ["a thin space", "\u2009"],
  ])("T33: evidence of only %s is refused as missing", async (_name, blank) => {
    const verdict = await verdictOf(goodRepo({ step1: `step 1: done: ${blank}` }), ciRoute());
    expect(verdict.ok).toBe(false);
    expect(verdict.message).toContain("step 1");
  });

  it("T4: a guide edited after the record was written is refused, naming the new blob id", async () => {
    const dir = goodRepo();
    write(dir, "docs/releasing.md", `${GUIDE}\nMore.\n`);
    commit(dir, "edit the guide", { author: "Ada" });
    const verdict = await verdictOf(dir, ciRoute());
    expect(verdict.ok).toBe(false);
    expect(verdict.message).toContain("the guide changed after the record was written");
    expect(verdict.message).toContain(git(dir, ["rev-parse", "HEAD:docs/releasing.md"]));
  });

  it("T8: two problems are both reported, joined with '; ', not only the first or the last", async () => {
    const verdict = await verdictOf(goodRepo({ step2: false, version: "v0.3.8" }), ciRoute());
    expect(verdict).toEqual({
      ok: false,
      message: "version: v0.3.8 is not this release: write version: v0.3.9; step 2: missing: add a step 2 line",
    });
  });

  it("T9: reads the merge request's source commit, then the pipeline's commit, and only then HEAD", async () => {
    const dir = goodRepo();
    const good = git(dir, ["rev-parse", "HEAD"]);
    rmSync(join(dir, RECORD));
    const deleted = commit(dir, "delete the record", { author: "Ada" });
    const shared = ciRoute();
    expect((await verdictOf(dir, shared)).ok, "HEAD has no record").toBe(false);
    process.env.CI_COMMIT_SHA = good;
    expect((await verdictOf(dir, shared)).ok, "CI_COMMIT_SHA").toBe(true);
    process.env.CI_COMMIT_SHA = deleted;
    process.env.CI_MERGE_REQUEST_SOURCE_BRANCH_SHA = good;
    expect((await verdictOf(dir, shared)).ok, "the source commit").toBe(true);
  });
});

describe("the shared check fails closed when it cannot be fetched, verified or trusted (#2160)", { timeout: RECORD_TIMEOUT }, () => {
  // A script that is harmless as pinned and, with one byte changed, leaves a marker when run.
  function tampered() {
    const marker = join(root, `marker-${counter++}`);
    const pinned = `#!/bin/sh\n#: > '${marker}'\nexit 0\n`;
    const altered = pinned.replace("\n#:", "\n :");
    expect(Buffer.byteLength(altered)).toBe(Buffer.byteLength(pinned));
    return { marker, pinned, altered };
  }

  it("T10: the CI route cannot reach the repository: names it, the commit and the job token, and does not try the API", async () => {
    process.env.GITLAB_TOKEN = API_TOKEN;
    process.env.ORBIT_REUSE_TOKEN = REUSE_TOKEN;
    const requests = stubFetch(async () => ({ ok: false, status: 500, headers: new Headers(), json: async () => ({}) }));
    const sharedCheck = ciRoute({ ...agentInfra(), gitUrl: pathToFileURL(join(root, "no-such-repository")).href });
    const message = await couldNotCheck(goodRepo(), sharedCheck);
    for (const part of ["ai/agent-infra", sharedCheck.commit, "job token", "ai/orbit"]) expect(message).toContain(part);
    expect(requests).toEqual([]);
  });

  it("T11: the pinned commit is not in the repository", async () => {
    const sharedCheck = ciRoute({ ...agentInfra(), commit: "1".repeat(40) });
    const message = await couldNotCheck(goodRepo(), sharedCheck);
    expect(message).toContain("ai/agent-infra");
    expect(message).toContain("1".repeat(40));
  });

  it("T12: a script altered by one byte is not run on the CI route", async () => {
    const { marker, pinned, altered } = tampered();
    const infra = agentInfra(altered);
    const message = await couldNotCheck(goodRepo(), ciRoute({ ...infra, blob: blobIdOf(pinned) }));
    for (const part of ["ai/agent-infra", infra.commit, blobIdOf(pinned), blobIdOf(altered)]) expect(message).toContain(part);
    expect(existsSync(marker)).toBe(false);
    // The marker is a real witness: pinned as it is, the same script runs and leaves it.
    await couldNotCheck(goodRepo(), ciRoute(infra));
    expect(existsSync(marker)).toBe(true);
  });

  it("T13: a local run without GITLAB_TOKEN says what to set, and never borrows ORBIT_REUSE_TOKEN", async () => {
    const dir = goodRepo();
    const { requests, sharedCheck } = localRoute(dir, { token: null });
    process.env.ORBIT_REUSE_TOKEN = REUSE_TOKEN;
    const message = await couldNotCheck(dir, sharedCheck);
    for (const part of ["ai/agent-infra", sharedCheck.commit, "GITLAB_TOKEN", "read_api"]) expect(message).toContain(part);
    expect(requests).toEqual([]);
  });

  it("T14: the files API answers 404", async () => {
    const dir = goodRepo();
    const { sharedCheck } = localRoute(dir, { status: 404 });
    const message = await couldNotCheck(dir, sharedCheck);
    for (const part of ["404", "ai/agent-infra", sharedCheck.commit]) expect(message).toContain(part);
    expect(message).not.toContain(API_TOKEN);
  });

  it("T15: an altered script is not run on the local route, whatever blob_id the reply claims", async () => {
    const { marker, pinned, altered } = tampered();
    const dir = goodRepo();
    const { sharedCheck } = localRoute(dir, { content: altered, blob: blobIdOf(pinned) });
    const message = await couldNotCheck(dir, sharedCheck);
    for (const part of ["ai/agent-infra", sharedCheck.commit, blobIdOf(pinned), blobIdOf(altered)]) expect(message).toContain(part);
    expect(existsSync(marker)).toBe(false);
  });

  it.each([
    ["T16: exits 2 with an error", "echo 'release-record: the made-up fault' >&2\nexit 2\n", ["the made-up fault"]],
    ["any other exit code", "echo 'release-record: the made-up fault' >&2\nexit 3\n", ["the made-up fault"]],
    ["killed, even after a success line", "echo 'release-record: v0.3.9 is complete: 2 steps'\nkill -9 $$\n", []],
    ["T17: exits 0 and prints nothing", "exit 0\n", ["v0.3.9", /no verdict/iu]],
    ["T18: exits 0 with another release's success line", "echo 'release-record: v9.9.9 is complete: 2 steps, 1 after the merge, signed off by Ada'\nexit 0\n", ["v0.3.9", /no verdict/iu]],
  ])("%s: could not check, never a pass or a plain refusal", async (_name, body, parts) => {
    const message = await couldNotCheck(goodRepo(), ciRoute(agentInfra(`#!/bin/sh\n${body}`)));
    for (const part of parts) expect(message).toEqual(typeof part === "string" ? expect.stringContaining(part) : expect.stringMatching(part));
  });

  it("exit 1 with no output is a refusal, saying it came without a reason", async () => {
    const verdict = await verdictOf(goodRepo(), ciRoute(agentInfra("#!/bin/sh\nexit 1\n")));
    expect(verdict.ok).toBe(false);
    expect(verdict.message).toMatch(/without a reason/iu);
  });
});

describe("the two routes to the shared check, their tokens and what they leave behind (#2160)", { timeout: RECORD_TIMEOUT }, () => {
  // The header git sends holds the token in base64, so that form counts as the token too.
  const TOKEN_FORMS = [JOB_TOKEN, API_TOKEN, Buffer.from(`gitlab-ci-token:${JOB_TOKEN}`).toString("base64")];
  const expectNoToken = (text, where) => {
    for (const form of TOKEN_FORMS) expect(text.includes(form), `${where} holds a token`).toBe(false);
  };

  it("T19: a local run asks the files API once, for the pinned commit, with GITLAB_TOKEN and no redirects", async () => {
    const dir = goodRepo();
    const { requests, sharedCheck } = localRoute(dir);
    process.env.ORBIT_REUSE_TOKEN = REUSE_TOKEN;
    const verdict = await verdictOf(dir, sharedCheck);
    expect(verdict.ok).toBe(true);
    expect(verdict.message).toContain("v0.3.9 is complete: 2 steps, 1 after the merge");
    expect(requests).toHaveLength(1);
    const [{ url, init }] = requests;
    expect(url.href).toBe(
      `https://gitlab.made-up.example/api/v4/projects/ai%2Fagent-infra/repository/files/scripts%2Frelease-record%2Frelease-record.sh?ref=${sharedCheck.commit}`,
    );
    expect(new Headers(init.headers).get("PRIVATE-TOKEN")).toBe(API_TOKEN);
    expect(init.redirect).toBe("error");
  });

  /** Runs the lookup in its own node process, with a recording git first on PATH, so real stdout and stderr are seen. */
  function runRecorded(dir, sharedCheck) {
    const bin = join(root, `bin-${counter++}`);
    const temp = join(root, `tmp-${counter++}`);
    mkdirSync(bin);
    mkdirSync(temp);
    const realGit = spawnSync("which", ["git"], { encoding: "utf8" }).stdout.trim();
    const log = (name) => join(bin, `${name}.log`);
    const wrapper = [
      "#!/bin/sh",
      `printf '%s\\n' "$@" >> '${log("args")}'`,
      `for arg in "$@"; do if [ "$arg" = fetch ]; then env | grep '^GIT_' >> '${log("fetch")}'; echo END >> '${log("fetch")}'; fi; done`,
      `'${realGit}' "$@"`,
      "status=$?",
      // Anything the step left on disk that holds a token.
      ...TOKEN_FORMS.map((form) => `grep -rlF -e '${form}' '${temp}' >> '${log("files")}' 2> /dev/null`),
      'exit "$status"',
      "",
    ].join("\n");
    writeFileSync(join(bin, "git"), wrapper, { mode: 0o755 });
    const code = [
      `import { realLookups } from ${JSON.stringify(new URL("./release-readiness.mjs", import.meta.url).href)};`,
      "const { options, version } = JSON.parse(process.argv[1]);",
      "try { console.log('verdict: ' + JSON.stringify(await realLookups(options).releaseRecord(version))); }",
      "catch (error) { console.log('threw: ' + error.stack + ' ' + String(error.cause ?? '')); }",
    ].join("\n");
    const input = JSON.stringify({ options: { repoDir: dir, target: "main", remote: "origin", sharedCheck }, version: VERSION });
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", code, "--", input], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        TMPDIR: temp,
        CI_JOB_TOKEN: JOB_TOKEN,
        GITLAB_TOKEN: API_TOKEN,
        // The pair the pipeline sets; the token's pair must come after it, not replace it.
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "safe.directory",
        GIT_CONFIG_VALUE_0: "/fake/project/dir",
      },
    });
    const read = (name) => (existsSync(log(name)) ? readFileSync(log(name), "utf8") : "");
    return { child, args: read("args"), fetches: read("fetch").split("END\n").filter(Boolean), files: read("files") };
  }

  it.each([
    ["the good case", () => agentInfra(), "verdict: "],
    ["an unreachable repository", () => ({ ...agentInfra(), gitUrl: pathToFileURL(join(root, "no-such-repository")).href }), "threw: "],
  ])("T20: the job token reaches one git fetch by its environment and is seen nowhere else, in %s", (_name, shared, outcome) => {
    const { child, args, fetches, files } = runRecorded(goodRepo(), shared());
    expect(child.status, child.stderr).toBe(0);
    expect(child.stdout).toContain(outcome);
    // First that the token was there to leak: git's one fetch was handed it.
    expect(fetches, "git fetch runs").toHaveLength(1);
    const env = new Map(fetches[0].split("\n").filter(Boolean).map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));
    const pairs = Array.from({ length: Number(env.get("GIT_CONFIG_COUNT")) }, (_unused, n) => [env.get(`GIT_CONFIG_KEY_${n}`), env.get(`GIT_CONFIG_VALUE_${n}`)]);
    expect(pairs[0]).toEqual(["safe.directory", "/fake/project/dir"]);
    const header = pairs.find(([key]) => /^http\..+\.extraheader$/iu.test(key))?.[1] ?? "";
    const decoded = Buffer.from(/Basic (\S+)$/iu.exec(header)?.[1] ?? "", "base64").toString("utf8");
    expect(`${header} ${decoded}`.includes(JOB_TOKEN), "the extra header carries the job token").toBe(true);
    expect(pairs.find(([key]) => /^http\.(?:.+\.)?followredirects$/iu.test(key))?.[1]).toBe("false");
    expect(env.get("GIT_TERMINAL_PROMPT")).toBe("0");
    // And then that it leaked nowhere.
    expectNoToken(args, "a git argument");
    expectNoToken(child.stdout, "stdout or the message");
    expectNoToken(child.stderr, "stderr");
    expect(files, "files holding a token").toBe("");
  });

  it("T21: the shared script runs without either token in its environment", async () => {
    process.env.GITLAB_TOKEN = API_TOKEN;
    process.env.ORBIT_REUSE_TOKEN = REUSE_TOKEN;
    const verdict = await verdictOf(goodRepo(), ciRoute(agentInfra("#!/bin/sh\nenv | sed 's/^/release-record: /'\nexit 1\n")));
    expect(verdict.ok).toBe(false);
    expect(verdict.message, "the environment is in the message").toContain("PATH=");
    expectNoToken(verdict.message, "the script's environment");
    expect(verdict.message).not.toContain(REUSE_TOKEN);
  });

  describe("T22: leaves no temporary file and does not change the checkout", () => {
    const state = (dir) => ({
      remotes: git(dir, ["remote", "-v"]),
      refs: git(dir, ["for-each-ref"]),
      shallow: git(dir, ["rev-parse", "--is-shallow-repository"]),
      files: git(dir, ["status", "--porcelain", "--ignored"]),
      fetched: existsSync(join(dir, ".git", "FETCH_HEAD")),
    });

    it.each([
      ["success (T1)", {}, () => agentInfra(), (v) => expect(v.ok).toBe(true)],
      ["refusal (T2)", { record: false }, () => agentInfra(), (v) => expect(v.ok).toBe(false)],
      [
        "error (T10)",
        {},
        () => ({ ...agentInfra(), gitUrl: pathToFileURL(join(root, "no-such-repository")).href }),
        (v) => expect(String(v.threw), JSON.stringify(v)).toContain("ai/agent-infra"),
      ],
      [
        // The witness: the script really was under TMPDIR while it ran.
        "a script that says where it is",
        {},
        () => agentInfra('#!/bin/sh\necho "release-record: ran from $0"\nexit 1\n'),
        (v, temp) => expect(String(v.message)).toContain(`ran from ${temp}/`),
      ],
    ])("after %s", async (_name, change, shared, expectVerdict) => {
      const dir = goodRepo(change);
      const sharedCheck = ciRoute(shared());
      const temp = join(root, `tmp-${counter++}`);
      mkdirSync(temp);
      const before = state(dir);
      const savedTemp = process.env.TMPDIR;
      process.env.TMPDIR = temp;
      let verdict;
      try {
        verdict = await verdictOf(dir, sharedCheck).catch((error) => ({ threw: error.message }));
      } finally {
        process.env.TMPDIR = savedTemp;
      }
      expectVerdict(verdict, temp);
      expect(readdirSync(temp)).toEqual([]);
      expect(state(dir)).toEqual(before);
    });
  });
});

describe("containsTarget", () => {
  function repoWithTarget() {
    const dir = newRepo();
    write(dir, "a.txt", "a\n");
    const base = commit(dir, "base");
    git(dir, ["update-ref", "refs/remotes/origin/preview", base]);
    return { dir, base };
  }
  it("is true when the source contains the target", async () => {
    const { dir } = repoWithTarget();
    write(dir, "b.txt", "b\n");
    commit(dir, "work on dev");
    expect(await lookupsFor(dir).containsTarget()).toBe(true);
  });
  it("is true when the source is the target tip", async () => {
    const { dir } = repoWithTarget();
    expect(await lookupsFor(dir).containsTarget()).toBe(true);
  });
  it("is false when the target has commits the source lacks", async () => {
    const { dir, base } = repoWithTarget();
    git(dir, ["checkout", "-q", "-b", "other", base]);
    write(dir, "c.txt", "c\n");
    const ahead = commit(dir, "preview moved on");
    git(dir, ["update-ref", "refs/remotes/origin/preview", ahead]);
    git(dir, ["checkout", "-q", "dev"]);
    write(dir, "b.txt", "b\n");
    commit(dir, "work on dev");
    expect(await lookupsFor(dir).containsTarget()).toBe(false);
  });
  it("rejects when the target ref was never fetched", async () => {
    const dir = newRepo();
    write(dir, "a.txt", "a\n");
    commit(dir, "base");
    await expect(lookupsFor(dir).containsTarget()).rejects.toThrow();
  });
});

describe("previewContainsMain (#2186)", () => {
  // main and preview as the remote-tracking refs a checkout of the remote has.
  function repoWithMain() {
    const dir = newRepo();
    write(dir, "a.txt", "a\n");
    const base = commit(dir, "base");
    git(dir, ["update-ref", "refs/remotes/origin/main", base]);
    git(dir, ["update-ref", "refs/remotes/origin/preview", base]);
    return { dir, base };
  }
  it("is true when preview is ahead of main", async () => {
    const { dir } = repoWithMain();
    write(dir, "b.txt", "b\n");
    git(dir, ["update-ref", "refs/remotes/origin/preview", commit(dir, "preview moved on")]);
    expect(await lookupsFor(dir).previewContainsMain()).toBe(true);
  });
  it("is true when the two tips are the same commit", async () => {
    const { dir } = repoWithMain();
    expect(await lookupsFor(dir).previewContainsMain()).toBe(true);
  });
  it("is false when main has a commit preview lacks", async () => {
    const { dir, base } = repoWithMain();
    write(dir, "c.txt", "c\n");
    git(dir, ["update-ref", "refs/remotes/origin/main", commit(dir, "main moved on")]);
    git(dir, ["checkout", "-q", "-b", "other", base]);
    write(dir, "d.txt", "d\n");
    git(dir, ["update-ref", "refs/remotes/origin/preview", commit(dir, "preview moved on")]);
    expect(await lookupsFor(dir).previewContainsMain()).toBe(false);
  });
  it("does not read the local main or preview branches", async () => {
    const { dir, base } = repoWithMain();
    git(dir, ["checkout", "-q", "-b", "main", base]);
    write(dir, "c.txt", "c\n");
    commit(dir, "local main only");
    expect(await lookupsFor(dir).previewContainsMain()).toBe(true);
  });
  it("rejects naming main when the main ref was never fetched", async () => {
    const dir = newRepo();
    write(dir, "a.txt", "a\n");
    git(dir, ["update-ref", "refs/remotes/origin/preview", commit(dir, "base")]);
    await expect(lookupsFor(dir).previewContainsMain()).rejects.toThrow(/main/u);
  });
  it("rejects naming preview when the preview ref was never fetched", async () => {
    const dir = newRepo();
    write(dir, "a.txt", "a\n");
    git(dir, ["update-ref", "refs/remotes/origin/main", commit(dir, "base")]);
    await expect(lookupsFor(dir).previewContainsMain()).rejects.toThrow(/preview/u);
  });
});

describe("slowGates (GitLab API stubbed)", () => {
  // #2128: `fast` is the node chunks, so the fast gates are FAST_GATES (fast_coverage alone since step 3).
  const GREEN = ["screens_chromium", "smoke 1/2", "smoke 2/2", ...FAST_GATES].map((job) => ({ name: job, status: "success" }));
  const FAST_ONLY = FAST_GATES.map((job) => ({ name: job, status: "success" }));
  const asJobs = (list) => list.map(({ name, status }) => ({ id: expect.any(Number), job: name, status }));
  const urlOf = (id) => `https://gitlab.example.test/p/${id}`;
  // eslint-disable-next-line no-restricted-syntax -- makes data: a timestamp this far in the past, not a measurement of time passing
  const hoursAgo = (hours) => new Date(Date.now() - hours * 3_600_000).toISOString();

  // pipelines: [{ id, sha, ref, created_at?, jobs }]; mergeRequests: { iid: targetBranch }.
  // The compare call is answered truthfully, from git, in the first of `repos`
  // that holds both commits (#1953: the stub never says "same tree" by fiat).
  function stubGitlab({ repos = [], pipelines, mrPipelines = [], mergeRequests = {}, status = 200, traces = {} }) {
    const requested = [];
    const diffBetween = (from, to) => {
      for (const dir of repos) {
        const result = spawnSync("git", ["diff", "--no-renames", "--name-only", from, to], {
          cwd: dir,
          encoding: "utf8",
          env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" },
        });
        if (result.status === 0) return result.stdout.split("\n").filter(Boolean);
      }
      return null;
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input) => {
        const url = new URL(String(input));
        const path = url.pathname.replace(/^.*\/projects\/1/u, "");
        requested.push(`${path}${url.search}`);
        const reply = (body) => ({ ok: status === 200, status, json: async () => body });
        // GitLab pages a list (#2122): per_page items from `page`, 20 by default.
        const strip = (list) => {
          const size = Number(url.searchParams.get("per_page") ?? 20);
          const page = Number(url.searchParams.get("page") ?? 1);
          return list
            .slice((page - 1) * size, page * size)
            .map(({ id, sha, ref, created_at }) => ({ id, sha, ref, created_at: created_at ?? hoursAgo(1), web_url: urlOf(id) }));
        };
        if (path === "/pipelines" && url.searchParams.get("ref") === "dev") return reply(strip(pipelines));
        if (path === "/pipelines" && url.searchParams.get("source") === "merge_request_event") return reply(strip(mrPipelines));
        const mr = /^\/merge_requests\/(\d+)$/u.exec(path);
        if (mr) return reply({ target_branch: mergeRequests[mr[1]] });
        if (path === "/repository/compare") {
          const paths = diffBetween(url.searchParams.get("from"), url.searchParams.get("to"));
          if (paths === null) return { ok: false, status: 404, json: async () => ({ message: "404 Commit Not Found" }) };
          return reply({ diffs: paths.map((p) => ({ old_path: p, new_path: p, diff: "" })) });
        }
        const jobs = /^\/pipelines\/(\d+)\/jobs$/u.exec(path);
        if (jobs) {
          const found = [...pipelines, ...mrPipelines].find((p) => String(p.id) === jobs[1]);
          const listed = (found?.jobs ?? []).map((job, index) => ({ id: Number(jobs[1]) * 100 + index, ...job }));
          return reply(url.searchParams.get("page") === "1" ? listed : []);
        }
        // A gate job's log (#2124): these stubs' jobs never skipped themselves.
        const trace = /^\/jobs\/(\d+)\/trace$/u.exec(path);
        if (trace) return { ok: true, status: 200, text: async () => traces[trace[1]] ?? "Running with the runner\nall good\n" };
        return { ok: false, status: 404, json: async () => ({}) };
      }),
    );
    return requested;
  }

  function repoForGates() {
    process.env.CI_API_V4_URL = "https://gitlab.example.test/api/v4";
    process.env.CI_PROJECT_ID = "1";
    process.env.GITLAB_TOKEN = "fake-placeholder-value";
    const dir = newRepo();
    write(dir, "a.txt", "a\n");
    commit(dir, "base");
    return dir;
  }

  const head = (dir) => git(dir, ["rev-parse", "HEAD"]);
  const pipelineOf = (id, sha) => ({ id, url: urlOf(id), sha });

  describe("same tree (unchanged behaviour, new shape)", () => {
    it("settles both kinds from the newest dev pipeline whose commit has the same tree", async () => {
      const dir = repoForGates();
      const c1 = head(dir);
      write(dir, "a.txt", "b\n");
      const c2 = commit(dir, "change");
      write(dir, "a.txt", "a\n");
      commit(dir, "change back");
      stubGitlab({
        repos: [dir],
        pipelines: [
          { id: 30, sha: c2, ref: "dev", jobs: GREEN.map((j) => ({ ...j, status: "failed" })) },
          { id: 20, sha: c1, ref: "dev", jobs: GREEN },
          { id: 10, sha: c1, ref: "dev", jobs: GREEN.map((j) => ({ ...j, status: "failed" })) },
        ],
      });
      const gates = await lookupsFor(dir).slowGates();
      expect(gates.browser.pipeline).toEqual(pipelineOf(20, c1));
      expect(gates.browser.match).toBe("exact");
      expect(gates.browser.unreachable).toEqual([]);
      expect(gates.browser.jobs).toEqual(expect.arrayContaining(asJobs(GREEN.slice(0, 2))));
      expect(gates.fast.pipeline).toEqual(pipelineOf(20, c1));
      expect(gates.fast.jobs).toEqual(expect.arrayContaining(asJobs(GREEN.slice(2))));
    });
    it("settles nothing when no pipeline has the same tree and the change reaches, naming the rejected one", async () => {
      const dir = repoForGates();
      const c1 = head(dir);
      write(dir, "a.txt", "b\n");
      commit(dir, "change");
      const requested = stubGitlab({ repos: [dir], pipelines: [{ id: 30, sha: c1, ref: "dev", jobs: GREEN }] });
      expect(await lookupsFor(dir).slowGates()).toEqual({
        browser: null,
        fast: null,
        rejected: { pipeline: pipelineOf(30, c1), reaching: "a.txt" },
        unread: null,
      });
      expect(requested.some((r) => r.startsWith("/pipelines/30/jobs"))).toBe(false);
    });
    it("looks further back when the same-tree pipeline never ran the slow gates", async () => {
      const dir = repoForGates();
      const sha = head(dir);
      stubGitlab({
        repos: [dir],
        pipelines: [
          { id: 30, sha, ref: "dev", jobs: [{ name: "lint", status: "success" }] },
          { id: 20, sha, ref: "dev", jobs: GREEN },
        ],
      });
      const gates = await lookupsFor(dir).slowGates();
      expect(gates.browser.pipeline.id).toBe(20);
      expect(gates.fast.pipeline.id).toBe(20);
    });
    it("takes the browser gates from a same-tree pipeline from before fast_coverage existed, and the fast gates from an older one (#1933)", async () => {
      const dir = repoForGates();
      const sha = head(dir);
      const older = GREEN.filter((j) => j.name !== "fast_coverage");
      stubGitlab({
        repos: [dir],
        pipelines: [
          { id: 30, sha, ref: "dev", jobs: older },
          { id: 20, sha, ref: "dev", jobs: GREEN },
        ],
      });
      const gates = await lookupsFor(dir).slowGates();
      expect(gates.browser.pipeline).toEqual(pipelineOf(30, sha));
      expect(gates.browser.match).toBe("exact");
      expect(gates.fast.pipeline).toEqual(pipelineOf(20, sha));
    });
    it("reports a failed job as failed", async () => {
      const dir = repoForGates();
      const sha = head(dir);
      stubGitlab({
        repos: [dir],
        pipelines: [
          { id: 20, sha, ref: "dev", jobs: [{ name: "screens_chromium", status: "failed" }, { name: "smoke 1/2", status: "success" }, { name: "smoke 2/2", status: "success" }, ...FAST_GATES.map((job) => ({ name: job, status: "success" }))] },
        ],
      });
      const gates = await lookupsFor(dir).slowGates();
      expect(gates.browser.pipeline.id).toBe(20);
      expect(gates.browser.jobs.find((g) => g.job === "screens_chromium").status).toBe("failed");
    });
    it("accepts a same-tree pipeline however old it is", async () => {
      const dir = repoForGates();
      const sha = head(dir);
      stubGitlab({ repos: [dir], pipelines: [{ id: 20, sha, ref: "dev", created_at: hoursAgo(24 * 30), jobs: GREEN }] });
      const gates = await lookupsFor(dir).slowGates();
      expect(gates.browser.pipeline).toEqual(pipelineOf(20, sha));
      expect(gates.fast.pipeline).toEqual(pipelineOf(20, sha));
    });
    it("skips a merge request pipeline whose target is not dev", async () => {
      const dir = repoForGates();
      const sha = head(dir);
      stubGitlab({
        repos: [dir],
        pipelines: [],
        mrPipelines: [{ id: 40, sha, ref: "refs/merge-requests/7/head", jobs: GREEN }],
        mergeRequests: { 7: "preview" },
      });
      const gates = await lookupsFor(dir).slowGates();
      expect(gates.browser).toBeNull();
      expect(gates.fast).toBeNull();
    });
    it("reads a same-tree merge request pipeline whose target is dev", async () => {
      const dir = repoForGates();
      const sha = head(dir);
      stubGitlab({
        repos: [dir],
        pipelines: [],
        mrPipelines: [{ id: 40, sha, ref: "refs/merge-requests/7/head", jobs: GREEN }],
        mergeRequests: { 7: "dev" },
      });
      const gates = await lookupsFor(dir).slowGates();
      expect(gates.browser.pipeline).toEqual(pipelineOf(40, sha));
      expect(gates.browser.match).toBe("exact");
      expect(gates.fast.pipeline).toEqual(pipelineOf(40, sha));
    });
    it("rejects when the API refuses, without putting the credential in the error", async () => {
      const dir = repoForGates();
      stubGitlab({ repos: [dir], pipelines: [], status: 401 });
      const error = await lookupsFor(dir).slowGates().then(() => null, (e) => e);
      expect(error).toBeInstanceOf(Error);
      expect(error.message).not.toContain("fake-placeholder-value");
    });
    it("rejects when there is no credential to read pipelines with", async () => {
      const dir = repoForGates();
      delete process.env.GITLAB_TOKEN;
      stubGitlab({ repos: [dir], pipelines: [] });
      await expect(lookupsFor(dir).slowGates()).rejects.toThrow();
    });
  });

  describe("an earlier browser run, when the change cannot reach the browsers (#1953)", () => {
    // A dev history: c1 is the earlier run's commit, the source adds `paths` on top.
    function earlierRun(paths) {
      const dir = repoForGates();
      const c1 = head(dir);
      for (const [path, content] of Object.entries(paths)) write(dir, path, content);
      const source = commit(dir, "change");
      return { dir, c1, source };
    }

    it("accepts a dev pipeline on an ancestor differing only in docs/x.md for the browser gates, not the fast gates", async () => {
      const { dir, c1 } = earlierRun({ "docs/x.md": "# x\n" });
      stubGitlab({ repos: [dir], pipelines: [{ id: 30, sha: c1, ref: "dev", jobs: GREEN }] });
      const gates = await lookupsFor(dir).slowGates();
      expect(gates.browser.pipeline).toEqual(pipelineOf(30, c1));
      expect(gates.browser.match).toBe("relaxed");
      expect(gates.browser.unreachable).toEqual(["docs/x.md"]);
      expect(gates.browser.jobs).toEqual(expect.arrayContaining(asJobs(GREEN.slice(0, 2))));
      expect(gates.fast).toBeNull();
    });

    it("passes over a relaxed-match pipeline whose browser gates skipped, and an older real run decides (#2124)", async () => {
      const dir = repoForGates();
      const c0 = head(dir);
      write(dir, "docs/y.md", "# y\n");
      const c1 = commit(dir, "docs");
      write(dir, "docs/x.md", "# x\n");
      commit(dir, "more docs");
      // GREEN jobs get ids pipeline*100 + index: screens_chromium 0, smoke 1/2 1, smoke 2/2 2.
      const skipped = "skipped: dev has not moved since the last nightly browser run (#1412)\n";
      const requested = stubGitlab({
        repos: [dir],
        pipelines: [
          { id: 40, sha: c1, ref: "dev", jobs: GREEN },
          { id: 30, sha: c0, ref: "dev", jobs: GREEN },
        ],
        traces: { 4000: skipped, 4001: skipped },
      });
      const gates = await lookupsFor(dir).slowGates();
      expect(requested).toContain("/jobs/4000/trace");
      expect(gates.browser.pipeline).toEqual(pipelineOf(30, c0));
      expect(gates.browser.match).toBe("relaxed");
    });

    it("takes the fast gates from the same-tree pipeline and the browser gates from the earlier one", async () => {
      const { dir, c1, source } = earlierRun({ "docs/x.md": "# x\n" });
      stubGitlab({
        repos: [dir],
        pipelines: [
          { id: 40, sha: source, ref: "dev", jobs: FAST_ONLY },
          { id: 30, sha: c1, ref: "dev", jobs: GREEN },
        ],
      });
      const gates = await lookupsFor(dir).slowGates();
      expect(gates.browser.pipeline).toEqual(pipelineOf(30, c1));
      expect(gates.browser.match).toBe("relaxed");
      expect(gates.fast.pipeline).toEqual(pipelineOf(40, source));
      expect(gates.fast.jobs).toEqual(expect.arrayContaining(asJobs(FAST_ONLY)));
    });

    it("skips a dev pipeline whose diff has a reaching path, names it as rejected with its first reaching path, and reads none of its jobs", async () => {
      const { dir, c1 } = earlierRun({ "docs/a.md": "# a\n", "web/x.js": "export const x = 1;\n" });
      const requested = stubGitlab({ repos: [dir], pipelines: [{ id: 30, sha: c1, ref: "dev", jobs: GREEN }] });
      const gates = await lookupsFor(dir).slowGates();
      expect(gates.browser).toBeNull();
      expect(gates.rejected).toEqual({ pipeline: pipelineOf(30, c1), reaching: "web/x.js" });
      expect(requested.some((r) => r.startsWith("/pipelines/30/jobs"))).toBe(false);
    });

    it("lets the newest qualifying pipeline decide even when it is red", async () => {
      const { dir, c1 } = earlierRun({ "docs/x.md": "# x\n" });
      const red = GREEN.map((j) => (j.name === "smoke 1/2" ? { ...j, status: "failed" } : j));
      stubGitlab({
        repos: [dir],
        pipelines: [
          { id: 31, sha: c1, ref: "dev", jobs: red },
          { id: 30, sha: c1, ref: "dev", jobs: GREEN },
        ],
      });
      const gates = await lookupsFor(dir).slowGates();
      expect(gates.browser.pipeline.id).toBe(31);
      expect(gates.browser.jobs.find((j) => j.job === "smoke 1/2").status).toBe("failed");
    });

    // #2122 (spec test 18): a merge-request pipeline into dev counts for the
    // relaxed match only when its commit is an ancestor of the source. This
    // one sits on a side branch that never reached the source.
    it("never accepts a merge request pipeline whose tree differs and whose commit is not an ancestor of the source", async () => {
      const dir = repoForGates();
      git(dir, ["checkout", "-q", "-b", "side"]);
      write(dir, "docs/side.md", "# side\n");
      const side = commit(dir, "side");
      git(dir, ["checkout", "-q", "dev"]);
      write(dir, "docs/x.md", "# x\n");
      commit(dir, "change");
      const requested = stubGitlab({
        repos: [dir],
        pipelines: [],
        mrPipelines: [{ id: 40, sha: side, ref: "refs/merge-requests/7/head", jobs: GREEN }],
        mergeRequests: { 7: "dev" },
      });
      expect(await lookupsFor(dir).slowGates()).toEqual({ browser: null, fast: null, rejected: null, unread: null });
      expect(requested.some((r) => r.startsWith("/pipelines/40/jobs"))).toBe(false);
    });

    // A commit GitLab knows and this checkout does not: made in a clone, never fetched back.
    function withAbsentCommit(dir, source, file = "docs/y.md") {
      const elsewhere = join(root, `elsewhere-${counter++}`);
      git(root, ["clone", "-q", dir, elsewhere]);
      git(elsewhere, ["config", "user.name", "Ada Agent"]);
      git(elsewhere, ["config", "user.email", "ada@example.test"]);
      git(elsewhere, ["config", "commit.gpgsign", "false"]);
      write(elsewhere, file, "# y\n");
      const absent = commit(elsewhere, "not fetched");
      expect(spawnSync("git", ["cat-file", "-e", `${absent}^{commit}`], { cwd: dir }).status).not.toBe(0);
      expect(git(elsewhere, ["diff", "--name-only", absent, source])).toBe(file);
      return { elsewhere, absent };
    }

    it("stops at a newer candidate whose commit is not in the checkout: no browser evidence from an older run, which is never read, and says so on stderr", async () => {
      const { dir, c1, source } = earlierRun({ "docs/x.md": "# x\n" });
      const { elsewhere, absent } = withAbsentCommit(dir, source);
      const requested = stubGitlab({
        repos: [dir, elsewhere],
        pipelines: [
          { id: 31, sha: absent, ref: "dev", jobs: GREEN },
          { id: 30, sha: c1, ref: "dev", jobs: GREEN },
        ],
      });
      const written = [];
      vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
        written.push(String(chunk));
        return true;
      });
      let gates;
      try {
        gates = await lookupsFor(dir).slowGates();
      } finally {
        vi.restoreAllMocks();
      }
      expect(gates.browser).toBeNull();
      expect(gates.unread).toEqual({ pipeline: pipelineOf(31, absent) });
      expect(gates.rejected).toBeNull();
      expect(requested.some((r) => r.startsWith("/pipelines/30/jobs"))).toBe(false);
      expect(requested.some((r) => r.startsWith("/pipelines/31/jobs"))).toBe(false);
      const line = written.find((w) => w.includes("stopped at pipeline 31 for the browser gates"));
      expect(line, written.join("")).toBeDefined();
      expect(line).toContain(absent);
      expect(line).toContain("is not in this checkout");
      expect(written.join("")).not.toContain("skipped pipeline");
    });

    it("an unread newer run also blocks an older run with exactly the source tree for the browser gates; the fast gates still come from the older run", async () => {
      const { dir, source } = earlierRun({ "docs/x.md": "# x\n" });
      const { elsewhere, absent } = withAbsentCommit(dir, source);
      stubGitlab({
        repos: [dir, elsewhere],
        pipelines: [
          { id: 31, sha: absent, ref: "dev", jobs: GREEN },
          { id: 30, sha: source, ref: "dev", jobs: GREEN },
        ],
      });
      const gates = await lookupsFor(dir).slowGates();
      expect(gates.browser).toBeNull();
      expect(gates.unread).toEqual({ pipeline: pipelineOf(31, absent) });
      expect(gates.fast.pipeline).toEqual(pipelineOf(30, source));
      expect(gates.fast.jobs).toEqual(expect.arrayContaining(asJobs(GREEN.slice(2))));
    });

    it("records only the first unread candidate", async () => {
      const { dir, source } = earlierRun({ "docs/x.md": "# x\n" });
      const { elsewhere, absent } = withAbsentCommit(dir, source);
      const second = git(elsewhere, ["commit-tree", "-m", "second", "HEAD^{tree}", "-p", absent]);
      stubGitlab({
        repos: [dir, elsewhere],
        pipelines: [
          { id: 32, sha: absent, ref: "dev", jobs: GREEN },
          { id: 31, sha: second, ref: "dev", jobs: GREEN },
        ],
      });
      const gates = await lookupsFor(dir).slowGates();
      expect(gates.unread).toEqual({ pipeline: pipelineOf(32, absent) });
    });

    it("ignores a missing-commit run older than the run that settled the browser gates", async () => {
      const { dir, c1, source } = earlierRun({ "docs/x.md": "# x\n" });
      const { elsewhere, absent } = withAbsentCommit(dir, source);
      stubGitlab({
        repos: [dir, elsewhere],
        pipelines: [
          { id: 31, sha: c1, ref: "dev", jobs: GREEN },
          { id: 30, sha: absent, ref: "dev", jobs: GREEN },
        ],
      });
      const gates = await lookupsFor(dir).slowGates();
      expect(gates.browser.pipeline).toEqual(pipelineOf(31, c1));
      expect(gates.unread).toBeNull();
    });

    it("ignores a missing-commit run older than a same-tree run that settled the browser gates", async () => {
      const { dir, source } = earlierRun({ "docs/x.md": "# x\n" });
      const { elsewhere, absent } = withAbsentCommit(dir, source);
      stubGitlab({
        repos: [dir, elsewhere],
        pipelines: [
          { id: 31, sha: source, ref: "dev", jobs: GREEN },
          { id: 30, sha: absent, ref: "dev", jobs: GREEN },
        ],
      });
      const gates = await lookupsFor(dir).slowGates();
      expect(gates.browser.match).toBe("exact");
      expect(gates.unread).toBeNull();
    });

    describe("a missing-commit run that never reaches the commit test is passed over, and an older qualifying run is accepted", () => {
      const cases = {
        "a merge-request pipeline": ({ absent, c1 }) => ({
          pipelines: [{ id: 30, sha: c1, ref: "dev", jobs: GREEN }],
          mrPipelines: [{ id: 33, sha: absent, ref: "refs/merge-requests/7/head", jobs: GREEN }],
          mergeRequests: { 7: "dev" },
        }),
        "a pipeline on another ref": ({ absent, c1 }) => ({
          pipelines: [
            { id: 33, sha: absent, ref: "feature/x", jobs: GREEN },
            { id: 30, sha: c1, ref: "dev", jobs: GREEN },
          ],
        }),
        "a pipeline older than the window": ({ absent, c1 }) => ({
          pipelines: [
            { id: 33, sha: absent, ref: "dev", created_at: hoursAgo(24 * 8), jobs: GREEN },
            { id: 30, sha: c1, ref: "dev", jobs: GREEN },
          ],
        }),
      };
      for (const [name, build] of Object.entries(cases)) {
        it(name, async () => {
          const { dir, c1, source } = earlierRun({ "docs/x.md": "# x\n" });
          const { elsewhere, absent } = withAbsentCommit(dir, source);
          stubGitlab({ repos: [dir, elsewhere], ...build({ absent, c1 }) });
          const gates = await lookupsFor(dir).slowGates();
          expect(gates.unread).toBeNull();
          expect(gates.browser.pipeline).toEqual(pipelineOf(30, c1));
          expect(gates.browser.match).toBe("relaxed");
        });
      }
    });

    it("treats a sha that is not a commit id as missing, even when git could resolve it", async () => {
      const { dir } = earlierRun({ "docs/x.md": "# x\n" });
      // "dev~1" is the earlier commit, which git resolves; it is not a commit id.
      stubGitlab({
        repos: [dir],
        pipelines: [
          { id: 31, sha: "dev~1", ref: "dev", jobs: GREEN },
          { id: 30, sha: git(dir, ["rev-parse", "dev~1"]), ref: "dev", jobs: GREEN },
        ],
      });
      const gates = await lookupsFor(dir).slowGates();
      expect(gates.browser).toBeNull();
      expect(gates.unread).toEqual({ pipeline: pipelineOf(31, "dev~1") });
    });

    it("never runs git fetch (or any git call that writes the checkout) while stopping at an unread run", async () => {
      const { dir, c1, source } = earlierRun({ "docs/x.md": "# x\n" });
      const { elsewhere, absent } = withAbsentCommit(dir, source);
      stubGitlab({
        repos: [dir, elsewhere],
        pipelines: [
          { id: 31, sha: absent, ref: "dev", jobs: GREEN },
          { id: 30, sha: c1, ref: "dev", jobs: GREEN },
        ],
      });
      // A recording git in front of the real one on PATH.
      const realGit = spawnSync("which", ["git"], { encoding: "utf8" }).stdout.trim();
      const bin = join(root, `bin-${counter++}`);
      const log = join(bin, "calls.log");
      mkdirSync(bin, { recursive: true });
      writeFileSync(join(bin, "git"), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\nexec '${realGit}' "$@"\n`, { mode: 0o755 });
      const savedPath = process.env.PATH;
      process.env.PATH = `${bin}:${savedPath}`;
      let gates;
      try {
        gates = await lookupsFor(dir).slowGates();
      } finally {
        process.env.PATH = savedPath;
      }
      expect(gates.unread).toEqual({ pipeline: pipelineOf(31, absent) });
      const calls = readFileSync(log, "utf8").split("\n").filter(Boolean);
      expect(calls.length).toBeGreaterThan(0);
      expect(calls.filter((c) => /(^|\s)(fetch|pull|remote update)(\s|$)/u.test(c))).toEqual([]);
    });

    it("skips a candidate created more than 7 days ago", async () => {
      const { dir, c1 } = earlierRun({ "docs/x.md": "# x\n" });
      stubGitlab({ repos: [dir], pipelines: [{ id: 30, sha: c1, ref: "dev", created_at: hoursAgo(24 * 8), jobs: GREEN }] });
      expect(await lookupsFor(dir).slowGates()).toEqual({ browser: null, fast: null, rejected: null, unread: null });
    });

    describe("docker-compose.yml, per service", () => {
      const COMPOSE = [
        "name: orbit",
        "",
        "services:",
        "  orbit-app:",
        '    image: "${ORBIT_IMAGE}"',
        "  orbit-ollama:",
        "    image: ollama/ollama:0.40.18",
        '    profiles: ["ai"]',
        "",
        "volumes:",
        "  orbit-ollama-data:",
        "",
      ].join("\n");
      const OVERLAY = "services:\n  orbit-app:\n    cpus: \"0.6\"\n";
      function composeRun(next, { omit = [] } = {}) {
        const dir = repoForGates();
        write(dir, "docker-compose.yml", COMPOSE);
        for (const path of ["docker-compose.mail.yml", "compose/docker-compose.acceptance.yml", "compose/docker-compose.ci-cap.yml", "compose/docker-compose.local-only.yml"]) {
          if (!omit.includes(path)) write(dir, path, OVERLAY);
        }
        const c1 = commit(dir, "compose");
        write(dir, "docker-compose.yml", next);
        const source = commit(dir, "compose change");
        return { dir, c1, source };
      }

      it("accepts an earlier run when only a service no CI stack starts changed, naming it", async () => {
        const { dir, c1 } = composeRun(COMPOSE.replace("ollama/ollama:0.40.18", "ollama/ollama:0.40.19"));
        stubGitlab({ repos: [dir], pipelines: [{ id: 30, sha: c1, ref: "dev", jobs: GREEN }] });
        const gates = await lookupsFor(dir).slowGates();
        expect(gates.browser.pipeline).toEqual(pipelineOf(30, c1));
        expect(gates.browser.unreachable).toEqual(["docker-compose.yml [orbit-ollama]"]);
      });

      it("still accepts an earlier run when a CI compose file exists at neither tree (it adds no text)", async () => {
        const { dir, c1, source } = composeRun(COMPOSE.replace("ollama/ollama:0.40.18", "ollama/ollama:0.40.19"), {
          omit: ["compose/docker-compose.ci-cap.yml"],
        });
        for (const sha of [c1, source]) {
          expect(spawnSync("git", ["cat-file", "-e", `${sha}:compose/docker-compose.ci-cap.yml`], { cwd: dir }).status).not.toBe(0);
        }
        stubGitlab({ repos: [dir], pipelines: [{ id: 30, sha: c1, ref: "dev", jobs: GREEN }] });
        const gates = await lookupsFor(dir).slowGates();
        expect(gates.browser.pipeline).toEqual(pipelineOf(30, c1));
        expect(gates.browser.match).toBe("relaxed");
        expect(gates.browser.unreachable).toEqual(["docker-compose.yml [orbit-ollama]"]);
      });

      it("rejects an earlier run when orbit-app changed, saying why", async () => {
        const { dir, c1 } = composeRun(COMPOSE.replace('    image: "${ORBIT_IMAGE}"', '    image: "${ORBIT_IMAGE}"\n    mem_limit: 2g'));
        stubGitlab({ repos: [dir], pipelines: [{ id: 30, sha: c1, ref: "dev", jobs: GREEN }] });
        const gates = await lookupsFor(dir).slowGates();
        expect(gates.browser).toBeNull();
        expect(gates.rejected.pipeline).toEqual(pipelineOf(30, c1));
        expect(gates.rejected.reaching).toMatch(/^docker-compose\.yml \(.+\)$/u);
      });
    });
  });

  // #2122: the release landing (a merge request into dev with a `Cut: release`
  // line) runs smoke and screens_chromium on its own tree, so its pipeline is
  // evidence. Exact matches already took merge-request pipelines; the relaxed
  // match (ADR-0050, amended by ADR-0051) now takes one whose commit is an
  // ancestor of the source, and both lists are read back over the whole window.
  describe("a landing's merge-request pipeline as browser evidence (#2122)", () => {
    const MR = (id) => `refs/merge-requests/${id}/head`;
    // dev at c1, the source adds `paths` on top; the landing ran on c1 or on the source.
    function landingRepo(paths = { "docs/x.md": "# x\n" }) {
      const dir = repoForGates();
      const c1 = head(dir);
      for (const [path, content] of Object.entries(paths)) write(dir, path, content);
      const source = commit(dir, "change");
      return { dir, c1, source };
    }
    const landing = (id, sha, jobs = GREEN, extra = {}) => ({ id, sha, ref: MR(7), jobs, ...extra });
    const none = { browser: null, fast: null, rejected: null, unread: null };

    // Spec test 13: already true today, held here so the build cannot lose it.
    it("settles the browser and fast gates as exact from a landing pipeline with the source's tree", async () => {
      const { dir, source } = landingRepo();
      stubGitlab({ repos: [dir], pipelines: [], mrPipelines: [landing(40, source)], mergeRequests: { 7: "dev" } });
      const gates = await lookupsFor(dir).slowGates();
      expect(gates.browser.pipeline).toEqual(pipelineOf(40, source));
      expect(gates.browser.match).toBe("exact");
      expect(gates.fast.pipeline).toEqual(pipelineOf(40, source));
    });

    // Spec test 14, likewise already true.
    it("takes a landing pipeline run on the branch head when the source is the merge commit with the same tree", async () => {
      const dir = repoForGates();
      git(dir, ["checkout", "-q", "-b", "feature"]);
      write(dir, "docs/x.md", "# x\n");
      const featureHead = commit(dir, "feature");
      git(dir, ["checkout", "-q", "dev"]);
      git(dir, ["merge", "-q", "--no-ff", "-m", "Merge feature", "feature"]);
      const merge = head(dir);
      expect(merge).not.toBe(featureHead);
      expect(git(dir, ["rev-parse", `${merge}^{tree}`])).toBe(git(dir, ["rev-parse", `${featureHead}^{tree}`]));
      stubGitlab({ repos: [dir], pipelines: [], mrPipelines: [landing(40, featureHead)], mergeRequests: { 7: "dev" } });
      const gates = await lookupsFor(dir).slowGates();
      expect(gates.browser.pipeline).toEqual(pipelineOf(40, featureHead));
      expect(gates.browser.match).toBe("exact");
    });

    // Spec test 15, likewise already true.
    it("passes over a same-tree landing pipeline that ran no browser job, and an older run decides", async () => {
      const { dir, c1, source } = landingRepo();
      stubGitlab({
        repos: [dir],
        pipelines: [{ id: 30, sha: c1, ref: "dev", jobs: GREEN }],
        mrPipelines: [landing(40, source, FAST_ONLY)],
        mergeRequests: { 7: "dev" },
      });
      const gates = await lookupsFor(dir).slowGates();
      expect(gates.browser.pipeline).toEqual(pipelineOf(30, c1));
      expect(gates.browser.match).toBe("relaxed");
      expect(gates.fast.pipeline).toEqual(pipelineOf(40, source));
    });

    // Spec test 16.
    it("settles the browser gates as relaxed from a landing pipeline on an ancestor differing only in docs, naming the paths", async () => {
      const { dir, c1 } = landingRepo({ "docs/x.md": "# x\n" });
      stubGitlab({ repos: [dir], pipelines: [], mrPipelines: [landing(40, c1)], mergeRequests: { 7: "dev" } });
      const gates = await lookupsFor(dir).slowGates();
      expect(gates.browser?.pipeline).toEqual(pipelineOf(40, c1));
      expect(gates.browser?.match).toBe("relaxed");
      expect(gates.browser?.unreachable).toEqual(["docs/x.md"]);
      expect(gates.fast).toBeNull();
    });

    // Spec test 17.
    it.each([
      ["web/x.js", { "web/x.js": "export const x = 1;\n" }],
      [".gitlab-ci.yml", { ".gitlab-ci.yml": "# changed\n" }],
    ])("records an ancestor landing pipeline as rejected, and reads none of its jobs, when the diff holds %s", async (reaching, paths) => {
      const { dir, c1 } = landingRepo({ "docs/a.md": "# a\n", ...paths });
      const requested = stubGitlab({ repos: [dir], pipelines: [], mrPipelines: [landing(40, c1)], mergeRequests: { 7: "dev" } });
      const gates = await lookupsFor(dir).slowGates();
      expect(gates.browser).toBeNull();
      expect(gates.rejected).toEqual({ pipeline: pipelineOf(40, c1), reaching });
      expect(requested.some((r) => r.startsWith("/pipelines/40/jobs"))).toBe(false);
    });

    // Spec test 18 is the rewritten "never accepts a merge request pipeline whose tree differs" above.

    // Spec test 19.
    it.each([
      ["a branch of the same tree", ({ source }) => source],
      ["an ancestor differing only in docs", ({ c1 }) => c1],
    ])("ignores a landing pipeline whose merge request targets another branch, for %s", async (_name, pick) => {
      const { dir, c1, source } = landingRepo();
      const requested = stubGitlab({ repos: [dir], pipelines: [], mrPipelines: [landing(40, pick({ c1, source }))], mergeRequests: { 7: "batch-a" } });
      expect(await lookupsFor(dir).slowGates()).toEqual(none);
      expect(requested.some((r) => r.startsWith("/pipelines/40/jobs"))).toBe(false);
    });

    // Spec test 20.
    it("lets a red landing pipeline newer than a green nightly decide, red", async () => {
      const { dir, c1 } = landingRepo();
      const red = GREEN.map((j) => (j.name === "smoke 1/2" ? { ...j, status: "failed" } : j));
      stubGitlab({
        repos: [dir],
        pipelines: [{ id: 30, sha: c1, ref: "dev", jobs: GREEN }],
        mrPipelines: [landing(40, c1, red)],
        mergeRequests: { 7: "dev" },
      });
      const gates = await lookupsFor(dir).slowGates();
      expect(gates.browser?.pipeline.id).toBe(40);
      expect(gates.browser?.jobs.find((j) => j.job === "smoke 1/2").status).toBe("failed");
    });

    it("lets a green landing pipeline newer than a red nightly decide, green", async () => {
      const { dir, c1 } = landingRepo();
      const red = GREEN.map((j) => (j.name === "smoke 1/2" ? { ...j, status: "failed" } : j));
      stubGitlab({
        repos: [dir],
        pipelines: [{ id: 30, sha: c1, ref: "dev", jobs: red }],
        mrPipelines: [landing(40, c1)],
        mergeRequests: { 7: "dev" },
      });
      const gates = await lookupsFor(dir).slowGates();
      expect(gates.browser?.pipeline.id).toBe(40);
      expect(gates.browser?.jobs.find((j) => j.job === "smoke 1/2").status).toBe("success");
    });

    // Spec test 21: a landing pipeline whose commit is absent from the checkout is
    // no ancestor the checkout can show, so it is passed over silently; the
    // existing "a merge-request pipeline" case above holds the same expectation.
    it("passes over an ancestor-test failure silently: no unread, no rejected, for a landing whose commit is absent", async () => {
      const dir = repoForGates();
      const c1 = head(dir);
      write(dir, "docs/x.md", "# x\n");
      const source = commit(dir, "change");
      const elsewhere = join(root, `elsewhere-${counter++}`);
      git(root, ["clone", "-q", dir, elsewhere]);
      git(elsewhere, ["config", "user.name", "Ada Agent"]);
      git(elsewhere, ["config", "user.email", "ada@example.test"]);
      git(elsewhere, ["config", "commit.gpgsign", "false"]);
      write(elsewhere, "docs/y.md", "# y\n");
      const absent = commit(elsewhere, "not fetched");
      stubGitlab({
        repos: [dir, elsewhere],
        pipelines: [{ id: 30, sha: c1, ref: "dev", jobs: GREEN }],
        mrPipelines: [landing(40, absent)],
        mergeRequests: { 7: "dev" },
      });
      const gates = await lookupsFor(dir).slowGates();
      expect(gates.unread).toBeNull();
      expect(gates.rejected).toBeNull();
      expect(gates.browser.pipeline).toEqual(pipelineOf(30, c1));
      expect(source).not.toBe(absent);
    });

    // Spec test 22.
    it("does not take a landing pipeline older than the window for the relaxed match, and does take one inside it", async () => {
      const { dir, c1 } = landingRepo();
      stubGitlab({ repos: [dir], pipelines: [], mrPipelines: [landing(40, c1, GREEN, { created_at: hoursAgo(24 * 8) })], mergeRequests: { 7: "dev" } });
      expect(await lookupsFor(dir).slowGates()).toEqual(none);
      stubGitlab({ repos: [dir], pipelines: [], mrPipelines: [landing(40, c1, GREEN, { created_at: hoursAgo(24 * 6) })], mergeRequests: { 7: "dev" } });
      expect((await lookupsFor(dir).slowGates()).browser?.pipeline.id).toBe(40);
    });

    // Spec test 23.
    describe("reads each list back over the whole window", () => {
      // Landings of other merge requests (into batch-a) that settle nothing, newest first.
      const fillers = (count, firstId) =>
        Array.from({ length: count }, (_unused, index) => ({ id: firstId - index, sha: "0".repeat(40), ref: MR(9), jobs: [] }));

      it("finds a landing pipeline that sits 45th in the merge-request list", async () => {
        const { dir, c1 } = landingRepo();
        stubGitlab({ repos: [dir], pipelines: [], mrPipelines: [...fillers(44, 500), landing(40, c1)], mergeRequests: { 7: "dev", 9: "batch-a" } });
        expect((await lookupsFor(dir).slowGates()).browser?.pipeline.id).toBe(40);
      });

      it("finds a ref-dev pipeline that sits 45th in the dev list", async () => {
        const { dir, c1 } = landingRepo();
        const onDev = Array.from({ length: 44 }, (_unused, index) => ({ id: 500 - index, sha: "0".repeat(40), ref: "feature/x", jobs: [] }));
        stubGitlab({ repos: [dir], pipelines: [...onDev, { id: 40, sha: c1, ref: "dev", jobs: GREEN }] });
        expect((await lookupsFor(dir).slowGates()).browser?.pipeline.id).toBe(40);
      });

      it("stops at 200 pipelines per list: the 200th is read, the 201st is not", async () => {
        const { dir, c1 } = landingRepo();
        const mergeRequests = { 7: "dev", 9: "batch-a" };
        stubGitlab({ repos: [dir], pipelines: [], mrPipelines: [...fillers(199, 900), landing(40, c1)], mergeRequests });
        expect((await lookupsFor(dir).slowGates()).browser?.pipeline.id).toBe(40);
        stubGitlab({ repos: [dir], pipelines: [], mrPipelines: [...fillers(200, 900), landing(40, c1)], mergeRequests });
        expect((await lookupsFor(dir).slowGates()).browser).toBeNull();
      });

      it("stops paging at the first page that holds a pipeline older than the window", async () => {
        const { dir } = landingRepo();
        const old = Array.from({ length: 150 }, (_unused, index) => ({ id: 900 - index, sha: "0".repeat(40), ref: MR(9), created_at: hoursAgo(24 * 9), jobs: [] }));
        const requested = stubGitlab({ repos: [dir], pipelines: [], mrPipelines: old, mergeRequests: { 9: "batch-a" } });
        await lookupsFor(dir).slowGates();
        expect(requested.filter((r) => r.startsWith("/pipelines?") && r.includes("source=merge_request_event"))).toHaveLength(1);
      });
    });

    // Spec test 24, with #2124's log check.
    it("takes an ancestor landing pipeline whose gate logs say 'Standing on job', as it stands on a real earlier pass", async () => {
      const { dir, c1 } = landingRepo();
      // Job ids are pipeline * 100 + index: screens_chromium 0, smoke 1/2 1, smoke 2/2 2.
      const standing = "Running with the runner\nStanding on job 12 from pipeline 3: key abc unchanged\n";
      stubGitlab({
        repos: [dir],
        pipelines: [],
        mrPipelines: [landing(40, c1)],
        mergeRequests: { 7: "dev" },
        traces: { 4000: standing, 4001: standing },
      });
      expect((await lookupsFor(dir).slowGates()).browser?.pipeline.id).toBe(40);
    });

    it("passes over an ancestor landing pipeline whose smoke log has a skipped: line, and an older run decides", async () => {
      const { dir, c1 } = landingRepo();
      stubGitlab({
        repos: [dir],
        pipelines: [{ id: 30, sha: c1, ref: "dev", jobs: GREEN }],
        mrPipelines: [landing(40, c1)],
        mergeRequests: { 7: "dev" },
        traces: { 4001: "skipped: no change to the v19 front end or the browser suite; no reuse evidence recorded\n" },
      });
      expect((await lookupsFor(dir).slowGates()).browser?.pipeline.id).toBe(30);
    });
  });

  // The issue's "Done when", end to end: the real lookup over a real repository
  // with the GitLab API stubbed, judged by the real slow-gates-green check.
  describe("slow-gates-green end to end (#1953, Done when)", () => {
    async function slowGatesGreen(dir) {
      const real = lookupsFor(dir);
      const notUnderTest = async () => {
        throw new Error("not under test here");
      };
      const lookups = new Proxy({ slowGates: real.slowGates }, { get: (target, name) => target[name] ?? notUnderTest });
      const report = await runReadiness({ target: "preview", repoDir: dir, lookups });
      return report.results.find((r) => r.id === "slow-gates-green");
    }

    function history(base, change) {
      const dir = repoForGates();
      for (const [path, content] of Object.entries(base)) write(dir, path, content);
      const c1 = commit(dir, "base files");
      for (const [path, content] of Object.entries(change)) write(dir, path, content);
      const source = commit(dir, "change");
      return { dir, c1, source };
    }

    it("passes without a new browser run when the tree differs only in docs/flakes.md and .github/supply-chain-policy.json", async () => {
      const { dir, c1, source } = history(
        { "docs/flakes.md": "# Flakes\n", ".github/supply-chain-policy.json": "{}\n" },
        { "docs/flakes.md": "# Flakes\n\n- one more\n", ".github/supply-chain-policy.json": '{"allow":[]}\n' },
      );
      stubGitlab({
        repos: [dir],
        pipelines: [
          // The push that landed the source ran the fast gates, not the browsers.
          { id: 40, sha: source, ref: "dev", jobs: FAST_ONLY },
          { id: 30, sha: c1, ref: "dev", jobs: GREEN },
        ],
      });
      const result = await slowGatesGreen(dir);
      expect(result.ok, result.message).toBe(true);
      for (const part of [urlOf(30), c1, "docs/flakes.md", ".github/supply-chain-policy.json", urlOf(40)]) {
        expect(result.message).toContain(part);
      }
    });

    // #2122, spec test 25: the readiness sentence names a merge request
    // pipeline when that is the evidence, and a red landing is named.
    it("names a merge request pipeline into dev, not 'the earlier dev pipeline', when a landing is the relaxed evidence", async () => {
      const { dir, c1, source } = history({ "docs/a.md": "# a\n" }, { "docs/a.md": "# a\n\nmore\n" });
      stubGitlab({
        repos: [dir],
        pipelines: [{ id: 41, sha: source, ref: "dev", jobs: FAST_ONLY }],
        mrPipelines: [{ id: 40, sha: c1, ref: "refs/merge-requests/7/head", jobs: GREEN }],
        mergeRequests: { 7: "dev" },
      });
      const result = await slowGatesGreen(dir);
      expect(result.message).toContain(urlOf(40));
      expect(result.message).toContain("merge request pipeline into dev");
      expect(result.message).not.toContain("the earlier dev pipeline");
    });

    it("says 'the earlier dev pipeline' as before when the relaxed evidence is a pipeline on dev", async () => {
      const { dir, c1, source } = history({ "docs/a.md": "# a\n" }, { "docs/a.md": "# a\n\nmore\n" });
      stubGitlab({ repos: [dir], pipelines: [{ id: 41, sha: source, ref: "dev", jobs: FAST_ONLY }, { id: 30, sha: c1, ref: "dev", jobs: GREEN }] });
      const result = await slowGatesGreen(dir);
      expect(result.message).toContain("the earlier dev pipeline");
      expect(result.message).not.toContain("merge request pipeline into dev");
    });

    it("fails naming a red landing pipeline that is newer than a green nightly", async () => {
      const { dir, c1, source } = history({ "docs/a.md": "# a\n" }, { "docs/a.md": "# a\n\nmore\n" });
      const red = GREEN.map((j) => (j.name === "smoke 1/2" ? { ...j, status: "failed" } : j));
      stubGitlab({
        repos: [dir],
        pipelines: [{ id: 41, sha: source, ref: "dev", jobs: FAST_ONLY }, { id: 30, sha: c1, ref: "dev", jobs: GREEN }],
        mrPipelines: [{ id: 40, sha: c1, ref: "refs/merge-requests/7/head", jobs: red }],
        mergeRequests: { 7: "dev" },
      });
      const result = await slowGatesGreen(dir);
      expect(result.ok).toBe(false);
      expect(result.message).toContain(urlOf(40));
      expect(result.message).toContain("smoke");
    });

    it("fails when the tree differs in anything the CI stacks start", async () => {
      const compose = "name: orbit\n\nservices:\n  orbit-app:\n    image: \"${ORBIT_IMAGE}\"\n";
      const overlays = Object.fromEntries(
        ["docker-compose.mail.yml", "compose/docker-compose.acceptance.yml", "compose/docker-compose.ci-cap.yml", "compose/docker-compose.local-only.yml"].map((path) => [path, "services: {}\n"]),
      );
      const cases = [
        ["web/src/app.js", { "web/src/app.js": "export {};\n" }, { "web/src/app.js": "export const a = 1;\n" }],
        ["Dockerfile", { Dockerfile: "FROM scratch\n" }, { Dockerfile: "FROM scratch\nENV A=1\n" }],
        [
          "compose/docker-compose.acceptance.yml",
          { "compose/docker-compose.acceptance.yml": "services: {}\n" },
          { "compose/docker-compose.acceptance.yml": "services:\n  orbit-app:\n    environment: {}\n" },
        ],
        [
          "docker-compose.yml (",
          { "docker-compose.yml": compose, ...overlays },
          { "docker-compose.yml": compose.replace('"${ORBIT_IMAGE}"', '"${ORBIT_IMAGE}"\n    mem_limit: 2g') },
        ],
      ];
      for (const [reaching, base, change] of cases) {
        const { dir, c1 } = history(base, change);
        stubGitlab({ repos: [dir], pipelines: [{ id: 30, sha: c1, ref: "dev", jobs: GREEN }] });
        const result = await slowGatesGreen(dir);
        expect(result.ok, reaching).toBe(false);
        expect(result.message, reaching).toContain(urlOf(30));
        expect(result.message, reaching).toContain(reaching);
      }
    });
  });
});

// #2036: the base-image check warns on exit 3 instead of blocking. A stub
// script stands in for scripts/check-base-image-current.sh.
describe("baseImageCurrent and the script's exit code (#2036)", () => {
  const WARNING = "warning: vulnerabilities are blocked by the scan of the built image";

  async function withStub(code) {
    const dir = newRepo();
    const path = join(dir, "scripts", "check-base-image-current.sh");
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(
      path,
      `#!/bin/bash\necho "stub line one"\necho "stub packages behind" >&2\necho "${WARNING}" >&2\nexit ${code}\n`,
    );
    chmodSync(path, 0o755);
    commit(dir, "stub check");
    const written = [];
    const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      written.push(String(chunk));
      return true;
    });
    try {
      const outcome = await lookupsFor(dir).baseImageCurrent().then(
        (value) => ({ value }),
        (error) => ({ error }),
      );
      return { ...outcome, stderr: written.join("") };
    } finally {
      spy.mockRestore();
    }
  }

  it("exit 0 passes without a warning", async () => {
    const { value, stderr } = await withStub(0);
    expect(value).toBe(true);
    expect(stderr).not.toContain(WARNING);
  });

  it("exit 3 passes and prints the warning with the script's last lines", async () => {
    const { value, stderr } = await withStub(3);
    expect(value).toBe(true);
    expect(stderr).toContain(WARNING);
    expect(stderr).toContain("stub packages behind");
  });

  it("exit 2 is could-not-check: it rejects, as sidecar-pins does", async () => {
    const { error } = await withStub(2);
    expect(error).toBeInstanceOf(Error);
  });

  it("exit 1 fails as before", async () => {
    const { value, error } = await withStub(1);
    expect(error).toBeUndefined();
    expect(value).toBe(false);
  });
});
