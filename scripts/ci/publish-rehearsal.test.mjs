import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";

import { describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS, failOnProcessDeadline, processGuard } from "../process-budget.mjs";

/*
 * scripts/ci/publish-rehearsal.sh (#1231 item 1) runs the publish stage's
 * scripts in order, with a throwaway signing key, before a preview push ever
 * does: write-release-manifest, sign-release-manifest, verify-release-manifest,
 * then publish-channel in dry-run. Fails closed, naming the step.
 *
 * Interface assumed:
 *   publish-rehearsal.sh <image-repository> <image-digest>
 *   ORBIT_VERSION            the image's version label (passed through)
 *   ORBIT_LAUNCHER_PIN       path to launcher/pin.json (default launcher/pin.json);
 *                            its tag/commit become ORBIT_LAUNCHER_TAG/_COMMIT
 *   ORBIT_COSIGN             cosign command (here a shim); used for generate-key-pair
 *   ORBIT_REHEARSAL_WRITE_SCRIPT / _SIGN_SCRIPT / _VERIFY_SCRIPT / _PUBLISH_SCRIPT
 *                            step scripts, overridable only so tests can shim them
 *   TMPDIR                   where the throwaway key directory is made
 * Steps are called: write <repo> <digest>; sign <manifest> <digest>;
 * verify <manifest> (COSIGN_PUBLIC_KEY set); publish with ORBIT_PUBLISH_DRY_RUN=1.
 * A failure prints "publish-rehearsal: step <name> failed" with name one of
 * write-release-manifest, sign-release-manifest, verify-release-manifest, publish-channel.
 */
vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS });

const script = new URL("./publish-rehearsal.sh", import.meta.url).pathname;
const repoRoot = dirname(dirname(dirname(script)));
const DIGEST = `sha256:${"1".repeat(64)}`;
const IMAGE = "registry.example/ai/orbit";
const STEPS = ["write-release-manifest", "sign-release-manifest", "verify-release-manifest", "publish-channel"];

const COSIGN_SHIM = `#!/usr/bin/env bash
printf 'cosign\\x1f%s\\x1e' "$*" >> "$STUB_LOG"
[ "$1" = "generate-key-pair" ] || exit 1
[ "${"$"}{STUB_FAIL_STEP:-}" = "generate-key-pair" ] && exit 1
printf 'KEY' > cosign.key; printf 'PUB' > cosign.pub
`;

// One generic step shim: logs its name, args, and the env the rehearsal gives it.
const stepShim = (name) => `#!/usr/bin/env bash
printf '${name}\\x1f%s\\x1fkey=%s\\x1fpub=%s\\x1fdry=%s\\x1ftag=%s\\x1fver=%s\\x1fkeyexists=%s\\x1e' "$*" "\${COSIGN_PRIVATE_KEY:-}" "\${COSIGN_PUBLIC_KEY:-}" "\${ORBIT_PUBLISH_DRY_RUN:-}" "\${ORBIT_LAUNCHER_TAG:-}" "\${ORBIT_VERSION:-}" "$( [ -n "\${COSIGN_PRIVATE_KEY:-}" ] && [ -f "$COSIGN_PRIVATE_KEY" ] && echo yes || echo no )" >> "$STUB_LOG"
[ "\${STUB_FAIL_STEP:-}" = "${name}" ] && { echo "${name}: shim refusal" >&2; exit 1; }
${name === "write-release-manifest" ? 'mkdir -p "$STUB_OUT" && printf \'{"image":{"digest":"\'"$2"\'"}}\' > "$STUB_OUT/orbit-release-manifest.json"' : ""}
${name === "sign-release-manifest" ? 'printf SIG > "$1.sig"' : ""}
exit 0
`;

