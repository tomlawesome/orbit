import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";

import { afterEach, describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS, failOnProcessDeadline, processGuard } from "../process-budget.mjs";

/*
 * scripts/ci/verify-release-manifest.sh (ADR-0031 #4/#5, implementation
 * slice 5): the shared two-way verifier publish_channel runs before it
 * tags, and every later consumer of the release manifest (publish-from-
 * gitlab.yml, release-on-tag.yml) will call. Both cosign and openssl must
 * pass. cosign is stubbed on PATH, the way every other cosign-calling
 * script's test stubs it -- but openssl stays real: a throwaway P-256 key
 * pair is generated per test, the manifest is signed with
 * `openssl dgst -sha256 -sign` and the DER base64-encoded, which is the
 * exact byte shape cosign sign-blob's own output takes (verified by hand
 * against a real openssl round-trip). That is what proves the script's
 * openssl half actually verifies real signatures, accepts the right one and
 * refuses a tampered manifest, a signature from a different key, and a
 * missing/empty .sig -- not just that the script prints the right words.
 */
vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS });

const script = new URL("./verify-release-manifest.sh", import.meta.url).pathname;

/** cosign is stubbed to answer verify-blob the way this script calls it. */
const COSIGN_STUB = [
  "#!/usr/bin/env bash",
  "set -uo pipefail",
  "refuse() {",
  "  printf 'Error: %s\\n' \"$1\" >&2",
  "  printf 'error during command execution: %s\\n' \"$1\" >&2",
  "  exit 1",
  "}",
  '[ "${1:-}" = "verify-blob" ] || refuse "unknown command \\"${1:-}\\" for \\"cosign\\""',
  "shift",
  'while [ "$#" -gt 0 ]; do',
  '  case "$1" in',
  '    --key|--signature)',
  '      [ "$#" -ge 2 ] || refuse "flag needs an argument: $1"',
  "      shift 2",
  "      ;;",
  '    --insecure-ignore-tlog|--insecure-ignore-tlog=*)',
  '      case "$1" in *=*) shift ;; *) shift 2 ;; esac',
  "      ;;",
  '    --*) refuse "unknown flag: ${1%%=*}" ;;',
  "    *) shift ;;",
  "  esac",
  "done",
  'exit "${STUB_COSIGN_EXIT:-0}"',
  "",
].join("\n");

const directories = [];
afterEach(() => {
  while (directories.length > 0) rmSync(directories.pop(), { recursive: true, force: true });
});
function makeDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  directories.push(dir);
  return dir;
}

/** A throwaway P-256 key pair (the same curve as the real cosign.pub). */
function generateKeyPair(dir, name = "key") {
  const privatePem = join(dir, `${name}.pem`);
  const publicPem = join(dir, `${name}.pub.pem`);
  execFileSync("openssl", ["ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", privatePem]);
  execFileSync("openssl", ["ec", "-in", privatePem, "-pubout", "-out", publicPem], {
    stdio: ["ignore", "ignore", "ignore"],
  });
  return { privatePem, publicPem };
}

/** Signs `path` with `privatePem`, returning the DER bytes cosign sign-blob would base64. */
function sign(path, privatePem) {
  return execFileSync("openssl", ["dgst", "-sha256", "-sign", privatePem, path]);
}

function writeSignature(sigPath, derBuffer) {
  writeFileSync(sigPath, derBuffer.toString("base64"));
}

/**
 * The rehearsal's way of naming a throwaway key (#1231, architecture ruling
 * 2026-11-27). The release key is the committed cosign.pub and nothing else
 * can replace it; ORBIT_REHEARSAL_PUBLIC_KEY counts only beside
 * ORBIT_PUBLISH_REHEARSAL=true.
 */
const rehearsalKey = (publicPem) => ({
  // #1231 amendment 2 F: the rehearsal key counts only in a merge request pipeline.
  CI_PIPELINE_SOURCE: "merge_request_event",
  ORBIT_PUBLISH_REHEARSAL: "true",
  ORBIT_REHEARSAL_PUBLIC_KEY: publicPem,
});

