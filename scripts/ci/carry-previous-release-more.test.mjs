/*
 * Second part of carry-previous-release.test.mjs (#2177: cut in two so the chunk's workers run the halves side by
 * side): the review rounds of #1607 note 48718 onwards and the launcher archives (#1556). The interface under test,
 * the curl stub and the helpers are described in the first part and live in carry-previous-release-support.mjs.
 */

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { PROCESS_TEST_TIMEOUT_MS, processGuard } from "../process-budget.mjs";
import { script, repoRoot, API, PROJECT, CURRENT, OLDER, THIRD, REC, SIGN, PIPE, keyDir, signManifest, listingKey, pipelineKey, artifactKey, jsonBody, job, listing, without, manifest, MANIFEST, SIG, pair, world, start, run, carry, expectNoToken, expectTokenOnlyInHeaderFile, output, expectPrepareFailure, expectFinalFailure, savedPair, expectFirstRelease, HTTP_FAILURES } from "./carry-previous-release-support.mjs";

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS });

/*
 * #1607 note 48718, the five Lows from the inline review of a7cf6709:
 *  1. a gap line excuses only the predecessor's own pair (a 404 on it, or a
 *     failure to verify it), never the carried previous/ pair;
 *  2. "does not verify" (the verifier ran and rejected the signature) is told
 *     apart from a tooling failure (cosign cannot be downloaded or run, openssl
 *     is missing): a tooling failure always fails, names the tool, and no gap
 *     line excuses it;
 *  3. a chunked answer (no length header, so --max-filesize cannot see it) is
 *     bounded by the bytes actually read;
 *  4. a 404 with artifacts_expire_at null says the artifacts are gone and points
 *     at scripts/ci/carry-accepted-gap, as the expired case does;
 *  5. ADR-0031 carries a dated note that record_image and sign_evidence keep
 *     artifacts with no expiry; ORBIT_CARRY_POLL_SECONDS is capped at 60 and a
 *     non-number is rejected.
 */
// Changed by #1607 note 48805, item 1: a failing carried pair no longer fails --prepare, with or without a gap line
// (it is judged at the point of use). 48718 item 1 stands: a gap line is never what excuses it, so none is logged.
describe("a gap line excuses only the predecessor's own pair (#1607 note 48718, Low 1; note 48805, item 1)", () => {
  const REASON = "key rotated, the predecessor's artifacts expired";
  const gap = `main ${REC} ${REASON}\n`;
  const ACCEPTED = /gap accepted/i;

  it.each([
    ["the verifier rejects it", () => ({ env: { STUB_COSIGN_REJECT_MATCH: OLDER }, routes: world(pair(CURRENT), pair(OLDER)) })],
    [
      "its signature is not a signature over it",
      () => ({ routes: world(pair(CURRENT), { body: manifest(OLDER), sig: signManifest(manifest(THIRD)) }) }),
    ],
  ])("a carried pair that fails verification (%s) passes --prepare with a matching gap line, no gap is logged, and the predecessor's pair is saved", (_how, options) => {
    const own = pair(CURRENT);
    // Not a rebuild: the published digest is a new one, so the predecessor's own pair is the pick.
    const r = carry({ ...options(), gap }, THIRD);
    expect(r.prepare.status, r.prepare.stderr + r.prepare.stdout).toBe(0);
    expect(output(r.prepare)).not.toMatch(ACCEPTED);
    expect(r.final.status, r.final.stderr + r.final.stdout).toBe(0);
    expect(output(r.final)).not.toMatch(ACCEPTED);
    expect(savedPair(r)).toEqual(own);
    // The predecessor's own pair verified, and so was the carried one (whose verdict is what was recorded).
    expect(r.verifications().length).toBeGreaterThanOrEqual(2);
  });
});

describe("a verifier rejection is told apart from a tooling failure (#1607 note 48718, Low 2)", () => {
  const REASON = "key rotated, the predecessor's artifacts expired";
  const gap = `main ${REC} ${REASON}\n`;
  const ACCEPTED = /gap accepted/i;
  const cosignCache = join(keyDir, "cosign-cache");
  mkdirSync(cosignCache, { recursive: true });

  it("a verifier that rejects the signature, with a matching gap line, is excused: a first release, nothing carried", () => {
    const r = carry({ routes: world(pair(OLDER)), env: { STUB_COSIGN_REJECT: "1" }, gap });
    expect(r.prepare.status, r.prepare.stderr + r.prepare.stdout).toBe(0);
    expect(output(r.prepare)).toMatch(ACCEPTED);
    expect(r.final.status, r.final.stderr + r.final.stdout).toBe(0);
    expect(r.hasPrevious()).toBe(false);
    expect(r.verifications().length).toBeGreaterThanOrEqual(1);
  });

  // Each case: how the tool fails, the tool the message must name, and proof
  // that the scenario is the one meant (the failing step really was reached).
  const TOOL_FAILURES = [
    [
      "cosign cannot be downloaded",
      { env: { ORBIT_COSIGN: "", ORBIT_COSIGN_DIR: cosignCache }, without: ["cosign"] },
      /cosign/i,
      (r) => expect(r.calls().some((argv) => argv.some((arg) => arg.includes("sigstore/cosign")))).toBe(true),
    ],
    [
      "openssl is missing",
      { without: ["openssl"] },
      /openssl/i,
      // cosign accepted; it is openssl that could not run.
      (r) => expect(r.verifications().length).toBeGreaterThanOrEqual(1),
    ],
    ["cosign fails as a tool, with no verdict", { env: { STUB_COSIGN_TOOL_FAIL: "1" } }, /cosign/i, (r) => expect(r.verifications().length).toBeGreaterThanOrEqual(1)],
  ];

  it.each(TOOL_FAILURES.flatMap(([what, options, tool, proof]) => [true, false].map((withGap) => [what, withGap, options, tool, proof])))(
    "%s (matching gap line: %s): --prepare fails naming the tool, never as 'does not verify', and the gap line does not excuse it",
    (_what, withGap, options, tool, proof) => {
      const r = carry({ routes: world(pair(OLDER)), ...options, env: { ...options.env }, ...(withGap ? { gap } : {}) });
      expectPrepareFailure(r, tool);
      expect(output(r.prepare)).not.toMatch(/does not verify/i);
      expect(output(r.prepare)).not.toMatch(ACCEPTED);
      proof(r);
    },
  );
});

describe("a chunked answer is bounded by the bytes read (#1607 note 48718, Low 3)", () => {
  const LIMIT = 1024 * 1024;
  // Valid content padded to an exact size, so the size is the only thing wrong with it.
  const padded = (text, size, fill = " ") => text + fill.repeat(size - Buffer.byteLength(text));
  const bigPair = (digest, size) => {
    const body = padded(manifest(digest), size);
    return { body, sig: signManifest(body) };
  };
  // A route with no length header: the stub sends it whole, whatever --max-filesize says.
  const chunked = (body) => ({ chunked: true, body });
  const limitMessage = /size limit|limit|more than|too (large|big)|exceed/i;

  it("a manifest of one byte over the limit, sent with no length header, fails the carry, naming the URL", () => {
    const own = bigPair(OLDER, LIMIT + 1);
    const routes = { ...world(own), [artifactKey(REC, MANIFEST)]: chunked(own.body) };
    const r = carry({ routes });
    expectPrepareFailure(r, limitMessage);
    expect(output(r.prepare)).toContain(`${API}${artifactKey(REC, MANIFEST)}`);
  });

  it("a signature over the limit, sent with no length header, fails the carry, naming the URL", () => {
    const own = pair(OLDER);
    const routes = { ...world(own), [artifactKey(SIGN, SIG)]: chunked(padded(own.sig, LIMIT + 1, "\n")) };
    const r = carry({ routes });
    expectPrepareFailure(r, limitMessage);
    expect(output(r.prepare)).toContain(`${API}${artifactKey(SIGN, SIG)}`);
  });

  it("a carried manifest over the limit, sent with no length header, fails the carry, naming the URL", () => {
    const carried = bigPair(THIRD, LIMIT + 1);
    const routes = { ...world(pair(OLDER), carried), [artifactKey(REC, `previous/${MANIFEST}`)]: chunked(carried.body) };
    const r = carry({ routes });
    expectPrepareFailure(r, limitMessage);
    expect(output(r.prepare)).toContain(`${API}${artifactKey(REC, `previous/${MANIFEST}`)}`);
  });

  it("a chunked manifest of exactly the limit is read whole and carried byte-for-byte (the cap is limit + 1, not limit)", () => {
    const own = bigPair(OLDER, LIMIT);
    expect(Buffer.byteLength(own.body)).toBe(LIMIT);
    const routes = { ...world(own), [artifactKey(REC, MANIFEST)]: chunked(own.body) };
    const r = carry({ routes });
    expect(r.prepare.status, r.prepare.stderr + r.prepare.stdout).toBe(0);
    expect(r.final.status, r.final.stderr + r.final.stdout).toBe(0);
    expect(r.previous(MANIFEST).equals(Buffer.from(own.body))).toBe(true);
    expect(r.previous(SIG).equals(Buffer.from(own.sig))).toBe(true);
  });
});