function run({ failStep, env = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "publish-rehearsal-"));
  const tmp = join(dir, "tmp");
  mkdirSync(tmp);
  const logFile = join(dir, "calls.log");
  writeFileSync(logFile, "");
  const put = (file, body) => {
    writeFileSync(join(dir, file), body);
    chmodSync(join(dir, file), 0o755);
  };
  put("cosign", COSIGN_SHIM);
  for (const step of STEPS) put(step, stepShim(step));
  const pin = join(dir, "pin.json");
  writeFileSync(pin, JSON.stringify({ tag: "v0.4.8", commit: "b".repeat(40) }));
  const result = failOnProcessDeadline(
    spawnSync("bash", [script, IMAGE, DIGEST], {
      encoding: "utf8",
      cwd: repoRoot,
      env: {
        PATH: process.env.PATH,
        TMPDIR: tmp,
        ORBIT_VERSION: "v0.4.8",
        ORBIT_LAUNCHER_PIN: pin,
        CI_COMMIT_SHA: "a".repeat(40),
        CI_COMMIT_BRANCH: "preview",
        CI_REGISTRY_IMAGE: IMAGE,
        ORBIT_COSIGN: join(dir, "cosign"),
        ORBIT_REHEARSAL_WRITE_SCRIPT: join(dir, "write-release-manifest"),
        ORBIT_REHEARSAL_SIGN_SCRIPT: join(dir, "sign-release-manifest"),
        ORBIT_REHEARSAL_VERIFY_SCRIPT: join(dir, "verify-release-manifest"),
        ORBIT_REHEARSAL_PUBLISH_SCRIPT: join(dir, "publish-channel"),
        STUB_LOG: logFile,
        STUB_OUT: join(dir, "out"),
        ...(failStep ? { STUB_FAIL_STEP: failStep } : {}),
        ...env,
      },
      ...processGuard(),
    }),
    { label: "publish-rehearsal" },
  );
  const calls = () =>
    readFileSync(logFile, "utf8")
      .split("\x1e")
      .filter(Boolean)
      .map((call) => call.split("\x1f"));
  return { result, calls, tmp };
}

describe("publish-rehearsal.sh", () => {
  it("runs the four steps in order and passes", () => {
    const { result, calls } = run();
    expect(result.stderr).not.toContain("failed");
    expect(result.status).toBe(0);
    const order = calls().map((call) => call[0]).filter((name) => STEPS.includes(name));
    expect(order).toEqual(STEPS);
  });

  it("hands the real write step the repository, digest, version and the pin's tag", () => {
    const { calls } = run();
    const write = calls().find((call) => call[0] === "write-release-manifest");
    expect(write[1]).toBe(`${IMAGE} ${DIGEST}`);
    expect(write).toContain("tag=v0.4.8");
    expect(write).toContain("ver=v0.4.8");
  });

  it("signs with a throwaway key it generated, then verifies against its public half", () => {
    const { calls } = run();
    const recorded = calls();
    expect(recorded.some((call) => call[0] === "cosign" && call[1].startsWith("generate-key-pair"))).toBe(true);
    const sign = recorded.find((call) => call[0] === "sign-release-manifest");
    expect(sign[1]).toContain(DIGEST);
    expect(sign).toContain("keyexists=yes");
    const verify = recorded.find((call) => call[0] === "verify-release-manifest");
    expect(verify[3]).toMatch(/^pub=.+cosign\.pub$/);
    expect(verify[3]).not.toContain(repoRoot);
  });

  for (const step of STEPS) {
    it(`fails closed and names the step when ${step} fails`, () => {
      const { result, calls } = run({ failStep: step });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain(`publish-rehearsal: step ${step} failed`);
      const ran = calls().map((call) => call[0]).filter((name) => STEPS.includes(name));
      expect(ran).toEqual(STEPS.slice(0, STEPS.indexOf(step) + 1));
    });
  }

  it("fails and names the key generation when cosign cannot make a key pair", () => {
    const { result, calls } = run({ failStep: "generate-key-pair" });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("publish-rehearsal: step generate-key-pair failed");
    expect(calls().some((call) => STEPS.includes(call[0]))).toBe(false);
  });

  it("calls publish-channel in dry-run, and never without it", () => {
    const { calls } = run();
    const publishes = calls().filter((call) => call[0] === "publish-channel");
    expect(publishes.length).toBe(1);
    for (const call of publishes) expect(call).toContain("dry=1");
  });

  it("does not let an ambient dry-run opt-out reach publish-channel", () => {
    const { calls } = run({ env: { ORBIT_PUBLISH_DRY_RUN: "0" } });
    const publish = calls().find((call) => call[0] === "publish-channel");
    expect(publish).toContain("dry=1");
  });

  it("removes the throwaway key directory after a pass", () => {
    const { result, calls, tmp } = run();
    expect(result.status).toBe(0);
    const sign = calls().find((call) => call[0] === "sign-release-manifest");
    const keyPath = sign[2].slice("key=".length);
    expect(keyPath).not.toBe("");
    expect(keyPath.startsWith(tmp)).toBe(true);
    expect(existsSync(keyPath)).toBe(false);
    expect(existsSync(dirname(keyPath))).toBe(false);
  });

  for (const step of ["sign-release-manifest", "verify-release-manifest", "publish-channel"]) {
    it(`removes the throwaway key directory after ${step} fails`, () => {
      const { result, calls, tmp } = run({ failStep: step });
      expect(result.status).not.toBe(0);
      const sign = calls().find((call) => call[0] === "sign-release-manifest");
      const keyPath = sign[2].slice("key=".length);
      expect(keyPath.startsWith(tmp)).toBe(true);
      expect(existsSync(dirname(keyPath))).toBe(false);
    });
  }
});

