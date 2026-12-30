/**
 * scripts/ci/chunks-jobs.mjs, rule 12 of the #2128 addendum: with or without
 * `--check`, the script exits 1, writing nothing, and names the chunk job, the
 * variable and (for a script) the file, when a chunk job uses a variable that
 * ci/chunks-jobs.yml does not set. Written from the specification alone.
 *
 * The script reads its template from beside itself, so each fixture runs a
 * copy of the script with its own template in a throwaway git repository
 * (`git init` and `git add` only; the script reads `git ls-files`). The script
 * imports node built-ins and chunk-job-text.mjs only, so the copies need no
 * node_modules.
 */
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it, vi } from "vitest";

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPT = join(HERE, "chunks-jobs.mjs");
const REPO = resolve(HERE, "../..");
const roots = [];

// Each test starts real child processes on a busy shared host.
vi.setConfig({ testTimeout: 110000 });

const MANIFEST = `version: 1
go_modules: []
test_files:
  - "src/**/*.test.ts"
chunks:
  "test:node:a":
    tests:
      paths: ["src/a/**/*.test.ts"]
    inputs:
      paths: []
    tools: [node]
    release: true
    max_record_age_days: 25
`;

const vars = (o, n) => Object.entries(o).map(([k, v]) => `${" ".repeat(n)}${k}: ${JSON.stringify(v)}`).join("\n");
const indent = (lines, n) => lines.map((l) => (l === "" ? "" : " ".repeat(n) + l)).join("\n");

const ciFile = (top = {}) => `stages: [fast]
${Object.keys(top).length ? `variables:\n${vars(top, 2)}\n` : ""}fast_coverage:
  stage: fast
  needs:
    - job: "test:node:a"
  variables:
    CHUNK_COVERAGE_BLOBS: "1"
  script:
    - echo coverage
`;

/**
 * A small jobs template shaped like the real one: the anchors and hidden jobs
 * the generated job names (`.chunk_node`, `*chunk_node_run`,
 * `*chunk_reuse_evidence`).
 *   top    top-level `variables` of the jobs file
 *   chunk  variables of `.chunk` (reached through two levels of `extends`)
 *   node   variables of `.chunk_node`
 *   run    shell lines of the anchored `node_run` script
 *   before shell lines of `.chunk`'s before_script
 *   rules  raw lines of an extra `.chunk_node` rule
 *   tail   raw text appended at the end of the template
 */
function template({ top = {}, chunk = {}, node = {}, run = ["echo ok"], before = ["echo before"], rules = [], tail = "" } = {}) {
  return `# fixture template
stages:
  - fast
${Object.keys(top).length ? `\nvariables:\n${vars(top, 2)}\n` : ""}
.chunk_scripts:
  reuse_evidence: &chunk_reuse_evidence |
    echo evidence
  node_run: &chunk_node_run
    - |
${indent(run, 6)}

.chunk:
  stage: fast
  variables:
    CHUNK_PROJECT: default
${vars(chunk, 4)}
  before_script:
    - |
${indent(before, 6)}

.chunk_node:
  extends: .chunk
  rules:
${indent(rules, 4)}
    - when: on_success
  variables:
    CHUNK_KIND: node
${vars(node, 4)}
${tail}
`;
}

function fixture({ tpl = template(), ci = ciFile(), files = {} } = {}) {
  const root = mkdtempSync(join(tmpdir(), "chunks-jobs-vars-"));
  roots.push(root);
  const all = {
    "package.json": '{"name":"fx","private":true}\n',
    "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
    "src/a/one.test.ts": 'import { it } from "vitest";\nit("t", () => {});\n',
    ...files,
    "ci/chunks-manifest.yml": MANIFEST,
    ".gitlab-ci.yml": ci,
    "scripts/ci/chunks-jobs.template.yml": tpl,
  };
  for (const [p, c] of Object.entries(all)) {
    mkdirSync(dirname(join(root, p)), { recursive: true });
    writeFileSync(join(root, p), c);
  }
  copyFileSync(SCRIPT, join(root, "scripts/ci/chunks-jobs.mjs"));
  copyFileSync(join(HERE, "chunk-job-text.mjs"), join(root, "scripts/ci/chunk-job-text.mjs"));
  const git = (...a) => spawnSync("/usr/bin/git", a, { cwd: root, encoding: "utf8" });
  git("init", "-q");
  git("add", "-A");
  return root;
}

