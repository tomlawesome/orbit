import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { variableSuffix } from "./job-inputs.mjs";

/*
 * #2128 addendum (items 9-11): scripts/ci/chunk-coverage-blobs.sh, run by
 * fast_coverage before it merges, makes sure .vitest/blob/<CHUNK_SLUG>.json
 * exists exactly once for every chunk that writes coverage, from this pipeline
 * or, when the chunk stood on an earlier run, downloaded by the job id its
 * reuse verdict names (ORBIT_REUSE_<CHUNK>) with the job token. Anything
 * missing, duplicated or foreign is a failure naming the chunk. Written from
 * the specification alone; curl is a stub on PATH, no real host is called.
 *
 * Interface chosen here (the spec left it open): no arguments; the coverage
 * chunks are read from ci/chunks-jobs.yml in the working directory (the
 * generated file: a job with `CHUNK_COVERAGE: "true"`, its name the job key,
 * its blob .vitest/blob/<CHUNK_SLUG>.json), so there is no hand-kept list.
 * Run: pnpm exec vitest run scripts/ci/chunk-coverage-blobs.test.mjs
 */
const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "../..");
const SCRIPT = "scripts/ci/chunk-coverage-blobs.sh";
const API = "https://gitlab.example.test/api/v4";
const BLOB = ".vitest/blob";

const STUB_CURL = `#!/bin/sh
printf 'curl' >> "$STUB_LOG"
for a in "$@"; do
  printf '\\037%s' "$a" >> "$STUB_LOG"
  case "$a" in @*) cat "\${a#@}" >> "$STUB_LOG.headers"; printf '\\n' >> "$STUB_LOG.headers" ;; esac
done
printf '\\n' >> "$STUB_LOG"
out=""; url=""
while [ $# -gt 0 ]; do
  case "$1" in
    -o|--output) out="$2"; shift ;;
    http*) url="$1" ;;
  esac
  shift
done
for gone in $STUB_GONE; do
  case "$url" in */jobs/$gone/*) echo "curl: (22) The requested URL returned error: 404" >&2; exit 22 ;; esac
done
case "$url" in */jobs/$STUB_BODY_JOB/*) [ -n "$out" ] && printf '%s' "$STUB_BODY" > "$out"; exit 0 ;; esac
[ -n "$out" ] && printf '{"stub":"%s"}' "$url" > "$out"
exit 0
`;

const slugOf = (name) => name.replace(/[^a-z0-9]+/g, "-");
const jobsYml = (names, plain = []) =>
  [...names.map((n) => [n, "true"]), ...plain.map((n) => [n, "false"])]
    .map(
      ([n, cov]) =>
        `"${n}":\n  extends: .chunk_node\n  variables:\n    CHUNK_SLUG: "${slugOf(n)}"\n    CHUNK_COVERAGE: "${cov}"\n    CHUNK_COSIGN: "false"\n  script:\n    - echo hi\n`,
    )
    .join("\n");

const COVERED = ["test:node:alpha", "test:node:beta", "test:node:gamma"];
const PLAIN = ["test:docker:plain"];

let root;
let log;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "chunk-coverage-blobs-")));
  log = join(root, "curl.log");
  mkdirSync(join(root, "scripts", "ci"), { recursive: true });
  mkdirSync(join(root, "ci"));
  mkdirSync(join(root, "bin"));
  for (const f of ["chunk-coverage-blobs.sh", "reuse-env.sh"]) {
    if (existsSync(join(HERE, f))) copyFileSync(join(HERE, f), join(root, "scripts", "ci", f));
  }
  writeFileSync(join(root, "bin", "curl"), STUB_CURL);
  chmodSync(join(root, "bin", "curl"), 0o755);
  writeFileSync(join(root, "ci", "chunks-jobs.yml"), jobsYml(COVERED, PLAIN));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function present(...names) {
  mkdirSync(join(root, BLOB), { recursive: true });
  for (const n of names) writeFileSync(join(root, BLOB, `${slugOf(n)}.json`), `{"local":"${n}"}`);
}
const verdict = (name, id) => ({ [`ORBIT_REUSE_${variableSuffix(name)}`]: String(id) });
function run(env = {}) {
  const clean = { ...process.env };
  for (const k of Object.keys(clean)) if (/^ORBIT_REUSE/u.test(k)) delete clean[k];
  return spawnSync("bash", [SCRIPT], {
    cwd: root,
    encoding: "utf8",
    timeout: 30_000,
    env: {
      ...clean,
      PATH: `${join(root, "bin")}:${process.env.PATH}`,
      STUB_LOG: log,
      CI_JOB_TOKEN: "job-token-not-real",
      CI_API_V4_URL: API,
      CI_PROJECT_ID: "42",
      STUB_GONE: "",
      STUB_BODY_JOB: "none",
      STUB_BODY: "",
      ...env,
    },
  });
}
const curlLog = () => (existsSync(log) ? readFileSync(log, "utf8") : "");
const blobs = () => (existsSync(join(root, BLOB)) ? readdirSync(join(root, BLOB)).sort() : []);
const allSlugs = COVERED.map((n) => `${slugOf(n)}.json`).sort();

