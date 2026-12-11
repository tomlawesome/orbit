import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";

import { describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS, failOnProcessDeadline, processGuard } from "../process-budget.mjs";

/*
 * scripts/ci/sign-release-manifest.sh mints the second signature
 * sign_evidence produces (ADR-0031 #4), over the release manifest slice 3
 * wrote. Its likeliest failures are the same as attest-tested-image.sh's --
 * the signing key material exists only on the orbit-signing runner's host
 * mount -- plus one this script alone can make: signing a manifest that
 * names a digest other than the one this pipeline actually tested. cosign is
 * stubbed on PATH the same way attest-tested-image.test.mjs stubs it, so the
 * test can judge exactly what would have been signed without a real key.
 */
vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS });

const script = new URL("./sign-release-manifest.sh", import.meta.url).pathname;
const realScript = script;
const repoRoot = dirname(dirname(dirname(script)));

const DIGEST = `sha256:${"1".repeat(64)}`;
const OTHER_DIGEST = `sha256:${"2".repeat(64)}`;

const COSIGN_STUB = [
  "#!/usr/bin/env bash",
  "set -uo pipefail",
  "refuse() {",
  "  printf 'Error: %s\\n' \"$1\" >&2",
  "  printf 'error during command execution: %s\\n' \"$1\" >&2",
  "  exit 1",
  "}",
  "printf 'cosign\\x1f%s\\x1e' \"$*\" >> \"$STUB_LOG\"",
  '[ "${1:-}" = "sign-blob" ] || refuse "unknown command \\"${1:-}\\" for \\"cosign\\""',
  "shift",
  "output=",
  "subject=",
  'while [ "$#" -gt 0 ]; do',
  '  case "$1" in',
  '    --key)',
  '      [ "$#" -ge 2 ] || refuse "flag needs an argument: --key"',
  "      shift 2",
  "      ;;",
  '    --output-signature)',
  '      [ "$#" -ge 2 ] || refuse "flag needs an argument: --output-signature"',
  '      output="$2"',
  "      shift 2",
  "      ;;",
  '    --tlog-upload|--tlog-upload=*|--use-signing-config|--use-signing-config=*|--new-bundle-format|--new-bundle-format=*)',
  '      case "$1" in *=*) shift ;; *) shift 2 ;; esac',
  "      ;;",
  '    -y|--yes) shift ;;',
  '    --*) refuse "unknown flag: ${1%%=*}" ;;',
  '    *) subject="$1"; shift ;;',
  "  esac",
  "done",
  'if [ -n "${STUB_COSIGN_EXIT:-}" ] && [ "${STUB_COSIGN_EXIT}" != "0" ]; then',
  '  exit "$STUB_COSIGN_EXIT"',
  "fi",
  '[ -n "$output" ] || refuse "no --output-signature given"',
  '[ -n "$subject" ] || refuse "no file to sign given"',
  '# A stand-in signature: real cosign writes base64 of a DER ECDSA signature.',
  "# The stub writes a deterministic marker instead -- slice 5's test",
  '# exercises the real openssl-compatible bytes against a throwaway key; this',
  '# one only needs to prove sign-release-manifest.sh wired the flags right',
  '# and wrote whatever cosign returned.',
  'printf \'STUB-SIGNATURE-OF\\x1f%s\' "$(cat "$subject")" | base64 > "$output"',
  'exit 0',
  "",
].join("\n");