function run(root, ...args) {
  const r = spawnSync("node", ["scripts/ci/chunks-jobs.mjs", ...args], { cwd: root, encoding: "utf8", timeout: 110000 });
  return { code: r.status, both: (r.stdout ?? "") + (r.stderr ?? "") };
}

const jobsFile = (root) => join(root, "ci/chunks-jobs.yml");

/** Run the script plain and with --check; return both results and the root. */
function both(opts) {
  const root = fixture(opts);
  const plain = run(root);
  const wrote = existsSync(jobsFile(root));
  const checked = run(root, "--check");
  return { root, plain, wrote, checked };
}

/** A fixture whose job text uses `line` in the anchored script. */
const usesInRun = (line, extra = {}) => both({ tpl: template({ run: [line], ...extra }) });

function expectUnset(r, name) {
  expect(r.plain.code, r.plain.both).toBe(1);
  expect(r.plain.both).toContain("test:node:a");
  expect(r.plain.both).toContain(name);
  expect(r.wrote, "the jobs file must not be written").toBe(false);
  expect(r.checked.code, r.checked.both).toBe(1);
  expect(r.checked.both).toContain("test:node:a");
  expect(r.checked.both).toContain(name);
}

function expectFine(r) {
  expect(r.plain.code, r.plain.both).toBe(0);
  expect(r.wrote).toBe(true);
  const c = run(r.root, "--check");
  expect(c.code, c.both).toBe(0);
}

