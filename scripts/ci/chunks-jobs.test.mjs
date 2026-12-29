/**
 * scripts/ci/chunks-jobs.mjs (ai/orbit#2128, step 4): writes ci/chunks-jobs.yml,
 * one job per chunk in ci/chunks-manifest.yml. Written from the specification
 * (rules 1 to 10 of "chunks-jobs.mjs" in the step-4 spec), through the CLI and
 * the file it writes. Drives the real script as a child process with the
 * working directory set to a throwaway repository: `git init` and `git add`
 * only, no commit (the script reads `git ls-files`).
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "chunks-jobs.mjs");
const roots = [];

const INSTALL = "env -u GHCR_PUBLISH_TOKEN -u GITLAB_RELEASE_TOKEN pnpm install --frozen-lockfile";

const manifestFor = (chunks) => `version: 1
go_modules: []
test_files:
  - "src/**/*.test.ts"
  - "scripts/**/*.test.mjs"
  - "tests/integration/**/*.test.ts"
chunks:
${chunks
  .map(
    (c) => `  "${c.name}":
    tests:
      paths: [${c.tests.map((t) => `"${t}"`).join(", ")}]
    inputs:
      paths: []
${c.uses ? `    uses: [${c.uses.map((u) => `"${u}"`).join(", ")}]\n` : ""}    tools: [${(c.tools ?? ["node"]).join(", ")}]
    release: ${c.release ?? true}
${c.always === undefined ? "" : `    always: ${c.always}\n`}${c.maxAge === undefined ? "" : `    max_record_age_days: ${c.maxAge}\n`}`,
  )
  .join("")}`;

const DEFAULT_CHUNKS = [
  // The two node chunks hand on coverage files, so each has max_record_age_days (#2181).
  { name: "test:node:a", tests: ["src/a/**/*.test.ts"], maxAge: 25 },
  { name: "test:node:b", tests: ["src/b/*.test.ts", "scripts/tool.test.mjs"], maxAge: 25 },
  { name: "test:integration:x", tests: ["tests/integration/**/*.test.ts"], uses: ["test:node:a"] },
];

// Chunk b holds only node:test files once its vitest file switches, so it writes no coverage blob.
const VITEST_TEST = 'import { it } from "vitest";\nit("t", () => {});\n';
const NODE_TEST = 'import { test } from "node:test";\ntest("t", () => {});\n';

const FILES = {
  "package.json": '{"name":"fx","private":true}\n',
  "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
  "src/a/one.test.ts": VITEST_TEST,
  "src/a/deep/two.test.ts": VITEST_TEST,
  "src/b/three.test.ts": VITEST_TEST,
  "scripts/tool.test.mjs": NODE_TEST,
  "tests/integration/db.test.ts": VITEST_TEST,
};

// The commit of agent-infra's chunks template that .gitlab-ci.yml and the jobs file both include (#2128 step 3).
const PIN = "c89ae490e70c1bcece719aefd8714dbdbdfeb9aa";
const OTHER_PIN = "1111111111111111111111111111111111111111";
// .gitlab-ci.yml as step 3 has it: the template include, and fast_coverage waiting on chunks:run only (it names no
// chunk). The list only sets the count of coverage chunks, CHUNK_COVERAGE_BLOBS.
const gitlabCi = (coverage, pin = PIN) => `include:
  - project: ai/agent-infra
    ref: ${pin}
    file: scripts/chunks/ci-template.yml
stages: [fast]
fast_coverage:
  stage: fast
  needs:
    - job: "chunks:run"
      artifacts: false
  variables:
    CHUNK_COVERAGE_BLOBS: "${coverage.length}"
  script:
    - echo coverage