function run({ manifestPath, args, env = {}, dropEnv = [] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "sign-release-manifest-"));
  const cosign = join(dir, "cosign");
  writeFileSync(cosign, COSIGN_STUB);
  chmodSync(cosign, 0o755);
  const logFile = join(dir, "calls.log");
  writeFileSync(logFile, "");
  const keyFile = join(dir, "cosign.key");
  writeFileSync(keyFile, "TEST-PRIVATE-KEY-NOT-REAL\n");

  const fullEnv = {
    PATH: process.env.PATH,
    COSIGN_PRIVATE_KEY: keyFile,
    COSIGN_PASSWORD: "TEST-PASSWORD-NOT-REAL",
    ORBIT_COSIGN: cosign,
    STUB_LOG: logFile,
    ...env,
  };
  for (const name of dropEnv) delete fullEnv[name];

  const result = failOnProcessDeadline(
    spawnSync("bash", [script, ...(args ?? [manifestPath, DIGEST])], {
      encoding: "utf8",
      env: fullEnv,
      ...processGuard(),
    }),
    { label: "sign-release-manifest" },
  );
  const calls = () =>
    readFileSync(logFile, "utf8")
      .split("\x1e")
      .filter(Boolean)
      .map((call) => call.split("\x1f").filter(Boolean));
  return { result, calls, keyFile, dir };
}

function manifestFixture(dir, digest = DIGEST) {
  const manifestPath = join(dir, "orbit-release-manifest.json");
  writeFileSync(
    manifestPath,
    JSON.stringify({
      schema: "https://tomlawson.io/schemas/orbit-release-manifest/v1",
      version: "1.4.0",
      channel: "preview",
      commit: "a".repeat(40),
      image: { repository: "registry.example/ai/orbit", digest },
      launcher: { tag: "v1.2.3", commit: "b".repeat(40) },
      files: {},
      recordedAt: "2026-09-24T00:00:00Z",
    }),
  );
  return manifestPath;
}

