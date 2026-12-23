import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS } from "./process-budget.mjs";
import { repoRoot, sourcedFiles } from "./test-support/sourced-files.mjs";

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS });

/*
 * The one path from a tested image to GHCR since the mirror flip (#801 step
 * 5): GitLab builds, tests and publishes to registry.tomlawson.io, records
 * the digest and hands the image off to a release in the separate public
 * <owner>/orbit-handoff repository (#1824); this workflow verifies and copies
 * that digest. Every case below guards a way
 * a different image could reach operators -- a rebuild here, a copy of
 * something other than the recorded digest, a tag that resolves elsewhere
 * after the copy, or evidence for another commit.
 */
const workflow = readFileSync(
  new URL("../.github/workflows/publish-from-gitlab.yml", import.meta.url),
  "utf8",
).replaceAll("\r\n", "\n");
const awaitScript = readFileSync(
  new URL("./ci/github-await-handoff.sh", import.meta.url),
  "utf8",
).replaceAll("\r\n", "\n");
const handoffLib = readFileSync(
  new URL("./ci/lib-github-handoff.sh", import.meta.url),
  "utf8",
).replaceAll("\r\n", "\n");
const ci = readFileSync(new URL("../.gitlab-ci.yml", import.meta.url), "utf8").replaceAll("\r\n", "\n");
const recordScript = readFileSync(
  new URL("./ci/gitlab-record-tested-image.sh", import.meta.url),
  "utf8",
).replaceAll("\r\n", "\n");
/*
 * #2130: jobs are cut from the text by their two-space key, because the
 * workflow's job names are not fixed by the issue. The wait job is the one that
 * runs github-await-handoff.sh; the locked job is the one that runs `crane copy`.
 */
function split() {
  const body = workflow.slice(workflow.indexOf("\njobs:\n") + "\njobs:\n".length);
  const jobs = body
    .split(/\n(?=  [A-Za-z_][\w-]*:\n)/u)
    .map((text) => ({ name: /^\s*([\w-]+):/u.exec(text)[1], text }));
  const wait = jobs.find((job) => job.text.includes("bash scripts/ci/github-await-handoff.sh"));
  const locked = jobs.find((job) => job.text.includes('crane copy "${SOURCE}"'));
  const verify = jobs.find((job) => job.name === "verify_bootstrap");
  expect(wait, "a job that waits for the handoff").toBeDefined();
  expect(locked, "a job that copies to GHCR").toBeDefined();
  expect(verify, "verify_bootstrap").toBeDefined();
  return { jobs, wait, locked, verify };
}
const needsOf = (job) => {
  const match = /\n    needs:[ \t]*(.*)\n((?:      - .*\n)*)/u.exec(`${job.text}\n`);
  if (!match) return [];
  return `${match[1]} ${match[2]}`.replace(/[[\],-]/gu, " ").trim().split(/\s+/u).filter(Boolean);
};

describe("publish-from-gitlab workflow", () => {
  it("waits for the handoff outside any concurrency group (#2130)", () => {
    const { wait, locked } = split();
    expect(wait.name).not.toBe(locked.name);
    expect(wait.text).not.toContain("concurrency:");
    expect(wait.text).not.toContain("crane copy");
    expect(wait.text).not.toContain("packages: write");
    expect(wait.text).not.toContain("id-token: write");
    expect(wait.text).not.toContain("attestations: write");
    expect(locked.text).toContain("id: evidence");
    expect(wait.text).toContain("ORBIT_REF: ${{ github.ref_name }}");
  });

  it("has no workflow-level concurrency group left (#2130)", () => {
    const header = workflow.slice(0, workflow.indexOf("\njobs:\n"));
    expect(header).not.toMatch(/^concurrency:/mu);
    expect(header).not.toContain("cancel-in-progress");
  });

  it("holds publish-from-gitlab-<ref>, never cancelling, in the GHCR-writing job that needs the wait job (#2130)", () => {
    const { wait, locked } = split();
    expect(locked.text).toMatch(/\n    concurrency:\n/u);
    expect(locked.text).toContain("group: publish-from-gitlab-${{ github.ref }}");
    expect(locked.text).toContain("cancel-in-progress: false");
    expect(needsOf(locked)).toContain(wait.name);
    for (const step of ["Copy the exact tested digest", "Move the channel tag", "Attest published image provenance", "Record published image"]) {
      expect(locked.text, step).toContain(`- name: ${step}`);
      expect(wait.text, step).not.toContain(`- name: ${step}`);
    }
  });

  it("queues every waiting publish run instead of keeping only the newest (queue: max, #2130)", () => {
    const { locked } = split();
    const block = /\n    concurrency:\n((?: {6}.*\n)+)/u.exec(`${locked.text}\n`);
    expect(block, "the publish job has its own concurrency block").not.toBeNull();
    const lines = block[1].split("\n").map((line) => line.trim()).filter(Boolean);
    expect(lines).toContain("group: publish-from-gitlab-${{ github.ref }}");
    expect(lines).toContain("queue: max");
    expect(lines).toContain("cancel-in-progress: false");
    expect(lines).not.toContain("cancel-in-progress: true");
  });

  it("keeps the wait limit of 120 minutes and the existing give-up message (#2130)", () => {
    expect(awaitScript).toMatch(/ORBIT_WAIT_MINUTES:-120\}/u);
    expect(awaitScript).toContain("gave up");
  });

  it("runs verify_bootstrap only after a publish that moved the channel tag (#2130)", () => {
    const { locked, verify } = split();
    expect(needsOf(verify)).toContain(locked.name);
    expect(verify.text).toMatch(/\n    if: success\(\) && contains\(needs\.\w+\.outputs\.tags, 'preview'\)\n/u);
    expect(verify.text).toContain(`contains(needs.${locked.name}.outputs.tags, 'preview')`);
    // The locked job exports the list the script wrote.
    expect(locked.text).toMatch(/\n    outputs:\n(?:.*\n)*?      tags: \$\{\{ steps\.tags\.outputs\.list \}\}\n/u);
  });
});

