/**
 * #2048 items 1.3 and 1.4: the 404's words folder (ai/orbit-site
 * assets/notfound/) comes in through the same scheduled door_import job as the
 * door, with its own record (web/src/lib/notfound.upstream.json), its own copy
 * (web/src/lib/notfound/) and its own branch prefix (chore/notfound-import-),
 * and the fast-lane check also fails when that copy drifts from its record.
 *
 * Written from the specification alone, before the feature exists. Same
 * harness as import-door.test.mjs (local upstream, local bare remote that logs
 * push options, a tripwire standing where the GitLab API would be). The spec
 * allows "import-door.sh or a thin shared form of it"; the entry points driven
 * here are the existing ones, scripts/ci/import-door.sh and
 * scripts/ci/check-door-unchanged.sh, with the same environment seams.
 * The record's "tree" is the same hash the door's check computes
 * (door_tree_hash in scripts/ci/door-tree-hash.sh).
 */
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { PROCESS_DEADLINE_MS, PROCESS_TEST_TIMEOUT_MS, processWatchdog } from "../process-budget.mjs";

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS * 3 });

const ciDir = import.meta.dirname;
const FAKE_TOKEN = "fake-door-import-token";
const scratchDirs = [];
const servers = [];

afterEach(async () => {
  while (servers.length > 0) await servers.pop().close();
  while (scratchDirs.length > 0) rmSync(scratchDirs.pop(), { recursive: true, force: true });
});

function scratchDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  scratchDirs.push(dir);
  return dir;
}

const gitEnv = {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.invalid",
};
const fixtureGitEnv = { PATH: process.env.PATH, HOME: process.env.HOME ?? tmpdir(), ...gitEnv };

function git(cwd, args, { buffer = false } = {}) {
  const result = spawnSync("git", args, { cwd, encoding: buffer ? "buffer" : "utf8", env: fixtureGitEnv });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} in ${cwd} failed: ${result.stderr}`);
  return result.stdout;
}

function writeTree(dir, files) {
  for (const [name, content] of Object.entries(files)) {
    const file = join(dir, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
}

/* ---------------------------------------------------------------- upstream */

/** Valid words that a text round trip would damage: CRLF between tokens, multibyte text, an escaped \\r\\n, no final newline. */
const WORDS = Buffer.from('{\r\n  "en": {"name": "English", "line": "a\\r\\n 简 العربية", "link": "go home"}\r\n}', "utf8");
const WORDS_V2 = Buffer.from('{\r\n  "en": {"name": "English", "line": "b\\r\\n 日本", "link": "go home"}\r\n}', "utf8");
const doorFiles = { "index.js": "export {};\n", "settings.js": "export const s = 1;\n" };
const notfoundFiles = { "words.json": WORDS, "extra/readme.txt": "second file\n", "stale-soon.txt": "first commit only\n" };

function deployUpstream() {
  const dir = scratchDir("orbit-nf-upstream-");
  git(dir, ["init", "--quiet", "--initial-branch=main"]);
  writeTree(join(dir, "assets", "door"), doorFiles);
  writeTree(join(dir, "assets", "notfound"), notfoundFiles);
  writeTree(dir, { "README.md": "the site\n", "assets/js/other.js": "// not copied\n" });
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "--quiet", "-m", "first"]);
  return dir;
}

function commitUpstream(dir, message, change) {
  change(dir);
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "--quiet", "-m", message]);
}
const changeWords = (dir) => commitUpstream(dir, "words v2", (d) => {
  writeFileSync(join(d, "assets/notfound/words.json"), WORDS_V2);
  unlinkSync(join(d, "assets/notfound/stale-soon.txt"));
  writeFileSync(join(d, "assets/notfound/new.txt"), "new\n");
});
const changeDoor = (dir) => commitUpstream(dir, "door v2", (d) => writeFileSync(join(d, "assets/door/index.js"), "export {}; // v2\n"));
const touchElsewhere = (dir) => commitUpstream(dir, "elsewhere", (d) => writeFileSync(join(d, "README.md"), "the site, edited\n"));

const upstreamNotfound = (dir) => {
  const out = {};
  for (const name of git(dir, ["ls-tree", "-r", "--name-only", "main", "assets/notfound/"]).split("\n").filter(Boolean)) {
    out[name.slice("assets/notfound/".length)] = git(dir, ["show", `main:${name}`], { buffer: true });
  }
  return out;
};

/* ------------------------------------------------------------------ orbit */

function placeScripts(dir) {
  mkdirSync(join(dir, "scripts"), { recursive: true });
  cpSync(ciDir, join(dir, "scripts", "ci"), { recursive: true, filter: (s) => !s.endsWith(".test.mjs") });
}

function deployOrbit() {
  const dir = scratchDir("orbit-nf-orbit-");
  placeScripts(dir);
  writeTree(dir, { "README.md": "orbit\n", "web/src/lib/door-host.js": "// Orbit's own\n" });
  git(dir, ["init", "--quiet", "--initial-branch=dev"]);
  git(dir, ["config", "user.email", "test@example.invalid"]);
  git(dir, ["config", "user.name", "Test"]);
  git(dir, ["add", "--", ".", ":(exclude)scripts"]);
  git(dir, ["commit", "--quiet", "-m", "initial"]);
  return dir;
}

function deployBare(fromRepo) {
  const dir = scratchDir("orbit-nf-bare-");
  git(dir, ["init", "--quiet", "--bare", "--initial-branch=dev"]);
  git(dir, ["config", "receive.advertisePushOptions", "true"]);
  git(fromRepo, ["push", "--quiet", dir, "dev"]);
  const hook = join(dir, "hooks", "pre-receive");
  writeFileSync(hook, `#!/bin/sh
{
  echo "--push"
  i=0
  while [ "$i" -lt "\${GIT_PUSH_OPTION_COUNT:-0}" ]; do
    eval "echo \\"\\$GIT_PUSH_OPTION_$i\\""
    i=$((i + 1))
  done
} >> '${join(dir, "push-options.log")}'
`);
  chmodSync(hook, 0o755);
  return dir;
}

const pushesTo = (bare) => {
  const log = join(bare, "push-options.log");
  if (!existsSync(log)) return [];
  return readFileSync(log, "utf8").split("--push\n").slice(1).map((b) => b.split("\n").filter(Boolean));
};
const branchesOf = (bare, prefix) => git(bare, ["for-each-ref", "--format=%(refname:short)", "refs/heads/"]).split("\n").filter((b) => b.startsWith(prefix));
const DOOR_PREFIX = "chore/door-import-";
const NF_PREFIX = "chore/notfound-import-";

async function startGitLab() {
  const requests = [];
  const server = createServer((req, res) => {
    requests.push({ method: req.method, url: req.url });
    res.writeHead(404, { "content-type": "application/json" });
    res.end("{}");
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const handle = { url: `http://127.0.0.1:${server.address().port}`, requests, close: () => new Promise((r) => server.close(r)) };
  servers.push(handle);
  return handle;
}