/*
 * Hard limit on #1231: the rehearsal never touches a real signing key. A real
 * key, password and key mount in the environment must not reach any step;
 * the only key any step sees is the throwaway one under TMPDIR.
 */
describe("publish-rehearsal.sh with real signing variables in the environment", () => {
  it("unsets every ambient signing variable before any step runs", () => {
    const dir = mkdtempSync(join(tmpdir(), "publish-rehearsal-ambient-"));
    const realDir = join(dir, "real-signing");
    mkdirSync(realDir);
    writeFileSync(join(realDir, "cosign.key"), "REAL-KEY-PLACEHOLDER-NOT-A-KEY\n");
    writeFileSync(join(realDir, "password"), "REAL-PASSWORD-PLACEHOLDER\n");
    const dumps = join(dir, "dumps");
    mkdirSync(dumps);
    const dumper = (name) => {
      const file = join(dir, `${name}-dump`);
      writeFileSync(file, `#!/usr/bin/env bash\nenv > "${dumps}/${name}.env"\n${name === "sign-release-manifest" ? '[ -f "$COSIGN_PRIVATE_KEY" ] || exit 1\n' : ""}exit 0\n`);
      chmodSync(file, 0o755);
      return file;
    };
    const ambient = {
      ORBIT_SIGNING_DIR: realDir,
      COSIGN_PRIVATE_KEY: join(realDir, "cosign.key"),
      COSIGN_PASSWORD: "REAL-PASSWORD-PLACEHOLDER",
      COSIGN_KEY: join(realDir, "cosign.key"),
      COSIGN_PUBLIC_KEY: join(realDir, "cosign.pub"),
      SIGSTORE_ID_TOKEN: "REAL-TOKEN-PLACEHOLDER",
    };
    const { result, tmp } = run({
      env: {
        ...ambient,
        ORBIT_REHEARSAL_WRITE_SCRIPT: dumper("write-release-manifest"),
        ORBIT_REHEARSAL_SIGN_SCRIPT: dumper("sign-release-manifest"),
        ORBIT_REHEARSAL_VERIFY_SCRIPT: dumper("verify-release-manifest"),
        ORBIT_REHEARSAL_PUBLISH_SCRIPT: dumper("publish-channel"),
      },
    });
    expect(result.status, result.stderr).toBe(0);
    for (const step of STEPS) {
      const env = Object.fromEntries(
        readFileSync(join(dumps, `${step}.env`), "utf8")
          .split("\n")
          .filter((line) => line.includes("="))
          .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
      );
      const text = JSON.stringify(env);
      expect(text, step).not.toContain(realDir);
      expect(text, step).not.toContain("REAL-PASSWORD-PLACEHOLDER");
      expect(text, step).not.toContain("REAL-TOKEN-PLACEHOLDER");
      expect(env.ORBIT_SIGNING_DIR, step).toBeUndefined();
      expect(env.COSIGN_KEY, step).toBeUndefined();
      expect(env.SIGSTORE_ID_TOKEN, step).toBeUndefined();
      if (step === "sign-release-manifest") {
        expect(env.COSIGN_PRIVATE_KEY.startsWith(tmp)).toBe(true);
        expect(env.COSIGN_PASSWORD).toBeTruthy();
      } else {
        expect(env.COSIGN_PRIVATE_KEY, step).toBeUndefined();
      }
    }
  });
});