describe("publish-from-gitlab workflow", () => {
  it("runs for the mirror's preview and hotfix pushes and never cancels one", () => {
    const trigger = workflow.slice(workflow.indexOf("\non:\n"), workflow.indexOf("\npermissions:\n"));
    expect(trigger).toContain("      - preview\n");
    expect(trigger).toContain('      - "hotfix/**"\n');
    expect(trigger).not.toContain("      - dev\n");
    expect(trigger).not.toContain("      - main\n");
    expect(trigger).not.toContain("pull_request");
    expect(trigger).toContain("workflow_dispatch:");
  });

  it("copies the recorded digest without building anything", () => {
    expect(workflow).not.toContain("docker/build-push-action");
    expect(workflow).not.toContain("docker/setup-buildx-action");
    expect(workflow).not.toContain("Dockerfile");
    expect(workflow).toContain("run: bash scripts/ci/github-await-handoff.sh");
    expect(workflow).toContain('crane copy "${SOURCE}" "${image}:${tag}"');
    // From the throwaway registry the verifier checked, by the evidence's digest.
    expect(workflow).toContain("SOURCE: ${{ env.THROWAWAY_IMAGE }}@${{ steps.evidence.outputs.digest }}");
    expect(workflow).toContain("DIGEST: ${{ steps.evidence.outputs.digest }}");
    // The source must still be the digest the evidence names, and each tag
    // must resolve to it afterwards.
    expect(workflow).toContain('[[ "$(crane digest "${SOURCE}")" == "${DIGEST}" ]]');
    expect(workflow).toContain('[[ "${published}" == "${DIGEST}" ]]');
  });

  it("verifies GitLab's signed evidence with the shared verifier before copying anything (#1108)", () => {
    const load = workflow.indexOf("- name: Load the handoff into a throwaway registry");
    const verify = workflow.indexOf("- name: Verify GitLab's signed evidence before copying");
    const login = workflow.indexOf("- name: Log in to GHCR");
    const copy = workflow.indexOf("- name: Copy the exact tested digest");
    expect(load).toBeGreaterThanOrEqual(0);
    expect(verify).toBeGreaterThan(load);
    expect(login).toBeGreaterThan(verify);
    expect(copy).toBeGreaterThan(login);
    const step = workflow.slice(verify, workflow.indexOf("\n      - name:", verify + 1));
    expect(step).toContain("run: bash scripts/ci/verify-validation-evidence.sh");
    // Against the throwaway registry holding exactly what GitLab handed off
    // (#1824), for this run's own digest, commit and ref.
    expect(step).toContain("ORBIT_IMAGE: ${{ env.THROWAWAY_IMAGE }}");
    expect(step).toContain("ORBIT_DIGEST: ${{ steps.evidence.outputs.digest }}");
    expect(step).toContain("ORBIT_COMMIT: ${{ github.sha }}");
    expect(step).toContain("ORBIT_REF: ${{ github.ref_name }}");
    expect(step).not.toContain("continue-on-error");
  });

  it("publishes the SBOM the verifier extracted from GitLab's signed attestation, not a handed-off file (D-S6 43a)", () => {
    const verify = workflow.indexOf("- name: Verify GitLab's signed evidence before copying");
    const step = workflow.slice(verify, workflow.indexOf("\n      - name:", verify + 1));
    // The verifier writes the verified SPDX document to ORBIT_SBOM_OUT, and the
    // SBOM attestation step later reads exactly that path.
    const out = step.match(/^\s*ORBIT_SBOM_OUT: (.+)$/mu)?.[1]?.trim();
    expect(out, "ORBIT_SBOM_OUT in the verify step").toBeTruthy();
    expect(workflow).toContain(`sbom-path: ${out}`);
    expect(workflow.indexOf("sbom-path:")).toBeGreaterThan(verify);
    // Nothing takes the SBOM from the handoff any more.
    expect(workflow).not.toContain("steps.evidence.outputs.sbom");
    expect(workflow).not.toContain("ORBIT_SBOM_FILE");
  });

  it("copies the spdxjson referrers to GHCR along with the validation ones (D-S6 43a addendum 4)", () => {
    const copy = workflow.indexOf("- name: Copy the exact tested digest");
    const step = workflow.slice(copy, workflow.indexOf("\n      - name:", copy + 1));
    expect(step).toContain("https://spdx.dev/Document");
    // Still the validation type too, still copied by digest.
    expect(step).toContain("PREDICATE_TYPE");
    expect(step).toContain("dev.sigstore.bundle.predicateType");
    expect(step).toMatch(/crane copy "\$\{THROWAWAY_IMAGE\}@\$\{referrer\}"/u);
  });

  it("makes the GHCR verify step demand the SBOM attestation, writing it to a temporary path (D-S6 43a addendum 4)", () => {
    const arrival = workflow.indexOf("- name: Verify GitLab's evidence arrived on GHCR");
    expect(arrival).toBeGreaterThanOrEqual(0);
    const step = workflow.slice(arrival, workflow.indexOf("\n      - name:", arrival + 1));
    expect(step).toContain("scripts/ci/verify-validation-evidence.sh");
    expect(step).toMatch(/ORBIT_SBOM_OUT[:=]/u);
    const out = step.match(/ORBIT_SBOM_OUT[:=]\s*(\S+)/u)?.[1] ?? "";
    expect(out).toMatch(/RUNNER_TEMP|mktemp|\/tmp\//u);
  });

  it("no longer waits for, fetches or requires an SBOM in the handoff (D-S6 43a)", () => {
    expect(awaitScript).not.toContain("readonly SBOM=");
    expect(awaitScript).not.toContain("image.spdx.json");
    expect(awaitScript).not.toMatch(/printf 'sbom=/u);
  });

  it("checks that GitLab's attestation arrived on GHCR before the preview channel tag is moved (#1824)", () => {
    const steps = workflow.split(/\n(?=      - name:)/u);
    const index = (pattern) => steps.findIndex((step) => pattern.test(step));
    const arrival = index(/- name: Verify GitLab's evidence arrived on GHCR/u);
    expect(arrival, "the arrival check").toBeGreaterThanOrEqual(0);
    expect(steps[arrival]).toContain("scripts/ci/verify-validation-evidence.sh");
    const copy = index(/crane copy "\$\{SOURCE\}"/u);
    expect(copy).toBeGreaterThanOrEqual(0);
    expect(copy).toBeLessThan(arrival);
    // The channel tag moves in a step of its own, after the arrival check.
    const later = steps.slice(arrival + 1).findIndex((step) => /\bcrane\s+(?:copy|tag|cp)\b/u.test(step));
    expect(later, "a crane copy/tag step after the arrival check").toBeGreaterThanOrEqual(0);
    // And the first copy, before the check, does not take the preview tag: the
    // tags it loops over are the sha tag only.
    expect(steps[copy]).not.toMatch(/\bpreview\b/u);
    expect(steps[copy]).not.toContain("steps.tags.outputs.list");
  });

  it("hands the channel-tag decision to scripts/ci/github-channel-tags.sh, inside the locked job (#2130)", () => {
    const { locked } = split();
    const steps = locked.text.split(/\n(?=      - name:)/u);
    const decide = steps.findIndex((step) => step.includes("bash scripts/ci/github-channel-tags.sh"));
    expect(decide, "a step in the locked job that runs the script").toBeGreaterThanOrEqual(0);
    // Right before the tag moves: after GitLab's evidence is proven on GHCR.
    const arrival = steps.findIndex((step) => /- name: Verify GitLab's evidence arrived on GHCR/u.test(step));
    const move = steps.findIndex((step) => /- name: Move the channel tag/u.test(step));
    expect(arrival).toBeGreaterThanOrEqual(0);
    expect(move).toBeGreaterThan(decide);
    expect(decide).toBeGreaterThan(arrival);
    expect(steps[decide]).toMatch(/\bid: tags\b/u);
    expect(steps[decide]).toContain("GH_TOKEN: ${{ github.token }}");
    // #2134 D-R5: the script asks GHCR whether the head's own run has published.
    expect(steps[decide]).toContain("ORBIT_IMAGE: ${{ steps.publish.outputs.image }}");
    expect(steps[move]).toContain("TAGS: ${{ steps.tags.outputs.list }}");
    // The inline decision is gone from the workflow.
    expect(workflow).not.toContain('tags="sha-${GITHUB_SHA}"');
    expect(workflow).not.toContain("no longer the head of");
    expect(workflow).not.toContain("type=raw,value=");
  });

  it("attests the copied digest with GitLab's SBOM and verifies both before recording", () => {
    const copy = workflow.indexOf("- name: Copy the exact tested digest");
    const attest = workflow.indexOf("- name: Attest published image provenance");
    const sbom = workflow.indexOf("- name: Attest published image SBOM");
    const verify = workflow.indexOf("- name: Verify published image attestations");
    const record = workflow.indexOf("- name: Record published image");

    expect(copy).toBeGreaterThanOrEqual(0);
    expect(attest).toBeGreaterThan(copy);
    expect(sbom).toBeGreaterThan(attest);
    expect(verify).toBeGreaterThan(sbom);
    expect(record).toBeGreaterThan(verify);
    expect(workflow).toContain("actions/attest@1e69f48acb82d1966a394da916b4c1698aa569d6");
    expect(workflow).toContain("subject-digest: ${{ steps.evidence.outputs.digest }}");
    expect(workflow).toContain("sbom-path: ");
    expect(workflow).toContain("gh attestation verify");
    expect(workflow).toContain("oci://${REGISTRY}/${IMAGE_NAME}@${IMAGE_DIGEST}");
  });

  it("reads the handoff from the owner's orbit-handoff repository with the run's own token (#1824)", () => {
    const start = workflow.indexOf("run: bash scripts/ci/github-await-handoff.sh");
    expect(start).toBeGreaterThanOrEqual(0);
    const stepText = workflow.slice(workflow.lastIndexOf("\n      - ", start), workflow.indexOf("\n      - ", start));
    expect(stepText).toContain("GITHUB_HANDOFF_REPO: ${{ github.repository_owner }}/orbit-handoff");
    expect(stepText).toContain("GH_TOKEN: ${{ github.token }}");
  });

  it("does not prune or write the handoff: that is GitLab's job (#1824)", () => {
    expect(workflow).not.toContain("github-prune-handoffs");
    expect(workflow).not.toContain("github-upload-handoff");
    expect(workflow).not.toContain("GITHUB_HANDOFF_TOKEN");
  });

  it("holds the least privilege that can copy and attest, and no GitLab token (#1824)", () => {
    const header = workflow.slice(0, workflow.indexOf("\njobs:\n"));
    expect(header).toMatch(/\npermissions:\n {2}contents: read\n/);
    expect(workflow).toContain("packages: write");
    expect(workflow).toContain("id-token: write");
    expect(workflow).toContain("attestations: write");
    expect(workflow).not.toContain("pull-requests: write");
    expect(workflow).toContain("persist-credentials: false");
    // The built-in token only, never on a command line.
    const secrets = [...workflow.matchAll(/secrets\.([A-Z_]+)/gu)].map((match) => match[1]).sort();
    expect([...new Set(secrets)]).toEqual(["GITHUB_TOKEN"]);
    expect(workflow).toContain("--password-stdin");
    expect(handoffLib).toContain('--header @"${gh_tmp}/auth-header"');
    expect(handoffLib).not.toContain('--header "Authorization');
  });

  // Owner decision 2026-09-24, #1107 option 21a: this automatic workflow
  // must not be able to change anything on the releases page -- only a
  // human-started workflow (release-on-tag.yml, countersign.yml) may.
  it("grants no contents: write anywhere (#1107)", () => {
    expect(workflow).not.toMatch(/contents:\s*write/);
  });

  it("every permissions block, at workflow or job level, gives contents at most read (#1107, #1824)", () => {
    const values = [...workflow.matchAll(/^\s+contents:\s*(\S+)/gmu)].map((match) => match[1]);
    expect(values.length).toBeGreaterThan(0);
    for (const value of values) expect(value).toBe("read");
    expect(workflow).not.toMatch(/permissions:\s*write-all/u);
  });

  it("pins every third-party action to an immutable commit", () => {
    const actionReferences = [...workflow.matchAll(/^\s+uses:\s+([^#\s]+)(?:\s+#.*)?$/gmu)]
      .map((match) => match[1])
      .filter((reference) => !reference.startsWith("./"));

    expect(actionReferences.length).toBeGreaterThan(0);
    for (const reference of actionReferences) {
      expect(reference).toMatch(/@[0-9a-f]{40}$/u);
    }
  });
});

// The handoff reader's behaviour is tested against a fake GitHub in
// scripts/ci/github-await-handoff.test.mjs; these pin the shared shape.
/*
 * #2127/#2128 (item 2): GitLab may tell GitHub that a commit is already
 * published (empty back-merge, promoted hotfix). Only the wait job allows the
 * script to hear it, and it checks out both parents so the script can compare
 * trees. `publish` runs only when the wait job's already_published output is
 * not "true"; verify_bootstrap follows publish with success(), so it does not
 * run either and the run ends green with nothing written to GHCR.
 */
describe("publish-from-gitlab workflow, a commit GitLab says is already published (#2127, #2128)", () => {
  const uncommented = (text) => text.split("\n").filter((line) => !/^\s*#/u.test(line)).join("\n");

  // What a value or an if: comes to on a ref: the expressions used here read the
  // same in JavaScript.
  const evaluate = (expression, ref) => {
    const github = { ref, ref_name: ref.replace(/^refs\/(?:heads|tags)\//u, ""), repository: "Example-Owner/orbit", repository_owner: "Example-Owner" };
    const env = { REGISTRY: "ghcr.io", IMAGE_NAME: github.repository };
    return new Function("github", "env", `return (${expression});`)(github, env);
  };
  const render = (value, ref) =>
    value
      .trim()
      .replace(/^(["'])(.*)\1$/u, "$2")
      .replace(/\$\{\{(.*?)\}\}/gu, (_all, expression) => String(evaluate(expression, ref)));
  const stepsOfWait = () => split().wait.text.split(/\n(?=      - )/u).map(uncommented);
  const isEvidence = (step) => step.includes("bash scripts/ci/github-await-handoff.sh");
  const isCrane = (step) => step.includes("scripts/ci/ensure-crane.sh");
  const envOfEvidence = (name, ref) => {
    const line = new RegExp(`\\n\\s+${name}:(.*)`, "u").exec(stepsOfWait().find(isEvidence));
    expect(line, `${name} in the evidence step`).not.toBeNull();
    return render(line[1], ref);
  };
  const PREVIEW = "refs/heads/preview";
  const OTHER_REFS = ["refs/heads/hotfix/x", "refs/heads/hotfix/preview", "refs/heads/preview-2", "refs/heads/dev", "refs/tags/preview"];

  it("only the wait job sets ORBIT_ALLOW_ALREADY_PUBLISHED, to 1 on the branch preview and to nothing on any other ref", () => {
    const { jobs, wait } = split();
    expect(envOfEvidence("ORBIT_ALLOW_ALREADY_PUBLISHED", PREVIEW)).toBe("1");
    for (const ref of OTHER_REFS) expect(envOfEvidence("ORBIT_ALLOW_ALREADY_PUBLISHED", ref), ref).toBe("");
    expect(uncommented(workflow).match(/ORBIT_ALLOW_ALREADY_PUBLISHED/gu)).toHaveLength(1);
    for (const job of jobs.filter((other) => other.name !== wait.name)) {
      expect(job.text, job.name).not.toContain("ORBIT_ALLOW_ALREADY_PUBLISHED");
    }
  });

  it("the evidence step is told Orbit's own repository and its public image (gate 2)", () => {
    expect(envOfEvidence("ORBIT_SOURCE_REPO", PREVIEW)).toBe("Example-Owner/orbit");
    expect(envOfEvidence("ORBIT_GHCR_IMAGE", PREVIEW)).toBe("ghcr.io/Example-Owner/orbit");
  });

  it("the wait job puts the pinned crane on PATH before the evidence step, on preview only (gate 2)", () => {
    const steps = stepsOfWait();
    const at = steps.findIndex(isCrane);
    expect(at, "a step that runs ensure-crane.sh").toBeGreaterThan(steps.findIndex((step) => step.includes("uses: actions/checkout@")));
    expect(at).toBeLessThan(steps.findIndex(isEvidence));
    const condition = /\n\s+if:(.*)/u.exec(steps[at]);
    expect(condition, "an if: on that step").not.toBeNull();
    const starts = (ref) => Boolean(evaluate(condition[1].replace(/\$\{\{|\}\}/gu, ""), ref));
    expect(starts(PREVIEW)).toBe(true);
    for (const ref of OTHER_REFS) expect(starts(ref), ref).toBe(false);

    // Run the step with a stand-in for the script: its folder ends up in GITHUB_PATH.
    const script = /\n\s+run: (?:\|\n([\s\S]*)|(.*))/u.exec(steps[at]);
    const dir = mkdtempSync(join(tmpdir(), "wait-crane-"));
    mkdirSync(join(dir, "scripts/ci"), { recursive: true });
    writeFileSync(join(dir, "scripts/ci/ensure-crane.sh"), "echo /pinned/crane/folder\n");
    const result = spawnSync("bash", ["-e", "-c", script[1] ?? script[2]], { cwd: dir, encoding: "utf8", env: { PATH: process.env.PATH, GITHUB_PATH: join(dir, "path") } });
    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(join(dir, "path"), "utf8")).toBe("/pinned/crane/folder\n");
  });

  it("the wait job's permissions stay contents: read and nothing else", () => {
    const block = /\n {4}permissions:\n((?: {6}.*\n)+)/u.exec(split().wait.text);
    expect(uncommented(block[1]).trim()).toBe("contents: read");
  });

  it("the wait job checks out both parents of the merge commit (fetch-depth: 2)", () => {
    const { wait } = split();
    expect(wait.text).toMatch(/uses: actions\/checkout@[\s\S]*?\n\s+fetch-depth:\s*2\s*\n/u);
  });

  it("the wait job has an already_published output, taken from the step that runs the await script", () => {
    const { wait } = split();
    const output = /\n    outputs:\n(?:      .*\n)*?      already_published: \$\{\{ steps\.([\w-]+)\.outputs\.already_published \}\}/u.exec(wait.text);
    expect(output, "a job output already_published").not.toBeNull();
    const step = new RegExp(`id: ${output[1]}\\n(?:.*\\n)*?.*bash scripts/ci/github-await-handoff\\.sh`, "u");
    expect(wait.text).toMatch(step);
  });

  it("publish runs only when that output is not 'true', and still needs the wait job", () => {
    const { wait, locked } = split();
    expect(needsOf(locked)).toContain(wait.name);
    const condition = /\n    if: ([^\n]*)\n/u.exec(`${locked.text}\n`);
    expect(condition, "an if: on the publish job").not.toBeNull();
    expect(condition[1]).toContain(`needs.${wait.name}.outputs.already_published`);
    expect(condition[1]).toMatch(/!= ?'true'|!\(.*== ?'true'.*\)/u);
  });

  it("verify_bootstrap needs publish and runs only after a success of it, so it does not run when publish is skipped", () => {
    const { locked, verify } = split();
    expect(needsOf(verify)).toContain(locked.name);
    expect(verify.text).toMatch(/\n    if: success\(\) && /u);
  });

  it("nothing on GHCR is written outside the publish job", () => {
    const { jobs, wait, locked } = split();
    for (const job of jobs.filter((other) => other.name !== locked.name)) {
      expect(job.text, job.name).not.toContain("crane copy");
      expect(job.text, job.name).not.toContain("packages: write");
    }
    expect(wait.text).not.toContain("packages: write");
  });
});

describe("github-await-handoff.sh", () => {
  it("waits out a missing handoff with a retry hint at the deadline", () => {
    expect(awaitScript).toContain("gave up after ${wait_minutes} minutes");
    expect(awaitScript).toContain("gh run rerun <id> --failed");
  });

  it("reads the evidence the jobs wrote, handed off in the shape they write", () => {
    // The record script, the handoff job and the reader must agree on the
    // file and its fields.
    expect(recordScript).toContain('output="${output_dir}/gitlab-tested-image.json"');
    expect(ci).toContain(".orbit-supply-chain/gitlab-tested-image.json \\\n");
    expect(awaitScript).toContain("readonly EVIDENCE=gitlab-tested-image.json");
    for (const field of ["commit", "ref", "pipelineId", "imageDigest", "imageReference", "recordedAt"]) {
      expect(recordScript).toContain(`"${field}":`);
      expect(awaitScript).toContain(field);
    }
  });

  it("refuses evidence for another commit, ref or pipeline, a foreign registry, or stale evidence", () => {
    expect(awaitScript).toContain('[[ "$recorded_commit" == "$ORBIT_COMMIT" ]]');
    expect(awaitScript).toContain('[[ "$recorded_ref" == "$ORBIT_REF" ]]');
    expect(awaitScript).toContain('[[ "$recorded_pipeline" == "$handoff_pipeline" ]]');
    // The shared name is anchored (^sha256:<64 hex>$) in release-metadata-patterns.sh (#1363).
    expect(awaitScript).toContain('[[ "$digest" =~ $ORBIT_DIGEST_PATTERN ]]');
    expect(awaitScript).toContain('[[ "$source_reference" == "${registry}/"*"@${digest}"');
    expect(awaitScript).toContain("7 * 24 * 3600");
  });
});

describe("gitlab-record-tested-image.sh", () => {
  // The job hands the script exactly what the reader later demands:
  // "<registry>/<path>@<digest>". Job 1504 (pipeline 247) pushed the image and
  // then failed here, because the reference check had no room for the "@"
  // (#818).
  const digest = `sha256:${"ab".repeat(32)}`;
  const reference = `registry.example/ai/orbit@${digest}`;
  const env = {
    ...process.env,
    CI_COMMIT_SHA: "0123456789abcdef0123456789abcdef01234567",
    CI_COMMIT_REF_NAME: "preview",
    CI_PIPELINE_ID: "247",
    CI_PIPELINE_URL: "https://gitlab.example/ai/orbit/-/pipelines/247",
  };
  // The script writes under its own repository root, so each run gets a
  // throwaway copy of that layout rather than writing into this checkout.
  const run = (...args) => {
    const root = mkdtempSync(join(tmpdir(), "orbit-record-"));
    mkdirSync(join(root, "scripts", "ci"), { recursive: true });
    const script = join(root, "scripts", "ci", "gitlab-record-tested-image.sh");
    copyFileSync(new URL("./ci/gitlab-record-tested-image.sh", import.meta.url), script);
    copyFileSync(new URL("./release-metadata-patterns.sh", import.meta.url), join(root, "scripts", "release-metadata-patterns.sh"));
    const result = spawnSync("bash", [script, ...args], { cwd: root, env, encoding: "utf8" });
    return { ...result, output: join(root, ".orbit-supply-chain", "gitlab-tested-image.json") };
  };

  it("records the digest reference the publish job passes", () => {
    const result = run(reference, digest);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    const written = JSON.parse(readFileSync(result.output, "utf8"));
    expect(written.imageReference).toBe(reference);
    expect(written.imageDigest).toBe(digest);
  });

  it("records the policy version when the caller binds one (#661), and omits it otherwise", () => {
    const policyVersion = `sha256:${"ef".repeat(32)}`;
    const withPolicy = run(reference, digest, policyVersion);
    expect(withPolicy.stderr).toBe("");
    expect(withPolicy.status).toBe(0);
    expect(JSON.parse(readFileSync(withPolicy.output, "utf8")).policyVersion).toBe(policyVersion);

    const withoutPolicy = run(reference, digest);
    expect(withoutPolicy.status).toBe(0);
    expect("policyVersion" in JSON.parse(readFileSync(withoutPolicy.output, "utf8"))).toBe(false);
  });

  it("refuses a malformed policy version rather than recording it", () => {
    const result = run(reference, digest, "v7-of-the-policy");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("policy version is not a sha256 value");
  });

  it("refuses a reference that names another digest, a tag, or nothing immutable", () => {
    for (const bad of [
      `registry.example/ai/orbit@sha256:${"cd".repeat(32)}`,
      "registry.example/ai/orbit:preview",
      "registry.example/ai/orbit",
      `registry.example/ai/orbit@${digest} --oops`,
    ]) {
      const result = run(bad, digest);
      expect(result.status, bad).toBe(1);
      expect(result.stderr, bad).toContain("image reference");
    }
  });
});

/*
 * The copy step's referrer filter (D-S6 43a addendum 2): the node -e script is
 * sliced out of the workflow and run on sample referrer indexes, passed the
 * predicate type the way the step does.
 */
describe("publish-from-gitlab copy step referrer filter", () => {
  const VALIDATION_TYPE = "https://tomlawson.io/attestations/orbit-validation/v1";
  const SPDX_TYPE = "https://spdx.dev/Document";
  const BUNDLE = "application/vnd.dev.sigstore.bundle.v0.3+json";
  const stepStart = workflow.indexOf("name: Copy the exact tested digest");
  const step = workflow.slice(stepStart);
  const open = step.indexOf("node -e '");
  const close = step.indexOf("' -- \"${predicate_type}\"", open);
  const filter = step.slice(open + "node -e '".length, close);
  const d = (c) => `sha256:${c.repeat(64)}`;
  const referrer = (digest, predicateType, artifactType = BUNDLE) => ({
    mediaType: "application/vnd.oci.image.manifest.v1+json",
    digest,
    size: 1,
    artifactType,
    annotations: predicateType === undefined ? {} : { "dev.sigstore.bundle.predicateType": predicateType },
  });
  const runFilter = (manifests) =>
    spawnSync("node", ["-e", filter, "--", VALIDATION_TYPE], {
      input: JSON.stringify({ schemaVersion: 2, manifests }),
      encoding: "utf8",
    });

  it("the extracted filter is the step's node script, and the step passes it the verifier's predicate type", () => {
    expect(open).toBeGreaterThan(-1);
    expect(close).toBeGreaterThan(open);
    expect(filter).toContain("process.argv[1]");
    expect(step).toContain("sed -n 's/^readonly PREDICATE_TYPE=");
    const verifier = readFileSync(new URL("./ci/verify-validation-evidence.sh", import.meta.url), "utf8");
    expect(verifier).toContain(`readonly PREDICATE_TYPE="${VALIDATION_TYPE}"`);
  });

  it("prints both the validation and the SBOM referrer digests when both are present", () => {
    const r = runFilter([referrer(d("a"), VALIDATION_TYPE), referrer(d("b"), SPDX_TYPE)]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout.split("\n").filter(Boolean).sort()).toEqual([d("a"), d("b")]);
  });

  it("prints nothing when only an SBOM referrer is present", () => {
    const r = runFilter([referrer(d("b"), SPDX_TYPE)]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toBe("");
  });

  it("never prints a referrer of another artifactType, even with a wanted predicateType", () => {
    const r = runFilter([
      referrer(d("a"), VALIDATION_TYPE),
      referrer(d("b"), SPDX_TYPE),
      referrer(d("c"), VALIDATION_TYPE, "application/vnd.example.other"),
      referrer(d("e"), SPDX_TYPE, "application/vnd.example.other"),
    ]);
    expect(r.stdout.split("\n").filter(Boolean).sort()).toEqual([d("a"), d("b")]);
  });

  it("never prints a referrer of another predicateType or with none", () => {
    const r = runFilter([
      referrer(d("a"), VALIDATION_TYPE),
      referrer(d("c"), "https://slsa.dev/provenance/v1"),
      referrer(d("e"), undefined),
    ]);
    expect(r.stdout).toBe(d("a"));
  });

  it("prints nothing for a validation-type referrer of another artifactType alone", () => {
    const r = runFilter([referrer(d("c"), VALIDATION_TYPE, "application/vnd.example.other"), referrer(d("b"), SPDX_TYPE)]);
    expect(r.stdout).toBe("");
  });

  it("refuses the step, naming the missing attestation, when the filter's output is empty", () => {
    const guard = step.indexOf('[[ -n "${referrers}" ]]');
    expect(guard).toBeGreaterThan(close);
    const block = step.slice(guard, step.indexOf("\n          }", guard) + 12);
    expect(block).toContain("no attestation of type");
    expect(block).toContain("to copy");
    expect(block).toMatch(/exit 1/u);
    // Nothing is copied before the guard.
    expect(step.slice(0, guard)).not.toContain("crane copy");
  });
});

/*
 * The whole copy step run against stubs (#1862): only referrers whose bundle
 * verifies under cosign.pub, for the subject digest, with the predicate type
 * their label claims, may reach GHCR; one that does not stops everything.
 * The step's run script is sliced out of the workflow and run in a throwaway
 * copy of the repository layout with crane and cosign stubbed on PATH. The
 * crane stub serves the referrer index, each referrer's manifest and bundle
 * blob, and logs every copy; the cosign stub fails for a referrer marked
 * unverifiable (wherever the step hands it: argument, file or stdin), and
 * prints the predicate type the referrer really carries.
 */
describe("publish-from-gitlab copy step verifies each referrer before copying (#1862)", () => {
  const VALIDATION_TYPE = "https://tomlawson.io/attestations/orbit-validation/v1";
  const SPDX_TYPE = "https://spdx.dev/Document";
  const BUNDLE = "application/vnd.dev.sigstore.bundle.v0.3+json";
  const IMAGE_DIGEST = `sha256:${"1".repeat(64)}`;
  const EMPTY_DIGEST = "sha256:44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a";
  const COMMIT = "c".repeat(40);
  const stepStart = workflow.indexOf("- name: Copy the exact tested digest");
  const stepText = workflow.slice(stepStart, workflow.indexOf("\n      - name:", stepStart + 1));
  const runLines = stepText.slice(stepText.indexOf("run: |\n") + "run: |\n".length).split("\n");
  const stepScript = runLines.map((line) => line.replace(/^ {10}/u, "")).join("\n");
  const script = stepScript;
  const hex = (digest) => digest.replace(/^sha256:/u, "");
  // The stub bundle names its referrer and the subject its statement attests.
  const bundleOf = (digest, subject = IMAGE_DIGEST) => JSON.stringify({ mediaType: BUNDLE, stubReferrer: digest, stubSubject: subject });

  const CRANE = String.raw`#!/usr/bin/env bash
printf 'crane\x1f%s\n' "$*" >> "$STUB_LOG"
case "$1" in
  digest) printf '%s\n' "$STUB_IMAGE_DIGEST" ;;
  manifest)
    case "$2" in
      *:sha256-*)
        cat "$STUB_DIR/index.json"
        [[ -f "$STUB_DIR/indexpad" ]] && head -c "$(cat "$STUB_DIR/indexpad")" /dev/zero | tr '\0' ' '
        exit 0 ;;
      *@sha256:*)
        d="@{2##*@sha256:}"; cat "$STUB_DIR/manifest-$d.json"
        [[ -f "$STUB_DIR/manifestpad-$d" ]] && head -c "$(cat "$STUB_DIR/manifestpad-$d")" /dev/zero | tr '\0' ' '
        exit 0 ;;
    esac ;;
  blob)
    d="@{2##*@sha256:}"; cat "$STUB_DIR/bundle-$d.json" || exit 1
    # Streams padding past what the manifest declared: a registry is not bound by it.
    [[ -f "$STUB_DIR/blobpad-$d" ]] && head -c "$(cat "$STUB_DIR/blobpad-$d")" /dev/zero | tr '\0' ' '
    exit 0 ;;
  copy) ;;
  *) printf 'crane test stub: unsupported subcommand: %s\n' "$*" >&2; exit 97 ;;
esac
`.replaceAll("@{", "${");
  const COSIGN = String.raw`#!/usr/bin/env bash
printf 'cosign\x1f%s\n' "$*" >> "$STUB_LOG"
seen="$*"
type=""; prev=""; given=""
for a in "$@"; do
  [[ -f "$a" ]] && seen="$seen $(cat "$a")"
  [[ "$prev" == "--type" ]] && type="$a"
  [[ "$prev" == "--digest" ]] && given="$a"
  [[ "$a" == --type=* ]] && type="@{a#--type=}"
  prev="$a"
done
[[ -t 0 ]] || seen="$seen $(cat)"
# --digest must be the image digest under test, and the bundle's statement
# must attest exactly that subject (a bundle for another digest fails).
if [[ -n "$given" && "$given" != "@{STUB_IMAGE_DIGEST#sha256:}" ]]; then
  printf 'Error: --digest %s is not the digest under test\n' "$given" >&2
  exit 1
fi
subject="$(grep -o '"stubSubject":"sha256:[0-9a-f]*"' <<< "$seen" | head -1 | cut -d'"' -f4)"
if [[ -n "$given" && -n "$subject" && "$subject" != "sha256:$given" ]]; then
  printf 'Error: the statement subject %s does not match --digest %s\n' "$subject" "$given" >&2
  exit 1
fi
for f in "$STUB_DIR"/bad-*; do
  [[ -e "$f" ]] || continue
  d="@{f##*/bad-}"
  if [[ "$seen" == *"sha256:$d"* || "$seen" == *"$d"* ]]; then
    printf 'Error: no matching signatures: invalid signature for %s\n' "$d" >&2
    exit 1
  fi
done
actual="$STUB_DEFAULT_TYPE"
for f in "$STUB_DIR"/type-*; do
  [[ -e "$f" ]] || continue
  d="@{f##*/type-}"
  [[ "$seen" == *"$d"* ]] && actual="$(cat "$f")"
done
want="$type"
[[ "$want" == spdxjson ]] && want="https://spdx.dev/Document"
if [[ -n "$want" && "$want" != "$actual" ]]; then
  printf 'Error: none of the attestations match the predicate type: %s\n' "$type" >&2
  exit 1
fi
payload="$(printf '{"predicateType":"%s","subject":[{"digest":{"sha256":"%s"}}]}' "$actual" "@{STUB_IMAGE_DIGEST#sha256:}" | base64 -w0)"
printf '{"payloadType":"application/vnd.in-toto+json","payload":"%s","signatures":[]}\n' "$payload"
`.replaceAll("@{", "${");

  /**
   * referrers: [{ digest, label, verifies = true, actualType = label,
   * bundleSubject = the image, manifestSubject = the image, blobMissing = false,
   * layerSize = 1 }]
   */
  const runCopy = (referrers, { indexPad } = {}) => {
    const root = mkdtempSync(join(tmpdir(), "orbit-copy-step-"));
    const bin = join(root, "bin");
    const stub = join(root, "stub");
    mkdirSync(join(root, "scripts", "ci"), { recursive: true });
    mkdirSync(bin);
    mkdirSync(stub);
    for (const file of ["release-metadata-patterns.sh", "ci/verify-validation-evidence.sh"]) {
      copyFileSync(new URL(`./${file}`, import.meta.url), join(root, "scripts", file));
    }
    // #1231: the verifier sources the helper that decides which key is
    // trusted (and whatever that sources), so it travels with it.
    for (const file of sourcedFiles(new URL("./ci/verify-validation-evidence.sh", import.meta.url).pathname)) {
      mkdirSync(dirname(join(root, relative(repoRoot, file))), { recursive: true });
      copyFileSync(file, join(root, relative(repoRoot, file)));
    }
    copyFileSync(new URL("../cosign.pub", import.meta.url), join(root, "cosign.pub"));
    for (const [name, body] of [["crane", CRANE], ["cosign", COSIGN]]) {
      writeFileSync(join(bin, name), body);
      chmodSync(join(bin, name), 0o755);
    }
    writeFileSync(join(root, "scripts", "ci", "ensure-cosign.sh"), `#!/usr/bin/env bash\nprintf '%s\\n' '${join(bin, "cosign")}'\n`);
    writeFileSync(
      join(stub, "index.json"),
      JSON.stringify({
        schemaVersion: 2,
        manifests: referrers.map((r) => ({
          mediaType: "application/vnd.oci.image.manifest.v1+json",
          digest: r.digest,
          size: 1,
          artifactType: BUNDLE,
          annotations: { "dev.sigstore.bundle.predicateType": r.label },
        })),
      }),
    );
    if (indexPad) writeFileSync(join(stub, "indexpad"), String(indexPad));
    for (const r of referrers) {
      if (r.manifestPad) writeFileSync(join(stub, `manifestpad-${hex(r.digest)}`), String(r.manifestPad));
      if (r.blobPad) writeFileSync(join(stub, `blobpad-${hex(r.digest)}`), String(r.blobPad));
      writeFileSync(
        join(stub, `manifest-${hex(r.digest)}.json`),
        JSON.stringify({
          schemaVersion: 2,
          mediaType: "application/vnd.oci.image.manifest.v1+json",
          artifactType: r.manifestArtifactType ?? BUNDLE,
          // What cosign 3.x attaches: the OCI empty descriptor as the config, and the
          // predicate type (with the bundle content kind) as manifest annotations.
          config: r.config ?? { mediaType: "application/vnd.oci.empty.v1+json", digest: EMPTY_DIGEST, size: 2 },
          annotations: { "dev.sigstore.bundle.content": "dsse-envelope", "dev.sigstore.bundle.predicateType": r.manifestPredicateType ?? r.label },
          layers: [{ mediaType: BUNDLE, digest: r.digest, size: r.layerSize ?? 1 }],
          subject: { mediaType: "application/vnd.oci.image.manifest.v1+json", digest: r.manifestSubject ?? IMAGE_DIGEST, size: 1 },
        }),
      );
      if (r.blobMissing !== true) writeFileSync(join(stub, `bundle-${hex(r.digest)}.json`), bundleOf(r.digest, r.bundleSubject));
      if (r.verifies === false) writeFileSync(join(stub, `bad-${hex(r.digest)}`), "");
      writeFileSync(join(stub, `type-${hex(r.digest)}`), r.actualType ?? r.label);
    }
    const log = join(root, "calls.log");
    writeFileSync(log, "");
    const outputFile = join(root, "github-output");
    writeFileSync(outputFile, "");
    const scriptFile = join(root, "step.sh");
    writeFileSync(scriptFile, script);
    const result = spawnSync("bash", [scriptFile], {
      cwd: root,
      encoding: "utf8",
      input: "",
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        REGISTRY: "ghcr.io",
        IMAGE_NAME: "Owner/Orbit",
        THROWAWAY_IMAGE: "127.0.0.1:5000/ai/orbit",
        SOURCE: `127.0.0.1:5000/ai/orbit@${IMAGE_DIGEST}`,
        DIGEST: IMAGE_DIGEST,
        GITHUB_SHA: COMMIT,
        GITHUB_OUTPUT: outputFile,
        GITHUB_WORKSPACE: root,
        ORBIT_COSIGN: join(bin, "cosign"),
        STUB_LOG: log,
        STUB_DIR: stub,
        STUB_IMAGE_DIGEST: IMAGE_DIGEST,
        STUB_DEFAULT_TYPE: VALIDATION_TYPE,
      },
    });
    const lines = readFileSync(log, "utf8").split("\n").filter(Boolean);
    const copies = lines.filter((line) => line.startsWith("crane\x1fcopy ")).map((line) => line.slice("crane\x1f".length));
    return { result, lines, copies, output: readFileSync(outputFile, "utf8") };
  };

  const d = (c) => `sha256:${c.repeat(64)}`;

  it("is a shell script that parses: no apostrophe inside the node -e single-quoted block ends it early", () => {
    const parsed = spawnSync("bash", ["-n"], { input: stepScript, encoding: "utf8" });
    expect(parsed.stderr).toBe("");
    expect(parsed.status).toBe(0);
  });

  const ok = { digest: d("a"), label: VALIDATION_TYPE };
  const okSbom = { digest: d("b"), label: SPDX_TYPE };

  it("copies the image and every labelled referrer when all of them verify under cosign.pub", () => {
    const { result, copies, output } = runCopy([ok, okSbom]);
    expect(result.status, result.stderr).toBe(0);
    expect(copies).toEqual([
      `copy ${`127.0.0.1:5000/ai/orbit@${IMAGE_DIGEST}`} ghcr.io/owner/orbit:sha-${COMMIT}`,
      `copy 127.0.0.1:5000/ai/orbit@${ok.digest} ghcr.io/owner/orbit@${ok.digest}`,
      `copy 127.0.0.1:5000/ai/orbit@${okSbom.digest} ghcr.io/owner/orbit@${okSbom.digest}`,
    ]);
    expect(output).toContain("image=ghcr.io/owner/orbit");
  });

  it("puts each labelled referrer to cosign with the committed key before the first copy", () => {
    const { result, lines } = runCopy([ok, okSbom]);
    expect(result.status, result.stderr).toBe(0);
    const verifies = lines.filter((line) => line.startsWith("cosign\x1f"));
    for (const referrer of [ok, okSbom]) {
      expect(verifies.some((line) => line.includes(hex(referrer.digest))), referrer.digest).toBe(true);
    }
    expect(verifies.every((line) => line.includes("cosign.pub"))).toBe(true);
    const firstCopy = lines.findIndex((line) => line.startsWith("crane\x1fcopy "));
    expect(lines.findLastIndex((line) => line.startsWith("cosign\x1f"))).toBeLessThan(firstCopy);
  });

  it("fails naming the digest, and copies nothing, when a validation-labelled referrer does not verify under cosign.pub", () => {
    const rogue = { digest: d("e"), label: VALIDATION_TYPE, verifies: false };
    const { result, copies } = runCopy([ok, okSbom, rogue]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(rogue.digest);
    expect(result.stderr).toContain("cosign.pub");
    expect(result.stderr).not.toContain(ok.digest);
    expect(copies).toEqual([]);
  });

  it("fails naming the digest, and copies nothing, when an SPDX-labelled referrer does not verify under cosign.pub", () => {
    const rogue = { digest: d("f"), label: SPDX_TYPE, verifies: false };
    const { result, copies } = runCopy([ok, okSbom, rogue]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(rogue.digest);
    expect(result.stderr).toContain("cosign.pub");
    expect(result.stderr).not.toContain(okSbom.digest);
    expect(copies).toEqual([]);
  });

  it("fails and copies nothing when a referrer's verified predicate type differs from its label", () => {
    const liar = { digest: d("9"), label: SPDX_TYPE, actualType: "https://slsa.dev/provenance/v1" };
    const { result, copies } = runCopy([ok, liar]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(liar.digest);
    expect(copies).toEqual([]);
  });

  it("refuses a referrer whose bundle attests another digest than the image, and copies nothing", () => {
    const wrong = { digest: d("7"), label: VALIDATION_TYPE, bundleSubject: d("2") };
    const { result, copies } = runCopy([ok, wrong]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(wrong.digest);
    expect(copies).toEqual([]);
  });

  it("refuses a referrer whose manifest has another image as its subject, and copies nothing", () => {
    const wrong = { digest: d("6"), label: SPDX_TYPE, manifestSubject: d("2") };
    const { result, copies } = runCopy([ok, wrong]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(wrong.digest);
    expect(copies).toEqual([]);
  });

  it("refuses a referrer whose config is a non-empty blob, and copies nothing (#1848 D-S2)", () => {
    const wrong = { digest: d("4"), label: VALIDATION_TYPE, config: { mediaType: "application/vnd.example.payload+json", digest: d("9"), size: 4096 } };
    const { result, copies } = runCopy([ok, wrong]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(wrong.digest);
    expect(copies).toEqual([]);
  });

  it("refuses a referrer whose manifest artifactType is not the sigstore bundle type, and copies nothing (#1848 D-S2)", () => {
    const wrong = { digest: d("3"), label: SPDX_TYPE, manifestArtifactType: "application/vnd.example.other" };
    const { result, copies } = runCopy([ok, wrong]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(wrong.digest);
    expect(copies).toEqual([]);
  });

  it("refuses a referrer whose manifest predicateType annotation differs from its label, and copies nothing (#1848 D-S2)", () => {
    const wrong = { digest: d("2"), label: VALIDATION_TYPE, manifestPredicateType: "https://slsa.dev/provenance/v1" };
    const { result, copies } = runCopy([ok, wrong]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(wrong.digest);
    expect(copies).toEqual([]);
  });

  it("still copies a normal cosign 3.x referrer: empty config, bundle artifactType, matching annotation (#1848 D-S2)", () => {
    const { result, copies } = runCopy([ok, okSbom]);
    expect(result.status).toBe(0);
    expect(copies.length).toBe(3);
  });

  it("refuses a referrer whose bundle blob cannot be fetched, and copies nothing", () => {
    const gone = { digest: d("5"), label: VALIDATION_TYPE, blobMissing: true };
    const { result, copies } = runCopy([okSbom, gone]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(gone.digest);
    expect(copies).toEqual([]);
  });

  describe("bounded bundle size", () => {
    const LIMIT = 16 * 1024 * 1024;

    it("refuses a referrer whose bundle layer is over 16 MiB before fetching its blob, and copies nothing", () => {
      const big = { digest: d("4"), label: SPDX_TYPE, layerSize: LIMIT + 1 };
      const { result, copies, lines } = runCopy([ok, big]);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain(big.digest);
      expect(result.stderr).toMatch(/16 ?MiB|larger than|too large|size/iu);
      expect(lines.filter((line) => line.startsWith("crane\x1fblob ") && line.includes(hex(big.digest)))).toEqual([]);
      expect(copies).toEqual([]);
    });

    it("accepts a referrer whose bundle layer is exactly 16 MiB", () => {
      const edge = { digest: d("3"), label: SPDX_TYPE, layerSize: LIMIT };
      const { result, copies } = runCopy([ok, edge]);
      expect(result.status, result.stderr).toBe(0);
      expect(copies).toHaveLength(3);
    });
  });

  describe("every registry read is cut off at a hard limit (#1862)", () => {
    const LIMIT = 16 * 1024 * 1024;
    const OVER = LIMIT + 4 * 1024 * 1024;
    const tooLarge = /too large|exceed|larger than|over the (?:16 ?MiB )?limit|limit/iu;

    it("refuses a bundle blob that streams past its declared size and the cap, and copies nothing", () => {
      const liar = { digest: d("6"), label: SPDX_TYPE, layerSize: 1, blobPad: OVER };
      const { result, copies } = runCopy([ok, liar]);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain(liar.digest);
      expect(result.stderr).toMatch(tooLarge);
      expect(copies).toEqual([]);
    });

    it("refuses a bundle blob that streams past the cap although it declares exactly 16 MiB, and copies nothing", () => {
      const liar = { digest: d("7"), label: SPDX_TYPE, layerSize: LIMIT, blobPad: OVER };
      const { result, copies } = runCopy([ok, liar]);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain(liar.digest);
      expect(result.stderr).toMatch(tooLarge);
      expect(copies).toEqual([]);
    });

    it("refuses an oversized handoff index, naming the index, and copies nothing", () => {
      const { result, copies } = runCopy([ok, okSbom], { indexPad: OVER });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toMatch(/index/iu);
      expect(result.stderr).toMatch(tooLarge);
      expect(copies).toEqual([]);
    });

    it("refuses an oversized referrer manifest, naming the referrer, and copies nothing", () => {
      const big = { digest: d("9"), label: SPDX_TYPE, manifestPad: OVER };
      const { result, copies } = runCopy([ok, big]);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain(big.digest);
      expect(result.stderr).toMatch(tooLarge);
      expect(copies).toEqual([]);
    });

    it("still copies everything when the index, manifests and blobs are in limit, with some padding", () => {
      const padded = { digest: d("d"), label: SPDX_TYPE, layerSize: 4096, blobPad: 4000, manifestPad: 1024 };
      const { result, copies } = runCopy([ok, padded], { indexPad: 1024 });
      expect(result.status, result.stderr).toBe(0);
      expect(copies).toHaveLength(3);
    });
  });

  it("fails and copies nothing when a validation-labelled referrer really carries the SPDX type", () => {
    const liar = { digest: d("8"), label: VALIDATION_TYPE, actualType: SPDX_TYPE };
    const { result, copies } = runCopy([liar, okSbom]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(liar.digest);
    expect(copies).toEqual([]);
  });

  it("keeps the header's promise and says in the step's comment that each referrer is verified before the copy", () => {
    expect(workflow).toContain("Nothing unverified is written to GHCR");
    const comment = workflow.slice(workflow.lastIndexOf("\n\n", stepStart), stepStart);
    expect(comment).toMatch(/each referrer[^.]*verif|verif[^.]*each referrer/iu);
    expect(comment).toContain("cosign.pub");
  });
});
