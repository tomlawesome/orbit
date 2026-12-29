import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

import { describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS, failOnProcessDeadline, processGuard } from "../process-budget.mjs";

/*
 * #2066 (note 83499): scripts/ci/fetch-tested-manifest.sh <commit> <outdir>
 * <header-file> is the one place that finds a tested commit's signed release
 * manifest: `pipelines?sha=<commit>`, each pipeline's jobs, the record_image
 * job with status success, then `.orbit-supply-chain/orbit-release-manifest.json`
 * and `orbit-release-manifest.json.sig` from `jobs/<id>/artifacts/`. The caller
 * owns the header file (a token), so the helper never builds a credential.
 * Written before the helper; curl is a stub, as in promote-stable.test.mjs.
 *
 * Assumed: both files land in <outdir> under those two names; the helper reads
 * CI_API_V4_URL and CI_PROJECT_ID; a miss exits non-zero naming the commit.
 */
vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS });

const script = new URL("./fetch-tested-manifest.sh", import.meta.url).pathname;
const COMMIT = "e".repeat(40);

const CURL_STUB = [
  "#!/usr/bin/env bash",
  "set -uo pipefail",
  'out=""; url=""; hdr=""; rec=()',
  'while [ "$#" -gt 0 ]; do',
  '  case "$1" in',
  '    --output) out="$2"; rec+=("$1" "$2"); shift 2; continue ;;',
  '    --dump-header|-D) hdr="$2"; rec+=("$1" "$2"); shift 2; continue ;;',
  '    --header) rec+=("$1"); shift; arg="$1"; if [ "${arg#@}" != "$arg" ] && [ -f "${arg#@}" ]; then rec+=("@<$(cat "${arg#@}")>"); else rec+=("$arg"); fi; shift; continue ;;',
  '    -*) rec+=("$1") ;;',
  '    *) url="$1"; rec+=("$1") ;;',
  "  esac",
  "  shift",
  "done",
  "printf 'curl\\x1f' >> \"$STUB_LOG\"; printf '%s\\x1f' \"${rec[@]}\" >> \"$STUB_LOG\"; printf '\\x1e' >> \"$STUB_LOG\"",
  'for f in ${STUB_FAIL_URL:-}; do if [[ "$url" == *"$f"* ]]; then echo "curl: (22) STUB-CURL-ERROR for $url" >&2; exit 22; fi; done',
  'page=1; re="[?&]page=([0-9]+)"; if [[ "$url" =~ $re ]]; then page="${BASH_REMATCH[1]}"; fi',
  'next=""; if [ "$page" = 1 ]; then case "$url" in *"/pipelines?sha="*) [ -z "${STUB_PIPELINES_P2:-}" ] || next=2 ;; *"/pipelines/7/jobs"*) [ -z "${STUB_JOBS_7_P2:-}" ] || next=2 ;; esac; fi',
  '[ -z "$hdr" ] || printf \'HTTP/2 200\\r\\nX-Page: %s\\r\\nX-Next-Page: %s\\r\\n\\r\\n\' "$page" "$next" > "$hdr"',
  'case "$url" in',
  '  *"/pipelines?sha="*) if [ "$page" = 2 ]; then printf \'%s\' "${STUB_PIPELINES_P2:-[]}"; else printf \'%s\' "${STUB_PIPELINES:-[]}"; fi ;;',
  '  *"/pipelines/7/jobs"*) if [ "$page" = 2 ]; then printf \'%s\' "${STUB_JOBS_7_P2:-[]}"; else printf \'%s\' "${STUB_JOBS_7:-[]}"; fi ;;',
  '  *"/pipelines/8/jobs"*) printf \'%s\' "${STUB_JOBS_8:-[]}" ;;',
  '  *"/artifacts/"*".sig") case "$url" in *"/jobs/9002/"*) [ -z "$out" ] || printf \'%s\' "SIG $url" > "$out" ;; *) echo "curl: (22) STUB-CURL-ERROR for $url" >&2; exit 22 ;; esac ;;',
  '  *"/artifacts/"*) jid="${url#*/jobs/}"; jid="${jid%%/*}"; var="STUB_MANIFEST_$jid"; [ -z "$out" ] || printf \'%s\' "${!var:-ARTIFACT $url}" > "$out" ;;',
  "esac",
  "exit 0",
  "",
].join("\n");

