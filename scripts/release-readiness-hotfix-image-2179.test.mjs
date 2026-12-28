import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";

import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

import { GITHUB_REPOSITORY, realLookups, runReadiness } from "./release-readiness.mjs";

const TWO_DAYS_MS = 2 * 86_400_000;
const TEN_DAYS_MS = 10 * 86_400_000;

/*
 * #2179: after a hotfix is merged into preview, no GHCR image carries the merge
 * commit's name; the hotfix tip's does. For target "main", `ghcrImage` and
 * `evidenceAgeDays` find the tested commit the way scripts/ci/promote-stable.sh
 * does: the source commit when it has `:sha-<source>`, else the first commit
 * with an image along second parents of two-parent merges (2 hops at most, every
 * commit passed and the one found having the source commit's tree), else none.
 */
const root = mkdtempSync(join(tmpdir(), "release-readiness-hotfix-image-2179-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const TIMEOUT = 90_000;
const IMAGE = `ghcr.io/${GITHUB_REPOSITORY}`;
const BRANCH_LABEL = "io.github.tomlawesome.orbit.source-branch";
const REVISION_LABEL = "org.opencontainers.image.revision";
const OTHER_DIGEST = `sha256:${"c".repeat(64)}`;
const NONE = { shaTag: false, previewTag: false, handoff: false };

const savedEnv = { ...process.env };
afterEach(() => {
  for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
  Object.assign(process.env, savedEnv);
  vi.unstubAllGlobals();
});

let counter = 0;
const digestOf = (sha) => `sha256:${(sha + sha).slice(0, 64)}`;
const labelsJson = (sha, branch, extra = {}) => JSON.stringify({ config: { Labels: { [REVISION_LABEL]: sha, [BRANCH_LABEL]: branch, ...extra } } });
const writeExec = (path, content) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  chmodSync(path, 0o755);
};

/** A throwaway git repository with real commits, a fake docker answering per reference, a stub verifier and a stubbed fetch. */
function newWorld() {
  const dir = join(root, `world-${counter++}`);
  const map = join(dir, ".fake-docker");
  const log = join(dir, ".docker-log.txt");
  const dump = join(dir, ".verifier-env.txt");
  mkdirSync(map, { recursive: true });
  mkdirSync(join(dir, ".github", "workflows"), { recursive: true });
  writeFileSync(log, "");
  writeFileSync(join(dir, ".github", "workflows", "publish-from-gitlab.yml"), "env:\n  GITHUB_HANDOFF_REPO: ${{ github.repository_owner }}/orbit-handoff\n");
  const gitEnv = {
    ...process.env,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_SYSTEM: "/dev/null",
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.invalid",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.invalid",
    GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
    GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
  };
  const git = (args, env = {}) => {
    const r = spawnSync("git", args, { cwd: dir, encoding: "utf8", env: { ...gitEnv, ...env } });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
    return r.stdout.trim();
  };
  git(["init", "-q", "-b", "dev"]);
  git(["remote", "add", "origin", join(root, "no-such-remote.git")]);

  const trees = new Map();
  const bare = join(root, `remote-${counter}.git`);
  let remoteMade = false;
  const world = {
    dir,
    dump,
    log,
    commits: [],
    releases: null, // null: every commit has a published handoff release; otherwise a Set of commits
    previewDigest: null, // null: `:preview` names the digest of `imageAt`; otherwise this digest
    imageAt: null,
    fetched: [],
    tree(name) {
      if (!trees.has(name)) {
        const hashed = spawnSync("git", ["hash-object", "-w", "--stdin"], { cwd: dir, input: `content ${name}\n`, encoding: "utf8", env: gitEnv }).stdout.trim();
        const index = join(dir, `.index-${trees.size}`);
        git(["update-index", "--add", "--cacheinfo", `100644,${hashed},file.txt`], { GIT_INDEX_FILE: index });
        trees.set(name, git(["write-tree"], { GIT_INDEX_FILE: index }));
      }
      return trees.get(name);
    },
    commit(treeName, parents = []) {
      const args = ["commit-tree", world.tree(treeName), "-m", `commit ${world.commits.length}`];
      for (const parent of parents) args.push("-p", parent);
      const sha = git(args);
      world.commits.push(sha);
      return sha;
    },
    /** The real bare remote, made on first use; until then origin is a path that does not exist, so any ask of it throws. */
    remoteRepo() {
      if (!remoteMade) {
        spawnSync("git", ["init", "--bare", "-q", bare], { env: gitEnv });
        git(["remote", "set-url", "origin", bare]);
        remoteMade = true;
      }
      return bare;
    },
    /** Puts `branch` on the remote at `sha` (a commit this clone has). */
    pushBranch(branch, sha) {
      world.remoteRepo();
      git(["push", "-q", "--force", "origin", `${sha}:refs/heads/${branch}`]);
    },
    /** A commit made elsewhere and pushed to `branch`, which this clone never fetched. */
    foreignBranch(branch) {
      world.remoteRepo();
      const other = mkdtempSync(join(root, "foreign-"));
      const run = (args) => {
        const r = spawnSync("git", args, { cwd: other, encoding: "utf8", env: gitEnv });
        if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
        return r.stdout.trim();
      };
      run(["init", "-q"]);
      run(["commit", "-q", "--allow-empty", "-m", "foreign"]);
      const sha = run(["rev-parse", "HEAD"]);
      run(["push", "-q", bare, `HEAD:refs/heads/${branch}`]);
      return sha;
    },
    /** What the registry answers, on stderr with exit 1, for one reference (instead of "not found"). */
    dockerError(reference, text) {
      writeFileSync(join(map, `err-${key(reference)}`), text);
    },
    /** Publishes `:sha-<sha>`; `inspect` is what the label read answers (null: docker fails). Unless told not to, puts the hotfix branch on the remote at `sha`. */
    image(sha, inspect, { push = inspect === undefined } = {}) {
      if (inspect === undefined) inspect = labelsJson(sha, "hotfix/fix-2179");
      if (push) world.pushBranch("hotfix/fix-2179", sha);
      writeFileSync(join(map, `dig-${key(`${IMAGE}:sha-${sha}`)}`), digestOf(sha));
      if (inspect !== null) writeFileSync(join(map, `img-${key(`${IMAGE}@${digestOf(sha)}`)}`), inspect);
      world.imageAt ??= sha;
      return sha;
    },
    /** A hotfix merged into preview: base <- hotfix tip, merge M with the tip's tree. */
    hotfixMerge({ mergeTree = "fixed", tipTree = "fixed" } = {}) {
      const base = world.commit("base");
      const tip = world.commit(tipTree, [base]);
      const merge = world.commit(mergeTree, [base, tip]);
      return { base, tip, merge };
    },
    /** `hops` merge commits stacked on the tip: the last one is the source; the tip is `hops` second parents away. */
    chain(hops, { treeAt = {}, tipTree = "fixed" } = {}) {
      const base = world.commit("base");
      const tip = world.commit(tipTree, [base]);
      const merges = [];
      let below = tip;
      for (let i = 1; i <= hops; i++) {
        below = world.commit(treeAt[i] ?? "fixed", [base, below]);
        merges.push(below);
      }
      return { base, tip, merges, source: below };
    },
    async lookups(source, target = "main", { verifier } = {}) {
      process.env.CI_COMMIT_SHA = source;
      delete process.env.CI_MERGE_REQUEST_SOURCE_BRANCH_SHA;
      const bin = join(dir, "bin");
      writeExec(
        join(bin, "docker"),
        [
          "#!/bin/bash",
          `echo "$*" >> "${log}"`,
          'ref="${@: -1}"',
          'k="$(printf %s "$ref" | tr -c "A-Za-z0-9.@-" _)"',
          'case " $* " in',
          '  *" --format "*)',
          `    if [ -f "${map}/img-$k" ]; then cat "${map}/img-$k"; exit 0; fi`,
          '    echo "ERROR: boom" >&2; exit 1;;',
          "esac",
          `if [ -f "${map}/err-$k" ]; then cat "${map}/err-$k" >&2; exit 1; fi`,
          `if [ -f "${map}/dig-$k" ]; then echo "Name: $ref"; echo "Digest: $(cat "${map}/dig-$k")"; exit 0; fi`,
          `if [ "$k" = "${key(`${IMAGE}:preview`)}" ] && [ -f "${map}/preview" ]; then echo "Digest: $(cat "${map}/preview")"; exit 0; fi`,
          'echo "ERROR: $ref: not found" >&2; exit 1',
          "",
        ].join("\n"),
      );
      process.env.PATH = `${bin}${delimiter}${savedEnv.PATH}`;
      const previewDigest = world.previewDigest ?? (world.imageAt ? digestOf(world.imageAt) : null);
      if (previewDigest) writeFileSync(join(map, "preview"), previewDigest);
      writeExec(
        join(dir, "scripts", "ci", "verify-validation-evidence.sh"),
        verifier ?? `#!/bin/bash\nenv > "${dump}"\necho "recorded at ${new Date(Date.now() - TWO_DAYS_MS).toISOString().replace(/\.\d+Z$/u, "Z")}"\nexit 0\n`,
      );
      vi.stubGlobal("fetch", async (url) => {
        world.fetched.push(String(url));
        const sha = /handoff-([0-9a-f]{40})/u.exec(String(url))?.[1];
        const published = world.releases === null ? world.commits.includes(sha) : world.releases.has(sha);
        return published
          ? { ok: true, status: 200, headers: new Headers(), json: async () => ({ draft: false }) }
          : { ok: false, status: 404, headers: new Headers() };
      });
      return realLookups({ repoDir: dir, target });
    },
    dockerLog: () => readFileSync(log, "utf8"),
    verifierEnv: () => (existsSync(dump) ? readFileSync(dump, "utf8").split("\n") : null),
    /** Removes a commit object, so git cannot read it any more. */
    forget(sha) {
      unlinkSync(join(dir, ".git", "objects", sha.slice(0, 2), sha.slice(2)));
    },
  };
  return world;
}

function key(reference) {
  return reference.replace(/[^A-Za-z0-9.@-]/gu, "_");
}

const messageOf = async (promise) => {
  try {
    await promise;
  } catch (error) {
    return error.message;
  }
  throw new Error("expected a rejection");
};

// --- the ordinary tip: unchanged -------------------------------------------------

describe("a source commit that has its own image", () => {
  it("is read as it is today, and git's parents are never put to docker", async () => {
    const w = newWorld();
    const { merge, tip, base } = w.hotfixMerge();
    w.image(merge, null);
    w.image(tip, undefined, { push: false }); // the parents also have images: asking for them would be wrong
    w.imageAt = merge;
    const lookups = await w.lookups(merge);
    expect(await lookups.ghcrImage()).toEqual({ shaTag: true, previewTag: true, handoff: true });
    const age = await lookups.evidenceAgeDays();
    expect(age).toBeGreaterThan(1.9);
    expect(age).toBeLessThan(2.1);
    const asked = w.dockerLog();
    expect(asked).toContain(`:sha-${merge}`);
    for (const parent of [tip, base]) expect(asked).not.toContain(parent);
    const env = w.verifierEnv();
    expect(env).toContain(`ORBIT_COMMIT=${merge}`);
    expect(env).toContain(`ORBIT_DIGEST=${digestOf(merge)}`);
    expect(env).toContain("ORBIT_REF=preview");
    expect(asked).not.toContain("--format"); // no label is read for the source commit
  }, TIMEOUT);

  it("reads handoff-<source> and no other release", async () => {
    const w = newWorld();
    const { merge, tip } = w.hotfixMerge();
    w.image(merge, null);
    const lookups = await w.lookups(merge);
    await lookups.ghcrImage();
    expect(w.fetched.some((url) => url.endsWith(`handoff-${merge}`))).toBe(true);
    expect(w.fetched.some((url) => url.includes(tip))).toBe(false);
  }, TIMEOUT);
});

// --- which commit is tested ------------------------------------------------------

/**
 * Each case: a fixture and whether the walk reaches the image's commit. The
 * accepted and refused cases differ in one thing, so a refusal can only be the
 * rule and never another reason.
 */
const cases = [
  { name: "a hotfix merge: the merge's second parent (1 hop)", ok: true, build: (w) => { const f = w.hotfixMerge(); w.image(f.tip); return { source: f.merge, tested: f.tip }; } },
  { name: "a merge on top of a hotfix merge (2 hops, a back-merge that changed nothing)", ok: true, build: (w) => { const f = w.chain(2); w.image(f.tip); return { source: f.source, tested: f.tip }; } },
  { name: "three hops, the image only at hop 3", ok: false, build: (w) => { const f = w.chain(3); w.image(f.tip); return { source: f.source, tested: f.tip }; } },
  { name: "four hops, the image only at hop 4", ok: false, build: (w) => { const f = w.chain(4); w.image(f.tip); return { source: f.source, tested: f.tip }; } },
  { name: "the image at hop 1 although a deeper commit also has one", ok: true, build: (w) => { const f = w.chain(2); w.image(f.merges[0]); w.image(f.tip, undefined, { push: false }); return { source: f.source, tested: f.merges[0] }; } },
  { name: "a changed tree at hop 1 (the commit with the image)", ok: false, build: (w) => { const f = w.hotfixMerge({ tipTree: "other" }); w.image(f.tip); return { source: f.merge, tested: f.tip }; } },
  { name: "a changed tree at hop 1, with an image further down", ok: false, build: (w) => { const f = w.chain(2, { treeAt: { 1: "other" } }); w.image(f.tip); return { source: f.source, tested: f.tip }; } },
  { name: "a changed tree at hop 2 (the commit with the image)", ok: false, build: (w) => { const f = w.chain(2, { tipTree: "other" }); w.image(f.tip); return { source: f.source, tested: f.tip }; } },
  { name: "an octopus merge", ok: false, build: (w) => { const base = w.commit("base"); const tip = w.commit("fixed", [base]); const other = w.commit("fixed", [base]); const source = w.commit("fixed", [base, tip, other]); w.image(tip); return { source, tested: tip }; } },
  { name: "a two-parent merge (the twin of the octopus)", ok: true, build: (w) => { const base = w.commit("base"); const tip = w.commit("fixed", [base]); const source = w.commit("fixed", [base, tip]); w.image(tip); return { source, tested: tip }; } },
  { name: "a single-parent commit whose parent has an image", ok: false, build: (w) => { const base = w.commit("base"); const tip = w.commit("fixed", [base]); const source = w.commit("fixed", [tip]); w.image(tip); return { source, tested: tip }; } },
  { name: "a merge with no image anywhere on the way", ok: false, build: (w) => { const f = w.hotfixMerge(); return { source: f.merge, tested: f.tip }; } },
  { name: "the first parent has the image, not the second", ok: false, build: (w) => { const f = w.hotfixMerge(); w.image(f.base); return { source: f.merge, tested: f.base }; } },
];

describe("ghcrImage and evidenceAgeDays for target main", () => {
  for (const { name, ok, build } of cases) {
    it(`${ok ? "accepts" : "refuses"} ${name}`, async () => {
      const w = newWorld();
      const { source, tested } = build(w);
      const lookups = await w.lookups(source);
      if (ok) {
        expect(await lookups.ghcrImage()).toEqual({ shaTag: true, previewTag: true, handoff: true });
        await lookups.evidenceAgeDays();
        const env = w.verifierEnv();
        expect(env).toContain(`ORBIT_COMMIT=${tested}`);
        expect(env).toContain(`ORBIT_DIGEST=${digestOf(tested)}`);
        expect(env).toContain("ORBIT_REF=hotfix/fix-2179");
        expect(w.fetched.every((url) => url.endsWith(`handoff-${tested}`))).toBe(true);
      } else {
        expect(await lookups.ghcrImage()).toEqual(NONE);
        const message = await messageOf(lookups.evidenceAgeDays());
        expect(message).toContain(`GHCR has no :sha-${source} image to read evidence for`);
        expect(w.verifierEnv()).toBeNull();
      }
    }, TIMEOUT);
  }

  it("throws, never passes, when git cannot read a parent (and passes with the parent present)", async () => {
    const present = newWorld();
    const a = present.hotfixMerge();
    present.image(a.tip);
    expect((await (await present.lookups(a.merge)).ghcrImage()).shaTag).toBe(true);

    const w = newWorld();
    const f = w.hotfixMerge();
    w.image(f.tip);
    w.forget(f.tip);
    const lookups = await w.lookups(f.merge);
    await expect(lookups.ghcrImage()).rejects.toThrow();
    await expect(lookups.evidenceAgeDays()).rejects.toThrow();
    expect(w.verifierEnv()).toBeNull();
  }, TIMEOUT);

  it("throws when git cannot read a commit at the second hop", async () => {
    const w = newWorld();
    const f = w.chain(2);
    w.image(f.tip);
    w.forget(f.tip);
    const lookups = await w.lookups(f.source);
    await expect(lookups.ghcrImage()).rejects.toThrow();
    await expect(lookups.evidenceAgeDays()).rejects.toThrow();
  }, TIMEOUT);
});

describe("target preview", () => {
  it("counts only the source commit: a hotfix merge is refused (and accepted for main)", async () => {
    const w = newWorld();
    const f = w.hotfixMerge();
    w.image(f.tip);
    const preview = await w.lookups(f.merge, "preview");
    expect(await preview.ghcrImage()).toEqual(NONE);
    expect(await messageOf(preview.evidenceAgeDays())).toContain(`GHCR has no :sha-${f.merge} image to read evidence for`);
    const main = await w.lookups(f.merge, "main");
    expect(await main.ghcrImage()).toEqual({ shaTag: true, previewTag: true, handoff: true });
  }, TIMEOUT);

  it("reads a source commit that has its own image, as before", async () => {
    const w = newWorld();
    const f = w.hotfixMerge();
    w.image(f.merge, null);
    expect(await (await w.lookups(f.merge, "preview")).ghcrImage()).toEqual({ shaTag: true, previewTag: true, handoff: true });
  }, TIMEOUT);
});

// --- :preview and the handoff release, both read for the tested commit -----------

describe("the channel tag and the handoff release of the tested commit", () => {
  it("previewTag is false when :preview names another digest, true when it names the tested one", async () => {
    const w = newWorld();
    const f = w.hotfixMerge();
    w.image(f.tip);
    w.previewDigest = OTHER_DIGEST;
    expect(await (await w.lookups(f.merge)).ghcrImage()).toEqual({ shaTag: true, previewTag: false, handoff: true });
    w.previewDigest = digestOf(f.tip);
    expect(await (await w.lookups(f.merge)).ghcrImage()).toEqual({ shaTag: true, previewTag: true, handoff: true });
  }, TIMEOUT);

  it("previewTag is false when :preview names the digest of the merge's other parent", async () => {
    const w = newWorld();
    const f = w.hotfixMerge();
    w.image(f.tip);
    w.image(f.base, undefined, { push: false });
    w.previewDigest = digestOf(f.base);
    expect((await (await w.lookups(f.merge)).ghcrImage()).previewTag).toBe(false);
  }, TIMEOUT);

  it("handoff is read from handoff-<tested>: a release for the source alone is not enough", async () => {
    const w = newWorld();
    const f = w.hotfixMerge();
    w.image(f.tip);
    w.releases = new Set([f.merge]);
    const lookups = await w.lookups(f.merge);
    expect((await lookups.ghcrImage()).handoff).toBe(false);
    expect(w.fetched.some((url) => url.endsWith(`handoff-${f.tip}`))).toBe(true);
    expect(w.fetched.some((url) => url.endsWith(`handoff-${f.merge}`))).toBe(false);

    w.releases = new Set([f.tip]);
    expect((await (await w.lookups(f.merge)).ghcrImage()).handoff).toBe(true);
  }, TIMEOUT);
});

// --- the evidence: which branch the image was built from -------------------------

describe("evidenceAgeDays for a commit reached through a merge", () => {
  const platforms = (a, b) => JSON.stringify({ "linux/amd64": { config: { Labels: a } }, "linux/arm64": { config: { Labels: b } } });
  const labels = (sha, branch) => ({ [REVISION_LABEL]: sha, [BRANCH_LABEL]: branch });
  // The image's branch is put on the remote at the tip, so the branch check can only pass; a refusal is the label's.
  const run = async (inspect) => {
    const w = newWorld();
    const f = w.hotfixMerge();
    const answer = inspect(f.tip);
    w.image(f.tip, answer, { push: false });
    const named = typeof answer === "string" ? new RegExp(`"${BRANCH_LABEL}":"([^"]+)"`, "u").exec(answer)?.[1] : undefined;
    try {
      w.pushBranch(named ?? "hotfix/fix-2179", f.tip);
    } catch {
      // a name git itself refuses cannot be on the remote
    }
    const lookups = await w.lookups(f.merge);
    return { w, f, lookups };
  };

  const accepted = [
    ["a single image config from a hotfix branch", (sha) => labelsJson(sha, "hotfix/fix-2179"), "hotfix/fix-2179"],
    ["a single image config from preview", (sha) => labelsJson(sha, "preview"), "preview"],
    ["two platforms that agree", (sha) => platforms(labels(sha, "hotfix/a"), labels(sha, "hotfix/a")), "hotfix/a"],
    ["a branch name with letters, digits, dot, underscore and dash", (sha) => labelsJson(sha, "hotfix/Fix_2179.v1-b"), "hotfix/Fix_2179.v1-b"],
  ];
  for (const [name, inspect, branch] of accepted) {
    it(`accepts ${name} and runs the verifier with that branch`, async () => {
      const { w, f, lookups } = await run(inspect);
      await lookups.evidenceAgeDays();
      const env = w.verifierEnv();
      expect(env).toContain(`ORBIT_REF=${branch}`);
      expect(env).toContain(`ORBIT_COMMIT=${f.tip}`);
      expect(env).toContain(`ORBIT_DIGEST=${digestOf(f.tip)}`);
      expect(env).toContain(`ORBIT_IMAGE=${IMAGE}`);
    }, TIMEOUT);
  }

  it("reads the label without pulling, by digest, asking for the JSON image config", async () => {
    const { w, f, lookups } = await run((sha) => labelsJson(sha, "hotfix/x"));
    await lookups.evidenceAgeDays();
    const lines = w.dockerLog().split("\n").filter(Boolean);
    expect(lines).toContain(`buildx imagetools inspect --format {{json .Image}} ${IMAGE}@${digestOf(f.tip)}`);
    expect(lines.some((line) => /^(pull|run|save|load|image pull)\b/u.test(line))).toBe(false);
  }, TIMEOUT);

  const refused = [
    ["no config at all", () => JSON.stringify({})],
    ["no labels", () => JSON.stringify({ config: {} })],
    ["no source-branch label", (sha) => JSON.stringify({ config: { Labels: { [REVISION_LABEL]: sha } } })],
    ["the branch main", (sha) => labelsJson(sha, "main")],
    ["the branch dev", (sha) => labelsJson(sha, "dev")],
    ["a feature branch", (sha) => labelsJson(sha, "feature/hotfix/x")],
    ["a branch with a deeper path (hotfix/team/x)", (sha) => labelsJson(sha, "hotfix/team/x")],
    ["a branch that climbs out (hotfix/../x)", (sha) => labelsJson(sha, "hotfix/../x")],
    ["a branch with a space", (sha) => labelsJson(sha, "hotfix/a b")],
    ["a branch with a semicolon", (sha) => labelsJson(sha, "hotfix/a;b")],
    ["a branch named hotfix/ with nothing after it", (sha) => labelsJson(sha, "hotfix/")],
    ["a branch named hotfix with no slash", (sha) => labelsJson(sha, "hotfix")],
    ["a branch that only begins with preview", (sha) => labelsJson(sha, "preview-2")],
    ["an empty branch label", (sha) => labelsJson(sha, "")],
    ["a revision label that is missing", () => JSON.stringify({ config: { Labels: { [BRANCH_LABEL]: "hotfix/x" } } })],
    ["a revision label naming another commit", () => labelsJson("1".repeat(40), "hotfix/x")],
    ["platforms that disagree on the branch", (sha) => platforms(labels(sha, "preview"), labels(sha, "hotfix/x"))],
    ["a platform without the branch label", (sha) => platforms(labels(sha, "hotfix/x"), { [REVISION_LABEL]: sha })],
    ["a platform with the wrong revision", (sha) => platforms(labels(sha, "hotfix/x"), labels("2".repeat(40), "hotfix/x"))],
    ["a platform whose branch is not allowed", (sha) => platforms(labels(sha, "hotfix/x"), labels(sha, "main"))],
    ["JSON that cannot be read", () => "this is not json"],
    ["an empty answer", () => ""],
    ["docker failing", () => null],
  ];
  for (const [name, inspect] of refused) {
    it(`throws, naming the image commit, and never runs the verifier: ${name}`, async () => {
      const { w, f, lookups } = await run(inspect);
      const message = await messageOf(lookups.evidenceAgeDays());
      expect(message).toContain(f.tip);
      expect(w.verifierEnv()).toBeNull();
    }, TIMEOUT);
  }

  it("a label problem does not change ghcrImage (it reads tags and releases only)", async () => {
    const { lookups } = await run(() => labelsJson("1".repeat(40), "main"));
    expect(await lookups.ghcrImage()).toEqual({ shaTag: true, previewTag: true, handoff: true });
  }, TIMEOUT);

  it("fails an evidence age past the window for a hotfix commit, as it does today (exit 13)", async () => {
    const old = new Date(Date.now() - TEN_DAYS_MS).toISOString().replace(/\.\d+Z$/u, "Z");
    const verifier = (days) => `#!/bin/bash\necho "recorded at ${days}"\nexit 13\n`;
    const w = newWorld();
    const f = w.hotfixMerge();
    w.image(f.tip);
    const fresh = new Date(Date.now() - TWO_DAYS_MS).toISOString().replace(/\.\d+Z$/u, "Z");
    const check = async (recorded, exit = 13) => {
      const lookups = await w.lookups(f.merge, "main", { verifier: verifier(recorded).replace("exit 13", `exit ${exit}`) });
      const readiness = await runReadiness({
        target: "main",
        repoDir: w.dir,
        lookups: { version: async () => "v1.2.3", ghcrImage: lookups.ghcrImage, evidenceAgeDays: lookups.evidenceAgeDays },
      });
      return readiness.results.find((result) => result.id === "evidence-window");
    };
    const stale = await check(old);
    expect(stale.ok).toBe(false);
    expect(stale.message).toMatch(/10\.\d days old, past the 7-day window/u);
    const recent = await check(fresh);
    expect(recent.ok).toBe(true);
  }, TIMEOUT);
});

// --- the readiness checks --------------------------------------------------------

describe("the ghcr-image check for a merge with no image reachable", () => {
  const ghcrCheck = async (build) => {
    const w = newWorld();
    const { source } = build(w);
    const lookups = await w.lookups(source);
    const readiness = await runReadiness({
      target: "main",
      repoDir: w.dir,
      lookups: { version: async () => "v1.2.3", ghcrImage: lookups.ghcrImage, evidenceAgeDays: lookups.evidenceAgeDays },
    });
    return readiness.results.find((result) => result.id === "ghcr-image");
  };

  it("still fails and names the missing image", async () => {
    const result = await ghcrCheck((w) => { const f = w.hotfixMerge(); return { source: f.merge }; });
    expect(result.ok).toBe(false);
    expect(result.message).toContain(":sha-");
  }, TIMEOUT);

  it("tells the operator to fix the publish run or restore the hotfix branch, and says nothing of :preview or the handoff", async () => {
    const result = await ghcrCheck((w) => { const f = w.hotfixMerge(); return { source: f.merge }; });
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/publish-from-gitlab/u);
    expect(result.message).toMatch(/restore/iu);
    expect(result.message).toMatch(/hotfix/u);
    expect(result.message).not.toMatch(/:preview|handoff/iu);
  }, TIMEOUT);

  it("passes for the same merge once the hotfix tip has its image", async () => {
    const result = await ghcrCheck((w) => { const f = w.hotfixMerge(); w.image(f.tip); return { source: f.merge }; });
    expect(result.ok).toBe(true);
  }, TIMEOUT);
});

