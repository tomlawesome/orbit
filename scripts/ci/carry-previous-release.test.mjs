/*
 * scripts/ci/carry-previous-release.sh (#1480) saves the previous build's
 * signed release manifest, from the GitLab jobs API, under
 * .orbit-supply-chain/previous/ so a later consumer can find it with no job
 * ID. It must never leave a silent gap (#1607 D-F1-1, D-F2-1, D-F5): anything
 * it cannot fetch or trust is a loud failure, a non-zero exit with nothing
 * written and a message naming its cause.
 *
 * The interface under test (#1607 review items 1-4):
 *  - the predecessor is the newest job named record_image, status success, on
 *    CI_COMMIT_REF_NAME (GET /projects/:id/jobs?scope[]=success&ref=<ref>&
 *    per_page=100, filtered again on the client, CI_JOB_ID excluded, X-Next-Page
 *    followed to a page cap), not the newest pipeline;
 *  - its manifest, the signature from the sign_evidence job of the same
 *    pipeline, and its own previous/ pair are fetched by job id;
 *  - `carry-previous-release.sh --prepare` runs BEFORE the image push: the
 *    lookup, the fetches, the verification against cosign.pub and the staging.
 *    Any failure fails the job before the push. Nothing is saved under previous/.
 *  - `carry-previous-release.sh <published digest>` runs after the push: it
 *    picks the predecessor pair (or the carried pair when the predecessor's
 *    digest is the published one) and moves it into previous/;
 *  - every API call's HTTP status is read: only a 404 on a by-job artifact
 *    file means "absent"; any other status, a non-JSON listing or a transport
 *    error fails, naming the status and URL, never the token.
 *
 * curl is stubbed on PATH by CURL_STUB below: it serves routes (status code,
 * headers, body, or a transport error) from a JSON file, and honours
 * --output, --write-out (%{http_code}, %header{name}), --dump-header,
 * --include and --fail the way curl does.
 *
 * Before saving, the script runs scripts/ci/verify-release-manifest.sh on each
 * staged pair (the manifest must verify against cosign.pub). That verifier is
 * the real one, not edited: its cosign check is stubbed through ORBIT_COSIGN
 * (a script that accepts, or rejects per STUB_COSIGN_REJECT /
 * STUB_COSIGN_REJECT_MATCH, and keeps a copy of every pair it was asked to
 * verify), and its openssl check runs for real against a throwaway P-256 key
 * (the rehearsal pair, ORBIT_PUBLISH_REHEARSAL=true and
 * ORBIT_REHEARSAL_PUBLIC_KEY, #1231), so a "good" pair carries a genuine signature.
 */

import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { PROCESS_TEST_TIMEOUT_MS } from "../process-budget.mjs";
import { script, repoRoot, API, PROJECT, CURRENT, OLDER, THIRD, SIG_BYTES, OWN_JOB, REC, SIGN, PIPE, testTempDir, keyDir, PUBLIC_KEY, openssl, signManifest, listingKey, pipelineKey, artifactKey, jsonBody, job, listing, without, manifest, MANIFEST, SIG, pair, world, run, carry, expectNoToken, expectTokenOnlyInHeaderFile, output, expectLoudFailure, expectPrepareFailure, expectFinalFailure, savedPair, expectFirstRelease, HTTP_FAILURES } from "./carry-previous-release-support.mjs";

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS });

describe("carry-previous-release.sh", () => {
  it("normal case: --prepare then the digest saves the predecessor's manifest and signature byte-for-byte", () => {
    const own = pair(OLDER);
    const r = carry({ routes: world(own) });
    expect(r.prepare.status, r.prepare.stderr + r.prepare.stdout).toBe(0);
    expect(r.final.status, r.final.stderr + r.final.stdout).toBe(0);
    expect(r.previousFiles()).toEqual([MANIFEST, SIG].sort());
    expect(r.previous(MANIFEST).equals(Buffer.from(own.body))).toBe(true);
    expect(r.previous(SIG).equals(Buffer.from(own.sig))).toBe(true);
    expectNoToken(r.prepare);
    expectNoToken(r.final);
    expect(r.tmpEntries()).toEqual([]);
  });

  it("looks the predecessor up by job: lists successful jobs on the ref, then lists that pipeline's jobs, and fetches the manifest from the record_image job, the signature from the same pipeline's sign_evidence job and the record_image job's own previous/ pair, all by job id, with the JOB-TOKEN header from a file, not argv", () => {
    const r = carry({ routes: world(pair(OLDER)) });
    expect(r.result.status, r.result.stderr + r.result.stdout).toBe(0);
    const urls = r.listingUrls();
    expect(urls.length).toBeGreaterThanOrEqual(1);
    const first = new URL(urls[0]).searchParams;
    expect(first.getAll("scope[]")).toEqual(["success"]);
    expect(first.get("ref")).toBe("main");
    expect(first.get("per_page")).toBe("100");
    // The signature comes from the sign_evidence job found in the predecessor's own pipeline.
    const pipelineUrl = r.requestedUrls().find((url) => url.split("?")[0] === `${API}${pipelineKey(PIPE)}`);
    expect(pipelineUrl).toBeDefined();
    // Listed with no scope filter, so a sign_evidence still in flight is seen (#1607 note 48548, item 3).
    expect(new URL(pipelineUrl).searchParams.getAll("scope[]")).toEqual([]);
    const paths = r.requestedPaths();
    expect(paths).toContain(artifactKey(REC, MANIFEST));
    expect(paths).toContain(artifactKey(SIGN, SIG));
    // The predecessor's own carried pair is looked for too (absent here: a 404).
    expect(paths).toContain(artifactKey(REC, `previous/${MANIFEST}`));
    expect(paths).toContain(artifactKey(REC, `previous/${SIG}`));
    // Never the latest-artifacts-by-ref shape, nor a job name in the query.
    expect(r.requestedKeys().filter((key) => key.includes("/jobs/artifacts/") || key.includes("job="))).toEqual([]);
    expectTokenOnlyInHeaderFile(r);
    // ...and the header file is deleted when the script ends: the script's TMPDIR is empty.
    expect(r.tmpEntries()).toEqual([]);
  });

  it("fetches the predecessor's manifest once: manifest and signature come from one build by job id, so there is no second download to compare", () => {
    const r = carry({ routes: world(pair(OLDER)) });
    expect(r.result.status, r.result.stderr + r.result.stdout).toBe(0);
    expect(r.requestedPaths().filter((path) => path === artifactKey(REC, MANIFEST))).toHaveLength(1);
    expect(r.requestedPaths().filter((path) => path === artifactKey(SIGN, SIG))).toHaveLength(1);
  });

  it("URL-encodes the slash in a branch name in the listing, and matches jobs on the decoded ref", () => {
    const own = pair(OLDER);
    const r = carry({
      ref: "hotfix/x",
      routes: world(own, undefined, {
        jobs: [job(601, "record_image", { ref: "hotfix/y", pipeline: 7101 }), job(REC, "record_image", { ref: "hotfix/x", pipeline: PIPE })],
      }),
    });
    expect(r.result.status, r.result.stderr + r.result.stdout).toBe(0);
    expect(r.previous(MANIFEST).equals(Buffer.from(own.body))).toBe(true);
    const urls = r.listingUrls();
    expect(urls.length).toBeGreaterThanOrEqual(1);
    expect(new URL(urls[0]).search).toContain("ref=hotfix%2Fx");
    expect(urls[0]).not.toContain("hotfix/x");
  });

  it("a predecessor whose digest is not the published one is picked even when it carries a pair of its own", () => {
    const own = pair(OLDER);
    const r = carry({ routes: world(own, pair(THIRD)) }, CURRENT);
    expect(r.result.status, r.result.stderr + r.result.stdout).toBe(0);
    expect(r.previous(MANIFEST).equals(Buffer.from(own.body))).toBe(true);
    expect(r.previous(SIG).equals(Buffer.from(own.sig))).toBe(true);
  });

  describe("--prepare and the digest call (#1607 item 4)", () => {
    it("--prepare alone does the lookup, fetches and verifies the pair against cosign.pub, and saves nothing under previous/", () => {
      const own = pair(OLDER);
      const r = run({ routes: world(own) });
      expect(r.result.status, r.result.stderr + r.result.stdout).toBe(0);
      expect(r.hasPrevious()).toBe(false);
      expect(r.previousFiles()).toEqual([]);
      expect(r.requestedPaths()).toContain(artifactKey(REC, MANIFEST));
      const seen = r.verifications();
      expect(seen).toHaveLength(1);
      expect(seen[0].manifest.equals(Buffer.from(own.body))).toBe(true);
      expect(seen[0].sig.equals(Buffer.from(own.sig))).toBe(true);
      expect(r.tmpEntries()).toEqual([]);
      expectNoToken(r.result);
    });

    it("the digest call without a --prepare before it fails, saying nothing was staged, and saves nothing", () => {
      const r = run({ args: [CURRENT], routes: world(pair(OLDER)) });
      expectLoudFailure(r, /FAILED: nothing was staged: carry-previous-release\.sh --prepare must run \(and pass\) before the image push/);
      expectNoToken(r.result);
    });

    it("the digest call saves the pick in one rename: previous/ appears complete, with exactly the two files", () => {
      const own = pair(OLDER);
      const r = carry({ routes: world(own) });
      expect(r.prepare.status, r.prepare.stderr + r.prepare.stdout).toBe(0);
      expect(r.final.status, r.final.stderr + r.final.stdout).toBe(0);
      expect(r.previousFiles()).toEqual([MANIFEST, SIG].sort());
    });
  });

  describe("finding the predecessor by record_image job (#1607 item 2)", () => {
    it("a web or schedule pipeline (no record_image) newer than the predecessor does not hide it", () => {
      const own = pair(OLDER);
      const r = carry({
        routes: world(own, undefined, {
          jobs: [
            job(701, "lint", { pipeline: 7201 }),
            job(702, "unit", { pipeline: 7201 }),
            job(703, "sign_evidence", { pipeline: 7201 }),
            job(REC, "record_image", { pipeline: PIPE }),
          ],
        }),
      });
      expect(r.result.status, r.result.stderr + r.result.stdout).toBe(0);
      expect(r.previous(MANIFEST).equals(Buffer.from(own.body))).toBe(true);
      expect(r.previous(SIG).equals(Buffer.from(own.sig))).toBe(true);
      // Nothing was fetched from the newer pipeline.
      expect(r.requestedKeys().filter((key) => key.includes("7201") || key.includes("/jobs/70"))).toEqual([]);
    });

    it("a predecessor on page 2 is found, following X-Next-Page", () => {
      const own = pair(OLDER);
      const r = carry({
        routes: {
          ...world(own),
          ...listing([job(701, "lint", { pipeline: 7201 }), job(702, "unit", { pipeline: 7201 })], [job(REC, "record_image", { pipeline: PIPE })]),
        },
      });
      expect(r.result.status, r.result.stderr + r.result.stdout).toBe(0);
      expect(r.previous(MANIFEST).equals(Buffer.from(own.body))).toBe(true);
      const urls = r.listingUrls();
      expect(urls).toHaveLength(2);
      expect(new URL(urls[1]).searchParams.get("page")).toBe("2");
      expect(new URL(urls[1]).searchParams.get("per_page")).toBe("100");
    });

    it("the newest record_image job wins over an older one", () => {
      const newer = pair(OLDER);
      const r = carry({
        routes: world(newer, undefined, {
          recId: 601,
          signId: 602,
          pipeline: 7101,
          jobs: [job(601, "record_image", { pipeline: 7101 }), job(REC, "record_image", { pipeline: PIPE })],
        }),
      });
      expect(r.result.status, r.result.stderr + r.result.stdout).toBe(0);
      expect(r.previous(MANIFEST).equals(Buffer.from(newer.body))).toBe(true);
      expect(r.requestedKeys().filter((key) => key.includes(`/jobs/${REC}/`) && !key.includes("/previous/"))).toEqual([]);
      expect(r.requestedKeys().filter((key) => key.includes(`/pipelines/${PIPE}/`))).toEqual([]);
    });

    // #2127: a record_image that ended early (exit 86, allowed to fail) has the status
    // `failed` though its pipeline's sign_evidence succeeded. It records no build.
    it("a newer record_image with status failed on the same ref, in a pipeline whose sign_evidence succeeded, is passed over for the real build before it", () => {
      const own = pair(OLDER);
      const r = carry({
        routes: {
          ...world(own, undefined, {
            jobs: [job(601, "record_image", { pipeline: 7101, status: "failed" }), job(REC, "record_image", { pipeline: PIPE })],
          }),
          [pipelineKey(7101)]: jsonBody([job(603, "sign_evidence", { pipeline: 7101 }), job(601, "record_image", { pipeline: 7101, status: "failed" })]),
          [artifactKey(601, MANIFEST)]: { body: pair(THIRD).body },
          [artifactKey(603, SIG)]: { body: pair(THIRD).sig },
        },
      });
      expect(r.result.status, r.result.stderr + r.result.stdout).toBe(0);
      expect(r.previous(MANIFEST).equals(Buffer.from(own.body))).toBe(true);
      expect(r.previous(SIG).equals(Buffer.from(own.sig))).toBe(true);
      expect(r.requestedKeys().filter((key) => key.includes("7101") || key.includes("/jobs/601/") || key.includes("/jobs/603/"))).toEqual([]);
    });

    it("a record_image job of another ref in the listing (ref is an undocumented filter) is skipped", () => {
      const own = pair(OLDER);
      const r = carry({
        routes: world(own, undefined, {
          jobs: [job(601, "record_image", { ref: "other", pipeline: 7101 }), job(REC, "record_image", { pipeline: PIPE })],
        }),
      });
      expect(r.result.status, r.result.stderr + r.result.stdout).toBe(0);
      expect(r.previous(MANIFEST).equals(Buffer.from(own.body))).toBe(true);
      expect(r.requestedKeys().filter((key) => key.includes("7101") || key.includes("/jobs/601/"))).toEqual([]);
    });

    it("CI_JOB_ID's own job is never picked, even when it is the newest record_image job listed", () => {
      const own = pair(OLDER);
      const r = carry({
        env: { CI_JOB_ID: "601" },
        routes: world(own, undefined, {
          jobs: [job(601, "record_image", { pipeline: 7101 }), job(REC, "record_image", { pipeline: PIPE })],
        }),
      });
      expect(r.result.status, r.result.stderr + r.result.stdout).toBe(0);
      expect(r.previous(MANIFEST).equals(Buffer.from(own.body))).toBe(true);
      expect(r.requestedKeys().filter((key) => key.includes("7101") || key.includes("/jobs/601/"))).toEqual([]);
    });

    describe("first release: no successful record_image job on the ref in the whole listing", () => {
      it.each([
        ["an empty listing", () => listing([])],
        ["a listing of other jobs only", () => listing([job(701, "lint", { pipeline: 7201 }), job(702, "sign_evidence", { pipeline: 7201 })])],
        ["only a record_image job of another ref", () => listing([job(601, "record_image", { ref: "other", pipeline: 7101 })])],
        ["only the running job itself", () => listing([job(OWN_JOB, "record_image", { pipeline: 7301 })])],
      ])("%s: logs the first-release line, saves nothing and exits 0", (_label, routes) => {
        expectFirstRelease(carry({ routes: routes() }));
      });

      it("every page is read before it is called a first release", () => {
        const r = carry({ routes: listing([job(701, "lint", { pipeline: 7201 })], [job(702, "unit", { pipeline: 7201 })], []) });
        expectFirstRelease(r);
        expect(r.listingUrls()).toHaveLength(3);
      });

      it("names the ref in the line", () => {
        expectFirstRelease(carry({ ref: "hotfix/x", routes: listing([]) }), "hotfix/x");
      });
    });

    it("the page cap reached with no match fails, saying the cap was reached, and is never read as a first release", () => {
      const r = carry({ endless: [job(701, "lint", { pipeline: 7201 }), job(702, "unit", { pipeline: 7201 })] });
      expectPrepareFailure(r, /FAILED: reached the page cap \(\d+ pages of 100 jobs\) listing \S+ without finding a record_image job, so this cannot be called a first release/);
      expect(output(r.prepare)).not.toContain("first release, nothing carried");
      // It stopped by itself, at a fixed cap, not at the stub's runaway guard.
      const pages = r.listingUrls().length;
      expect(pages).toBeGreaterThan(1);
      expect(pages).toBeLessThan(300);
    });

    it("a predecessor whose pipeline has no successful sign_evidence fails, naming that pipeline and telling to retry its sign_evidence job, and does not fall back to an older build", () => {
      const r = carry({
        routes: {
          // An older build that would verify.
          ...world(pair(THIRD), undefined, { recId: 401, signId: 402, pipeline: 7000, jobs: [] }),
          ...world(pair(OLDER), undefined, {
            jobs: [job(REC, "record_image", { pipeline: PIPE }), job(401, "record_image", { pipeline: 7000 })],
          }),
          // The predecessor pipeline's successful jobs, with no sign_evidence among them.
          [pipelineKey(PIPE)]: jsonBody([job(503, "build_image", { pipeline: PIPE }), job(REC, "record_image", { pipeline: PIPE })]),
        },
      });
      expectPrepareFailure(r, /sign_evidence/);
      expect(output(r.prepare)).toContain(String(PIPE));
      expect(output(r.prepare)).toMatch(/retry/i);
      expect(r.requestedKeys().filter((key) => key.includes("/jobs/401/") || key.includes("/pipelines/7000/"))).toEqual([]);
    });
  });

  describe("telling \"not found\" from \"could not ask\" (#1607 item 3)", () => {
    const LISTING_URL = `${API}/projects/${PROJECT}/jobs`;

    describe.each([
      ["the job listing", () => `${LISTING_URL}`, (response) => ({ ...world(pair(OLDER)), [listingKey(1)]: response })],
      [
        "the second page of the job listing",
        () => `${LISTING_URL}`,
        (response) => ({
          ...world(pair(OLDER)),
          ...listing([job(701, "lint", { pipeline: 7201 })], response),
        }),
      ],
      [
        "the predecessor pipeline's job listing",
        () => `${API}${pipelineKey(PIPE)}`,
        (response) => ({ ...world(pair(OLDER)), [pipelineKey(PIPE)]: response }),
      ],
    ])("%s", (_where, url, routesWith) => {
      it.each(HTTP_FAILURES)("answering %s fails, naming the status and the URL, never the token", (_label, response, status) => {
        const r = carry({ routes: routesWith(response) });
        expectPrepareFailure(r, status);
        expect(output(r.prepare)).toContain(url());
      });

      it("answering 404 fails, naming the status and the URL: a 404 here is not \"absent\"", () => {
        const r = carry({ routes: routesWith({ status: 404, body: '{"message":"404 Not Found"}' }) });
        expectPrepareFailure(r, /404/);
        expect(output(r.prepare)).toContain(url());
        // Not mistaken for a first release.
        expect(output(r.prepare)).not.toContain("first release, nothing carried");
      });
    });

    it.each([
      ["not JSON", "<html>bad gateway</html>"],
      ["empty", ""],
    ])("a job listing that is %s fails, naming the URL, and is not a first release", (_label, body) => {
      const r = carry({ routes: { ...world(pair(OLDER)), [listingKey(1)]: { body } } });
      expectPrepareFailure(r, /FAILED: GET \S+ did not answer a JSON array of jobs/);
      expect(output(r.prepare)).toContain(LISTING_URL);
      expect(output(r.prepare)).not.toContain("first release, nothing carried");
    });

    describe.each([
      ["the predecessor's manifest", artifactKey(REC, MANIFEST)],
      ["the signature", artifactKey(SIGN, SIG)],
      ["the carried manifest", artifactKey(REC, `previous/${MANIFEST}`)],
      ["the carried signature", artifactKey(REC, `previous/${SIG}`)],
    ])("fetching %s", (_what, key) => {
      it.each(HTTP_FAILURES)("answering %s fails, naming the status and the URL, nothing written", (_label, response, status) => {
        const r = carry({ routes: { ...world(pair(OLDER), pair(THIRD)), [key]: response } });
        expectPrepareFailure(r, status);
        expect(output(r.prepare)).toContain(`${API}${key}`);
      });
    });

    it("a 404 on the predecessor's manifest fails loud naming record_image and the job, nothing written", () => {
      const r = carry({ routes: without(world(pair(OLDER)), artifactKey(REC, MANIFEST)) });
      expectPrepareFailure(r, /record_image/);
      expect(output(r.prepare)).toContain(String(REC));
      expect(output(r.prepare)).not.toContain("first release, nothing carried");
    });

    it("a 404 on the signature fails loud naming sign_evidence, and no manifest is left behind", () => {
      const r = carry({ routes: without(world(pair(OLDER)), artifactKey(SIGN, SIG)) });
      expectPrepareFailure(r, /sign_evidence/);
      expect(existsSync(join(r.work, ".orbit-supply-chain", "previous", MANIFEST))).toBe(false);
    });

    it("a 404 on the carried pair means that file is absent, not a failure of --prepare", () => {
      const r = run({ routes: world(pair(OLDER)) });
      expect(r.result.status, r.result.stderr + r.result.stdout).toBe(0);
      expect(r.hasPrevious()).toBe(false);
    });
  });

  describe("rebuild: the published digest is the predecessor's", () => {
    it("the digest call carries the predecessor's own previous/ pair, fetched by the predecessor's job id", () => {
      const carried = pair(OLDER);
      const own = pair(CURRENT);
      const r = carry({ routes: world(own, carried) }, CURRENT);
      expect(r.result.status, r.result.stderr + r.result.stdout).toBe(0);
      expect(r.previousFiles()).toEqual([MANIFEST, SIG].sort());
      expect(r.previous(MANIFEST).equals(Buffer.from(carried.body))).toBe(true);
      expect(r.previous(SIG).equals(Buffer.from(carried.sig))).toBe(true);
      const paths = r.requestedPaths();
      expect(paths).toContain(artifactKey(REC, `previous/${MANIFEST}`));
      expect(paths).toContain(artifactKey(REC, `previous/${SIG}`));
      expect(r.requestedKeys().filter((key) => key.includes("/jobs/artifacts/") || key.includes("job="))).toEqual([]);
      expectNoToken(r.final);
    });

    it("without a carried pair: --prepare passes, the digest call fails naming the digest and the missing carried pair, nothing written", () => {
      const r = carry({ routes: world(pair(CURRENT)) }, CURRENT);
      expectFinalFailure(r, /FAILED: rebuild of the published digest sha256:[0-9a-f]{64}, and the build being rebuilt has no carried pair \(previous\/orbit-release-manifest\.json and previous\/orbit-release-manifest\.json\.sig\), so there is nothing to carry/);
      expect(output(r.final)).toContain(CURRENT);
    });

    it("with a carried manifest but no carried signature: fails loud naming the signature, nothing written", () => {
      const r = carry({ routes: without(world(pair(CURRENT), pair(OLDER)), artifactKey(REC, `previous/${SIG}`)) }, CURRENT);
      expectLoudFailure(r, /carried a manifest \(previous\/orbit-release-manifest\.json\) but no carried signature \(previous\/orbit-release-manifest\.json\.sig\)/);
    });

    it("whose carried manifest is also the published digest: fails naming the digest, nothing written", () => {
      // The carried pair is genuine, so only the carried-is-published check can refuse it.
      const r = carry({ routes: world(pair(CURRENT), pair(CURRENT)) }, CURRENT);
      expectFinalFailure(r, /FAILED: the carried manifest names the published digest sha256:[0-9a-f]{64} too, so previous\/ would point at itself/);
      expect(output(r.final)).toContain(CURRENT);
    });
  });

  it.each([
    ["not JSON", "this is not json {"],
    ["empty", ""],
    ["JSON with no image", JSON.stringify({ version: "1.4.0" })],
    ["image without a digest", JSON.stringify({ image: { repository: "r" } })],
    ["digest that is not a string", JSON.stringify({ image: { repository: "r", digest: 12345 } })],
  ])("fetched manifest is %s: fails loud naming the digest, nothing written", (_label, body) => {
    const r = carry({ routes: world({ body, sig: signManifest(body) }) });
    expectLoudFailure(r, /FAILED: the fetched manifest has no readable image digest/);
    expect(r.hasPrevious()).toBe(false);
  });

  it("never prints the job token, on success or on failure", () => {
    const ok = carry({ routes: world(pair(OLDER)) });
    expect(ok.result.status, ok.result.stderr + ok.result.stdout).toBe(0);
    expectNoToken(ok.prepare);
    expectNoToken(ok.final);
    const failed = carry({ routes: { ...world(pair(OLDER)), [listingKey(1)]: { status: 401, body: '{"message":"401 Unauthorized"}' } } });
    expect(failed.result.status, failed.result.stderr + failed.result.stdout).not.toBe(0);
    expectNoToken(failed.result);
    expectTokenOnlyInHeaderFile(failed);
  });

  it("without arguments exits 2 with a usage message on stderr and fetches nothing", () => {
    const r = run({ args: [] });
    expect(r.result.status, r.result.stderr + r.result.stdout).toBe(2);
    expect(r.result.stderr.toLowerCase()).toContain("usage");
    expect(r.calls()).toEqual([]);
    expect(r.previousFiles()).toEqual([]);
  });

  it("with an empty digest argument exits 2 with a usage message on stderr", () => {
    const r = run({ args: [""] });
    expect(r.result.status, r.result.stderr + r.result.stdout).toBe(2);
    expect(r.result.stderr.toLowerCase()).toContain("usage");
    expect(r.calls()).toEqual([]);
  });

  describe("verification against cosign.pub (#1480)", () => {
    it("(a) the verifier rejects the staged pair: --prepare fails loud saying the manifest does not verify, previous/ absent, no leftovers, token never printed", () => {
      const { body, sig } = pair(OLDER);
      const r = carry({ env: { STUB_COSIGN_REJECT: "1" }, routes: world({ body, sig }) });
      expectPrepareFailure(r, /does not verify/i);
      // The verifier really ran on the pair the script fetched.
      const seen = r.verifications();
      expect(seen).toHaveLength(1);
      expect(seen[0].manifest.equals(Buffer.from(body))).toBe(true);
      expect(seen[0].sig.equals(Buffer.from(sig))).toBe(true);
    });

    it("(a) a signature that is not a real signature over the manifest (even if cosign were fooled) fails --prepare loud, nothing written", () => {
      const r = carry({ routes: world({ body: manifest(OLDER), sig: SIG_BYTES }) });
      expectPrepareFailure(r, /does not verify/i);
    });

    it("(b) the verifier accepts: the pair is saved byte-for-byte, and the verifier saw exactly that pair", () => {
      const { body, sig } = pair(OLDER);
      const r = carry({ routes: world({ body, sig }) });
      expect(r.result.status, r.result.stderr + r.result.stdout).toBe(0);
        expect(r.previousFiles()).toEqual([MANIFEST, SIG].sort());
      expect(r.previous(MANIFEST).equals(Buffer.from(body))).toBe(true);
      expect(r.previous(SIG).equals(Buffer.from(sig))).toBe(true);
      const seen = r.verifications();
      expect(seen).toHaveLength(1);
      expect(seen[0].manifest.equals(Buffer.from(body))).toBe(true);
      expect(seen[0].sig.equals(Buffer.from(sig))).toBe(true);
      expect(r.tmpEntries()).toEqual([]);
      expectNoToken(r.final);
    });

    // Changed by #1607 note 48805, item 1: the carried pair is judged where it is used, so a rejection no longer fails --prepare.
    it("(c) the predecessor's carried pair is verified in --prepare too; a rejecting verifier is recorded as a verdict, --prepare passes, and the rebuild's digest call fails naming it", () => {
      const own = pair(CURRENT);
      const carried = pair(OLDER);
      const r = carry({
        // Reject only the carried pair, so the predecessor's own pair cannot be what fails.
        env: { STUB_COSIGN_REJECT_MATCH: OLDER },
        routes: world(own, carried),
      });
      expect(r.prepare.status, r.prepare.stderr + r.prepare.stdout).toBe(0);
      expect(r.verifications().some((v) => v.manifest.equals(Buffer.from(carried.body)))).toBe(true);
      expectFinalFailure(r, /does not verify/i);
    });

    it("(c) rebuild: an accepted carried pair is saved byte-for-byte after both pairs were verified", () => {
      const own = pair(CURRENT);
      const carried = pair(OLDER);
      const r = carry({ routes: world(own, carried) });
      expect(r.result.status, r.result.stderr + r.result.stdout).toBe(0);
      expect(r.previousFiles()).toEqual([MANIFEST, SIG].sort());
      expect(r.previous(MANIFEST).equals(Buffer.from(carried.body))).toBe(true);
      expect(r.previous(SIG).equals(Buffer.from(carried.sig))).toBe(true);
      const seen = r.verifications();
      expect(seen.some((v) => v.manifest.equals(Buffer.from(carried.body)))).toBe(true);
      expect(seen.some((v) => v.manifest.equals(Buffer.from(own.body)))).toBe(true);
    });

    const HEX = "a1b2c3d4".repeat(8);
    it.each([
      ["uppercase prefix", `SHA256:${HEX}`],
      ["uppercase hex", `sha256:${HEX.toUpperCase()}`],
      ["63 hex digits", `sha256:${HEX.slice(1)}`],
      ["65 hex digits", `sha256:${HEX}a`],
      ["a non-hex character", `sha256:${HEX.slice(1)}g`],
      ["no prefix", HEX],
      ["a trailing newline and a fake line", `sha256:${HEX}\n[fake]`],
      ["a trailing escape sequence", `sha256:${HEX}\u001b[31m`],
    ])("(d) fetched digest with %s: fails loud, nothing written", (_label, digest) => {
      const r = carry({ routes: world(pair(digest)) });
      expectLoudFailure(r, /FAILED: the fetched manifest has no readable image digest/);
      expect(r.tmpEntries()).toEqual([]);
      expectNoToken(r.result);
    });

    it("(d) rebuild: a carried manifest whose digest is malformed fails loud, nothing written", () => {
      const r = carry({ routes: world(pair(CURRENT), pair(`SHA256:${HEX}`)) });
      expectLoudFailure(r, /the pair the build being rebuilt carried is bad \(the carried manifest has no readable image digest\)/);
      expectNoToken(r.result);
    });
  });

  /*
   * #1607 D-F1-1, D-F2-1. The agreed target is a fail-loud, idempotent carry:
   * a missing or mismatched predecessor is an error that names its cause; re-running
   * the carry (or the validation that feeds it) gives the same result; the manifest
   * and the signature saved together always come from the same build, which a job id
   * now guarantees (D-F5, a first release, is "finding the predecessor" above).
   */
  describe("fail loud and idempotent (#1607)", () => {
    describe("D-F1-1: validation re-run by hand on preview after a failed push", () => {
      it("a re-run of the same digest carries the same predecessor, however often it is re-run, and the next build then finds this build", () => {
        const older = pair(OLDER);
        const own = pair(CURRENT);
        const first = carry({ routes: world(older) });
        expect(first.result.status, first.result.stderr + first.result.stdout).toBe(0);
        // The re-run: the newest successful record_image job now recorded CURRENT and carried what `first` saved.
        const rerun1 = carry({ routes: world(own, savedPair(first)) }, CURRENT);
        const rerun2 = carry({ routes: world(own, savedPair(first)) }, CURRENT);
        for (const r of [rerun1, rerun2]) {
          expect(r.result.status, r.result.stderr + r.result.stdout).toBe(0);
          expect(r.previousFiles()).toEqual([MANIFEST, SIG].sort());
          expect(r.previous(MANIFEST).equals(Buffer.from(older.body))).toBe(true);
          expect(r.previous(SIG).equals(Buffer.from(older.sig))).toBe(true);
        }
        // The next build, a new digest, finds the re-run's own manifest, not nothing.
        const next = carry({ routes: world(own, savedPair(first)) }, THIRD);
        expect(next.result.status, next.result.stderr + next.result.stdout).toBe(0);
        expect(next.previous(MANIFEST).equals(Buffer.from(own.body))).toBe(true);
        expect(next.previous(SIG).equals(Buffer.from(own.sig))).toBe(true);
      });

      it("a re-run whose predecessor never carried a pair fails loud, naming the digest and the missing carried pair, the same way each time", () => {
        const own = pair(CURRENT);
        const first = carry({ routes: world(own) }, CURRENT);
        const second = carry({ routes: world(own) }, CURRENT);
        for (const r of [first, second]) {
          expectFinalFailure(r, /FAILED: rebuild of the published digest sha256:[0-9a-f]{64}, and the build being rebuilt has no carried pair \(previous\/orbit-release-manifest\.json and previous\/orbit-release-manifest\.json\.sig\), so there is nothing to carry/);
          expect(output(r.final)).toContain(CURRENT);
        }
        // Idempotent: the same inputs give the same refusal.
        expect(second.final.status, second.final.stderr + second.final.stdout).toBe(first.final.status);
        expect(output(second.final)).toBe(output(first.final));
      });
    });

    describe("D-F2-1: a re-run build mixing a manifest and a signature from different builds", () => {
      const MIX_CAUSE = /manifest does not verify against cosign\.pub \(its manifest and signature may come from different builds\)/;
      const signatureOfAnotherBuild = signManifest(manifest(THIRD));

      // Changed by #1607 note 48805, item 1: the carried pair's verdict is read only by the rebuild's digest call, after the push.
      it("rebuild: a carried manifest with the carried signature of another build passes --prepare and fails the digest call loud, nothing written", () => {
        const r = carry({ routes: world(pair(CURRENT), { body: manifest(OLDER), sig: signatureOfAnotherBuild }) }, CURRENT);
        expectFinalFailure(r, MIX_CAUSE);
      });

      it("normal build: a manifest with a signature of another build fails --prepare loud, nothing written", () => {
        const r = carry({ routes: world({ body: manifest(OLDER), sig: signatureOfAnotherBuild }) });
        expectPrepareFailure(r, MIX_CAUSE);
      });

      it("a mismatch is refused the same way on every re-run", () => {
        const options = () => ({ routes: world(pair(CURRENT), { body: manifest(OLDER), sig: signatureOfAnotherBuild }) });
        const first = carry(options(), CURRENT);
        const second = carry(options(), CURRENT);
        expectFinalFailure(first, MIX_CAUSE);
        expectFinalFailure(second, MIX_CAUSE);
        expect(second.result.status, second.result.stderr + second.result.stdout).toBe(first.result.status);
        expect(output(second.final)).toBe(output(first.final));
      });

      it("whatever is saved is one build's manifest with that same build's signature", () => {
        const r = carry({ routes: world(pair(OLDER)) });
        expect(r.result.status, r.result.stderr + r.result.stdout).toBe(0);
        // The saved signature verifies the saved manifest, with the real key.
        const sigFile = join(keyDir, "saved.sig");
        const manifestFile = join(keyDir, "saved.json");
        writeFileSync(sigFile, Buffer.from(r.previous(SIG).toString(), "base64"));
        writeFileSync(manifestFile, r.previous(MANIFEST));
        const verified = openssl(["dgst", "-sha256", "-verify", PUBLIC_KEY, "-signature", sigFile, manifestFile]);
        expect(verified.toString()).toMatch(/Verified OK/);
      });
    });
  });
});