describe("sign-release-manifest.sh", () => {
  it("signs the manifest with the pinned flags, no tlog, and the scoped key", () => {
    const dir = mkdtempSync(join(tmpdir(), "sign-fixture-"));
    const manifestPath = manifestFixture(dir);
    const { result, calls, keyFile } = run({ manifestPath });
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(`signed ${manifestPath}`);
    expect(result.stdout).toContain(`${manifestPath}.sig`);
    const [cosignCall] = calls();
    expect(cosignCall[1]).toContain("sign-blob");
    expect(cosignCall[1]).toContain(`--key ${keyFile}`);
    expect(cosignCall[1]).toContain("--tlog-upload=false");
    expect(cosignCall[1]).toContain("--use-signing-config=false");
    // cosign v3 refuses --output-signature without this (#1230); the bare
    // base64 DER .sig is what every verifier reads.
    expect(cosignCall[1]).toContain("--new-bundle-format=false");
    expect(cosignCall[1]).toContain(`--output-signature ${manifestPath}.sig`);
    expect(cosignCall[1]).toContain(manifestPath);
    expect(existsSync(`${manifestPath}.sig`)).toBe(true);
    expect(readFileSync(`${manifestPath}.sig`, "utf8").trim().length).toBeGreaterThan(0);
  });

  /*
   * The stub above cannot catch a flag the real cosign rejects: v3.1.3
   * refused --output-signature on the first preview run of v0.3.0 while this
   * file stayed green (#1230). So, where the pinned binary is already on the
   * host (ensure-cosign.sh's install path, or ORBIT_COSIGN), sign a fixture
   * with a throwaway key and run the real verifier over it. Outside CI it is
   * skipped, and named as skipped, where no cosign is present: the download
   * is not this suite's to make. In CI it fails instead (#1231 item 2): a
   * skip there proves nothing, and the `fast` job puts the pin on
   * ORBIT_COSIGN via ensure-cosign.sh.
   */
  const realCosign = [process.env.ORBIT_COSIGN, join(homedir(), ".local", "bin", "cosign")].find(
    (candidate) => candidate && existsSync(candidate),
  );
  (realCosign || process.env.CI ? it : it.skip)("signs with the real pinned cosign and verify-release-manifest.sh accepts the .sig", () => {
    if (!realCosign) {
      throw new Error(
        "CI is set but no cosign was found (ORBIT_COSIGN or ~/.local/bin/cosign): the real-cosign round trip must run in CI. Set ORBIT_COSIGN from scripts/ci/ensure-cosign.sh.",
      );
    }
    const dir = mkdtempSync(join(tmpdir(), "sign-fixture-"));
    const manifestPath = manifestFixture(dir);
    const keygen = spawnSync(realCosign, ["generate-key-pair"], {
      cwd: dir,
      env: { ...process.env, COSIGN_PASSWORD: "throwaway" },
      encoding: "utf8",
    });
    expect(keygen.status, keygen.stderr).toBe(0);
    const signed = spawnSync("bash", [realScript, manifestPath, DIGEST], {
      cwd: repoRoot,
      env: {
        ...process.env,
        ORBIT_COSIGN: realCosign,
        COSIGN_PRIVATE_KEY: join(dir, "cosign.key"),
        COSIGN_PASSWORD: "throwaway",
      },
      encoding: "utf8",
    });
    expect(signed.status, signed.stderr).toBe(0);
    const verified = spawnSync("bash", [join(repoRoot, "scripts", "ci", "verify-release-manifest.sh"), manifestPath], {
      cwd: repoRoot,
      env: {
        ...process.env,
        ORBIT_COSIGN: realCosign,
        // The process environment may carry any pipeline source (a push in CI); the rehearsal key counts only in a merge request's (#1231 amendment 2 F).
        CI_PIPELINE_SOURCE: "merge_request_event",
        ORBIT_PUBLISH_REHEARSAL: "true",
        ORBIT_REHEARSAL_PUBLIC_KEY: join(dir, "cosign.pub"),
      },
      encoding: "utf8",
    });
    expect(verified.status, verified.stderr).toBe(0);
    expect(verified.stdout).toContain("with cosign and openssl");
  });

  it("takes both key and password from ORBIT_SIGNING_DIR, the runner mount, when set", () => {
    const dir = mkdtempSync(join(tmpdir(), "sign-fixture-"));
    const manifestPath = manifestFixture(dir);
    const signingDir = mkdtempSync(join(tmpdir(), "orbit-signing-"));
    writeFileSync(join(signingDir, "cosign.key"), "TEST-PRIVATE-KEY-NOT-REAL\n");
    writeFileSync(join(signingDir, "password"), "TEST-PASSWORD-NOT-REAL\n");
    const { result, calls } = run({
      manifestPath,
      env: { ORBIT_SIGNING_DIR: signingDir },
      dropEnv: ["COSIGN_PRIVATE_KEY", "COSIGN_PASSWORD"],
    });
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    const [cosignCall] = calls();
    expect(cosignCall[1]).toContain(`--key ${join(signingDir, "cosign.key")}`);
  });

  it("refuses an ORBIT_SIGNING_DIR that is not a directory, naming the runner and the mount", () => {
    const dir = mkdtempSync(join(tmpdir(), "sign-fixture-"));
    const manifestPath = manifestFixture(dir);
    const { result } = run({
      manifestPath,
      env: { ORBIT_SIGNING_DIR: "/nonexistent/orbit-signing" },
      dropEnv: ["COSIGN_PRIVATE_KEY", "COSIGN_PASSWORD"],
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("ORBIT_SIGNING_DIR is not a directory");
    expect(result.stderr).toContain("orbit-signing runner");
  });

  it("refuses without COSIGN_PRIVATE_KEY, naming both ways the key can arrive", () => {
    const dir = mkdtempSync(join(tmpdir(), "sign-fixture-"));
    const manifestPath = manifestFixture(dir);
    const { result } = run({ manifestPath, dropEnv: ["COSIGN_PRIVATE_KEY"] });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("COSIGN_PRIVATE_KEY is not set and ORBIT_SIGNING_DIR is not set either");
  });

  it("refuses without COSIGN_PASSWORD, naming where it comes from", () => {
    const dir = mkdtempSync(join(tmpdir(), "sign-fixture-"));
    const manifestPath = manifestFixture(dir);
    const { result } = run({ manifestPath, dropEnv: ["COSIGN_PASSWORD"] });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("COSIGN_PASSWORD is not set");
  });

  it("refuses a missing manifest path argument", () => {
    const { result } = run({ args: [] });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("a manifest path is required");
  });

  it("refuses a manifest path that does not exist", () => {
    const { result } = run({ args: ["/nonexistent/orbit-release-manifest.json", DIGEST] });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("no manifest at");
  });

  it("refuses a missing or malformed expected digest argument", () => {
    const dir = mkdtempSync(join(tmpdir(), "sign-fixture-"));
    const manifestPath = manifestFixture(dir);
    const missing = run({ args: [manifestPath] });
    expect(missing.result.status).toBe(1);
    expect(missing.result.stderr).toContain("an expected image digest is required");

    const malformed = run({ args: [manifestPath, "sha256:short"] });
    expect(malformed.result.status).toBe(1);
    expect(malformed.result.stderr).toContain("not an immutable manifest digest");
  });

  it("refuses a manifest whose image digest differs from what this pipeline tested", () => {
    const dir = mkdtempSync(join(tmpdir(), "sign-fixture-"));
    const manifestPath = manifestFixture(dir, OTHER_DIGEST);
    const { result } = run({ manifestPath, args: [manifestPath, DIGEST] });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`differs from the digest this pipeline tested (${DIGEST})`);
    expect(existsSync(`${manifestPath}.sig`)).toBe(false);
  });

  it("refuses a manifest with no well-formed image.digest", () => {
    const dir = mkdtempSync(join(tmpdir(), "sign-fixture-"));
    const manifestPath = join(dir, "orbit-release-manifest.json");
    writeFileSync(manifestPath, JSON.stringify({ image: { digest: "not-a-digest" } }));
    const { result } = run({ manifestPath });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("no well-formed image.digest");
  });

  it("fails when cosign fails, rather than reporting a signature that was not made", () => {
    const dir = mkdtempSync(join(tmpdir(), "sign-fixture-"));
    const manifestPath = manifestFixture(dir);
    const { result } = run({ manifestPath, env: { STUB_COSIGN_EXIT: "1" } });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`cosign could not sign ${manifestPath}`);
    expect(existsSync(`${manifestPath}.sig`)).toBe(false);
  });

  /*
   * #1231 item 2: a skip proves nothing in CI. With CI set, a missing cosign
   * must fail the real round trip instead of skipping it, so a pinned-tool
   * bump fails the MR. Outside CI it may still skip. Checked by running this
   * very file in a child vitest with an empty HOME and no ORBIT_COSIGN.
   */
  (process.env.ORBIT_SIGN_TEST_NESTED ? describe.skip : describe)("real-cosign round trip when cosign is absent (#1231)", () => {
    const child = (ci) => {
      const home = mkdtempSync(join(tmpdir(), "no-cosign-home-"));
      const env = { ...process.env, HOME: home, ORBIT_SIGN_TEST_NESTED: "1" };
      delete env.ORBIT_COSIGN;
      delete env.CI;
      if (ci) env.CI = "true";
      const report = join(home, "report.json");
      const out = spawnSync(
        "npx",
        ["vitest", "run", "scripts/ci/sign-release-manifest.test.mjs", "-t", "real pinned cosign", "--reporter=json", `--outputFile.json=${report}`],
        { cwd: repoRoot, env, encoding: "utf8", timeout: 120000 },
      );
      try {
        out.stdout = readFileSync(report, "utf8");
      } catch {
        out.stdout = out.stdout ?? "";
      }
      rmSync(home, { recursive: true, force: true });
      return out;
    };

    it("fails the round trip when CI is set", () => {
      const out = child(true);
      expect(out.status, out.stdout + out.stderr).not.toBe(0);
      expect(out.stdout).toContain("real pinned cosign");
      expect(out.stdout).toMatch(/cosign/i);
    });

    // Passes before the fix: today the round trip skips without cosign, which
    // is exactly the behaviour to keep outside CI.
    it("still skips the round trip outside CI", () => {
      const out = child(false);
      expect(out.status, out.stdout + out.stderr).toBe(0);
    });
  });
});