// --- the source branch must still hold the tested commit ------------------------

describe("evidenceAgeDays asks the remote for the source branch when the tested commit was reached through a merge", () => {
  const BRANCH = "hotfix/fix-2179";
  const setup = () => {
    const w = newWorld();
    const f = w.hotfixMerge();
    w.image(f.tip, undefined, { push: false });
    return { w, f };
  };
  const refusedWith = async (w, f) => {
    const message = await messageOf((await w.lookups(f.merge)).evidenceAgeDays());
    expect(w.verifierEnv()).toBeNull();
    return message;
  };

  it("accepts the branch at the tested commit", async () => {
    const { w, f } = setup();
    w.pushBranch(BRANCH, f.tip);
    await (await w.lookups(f.merge)).evidenceAgeDays();
    expect(w.verifierEnv()).toContain(`ORBIT_COMMIT=${f.tip}`);
  }, TIMEOUT);

  it("accepts the branch at a later commit that has the tested commit as an ancestor", async () => {
    const { w, f } = setup();
    w.pushBranch(BRANCH, w.commit("later", [f.tip]));
    await (await w.lookups(f.merge)).evidenceAgeDays();
    expect(w.verifierEnv()).toContain(`ORBIT_COMMIT=${f.tip}`);
  }, TIMEOUT);

  it("refuses a missing branch, naming it and saying to restore it, because promote_stable refuses without it", async () => {
    const { w, f } = setup();
    w.pushBranch("hotfix/another", f.tip);
    const message = await refusedWith(w, f);
    expect(message).toContain(BRANCH);
    expect(message).toMatch(/restore/iu);
    expect(message).toContain(`git push -o ci.skip origin ${f.tip}:refs/heads/${BRANCH}`);
  }, TIMEOUT);

  it("refuses a branch at a commit that does not have the tested commit", async () => {
    const { w, f } = setup();
    w.pushBranch(BRANCH, f.base);
    const message = await refusedWith(w, f);
    expect(message).toContain(BRANCH);
    // Git refuses that push while the branch exists.
    expect(message).not.toMatch(/restore|git push/iu);
  }, TIMEOUT);

  it("never passes a branch whose tip this clone does not have", async () => {
    const { w, f } = setup();
    w.foreignBranch(BRANCH);
    await refusedWith(w, f);
  }, TIMEOUT);

  it("asks the remote about the branch the label names, not another", async () => {
    const w = newWorld();
    const f = w.hotfixMerge();
    w.image(f.tip, labelsJson(f.tip, "hotfix/named-by-label"), { push: false });
    w.pushBranch(BRANCH, f.tip);
    expect(await refusedWith(w, f)).toContain("hotfix/named-by-label");
    w.pushBranch("hotfix/named-by-label", f.tip);
    await (await w.lookups(f.merge)).evidenceAgeDays();
    expect(w.verifierEnv()).toContain("ORBIT_REF=hotfix/named-by-label");
  }, TIMEOUT);

  it("asks nothing about branches for an ordinary tip: the remote is never reached", async () => {
    const w = newWorld();
    const f = w.hotfixMerge();
    w.image(f.merge, null); // no remote exists: any ls-remote would fail
    await (await w.lookups(f.merge)).evidenceAgeDays();
    expect(w.verifierEnv()).toContain("ORBIT_REF=preview");
  }, TIMEOUT);
});

