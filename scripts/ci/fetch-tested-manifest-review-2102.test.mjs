import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

import { describe, expect, it, vi } from "vitest";

import { realManifest } from "./release-manifest-fixture.mjs";
import { PROCESS_TEST_TIMEOUT_MS, failOnProcessDeadline, processGuard } from "../process-budget.mjs";

/*
 * #2102 review attack: the .sig must come from the sign_evidence job of the SAME
 * pipeline whose record_image manifest matched the expected digest. The fake serves a
 * different manifest digest per record_image job and a .sig only from sign_evidence jobs.
 * The manifests come from the real producer, write-release-manifest.sh (#2126), so the
 * digest sits at image.digest, where record_image puts it.
 */
vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS });

const script = new URL("./fetch-tested-manifest.sh", import.meta.url).pathname;
const COMMIT = "e".repeat(40);
const WANT = `sha256:${"a".repeat(64)}`;
const OTHER = `sha256:${"b".repeat(64)}`;

const CURL_STUB = [
  "#!/usr/bin/env bash",
  "set -uo pipefail",
  'out=""; url=""; rec=()',
  'while [ "$#" -gt 0 ]; do',
  '  case "$1" in',
  '    --output) out="$2"; rec+=("$1" "$2"); shift 2; continue ;;',
  '    --header) shift 2; continue ;;',
  '    -*) rec+=("$1") ;;',
  '    *) url="$1"; rec+=("$1") ;;',
  "  esac",
  "  shift",
  "done",
  "printf '%s\\n' \"$url\" >> \"$STUB_LOG\"",
  'case "$url" in',
  '  *"/pipelines?sha="*) printf \'%s\' "$STUB_PIPELINES" ;;',
  '  *"/pipelines/"*"/jobs"*) p="${url#*/pipelines/}"; p="${p%%/*}"; v="STUB_JOBS_$p"; printf \'%s\' "${!v:-[]}" ;;',
  '  *"/artifacts/"*".sig") j="${url#*/jobs/}"; j="${j%%/*}"; v="STUB_SIGJOB_$j"; if [ -n "${!v:-}" ]; then printf \'%s\' "SIG-OF-$j" > "$out"; else echo "curl: (22) 404" >&2; exit 22; fi ;;',
  '  *"/artifacts/"*) j="${url#*/jobs/}"; j="${j%%/*}"; v="STUB_MANIFEST_$j"; printf \'%s\' "${!v:-}" > "$out" ;;',
  "esac",
  "exit 0",
  "",
].join("\n");

function run({ digest, pipelines, jobs, sigJobs = [], digests }) {
  const dir = mkdtempSync(join(tmpdir(), "fetch-review-"));
  const log = join(dir, "calls.log");
  writeFileSync(log, "");
  writeFileSync(join(dir, "curl"), CURL_STUB);
  chmodSync(join(dir, "curl"), 0o755);
  const header = join(dir, "header");
  writeFileSync(header, "JOB-TOKEN: TEST-JOB-TOKEN-NOT-REAL\n");
  const out = join(dir, "out");
  mkdirSync(out);
  const env = {
    PATH: `${dir}:${process.env.PATH}`,
    CI_API_V4_URL: "https://gitlab.example.test/api/v4",
    CI_PROJECT_ID: "49",
    STUB_LOG: log,
    STUB_PIPELINES: JSON.stringify(pipelines.map((id) => ({ id }))),
  };
  for (const [p, list] of Object.entries(jobs)) env[`STUB_JOBS_${p}`] = JSON.stringify(list);
  for (const j of sigJobs) env[`STUB_SIGJOB_${j}`] = "1";
  for (const [j, d] of Object.entries(digests)) env[`STUB_MANIFEST_${j}`] = realManifest({ digest: d });
  const args = [script, COMMIT, out, header, ...(digest ? [digest] : [])];
  const result = failOnProcessDeadline(spawnSync("bash", args, { encoding: "utf8", env, ...processGuard() }), { label: "fetch-review" });
  const urls = readFileSync(log, "utf8").split("\n").filter(Boolean);
  return { result, urls, out };
}

const rec = (id, status = "success") => ({ id, name: "record_image", status });
const sig = (id, status = "success") => ({ id, name: "sign_evidence", status });

describe("fetch-tested-manifest.sh pairs a manifest and .sig of one pipeline only (#2102 review)", () => {
  it("skips a newer pipeline built for another digest and takes manifest and .sig from the matching older one", () => {
    const { result, urls, out } = run({
      digest: WANT, pipelines: [8, 7],
      jobs: { 8: [rec(9101), sig(9102)], 7: [rec(9001), sig(9002)] },
      sigJobs: [9102, 9002], digests: { 9101: OTHER, 9001: WANT },
    });
    expect(result.status, result.stderr).toBe(0);
    expect(urls.some((u) => u.includes("/jobs/9102/"))).toBe(false);
    expect(readFileSync(join(out, "orbit-release-manifest.json.sig"), "utf8")).toBe("SIG-OF-9002");
    expect(JSON.parse(readFileSync(join(out, "orbit-release-manifest.json"), "utf8")).image.digest).toBe(WANT);
  });

  it("fails, and never borrows an older pipeline's .sig, when the matching newer pipeline's sign_evidence failed", () => {
    const { result, urls, out } = run({
      digest: WANT, pipelines: [8, 7],
      jobs: { 8: [rec(9101), sig(9102, "failed")], 7: [rec(9001), sig(9002)] },
      sigJobs: [9002], digests: { 9101: WANT, 9001: WANT },
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("sign_evidence");
    expect(urls.some((u) => u.includes("/jobs/9002/"))).toBe(false);
    expect(existsSync(join(out, "orbit-release-manifest.json.sig"))).toBe(false);
    expect(existsSync(join(out, "orbit-release-manifest.json"))).toBe(false);
  });

  it.each([["running"], ["canceled"], ["manual"], ["skipped"]])("fails when the matching pipeline's sign_evidence is %s", (status) => {
    const { result, out } = run({
      digest: WANT, pipelines: [7], jobs: { 7: [rec(9001), sig(9002, status)] },
      sigJobs: [9002], digests: { 9001: WANT },
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("sign_evidence");
    expect(existsSync(join(out, "orbit-release-manifest.json.sig"))).toBe(false);
  });

  it("with a retried sign_evidence (failed then successful in one listing) uses the successful job", () => {
    const { result, out } = run({
      digest: WANT, pipelines: [7], jobs: { 7: [rec(9001), sig(9003, "failed"), sig(9002)] },
      sigJobs: [9002], digests: { 9001: WANT },
    });
    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(join(out, "orbit-release-manifest.json.sig"), "utf8")).toBe("SIG-OF-9002");
  });

  it("control: without the expected digest the newest pipeline wins (what the dropped 4th argument would do)", () => {
    const { result, out } = run({
      pipelines: [8, 7], jobs: { 8: [rec(9101), sig(9102)], 7: [rec(9001), sig(9002)] },
      sigJobs: [9102, 9002], digests: { 9101: OTHER, 9001: WANT },
    });
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(readFileSync(join(out, "orbit-release-manifest.json"), "utf8")).image.digest).toBe(OTHER);
  });
});