function run({ manifestPath, sigPath, args, env = {}, dropEnv = [] } = {}) {
  const dir = makeDir("verify-release-manifest-");
  const cosign = join(dir, "cosign");
  writeFileSync(cosign, COSIGN_STUB);
  chmodSync(cosign, 0o755);

  const fullEnv = {
    PATH: process.env.PATH,
    ORBIT_COSIGN: cosign,
    ...env,
  };
  for (const name of dropEnv) delete fullEnv[name];
  for (const [name, value] of Object.entries(fullEnv)) if (value === undefined) delete fullEnv[name];

  const finalArgs = args ?? [manifestPath, sigPath];
  return failOnProcessDeadline(
    spawnSync("bash", [script, ...finalArgs], { encoding: "utf8", env: fullEnv, ...processGuard() }),
    { label: "verify-release-manifest" },
  );
}

describe("verify-release-manifest.sh", () => {
  it("accepts a real signature from the committed key with both cosign and openssl", () => {
    const dir = makeDir("fixture-");
    const { privatePem, publicPem } = generateKeyPair(dir);
    const manifestPath = join(dir, "orbit-release-manifest.json");
    writeFileSync(manifestPath, JSON.stringify({ hello: "orbit" }));
    const sigPath = `${manifestPath}.sig`;
    writeSignature(sigPath, sign(manifestPath, privatePem));

    const result = run({ manifestPath, sigPath, env: rehearsalKey(publicPem) });
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("verified");
    expect(result.stdout).toContain("cosign and openssl");
  });

  it("refuses a tampered manifest even though the signature is well-formed", () => {
    const dir = makeDir("fixture-");
    const { privatePem, publicPem } = generateKeyPair(dir);
    const manifestPath = join(dir, "orbit-release-manifest.json");
    writeFileSync(manifestPath, JSON.stringify({ hello: "orbit" }));
    const sigPath = `${manifestPath}.sig`;
    writeSignature(sigPath, sign(manifestPath, privatePem));

    // Tamper after signing: the manifest on disk no longer matches what was
    // signed, the way a corrupted or substituted download would look.
    writeFileSync(manifestPath, JSON.stringify({ hello: "tampered" }));

    const result = run({ manifestPath, sigPath, env: rehearsalKey(publicPem) });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("openssl could not verify");
  });

  it("refuses a signature made with a different key", () => {
    const dir = makeDir("fixture-");
    const { publicPem } = generateKeyPair(dir, "committed");
    const { privatePem: otherPrivate } = generateKeyPair(dir, "attacker");
    const manifestPath = join(dir, "orbit-release-manifest.json");
    writeFileSync(manifestPath, JSON.stringify({ hello: "orbit" }));
    const sigPath = `${manifestPath}.sig`;
    writeSignature(sigPath, sign(manifestPath, otherPrivate));

    const result = run({ manifestPath, sigPath, env: rehearsalKey(publicPem) });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("openssl could not verify");
  });

  it("refuses a missing signature file", () => {
    const dir = makeDir("fixture-");
    const { publicPem } = generateKeyPair(dir);
    const manifestPath = join(dir, "orbit-release-manifest.json");
    writeFileSync(manifestPath, JSON.stringify({ hello: "orbit" }));
    const sigPath = join(dir, "orbit-release-manifest.json.sig");

    const result = run({ manifestPath, sigPath, env: rehearsalKey(publicPem) });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("no signature at");
  });

  it("refuses an empty signature file", () => {
    const dir = makeDir("fixture-");
    const { publicPem } = generateKeyPair(dir);
    const manifestPath = join(dir, "orbit-release-manifest.json");
    writeFileSync(manifestPath, JSON.stringify({ hello: "orbit" }));
    const sigPath = `${manifestPath}.sig`;
    writeFileSync(sigPath, "");

    const result = run({ manifestPath, sigPath, env: rehearsalKey(publicPem) });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("is empty");
  });

  it("refuses a missing manifest", () => {
    const dir = makeDir("fixture-");
    const { publicPem } = generateKeyPair(dir);
    const result = run({
      manifestPath: join(dir, "missing.json"),
      sigPath: join(dir, "missing.json.sig"),
      env: rehearsalKey(publicPem),
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("no manifest at");
  });

  it("defaults the signature path to <manifest>.sig", () => {
    const dir = makeDir("fixture-");
    const { privatePem, publicPem } = generateKeyPair(dir);
    const manifestPath = join(dir, "orbit-release-manifest.json");
    writeFileSync(manifestPath, JSON.stringify({ hello: "orbit" }));
    writeSignature(`${manifestPath}.sig`, sign(manifestPath, privatePem));

    const result = run({ args: [manifestPath], env: rehearsalKey(publicPem) });
    expect(result.status).toBe(0);
  });

  it("refuses when cosign fails even though openssl would accept", () => {
    const dir = makeDir("fixture-");
    const { privatePem, publicPem } = generateKeyPair(dir);
    const manifestPath = join(dir, "orbit-release-manifest.json");
    writeFileSync(manifestPath, JSON.stringify({ hello: "orbit" }));
    const sigPath = `${manifestPath}.sig`;
    writeSignature(sigPath, sign(manifestPath, privatePem));

    const result = run({
      manifestPath,
      sigPath,
      env: { ...rehearsalKey(publicPem), STUB_COSIGN_EXIT: "1" },
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("cosign could not verify");
  });

  it("refuses a signature that is not valid base64", () => {
    const dir = makeDir("fixture-");
    const { publicPem } = generateKeyPair(dir);
    const manifestPath = join(dir, "orbit-release-manifest.json");
    writeFileSync(manifestPath, JSON.stringify({ hello: "orbit" }));
    const sigPath = `${manifestPath}.sig`;
    writeFileSync(sigPath, "not valid base64 !!! @@@");

    const result = run({ manifestPath, sigPath, env: rehearsalKey(publicPem) });
    expect(result.status).toBe(1);
  });

  it("refuses a missing public key", () => {
    const dir = makeDir("fixture-");
    const manifestPath = join(dir, "orbit-release-manifest.json");
    writeFileSync(manifestPath, JSON.stringify({ hello: "orbit" }));
    writeFileSync(`${manifestPath}.sig`, "AA==");

    const result = run({
      manifestPath,
      sigPath: `${manifestPath}.sig`,
      env: rehearsalKey(join(dir, "nonexistent.pub")),
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("validation public key is not at");
  });
});

/*
 * #1231, architecture ruling 2026-11-27 (key split): which public key the
 * verifier trusts. The cosign stub accepts any key, so what is proved here is
 * the openssl half, which fails unless the right key verified the signature.
 */
describe("verify-release-manifest.sh and which key it trusts (#1231)", () => {
  const releaseKey = realpathSync(join(dirname(script), "..", "..", "cosign.pub"));
  const signedFixture = () => {
    const dir = makeDir("fixture-");
    const { privatePem, publicPem } = generateKeyPair(dir);
    const manifestPath = join(dir, "orbit-release-manifest.json");
    writeFileSync(manifestPath, JSON.stringify({ hello: "orbit" }));
    const sigPath = `${manifestPath}.sig`;
    writeSignature(sigPath, sign(manifestPath, privatePem));
    return { manifestPath, sigPath, publicPem };
  };

  it("trusts the committed cosign.pub when no variable names a key: a throwaway signature is refused", () => {
    const { manifestPath, sigPath } = signedFixture();
    const result = run({ manifestPath, sigPath });
    expect(result.status).toBe(1);
    expect(result.stdout).not.toContain("verified");
  });

  it("honours ORBIT_REHEARSAL_PUBLIC_KEY when ORBIT_PUBLISH_REHEARSAL=true is also set", () => {
    const { manifestPath, sigPath, publicPem } = signedFixture();
    const result = run({ manifestPath, sigPath, env: rehearsalKey(publicPem) });
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  it("refuses ORBIT_REHEARSAL_PUBLIC_KEY on its own, naming both variables, before verifying anything", () => {
    const { manifestPath, sigPath, publicPem } = signedFixture();
    const result = run({ manifestPath, sigPath, env: { ORBIT_REHEARSAL_PUBLIC_KEY: publicPem } });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("ORBIT_REHEARSAL_PUBLIC_KEY");
    expect(result.stderr).toContain("ORBIT_PUBLISH_REHEARSAL");
    expect(result.stdout).not.toContain("verified");
  });

  it("refuses ORBIT_REHEARSAL_PUBLIC_KEY when ORBIT_PUBLISH_REHEARSAL is anything but true", () => {
    const { manifestPath, sigPath, publicPem } = signedFixture();
    for (const value of ["false", "1", ""]) {
      const result = run({
        manifestPath,
        sigPath,
        env: { ORBIT_PUBLISH_REHEARSAL: value, ORBIT_REHEARSAL_PUBLIC_KEY: publicPem },
      });
      expect(result.status, `ORBIT_PUBLISH_REHEARSAL=${value}`).not.toBe(0);
      // A refusal of the pair, not a signature that failed against the committed key.
      expect(result.stderr, `ORBIT_PUBLISH_REHEARSAL=${value}`).toContain("ORBIT_REHEARSAL_PUBLIC_KEY");
      expect(result.stdout).not.toContain("verified");
    }
  });

  // Amendment to the ruling (2026-11-27): one sourced helper decides the key,
  // so a rehearsal in a push pipeline is refused here as well.
  it("refuses the rehearsal pair in a push pipeline, naming the flag and the push", () => {
    const { manifestPath, sigPath, publicPem } = signedFixture();
    const result = run({ manifestPath, sigPath, env: { ...rehearsalKey(publicPem), CI_PIPELINE_SOURCE: "push" } });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("ORBIT_PUBLISH_REHEARSAL");
    expect(result.stderr).toMatch(/push/u);
    expect(result.stdout).not.toContain("verified");
  });

  // Amendment 2, F: the rehearsal key is honoured in a merge request pipeline only.
  it("refuses the rehearsal pair in every pipeline but a merge request's: unset or empty source, schedule, web, api", () => {
    const { manifestPath, sigPath, publicPem } = signedFixture();
    for (const source of [undefined, "", "schedule", "web", "api"]) {
      const result = run({ manifestPath, sigPath, env: { ...rehearsalKey(publicPem), CI_PIPELINE_SOURCE: source } });
      expect(result.status, `CI_PIPELINE_SOURCE=${JSON.stringify(source)}`).not.toBe(0);
      expect(result.stderr).toContain("ORBIT_PUBLISH_REHEARSAL");
      expect(result.stdout).not.toContain("verified");
    }
  });

  it("accepts the rehearsal pair in a merge request pipeline", () => {
    const { manifestPath, sigPath, publicPem } = signedFixture();
    const result = run({ manifestPath, sigPath, env: { ...rehearsalKey(publicPem), CI_PIPELINE_SOURCE: "merge_request_event" } });
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  it("refuses COSIGN_PUBLIC_KEY whenever it is set, even with a key that would verify, pointing at docs/releasing.md", () => {
    const { manifestPath, sigPath, publicPem } = signedFixture();
    const result = run({ manifestPath, sigPath, env: { COSIGN_PUBLIC_KEY: publicPem } });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("COSIGN_PUBLIC_KEY");
    expect(result.stderr).toContain("docs/releasing.md");
    expect(result.stderr).toContain("do not create any COSIGN_* variables");
    expect(result.stdout).not.toContain("verified");
  });

  it("refuses COSIGN_PUBLIC_KEY beside the rehearsal pair, and when it is empty, and when it names the committed key", () => {
    const { manifestPath, sigPath, publicPem } = signedFixture();
    for (const value of [publicPem, "", releaseKey]) {
      const result = run({ manifestPath, sigPath, env: { ...rehearsalKey(publicPem), COSIGN_PUBLIC_KEY: value } });
      expect(result.status, `COSIGN_PUBLIC_KEY=${JSON.stringify(value)}`).not.toBe(0);
      expect(result.stderr).toContain("do not create any COSIGN_* variables");
      expect(result.stdout).not.toContain("verified");
    }
  });
});

/*
 * Amendment to the ruling (2026-11-27), C: a retired key is chosen by an
 * argument, never by a variable:
 *   verify-release-manifest.sh <manifest> <signature> --retired-key <file name>
 * The name is a bare file name ending .pub, looked up in cosign-retired/ beside
 * the trusted key (in a rehearsal, beside the rehearsal key). Only
 * carry-previous-release.sh passes it. The cosign stub accepts any key, so the
 * openssl half decides, against a real signature.
 */
describe("verify-release-manifest.sh --retired-key (#1231)", () => {
  const NAME = "2026-01-15.pub";
  // A trust root as a rehearsal has it: cosign.pub (the trusted key) and
  // cosign-retired/ beside it holding the retired key under NAME, plus a copy
  // under names the option must not accept.
  const fixture = () => {
    const dir = makeDir("retired-");
    const trusted = generateKeyPair(dir, "trusted");
    const retired = generateKeyPair(dir, "retired");
    const root = join(dir, "root");
    mkdirSync(join(root, "cosign-retired", "sub"), { recursive: true });
    copyFileSync(trusted.publicPem, join(root, "cosign.pub"));
    for (const name of [NAME, "2026-01-15.pem", "sub/2026-01-15.pub"]) {
      copyFileSync(retired.publicPem, join(root, "cosign-retired", name));
    }
    // A key that would verify, one directory up from cosign-retired/, for the traversal cases.
    copyFileSync(retired.publicPem, join(root, "escaped.pub"));
    const manifestPath = join(dir, "orbit-release-manifest.json");
    writeFileSync(manifestPath, JSON.stringify({ hello: "orbit" }));
    const sigPath = `${manifestPath}.sig`;
    return {
      manifestPath,
      sigPath,
      env: rehearsalKey(join(root, "cosign.pub")),
      signWith: (key) => writeSignature(sigPath, sign(manifestPath, key.privateKey ?? key.privatePem)),
      retired,
      trusted,
    };
  };

  it("accepts a manifest signed by cosign-retired/<name> beside the trusted key", () => {
    const f = fixture();
    f.signWith(f.retired);
    const result = run({ args: [f.manifestPath, f.sigPath, "--retired-key", NAME], env: f.env });
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("verified");
  });

  it("refuses that same manifest without the option: the trusted key alone does not verify it", () => {
    const f = fixture();
    f.signWith(f.retired);
    const result = run({ args: [f.manifestPath, f.sigPath], env: f.env });
    expect(result.status).toBe(1);
    expect(result.stdout).not.toContain("verified");
  });

  // The option picks the one key the call verifies against; it does not add a
  // second key to try. The caller learns which key verified from which call
  // passed, so carry-previous-release.sh can name it.
  it("refuses a manifest signed by the trusted key when the option names a retired key", () => {
    const f = fixture();
    f.signWith(f.trusted);
    const result = run({ args: [f.manifestPath, f.sigPath, "--retired-key", NAME], env: f.env });
    expect(result.status, result.stderr).not.toBe(0);
    expect(result.stdout).not.toContain("verified");
  });

  const refused = [
    ["a name with a slash", "sub/2026-01-15.pub"],
    ["a name that climbs out of the directory", "../escaped.pub"],
    ["a name that is only ..", ".."],
    ["a name that does not end in .pub", "2026-01-15.pem"],
    ["a file that is not there", "2099-01-01.pub"],
  ];
  for (const [what, name] of refused) {
    it(`refuses ${what} (${name}), even though the signature is by a key that would verify`, () => {
      const f = fixture();
      f.signWith(f.retired);
      const result = run({ args: [f.manifestPath, f.sigPath, "--retired-key", name], env: f.env });
      expect(result.status).not.toBe(0);
      expect(result.stdout).not.toContain("verified");
      expect(result.stderr).toContain("verify-release-manifest:");
      expect(result.stderr).toMatch(/retired/iu);
    });
  }

  it("takes no retired key from a variable: COSIGN_PUBLIC_KEY is refused, not honoured", () => {
    const f = fixture();
    f.signWith(f.retired);
    const result = run({
      args: [f.manifestPath, f.sigPath],
      env: { ...f.env, COSIGN_PUBLIC_KEY: join(dirname(f.env.ORBIT_REHEARSAL_PUBLIC_KEY), "cosign-retired", NAME) },
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("docs/releasing.md");
  });
});
