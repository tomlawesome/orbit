import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

import { writeEngineDockerShim } from "./engine-docker-shim.mjs";
import { FIXTURE_IMAGE, dockerShimScript } from "./repair-docker-shim.mjs";
import { PROCESS_TEST_TIMEOUT_MS, failOnProcessDeadline, processGuard } from "./process-budget.mjs";

// Issue #2015: repair.sh --check must not flag a missing OIDC client secret
// on a local-accounts install (ORBIT_AUTH_OIDC absent, empty or false).
// Same fake-deployment pattern as repair.test.mjs: a copied checkout in a
// temp dir, a fake `docker` ahead of the real one on PATH.

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS });

const scriptsDir = dirname(fileURLToPath(import.meta.url));
const repairScriptSource = readFileSync(join(scriptsDir, "repair.sh"), "utf8");

const scratchDirs = [];
afterEach(() => {
  while (scratchDirs.length > 0) rmSync(scratchDirs.pop(), { recursive: true, force: true });
});

function scratchDir(prefix = "orbit-repair-2015-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  scratchDirs.push(dir);
  return dir;
}

// A healthy deployment: .env-orbit with the given extra lines (e.g. the
// ORBIT_AUTH_OIDC setting), and .orbit-secrets holding every secret except
// oidc-client-secret, which each test adds (or not) itself.
function makeLocalFixture(authLines = []) {
  const targetDir = scratchDir();
  mkdirSync(join(targetDir, "scripts"));
  writeFileSync(join(targetDir, "scripts", "repair.sh"), repairScriptSource);
  chmodSync(join(targetDir, "scripts", "repair.sh"), 0o755);
  writeFileSync(join(targetDir, "docker-compose.yml"), "services:\n  orbit-app:\n    image: busybox\n");
  writeFileSync(
    join(targetDir, ".env-orbit"),
    [
      "APP_URL=https://orbit.repair-test.internal",
      `ORBIT_IMAGE=${FIXTURE_IMAGE}`,
      "ORBIT_CONFIG_APPLIED_VERSION=v0.3.0",
      `ORBIT_CONFIG_APPLIED_DIGEST=sha256:${"d".repeat(64)}`,
      "COMPOSE_PROJECT_NAME=repairtest",
      ...authLines,
      "",
    ].join("\n"),
  );
  chmodSync(join(targetDir, ".env-orbit"), 0o600);
  mkdirSync(join(targetDir, ".orbit-secrets"), { mode: 0o700 });
  for (const name of ["session-secret", "postgres-password", "document-kek"]) {
    writeFileSync(join(targetDir, ".orbit-secrets", name), "a".repeat(64) + "\n");
    chmodSync(join(targetDir, ".orbit-secrets", name), 0o600);
  }
  // #2053: the push-notification key is a required secret file (43 base64url characters).
  writeFileSync(join(targetDir, ".orbit-secrets", "vapid-private-key"), "A".repeat(43), { mode: 0o600 });
  chmodSync(join(targetDir, ".orbit-secrets", "vapid-private-key"), 0o600);
  return targetDir;
}

function oidcSecretPath(targetDir) {
  return join(targetDir, ".orbit-secrets", "oidc-client-secret");
}

function writeOidcSecret(targetDir, content, fileMode = 0o600) {
  writeFileSync(oidcSecretPath(targetDir), content);
  chmodSync(oidcSecretPath(targetDir), fileMode);
}

function runCheck(targetDir) {
  const binDir = scratchDir("orbit-repair-2015-bin-");
  const engineDir = scratchDir("orbit-repair-2015-engine-");
  const engineDockerPath = writeEngineDockerShim(engineDir);
  writeFileSync(join(binDir, "docker"), dockerShimScript({ engineDockerPath }));
  chmodSync(join(binDir, "docker"), 0o755);
  return failOnProcessDeadline(
    spawnSync("bash", [join(targetDir, "scripts", "repair.sh"), "--check"], {
      cwd: targetDir,
      encoding: "utf8",
      env: { HOME: process.env.HOME ?? tmpdir(), PATH: `${binDir}:${process.env.PATH}` },
      ...processGuard(),
    }),
    { label: "runCheck" },
  );
}

function expectClean(result) {
  const out = result.stderr + result.stdout;
  expect(result.stdout, out).not.toContain("target=oidc-client-secret");
  expect(result.stdout, out).toMatch(/^diagnosis result=healthy\b/m);
  expect(result.status, out).toBe(0);
}