function run({ pipelines = [{ id: 7 }], jobs7 = [{ id: 9001, name: "record_image", status: "success" }, { id: 9002, name: "sign_evidence", status: "success" }], jobs8 = [], pipelinesP2 = null, jobs7P2 = null, failUrl = "", digest = "", manifests = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "fetch-manifest-"));
  const log = join(dir, "calls.log");
  writeFileSync(log, "");
  writeFileSync(join(dir, "curl"), CURL_STUB);
  chmodSync(join(dir, "curl"), 0o755);
  const header = join(dir, "header");
  writeFileSync(header, "JOB-TOKEN: TEST-JOB-TOKEN-NOT-REAL\n");
  const out = join(dir, "out");
  mkdirSync(out);
  const result = failOnProcessDeadline(
    spawnSync("bash", [script, COMMIT, out, header, ...(digest ? [digest] : [])], {
      encoding: "utf8",
      env: {
        PATH: `${dir}:${process.env.PATH}`,
        CI_API_V4_URL: "https://gitlab.example.test/api/v4",
        CI_PROJECT_ID: "49",
        STUB_LOG: log,
        STUB_PIPELINES: JSON.stringify(pipelines),
        STUB_JOBS_7: JSON.stringify(jobs7),
        STUB_JOBS_8: JSON.stringify(jobs8),
        STUB_FAIL_URL: failUrl,
        ...(pipelinesP2 ? { STUB_PIPELINES_P2: JSON.stringify(pipelinesP2) } : {}),
        ...(jobs7P2 ? { STUB_JOBS_7_P2: JSON.stringify(jobs7P2) } : {}),
        ...Object.fromEntries(Object.entries(manifests).map(([id, body]) => [`STUB_MANIFEST_${id}`, body])),
      },
      ...processGuard(),
    }),
    { label: "fetch-tested-manifest" },
  );
  const calls = readFileSync(log, "utf8").split("\x1e").filter(Boolean).map((c) => c.split("\x1f").filter(Boolean));
  const urls = calls.map((call) => call.find((part) => part.startsWith("http")) ?? "");
  return { result, calls, urls, out };
}