function run(cmd, args, { cwd, env }) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    const watchdog = processWatchdog({ label: args[0], kill: () => child.kill("SIGKILL"), idleMs: PROCESS_DEADLINE_MS, ceilingMs: PROCESS_DEADLINE_MS });
    child.on("close", (status) => {
      watchdog.stop();
      if (watchdog.reason) return reject(watchdog.error({ stdout, stderr }));
      resolve({ status, stdout, stderr });
    });
  });
}

const runImport = ({ orbit, upstream, bare, api }) =>
  run("bash", [join(orbit, "scripts", "ci", "import-door.sh")], {
    cwd: orbit,
    env: {
      PATH: process.env.PATH,
      HOME: scratchDir("orbit-nf-home-"),
      ...gitEnv,
      DOOR_IMPORT_UPSTREAM_URL: upstream,
      DOOR_IMPORT_PUSH_URL: bare,
      DOOR_IMPORT_TOKEN: FAKE_TOKEN,
      CI_COMMIT_BRANCH: "dev",
      CI_SERVER_URL: api.url,
      CI_API_V4_URL: `${api.url}/api/v4`,
      CI_PROJECT_ID: "49",
      CI_PROJECT_PATH: "ai/orbit",
      CI_SERVER_HOST: "gitlab.example.invalid",
      NO_PROXY: "127.0.0.1",
    },
  });

const runCheck = (orbit) => run("bash", [join(orbit, "scripts", "ci", "check-door-unchanged.sh")], { cwd: orbit, env: { PATH: process.env.PATH, HOME: tmpdir() } });

async function deployWorld() {
  const upstream = deployUpstream();
  const orbit = deployOrbit();
  const bare = deployBare(orbit);
  const api = await startGitLab();
  return { upstream, orbit, bare, api };
}