describe("chunk-coverage-blobs.sh (#2128 addendum)", () => {
  it("succeeds without fetching when every coverage chunk ran here", () => {
    present(...COVERED);
    const r = run();
    expect(r.status, r.stderr).toBe(0);
    expect(curlLog()).toBe("");
    expect(blobs()).toEqual(allSlugs);
  });

  it("fetches a reused chunk's blob by the job id in its verdict, with the job token, and does not fetch the chunks that ran", () => {
    present("test:node:alpha", "test:node:gamma");
    const r = run(verdict("test:node:beta", 777));
    expect(r.status, r.stderr).toBe(0);
    const calls = curlLog();
    expect(calls).toContain(`${API}/projects/42/jobs/777/artifacts/${BLOB}/test-node-beta.json`);
    // The token goes in a header file (curl --header @file), never on curl's
    // command line, where the process list would show it.
    expect(calls).not.toContain("job-token-not-real");
    expect(readFileSync(`${log}.headers`, "utf8")).toContain("JOB-TOKEN: job-token-not-real");
    expect(calls.trim().split("\n")).toHaveLength(1);
    expect(blobs()).toEqual(allSlugs);
    expect(readFileSync(join(root, BLOB, "test-node-alpha.json"), "utf8")).toBe('{"local":"test:node:alpha"}');
    expect(readFileSync(join(root, BLOB, "test-node-beta.json"), "utf8")).toContain("jobs/777/");
  });

  it("does not fetch a chunk that ran here even when a verdict also names it", () => {
    present(...COVERED);
    const r = run(verdict("test:node:beta", 777));
    expect(r.status, r.stderr).toBe(0);
    expect(curlLog()).toBe("");
  });

  it("fetches every chunk by its own job id when all stood on earlier runs", () => {
    const r = run({ ...verdict("test:node:alpha", 101), ...verdict("test:node:beta", 202), ...verdict("test:node:gamma", 303) });
    expect(r.status, r.stderr).toBe(0);
    expect(curlLog()).toContain("jobs/101/artifacts/.vitest/blob/test-node-alpha.json");
    expect(curlLog()).toContain("jobs/202/artifacts/.vitest/blob/test-node-beta.json");
    expect(curlLog()).toContain("jobs/303/artifacts/.vitest/blob/test-node-gamma.json");
    expect(blobs()).toEqual(allSlugs);
  });

  it("reads the verdict from .orbit-reuse/reuse.env as well as the environment", () => {
    present("test:node:alpha", "test:node:gamma");
    mkdirSync(join(root, ".orbit-reuse"));
    writeFileSync(join(root, ".orbit-reuse", "reuse.env"), `ORBIT_REUSE_${variableSuffix("test:node:beta")}=555\n`);
    const r = run();
    expect(r.status, r.stderr).toBe(0);
    expect(curlLog()).toContain("jobs/555/artifacts/.vitest/blob/test-node-beta.json");
  });

  it("fails naming the chunk and the remedy when a chunk has no blob and no verdict", () => {
    present("test:node:alpha", "test:node:gamma");
    const r = run();
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("test:node:beta");
    expect(r.stderr).toContain("ORBIT_REUSE=off");
    expect(r.stderr).toContain("ci: rerun");
    expect(curlLog()).toBe("");
  });

  it("fails when no blob exists at all, naming a chunk", () => {
    const r = run();
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/test:node:(alpha|beta|gamma)/u);
  });

  it("fails naming the chunk when the stood-on job's artefact could not be fetched", () => {
    present("test:node:alpha", "test:node:gamma");
    const r = run({ ...verdict("test:node:beta", 777), STUB_GONE: "777" });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("test:node:beta");
    expect(r.stderr).toContain("ci: rerun");
    expect(blobs()).not.toContain("test-node-beta.json");
    expect(blobs().some((f) => f.endsWith(".part"))).toBe(false);
  });

  // curl calls a download a success when the server answered 200, whatever the
  // body is: an unfollowed 302 leaves it empty, a sign-in page is HTML, a cut
  // transfer is half a JSON document.
  it.each([
    ["an empty body", ""],
    ["an HTML page answered with 200", "<!DOCTYPE html><html><body>Sign in</body></html>"],
    ["a JSON document cut off half way", '{"version":1,"files":[{"name":"a.t'],
  ])("fails naming the chunk, the job and the remedy when curl succeeds with %s, and leaves no file behind", (_label, body) => {
    present("test:node:alpha", "test:node:gamma");
    const r = run({ ...verdict("test:node:beta", 777), STUB_BODY_JOB: "777", STUB_BODY: body });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("test:node:beta");
    expect(r.stderr).toContain("777");
    expect(r.stderr).toContain("ci: rerun");
    expect(blobs()).toEqual(["test-node-alpha.json", "test-node-gamma.json"]);
    expect(blobs().some((f) => f.endsWith(".part"))).toBe(false);
    expect(readFileSync(join(root, BLOB, "test-node-alpha.json"), "utf8")).toBe('{"local":"test:node:alpha"}');
  });

  it("never follows a redirect: curl would send the JOB-TOKEN header on to the other host", () => {
    present("test:node:alpha");
    const r = run({ ...verdict("test:node:beta", 11), ...verdict("test:node:gamma", 22) });
    expect(r.status, r.stderr).toBe(0);
    const args = curlLog()
      .trim()
      .split("\n")
      .flatMap((line) => line.split("\u001f").slice(1));
    expect(args.length).toBeGreaterThan(0);
    for (const a of args) {
      expect(a).not.toBe("--location");
      expect(a).not.toBe("--location-trusted");
      expect(a).not.toMatch(/^-[A-Za-z]*L/u);
    }
  });

  it("never sends the reuse token", () => {
    present("test:node:alpha", "test:node:gamma");
    const r = run({ ...verdict("test:node:beta", 777), ORBIT_REUSE_TOKEN: "reuse-token-not-real" });
    expect(r.status, r.stderr).toBe(0);
    expect(curlLog()).not.toContain("reuse-token-not-real");
    expect(r.stdout + r.stderr).not.toContain("reuse-token-not-real");
  });

  it("fails on a second blob for one chunk (--merge-reports would double-count)", () => {
    present(...COVERED);
    writeFileSync(join(root, BLOB, "test-node-beta-1.json"), "{}");
    const r = run();
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("test:node:beta");
    expect(r.stderr).toMatch(/twice|duplicate|stray|expected/iu);
  });

  it("fails on a blob that belongs to no coverage chunk", () => {
    present(...COVERED);
    writeFileSync(join(root, BLOB, "test-node-unknown.json"), "{}");
    const r = run();
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("test-node-unknown.json");
  });

  it("another chunk's blob never stands in for a missing one", () => {
    // beta's own blob is absent; a copy of alpha's under a name that is not beta's
    present("test:node:alpha", "test:node:gamma");
    writeFileSync(join(root, BLOB, "test-node-alpha-copy.json"), "{}");
    const r = run();
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("test:node:beta");
  });

  it("fails when the fetched job holds a different chunk's blob, not the requested one", () => {
    // the verdict job's artefacts hold another chunk's file; the requested path is absent
    present("test:node:alpha", "test:node:gamma");
    const r = run({ ...verdict("test:node:beta", 888), STUB_GONE: "888" });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("test:node:beta");
    expect(blobs()).toEqual(["test-node-alpha.json", "test-node-gamma.json"]);
  });

  it("asks for the blob under the chunk's own file name, whichever chunk's job it is", () => {
    present("test:node:alpha");
    const r = run({ ...verdict("test:node:beta", 11), ...verdict("test:node:gamma", 22) });
    expect(r.status, r.stderr).toBe(0);
    const calls = curlLog();
    expect(calls).toContain("jobs/11/artifacts/.vitest/blob/test-node-beta.json");
    expect(calls).toContain("jobs/22/artifacts/.vitest/blob/test-node-gamma.json");
    expect(calls).not.toContain("jobs/11/artifacts/.vitest/blob/test-node-gamma.json");
    expect(calls).not.toContain("jobs/22/artifacts/.vitest/blob/test-node-beta.json");
  });

  it("a chunk that writes no coverage is not expected, and its verdict is not fetched", () => {
    present(...COVERED);
    const r = run(verdict("test:docker:plain", 999));
    expect(r.status, r.stderr).toBe(0);
    expect(curlLog()).toBe("");
  });

  it("the expected set is the generated file's coverage chunks: adding one makes it required", () => {
    present(...COVERED);
    writeFileSync(join(root, "ci", "chunks-jobs.yml"), jobsYml([...COVERED, "test:node:delta"], PLAIN));
    const r = run();
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("test:node:delta");
    expect(run(verdict("test:node:delta", 4)).status).toBe(0);
  });

  it("with the repository's real ci/chunks-jobs.yml, expects one blob per coverage chunk and names a missing one", () => {
    const real = readFileSync(join(ROOT, "ci/chunks-jobs.yml"), "utf8");
    writeFileSync(join(root, "ci", "chunks-jobs.yml"), real);
    const covered = [...real.matchAll(/^"([^"]+)":\n(?: {2}.*\n)*?(?: {4}CHUNK_SLUG: "([^"]+)"\n)(?: {4}CHUNK_COVERAGE: "true"\n)/gmu)].map((m) => [m[1], m[2]]);
    expect(covered.length).toBeGreaterThan(5);
    mkdirSync(join(root, BLOB), { recursive: true });
    for (const [, s] of covered) writeFileSync(join(root, BLOB, `${s}.json`), "{}");
    expect(run().status).toBe(0);
    rmSync(join(root, BLOB, `${covered[0][1]}.json`));
    const r = run();
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(covered[0][0]);
  });
});