/*
 * The publish job's order (#1607 item 4): --prepare must run, and be able to
 * fail the job, before anything is pushed; the final carry comes after the push
 * because the registry digest exists only then. A static read of
 * .gitlab-ci.yml's record_image script (no YAML library in the repo, so the
 * job's block is cut out by its indentation and comment lines dropped).
 */
describe("record_image in .gitlab-ci.yml runs the carry around the push (#1607 item 4)", () => {
  const ci = readFileSync(join(repoRoot, ".gitlab-ci.yml"), "utf8").split("\n");
  const startLine = ci.findIndex((line) => line === "record_image:");
  const endLine = ci.findIndex((line, i) => i > startLine && /^[A-Za-z_.]/.test(line));
  const block = ci.slice(startLine, endLine === -1 ? undefined : endLine).filter((line) => !/^\s*#/.test(line));
  const text = block.join("\n");
  const indexOf = (needle) => text.indexOf(needle);
  const PREPARE = "carry-previous-release.sh --prepare";
  const FINAL = 'carry-previous-release.sh "$published_digest"';
  // The image push step is the one that sets published_digest (after the registry returns it).
  const PUSH = "published_digest=";

  it("finds the record_image job", () => {
    expect(startLine).toBeGreaterThanOrEqual(0);
    expect(text).toContain("script:");
  });

  it("calls carry-previous-release.sh --prepare, once, before the image push step", () => {
    expect(text.split(PREPARE).length - 1).toBe(1);
    expect(indexOf(PUSH)).toBeGreaterThan(0);
    expect(indexOf(PREPARE)).toBeGreaterThan(0);
    expect(indexOf(PREPARE)).toBeLessThan(indexOf(PUSH));
    expect(indexOf(PREPARE)).toBeLessThan(indexOf("publish-image.sh"));
  });

  it("calls carry-previous-release.sh \"$published_digest\" after the push, once", () => {
    expect(text.split(FINAL).length - 1).toBe(1);
    // --prepare is there too, so "after it" means something.
    expect(indexOf(PREPARE)).toBeGreaterThan(0);
    expect(indexOf(FINAL)).toBeGreaterThan(indexOf(PUSH));
    expect(indexOf(FINAL)).toBeGreaterThan(indexOf(PREPARE));
  });

  it("--prepare failing leaves no push: nothing on its line swallows the exit status, and it is a step of its own before the push", () => {
    const line = block.find((l) => l.includes(PREPARE));
    expect(line).toBeDefined();
    expect(line).not.toMatch(/\|\||;|&\s*$|\|\s*true/);
    const finalLine = block.find((l) => l.includes(FINAL));
    expect(finalLine).toBeDefined();
    expect(finalLine).not.toMatch(/\|\||;|&\s*$|\|\s*true/);
    // Every script item before the one that pushes ends with --prepare passing (GitLab stops the job at the first failing item).
    expect(block.indexOf(line)).toBeLessThan(block.findIndex((l) => l.includes(PUSH)));
  });
});

describe("the ORBIT_CARRY_NO_PREDECESSOR override is gone (#1607 item 2)", () => {
  it.each([
    ["scripts/ci/carry-previous-release.sh"],
    [".gitlab-ci.yml"],
    ["docs/releasing.md"],
  ])("%s does not mention it", (file) => {
    expect(readFileSync(join(repoRoot, file), "utf8")).not.toContain("ORBIT_CARRY_NO_PREDECESSOR");
  });
});

/*
 * The three deadlocks of #1607 note 48548 (the ruling on the review of
 * fix/1607-check-gaps), and the Low about --max-filesize. The rule behind all
 * three: a stuck preview or hotfix release recovers by an ordinary push, a job
 * retry or waiting, never by a hand-started pipeline or a CI variable.
 */

// More throwaway keys, made at run time like the first one. Nothing here is
// committed; the private halves live in the temp directory only.
const makeKey = (name) => {
  const privateKey = join(keyDir, `${name}.pem`);
  const publicKey = join(keyDir, `${name}.pub`);
  openssl(["ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", privateKey]);
  openssl(["ec", "-in", privateKey, "-pubout", "-out", publicKey]);
  return { privateKey, publicKey };
};
const RETIRED_KEY = makeKey("retired");
const STRANGER_KEY = makeKey("stranger");
const pairSignedBy = (key, digest) => {
  const body = manifest(digest);
  return { body, sig: openssl(["dgst", "-sha256", "-sign", key.privateKey], Buffer.from(body)).toString("base64") };
};
const RETIRED_NAME = "2026-01-15.pub";

// A trust root as the repository has it: cosign.pub (the test key, so pairs from pair() verify)
// and, when asked, cosign-retired/<date>.pub beside it. In a rehearsal the carry finds the
// directory next to ORBIT_REHEARSAL_PUBLIC_KEY (#1231), so no other setting is needed.
const trustRoot = (retired) => {
  const dir = testTempDir("carry-previous-root-");
  copyFileSync(PUBLIC_KEY, join(dir, "cosign.pub"));
  if (retired.length > 0) {
    mkdirSync(join(dir, "cosign-retired"));
    for (const [name, file] of retired) copyFileSync(file, join(dir, "cosign-retired", name));
  }
  return { ORBIT_REHEARSAL_PUBLIC_KEY: join(dir, "cosign.pub") };
};

describe("key rotation: retired public keys verify old builds (#1607 note 48548, item 1)", () => {
  it("a pair signed by a retired key in cosign-retired/ beside cosign.pub passes --prepare, the log names that file, and the pair is carried", () => {
    const own = pairSignedBy(RETIRED_KEY, OLDER);
    const r = carry({ routes: world(own), env: trustRoot([[RETIRED_NAME, RETIRED_KEY.publicKey]]) });
    expect(r.prepare.status, r.prepare.stderr + r.prepare.stdout).toBe(0);
    expect(output(r.prepare)).toContain(RETIRED_NAME);
    expect(r.final.status, r.final.stderr + r.final.stdout).toBe(0);
    expect(r.previous(MANIFEST).equals(Buffer.from(own.body))).toBe(true);
    expect(r.previous(SIG).equals(Buffer.from(own.sig))).toBe(true);
    expectNoToken(r.prepare);
    expectNoToken(r.final);
  });

  it("a pair signed by neither cosign.pub nor a retired key fails --prepare, naming both files", () => {
    const r = carry({
      routes: world(pairSignedBy(STRANGER_KEY, OLDER)),
      env: trustRoot([[RETIRED_NAME, RETIRED_KEY.publicKey]]),
    });
    expectPrepareFailure(r, /cosign\.pub/);
    expect(output(r.prepare)).toContain(RETIRED_NAME);
  });

  describe("with no cosign-retired/ directory, behaving exactly as before", () => {
    it("a pair signed by cosign.pub passes and is carried", () => {
      const own = pair(OLDER);
      const r = carry({ routes: world(own), env: trustRoot([]) });
      expect(r.result.status, r.result.stderr + r.result.stdout).toBe(0);
      expect(r.previous(MANIFEST).equals(Buffer.from(own.body))).toBe(true);
    });

    it("a pair signed by any other key fails, naming cosign.pub and no retired file", () => {
      const r = carry({ routes: world(pairSignedBy(RETIRED_KEY, OLDER)), env: trustRoot([]) });
      expectPrepareFailure(r, /does not verify against cosign\.pub/);
      expect(output(r.prepare)).not.toContain("cosign-retired");
    });
  });
});

/*
 * Amendment to the #1231 ruling (2026-11-27), C: the rule for which public key
 * is trusted is one sourced helper, so the carry, which verifies the build
 * before this one on a push, answers to it like the two verifiers. The carry
 * drops its own COSIGN_PUBLIC_KEY default and no longer hands the variable on;
 * retired keys reach the verifier as `--retired-key <file name>`, never as a
 * variable.
 */
describe("which public key the carry trusts (#1231)", () => {
  const own = () => pair(OLDER);
  const fails = (env, ...mentions) => {
    const r = carry({ routes: world(own()), env });
    expect(r.prepare.status, r.prepare.stderr + r.prepare.stdout).not.toBe(0);
    expect(r.final).toBeNull();
    for (const text of mentions) expect(output(r.prepare)).toContain(text);
    expect(r.hasPrevious()).toBe(false);
    expectNoToken(r.prepare);
    return r;
  };

  it("no longer reads or passes COSIGN_PUBLIC_KEY itself: the key rule is a helper it sources", () => {
    expect(readFileSync(script, "utf8")).not.toContain("COSIGN_PUBLIC_KEY");
  });

  it("refuses COSIGN_PUBLIC_KEY whenever it is set, even empty, pointing at docs/releasing.md", () => {
    for (const value of [PUBLIC_KEY, ""]) {
      fails({ COSIGN_PUBLIC_KEY: value }, "docs/releasing.md", "do not create any COSIGN_* variables");
    }
  });

  it("refuses ORBIT_REHEARSAL_PUBLIC_KEY without ORBIT_PUBLISH_REHEARSAL=true, naming both", () => {
    for (const flag of [undefined, "false", "1", ""]) {
      fails({ ORBIT_PUBLISH_REHEARSAL: flag }, "ORBIT_REHEARSAL_PUBLIC_KEY", "ORBIT_PUBLISH_REHEARSAL");
    }
  });

  it("refuses the rehearsal pair in a push pipeline, naming the flag", () => {
    fails({ CI_PIPELINE_SOURCE: "push" }, "ORBIT_PUBLISH_REHEARSAL");
  });

  // Amendment 2, F: the rehearsal key is honoured in a merge request pipeline only.
  it("refuses the rehearsal pair in every other pipeline too: unset or empty source, schedule, web, api", () => {
    for (const source of [undefined, "", "schedule", "web", "api"]) {
      fails({ CI_PIPELINE_SOURCE: source }, "ORBIT_PUBLISH_REHEARSAL");
    }
  });

  it("accepts the rehearsal pair in a merge request pipeline", () => {
    const r = carry({ routes: world(own()), env: { CI_PIPELINE_SOURCE: "merge_request_event" } });
    expect(r.result.status, r.result.stderr + r.result.stdout).toBe(0);
  });

  it("still takes a retired key from cosign-retired/ beside the rehearsal key (the verifier is asked with --retired-key)", () => {
    const signed = pairSignedBy(RETIRED_KEY, OLDER);
    const r = carry({ routes: world(signed), env: trustRoot([[RETIRED_NAME, RETIRED_KEY.publicKey]]) });
    expect(r.result.status, r.result.stderr + r.result.stdout).toBe(0);
    expect(output(r.prepare)).toContain(RETIRED_NAME);
  });
});

describe("artifact expiry: records are retained, and a lost predecessor has a recorded break-glass (#1607 note 48548, item 2)", () => {
  // The same by-indentation cut as the record_image checks above: a job's block
  // from its key to the next top-level key, comment lines dropped.
  const ci = readFileSync(join(repoRoot, ".gitlab-ci.yml"), "utf8").split("\n");
  const jobText = (name) => {
    const start = ci.findIndex((line) => line === `${name}:`);
    expect(start, `job ${name} exists`).toBeGreaterThanOrEqual(0);
    const end = ci.findIndex((line, i) => i > start && /^[A-Za-z_.]/.test(line));
    return ci
      .slice(start, end === -1 ? undefined : end)
      .filter((line) => !/^\s*#/.test(line))
      .join("\n");
  };

  it.each(["record_image", "sign_evidence"])("%s keeps its artifacts: expire_in is never, and is declared once", (name) => {
    const lines = jobText(name)
      .split("\n")
      .filter((line) => /^\s+expire_in:/.test(line));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^\s+expire_in:\s*["']?never["']?\s*$/);
  });

  describe("a 404 on the predecessor's pair when the job has expired", () => {
    const EXPIRY = "2026-08-30T10:11:12.345Z";
    const expiringWorld = (own) => ({
      ...world(own),
      ...listing([{ ...job(REC, "record_image", { pipeline: PIPE }), artifacts_expire_at: EXPIRY }]),
      [pipelineKey(PIPE)]: jsonBody([
        job(SIGN + 1, "build_image", { pipeline: PIPE }),
        { ...job(SIGN, "sign_evidence", { pipeline: PIPE }), artifacts_expire_at: EXPIRY },
        { ...job(REC, "record_image", { pipeline: PIPE }), artifacts_expire_at: EXPIRY },
      ]),
    });

    it.each([
      ["manifest", artifactKey(REC, MANIFEST)],
      ["signature", artifactKey(SIGN, SIG)],
    ])("on the %s names the expiry date and says the artifacts have expired, and names the break-glass file", (_what, key) => {
      const r = carry({ routes: without(expiringWorld(pair(OLDER)), key) });
      expectPrepareFailure(r, /expired/i);
      expect(output(r.prepare)).toContain("2026-08-30");
      expect(output(r.prepare)).toContain("carry-accepted-gap");
    });
  });

  describe("scripts/ci/carry-accepted-gap, the committed break-glass file", () => {
    const REASON = "key rotated, the predecessor's artifacts expired";
    const noManifest = (own = pair(OLDER)) => without(world(own), artifactKey(REC, MANIFEST));
    const noSignature = (own = pair(OLDER)) => without(world(own), artifactKey(SIGN, SIG));
    const wrongSignature = () => world({ body: manifest(OLDER), sig: signManifest(manifest(THIRD)) });
    const STALE = /stale/i;
    const ACCEPTED = /gap accepted/i;

    it.each([
      ["a 404 on its manifest", noManifest],
      ["a 404 on its signature", noSignature],
      ["a verification failure", wrongSignature],
    ])("a matching line passes --prepare after %s: logs the acceptance, carries nothing, and the digest call saves nothing", (_failure, routes) => {
      const gap = ["# the break-glass entries", "", `main ${REC} ${REASON}`, ""].join("\n");
      const r = carry({ routes: routes(), gap });
      expect(r.prepare.status, r.prepare.stderr + r.prepare.stdout).toBe(0);
      expect(output(r.prepare)).toContain(`gap accepted for record_image job ${REC} on main (${REASON})`);
      expect(r.final).not.toBeNull();
      expect(r.final.status, r.final.stderr + r.final.stdout).toBe(0);
      expect(r.hasPrevious()).toBe(false);
      expect(r.previousFiles()).toEqual([]);
      expect(r.tmpEntries()).toEqual([]);
      expectNoToken(r.prepare);
      expectNoToken(r.final);
    });

    it.each([
      ["another job id", `main ${REC + 1} ${REASON}`, STALE],
      ["another ref", `release/9 ${REC} ${REASON}`, STALE],
    ])("a line for %s is logged as stale and ignored: the 404 still fails --prepare", (_what, line, logged) => {
      const r = carry({ routes: noManifest(), gap: `${line}\n` });
      expectPrepareFailure(r, /record_image/);
      expect(output(r.prepare)).toMatch(logged);
      expect(output(r.prepare)).not.toMatch(ACCEPTED);
    });

    it.each([
      ["a 500 on the manifest", () => ({ ...world(pair(OLDER)), [artifactKey(REC, MANIFEST)]: { status: 500, body: '{"message":"500"}' } }), /500/],
      ["a 500 on the signature", () => ({ ...world(pair(OLDER)), [artifactKey(SIGN, SIG)]: { status: 500, body: '{"message":"500"}' } }), /500/],
      [
        "a missing sign_evidence",
        () => ({
          ...world(pair(OLDER)),
          [pipelineKey(PIPE)]: jsonBody([job(503, "build_image", { pipeline: PIPE }), job(REC, "record_image", { pipeline: PIPE })]),
        }),
        /sign_evidence/,
      ],
    ])("a matching line does not excuse %s: --prepare still fails", (_what, routes, cause) => {
      const r = carry({ routes: routes(), gap: `main ${REC} ${REASON}\n` });
      expectPrepareFailure(r, cause);
      expect(output(r.prepare)).not.toMatch(ACCEPTED);
    });

    // "Naming it": the offending line's text, or its line number (the note does not say which).
    it.each([
      ["a job id that is not a number", "main abc not-a-job-id", "not-a-job-id"],
      ["a line with one field", "lonelyfield", "lonelyfield"],
    ])("a malformed line (%s) fails --prepare, naming it, even beside a matching line", (_what, bad, token) => {
      const gap = [`main ${REC} ${REASON}`, bad, ""].join("\n");
      const r = carry({ routes: noManifest(), gap });
      expectPrepareFailure(r, new RegExp(`${token}|line 2`));
      expect(output(r.prepare)).not.toMatch(ACCEPTED);
    });
  });
});

describe("sign_evidence still running: a bounded wait on an in-flight dependency (#1607 note 48548, item 3)", () => {
  const IN_FLIGHT = ["created", "pending", "running", "preparing", "waiting_for_resource", "scheduled"];
  const evidenceJobs = (status) => [
    job(SIGN + 1, "build_image", { pipeline: PIPE }),
    job(SIGN, "sign_evidence", { pipeline: PIPE, status }),
    job(REC, "record_image", { pipeline: PIPE }),
  ];
  const pipelineRequests = (r) => r.requestedUrls().filter((url) => url.split("?")[0] === `${API}${pipelineKey(PIPE)}`);
  const polling = { ORBIT_CARRY_POLL_SECONDS: "0" };

  it.each(IN_FLIGHT)("a sign_evidence that is %s and then succeeds: the carry waits, then carries normally", (status) => {
    const own = pair(OLDER);
    const routes = {
      ...world(own),
      [pipelineKey(PIPE)]: { sequence: [jsonBody(evidenceJobs(status)), jsonBody(evidenceJobs(status)), jsonBody(evidenceJobs("success"))] },
    };
    const r = carry({ routes, env: polling });
    expect(r.prepare.status, r.prepare.stderr + r.prepare.stdout).toBe(0);
    expect(r.final.status, r.final.stderr + r.final.stdout).toBe(0);
    expect(pipelineRequests(r)).toHaveLength(3);
    for (const url of pipelineRequests(r)) expect(new URL(url).searchParams.getAll("scope[]")).toEqual([]);
    expect(r.previous(MANIFEST).equals(Buffer.from(own.body))).toBe(true);
    expect(r.previous(SIG).equals(Buffer.from(own.sig))).toBe(true);
  });

  it("waits ORBIT_CARRY_POLL_SECONDS between polls: one sleep of that length per poll that finds the job in flight, none after the last", () => {
    // A sleep on PATH that records its arguments and returns at once (no wall-clock timing).
    const sleepLog = join(mkdtempSync(join(tmpdir(), "carry-sleeps-")), "sleeps.log");
    const sleepShim = '#!/usr/bin/env bash\nprintf "%s\\n" "$*" >> "$SLEEP_LOG"\n';
    const routes = {
      ...world(pair(OLDER)),
      [pipelineKey(PIPE)]: { sequence: [jsonBody(evidenceJobs("running")), jsonBody(evidenceJobs("pending")), jsonBody(evidenceJobs("success"))] },
    };
    const r = carry({ routes, shims: { sleep: sleepShim }, env: { ORBIT_CARRY_POLL_SECONDS: "7", SLEEP_LOG: sleepLog } });
    expect(r.prepare.status, r.prepare.stderr + r.prepare.stdout).toBe(0);
    expect(pipelineRequests(r)).toHaveLength(3);
    expect(readFileSync(sleepLog, "utf8").trim().split("\n")).toEqual(["7", "7"]);
    rmSync(join(sleepLog, ".."), { recursive: true, force: true });
  });

  it.each(IN_FLIGHT)("a sign_evidence that stays %s past the poll cap fails, saying it is still running and to run this job again", (status) => {
    const routes = { ...world(pair(OLDER)), [pipelineKey(PIPE)]: jsonBody(evidenceJobs(status)) };
    const r = carry({ routes, env: polling });
    expectPrepareFailure(r, /still running/i);
    expect(output(r.prepare)).toMatch(/run this job again/i);
    expect(output(r.prepare)).toContain(String(PIPE));
    // 20 polls: the note says "for 20 polls"; whether the first look counts as one is not stated, so 20 or 21 requests.
    expect(pipelineRequests(r).length).toBeGreaterThanOrEqual(20);
    expect(pipelineRequests(r).length).toBeLessThanOrEqual(21);
  });

  // Changed by #1607 note 48805, item 2: a final failed, canceled or skipped sign_evidence is no longer a failure to retry: the
  // build was never signed, so it is not a release and the carry skips it (see "a build whose signing finally failed is not a release").
  it.each(["failed", "canceled", "skipped"])("a sign_evidence that is %s is not waited for: --prepare passes at once, and never says to retry or that it is still running", (status) => {
    const routes = { ...world(pair(OLDER)), [pipelineKey(PIPE)]: jsonBody(evidenceJobs(status)) };
    const r = carry({ routes, env: polling });
    expect(r.prepare.status, r.prepare.stderr + r.prepare.stdout).toBe(0);
    expect(output(r.prepare)).not.toMatch(/still running/i);
    expect(output(r.prepare)).not.toMatch(/retry its sign_evidence job/i);
    expect(pipelineRequests(r)).toHaveLength(1);
  });
});

describe("--max-filesize on every curl call (#1607 note 48548, Lows)", () => {
  const limitOf = (argv) => {
    const at = argv.findIndex((arg) => arg === "--max-filesize" || arg.startsWith("--max-filesize="));
    if (at < 0) return null;
    return argv[at].includes("=") ? argv[at].split("=")[1] : argv[at + 1];
  };

  it("every curl call of a full rebuild carry (listings, manifest, signature, carried pair) passes a positive --max-filesize", () => {
    const r = carry({ routes: world(pair(CURRENT), pair(OLDER)) }, CURRENT);
    expect(r.result.status, r.result.stderr + r.result.stdout).toBe(0);
    expect(r.calls().length).toBeGreaterThanOrEqual(6);
    for (const argv of r.calls()) {
      const limit = limitOf(argv);
      expect(limit, `--max-filesize in: curl ${argv.filter((arg) => arg.startsWith(API)).join(" ")}`).not.toBeNull();
      expect(limit).toMatch(/^[1-9][0-9]*[KkMmGg]?$/);
    }
  });

  it.each([
    ["the job listing", listingKey(1)],
    ["the pipeline's job listing", pipelineKey(PIPE)],
    ["the predecessor's manifest", artifactKey(REC, MANIFEST)],
    ["the signature", artifactKey(SIGN, SIG)],
    ["the carried manifest", artifactKey(REC, `previous/${MANIFEST}`)],
  ])("an answer larger than the limit (curl exit 63) for %s fails the carry, naming the URL", (_what, key) => {
    const routes = world(pair(OLDER), pair(THIRD));
    const r = carry({ routes: { ...routes, [key]: { ...routes[key], oversize: true } } });
    expectPrepareFailure(r, /FAILED: GET \S+ answered more than the \d+M size limit \(curl exit status 63\), so the answer is not read/);
    expect(output(r.prepare)).toContain(`${API}${key.split("#")[0]}`);
  });
});