// --- a registry error is not "no image" -----------------------------------------

describe("a registry error on a lookup", () => {
  const errors = [
    "ERROR: failed to authorize: failed to fetch anonymous token: unexpected status: 403 Forbidden",
    "ERROR: ghcr.io/tomlawesome/orbit:sha-x: 429 Too Many Requests",
  ];
  for (const text of errors) {
    it(`rejects both lookups and never asks for the parent: ${text.slice(0, 40)}`, async () => {
      const w = newWorld();
      const f = w.hotfixMerge();
      w.image(f.tip);
      w.dockerError(`${IMAGE}:sha-${f.merge}`, `${text}\n`);
      const lookups = await w.lookups(f.merge);
      await expect(lookups.ghcrImage()).rejects.toThrow();
      await expect(lookups.evidenceAgeDays()).rejects.toThrow();
      expect(w.dockerLog()).not.toContain(f.tip);
      expect(w.verifierEnv()).toBeNull();
    }, TIMEOUT);
  }

  it("does the same at the first hop of a chain, never asking the tip below it", async () => {
    const w = newWorld();
    const f = w.chain(2);
    w.image(f.tip);
    w.dockerError(`${IMAGE}:sha-${f.merges[0]}`, "ERROR: failed to authorize: 403 Forbidden\n");
    const lookups = await w.lookups(f.source);
    await expect(lookups.ghcrImage()).rejects.toThrow();
    await expect(lookups.evidenceAgeDays()).rejects.toThrow();
    expect(w.dockerLog()).not.toContain(`sha-${f.tip}`);
  }, TIMEOUT);

  it("reads the same lookup as 'no image' when the registry says not found, and goes on to the parent", async () => {
    const w = newWorld();
    const f = w.hotfixMerge();
    w.image(f.tip);
    const lookups = await w.lookups(f.merge);
    expect((await lookups.ghcrImage()).shaTag).toBe(true);
    expect(w.dockerLog()).toContain(`sha-${f.merge}`);
    expect(w.dockerLog()).toContain(`sha-${f.tip}`);
  }, TIMEOUT);
});