describe("a 404 with artifacts_expire_at null says the artifacts are gone (#1607 note 48718, Low 4)", () => {
  const goneWorld = (own) => ({
    ...world(own),
    ...listing([{ ...job(REC, "record_image", { pipeline: PIPE }), artifacts_expire_at: null }]),
    [pipelineKey(PIPE)]: jsonBody([
      job(SIGN + 1, "build_image", { pipeline: PIPE }),
      { ...job(SIGN, "sign_evidence", { pipeline: PIPE }), artifacts_expire_at: null },
      { ...job(REC, "record_image", { pipeline: PIPE }), artifacts_expire_at: null },
    ]),
  });

  it.each([
    ["manifest", artifactKey(REC, MANIFEST)],
    ["signature", artifactKey(SIGN, SIG)],
  ])("on the %s: says the artifacts are gone (deleted or never kept) and names scripts/ci/carry-accepted-gap and the line to add", (_what, key) => {
    const r = carry({ routes: without(goneWorld(pair(OLDER)), key) });
    expectPrepareFailure(r, /the job's artifacts are gone \(deleted, or never kept: the job listing gives no artifacts_expire_at\), so the build before this one is lost/);
    expect(output(r.prepare)).toContain("carry-accepted-gap");
    expect(output(r.prepare)).toContain(`main ${REC} `);
  });
});

describe("ORBIT_CARRY_POLL_SECONDS is capped at 60 and must be a number (#1607 note 48718)", () => {
  it.each(["61", "100", "3600"])("%s is rejected, not clamped: --prepare fails naming the variable and the cap", (value) => {
    const r = carry({ routes: world(pair(OLDER)), env: { ORBIT_CARRY_POLL_SECONDS: value } });
    expectPrepareFailure(r, /ORBIT_CARRY_POLL_SECONDS/);
    expect(output(r.prepare)).toMatch(new RegExp(`FAILED: ORBIT_CARRY_POLL_SECONDS must be at most 60 seconds, not '${value}'`));
  });

  it.each(["abc", "1.5", "-5", "10s", "0x10"])("'%s' is not a number: --prepare fails naming the variable", (value) => {
    const r = carry({ routes: world(pair(OLDER)), env: { ORBIT_CARRY_POLL_SECONDS: value } });
    expectPrepareFailure(r, /ORBIT_CARRY_POLL_SECONDS/);
  });

  it.each(["0", "60"])("%s is within the cap and carries normally", (value) => {
    const own = pair(OLDER);
    const r = carry({ routes: world(own), env: { ORBIT_CARRY_POLL_SECONDS: value } });
    expect(r.prepare.status, r.prepare.stderr + r.prepare.stdout).toBe(0);
    expect(r.final.status, r.final.stderr + r.final.stdout).toBe(0);
    expect(r.previous(MANIFEST).equals(Buffer.from(own.body))).toBe(true);
  });
});

describe("ADR-0031 records that the artifacts have no expiry (#1607 note 48718, Low 5)", () => {
  // The ADR is hard-wrapped and uses backticks for names: compare on one line of plain words.
  const adr = readFileSync(join(repoRoot, "docs", "adr", "0031-signed-launcher-shipped-with-orbit.md"), "utf8")
    .replace(/`/g, "")
    .replace(/\s+/g, " ");
  const NOTE = "record_image and sign_evidence keep artifacts with no expiry";

  it("has the note in at least two places", () => {
    expect(adr.split(NOTE).length - 1).toBeGreaterThanOrEqual(2);
  });

  it.each([
    ["§3 Build, beside 'Artifacts kept 90 days'", "Artifacts kept 90 days, like record_image's."],
    ["the implementation slices, beside the .sig '90 days'", "wired into sign_evidence, artifact .sig 90 days"],
  ])("%s: a dated 'since #1607' note follows the original text, which stays", (_where, anchor) => {
    const at = adr.indexOf(anchor);
    expect(at, `the original text '${anchor}' stays (a note, not a rewrite)`).toBeGreaterThanOrEqual(0);
    const after = adr.slice(at + anchor.length, at + anchor.length + 400);
    expect(after).toContain(NOTE);
    expect(after).toMatch(/since #1607/);
    expect(after).toMatch(/\d{4}-\d{2}-\d{2}/);
  });
});

/*
 * The carry retries in the script, one fresh buffer per attempt (#1607 note
 * 48797). curl's own --retry cannot rewind stdout, so a 5xx followed by a 200
 * gave the failed body, the good one and the status in one stream. The script
 * now makes at most 3 attempts per call (1 plus 2 retries), each into a fresh,
 * emptied buffer through the same byte cap, and retries only a transport error
 * (a curl exit other than 0 or the cap's own 63) or an HTTP 408, 429 or 5xx,
 * pausing ORBIT_CARRY_RETRY_SECONDS (default 2, digits only, at most 30)
 * between attempts. Any other status, or the byte cap, is final at once; only
 * the last attempt's body and status are used. After the last attempt the
 * failure names the status or the curl exit, the URL and "after 3 attempts".
 *
 * The curl stub serves { sequence: [...] } routes (the nth request gets the nth
 * entry) and ignores --retry, so a retry in these tests can only be the
 * script's own loop; r.routeCalls(key) counts the calls a route got.
 */
describe("the carry retries in the script with a fresh buffer each attempt (#1607 note 48797)", () => {
  const retrying = { ORBIT_CARRY_RETRY_SECONDS: "0" };
  const LIMIT = 1024 * 1024;
  // A busy answer longer than any good body it precedes, so a buffer that is not emptied shows.
  const busy = (status = 503) => ({ status, body: `<html>${"the gateway is busy, ".repeat(400)}</html>` });
  const own = pair(OLDER);
  const carried = pair(THIRD);
  const fullWorld = world(own, carried);
  // Every call the carry makes, by route key: the retry applies to all of them.
  const TARGETS = [
    ["the job listing", listingKey(1)],
    ["the predecessor pipeline's job listing", pipelineKey(PIPE)],
    ["the predecessor's manifest", artifactKey(REC, MANIFEST)],
    ["the signature", artifactKey(SIGN, SIG)],
    ["the carried manifest", artifactKey(REC, `previous/${MANIFEST}`)],
    ["the carried signature", artifactKey(REC, `previous/${SIG}`)],
  ];
  const sequence = (key, ...answers) => ({ ...fullWorld, [key]: { sequence: answers } });
  const good = (key) => fullWorld[key];
  // The carry went through with the clean answers: both pairs were verified as served, the predecessor's is saved byte for byte.
  const expectCleanCarry = (r) => {
    expect(r.prepare.status, r.prepare.stderr + r.prepare.stdout).toBe(0);
    expect(r.final.status, r.final.stderr + r.final.stdout).toBe(0);
    expect(r.previous(MANIFEST).equals(Buffer.from(own.body))).toBe(true);
    expect(r.previous(SIG).equals(Buffer.from(own.sig))).toBe(true);
    const verified = r.verifications();
    expect(verified).toHaveLength(2);
    expect(verified[0].manifest.equals(Buffer.from(own.body))).toBe(true);
    expect(verified[0].sig.equals(Buffer.from(own.sig))).toBe(true);
    expect(verified[1].manifest.equals(Buffer.from(carried.body))).toBe(true);
    expect(verified[1].sig.equals(Buffer.from(carried.sig))).toBe(true);
  };

  describe.each(TARGETS)("%s", (_what, key) => {
    it("a 503 then a 200: the carry uses the clean second answer", () => {
      const r = carry({ routes: sequence(key, busy(), good(key)), env: retrying });
      expectCleanCarry(r);
      expect(r.routeCalls(key)).toBe(2);
    });

    it("a transport error (curl exit 7) then a 200: retried the same way", () => {
      const r = carry({ routes: sequence(key, { transport: 7 }, good(key)), env: retrying });
      expectCleanCarry(r);
      expect(r.routeCalls(key)).toBe(2);
    });

    it("three failures in a row (503, 503, 503) fail, naming 503, the URL and 'after 3 attempts', with no fourth attempt", () => {
      const r = carry({ routes: sequence(key, busy(), busy(), busy(), good(key)), env: retrying });
      expectPrepareFailure(r, /after 3 attempts/);
      expect(output(r.prepare)).toMatch(/503/);
      expect(output(r.prepare)).toContain(`${API}${key.split("#")[0]}`);
      expect(r.routeCalls(key)).toBe(3);
    });

    it("three transport errors in a row fail, naming the curl exit, the URL and 'after 3 attempts'", () => {
      const r = carry({ routes: sequence(key, { transport: 7 }, { transport: 7 }, { transport: 7 }, good(key)), env: retrying });
      expectPrepareFailure(r, /after 3 attempts/);
      expect(output(r.prepare)).toMatch(/curl exit status 7/);
      expect(output(r.prepare)).toContain(`${API}${key.split("#")[0]}`);
      expect(r.routeCalls(key)).toBe(3);
    });
  });

  it("the answer of the last attempt is the one used: two failures of different kinds, then a 200, is the third attempt", () => {
    const key = artifactKey(REC, MANIFEST);
    const r = carry({ routes: sequence(key, busy(502), { transport: 7 }, good(key)), env: retrying });
    expectCleanCarry(r);
    expect(r.routeCalls(key)).toBe(3);
  });

  it("the last attempt's status is the one named: 503, 503, then a 404 on a by-job file is 'absent' (a gap), not 'after 3 attempts' of 503", () => {
    const key = artifactKey(SIGN, SIG);
    const r = carry({ routes: sequence(key, busy(), busy(), { status: 404, body: '{"message":"404 Not Found"}' }), env: retrying });
    expectPrepareFailure(r, /404/);
    expect(output(r.prepare)).not.toMatch(/after 3 attempts/);
    expect(r.routeCalls(key)).toBe(3);
  });

  it.each([408, 429, 500, 502, 504])("an HTTP %i is retried like a 503", (status) => {
    const key = artifactKey(REC, MANIFEST);
    const r = carry({ routes: sequence(key, busy(status), good(key)), env: retrying });
    expectCleanCarry(r);
    expect(r.routeCalls(key)).toBe(2);
  });

  it.each([6, 28, 35, 52, 56])("a transport error with curl exit %i is retried", (exit) => {
    const key = artifactKey(SIGN, SIG);
    const r = carry({ routes: sequence(key, { transport: exit }, good(key)), env: retrying });
    expectCleanCarry(r);
    expect(r.routeCalls(key)).toBe(2);
  });

  describe("an answer that is final at once is never retried: exactly one call", () => {
    const listingKeys = TARGETS.slice(0, 2);
    const artifactKeys = TARGETS.slice(2);

    describe.each(listingKeys)("%s", (_what, key) => {
      it.each([400, 401, 403, 404, 302])("an HTTP %i fails at once, naming the status", (status) => {
        const r = carry({ routes: sequence(key, { status, body: `{"message":"${status}"}` }, good(key)), env: retrying });
        expectPrepareFailure(r, new RegExp(`FAILED: GET \\S+ answered HTTP ${status}(?! after)\\b`));
        expect(output(r.prepare)).not.toMatch(/after \d+ attempts/);
        expect(r.routeCalls(key)).toBe(1);
      });
    });

    describe.each(artifactKeys)("%s", (_what, key) => {
      it.each([401, 403])("an HTTP %i fails at once, naming the status", (status) => {
        const r = carry({ routes: sequence(key, { status, body: `{"message":"${status}"}` }, good(key)), env: retrying });
        expectPrepareFailure(r, new RegExp(`FAILED: GET \\S+ answered HTTP ${status}(?! after)\\b`));
        expect(output(r.prepare)).not.toMatch(/after \d+ attempts/);
        expect(r.routeCalls(key)).toBe(1);
      });
    });

    it.each(artifactKeys.slice(0, 2))("a 404 on %s is 'absent' at once, never retried", (_what, key) => {
      const r = carry({ routes: sequence(key, { status: 404, body: '{"message":"404 Not Found"}' }, good(key)), env: retrying });
      expectPrepareFailure(r, /404/);
      expect(r.routeCalls(key)).toBe(1);
    });

    it("a 404 on a carried file is 'absent' at once, never retried: the carry goes on without a carried pair", () => {
      const key = artifactKey(REC, `previous/${MANIFEST}`);
      const r = carry({ routes: sequence(key, { status: 404, body: '{"message":"404 Not Found"}' }, good(key)), env: retrying });
      // The carried signature exists with no carried manifest: a half pair, which is a verdict on the carried pair (#1607 note 48805,
      // item 1) and no longer fails --prepare, after exactly one call for the manifest.
      expect(r.prepare.status, r.prepare.stderr + r.prepare.stdout).toBe(0);
      expect(r.final.status, r.final.stderr + r.final.stdout).toBe(0);
      expect(r.routeCalls(key)).toBe(1);
    });

    it("a body over --max-filesize (curl exit 63) fails at once as over the limit, never retried", () => {
      const key = artifactKey(REC, MANIFEST);
      const r = carry({ routes: sequence(key, { oversize: true }, good(key)), env: retrying });
      expectPrepareFailure(r, /size limit/i);
      expect(output(r.prepare)).toContain(`${API}${key}`);
      expect(output(r.prepare)).not.toMatch(/after \d+ attempts/);
      expect(r.routeCalls(key)).toBe(1);
    });

    it("a job listing over --max-filesize fails at once as over the limit, never retried", () => {
      const key = listingKey(1);
      const r = carry({ routes: sequence(key, { oversize: true }, good(key)), env: retrying });
      expectPrepareFailure(r, /size limit/i);
      expect(output(r.prepare)).not.toMatch(/after \d+ attempts/);
      expect(r.routeCalls(key)).toBe(1);
    });

    it("a chunked body over the byte cap (no length header) fails at once as over the limit, never retried", () => {
      const key = artifactKey(REC, MANIFEST);
      const text = manifest(OLDER);
      const r = carry({ routes: sequence(key, { chunked: true, body: text + " ".repeat(LIMIT + 1 - Buffer.byteLength(text)) }, good(key)), env: retrying });
      expectPrepareFailure(r, /size limit/i);
      expect(output(r.prepare)).toContain(`${API}${key}`);
      expect(output(r.prepare)).not.toMatch(/after \d+ attempts/);
      expect(r.routeCalls(key)).toBe(1);
    });

    it("a chunked signature over the byte cap fails at once as over the limit, never retried", () => {
      const key = artifactKey(SIGN, SIG);
      const r = carry({ routes: sequence(key, { chunked: true, body: own.sig + "\n".repeat(LIMIT + 1 - Buffer.byteLength(own.sig)) }, good(key)), env: retrying });
      expectPrepareFailure(r, /size limit/i);
      expect(output(r.prepare)).not.toMatch(/after \d+ attempts/);
      expect(r.routeCalls(key)).toBe(1);
    });
  });

  describe("the pause between attempts is ORBIT_CARRY_RETRY_SECONDS", () => {
    // A sleep on PATH that records its arguments and returns at once, so the test reads the configured
    // pause from the calls, not from a clock (a wall-clock bound fails under load, and the real
    // pauses cost seconds).
    const timedPrepare = (answers, seconds) => {
      const key = artifactKey(REC, MANIFEST);
      const logDir = mkdtempSync(join(tmpdir(), "carry-sleeps-"));
      const sleepLog = join(logDir, "sleeps.log");
      const sleepShim = '#!/usr/bin/env bash\nprintf "%s\\n" "$*" >> "$SLEEP_LOG"\n';
      const s = start({
        routes: sequence(key, ...answers.map((a) => (a === "good" ? good(key) : a))),
        shims: { sleep: sleepShim },
        env: { ORBIT_CARRY_RETRY_SECONDS: seconds, SLEEP_LOG: sleepLog },
      });
      const result = s.invoke(["--prepare"]);
      const sleeps = existsSync(sleepLog) ? readFileSync(sleepLog, "utf8").trim().split("\n") : [];
      rmSync(logDir, { recursive: true, force: true });
      return { result, sleeps, calls: s.routeCalls(key) };
    };

    it("one retry waits the number of seconds set (1): the second attempt is not made at once", () => {
      const { result, sleeps, calls } = timedPrepare([busy(), "good"], "1");
      expect(result.status, result.stderr + result.stdout).toBe(0);
      expect(calls).toBe(2);
      expect(sleeps).toEqual(["1"]);
    });

    it("two retries wait twice, between each pair of attempts and not after the last", () => {
      const { result, sleeps, calls } = timedPrepare([busy(), busy(), "good"], "1");
      expect(result.status, result.stderr + result.stdout).toBe(0);
      expect(calls).toBe(3);
      expect(sleeps).toEqual(["1", "1"]);
    });
  });

  describe("ORBIT_CARRY_RETRY_SECONDS is digits only and at most 30", () => {
    it.each(["31", "100", "3600", "99999999999"])("%s is rejected, not clamped: --prepare fails naming the variable and the cap", (value) => {
      const r = carry({ routes: world(pair(OLDER)), env: { ORBIT_CARRY_RETRY_SECONDS: value } });
      expectPrepareFailure(r, /ORBIT_CARRY_RETRY_SECONDS/);
      expect(output(r.prepare)).toMatch(new RegExp(`FAILED: ORBIT_CARRY_RETRY_SECONDS must be at most 30 seconds, not '${value}'`));
    });

    it.each(["abc", "1.5", "-5", "10s", "0x10"])("'%s' is not a whole number: --prepare fails naming the variable", (value) => {
      const r = carry({ routes: world(pair(OLDER)), env: { ORBIT_CARRY_RETRY_SECONDS: value } });
      expectPrepareFailure(r, /ORBIT_CARRY_RETRY_SECONDS/);
    });

    it.each(["0", "2", "30"])("%s is within the cap and carries normally", (value) => {
      const r = carry({ routes: world(own), env: { ORBIT_CARRY_RETRY_SECONDS: value } });
      expect(r.prepare.status, r.prepare.stderr + r.prepare.stdout).toBe(0);
      expect(r.final.status, r.final.stderr + r.final.stdout).toBe(0);
      expect(r.previous(MANIFEST).equals(Buffer.from(own.body))).toBe(true);
    });
  });

  it("curl is not asked to retry: no --retry on any call the carry makes", () => {
    const r = carry({ routes: world(own), env: retrying });
    expect(r.calls().length).toBeGreaterThan(0);
    for (const argv of r.calls()) expect(argv.filter((arg) => arg.startsWith("--retry"))).toEqual([]);
  });

  it("the carry script has no --retry in its code (comments aside)", () => {
    const code = readFileSync(script, "utf8")
      .split("\n")
      .filter((line) => !line.trim().startsWith("#"))
      .join("\n");
    expect(code).not.toMatch(/--retry/);
  });
});

describe("an empty signature and a verifier that fails without a verdict (#1607 note 48797, Lows)", () => {
  const gap = `main ${REC} key rotated, the predecessor's artifacts expired\n`;
  const ACCEPTED = /gap accepted/i;

  // An empty signature is the carry's own failure, found before the verifier runs.
  // Changed by #1607 note 48805, item 1: only the predecessor's own empty signature stays an error of --prepare. The
  // carried pair's empty signature is a bad carried pair, so a verdict (see "the carried pair is judged at the point of use").
  it.each([["the predecessor's signature", () => ({ ...world(pair(OLDER)), [artifactKey(SIGN, SIG)]: { body: "" } }), 0]])(
    "%s empty fails as its own error, never a verdict, with or without a matching gap line",
    (_what, routes, verified) => {
      for (const withGap of [false, true]) {
        const r = carry({ routes: routes(), ...(withGap ? { gap } : {}) });
        expectPrepareFailure(r, /empty/i);
        expect(output(r.prepare)).toContain(SIG);
        expect(output(r.prepare)).not.toMatch(/does not verify/i);
        expect(output(r.prepare)).not.toMatch(ACCEPTED);
        // The verifier never ran on it: no line of it in the output; cosign saw only the pairs before it.
        expect(output(r.prepare)).not.toContain("verify-release-manifest");
        expect(r.verifications()).toHaveLength(verified);
      }
    },
  );

  // A "full TMPDIR": the verifier's own mktemp (it runs without the job token) fails, so it exits 1 before cosign
  // runs and no cosign status is written. That is a tool failure, never "does not verify", and no gap line excuses it.
  const FULL_TMPDIR = {
    mktemp: `#!/usr/bin/env bash\nif [ -z "\${CI_JOB_TOKEN:-}" ]; then echo "mktemp: failed to create file: No space left on device" >&2; exit 1; fi\nexec "${spawnSync("bash", ["-c", "command -v mktemp"], { encoding: "utf8", ...processGuard() }).stdout.trim()}" "$@"\n`,
  };

  it.each([false, true])("a verifier exit 1 with no cosign status (matching gap line: %s) fails as a tool failure, not excused", (withGap) => {
    const r = carry({ routes: world(pair(OLDER)), shims: FULL_TMPDIR, ...(withGap ? { gap } : {}) });
    expectPrepareFailure(r, /tooling failure, not a verdict/i);
    expect(output(r.prepare)).not.toMatch(/does not verify/i);
    expect(output(r.prepare)).not.toMatch(ACCEPTED);
    // cosign never ran: the verifier failed before it.
    expect(r.verifications()).toEqual([]);
  });
});

describe("scripts/ci/carry-accepted-gap says what a line never excuses (#1607 note 48797, Low)", () => {
  it("its header says a line never excuses a carried previous/ pair or a tooling failure", () => {
    const header = readFileSync(join(repoRoot, "scripts", "ci", "carry-accepted-gap"), "utf8")
      .split("\n")
      .filter((line) => line.trim().startsWith("#"))
      .map((line) => line.replace(/^\s*#\s?/, ""))
      .join(" ")
      .replace(/\s+/g, " ");
    expect(header).toMatch(/never[^.]*carried previous\/ pair[^.]*tooling failure/i);
  });
});

/*
 * #1607 note 48805, the ruling on the whole-branch review of 3f4e379e: two more
 * ways the carry stuck, and three Lows. The rule kept: a stuck release recovers
 * by an ordinary push, a job retry or waiting.
 *  1. The carried pair is judged at the point of use. --prepare records the
 *     verdict in $stage/carried-verdict ("ok", or the failure text); only a rebuild
 *     reads it, after the push.
 *  2. A build whose signing finally failed is not a release: the carry ships the
 *     build before it (its previous/ pair), or treats a build with none as a first release.
 *  3. The pagination end-of-list signal is cross-checked; .gitlab-ci.yml's comment on
 *     the previous/ artifact path is exact.
 */
const PUSH_NEW_COMMIT = "push a new commit; a retry of this commit cannot carry";
const GAP_REASON = "key rotated, the predecessor's artifacts expired";
const VERDICT_FILE = (work) => join(work, ".orbit-supply-chain", ".previous-stage", "carried-verdict");

describe("the carried pair is judged at the point of use (#1607 note 48805, item 1)", () => {
  const BAD_DIGEST = `SHA256:${"a1b2c3d4".repeat(8)}`;
  const carriedKey = (file) => artifactKey(REC, `previous/${file}`);
  // The predecessor (CURRENT, genuine) carried a bad pair of some kind. `cause` is what the verdict, and so the
  // rebuild's failure, must name.
  const BAD_CARRIED = [
    [
      "the verifier rejects it",
      () => ({ env: { STUB_COSIGN_REJECT_MATCH: OLDER }, routes: world(pair(CURRENT), pair(OLDER)) }),
      /the carried manifest does not verify against cosign\.pub \(its manifest and signature may come from different builds\)/,
      true,
    ],
    [
      "its signature is another build's",
      () => ({ routes: world(pair(CURRENT), { body: manifest(OLDER), sig: signManifest(manifest(THIRD)) }) }),
      /the carried manifest does not verify against cosign\.pub \(its manifest and signature may come from different builds\)/,
      true,
    ],
    ["its manifest has a malformed digest", () => ({ routes: world(pair(CURRENT), pair(BAD_DIGEST)) }), /the carried manifest has no readable image digest/, false],
    ["it is a manifest without a signature", () => ({ routes: without(world(pair(CURRENT), pair(OLDER)), carriedKey(SIG)) }), /job record_image \d+ carried a manifest \(previous\/orbit-release-manifest\.json\) but no carried signature \(previous\/orbit-release-manifest\.json\.sig\)/, false],
    ["it is a signature without a manifest", () => ({ routes: without(world(pair(CURRENT), pair(OLDER)), carriedKey(MANIFEST)) }), /job record_image \d+ carried a signature \(previous\/orbit-release-manifest\.json\.sig\) but no carried manifest \(previous\/orbit-release-manifest\.json\)/, false],
    ["its signature file is empty", () => ({ routes: { ...world(pair(CURRENT), pair(OLDER)), [carriedKey(SIG)]: { body: "" } } }), /the carried signature file orbit-release-manifest\.json\.sig is empty, so the carried manifest cannot be verified/, false],
  ];
  const verdictAfterPrepare = (options) => {
    const session = start(options);
    const prepared = session.invoke(["--prepare"]);
    expect(prepared.status, prepared.stderr + prepared.stdout).toBe(0);
    return readFileSync(VERDICT_FILE(session.work), "utf8").trim();
  };

  describe.each(BAD_CARRIED)("a carried pair where %s", (_how, options, cause, verifierSawIt) => {
    it("passes --prepare, records that verdict in the stage, and a normal digest saves the predecessor's own pair byte-for-byte", () => {
      const own = pair(CURRENT);
      const r = carry(options(), THIRD);
      expect(r.prepare.status, r.prepare.stderr + r.prepare.stdout).toBe(0);
      expect(output(r.prepare)).not.toMatch(/gap accepted/i);
      expect(output(r.prepare)).not.toMatch(/FAILED/);
      expect(r.final.status, r.final.stderr + r.final.stdout).toBe(0);
      expect(r.previousFiles()).toEqual([MANIFEST, SIG].sort());
      expect(savedPair(r)).toEqual(own);
      expect(r.tmpEntries()).toEqual([]);
      expectNoToken(r.prepare);
      expectNoToken(r.final);
      // The carried pair was looked at in --prepare: the verifier saw it when it is a complete pair.
      if (verifierSawIt) expect(r.verifications()).toHaveLength(2);
      else expect(r.verifications()).toHaveLength(1);
    });

    it("the verdict file in the stage is not \"ok\" and names the cause", () => {
      const verdict = verdictAfterPrepare(options());
      expect(verdict).not.toBe("ok");
      expect(verdict).toMatch(cause);
    });

    it("a rebuild picks the carried pair: the digest call fails naming the verdict and 'push a new commit; a retry of this commit cannot carry', saving nothing", () => {
      const r = carry(options(), CURRENT);
      expect(r.prepare.status, r.prepare.stderr + r.prepare.stdout).toBe(0);
      expectFinalFailure(r, cause);
      expect(output(r.final)).toContain(PUSH_NEW_COMMIT);
    });

    it("a matching gap line changes neither: --prepare passes with no gap logged, a normal digest saves the predecessor's pair, a rebuild fails the same way", () => {
      const gap = `main ${REC} ${GAP_REASON}\n`;
      const normal = carry({ ...options(), gap }, THIRD);
      expect(normal.prepare.status, normal.prepare.stderr + normal.prepare.stdout).toBe(0);
      expect(output(normal.prepare)).not.toMatch(/gap accepted/i);
      expect(normal.final.status, normal.final.stderr + normal.final.stdout).toBe(0);
      expect(savedPair(normal)).toEqual(pair(CURRENT));
      const rebuild = carry({ ...options(), gap }, CURRENT);
      expect(rebuild.prepare.status, rebuild.prepare.stderr + rebuild.prepare.stdout).toBe(0);
      expect(output(rebuild.prepare)).not.toMatch(/gap accepted/i);
      expectFinalFailure(rebuild, cause);
      expect(output(rebuild.final)).toContain(PUSH_NEW_COMMIT);
    });
  });

  it("a good carried pair records the verdict \"ok\", and a rebuild carries it byte-for-byte as before", () => {
    const carried = pair(OLDER);
    expect(verdictAfterPrepare({ routes: world(pair(CURRENT), carried) })).toBe("ok");
    const r = carry({ routes: world(pair(CURRENT), carried) }, CURRENT);
    expect(r.final.status, r.final.stderr + r.final.stdout).toBe(0);
    expect(savedPair(r)).toEqual(carried);
  });

  it("the verdict is read only when the carried pair is picked: a rebuild of a bad pair does not fail a normal digest of the same stage", () => {
    const session = start({ env: { STUB_COSIGN_REJECT_MATCH: OLDER }, routes: world(pair(CURRENT), pair(OLDER)) });
    const prepared = session.invoke(["--prepare"]);
    expect(prepared.status, prepared.stderr + prepared.stdout).toBe(0);
    const normal = session.invoke([THIRD]);
    expect(normal.status, normal.stderr + normal.stdout).toBe(0);
    expect(session.previous(MANIFEST).equals(Buffer.from(pair(CURRENT).body))).toBe(true);
  });

  it("a failure of the tooling on the carried pair is not a verdict: --prepare still fails naming cosign, with or without a gap line", () => {
    for (const withGap of [false, true]) {
      // Only the carried manifest makes the stub cosign fail as a tool; the predecessor's own pair verifies.
      const r = carry({
        env: { STUB_COSIGN_TOOL_FAIL_MATCH: OLDER },
        routes: world(pair(CURRENT), pair(OLDER)),
        ...(withGap ? { gap: `main ${REC} ${GAP_REASON}\n` } : {}),
      });
      expectPrepareFailure(r, /tooling failure, not a verdict/i);
      expect(output(r.prepare)).toMatch(/cosign/i);
      expect(output(r.prepare)).not.toContain(PUSH_NEW_COMMIT);
      expect(output(r.prepare)).not.toMatch(/gap accepted/i);
      // The predecessor's own pair verified first; it was the carried one that could not be checked.
      expect(r.verifications()).toHaveLength(2);
    }
  });
});

describe("a build whose signing finally failed is not a release: the carry skips it (#1607 note 48805, item 2)", () => {
  const FINAL_FAILURES = ["failed", "canceled", "skipped"];
  const NEVER_SIGNED = (status) => `record_image job ${REC} was never signed (sign_evidence ${status}): not a release, carrying the build before it`;
  const polling = { ORBIT_CARRY_POLL_SECONDS: "0" };
  const evidenceJobs = (...evidence) => [
    job(SIGN + 100, "build_image", { pipeline: PIPE }),
    ...evidence.map(([id, status]) => job(id, "sign_evidence", { pipeline: PIPE, status })),
    job(REC, "record_image", { pipeline: PIPE }),
  ];
  const pipelineRequests = (r) => r.requestedUrls().filter((url) => url.split("?")[0] === `${API}${pipelineKey(PIPE)}`);
  // Job REC recorded THIRD but was never signed: its signature is not on offer. `carried` is the pair REC itself carried (the build before it).
  const unsigned = (status, carried) => ({
    ...without(world(pair(THIRD), carried), artifactKey(SIGN, SIG)),
    [pipelineKey(PIPE)]: jsonBody(evidenceJobs([SIGN, status])),
  });

  it.each(FINAL_FAILURES)("sign_evidence %s with a carried pair: the carry logs the line and ships job REC's own previous/ pair byte-for-byte as the predecessor pair", (status) => {
    const carried = pair(OLDER);
    const r = carry({ routes: unsigned(status, carried), env: polling }, CURRENT);
    expect(r.prepare.status, r.prepare.stderr + r.prepare.stdout).toBe(0);
    expect(output(r.prepare)).toContain(NEVER_SIGNED(status));
    expect(r.final.status, r.final.stderr + r.final.stdout).toBe(0);
    expect(r.previousFiles()).toEqual([MANIFEST, SIG].sort());
    expect(r.previous(MANIFEST).equals(Buffer.from(carried.body))).toBe(true);
    expect(r.previous(SIG).equals(Buffer.from(carried.sig))).toBe(true);
    // Fetched by job REC's id, verified; nothing of the unsigned build itself is verified or saved.
    expect(r.routeCalls(artifactKey(REC, `previous/${MANIFEST}`))).toBeGreaterThanOrEqual(1);
    expect(r.routeCalls(artifactKey(REC, `previous/${SIG}`))).toBeGreaterThanOrEqual(1);
    const seen = r.verifications();
    expect(seen).toHaveLength(1);
    expect(seen[0].manifest.equals(Buffer.from(carried.body))).toBe(true);
    expect(seen[0].sig.equals(Buffer.from(carried.sig))).toBe(true);
    // A final status is not waited for, never re-listed, and there is no signature to fetch.
    expect(pipelineRequests(r)).toHaveLength(1);
    expect(r.routeCalls(artifactKey(SIGN, SIG))).toBe(0);
    expect(output(r.prepare)).not.toMatch(/retry its sign_evidence job/i);
    expect(output(r.prepare)).not.toMatch(/gap accepted/i);
    expect(r.tmpEntries()).toEqual([]);
    expectNoToken(r.prepare);
    expectNoToken(r.final);
  });

  it.each(FINAL_FAILURES)("sign_evidence %s and job REC has no previous/ pair: nothing before it was ever signed, so a first release, logged as such, nothing saved", (status) => {
    const r = carry({ routes: unsigned(status, undefined), env: polling }, CURRENT);
    expect(r.prepare.status, r.prepare.stderr + r.prepare.stdout).toBe(0);
    expect(output(r.prepare)).toContain(NEVER_SIGNED(status));
    expect(output(r.prepare)).toMatch(/first release, nothing carried/);
    expect(r.final).not.toBeNull();
    expect(r.final.status, r.final.stderr + r.final.stdout).toBe(0);
    expect(r.hasPrevious()).toBe(false);
    expect(r.previousFiles()).toEqual([]);
    expect(r.verifications()).toEqual([]);
    expect(r.tmpEntries()).toEqual([]);
    expectNoToken(r.prepare);
    expectNoToken(r.final);
  });

  it("an in-flight sign_evidence still waits: running, then failed, is polled again and only then skipped", () => {
    const carried = pair(OLDER);
    const routes = {
      ...without(world(pair(THIRD), carried), artifactKey(SIGN, SIG)),
      [pipelineKey(PIPE)]: { sequence: [jsonBody(evidenceJobs([SIGN, "running"])), jsonBody(evidenceJobs([SIGN, "running"])), jsonBody(evidenceJobs([SIGN, "failed"]))] },
    };
    const r = carry({ routes, env: polling }, CURRENT);
    expect(pipelineRequests(r)).toHaveLength(3);
    expect(r.prepare.status, r.prepare.stderr + r.prepare.stdout).toBe(0);
    expect(output(r.prepare)).toContain(NEVER_SIGNED("failed"));
    expect(r.final.status, r.final.stderr + r.final.stdout).toBe(0);
    expect(savedPair(r)).toEqual(carried);
  });

  it("an in-flight sign_evidence that stays in flight still fails saying it is still running, and is not skipped", () => {
    const routes = { ...unsigned("running", pair(OLDER)) };
    const r = carry({ routes, env: polling });
    expectPrepareFailure(r, /still running/i);
    expect(output(r.prepare)).not.toContain("was never signed");
  });

  it("the newest sign_evidence counts: an older failed one beside a newer success carries the build normally, with no never-signed line", () => {
    const own = pair(OLDER);
    const routes = {
      ...world(own, undefined, { signId: SIGN + 10 }),
      [pipelineKey(PIPE)]: jsonBody(evidenceJobs([SIGN, "failed"], [SIGN + 10, "success"])),
    };
    const r = carry({ routes, env: polling }, CURRENT);
    expect(r.prepare.status, r.prepare.stderr + r.prepare.stdout).toBe(0);
    expect(output(r.prepare)).not.toContain("was never signed");
    expect(r.final.status, r.final.stderr + r.final.stdout).toBe(0);
    expect(savedPair(r)).toEqual(own);
  });

  it("an absent sign_evidence job (none in the pipeline) still fails telling to retry it, and is not skipped", () => {
    const routes = {
      ...world(pair(THIRD), pair(OLDER)),
      [pipelineKey(PIPE)]: jsonBody([job(SIGN + 100, "build_image", { pipeline: PIPE }), job(REC, "record_image", { pipeline: PIPE })]),
    };
    for (const withGap of [false, true]) {
      const r = carry({ routes, env: polling, ...(withGap ? { gap: `main ${REC} ${GAP_REASON}\n` } : {}) });
      expectPrepareFailure(r, /retry its sign_evidence job, then run this job again/);
      expect(output(r.prepare)).not.toContain("was never signed");
      expect(output(r.prepare)).not.toMatch(/gap accepted/i);
    }
  });

  it("a gap line for job REC excuses the pair that stands in for it: the stand-in failing verification passes --prepare as an accepted gap, nothing carried", () => {
    const carried = pair(OLDER);
    const options = { routes: unsigned("failed", carried), env: { ...polling, STUB_COSIGN_REJECT_MATCH: OLDER } };
    const unexcused = carry(options, CURRENT);
    expectPrepareFailure(unexcused, /does not verify/i);
    const r = carry({ ...options, gap: `main ${REC} ${GAP_REASON}\n` }, CURRENT);
    expect(r.prepare.status, r.prepare.stderr + r.prepare.stdout).toBe(0);
    expect(output(r.prepare)).toContain(`gap accepted for record_image job ${REC} on main (${GAP_REASON})`);
    expect(r.final.status, r.final.stderr + r.final.stdout).toBe(0);
    expect(r.hasPrevious()).toBe(false);
    expect(r.tmpEntries()).toEqual([]);
  });

  it("an API error is never read as a never-signed build: a 500 on the pipeline's job list fails, with a matching gap line too", () => {
    const routes = { ...unsigned("failed", pair(OLDER)), [pipelineKey(PIPE)]: { status: 500, body: '{"message":"500"}' } };
    const r = carry({ routes, gap: `main ${REC} ${GAP_REASON}\n`, env: polling });
    expectPrepareFailure(r, /500/);
    expect(output(r.prepare)).not.toContain("was never signed");
    expect(output(r.prepare)).not.toMatch(/gap accepted/i);
  });
});

describe("the end of a list is cross-checked, never taken on trust (#1607 note 48805, item 3: pagination)", () => {
  const MISSING = /pagination headers missing, so the end of the list cannot be known: not a first release/;
  // An empty listing's only page, with the given headers (a null header is not sent).
  const onlyPage = (headers) => ({ [listingKey(1)]: { headers, body: "[]" } });
  const expectNotFirstRelease = (r) => {
    expectPrepareFailure(r, MISSING);
    expect(output(r.prepare)).not.toContain("first release, nothing carried");
    expect(r.requestedPaths().filter((path) => path.includes("/artifacts/"))).toEqual([]);
  };

  it.each([
    ["no X-Page", { "X-Page": null, "X-Total-Pages": "1", "X-Next-Page": "" }],
    ["an empty X-Page", { "X-Page": "", "X-Total-Pages": "1", "X-Next-Page": "" }],
    ["no X-Page and no other pagination header", { "X-Page": null, "X-Total-Pages": null, "X-Next-Page": null }],
    ["an X-Page that is not the page asked for", { "X-Page": "2", "X-Total-Pages": "2", "X-Next-Page": "" }],
  ])("a last page with %s fails, saying the end cannot be known, and never prints the first-release line", (_what, headers) => {
    expectNotFirstRelease(carry({ routes: onlyPage(headers) }));
  });

  it.each([
    ["no X-Next-Page header", { "X-Page": "1", "X-Total-Pages": "3", "X-Next-Page": null }],
    ["an empty X-Next-Page", { "X-Page": "1", "X-Total-Pages": "3", "X-Next-Page": "" }],
  ])("X-Total-Pages 3 on page 1 with %s fails the same way", (_what, headers) => {
    expectNotFirstRelease(carry({ routes: onlyPage(headers) }));
  });

  it("a page that holds the predecessor still fails when its X-Page is missing: every page is checked before it is read", () => {
    const routes = { ...world(pair(OLDER)), [listingKey(1)]: { headers: { "X-Page": null, "X-Next-Page": "" }, ...jsonBody([job(REC, "record_image", { pipeline: PIPE })]) } };
    const r = carry({ routes });
    expectPrepareFailure(r, /pagination headers missing/);
    expect(r.requestedPaths().filter((path) => path.includes("/artifacts/"))).toEqual([]);
  });

  it("the second page's X-Page is checked too: a page 2 that says it is page 1 fails", () => {
    const routes = listing([job(701, "lint", { pipeline: 7201 })], { headers: { "X-Page": "1", "X-Total-Pages": "2", "X-Next-Page": "" }, body: "[]" });
    const r = carry({ routes });
    expectNotFirstRelease(r);
    expect(r.listingUrls()).toHaveLength(2);
  });

  it("the predecessor pipeline's job list is checked the same way: no X-Page fails", () => {
    const routes = {
      ...world(pair(OLDER)),
      [pipelineKey(PIPE)]: { headers: { "X-Page": null }, ...jsonBody([job(SIGN, "sign_evidence", { pipeline: PIPE }), job(REC, "record_image", { pipeline: PIPE })]) },
    };
    const r = carry({ routes });
    expectPrepareFailure(r, /pagination headers missing/);
  });

  it.each([
    ["X-Page, X-Total-Pages 1 and no X-Next-Page", { "X-Page": "1", "X-Total-Pages": "1", "X-Next-Page": "" }],
    ["X-Page and an absent X-Next-Page, no X-Total-Pages", { "X-Page": "1", "X-Total-Pages": null, "X-Next-Page": null }],
    ["X-Page only", { "X-Page": "1", "X-Total-Pages": null, "X-Next-Page": "" }],
  ])("a genuine last page (%s) is still a first release when the list holds no match", (_what, headers) => {
    expectFirstRelease(carry({ routes: onlyPage(headers) }));
  });

  it("normal pages still work: 3 pages, each with X-Page and X-Total-Pages 3, the predecessor on the last", () => {
    const own = pair(OLDER);
    const routes = {
      ...world(own),
      ...listing([job(701, "lint", { pipeline: 7201 })], [job(702, "unit", { pipeline: 7201 })], [job(REC, "record_image", { pipeline: PIPE })]),
    };
    const r = carry({ routes });
    expect(r.prepare.status, r.prepare.stderr + r.prepare.stdout).toBe(0);
    expect(r.final.status, r.final.stderr + r.final.stdout).toBe(0);
    expect(r.listingUrls()).toHaveLength(3);
    expect(savedPair(r)).toEqual(own);
  });
});

describe("the previous/ artifact comment in record_image says when it is absent (#1607 note 48805, item 3)", () => {
  const ci = readFileSync(join(repoRoot, ".gitlab-ci.yml"), "utf8").split("\n");
  const start = ci.findIndex((line) => line === "record_image:");
  const end = ci.findIndex((line, i) => i > start && /^[A-Za-z_.]/.test(line));
  const block = ci.slice(start, end === -1 ? undefined : end);
  // The comment lines directly above the `- .orbit-supply-chain/previous/` artifact path, as one line of text.
  const commentAbovePrevious = () => {
    const at = block.findIndex((line) => /^\s+-\s+\.orbit-supply-chain\/previous\/\s*$/.test(line));
    expect(at, "the previous/ artifact path is listed").toBeGreaterThan(0);
    const lines = [];
    for (let i = at - 1; i >= 0 && /^\s*#/.test(block[i]); i--) lines.unshift(block[i].replace(/^\s*#\s?/, ""));
    return lines.join(" ").replace(/\s+/g, " ");
  };

  it("names a first release, an accepted gap and a never-signed predecessor that carried nothing, and points at docs/releasing.md", () => {
    expect(commentAbovePrevious()).toContain(
      "absent on a ref's first release, after an accepted gap, and after a never-signed predecessor that carried nothing (docs/releasing.md)",
    );
  });

  it("no longer says it is absent only on a first release", () => {
    expect(commentAbovePrevious()).not.toMatch(/absent only/i);
  });
});

describe("docs/releasing.md says what the carried pair and a never-signed build do (#1607 note 48805, items 1 and 2)", () => {
  const docs = readFileSync(join(repoRoot, "docs", "releasing.md"), "utf8").replaceAll("`", "");
  const paragraphs = docs.split(/\n\s*\n/).map((p) => p.replace(/\s+/g, " ").trim());
  // A bullet of the failure list: from "- " to the next bullet or blank line.
  const bullets = docs
    .split("\n")
    .reduce((acc, line) => {
      if (line.startsWith("- ")) acc.push(line);
      else if (acc.length > 0 && /^\s+\S/.test(line)) acc[acc.length - 1] += ` ${line.trim()}`;
      return acc;
    }, [])
    .map((b) => b.replace(/\s+/g, " "));
  const paragraphWith = (needle) => {
    const found = paragraphs.find((p) => p.includes(needle));
    expect(found, `a paragraph containing "${needle}"`).toBeDefined();
    return found;
  };

  it("the key-rotation paragraph says a deleted key blocks only the next release's own predecessor pair (gap line) and never a carried pair, so a push is never blocked", () => {
    const p = paragraphWith("verifies a predecessor's pair against");
    expect(p).toMatch(/deleted key blocks only/i);
    expect(p).toMatch(/predecessor pair/i);
    expect(p).toContain("scripts/ci/carry-accepted-gap");
    expect(p).toMatch(/carried pair/i);
    expect(p).toMatch(/never blocks a push/i);
    expect(p).not.toMatch(/next release on each ref then fails verification/i);
  });

  it("the failure list has the rebuild line: a rebuild whose carried pair is bad fails after the push, saying to push a new commit", () => {
    const bullet = bullets.find((b) => b.includes(PUSH_NEW_COMMIT));
    expect(bullet, "a failure-list entry with the message").toBeDefined();
    expect(bullet).toMatch(/rebuild/i);
  });

  it("no longer says a carried pair fails --prepare or is excused by no line", () => {
    const flat = docs.replace(/\s+/g, " ");
    expect(flat).not.toMatch(/that pair fails even with a matching line/i);
    expect(flat).not.toMatch(/is never excused by a line: the build that carried it published a pair that no longer verifies/i);
  });

  it("the failure list says a build whose signing finally failed is not a release and the build before it is carried, not 'retry that job'", () => {
    const bullet = bullets.find((b) => /never signed/i.test(b));
    expect(bullet, "a failure-list entry on a never-signed build").toBeDefined();
    expect(bullet).toMatch(/sign_evidence/);
    expect(bullet).toMatch(/failed/i);
    expect(bullet).toMatch(/canceled/i);
    expect(bullet).toMatch(/skipped/i);
    expect(bullet).toMatch(/not a release/i);
    expect(bullet).toMatch(/carrying the build before it/i);
    expect(bullets.some((b) => /failed or was canceled: retry that job/i.test(b))).toBe(false);
    // The retry advice stays for an absent sign_evidence job.
    expect(bullets.some((b) => /no sign_evidence job at all: retry/i.test(b))).toBe(true);
  });

  it("the paragraph on where the signature comes from (the sign_evidence job of the same pipeline) says a never-signed build is skipped", () => {
    const p = paragraphWith("its signature from the sign_evidence job of the same pipeline");
    expect(p).toMatch(/never[- ]signed/i);
    expect(p).toMatch(/not a release/i);
  });
});

/*
 * #1607, the Lows of the inline review of 68a22ccb (spec 1607-r2b):
 *  1. A never-signed job N whose own artifacts are gone is not a first release: N's own manifest is fetched
 *     before a 404 on its previous/ pair is trusted, and a 404 there too is the absent-artifact path.
 *  2. A digest call that picks the carried pair, with carried files staged and no carried-verdict, fails.
 *  3. Pinned decisions: a half stand-in pair, a malformed X-Total-Pages, a sign_evidence status the carry
 *     does not treat as final.
 *  4. The comments and docs that name them.
 */
describe("a never-signed job whose own artifacts are gone is not a first release (#1607 review of 68a22ccb, item 1)", () => {
  const polling = { ORBIT_CARRY_POLL_SECONDS: "0" };
  const EXPIRY = "2026-08-30T10:11:12.345Z";
  const evidenceJobs = (status) => [
    job(SIGN + 100, "build_image", { pipeline: PIPE }),
    job(SIGN, "sign_evidence", { pipeline: PIPE, status }),
    job(REC, "record_image", { pipeline: PIPE }),
  ];
  // Job REC recorded THIRD and was never signed. `carried` is REC's own previous/ pair (or none).
  const unsigned = (status, carried, options = {}) => ({
    ...without(world(pair(THIRD), carried, options), artifactKey(SIGN, SIG)),
    [pipelineKey(PIPE)]: jsonBody(evidenceJobs(status)),
  });
  const gone = (status) =>
    without(unsigned(status, undefined), artifactKey(REC, MANIFEST));
  const GAP = `main ${REC} ${GAP_REASON}\n`;
  const ABSENT = new RegExp(
    `job record_image ${REC} has no [^ ]*${MANIFEST} artifact \\(HTTP 404`,
  );
  const NOT_FIRST = /first release/i;

  it.each(["failed", "canceled", "skipped"])(
    "sign_evidence %s, no previous/ pair and its own manifest 404 too: fails the absent-artifact way, naming the gap line, never a first release",
    (status) => {
      const r = carry({ routes: gone(status), env: polling });
      expectPrepareFailure(r, ABSENT);
      expect(output(r.prepare)).toContain("the build before this one is lost");
      expect(output(r.prepare)).toContain(
        `add the line 'main ${REC} <reason>' to scripts/ci/carry-accepted-gap`,
      );
      expect(output(r.prepare)).not.toMatch(NOT_FIRST);
    },
  );

  it("the same job, when the listing gives an artifacts_expire_at, says the artifacts expired, as for any predecessor", () => {
    const routes = {
      ...gone("failed"),
      ...listing([
        {
          ...job(REC, "record_image", { pipeline: PIPE }),
          artifacts_expire_at: EXPIRY,
        },
      ]),
    };
    const r = carry({ routes, env: polling });
    expectPrepareFailure(r, ABSENT);
    expect(output(r.prepare)).toMatch(/expired/i);
    expect(output(r.prepare)).toContain("2026-08-30");
    expect(output(r.prepare)).not.toMatch(NOT_FIRST);
  });

  it.each(["failed", "canceled", "skipped"])(
    "sign_evidence %s with every artifact of job REC gone and a matching gap line: an accepted gap, nothing carried, still not a first release",
    (status) => {
      const r = carry(
        { routes: gone(status), env: polling, gap: GAP },
        CURRENT,
      );
      expect(r.prepare.status, r.prepare.stderr + r.prepare.stdout).toBe(0);
      expect(output(r.prepare)).toContain(
        `gap accepted for record_image job ${REC} on main (${GAP_REASON})`,
      );
      expect(output(r.prepare)).not.toContain(
        "nothing before it was ever signed",
      );
      expect(r.final).not.toBeNull();
      expect(r.final.status, r.final.stderr + r.final.stdout).toBe(0);
      expect(r.hasPrevious()).toBe(false);
      expect(r.verifications()).toEqual([]);
      expect(r.tmpEntries()).toEqual([]);
      expectNoToken(r.prepare);
    },
  );

  it("a gap line for another job does not excuse it: logged as stale, the carry still fails", () => {
    const r = carry({
      routes: gone("failed"),
      env: polling,
      gap: `main ${REC + 1} ${GAP_REASON}\n`,
    });
    expectPrepareFailure(r, ABSENT);
    expect(output(r.prepare)).toMatch(/stale/i);
    expect(output(r.prepare)).not.toMatch(/gap accepted/i);
  });

  it("job REC's own manifest present and no previous/ pair is a first release: its manifest was fetched to know, and nothing is saved", () => {
    const r = carry(
      { routes: unsigned("failed", undefined), env: polling },
      CURRENT,
    );
    expect(r.prepare.status, r.prepare.stderr + r.prepare.stdout).toBe(0);
    expect(output(r.prepare)).toMatch(
      /nothing before it was ever signed: first release, nothing carried/,
    );
    expect(r.routeCalls(artifactKey(REC, MANIFEST))).toBeGreaterThanOrEqual(1);
    expect(r.final).not.toBeNull();
    expect(r.final.status, r.final.stderr + r.final.stdout).toBe(0);
    expect(r.hasPrevious()).toBe(false);
    expect(r.verifications()).toEqual([]);
    expect(r.tmpEntries()).toEqual([]);
  });

  it("a half stand-in pair (job REC's previous/ manifest or signature alone) is an absent artifact: a gap line excuses it, none fails", () => {
    const carried = pair(OLDER);
    for (const [missing, file] of [
      ["signature", SIG],
      ["manifest", MANIFEST],
    ]) {
      const routes = without(
        unsigned("failed", carried),
        artifactKey(REC, `previous/${file}`),
      );
      const cause = new RegExp(
        `job record_image ${REC} has no previous/${file.replaceAll(".", "\\.")} artifact \\(HTTP 404`,
      );
      const failed = carry({ routes, env: polling }, CURRENT);
      expectPrepareFailure(failed, cause);
      expect(output(failed.prepare), `${missing} missing`).not.toMatch(
        NOT_FIRST,
      );
      expect(output(failed.prepare)).toContain(
        "to scripts/ci/carry-accepted-gap",
      );
      const excused = carry({ routes, env: polling, gap: GAP }, CURRENT);
      expect(
        excused.prepare.status,
        `${missing} missing, with a gap line`,
      ).toBe(0);
      expect(output(excused.prepare)).toContain(
        `gap accepted for record_image job ${REC} on main (${GAP_REASON})`,
      );
      expect(excused.final).not.toBeNull();
      expect(excused.final.status, excused.final.stderr + excused.final.stdout).toBe(0);
      expect(excused.hasPrevious()).toBe(false);
      expect(excused.tmpEntries()).toEqual([]);
    }
  });
});

describe("a carried pair with no recorded verdict fails closed at the digest call (#1607 review of 68a22ccb, item 2)", () => {
  const stageDir = (work) =>
    join(work, ".orbit-supply-chain", ".previous-stage");
  // --prepare of a build whose predecessor (CURRENT) carried a good pair, then the verdict file removed from the stage.
  const stagedWithoutVerdict = () => {
    const session = start({ routes: world(pair(CURRENT), pair(OLDER)) });
    const prepared = session.invoke(["--prepare"]);
    expect(prepared.status, prepared.stderr + prepared.stdout).toBe(0);
    expect(existsSync(VERDICT_FILE(session.work))).toBe(true);
    expect(existsSync(join(stageDir(session.work), "carried", MANIFEST))).toBe(
      true,
    );
    expect(existsSync(join(stageDir(session.work), "carried", SIG))).toBe(true);
    rmSync(VERDICT_FILE(session.work));
    return session;
  };

  it("a rebuild that picks the carried pair, carried files staged and carried-verdict missing, fails as a bad verdict, saving nothing", () => {
    const session = stagedWithoutVerdict();
    const final = session.invoke([CURRENT]);
    expectFinalFailure(
      { prepare: { status: 0 }, final, result: final, ...session },
      /bad|verdict/i,
    );
    expect(output(final)).toContain(PUSH_NEW_COMMIT);
    expect(output(final)).not.toMatch(/saved to/);
  });

  it("a normal digest of the same stage is not a rebuild: it still saves the predecessor's own pair", () => {
    const session = stagedWithoutVerdict();
    const normal = session.invoke([THIRD]);
    expect(normal.status, normal.stderr + normal.stdout).toBe(0);
    expect(
      session.previous(MANIFEST).equals(Buffer.from(pair(CURRENT).body)),
    ).toBe(true);
    expect(session.previous(SIG).equals(Buffer.from(pair(CURRENT).sig))).toBe(
      true,
    );
  });
});

describe("X-Total-Pages that is not a usable number fails with the pagination message (#1607 review of 68a22ccb, item 3b)", () => {
  const MISSING =
    /pagination headers missing, so the end of the list cannot be known: not a first release/;
  const onlyPage = (total) => ({
    [listingKey(1)]: {
      headers: { "X-Page": "1", "X-Total-Pages": total, "X-Next-Page": "" },
      body: "[]",
    },
  });

  it.each([
    ["a word", "many"],
    ["an exponent", "1e3"],
    ["a decimal", "1.0"],
    ["more than 9 digits, though the value is 1", "0000000001"],
    ["more than 9 digits, a huge value", "12345678901234567890"],
  ])(
    "%s: fails, never a first release, and no artifact is fetched",
    (_what, total) => {
      const r = carry({ routes: onlyPage(total) });
      expectPrepareFailure(r, MISSING);
      expect(output(r.prepare)).toContain(total);
      expect(output(r.prepare)).not.toContain("first release, nothing carried");
      expect(
        r.requestedPaths().filter((path) => path.includes("/artifacts/")),
      ).toEqual([]);
    },
  );

  it("nine digits is still read as a number: a plain last page saying 000000001 is a first release", () => {
    expectFirstRelease(carry({ routes: onlyPage("000000001") }));
  });
});

describe("a sign_evidence status the carry does not treat as final keeps the retry failure (#1607 review of 68a22ccb, item 3c)", () => {
  const polling = { ORBIT_CARRY_POLL_SECONDS: "0" };
  const routesWith = (status) => ({
    ...world(pair(THIRD), pair(OLDER)),
    [pipelineKey(PIPE)]: jsonBody([
      job(SIGN + 100, "build_image", { pipeline: PIPE }),
      job(SIGN, "sign_evidence", { pipeline: PIPE, status }),
      job(REC, "record_image", { pipeline: PIPE }),
    ]),
  });

  it.each(["manual", "an-unknown-status"])(
    "a newest sign_evidence that is %s fails telling to retry it, is not skipped as never signed, and no gap line excuses it",
    (status) => {
      for (const withGap of [false, true]) {
        const r = carry({
          routes: routesWith(status),
          env: polling,
          ...(withGap ? { gap: `main ${REC} ${GAP_REASON}\n` } : {}),
        });
        expectPrepareFailure(
          r,
          /retry its sign_evidence job, then run this job again/,
        );
        expect(output(r.prepare)).toContain(`its newest is ${status}`);
        expect(output(r.prepare)).not.toContain("was never signed");
        expect(output(r.prepare)).not.toMatch(/gap accepted/i);
      }
    },
  );
});

describe("the comments and docs name the never-signed and bad-verdict cases (#1607 review of 68a22ccb, item 4)", () => {
  const read = (...parts) => readFileSync(join(repoRoot, ...parts), "utf8");
  const flat = (lines) => lines.join(" ").replace(/\s+/g, " ").trim();

  it("the record_image digest-call comment says a rebuild fails on a bad carried verdict", () => {
    const ci = read(".gitlab-ci.yml").split("\n");
    const startLine = ci.findIndex((line) => line === "record_image:");
    const at = ci.findIndex(
      (line, i) =>
        i > startLine &&
        /^\s+-\s+bash scripts\/ci\/carry-previous-release\.sh "\$published_digest"\s*$/.test(
          line,
        ),
    );
    expect(at, "the digest-call step of record_image").toBeGreaterThan(
      startLine,
    );
    const lines = [];
    for (let i = at - 1; i >= 0 && /^\s*#/.test(ci[i]); i--)
      lines.unshift(ci[i].replace(/^\s*#\s?/, ""));
    const comment = flat(lines);
    expect(comment).toMatch(/second half of the carry/i);
    expect(comment).toMatch(/rebuild/i);
    expect(comment).toMatch(/\bbad\b/i);
    expect(comment).toMatch(/carried/i);
    expect(comment).toMatch(/verdict/i);
  });

  it("the carry-accepted-gap Rule paragraph says the pair standing in for a never-signed job is excused too", () => {
    const lines = read("scripts", "ci", "carry-accepted-gap").split("\n");
    const at = lines.findIndex((line) => /^#\s*Rule:/.test(line));
    expect(at, "a Rule: paragraph").toBeGreaterThanOrEqual(0);
    const rule = [];
    for (let i = at; i < lines.length && /^#\s*\S/.test(lines[i]); i++)
      rule.push(lines[i].replace(/^#\s?/, ""));
    const paragraph = flat(rule);
    expect(paragraph).toMatch(/stand(?:s|ing)?[- ]in/i);
    expect(paragraph).toMatch(/never[- ]signed/i);
    expect(paragraph).toMatch(/previous\/ pair|pair/i);
  });

  it("the first-release paragraph in docs/releasing.md names the never-signed first-release path", () => {
    const docs = read("docs", "releasing.md").replaceAll("`", "");
    const p = docs
      .split(/\n\s*\n/)
      .map((para) => para.replace(/\s+/g, " ").trim())
      .find((para) =>
        para.includes("A ref's first release is recognised automatically"),
      );
    expect(p, "the first-release paragraph").toBeDefined();
    expect(p).toMatch(/never[- ]signed/i);
    expect(p).toMatch(/first release/i);
  });
});

/*
 * #1556 (spec: note 57044): previous/ also carries the two launcher archives,
 * orbit-launcher_linux_amd64.tar.gz and orbit-launcher_linux_arm64.tar.gz, both
 * or neither, each kept only when sha256 of its bytes equals the manifest's
 * .files["<name>"]. Normal: from the newest successful build_launcher job of the
 * predecessor's pipeline (.orbit-launcher-artifacts/<name>), checked against the
 * predecessor manifest. Rebuild: record_image job N's own
 * .orbit-supply-chain/previous/<name>, checked against the carried manifest, and
 * only when the carried pair's verdict is ok. Never-signed: N's previous/<name>,
 * checked against the stand-in manifest. Neither carried is never a failure: one
 * stderr line says why. Any non-404 answer, a transport error or the 64 MiB cap
 * fails as every call does.
 */
describe("the launcher archives are carried beside the manifest pair, both or neither (#1556)", () => {
  const AMD64 = "orbit-launcher_linux_amd64.tar.gz";
  const ARM64 = "orbit-launcher_linux_arm64.tar.gz";
  const ARCHIVES = [AMD64, ARM64];
  const LAUNCHER = 495;
  const ARCHIVE_CAP = 64 * 1024 * 1024;
  const polling = { ORBIT_CARRY_POLL_SECONDS: "0" };
  const sha = (buf) => `sha256:${createHash("sha256").update(buf).digest("hex")}`;
  // Archive bytes with a NUL, a CR and bytes over 0x7f, so text handling would show.
  const archive = (tag, name) =>
    Buffer.concat([Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0x00, 0xff]), Buffer.from(`${tag}:${name}`), Buffer.from([0x00, 0x0d, 0x0a, 0xfe, 0x80])]);
  const set = (tag) => ({ [AMD64]: archive(tag, AMD64), [ARM64]: archive(tag, ARM64) });
  const NORMAL = set("predecessor-build_launcher");
  const CARRIED = set("carried-previous");
  const OTHER = set("some-other-build");
  const filesOf = (archives) => Object.fromEntries(Object.entries(archives).map(([name, buf]) => [name, sha(buf)]));
  const archiveRoute = (buf) => ({ bodyBase64: buf.toString("base64"), headers: { "Content-Type": "application/octet-stream" } });
  const launcherKey = (jobId, name) => `/projects/${PROJECT}/jobs/${jobId}/artifacts/.orbit-launcher-artifacts/${name}`;
  const carriedArchiveKey = (name) => artifactKey(REC, `previous/${name}`);
  const servedAt = (keyOf, archives) => Object.fromEntries(Object.entries(archives).map(([name, buf]) => [keyOf(name), archiveRoute(buf)]));
  // A signed manifest whose files map holds the archives' digests (files null: no files key at all).
  const filesPair = (digest, files) => {
    const body = JSON.stringify(
      { image: { repository: "registry.example/ai/orbit", digest }, version: "1.4.0", ...(files === null ? {} : { files }) },
      null,
      2,
    );
    return { body, sig: signManifest(body) };
  };
  const pipelineJobs = (launchers, signStatus = "success") => [
    ...launchers,
    job(SIGN + 1, "build_image", { pipeline: PIPE }),
    job(SIGN, "sign_evidence", { pipeline: PIPE, status: signStatus }),
    job(REC, "record_image", { pipeline: PIPE }),
  ];
  const LAUNCHERS = [job(LAUNCHER, "build_launcher", { pipeline: PIPE })];
  // The predecessor pipeline's job list served in pages (the stub's "<path>#page=N" routes), each page a jobs array or a route.
  const listingPages = (...pages) =>
    Object.fromEntries(
      pages.map((page, i) => [
        `${pipelineKey(PIPE)}#page=${i + 1}`,
        {
          headers: { "X-Page": String(i + 1), "X-Total-Pages": String(pages.length), "X-Next-Page": i < pages.length - 1 ? String(i + 2) : "" },
          ...(Array.isArray(page) ? jsonBody(page) : page),
        },
      ]),
    );

  /*
   * Normal row: the predecessor REC recorded OLDER with files `files` (default:
   * NORMAL's digests); its pipeline's build_launcher jobs are `launchers`, and
   * `served` are the archive routes (default: NORMAL at LAUNCHER). `carried` is
   * REC's previous/ pair (none by default).
   */
  const normal = ({ files = filesOf(NORMAL), launchers = LAUNCHERS, served = servedAt((name) => launcherKey(LAUNCHER, name), NORMAL), carried } = {}) => {
    const own = filesPair(OLDER, files);
    return { own, routes: { ...world(own, carried), [pipelineKey(PIPE)]: jsonBody(pipelineJobs(launchers)), ...served } };
  };
  /*
   * Rebuild row: REC recorded CURRENT (the published digest) and carried a pair
   * of OLDER with CARRIED's digests; REC's previous/ archives are CARRIED, and
   * its pipeline's build_launcher holds NORMAL (what a normal build would take).
   */
  const rebuild = ({ carriedFiles = filesOf(CARRIED), carriedServed = servedAt(carriedArchiveKey, CARRIED) } = {}) => {
    const own = filesPair(CURRENT, filesOf(NORMAL));
    const carried = filesPair(OLDER, carriedFiles);
    return {
      own,
      carried,
      routes: {
        ...world(own, carried),
        [pipelineKey(PIPE)]: jsonBody(pipelineJobs(LAUNCHERS)),
        ...servedAt((name) => launcherKey(LAUNCHER, name), NORMAL),
        ...carriedServed,
      },
    };
  };
  /*
   * Never-signed row: REC recorded THIRD and its sign_evidence failed; its
   * previous/ pair (OLDER, CARRIED's digests) stands in, with CARRIED as its
   * previous/ archives. The unsigned build's own build_launcher holds OTHER.
   */
  const neverSigned = ({ carriedServed = servedAt(carriedArchiveKey, CARRIED) } = {}) => {
    const standIn = filesPair(OLDER, filesOf(CARRIED));
    return {
      standIn,
      routes: {
        ...without(world(filesPair(THIRD, filesOf(OTHER)), standIn), artifactKey(SIGN, SIG)),
        [pipelineKey(PIPE)]: jsonBody(pipelineJobs(LAUNCHERS, "failed")),
        ...servedAt((name) => launcherKey(LAUNCHER, name), OTHER),
        ...carriedServed,
      },
    };
  };

  const CARRYING = `carry-previous-release: carrying the launcher archives of record_image job ${REC} (sha256 matches the manifest)`;
  const NOT_CARRYING = new RegExp(
    `^carry-previous-release: not carrying the launcher archives of record_image job ${REC}: (.+); previous/ keeps the manifest and signature, and orbit-launcher falls back to build_launcher$`,
    "gm",
  );
  const notCarrying = (text) => [...text.matchAll(NOT_CARRYING)].map((m) => m[1]);
  const stdoutOf = (r) => `${r.prepare.stdout}${r.final ? r.final.stdout : ""}`;

  // Both archives carried: previous/ holds the pair `saved` and the archives `archives`, byte-for-byte, after the digest call.
  const expectCarried = (r, saved, archives) => {
    expect(r.prepare.status, r.prepare.stderr + r.prepare.stdout).toBe(0);
    expect(r.final).not.toBeNull();
    expect(r.final.status, r.final.stderr + r.final.stdout).toBe(0);
    expect(r.previousFiles()).toEqual([MANIFEST, SIG, AMD64, ARM64].sort());
    expect(savedPair(r)).toEqual(saved);
    for (const name of ARCHIVES) expect(r.previous(name).equals(archives[name]), name).toBe(true);
    expect(stdoutOf(r)).toContain(CARRYING);
    expect(r.tmpEntries()).toEqual([]);
    expectNoToken(r.prepare);
    expectNoToken(r.final);
  };
  // Neither carried, and the job passes: previous/ holds the pair `saved` alone, and --prepare said why on stderr
  // in the given line, once, its cause matching each of `cause` (the archive it names, and which case it was).
  const expectNotCarried = (r, saved, cause) => {
    expect(r.prepare.status, r.prepare.stderr + r.prepare.stdout).toBe(0);
    expect(r.final).not.toBeNull();
    expect(r.final.status, r.final.stderr + r.final.stdout).toBe(0);
    expect(r.previousFiles()).toEqual([MANIFEST, SIG].sort());
    expect(savedPair(r)).toEqual(saved);
    const causes = notCarrying(r.prepare.stderr);
    expect(causes, `the not-carrying line on --prepare's stderr:\n${r.prepare.stderr}`).toHaveLength(1);
    for (const re of cause) expect(causes[0]).toMatch(re);
    expect(notCarrying(r.prepare.stdout)).toEqual([]);
    expect(stdoutOf(r)).not.toContain(CARRYING);
    expect(r.tmpEntries()).toEqual([]);
    expectNoToken(r.prepare);
    expectNoToken(r.final);
  };
  const namesArchive = (name) => new RegExp(name.replaceAll(".", "\\."));
  const ANY_ARCHIVE = /orbit-launcher_linux_(amd64|arm64)\.tar\.gz/;

  describe("each row of the table: both archives carried and matching", () => {
    it("normal: the archives of the predecessor pipeline's build_launcher job, checked against the predecessor manifest, land in previous/ after the digest call", () => {
      const { own, routes } = normal();
      const r = carry({ routes });
      // --prepare saves nothing: the archives arrive with the pair, in the digest call's one rename.
      expectCarried(r, own, NORMAL);
      for (const name of ARCHIVES) expect(r.routeCalls(launcherKey(LAUNCHER, name)), name).toBe(1);
      expect(notCarrying(r.prepare.stderr)).toEqual([]);
    });

    it("normal, --prepare alone: the archives are fetched but nothing is saved under previous/", () => {
      const { routes } = normal();
      const r = run({ routes });
      expect(r.result.status, r.result.stderr + r.result.stdout).toBe(0);
      for (const name of ARCHIVES) expect(r.routeCalls(launcherKey(LAUNCHER, name)), name).toBe(1);
      expect(r.hasPrevious()).toBe(false);
    });

    it("normal: the newest successful build_launcher job wins (highest id, every page of the pipeline's job list read); a newer failed one is skipped", () => {
      const own = filesPair(OLDER, filesOf(NORMAL));
      const routes = {
        ...without(world(own), pipelineKey(PIPE)),
        ...listingPages(
          [job(498, "build_launcher", { pipeline: PIPE, status: "failed" }), job(480, "build_launcher", { pipeline: PIPE }), ...pipelineJobs([])],
          [job(LAUNCHER, "build_launcher", { pipeline: PIPE }), job(470, "lint", { pipeline: PIPE })],
        ),
        ...servedAt((name) => launcherKey(498, name), OTHER),
        ...servedAt((name) => launcherKey(480, name), OTHER),
        ...servedAt((name) => launcherKey(LAUNCHER, name), NORMAL),
      };
      const r = carry({ routes });
      expectCarried(r, own, NORMAL);
      expect(r.requestedKeys().filter((key) => key.includes("/jobs/498/") || key.includes("/jobs/480/"))).toEqual([]);
    });

    it("rebuild: the carried pair's archives (record_image job N's own previous/), checked against the carried manifest, land in previous/ with the carried pair", () => {
      const { carried, routes } = rebuild();
      const r = carry({ routes }, CURRENT);
      expectCarried(r, carried, CARRIED);
      for (const name of ARCHIVES) expect(r.routeCalls(carriedArchiveKey(name)), name).toBe(1);
    });

    it("never-signed predecessor: record_image job N's own previous/ archives, checked against the stand-in manifest, land in previous/ with the stand-in pair", () => {
      const { standIn, routes } = neverSigned();
      const r = carry({ routes, env: polling }, CURRENT);
      expect(output(r.prepare)).toContain(`record_image job ${REC} was never signed`);
      expectCarried(r, standIn, CARRIED);
      for (const name of ARCHIVES) expect(r.routeCalls(carriedArchiveKey(name)), name).toBe(1);
    });
  });

  describe("neither archive carried: the job passes, previous/ keeps the pair, and --prepare says why on stderr", () => {
    it.each([
      ["no build_launcher job in the pipeline", []],
      ["only a failed and a canceled build_launcher job", [job(LAUNCHER, "build_launcher", { pipeline: PIPE, status: "failed" }), job(490, "build_launcher", { pipeline: PIPE, status: "canceled" })]],
    ])("no successful build_launcher job (%s)", (_label, launchers) => {
      const { own, routes } = normal({ launchers });
      const r = carry({ routes });
      expectNotCarried(r, own, [/build_launcher/]);
      expect(r.requestedKeys().filter((key) => key.includes("/.orbit-launcher-artifacts/"))).toEqual([]);
    });

    it.each(ARCHIVES)("a 404 on %s (the other one served and matching)", (name) => {
      const { own, routes } = normal();
      const r = carry({ routes: without(routes, launcherKey(LAUNCHER, name)) });
      expectNotCarried(r, own, [namesArchive(name), /404|absent|not found/i]);
    });

    it.each(ARCHIVES)("a mismatch on %s: its bytes are not the sha256 the manifest names (the other one matching)", (name) => {
      const { own, routes } = normal({ served: servedAt((n) => launcherKey(LAUNCHER, n), { ...NORMAL, [name]: OTHER[name] }) });
      const r = carry({ routes });
      expectNotCarried(r, own, [namesArchive(name), /match|differ/i]);
    });

    it.each(ARCHIVES)("a manifest with no files entry for %s (the other one listed and matching)", (name) => {
      const files = filesOf(NORMAL);
      delete files[name];
      const { own, routes } = normal({ files });
      const r = carry({ routes });
      expectNotCarried(r, own, [namesArchive(name), /manifest/i]);
    });

    it("a manifest with no files map at all", () => {
      // null, not undefined: undefined would take normal()'s default files map.
      const { own, routes } = normal({ files: null });
      const r = carry({ routes });
      expectNotCarried(r, own, [ANY_ARCHIVE, /manifest/i]);
    });

    it("one archive good and one bad: the good one is not carried alone, nor left anywhere", () => {
      const { own, routes } = normal({ served: servedAt((n) => launcherKey(LAUNCHER, n), { ...NORMAL, [ARM64]: OTHER[ARM64] }) });
      const r = carry({ routes });
      expectNotCarried(r, own, [namesArchive(ARM64)]);
      expect(r.previousFiles()).not.toContain(AMD64);
      const left = readdirSync(r.work, { recursive: true }).map(String).filter((p) => p.endsWith(AMD64));
      expect(left).toEqual([]);
    });

    it("rebuild: a 404 on a carried archive carries the carried pair alone, saying so", () => {
      const { carried, routes } = rebuild();
      const r = carry({ routes: without(routes, carriedArchiveKey(ARM64)) }, CURRENT);
      expect(r.prepare.status, r.prepare.stderr + r.prepare.stdout).toBe(0);
      expect(r.final.status, r.final.stderr + r.final.stdout).toBe(0);
      expect(r.previousFiles()).toEqual([MANIFEST, SIG].sort());
      expect(savedPair(r)).toEqual(carried);
      const causes = notCarrying(r.prepare.stderr);
      expect(causes.filter((cause) => namesArchive(ARM64).test(cause))).toHaveLength(1);
    });

    it("never-signed: a mismatch on a stand-in archive carries the stand-in pair alone, saying so", () => {
      const { standIn, routes } = neverSigned({ carriedServed: servedAt(carriedArchiveKey, { ...CARRIED, [AMD64]: OTHER[AMD64] }) });
      const r = carry({ routes, env: polling }, CURRENT);
      expectNotCarried(r, standIn, [namesArchive(AMD64), /match|differ/i]);
    });
  });

  describe("rebuild: a carried pair whose verdict is not ok gets no archives", () => {
    it.each([
      ["the verifier rejects the carried pair", (routes) => routes, { STUB_COSIGN_REJECT_MATCH: OLDER }],
      ["the carried signature is absent", (routes) => without(routes, artifactKey(REC, `previous/${SIG}`)), {}],
    ])("%s: its archives are never fetched, while the predecessor's are", (_label, edit, env) => {
      const { routes } = rebuild();
      const r = run({ routes: edit(routes), env });
      expect(r.result.status, r.result.stderr + r.result.stdout).toBe(0);
      for (const name of ARCHIVES) expect(r.routeCalls(carriedArchiveKey(name)), `previous/${name}`).toBe(0);
      for (const name of ARCHIVES) expect(r.routeCalls(launcherKey(LAUNCHER, name)), name).toBe(1);
      expect(r.hasPrevious()).toBe(false);
    });
  });

  describe("what still fails, as every call does today: FAILED, exit 1, nothing under previous/", () => {
    const ARCHIVE_URLS = [
      ["the build_launcher amd64 archive", launcherKey(LAUNCHER, AMD64)],
      ["the build_launcher arm64 archive", launcherKey(LAUNCHER, ARM64)],
      ["the carried amd64 archive", carriedArchiveKey(AMD64)],
      ["the carried arm64 archive", carriedArchiveKey(ARM64)],
    ];
    const expectFailed = (r, cause) => {
      expectPrepareFailure(r, cause);
      expect(r.prepare.status, r.prepare.stderr + r.prepare.stdout).toBe(1);
      expect(output(r.prepare)).toMatch(/FAILED/);
      expect(notCarrying(output(r.prepare))).toEqual([]);
    };

    describe.each(ARCHIVE_URLS)("%s", (_what, key) => {
      it.each(HTTP_FAILURES)("answering %s fails, naming the status and the URL", (_label, response, status) => {
        const { routes } = rebuild();
        const r = carry({ routes: { ...routes, [key]: response } }, CURRENT);
        expectFailed(r, status);
        expect(output(r.prepare)).toContain(`${API}${key}`);
      });

      it("an answer over the 64M cap (curl exit 63) fails, naming the URL", () => {
        const { routes } = rebuild();
        const r = carry({ routes: { ...routes, [key]: { ...routes[key], oversize: true } } }, CURRENT);
        expectFailed(r, /FAILED: GET \S+ answered more than the 64M size limit \(curl exit status 63\), so the answer is not read/);
        expect(output(r.prepare)).toContain(`${API}${key}`);
      });
    });

    // Passes before #1556 too: the pipeline's job list is already read whole for sign_evidence.
    it.each([...HTTP_FAILURES, ["404", { status: 404, body: '{"message":"404 Not Found"}' }, /FAILED: GET \S+ answered HTTP 404/]])(
      "the pipeline's job list (where build_launcher is looked for) answering %s on page 2 fails, naming the status and the URL",
      (_label, response, status) => {
        const own = filesPair(OLDER, filesOf(NORMAL));
        const routes = {
          ...without(world(own), pipelineKey(PIPE)),
          ...listingPages(pipelineJobs([]), response),
          ...servedAt((name) => launcherKey(LAUNCHER, name), NORMAL),
        };
        const r = carry({ routes });
        expectFailed(r, status);
        expect(output(r.prepare)).toContain(`${API}${pipelineKey(PIPE)}`);
      },
    );

    it("a chunked archive (no length header) of 64 MiB + 1 byte fails at the read cap, naming the URL and the limit", () => {
      const { routes } = normal();
      const key = launcherKey(LAUNCHER, AMD64);
      const r = carry({ routes: { ...routes, [key]: { repeat: { byte: 0x5a, count: ARCHIVE_CAP + 1 }, chunked: true } } });
      expectFailed(r, /FAILED: GET \S+ answered more than the 64M size limit/);
      expect(output(r.prepare)).toContain(`${API}${key}`);
    });

    it("an archive above the manifest's 1M cap but under 64M is carried: archives have their own cap, passed as --max-filesize 64M", () => {
      const big = { [AMD64]: Buffer.alloc(2 * 1024 * 1024 + 7, 0x5a), [ARM64]: NORMAL[ARM64] };
      const { own, routes } = normal({
        files: filesOf(big),
        served: {
          [launcherKey(LAUNCHER, AMD64)]: { repeat: { byte: 0x5a, count: big[AMD64].length } },
          [launcherKey(LAUNCHER, ARM64)]: archiveRoute(big[ARM64]),
        },
      });
      const r = carry({ routes });
      expectCarried(r, own, big);
      const archiveCalls = r.calls().filter((argv) => argv.some((arg) => arg.includes("/.orbit-launcher-artifacts/")));
      expect(archiveCalls).toHaveLength(2);
      for (const argv of archiveCalls) {
        const at = argv.findIndex((arg) => arg === "--max-filesize" || arg.startsWith("--max-filesize="));
        expect(at).toBeGreaterThanOrEqual(0);
        const value = argv[at].includes("=") ? argv[at].split("=")[1] : argv[at + 1];
        const m = /^(\d+)([KkMmGg]?)$/.exec(value);
        expect(m, value).not.toBeNull();
        expect(Number(m[1]) * { "": 1, k: 1024, m: 1048576, g: 1073741824 }[m[2].toLowerCase()]).toBe(ARCHIVE_CAP);
      }
    });

    it("sha256sum missing is a tooling failure, never 'not carrying'", () => {
      const { routes } = normal();
      const r = carry({ routes, without: ["sha256sum"] });
      expectFailed(r, /sha256sum/);
    });
  });

  it("the token is never in curl's argv nor in the log, on a carry that fetches all four archives", () => {
    const { routes } = rebuild();
    const r = carry({ routes }, CURRENT);
    expect(r.result.status, r.result.stderr + r.result.stdout).toBe(0);
    const archiveUrls = r.requestedKeys().filter((key) => key.includes(".tar.gz"));
    expect(archiveUrls).toHaveLength(4);
    expectTokenOnlyInHeaderFile(r);
    expectNoToken(r.prepare);
    expectNoToken(r.final);
  });
});

describe("scripts/ci/carry-previous-release.sh names the cause when its set-up fails (group 6 D-F1-2)", () => {
  const realTool = (name) => spawnSync("bash", ["-c", `command -v ${name}`], { encoding: "utf8", ...processGuard() }).stdout.trim();
  const failing = (name, match) => ({
    [name]: `#!/usr/bin/env bash\ncase "$*" in *${match}*) echo "${name}: simulated failure" >&2; exit 1 ;; esac\nexec "${realTool(name)}" "$@"\n`,
  });

  it.each([
    ["the token header file cannot be made", failing("mktemp", "carry-previous-header")],
    ["the supply-chain folder cannot be made", failing("mkdir", ".orbit-supply-chain")],
  ])("%s: the script's own FAILED line names it", (_label, shims) => {
    const r = carry({ routes: world(pair(OLDER)), shims });
    expect(r.prepare.status, r.prepare.stderr + r.prepare.stdout).not.toBe(0);
    expect(output(r.prepare)).toMatch(/carry-previous-release: FAILED: /u);
  });
});