`;

const ONLY_A = gitlabCi(["test:node:a"]);

function fixture({ chunks = DEFAULT_CHUNKS, files = {}, ci = gitlabCi(["test:node:a", "test:node:b"]) } = {}) {
  const root = mkdtempSync(join(tmpdir(), "chunks-jobs-"));
  roots.push(root);
  const all = { ...FILES, ...files, "ci/chunks-manifest.yml": manifestFor(chunks), ".gitlab-ci.yml": ci };
  for (const [p, c] of Object.entries(all)) {
    if (c === null) continue;
    mkdirSync(dirname(join(root, p)), { recursive: true });
    writeFileSync(join(root, p), c);
  }
  const git = (...a) => spawnSync("/usr/bin/git", a, { cwd: root, encoding: "utf8" });
  git("init", "-q");
  git("add", "-A"); // the generator reads `git ls-files`; a commit is not needed
  return root;
}

function run(root, ...args) {
  const r = spawnSync("node", [SCRIPT, ...args], { cwd: root, encoding: "utf8", timeout: 60000 });
  return { code: r.status, out: r.stdout ?? "", err: r.stderr ?? "", both: (r.stdout ?? "") + (r.stderr ?? "") };
}

const jobsPath = (root) => join(root, "ci/chunks-jobs.yml");
function generate(opts) {
  const root = fixture(opts);
  const r = run(root);
  expect(r.code, r.both).toBe(0);
  return { root, text: readFileSync(jobsPath(root), "utf8") };
}

const RESERVED = new Set(["include", "stages", "variables", "default", "workflow", "image", "services", "cache", "before_script", "after_script"]);
/** Top-level keys of the jobs file, in order, with the text of each. */
function topLevel(text) {
  const out = [];
  const lines = text.split("\n");
  let cur = null;
  for (const line of lines) {
    const m = /^("(?:[^"\\]|\\.)*"|[^\s#"].*?):(?=\s|$)/.exec(line);
    if (m) {
      const name = m[1].startsWith('"') ? JSON.parse(m[1]) : m[1];
      cur = { name, text: line };
      out.push(cur);
    } else if (cur) cur.text += "\n" + line;
  }
  return out;
}
// `chunks:kit` is the chunks template's own job (#2128 step 3, point 7: this file only gives it a runner tag), not a chunk.
const HELPER = "chunks:kit";
const allJobs = (text) => topLevel(text).filter((k) => !k.name.startsWith(".") && !RESERVED.has(k.name));
const jobs = (text) => allJobs(text).filter((k) => k.name !== HELPER);
const jobOf = (text, name) => jobs(text).find((j) => j.name === name);

afterAll(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

describe("1. one job per chunk", () => {
  it("names the jobs exactly as the chunks, in manifest order, and has no others", () => {
    const { text } = generate();
    expect(jobs(text).map((j) => j.name)).toEqual(DEFAULT_CHUNKS.map((c) => c.name));
    expect(allJobs(text).map((j) => j.name)).toEqual([HELPER, ...DEFAULT_CHUNKS.map((c) => c.name)]);
  });
  it("follows the manifest order when it is not alphabetical", () => {
    const chunks = [...DEFAULT_CHUNKS].reverse().map((c) => ({ ...c, uses: undefined }));
    const { text } = generate({ chunks });
    expect(jobs(text).map((j) => j.name)).toEqual(chunks.map((c) => c.name));
  });
  it("a single-chunk manifest gives a single job", () => {
    const { text } = generate({
      chunks: [DEFAULT_CHUNKS[0]],
      ci: gitlabCi(["test:node:a"]),
      files: { "src/b/three.test.ts": null, "scripts/tool.test.mjs": null, "tests/integration/db.test.ts": null },
    });
    expect(jobs(text).map((j) => j.name)).toEqual(["test:node:a"]);
  });
});

describe("2. each job runs exactly its chunk's files", () => {
  it("names every file its patterns match, and none that another chunk owns", () => {
    const { text } = generate();
    const a = jobOf(text, "test:node:a").text;
    expect(a).toContain("src/a/one.test.ts");
    expect(a).toContain("src/a/deep/two.test.ts");
    expect(a).not.toContain("src/b/three.test.ts");
    expect(a).not.toContain("scripts/tool.test.mjs");
    expect(a).not.toContain("tests/integration/db.test.ts");
    const b = jobOf(text, "test:node:b").text;
    expect(b).toContain("src/b/three.test.ts");
    expect(b).toContain("scripts/tool.test.mjs");
    expect(b).not.toContain("src/a/one.test.ts");
    const x = jobOf(text, "test:integration:x").text;
    expect(x).toContain("tests/integration/db.test.ts");
    expect(x).not.toContain("src/a/one.test.ts");
  });
  it("a new tracked file a pattern claims is run by that job", () => {
    const { text } = generate({ files: { "src/a/deep/er/new.test.ts": VITEST_TEST } });
    expect(jobOf(text, "test:node:a").text).toContain("src/a/deep/er/new.test.ts");
  });
  it("an untracked file is not run", () => {
    const root = fixture();
    writeFileSync(join(root, "src/a/untracked.test.ts"), VITEST_TEST);
    expect(run(root).code).toBe(0);
    expect(readFileSync(jobsPath(root), "utf8")).not.toContain("untracked.test.ts");
  });
  it("a node:test file runs under node --test and a vitest file does not", () => {
    const { text } = generate();
    expect(text).toContain("node --test");
    const b = jobOf(text, "test:node:b").text;
    expect(b).toContain("scripts/tool.test.mjs");
  });
  it("the output differs only by how the file is run when a file switches to node:test", () => {
    const base = generate().text;
    const switched = generate({ files: { "src/b/three.test.ts": NODE_TEST }, ci: ONLY_A }).text;
    expect(switched).not.toBe(base);
    expect(jobOf(switched, "test:node:b").text).toContain("src/b/three.test.ts");
  });
  it("accepts a node:test import in single quotes", () => {
    const base = generate().text;
    const sq = generate({ files: { "src/b/three.test.ts": "import { test } from 'node:test';\ntest('t', () => {});\n" }, ci: ONLY_A }).text;
    const dq = generate({ files: { "src/b/three.test.ts": NODE_TEST }, ci: ONLY_A }).text;
    expect(sq).toBe(dq);
    expect(sq).not.toBe(base);
  });
  it("a vitest file whose string names node:test does not import it and runs under vitest", () => {
    const stringy = "import { it } from \"vitest\";\nconst NODE_TEST = 'import { test } from \"node:test\";';\nit(\"t\", () => {});\n";
    const base = generate().text;
    const { text } = generate({ files: { "src/a/one.test.ts": stringy } });
    expect(text).toBe(base);
    const b = jobOf(text, "test:node:a").text;
    const nodeLine = b.split("\n").find((l) => l.includes("node --test")) ?? "";
    expect(nodeLine).not.toContain("src/a/one.test.ts");
    expect(b).toContain("src/a/one.test.ts");
  });
  it("an integration chunk runs under the integration Vitest project", () => {
    const { text } = generate();
    // What a job really runs: its own script lines plus the anchors its `*alias` entries point at.
    const anchorBody = (name) => {
      const lines = text.split("\n");
      const at = lines.findIndex((l) => new RegExp(`^\\s*[\\w-]+: &${name}(\\s|$)`, "u").test(l));
      expect(at, `no anchor &${name} in the generated file`).toBeGreaterThan(-1);
      const indent = /^\s*/u.exec(lines[at])[0].length;
      const body = [];
      for (const l of lines.slice(at + 1)) {
        if (l.trim() !== "" && /^\s*/u.exec(l)[0].length <= indent) break;
        body.push(l);
      }
      return body.join("\n");
    };
    const executed = (jobText) => {
      const aliases = [...jobText.matchAll(/^\s*- \*(\w+)\s*$/gmu)].map((m) => m[1]);
      return [jobText, ...aliases.map(anchorBody)].join("\n");
    };
    const vitestLines = (code) => code.split("\n").filter((l) => /vitest run/u.test(l) && !/^\s*#/u.test(l));
    const integration = vitestLines(executed(jobOf(text, "test:integration:x").text));
    expect(integration.length).toBeGreaterThan(0);
    for (const l of integration) expect(l).toMatch(/vitest run --project integration /u);
    const node = executed(jobOf(text, "test:node:a").text);
    expect(vitestLines(node).length).toBeGreaterThan(0);
    expect(node).not.toMatch(/--project integration/u);
  });
  it("every test file the manifest's test_files match is run by exactly one job", () => {
    const { text } = generate();
    for (const f of ["src/a/one.test.ts", "src/a/deep/two.test.ts", "src/b/three.test.ts", "scripts/tool.test.mjs", "tests/integration/db.test.ts"]) {
      const owners = jobs(text).filter((j) => j.text.includes(f));
      expect(owners.length, f).toBe(1);
    }
  });
});

describe("3. Vitest collection is compared with the list", () => {
  it("the output lists collection via Vitest and fails on a difference", () => {
    const { text } = generate();
    expect(text).toMatch(/vitest[^\n]*\blist\b/);
    expect(text).toMatch(/exit 1|process\.exit\(1\)/);
  });
  it("compares in both directions (a missing file and an extra one)", () => {
    const { text } = generate();
    expect(text).toMatch(/would not run|missing|not collected/i);
    expect(text).toMatch(/also run|extra|unexpected/i);
  });
});

describe("4. install", () => {
  it("installs with exactly the stripped-token command, and no other pnpm install", () => {
    const { text } = generate();
    expect(text).toContain(INSTALL);
    const lines = text.split("\n").filter((l) => /pnpm install/.test(l) && !/^\s*#/.test(l));
    expect(lines.length).toBeGreaterThan(0);
    for (const l of lines) expect(l, l).toContain(INSTALL);
  });
});

describe("5. uses and empty tests", () => {
  it("a chunk with uses needs each provider with artifacts: false", () => {
    const { text } = generate();
    const x = jobOf(text, "test:integration:x").text;
    expect(x).toMatch(/needs:/);
    expect(x).toMatch(/job:\s*"?test:node:a"?\s*\n\s*artifacts:\s*false/);
  });
  it("each of several providers is needed with artifacts: false", () => {
    const chunks = [
      DEFAULT_CHUNKS[0],
      DEFAULT_CHUNKS[1],
      { name: "test:integration:x", tests: ["tests/integration/**/*.test.ts"], uses: ["test:node:a", "test:node:b"] },
    ];
    const { text } = generate({ chunks });
    const x = jobOf(text, "test:integration:x").text;
    expect(x).toMatch(/job:\s*"?test:node:a"?\s*\n\s*artifacts:\s*false/);
    expect(x).toMatch(/job:\s*"?test:node:b"?\s*\n\s*artifacts:\s*false/);
  });
  it("a chunk without uses has no needs", () => {
    const { text } = generate();
    expect(jobOf(text, "test:node:a").text).not.toMatch(/needs:/);
    expect(jobOf(text, "test:node:b").text).not.toMatch(/needs:/);
  });
  it("refuses a chunk with empty tests, naming it, and writes nothing", () => {
    const chunks = [...DEFAULT_CHUNKS, { name: "build:image", tests: [] }];
    const root = fixture({ chunks });
    const r = run(root);
    expect(r.code).not.toBe(0);
    expect(r.both).toContain("build:image");
    expect(existsSync(jobsPath(root))).toBe(false);
  });
  it("--check also refuses a chunk with empty tests", () => {
    const chunks = [...DEFAULT_CHUNKS, { name: "build:image", tests: [] }];
    const r = run(fixture({ chunks }), "--check");
    expect(r.code).not.toBe(0);
    expect(r.both).toContain("build:image");
  });
});

describe("6. no parallel, retry only for runner faults", () => {
  it("has no parallel: key", () => {
    expect(generate().text).not.toMatch(/^\s*parallel:/m);
  });
  it("retries on runner faults only", () => {
    const { text } = generate();
    expect(text).toContain("runner_system_failure");
    expect(text).not.toContain("script_failure");
    expect(text).not.toMatch(/when:\s*always/);
  });

  // #2134 D-F13/D-F11: a hung chunk (stuck_or_timeout_failure) ran three times.
  // Every retry list is the reasons of `default:` in .gitlab-ci.yml, read from
  // that file; the number of retries stays 2.
  const retryBlocks = (text) =>
    [...text.matchAll(/^( *)retry:[ \t]*\n\1 {2}max:[ \t]*(\d+)[ \t]*\n\1 {2}when:[ \t]*(\[[^\]\n]*\]|(?:\n\1 {4}- .*)+)/gmu)].map((m) => ({
      max: Number(m[2]),
      when: m[3].replace(/[[\]\n-]/gu, " ").split(/[\s,]+/u).filter(Boolean),
    }));
  const defaultRetryWhen = () => {
    const ci = readFileSync(new URL("../../.gitlab-ci.yml", import.meta.url), "utf8").replaceAll("\r\n", "\n");
    const block = /^default:\n((?: .*\n|\n)*)/mu.exec(ci)?.[1] ?? "";
    const m = /^ {2}retry:[ \t]*\n {4}max:[ \t]*\d+[ \t]*\n {4}when:[ \t]*(\[[^\]\n]*\]|(?:\n {6}- .*)+)/mu.exec(block);
    expect(m, "no `retry:` with max and when under `default:` in .gitlab-ci.yml").not.toBeNull();
    return m[1].replace(/[[\]\n-]/gu, " ").split(/[\s,]+/u).filter(Boolean);
  };
  const sameList = (a, b) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());

  it("the default's retry list is the three reasons the specification names (guard)", () => {
    expect(defaultRetryWhen().sort()).toEqual(["runner_system_failure", "scheduler_failure", "stale_schedule"]);
  });
  it.each([
    ["the generated file", () => generate().text],
    ["the committed ci/chunks-jobs.yml", () => readFileSync(new URL("../../ci/chunks-jobs.yml", import.meta.url), "utf8")],
  ])("%s: every retry list is exactly the default's, with max 2 (#2134)", (_label, read) => {
    const text = read();
    const blocks = retryBlocks(text);
    expect(blocks.length).toBeGreaterThan(0);
    const wanted = defaultRetryWhen();
    for (const b of blocks) {
      expect(b.max).toBe(2);
      expect(sameList(b.when, wanted), `retry when: ${b.when.join(", ")}; the default has ${wanted.join(", ")}`).toBe(true);
    }
    expect(text).not.toContain("stuck_or_timeout_failure");
  });
  it("a job that sets its own retry never retries a script failure", () => {
    for (const j of jobs(generate().text)) expect(j.text).not.toContain("script_failure");
  });
});

describe("7. images and services are pinned by digest", () => {
  it("every image and service name carries a sha256 digest", () => {
    const { text } = generate();
    const refs = [];
    const lines = text.split("\n");
    let parent = null;
    let parentIndent = -1;
    lines.forEach((l, idx) => {
      const ind = l.length - l.trimStart().length;
      const m = /^\s*(?:- )?([A-Za-z_]+):\s*(.*)$/.exec(l);
      if (!m) return;
      if (m[2] === "" || m[2] === "&x") {
        parent = m[1];
        parentIndent = ind;
      }
      if (m[1] === "image" && m[2] && !m[2].startsWith("*")) refs.push([idx + 1, m[2]]);
      if (m[1] === "name" && (parent === "image" || parent === "services") && ind > parentIndent) refs.push([idx + 1, m[2]]);
    });
    expect(refs.length).toBeGreaterThan(0);
    for (const [n, v] of refs) expect(v, `line ${n}`).toMatch(/@sha256:[0-9a-f]{64}/);
  });
  it("the integration job's database service is pinned", () => {
    const { text } = generate();
    expect(text).toMatch(/postgres:[^\s"]*@sha256:[0-9a-f]{64}/);
  });
});

describe("8. deterministic", () => {
  it("two runs on one tree write byte-identical output", () => {
    const { root, text } = generate();
    expect(run(root).code).toBe(0);
    expect(readFileSync(jobsPath(root), "utf8")).toBe(text);
  });
  it("two identical fixture trees give identical output", () => {
    expect(generate().text).toBe(generate().text);
  });
  it("does not depend on the order files were added to git", () => {
    const a = generate().text;
    const root = fixture();
    spawnSync("/usr/bin/git", ["rm", "-r", "-q", "--cached", "."], { cwd: root });
    for (const f of Object.keys(FILES).reverse().concat(["ci/chunks-manifest.yml", ".gitlab-ci.yml"])) {
      spawnSync("/usr/bin/git", ["add", f], { cwd: root });
    }
    expect(run(root).code).toBe(0);
    expect(readFileSync(jobsPath(root), "utf8")).toBe(a);
  });
});

describe("9. --check", () => {
  const coverageNeeds = (text) =>
    jobs(text)
      .filter((j) => j.text.includes(".vitest/blob") || /blob/.test(j.text))
      .map((j) => j.name);
  // #2128 step 3: fast_coverage names no chunk, so --check no longer holds its `needs:` to the chunks.
  const generated = () => {
    const { root, text } = generate();
    writeFileSync(join(root, ".gitlab-ci.yml"), gitlabCi(coverageNeeds(text)));
    return { root, text };
  };

  it("exits 0 when the jobs file is current and both includes name the same commit", () => {
    const { root, text } = generated();
    expect(coverageNeeds(text).length).toBeGreaterThan(0);
    const r = run(root, "--check");
    expect(r.code, r.both).toBe(0);
  });
  it("fails when the jobs file does not exist", () => {
    const r = run(fixture(), "--check");
    expect(r.code).not.toBe(0);
    expect(r.both).toContain("chunks-jobs.yml");
  });
  it("fails when the jobs file was edited", () => {
    const { root, text } = generated();
    writeFileSync(jobsPath(root), text + "# edit\n");
    expect(run(root, "--check").code).not.toBe(0);
  });
  it("a new test file that a chunk's pattern claims fails --check until regenerated", () => {
    const { root } = generated();
    expect(run(root, "--check").code).toBe(0);
    writeFileSync(join(root, "src/a/added.test.ts"), VITEST_TEST);
    spawnSync("/usr/bin/git", ["add", "src/a/added.test.ts"], { cwd: root });
    expect(run(root, "--check").code).not.toBe(0);
    expect(run(root).code).toBe(0);
    expect(readFileSync(jobsPath(root), "utf8")).toContain("src/a/added.test.ts");
    expect(run(root, "--check").code).toBe(0);
  });
  it("--check does not rewrite the jobs file", () => {
    const { root, text } = generate();
    writeFileSync(jobsPath(root), text + "# edit\n");
    run(root, "--check");
    expect(readFileSync(jobsPath(root), "utf8")).toBe(text + "# edit\n");
  });

  // Point 2: the two includes of the template must name one commit.
  it("2: fails when .gitlab-ci.yml includes the template at another commit than the jobs file does", () => {
    const { root, text } = generated();
    expect(text).toContain(PIN);
    writeFileSync(join(root, ".gitlab-ci.yml"), gitlabCi(coverageNeeds(text), OTHER_PIN));
    const r = run(root, "--check");
    expect(r.code, r.both).not.toBe(0);
    expect(r.both).toMatch(/include|commit|ref/i);
  });

  // Point 2 (clarified): each include is read with its keys in any order, quoted or not, with a trailing comment.
  const SHAPES = {
    "a trailing comment on the ref": (pin) => `ref: ${pin} # the pinned commit`,
    "a double-quoted ref": (pin) => `ref: "${pin}"`,
    "a single-quoted ref": (pin) => `ref: '${pin}'`,
  };
  const ciWith = (coverage, refLine, { reorder = false } = {}) => {
    const include = reorder
      ? `include:\n  - file: scripts/chunks/ci-template.yml\n    ${refLine}\n    project: ai/agent-infra\n`
      : `include:\n  - project: ai/agent-infra\n    ${refLine}\n    file: scripts/chunks/ci-template.yml\n`;
    return gitlabCi(coverage).replace(/^include:\n(?: {2,}.*\n){3}/mu, include);
  };
  const shapeCases = [
    ...Object.entries(SHAPES).map(([label, line]) => [label, line, {}]),
    ["the keys in another order", (pin) => `ref: ${pin}`, { reorder: true }],
  ];
  for (const [label, line, opts] of shapeCases) {
    it(`2: ${label}: the same commit passes`, () => {
      const { root, text } = generated();
      writeFileSync(join(root, ".gitlab-ci.yml"), ciWith(coverageNeeds(text), line(PIN), opts));
      const r = run(root, "--check");
      expect(r.code, r.both).toBe(0);
    });
    it(`2: ${label}: commits that differ fail`, () => {
      const { root, text } = generated();
      writeFileSync(join(root, ".gitlab-ci.yml"), ciWith(coverageNeeds(text), line(OTHER_PIN), opts));
      const r = run(root, "--check");
      expect(r.code, r.both).not.toBe(0);
      expect(r.both).toContain(OTHER_PIN);
    });
  }
  it("2: an include of the template with no readable ref fails and names the file", () => {
    const { root, text } = generated();
    const noRef = gitlabCi(coverageNeeds(text)).replace(/^ {4}ref: .*\n/mu, "");
    expect(noRef).not.toMatch(/ref:/u);
    writeFileSync(join(root, ".gitlab-ci.yml"), noRef);
    const r = run(root, "--check");
    expect(r.code, r.both).not.toBe(0);
    expect(r.both).toContain(".gitlab-ci.yml");
  });

  // Point 9: a coverage chunk is a node chunk with Vitest files; it must be run on every release pipeline's
  // plan, never forced to run (always) and never left out of a release.
  const withChunks = (chunks) => run(fixture({ chunks }), "--check");
  const A = DEFAULT_CHUNKS[0];
  const X = DEFAULT_CHUNKS[2];

  it("9: fails, naming the chunk, when a coverage chunk is always: true", () => {
    const r = withChunks([{ ...A, always: true }, DEFAULT_CHUNKS[1], X]);
    expect(r.code, r.both).not.toBe(0);
    expect(r.both).toContain("test:node:a");
  });
  it("9: fails, naming the chunk, when a coverage chunk is release: false", () => {
    const r = withChunks([A, { ...DEFAULT_CHUNKS[1], release: false }, X]);
    expect(r.code, r.both).not.toBe(0);
    expect(r.both).toContain("test:node:b");
  });
  it("9: fails, naming the coverage chunk, when an always chunk uses it", () => {
    const r = withChunks([A, DEFAULT_CHUNKS[1], { ...X, always: true, uses: ["test:node:a"] }]);
    expect(r.code, r.both).not.toBe(0);
    expect(r.both).toContain("test:node:a");
  });
  it("9: an always chunk that writes no coverage and uses no coverage chunk is accepted", () => {
    const { root, text } = generate({ chunks: [A, DEFAULT_CHUNKS[1], { ...X, always: true, uses: [] }] });
    writeFileSync(join(root, ".gitlab-ci.yml"), gitlabCi(coverageNeeds(text)));
    const r = run(root, "--check");
    expect(r.code, r.both).toBe(0);
  });
  it("9: a coverage chunk that is not always, is in a release, and is used only by chunks that are not always, is accepted", () => {
    const { root, text } = generate({ chunks: [A, DEFAULT_CHUNKS[1], { ...X, always: false, uses: ["test:node:a"] }] });
    writeFileSync(join(root, ".gitlab-ci.yml"), gitlabCi(coverageNeeds(text)));
    const r = run(root, "--check");
    expect(r.code, r.both).toBe(0);
  });

  // #2181: a chunk that hands on coverage files (the generator's own CHUNK_COVERAGE "true") needs
  // max_record_age_days, a whole number from 1 to 29: the files are kept 30 days, and a record
  // older than the key is not trusted, so the chunk runs again before its files are gone.
  describe("#2181: max_record_age_days on every coverage chunk", () => {
    // The jobs file is written from a manifest that has every key (the key is in no job), then --check reads the
    // manifest under test: whatever fails is the key, whether or not the generator itself also refuses it.
    const checked = (chunks) => {
      const { root, text } = generate({ chunks: chunks.map((c) => ({ ...c, maxAge: 25 })) });
      writeFileSync(join(root, "ci/chunks-manifest.yml"), manifestFor(chunks));
      writeFileSync(join(root, ".gitlab-ci.yml"), gitlabCi(coverageNeeds(text)));
      return { root, text, r: run(root, "--check") };
    };
    const [CA, CB, CX] = DEFAULT_CHUNKS;

    it("a coverage chunk with no max_record_age_days fails --check, naming the chunk and the key", () => {
      const { r } = checked([{ ...CA, maxAge: undefined }, CB, CX]);
      expect(r.code, r.both).not.toBe(0);
      expect(r.both).toContain("test:node:a");
      expect(r.both).toContain("max_record_age_days");
    });
    it("every coverage chunk is named when several lack the key", () => {
      const { r } = checked([{ ...CA, maxAge: undefined }, { ...CB, maxAge: undefined }, CX]);
      expect(r.code, r.both).not.toBe(0);
      expect(r.both).toContain("test:node:a");
      expect(r.both).toContain("test:node:b");
    });
    it("a chunk that hands on no coverage needs no key: the integration chunk and a node:test-only chunk pass without", () => {
      // chunk b switches to node:test files only, so it writes no coverage and its key may go.
      const files = { "src/b/three.test.ts": NODE_TEST };
      const { root, text } = generate({ chunks: [CA, { ...CB, maxAge: undefined }, CX], files, ci: ONLY_A });
      expect(jobOf(text, "test:node:b").text).toContain('CHUNK_COVERAGE: "false"');
      expect(jobOf(text, "test:node:a").text).toContain('CHUNK_COVERAGE: "true"');
      writeFileSync(join(root, ".gitlab-ci.yml"), gitlabCi(["test:node:a"]));
      const r = run(root, "--check");
      expect(r.code, r.both).toBe(0);
      expect(CX.maxAge).toBeUndefined();
    });
    it("a chunk that turns into a coverage chunk (a vitest file is added) now needs the key", () => {
      // Same manifest, no key on chunk b: green while b holds only node:test files, red once it holds a vitest file.
      const files = { "src/b/three.test.ts": NODE_TEST };
      const chunks = [CA, { ...CB, maxAge: undefined }, CX];
      const green = generate({ chunks, files, ci: ONLY_A });
      writeFileSync(join(green.root, ".gitlab-ci.yml"), gitlabCi(["test:node:a"]));
      expect(run(green.root, "--check").code).toBe(0);
      const red = checked(chunks);
      expect(red.r.code, red.r.both).not.toBe(0);
      expect(red.r.both).toContain("test:node:b");
    });
    for (const ok of [1, 10, 25, 29]) {
      it(`accepts ${ok}`, () => {
        const { r } = checked([{ ...CA, maxAge: ok }, CB, CX]);
        expect(r.code, r.both).toBe(0);
      });
    }
    // Below the files' 30 days, and whole: 0, 30 and more, fractions, text and a negative number are refused.
    for (const bad of ["0", "30", "31", "3650", "-5", "2.5", "abc", '""', "null", "25d"]) {
      it(`refuses ${bad}, naming the chunk and the key`, () => {
        const { r } = checked([{ ...CA, maxAge: bad }, CB, CX]);
        expect(r.code, r.both).not.toBe(0);
        expect(r.both).toContain("test:node:a");
        expect(r.both).toContain("max_record_age_days");
      });
    }
    it("the key changes nothing in the jobs file: it feeds no chunk's record", () => {
      // Fingerprints hash the manifest entry and the job definition; max_record_age_days is in neither, so
      // the generated jobs must not carry it, and a new value must not move a byte.
      const low = generate({ chunks: [{ ...CA, maxAge: 5 }, { ...CB, maxAge: 5 }, CX] }).text;
      const high = generate({ chunks: [{ ...CA, maxAge: 29 }, { ...CB, maxAge: 29 }, CX] }).text;
      expect(low).toBe(high);
      expect(low).not.toContain("max_record_age_days");
    });
    it("the key stays below the expire_in the generator writes on the coverage files", () => {
      const { text } = generate();
      const days = Number(/expire_in:\s*(\d+) days/.exec(jobOf(text, "test:node:a").text)?.[1]);
      expect(days).toBe(30);
      for (const c of [CA, CB]) expect(c.maxAge).toBeLessThan(days);
    });
  });
});