describe("scripts/ci/fetch-tested-manifest.sh (#2066)", () => {
  it("finds the successful record_image and sign_evidence jobs through the tested commit's pipeline and downloads the manifest from the first and the .sig from the second", () => {
    const { result, urls, out } = run();
    expect(result.status, result.stderr).toBe(0);
    expect(urls.some((u) => u.includes(`/projects/49/pipelines?sha=${COMMIT}`)), JSON.stringify(urls)).toBe(true);
    expect(urls.some((u) => /\/pipelines\/7\/jobs/u.test(u))).toBe(true);
    expect(urls).toContain("https://gitlab.example.test/api/v4/projects/49/jobs/9001/artifacts/.orbit-supply-chain/orbit-release-manifest.json");
    expect(urls).toContain("https://gitlab.example.test/api/v4/projects/49/jobs/9002/artifacts/.orbit-supply-chain/orbit-release-manifest.json.sig");
    expect(readFileSync(join(out, "orbit-release-manifest.json"), "utf8")).toContain("orbit-release-manifest.json");
    expect(existsSync(join(out, "orbit-release-manifest.json.sig"))).toBe(true);
  });

  it.each([
    ["has no sign_evidence job", [{ id: 9001, name: "record_image", status: "success" }]],
    ["has a sign_evidence job that did not succeed", [{ id: 9001, name: "record_image", status: "success" }, { id: 9002, name: "sign_evidence", status: "failed" }]],
  ])("fails, naming sign_evidence and the commit, when the pipeline's record_image succeeded but it %s (#2102)", (_name, jobs7) => {
    const { result } = run({ jobs7 });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("sign_evidence");
    expect(result.stderr).toContain(COMMIT);
  });

  it("sends the caller's header file on every request and follows no redirect", () => {
    const { calls } = run();
    expect(calls.length).toBeGreaterThanOrEqual(4);
    for (const call of calls) {
      expect(call, JSON.stringify(call)).toContain("@<JOB-TOKEN: TEST-JOB-TOKEN-NOT-REAL>");
      expect(call).not.toContain("--location");
      expect(call).not.toContain("-L");
      expect(call.filter((part) => !part.startsWith("@<")).join(" ")).not.toContain("TEST-JOB-TOKEN-NOT-REAL");
    }
  });

  it("asks for 100 pipelines of the commit at once, not GitLab's default 20 (gate 2)", () => {
    const { urls } = run();
    const list = urls.filter((u) => u.includes("/pipelines?"));
    expect(list).toHaveLength(1);
    const query = new URL(list[0]).searchParams;
    expect(query.get("sha")).toBe(COMMIT);
    expect(query.get("per_page")).toBe("100");
  });

  it("limits the size of every answer to 20 MB (gate 2)", () => {
    const { calls } = run();
    expect(calls.length).toBeGreaterThanOrEqual(4);
    for (const call of calls) {
      const at = call.indexOf("--max-filesize");
      expect(at, JSON.stringify(call)).toBeGreaterThanOrEqual(0);
      expect(call[at + 1]).toBe("20000000");
    }
  });

  it("looks through every pipeline of the commit: a later one may hold the job", () => {
    const { result, urls } = run({ pipelines: [{ id: 8 }, { id: 7 }], jobs8: [{ id: 5, name: "fast", status: "success" }] });
    expect(result.status, result.stderr).toBe(0);
    expect(urls.some((u) => u.includes("/jobs/9001/artifacts/"))).toBe(true);
  });

  it("fails, naming the commit, when no pipeline ran for it", () => {
    const { result, out } = run({ pipelines: [] });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(COMMIT);
    expect(existsSync(join(out, "orbit-release-manifest.json"))).toBe(false);
  });

  it("fails, naming the commit, when no record_image job succeeded", () => {
    const { result } = run({ jobs7: [{ id: 9001, name: "record_image", status: "failed" }, { id: 9002, name: "fast", status: "success" }] });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(COMMIT);
  });

  it("fails when the manifest's .sig cannot be downloaded", () => {
    const { result } = run({ failUrl: "orbit-release-manifest.json.sig" });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/sig/iu);
  });

  it("fails when the manifest cannot be downloaded", () => {
    const { result } = run({ failUrl: "/artifacts/.orbit-supply-chain/orbit-release-manifest.json" });
    expect(result.status).not.toBe(0);
    expect(result.stderr).not.toMatch(/No such file/u);
    expect(result.stderr).toContain(COMMIT);
  });

  /*
   * #2127: a GitLab read failure is named, never called a missing job. The stub's
   * failing curl writes "STUB-CURL-ERROR for <url>" to stderr, as real curl
   * does with --show-error.
   */
  const MISSING = "no successful record_image job";
  const TOKEN = "TEST-JOB-TOKEN-NOT-REAL";
  const GOOD_JOBS_7 = [{ id: 9001, name: "record_image", status: "success" }, { id: 9002, name: "sign_evidence", status: "success" }];
  const manifestWith = (digest) => JSON.stringify({ image: { digest } });

  it("names the pipeline list as unreadable when it cannot be read, never a missing job", () => {
    const { result, out } = run({ failUrl: "/pipelines?sha=" });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(`could not list the pipelines of the tested commit ${COMMIT}`);
    expect(result.stderr).not.toContain(MISSING);
    expect(existsSync(join(out, "orbit-release-manifest.json"))).toBe(false);
  });

  it("still succeeds when one pipeline's job list cannot be read but another pipeline matches", () => {
    const { result, urls } = run({ pipelines: [{ id: 8 }, { id: 7 }], failUrl: "/pipelines/8/jobs" });
    expect(result.status, result.stderr).toBe(0);
    expect(urls).toContain("https://gitlab.example.test/api/v4/projects/49/jobs/9001/artifacts/.orbit-supply-chain/orbit-release-manifest.json");
  });

  it("names the pipeline whose job list cannot be read, and the commit, when no other pipeline matches", () => {
    const { result } = run({ pipelines: [{ id: 7 }], failUrl: "/pipelines/7/jobs" });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("could not read the jobs of pipeline 7");
    expect(result.stderr).toContain(COMMIT);
    expect(result.stderr).not.toContain(MISSING);
  });

  it("names the unreadable pipeline when another pipeline was read and held no job", () => {
    const { result } = run({ pipelines: [{ id: 8 }, { id: 7 }], jobs7: [{ id: 1, name: "fast", status: "success" }], failUrl: "/pipelines/8/jobs" });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("could not read the jobs of pipeline 8");
    expect(result.stderr).not.toContain(MISSING);
  });

  it("names every pipeline whose job list cannot be read when two fail", () => {
    const { result } = run({ pipelines: [{ id: 8 }, { id: 7 }], failUrl: "/pipelines/8/jobs /pipelines/7/jobs" });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("pipeline 8");
    expect(result.stderr).toContain("pipeline 7");
    expect(result.stderr).toContain("could not read the jobs of pipeline");
    expect(result.stderr).toContain(COMMIT);
    expect(result.stderr).not.toContain(MISSING);
  });

  it("with an expected digest, names the unreadable pipeline when another was skipped by digest", () => {
    const { result } = run({
      pipelines: [{ id: 8 }, { id: 7 }],
      jobs8: [{ id: 9101, name: "record_image", status: "success" }, { id: 9102, name: "sign_evidence", status: "success" }],
      manifests: { 9101: manifestWith("sha256:other") },
      failUrl: "/pipelines/7/jobs",
      digest: "sha256:wanted",
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("could not read the jobs of pipeline 7");
    expect(result.stderr).not.toContain(MISSING);
  });

  it("keeps the missing-job message when every list was read and none holds the job", () => {
    const { result } = run({ pipelines: [{ id: 8 }, { id: 7 }], jobs7: [{ id: 1, name: "fast", status: "success" }] });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(MISSING);
    expect(result.stderr).toContain(COMMIT);
    expect(result.stderr).not.toContain("could not read");
    expect(result.stderr).not.toContain("could not list");
  });

  /*
   * #1990 (note 83484-2): both lists are read page by page (X-Next-Page, as
   * carry-previous-release.sh does) until the header is empty.
   */
  it("finds the successful pipeline on page 2 of the pipeline list", () => {
    const { result, urls } = run({ pipelines: [{ id: 8 }], pipelinesP2: [{ id: 7 }] });
    expect(result.status, result.stderr).toBe(0);
    expect(urls).toContain("https://gitlab.example.test/api/v4/projects/49/jobs/9001/artifacts/.orbit-supply-chain/orbit-release-manifest.json");
  });

  it("finds record_image and sign_evidence on page 2 of a pipeline's job list", () => {
    const { result, urls } = run({ jobs7: [{ id: 1, name: "fast", status: "success" }], jobs7P2: [{ id: 9001, name: "record_image", status: "success" }, { id: 9002, name: "sign_evidence", status: "success" }] });
    expect(result.status, result.stderr).toBe(0);
    expect(urls).toContain("https://gitlab.example.test/api/v4/projects/49/jobs/9001/artifacts/.orbit-supply-chain/orbit-release-manifest.json");
    expect(urls).toContain("https://gitlab.example.test/api/v4/projects/49/jobs/9002/artifacts/.orbit-supply-chain/orbit-release-manifest.json.sig");
  });

  it("fails, as a failed first request does, when page 2 of the pipeline list answers an error", () => {
    const { result, out } = run({ pipelines: [{ id: 8 }], pipelinesP2: [{ id: 7 }], failUrl: "page=2", jobs8: [] });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(`could not list the pipelines of the tested commit ${COMMIT}`);
    expect(existsSync(join(out, "orbit-release-manifest.json"))).toBe(false);
  });

  it("fails when page 2 of a pipeline's job list answers an error, and does not call the job missing", () => {
    const { result, out } = run({ jobs7: [{ id: 1, name: "fast", status: "success" }], jobs7P2: [{ id: 9001, name: "record_image", status: "success" }, { id: 9002, name: "sign_evidence", status: "success" }], failUrl: "page=2" });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("could not read the jobs of pipeline 7");
    expect(result.stderr).not.toContain(MISSING);
    expect(existsSync(join(out, "orbit-release-manifest.json"))).toBe(false);
  });

  it.each([
    ["pipeline list", "/pipelines?sha="],
    ["job list", "/pipelines/7/jobs"],
    ["manifest download", "/jobs/9001/artifacts/.orbit-supply-chain/orbit-release-manifest.json"],
    [".sig download", "/jobs/9002/artifacts/.orbit-supply-chain/orbit-release-manifest.json.sig"],
  ])("shows curl's own error on stderr when the %s fails, and never the credential", (_kind, failUrl) => {
    const { result } = run({ jobs7: GOOD_JOBS_7, failUrl });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(`STUB-CURL-ERROR for https://gitlab.example.test/api/v4/projects/49${failUrl}`);
    expect(result.stdout).not.toContain(TOKEN);
    expect(result.stderr).not.toContain(TOKEN);
  });
});