const ok = (r) => `stdout:\n${r.stdout}\nstderr:\n${r.stderr}`;
const show = (bare, branch, path, buffer = true) => git(bare, ["show", `${branch}:${path}`], { buffer });
const filesOn = (bare, branch, prefix) => git(bare, ["ls-tree", "-r", "--name-only", branch, prefix]).split("\n").filter(Boolean);

/** Orbit's dev after every import branch in the bare remote is merged (they touch disjoint paths). */
function mergedOrbit(world) {
  const dir = scratchDir("orbit-nf-merged-");
  rmSync(dir, { recursive: true, force: true });
  git(tmpdir(), ["clone", "--quiet", world.bare, dir]);
  git(dir, ["config", "user.email", "test@example.invalid"]);
  git(dir, ["config", "user.name", "Test"]);
  git(dir, ["checkout", "--quiet", "dev"]);
  for (const b of [...branchesOf(world.bare, DOOR_PREFIX), ...branchesOf(world.bare, NF_PREFIX)]) {
    git(dir, ["merge", "--quiet", "--no-edit", `origin/${b}`]);
  }
  placeScripts(dir);
  return dir;
}

function treeHash(dir) {
  const r = spawnSync("bash", ["-c", 'source "$1/scripts/ci/door-tree-hash.sh" && door_tree_hash "$2"', "_", ciDir + "/../..", dir], { encoding: "utf8" });
  return r.stdout.trim();
}

/* ------------------------------------------------------------------ 1.3 */