describe("8. coverage files are kept 30 days (step 3, point 8)", () => {
  const artifactsOf = (jobText) => {
    const lines = jobText.split("\n");
    const at = lines.findIndex((line) => /^ {2}artifacts:/.test(line));
    if (at < 0) return "";
    const body = [];
    for (const line of lines.slice(at + 1)) {
      if (/^ {2}\S/.test(line)) break;
      body.push(line);
    }
    return body.join("\n");
  };

  it("a chunk that writes coverage keeps its blob 30 days", () => {
    const { text } = generate();
    for (const name of ["test:node:a", "test:node:b"]) {
      const artifacts = artifactsOf(jobOf(text, name).text);
      expect(artifacts, name).toContain(".vitest/blob/");
      expect(artifacts, name).toMatch(/expire_in:\s*30 days/);
      expect(artifacts, name).not.toMatch(/expire_in:\s*7 days/);
    }
  });
  it("the integration chunk writes no coverage blob", () => {
    const { text } = generate();
    expect(artifactsOf(jobOf(text, "test:integration:x").text)).not.toContain(".vitest/blob");
  });
});

// Amendment, point 24: the real cosign goes to a node chunk with a test file that reads process.env.ORBIT_COSIGN.
describe("24. CHUNK_COSIGN follows the test files, not `tools`", () => {
  const COSIGN_TEST = 'import { it } from "vitest";\nconst bin = process.env.ORBIT_COSIGN;\nit("t", () => bin);\n';
  const cosignOf = (text, name) => /^ {4}CHUNK_COSIGN: (.*)$/m.exec(jobOf(text, name).text)?.[1];

  it('is "true" for the chunk whose test file reads process.env.ORBIT_COSIGN, and "false" for the other node chunk', () => {
    const { text } = generate({ files: { "src/a/deep/two.test.ts": COSIGN_TEST } });
    expect(cosignOf(text, "test:node:a")).toBe('"true"');
    expect(cosignOf(text, "test:node:b")).toBe('"false"');
  });
  it('is "true" when the test file runs under node --test', () => {
    const { text } = generate({ files: { "scripts/tool.test.mjs": `${NODE_TEST}process.env.ORBIT_COSIGN;\n` } });
    expect(cosignOf(text, "test:node:a")).toBe('"false"');
    expect(cosignOf(text, "test:node:b")).toBe('"true"');
  });
  it('is "false" for every node chunk when no test file reads it, cosign among the `tools` or not', () => {
    const { text } = generate({ chunks: [{ ...DEFAULT_CHUNKS[0], tools: ["cosign", "node"] }, ...DEFAULT_CHUNKS.slice(1)] });
    expect(cosignOf(text, "test:node:a")).toBe('"false"');
    expect(cosignOf(text, "test:node:b")).toBe('"false"');
  });
  it('is "false" when a file that is no test reads it, and when a test only names ORBIT_COSIGN', () => {
    const { text } = generate({
      files: { "src/a/helper.ts": "export const bin = process.env.ORBIT_COSIGN;\n", "src/b/three.test.ts": `// ORBIT_COSIGN is not read here\n${VITEST_TEST}` },
    });
    expect(cosignOf(text, "test:node:a")).toBe('"false"');
    expect(cosignOf(text, "test:node:b")).toBe('"false"');
  });
});

describe("10. bad arguments", () => {
  for (const args of [["--bogus"], ["--check", "--check"], ["extra"], ["--check", "x"]]) {
    it(`exits 2 with a usage line for: ${args.join(" ")}`, () => {
      const r = run(fixture(), ...args);
      expect(r.code).toBe(2);
      expect(r.both.toLowerCase()).toContain("usage");
    });
  }
  it("a bad argument writes nothing", () => {
    const root = fixture();
    run(root, "--bogus");
    expect(existsSync(jobsPath(root))).toBe(false);
  });
});