// #2015 ruling (note 79990): with single sign-on off and no file, the finding is
// secret-placeholder-missing (warn, exit 3), never secret-missing, and --check
// writes nothing.
function expectPlaceholderMissing(targetDir) {
  const result = runCheck(targetDir);
  const out = result.stderr + result.stdout;
  expect(result.stdout, out).toContain("finding class=secret-placeholder-missing target=oidc-client-secret severity=warn");
  expect(result.stdout, out).not.toContain("class=secret-missing target=oidc-client-secret");
  expect(result.stdout, out).toMatch(/^diagnosis result=attention\b/m);
  expect(result.status, out).toBe(3);
  expect(existsSync(oidcSecretPath(targetDir)), out).toBe(false);
}

describe("repair.sh --check: OIDC client secret on a local-accounts install (#2015)", () => {
  it("1. ORBIT_AUTH_OIDC absent and no oidc-client-secret file: secret-placeholder-missing, exit 3", () => {
    const targetDir = makeLocalFixture();
    expectPlaceholderMissing(targetDir);
  });

  it("2a. ORBIT_AUTH_OIDC= (empty) and no oidc-client-secret file: secret-placeholder-missing, exit 3", () => {
    const targetDir = makeLocalFixture(["ORBIT_AUTH_OIDC="]);
    expectPlaceholderMissing(targetDir);
  });

  it("2b. ORBIT_AUTH_OIDC=false and no oidc-client-secret file: secret-placeholder-missing, exit 3", () => {
    const targetDir = makeLocalFixture(["ORBIT_AUTH_OIDC=false"]);
    expectPlaceholderMissing(targetDir);
  });

  it("3. ORBIT_AUTH_OIDC=false and an empty oidc-client-secret: no finding for it", () => {
    const targetDir = makeLocalFixture(["ORBIT_AUTH_OIDC=false"]);
    writeOidcSecret(targetDir, "");
    expectClean(runCheck(targetDir));
  });

  it("4a. ORBIT_AUTH_OIDC=false and a mode-644 oidc-client-secret: still secret-permissions", () => {
    const targetDir = makeLocalFixture(["ORBIT_AUTH_OIDC=false"]);
    writeOidcSecret(targetDir, "b".repeat(64) + "\n", 0o644);
    const result = runCheck(targetDir);
    const out = result.stderr + result.stdout;
    expect(result.stdout, out).toContain("finding class=secret-permissions target=oidc-client-secret severity=fail");
    expect(result.status, out).toBe(4);
  });

  it("4b. ORBIT_AUTH_OIDC=false and a symlinked oidc-client-secret: still secret-permissions", () => {
    const targetDir = makeLocalFixture(["ORBIT_AUTH_OIDC=false"]);
    const realFile = join(targetDir, "real-oidc-client-secret");
    writeFileSync(realFile, "b".repeat(64));
    chmodSync(realFile, 0o600);
    symlinkSync(realFile, oidcSecretPath(targetDir));
    const result = runCheck(targetDir);
    const out = result.stderr + result.stdout;
    expect(result.stdout, out).toContain("finding class=secret-permissions target=oidc-client-secret severity=fail");
    expect(result.status, out).toBe(4);
  });

  it("5. ORBIT_AUTH_OIDC=true and no oidc-client-secret file: secret-missing, exit 3", () => {
    const targetDir = makeLocalFixture(["ORBIT_AUTH_OIDC=true"]);
    const result = runCheck(targetDir);
    const out = result.stderr + result.stdout;
    expect(result.stdout, out).toContain("finding class=secret-missing target=oidc-client-secret severity=warn");
    expect(result.stdout, out).toMatch(/^diagnosis result=attention\b/m);
    expect(result.status, out).toBe(3);
  });

  it("6. ORBIT_AUTH_OIDC=yes (not a valid value) and no file: still secret-missing (fail closed)", () => {
    const targetDir = makeLocalFixture(["ORBIT_AUTH_OIDC=yes"]);
    const result = runCheck(targetDir);
    const out = result.stderr + result.stdout;
    expect(result.stdout, out).toContain("finding class=secret-missing target=oidc-client-secret severity=warn");
    expect(result.status, out).toBe(3);
  });

  it("7. ORBIT_AUTH_OIDC absent and session-secret missing: still secret-missing for session-secret", () => {
    const targetDir = makeLocalFixture();
    rmSync(join(targetDir, ".orbit-secrets", "session-secret"));
    const result = runCheck(targetDir);
    const out = result.stderr + result.stdout;
    expect(result.stdout, out).toContain("finding class=secret-missing target=session-secret severity=warn");
    expect(result.status, out).toBe(3);
  });
});