describe("the import also takes assets/notfound/ (#2048 1.3)", () => {
  it("pushes a notfound branch carrying a byte-for-byte copy in web/src/lib/notfound/, nothing else from upstream", async () => {
    const world = await deployWorld();
    const result = await runImport(world);
    expect(result.status, ok(result)).toBe(0);

    const branches = branchesOf(world.bare, NF_PREFIX);
    expect(branches, "notfound branches pushed").toHaveLength(1);
    const expected = upstreamNotfound(world.upstream);
    const copied = filesOn(world.bare, branches[0], "web/src/lib/notfound/");
    expect(copied.map((n) => n.slice("web/src/lib/notfound/".length)).sort()).toEqual(Object.keys(expected).sort());
    for (const [name, bytes] of Object.entries(expected)) {
      expect(Buffer.compare(show(world.bare, branches[0], `web/src/lib/notfound/${name}`), bytes), `${name} differs`).toBe(0);
    }
    const everything = git(world.bare, ["ls-tree", "-r", "--name-only", branches[0]]).split("\n");
    expect(everything.filter((n) => n.includes("other.js") || n.startsWith("web/src/lib/door/"))).toEqual([]);
  });

  it("records project, ref, commit, path and the door's kind of tree hash in notfound.upstream.json", async () => {
    const world = await deployWorld();
    expect((await runImport(world)).status).toBe(0);
    const [branch] = branchesOf(world.bare, NF_PREFIX);
    expect(branch, "a notfound branch was pushed").toBeTruthy();
    const record = JSON.parse(show(world.bare, branch, "web/src/lib/notfound.upstream.json", false));
    expect(Object.keys(record).sort()).toEqual(["commit", "path", "project", "ref", "tree"]);
    expect(record.project).toBe("ai/orbit-site");
    expect(record.ref).toBe("main");
    expect(record.path).toBe("assets/notfound");
    expect(record.commit).toBe(git(world.upstream, ["rev-parse", "main"]).trim());
    expect(record.tree).toMatch(/^[0-9a-f]{64}$/u);

    const dir = scratchDir("orbit-nf-copy-");
    for (const [name, bytes] of Object.entries(upstreamNotfound(world.upstream))) writeTree(dir, { [name]: bytes });
    expect(record.tree).toBe(treeHash(dir));
  });

  it("keeps the door and the words on separate branches: the door's carries no words, the words' no door", async () => {
    const world = await deployWorld();
    expect((await runImport(world)).status).toBe(0);
    const doors = branchesOf(world.bare, DOOR_PREFIX);
    const words = branchesOf(world.bare, NF_PREFIX);
    expect(doors).toHaveLength(1);
    expect(words).toHaveLength(1);
    expect(doors[0]).not.toBe(words[0]);
    expect(filesOn(world.bare, doors[0], "web/src/lib/notfound")).toEqual([]);
    expect(filesOn(world.bare, words[0], "web/src/lib/door/")).toEqual([]);
    expect(filesOn(world.bare, words[0], "web/src/lib/door.upstream.json")).toEqual([]);
  });

  it("opens one merge request per branch into dev, with no API call and no new schedule", async () => {
    const world = await deployWorld();
    expect((await runImport(world)).status).toBe(0);
    const pushes = pushesTo(world.bare);
    expect(pushes).toHaveLength(2);
    for (const options of pushes) {
      expect(options).toContain("merge_request.create");
      expect(options).toContain("merge_request.target=dev");
    }
    expect(world.api.requests).toEqual([]);
  });

  it("proposes nothing a second time while the branches wait, and when upstream changes elsewhere only", async () => {
    const world = await deployWorld();
    expect((await runImport(world)).status).toBe(0);
    touchElsewhere(world.upstream);
    const again = await runImport(world);
    expect(again.status, ok(again)).toBe(0);
    expect(pushesTo(world.bare)).toHaveLength(2);
    expect(branchesOf(world.bare, NF_PREFIX)).toHaveLength(1);
  });

  it("proposes nothing for the words once they are merged and unchanged upstream", async () => {
    const world = await deployWorld();
    expect((await runImport(world)).status).toBe(0);
    const merged = mergedOrbit(world);
    const bare = deployBare(merged);
    const result = await runImport({ ...world, orbit: merged, bare });
    expect(result.status, ok(result)).toBe(0);
    expect(pushesTo(bare)).toEqual([]);
  });

  it("proposes only the words when only they changed, with files gone upstream deleted", async () => {
    const world = await deployWorld();
    expect((await runImport(world)).status).toBe(0);
    const merged = mergedOrbit(world);
    changeWords(world.upstream);
    const bare = deployBare(merged);
    const result = await runImport({ ...world, orbit: merged, bare });
    expect(result.status, ok(result)).toBe(0);
    expect(branchesOf(bare, DOOR_PREFIX)).toEqual([]);
    const [branch] = branchesOf(bare, NF_PREFIX);
    expect(branch).toBeTruthy();
    const names = filesOn(bare, branch, "web/src/lib/notfound/").map((n) => n.slice("web/src/lib/notfound/".length)).sort();
    expect(names).toEqual(Object.keys(upstreamNotfound(world.upstream)).sort());
    expect(names).not.toContain("stale-soon.txt");
  });

  it("proposes only the door when only the door changed", async () => {
    const world = await deployWorld();
    expect((await runImport(world)).status).toBe(0);
    const merged = mergedOrbit(world);
    changeDoor(world.upstream);
    const bare = deployBare(merged);
    const result = await runImport({ ...world, orbit: merged, bare });
    expect(result.status, ok(result)).toBe(0);
    expect(branchesOf(bare, NF_PREFIX)).toEqual([]);
    expect(branchesOf(bare, DOOR_PREFIX)).toHaveLength(1);
  });

  it("puts a hand-edited words copy right with a fresh proposal", async () => {
    const world = await deployWorld();
    expect((await runImport(world)).status).toBe(0);
    const merged = mergedOrbit(world);
    expect(existsSync(join(merged, "web/src/lib/notfound/words.json")), "the words were imported").toBe(true);
    writeFileSync(join(merged, "web/src/lib/notfound/words.json"), "{}\n");
    git(merged, ["commit", "--quiet", "-am", "hand edit"]);
    const bare = deployBare(merged);
    const result = await runImport({ ...world, orbit: merged, bare });
    expect(result.status, ok(result)).toBe(0);
    const [branch] = branchesOf(bare, NF_PREFIX);
    expect(branch).toBeTruthy();
    expect(Buffer.compare(show(bare, branch, "web/src/lib/notfound/words.json"), WORDS)).toBe(0);
  });
});

/* ------------------------------------------------------------------ R1, R2 */