afterAll(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

describe("12. variables a chunk job uses", () => {
  // It reads every tracked test file (#2128).
  // chunk-inputs: **
  it("the real repository passes --check", () => {
    const r = spawnSync("node", ["scripts/ci/chunks-jobs.mjs", "--check"], { cwd: REPO, encoding: "utf8", timeout: 110000 });
    expect(r.status, (r.stdout ?? "") + (r.stderr ?? "")).toBe(0);
  });

  it("a template that uses nothing unset is fine (fixture sanity)", () => {
    expectFine(both({}));
  });

  describe("a variable nothing sets", () => {
    it("exits 1 naming the chunk and the variable, writes nothing, with and without --check", () => {
      expectUnset(usesInRun('echo "$NOBODY_SETS_THIS"'), "NOBODY_SETS_THIS");
    });
    it("is caught in the braced form", () => {
      expectUnset(usesInRun('echo "${NOBODY_SETS_BRACED}"'), "NOBODY_SETS_BRACED");
    });
    it("is caught in a use that carries a `:?` message", () => {
      expectUnset(usesInRun('echo "${MUST_BE_SET:?not set}"'), "MUST_BE_SET");
    });
    it("is caught in a use that strips a prefix with `#`", () => {
      expectUnset(usesInRun('echo "${STRIPPED#x}"'), "STRIPPED");
    });
    it("is caught through `extends` (a before_script in `.chunk`)", () => {
      expectUnset(both({ tpl: template({ before: ['echo "$UNSET_IN_BEFORE"'] }) }), "UNSET_IN_BEFORE");
    });
    it("is caught through an anchor (the anchored script)", () => {
      expectUnset(usesInRun('echo "$UNSET_IN_ANCHOR"'), "UNSET_IN_ANCHOR");
    });
    it("names every unset variable, not only the first", () => {
      const r = usesInRun('echo "$FIRST_UNSET $SECOND_UNSET"');
      expect(r.plain.code, r.plain.both).toBe(1);
      expect(r.plain.both).toContain("FIRST_UNSET");
      expect(r.plain.both).toContain("SECOND_UNSET");
    });
    it("does not look at a hidden job the chunk job does not take", () => {
      expectFine(both({ tpl: template({ tail: '.unrelated:\n  script:\n    - echo "$ONLY_IN_UNRELATED"' }) }));
    });
  });

  describe("what makes a use fine", () => {
    it("the job's own variables set it", () => {
      expectFine(usesInRun('echo "$CHUNK_SLUG $CHUNK_COVERAGE $CHUNK_COSIGN"'));
    });
    it("a variable of a job it extends sets it", () => {
      expectFine(usesInRun('echo "$FROM_CHUNK $FROM_NODE $CHUNK_KIND"', { chunk: { FROM_CHUNK: "1" }, node: { FROM_NODE: "1" } }));
    });
    it("a top-level variable of the jobs file sets it", () => {
      expectFine(usesInRun('echo "$FROM_TOP"', { top: { FROM_TOP: "1" } }));
    });
    it("NAME= in the same text sets it", () => {
      expectFine(both({ tpl: template({ run: ["ASSIGNED_HERE=1", 'echo "$ASSIGNED_HERE"'] }) }));
    });
    it("export NAME= in the same text sets it", () => {
      expectFine(both({ tpl: template({ run: ["export EXPORTED_HERE=1", 'echo "$EXPORTED_HERE"'] }) }));
    });
    it("read NAME in the same text sets it", () => {
      expectFine(both({ tpl: template({ run: ["read READ_HERE", 'echo "$READ_HERE"'] }) }));
    });
    it("for NAME in in the same text sets it", () => {
      expectFine(both({ tpl: template({ run: ["for LOOP_HERE in a b; do", '  echo "$LOOP_HERE"', "done"] }) }));
    });
    it("an assignment in an earlier script of the same job sets it for a later one", () => {
      expectFine(both({ tpl: template({ before: ["SET_BEFORE=1"], run: ['echo "$SET_BEFORE"'] }) }));
    });
    it("CI, CI_* and GITLAB_* are given to every job", () => {
      expectFine(usesInRun('echo "$CI $CI_JOB_NAME $CI_PROJECT_DIR $CI_PIPELINE_ID $GITLAB_USER_LOGIN"'));
    });
    it("HOME, PATH, PWD, USER, TMPDIR, BASH_*, EUID and UID are given by the shell", () => {
      expectFine(usesInRun('echo "$HOME $PATH $PWD $USER $TMPDIR $BASH_SOURCE ${BASH_VERSION} $EUID $UID"'));
    });
    it("`${NAME:-x}` and `${NAME-x}` carry their own default", () => {
      expectFine(usesInRun('echo "${DEFAULTED:-x} ${DEFAULTED_TOO-y}"'));
    });
    it("VERSION_CODENAME is on the short list", () => {
      expectFine(both({ tpl: template({ run: [". /etc/os-release", 'echo "$VERSION_CODENAME"'] }) }));
    });
    it("a lower-case name is not a use", () => {
      expectFine(usesInRun('echo "$lower_case $chunk_file ${another_one}"'));
    });
  });

  describe("quotes hide neither a use nor a set (ZZ)", () => {
    it("a `#` inside quotes does not start a comment: `echo \"a # $ZZ\"` is refused", () => {
      expectUnset(usesInRun('echo "a # $ZZ"'), "ZZ");
    });
    it("text in quotes sets nothing: `echo \"ZZ=1\"` then `$ZZ` is refused", () => {
      expectUnset(usesInRun('echo "ZZ=1"; echo $ZZ'), "ZZ");
    });
    it("text in quotes sets nothing: `echo \"read ZZ\"` then `$ZZ` is refused", () => {
      expectUnset(usesInRun('echo "read ZZ"; echo $ZZ'), "ZZ");
    });
    it("a real `ZZ=1` then `$ZZ` passes", () => {
      expectFine(both({ tpl: template({ run: ["ZZ=1", "echo $ZZ"] }) }));
    });
    it("a real trailing comment ` # $ZZ` is still ignored", () => {
      expectFine(usesInRun("echo ok # $ZZ"));
    });
  });

  describe("what is not looked at", () => {
    it("a use in `rules` is ignored", () => {
      expectFine(both({ tpl: template({ rules: ['- if: $ONLY_IN_RULES == "true"', "  when: never"] }) }));
    });
    it("a use on a shell comment line is ignored", () => {
      expectFine(both({ tpl: template({ run: ["# $ONLY_IN_COMMENT is never read", "echo ok"] }) }));
    });
    it("a use on a YAML comment line is ignored", () => {
      expectFine(both({ tpl: template({ tail: "# $ONLY_IN_YAML_COMMENT is never read" }) }));
    });
    it("an escaped `\\$NAME` is ignored", () => {
      expectFine(usesInRun("echo \\$ESCAPED_ONLY"));
    });
    it("an escaped `\\${NAME}` is ignored", () => {
      expectFine(usesInRun("echo \\${ESCAPED_BRACED}"));
    });
  });

  describe("a shell script the job names", () => {
    const named = ["bash scripts/ci/helper.sh"];
    const script = (body) => `#!/usr/bin/env bash\nset -eu\n${body}\n`;

    it("exits 1 naming the script and the variable when it uses one nothing sets", () => {
      const r = both({ tpl: template({ run: named }), files: { "scripts/ci/helper.sh": script('echo "$SCRIPT_UNSET"') } });
      expectUnset(r, "SCRIPT_UNSET");
      expect(r.plain.both).toContain("scripts/ci/helper.sh");
      expect(r.checked.both).toContain("scripts/ci/helper.sh");
    });
    it("is fine when the script assigns the variable itself", () => {
      expectFine(both({ tpl: template({ run: named }), files: { "scripts/ci/helper.sh": script('SCRIPT_SET=1\necho "$SCRIPT_SET"') } }));
    });
    it("is fine when the script's use carries a default", () => {
      expectFine(both({ tpl: template({ run: named }), files: { "scripts/ci/helper.sh": script('echo "${SCRIPT_DEFAULTED:-x}"') } }));
    });
    it("is fine when the jobs file sets the variable the script uses", () => {
      expectFine(
        both({ tpl: template({ run: named, top: { SCRIPT_FROM_TOP: "1" } }), files: { "scripts/ci/helper.sh": script('echo "$SCRIPT_FROM_TOP"') } }),
      );
    });
    it("ignores a comment line in the script", () => {
      expectFine(both({ tpl: template({ run: named }), files: { "scripts/ci/helper.sh": script("# $SCRIPT_COMMENT only\ntrue") } }));
    });
    it("ignores a script no job names", () => {
      const r = both({
        tpl: template({ run: named }),
        files: { "scripts/ci/helper.sh": script("true"), "scripts/ci/other.sh": script('echo "$NAMED_BY_NOBODY"') },
      });
      expectFine(r);
    });
  });

  describe("a variable .gitlab-ci.yml sets and the jobs file does not", () => {
    it("exits 1 naming it, even when the use carries a default", () => {
      const r = both({ tpl: template({ run: ['echo "${PIPELINE_ONLY:-fallback}"'] }), ci: ciFile({ PIPELINE_ONLY: "1" }) });
      expectUnset(r, "PIPELINE_ONLY");
    });
    it("exits 1 naming it for a plain use", () => {
      expectUnset(both({ tpl: template({ run: ['echo "$PIPELINE_PLAIN"'] }), ci: ciFile({ PIPELINE_PLAIN: "1" }) }), "PIPELINE_PLAIN");
    });
    it("is fine once the jobs file sets it", () => {
      expectFine(
        both({ tpl: template({ run: ['echo "${PIPELINE_BOTH:-fallback}"'], top: { PIPELINE_BOTH: "1" } }), ci: ciFile({ PIPELINE_BOTH: "1" }) }),
      );
    });
    it("is fine once a job the chunk extends sets it", () => {
      expectFine(
        both({ tpl: template({ run: ['echo "${PIPELINE_JOB:-fallback}"'], node: { PIPELINE_JOB: "1" } }), ci: ciFile({ PIPELINE_JOB: "1" }) }),
      );
    });
    it("is fine when no chunk job uses it", () => {
      expectFine(both({ ci: ciFile({ PIPELINE_UNUSED: "1" }) }));
    });
  });
});