describe("the words source is required and checked before anything is proposed (#2048 R1, R2)", () => {
  /** Runs the import against an upstream changed by `change`; it must fail loudly and push nothing. */
  async function refused(change, message) {
    const world = await deployWorld();
    change(world.upstream);
    const result = await runImport(world);
    expect(result.status, ok(result)).not.toBe(0);
    expect(result.stdout + result.stderr, "a clear message").toMatch(message);
    expect(branchesOf(world.bare, NF_PREFIX), "no words branch").toEqual([]);
    expect(branchesOf(world.bare, DOOR_PREFIX), "no door branch either: nothing is proposed").toEqual([]);
    expect(pushesTo(world.bare)).toEqual([]);
  }
  const setWords = (text) => (dir) => commitUpstream(dir, "bad words", (d) => writeFileSync(join(d, "assets/notfound/words.json"), text));
  const entry = { name: "English", line: "Lost.", link: "go home" };

  it("R1 fails when assets/notfound/ is missing upstream, and does not skip it silently", async () => {
    await refused((dir) => commitUpstream(dir, "no words", (d) => rmSync(join(d, "assets/notfound"), { recursive: true })), /notfound/iu);
  });

  it("R2 fails when the file is not valid JSON", async () => {
    await refused(setWords("{ not json"), /words|json/iu);
  });

  it("R2 fails when there is no en entry", async () => {
    await refused(setWords(JSON.stringify({ de: entry })), /\ben\b/u);
  });

  it.each(["name", "line", "link"])("R2 fails when an entry's %s is not a string", async (field) => {
    await refused(setWords(JSON.stringify({ en: entry, de: { ...entry, [field]: 7 } })), new RegExp(`${field}|string`, "iu"));
  });

  it("R2 fails when line is not a string on the en entry", async () => {
    await refused(setWords(JSON.stringify({ en: { ...entry, line: null } })), /line|string/iu);
  });

  it("R2 fails when dir is present and is not rtl", async () => {
    await refused(setWords(JSON.stringify({ en: entry, ar: { ...entry, dir: "ltr" } })), /dir|rtl/iu);
  });

  it("R2 still accepts a valid file with dir rtl, and proposes it", async () => {
    const world = await deployWorld();
    setWords(JSON.stringify({ en: entry, ar: { ...entry, dir: "rtl" } }))(world.upstream);
    const result = await runImport(world);
    expect(result.status, ok(result)).toBe(0);
    expect(branchesOf(world.bare, NF_PREFIX)).toHaveLength(1);
  });
});

/* ------------------------------------------------------------------ 1.4 */

describe("check-door-unchanged.sh also checks the words copy (#2048 1.4)", () => {
  async function importedOrbit() {
    const world = await deployWorld();
    expect((await runImport(world)).status).toBe(0);
    const orbit = mergedOrbit(world);
    expect(existsSync(join(orbit, "web/src/lib/notfound/words.json")), "the words were imported").toBe(true);
    expect(existsSync(join(orbit, "web/src/lib/notfound.upstream.json")), "the words record was imported").toBe(true);
    return orbit;
  }
  const words = (orbit, name = "words.json") => join(orbit, "web/src/lib/notfound", name);

  it("passes on an untouched door and words copy", async () => {
    const orbit = await importedOrbit();
    expect(existsSync(words(orbit)), "the words copy was imported").toBe(true);
    const result = await runCheck(orbit);
    expect(result.status, ok(result)).toBe(0);
  });

  it("fails when a byte of words.json is edited, and names the words copy", async () => {
    const orbit = await importedOrbit();
    writeFileSync(words(orbit), Buffer.concat([WORDS, Buffer.from(" ")]));
    const result = await runCheck(orbit);
    expect(result.status, ok(result)).not.toBe(0);
    expect(result.stdout + result.stderr).toMatch(/notfound/iu);
  });

  it("fails when a file is added to, or deleted from, the words copy", async () => {
    const added = await importedOrbit();
    writeFileSync(words(added, "orbits-own.json"), "{}\n");
    expect((await runCheck(added)).status).not.toBe(0);
    const deleted = await importedOrbit();
    unlinkSync(words(deleted, "extra/readme.txt"));
    expect((await runCheck(deleted)).status).not.toBe(0);
  });

  it("fails when the words record is missing, or its tree hash is changed", async () => {
    const noRecord = await importedOrbit();
    unlinkSync(join(noRecord, "web/src/lib/notfound.upstream.json"));
    expect((await runCheck(noRecord)).status).not.toBe(0);

    const wrongTree = await importedOrbit();
    const file = join(wrongTree, "web/src/lib/notfound.upstream.json");
    const record = JSON.parse(readFileSync(file, "utf8"));
    record.tree = "0".repeat(64);
    writeFileSync(file, JSON.stringify(record));
    expect((await runCheck(wrongTree)).status).not.toBe(0);
  });

  it("fails when the words record exists but the copy is gone", async () => {
    const orbit = await importedOrbit();
    rmSync(join(orbit, "web/src/lib/notfound"), { recursive: true });
    expect((await runCheck(orbit)).status).not.toBe(0);
  });

  it("still fails an edited door copy", async () => {
    const orbit = await importedOrbit();
    writeFileSync(join(orbit, "web/src/lib/door/index.js"), "// edited\n");
    expect((await runCheck(orbit)).status).not.toBe(0);
  });
});
