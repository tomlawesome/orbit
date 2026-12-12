import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { CANONICAL_OIDC_SECRET_FILE_PATH } from "./config-contract";
import {
  ConfigureEngineRefusal,
  ConfigureMachinePromptAbortedError,
  ENVIRONMENT_EXAMPLE_NAME,
  ENVIRONMENT_FILE_NAME,
  MAXIMUM_SECRET_BYTES,
  OIDC_SECRET_RELATIVE_PATH,
  SECRETS_DIRECTORY_NAME,
  applyGuidedInit,
  applySetOidcSecret,
  collectMachineGuidedInit,
  collectMachineOidcSecret,
  ensureEnvironmentFile,
  ensureOidcSecretPlaceholder,
  ensureSecretFile,
  ensureSecretsDirectory,
  internal,
  persistOrbitImage,
  runConfigureApply,
  runConfigurePreflight,
  setDeploymentProfile,
  readScannerMode,
  setScannerMode,
  syncScannerOverlay,
  updateManagedKeys,
  type ConfigureMachinePromptDriver,
} from "./configure-engine";

// Ported from scripts/configure.sh's write flows (issue #294, completing the
// port begun for --check). Guarantee numbers below cite
// docs/installer-guarantees.md's `configure.sh` section (items 1-33).

/**
 * Single O_NOFOLLOW descriptor for a test assertion that needs both a
 * file's mode and its content — never a separate stat-then-readFile pair on
 * the same path (CodeQL js/file-system-race), mirroring src/lib/
 * restore-engine.ts's readFileNoFollow/regularFileSizeNoFollow discipline.
 */
function statAndReadNoFollow(path: string): { mode: number; content: string } {
  const descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(descriptor);
    return { mode: stat.mode & 0o777, content: readFileSync(descriptor, "utf8") };
  } finally {
    closeSync(descriptor);
  }
}

/** Older than the lock's staleness window, so the lock reads as abandoned. */
const TWENTY_MINUTES_MS = 20 * 60 * 1000;

const EXAMPLE_CONTENT = `ORBIT_CONFIG_SCHEMA_VERSION=1

APP_URL=https://orbit.example.com
ORBIT_AUTH_OIDC=false
OIDC_ISSUER=https://auth.example.com/application/o/orbit/
OIDC_CLIENT_ID=
OIDC_CLIENT_SECRET=
# OIDC_CLIENT_SECRET_FILE=/run/orbit-secrets/orbit-oidc-client-secret
OIDC_CALLBACK_URL=https://orbit.example.com/api/auth/callback

ORBIT_IMAGE=
# COMPOSE_PROJECT_NAME=orbit
SESSION_SECRET_FILE=.orbit-secrets/session-secret
DOCUMENT_KEK_FILE=.orbit-secrets/document-kek
POSTGRES_PASSWORD_FILE=.orbit-secrets/postgres-password
VAPID_PUBLIC_KEY=
VAPID_PRIVATE_KEY_FILE=

ORBIT_BIND_ADDRESS=0.0.0.0
ORBIT_PORT=3000
ORBIT_LOG_LEVEL=info
ORBIT_LOG_FORMAT=text
COMPOSE_PROFILES=
POSTGRES_DB=orbit
POSTGRES_USER=orbit

TIKA_URL=
OLLAMA_MODEL=
`;

let deployDir: string;

beforeEach(() => {
  deployDir = mkdtempSync(join(tmpdir(), "orbit-configure-engine-"));
  writeFileSync(join(deployDir, ENVIRONMENT_EXAMPLE_NAME), EXAMPLE_CONTENT);
});

afterEach(() => {
  rmSync(deployDir, { recursive: true, force: true });
});

function envPath(): string {
  return join(deployDir, ENVIRONMENT_FILE_NAME);
}

function readEnv(): string {
  return readFileSync(envPath(), "utf8");
}

describe("ensureEnvironmentFile", () => {
  it("guarantee #4: refuses when .env-orbit.example is missing", () => {
    rmSync(join(deployDir, ENVIRONMENT_EXAMPLE_NAME));
    expect(() => ensureEnvironmentFile(deployDir)).toThrow(ConfigureEngineRefusal);
  });

  it("guarantee #6: creates a fresh, mode-0600 file assembled atomically from the example", () => {
    const result = ensureEnvironmentFile(deployDir);
    expect(result.created).toBe(true);
    expect(result.message).toBe(`Created ${ENVIRONMENT_FILE_NAME} from ${ENVIRONMENT_EXAMPLE_NAME}.`);
    const stat = statSync(envPath());
    expect(stat.mode & 0o777).toBe(0o600);
    expect(readEnv()).toContain("ORBIT_CONFIG_SCHEMA_VERSION=1");
    expect(readEnv()).toContain("# OIDC_CLIENT_SECRET_FILE=" + CANONICAL_OIDC_SECRET_FILE_PATH);
  });

  it("guarantee #5: refuses a symlinked .env-orbit", () => {
    const targetFile = join(deployDir, "elsewhere");
    writeFileSync(targetFile, "APP_URL=https://x\n");
    symlinkSync(targetFile, envPath());
    expect(() => ensureEnvironmentFile(deployDir)).toThrow(ConfigureEngineRefusal);
  });

  it("guarantee #5: forces an existing regular file's permissions to 600", () => {
    writeFileSync(envPath(), "APP_URL=https://x\n", { mode: 0o644 });
    const result = ensureEnvironmentFile(deployDir);
    expect(result.created).toBe(false);
    expect(statSync(envPath()).mode & 0o777).toBe(0o600);
  });

  it("replaces a dangling symlink at .env-orbit (bash `-e` semantics: absent, not refused)", () => {
    symlinkSync(join(deployDir, "does-not-exist"), envPath());
    const result = ensureEnvironmentFile(deployDir);
    expect(result.created).toBe(true);
    expect(lstatSync(envPath()).isSymbolicLink()).toBe(false);
  });
});

describe("updateManagedKeys", () => {
  beforeEach(() => {
    ensureEnvironmentFile(deployDir);
  });

  it("guarantee #7: updates an existing active assignment in place", () => {
    writeFileSync(envPath(), "APP_URL=https://old.example.com\nOTHER=1\n", { mode: 0o600 });
    updateManagedKeys(deployDir, [["APP_URL", "https://new.example.com"]]);
    expect(readEnv()).toBe("APP_URL=https://new.example.com\nOTHER=1\n");
  });

  it("#1316 O1-S1: refuses an .env-orbit that is not valid UTF-8 and leaves its bytes unchanged", () => {
    const original = Buffer.concat([
      Buffer.from("APP_URL=https://old.example.com\nSMTP_PASSWORD=caf", "utf8"),
      Buffer.from([0xe9]),
      Buffer.from("-secret\n", "utf8"),
    ]);
    writeFileSync(envPath(), original, { mode: 0o600 });
    let refusal: unknown;
    try {
      updateManagedKeys(deployDir, [["APP_URL", "https://new.example.com"]]);
    } catch (error) {
      refusal = error;
    }
    expect(refusal).toBeInstanceOf(ConfigureEngineRefusal);
    expect((refusal as ConfigureEngineRefusal).code).toBe("environment-file-invalid");
    const after = readFileSync(envPath());
    expect(after.equals(original)).toBe(true);
    expect(after.includes(Buffer.from([0xef, 0xbf, 0xbd]))).toBe(false);
  });

  it("#1316 O1-S1: runConfigureApply on a cp1252 .env-orbit refuses with a message naming UTF-8, leaving the bytes unchanged", () => {
    const original = Buffer.concat([
      Buffer.from("APP_URL=https://old.example.com\nSMTP_PASSWORD=caf", "utf8"),
      Buffer.from([0xe9]),
      Buffer.from("-secret\n", "utf8"),
    ]);
    writeFileSync(envPath(), original, { mode: 0o600 });
    let refusal: unknown;
    try {
      runConfigureApply(deployDir, undefined);
    } catch (error) {
      refusal = error;
    }
    expect(refusal).toBeInstanceOf(ConfigureEngineRefusal);
    expect((refusal as ConfigureEngineRefusal).message).toMatch(/utf-?8/i);
    expect(readFileSync(envPath()).equals(original)).toBe(true);
  });

  it("guarantee #7: appends a key with no existing assignment, in call order", () => {
    writeFileSync(envPath(), "OTHER=1\n", { mode: 0o600 });
    updateManagedKeys(deployDir, [
      ["FIRST", "a"],
      ["SECOND", "b"],
    ]);
    expect(readEnv()).toBe("OTHER=1\nFIRST=a\nSECOND=b\n");
  });

  it("guarantee #7: collapses duplicate active assignments into one, at the first occurrence", () => {
    writeFileSync(envPath(), "ORBIT_IMAGE=old1\nOTHER=1\nORBIT_IMAGE=old2\n", { mode: 0o600 });
    updateManagedKeys(deployDir, [["ORBIT_IMAGE", "new"]]);
    expect(readEnv()).toBe("ORBIT_IMAGE=new\nOTHER=1\n");
  });

  it("guarantee #7: preserves unrelated comments and operator values byte-for-byte", () => {
    const original = "# a comment\nAPP_URL=https://old.example.com\n# another comment\nUNMANAGED=kept\n";
    writeFileSync(envPath(), original, { mode: 0o600 });
    updateManagedKeys(deployDir, [["APP_URL", "https://new.example.com"]]);
    expect(readEnv()).toBe("# a comment\nAPP_URL=https://new.example.com\n# another comment\nUNMANAGED=kept\n");
  });

  it("guarantee #7: preserves a file's lack of a final newline when nothing is appended", () => {
    writeFileSync(envPath(), "APP_URL=https://old.example.com", { mode: 0o600 });
    updateManagedKeys(deployDir, [["APP_URL", "https://new.example.com"]]);
    expect(readEnv()).toBe("APP_URL=https://new.example.com");
  });

  it("forces a trailing newline when a key must be appended, even onto a file with none", () => {
    writeFileSync(envPath(), "OTHER=1", { mode: 0o600 });
    updateManagedKeys(deployDir, [["APP_URL", "https://new.example.com"]]);
    expect(readEnv()).toBe("OTHER=1\nAPP_URL=https://new.example.com\n");
  });

  it("#1210: a CRLF file keeps CRLF on rewritten and appended lines, leaving untouched lines byte-identical", () => {
    writeFileSync(envPath(), "# note\r\nAPP_URL=https://old.example.com\r\nOTHER=1\r\n", { mode: 0o600 });
    updateManagedKeys(deployDir, [
      ["APP_URL", "https://new.example.com"],
      ["ORBIT_IMAGE", "img"],
    ]);
    const content = readEnv();
    expect(content).toBe("# note\r\nAPP_URL=https://new.example.com\r\nOTHER=1\r\nORBIT_IMAGE=img\r\n");
    expect(content.replace(/\r\n/g, "")).not.toContain("\n");
  });

  it("#1210: a CRLF file with no final newline gains no stray CR on a rewritten last line", () => {
    writeFileSync(envPath(), "OTHER=1\r\nAPP_URL=https://old.example.com", { mode: 0o600 });
    updateManagedKeys(deployDir, [["APP_URL", "https://new.example.com"]]);
    expect(readEnv()).toBe("OTHER=1\r\nAPP_URL=https://new.example.com");
  });

  it("#1210: an LF file stays all LF with no CR added", () => {
    writeFileSync(envPath(), "# note\nAPP_URL=https://old.example.com\nOTHER=1\n", { mode: 0o600 });
    updateManagedKeys(deployDir, [
      ["APP_URL", "https://new.example.com"],
      ["ORBIT_IMAGE", "img"],
    ]);
    const content = readEnv();
    expect(content).toBe("# note\nAPP_URL=https://new.example.com\nOTHER=1\nORBIT_IMAGE=img\n");
    expect(content).not.toContain("\r");
  });

  it("guarantee #8: relocates OIDC_CLIENT_SECRET_FILE to the commented placeholder position", () => {
    const original = [
      "OIDC_CLIENT_SECRET_FILE=/some/stale/path",
      "OIDC_ISSUER=https://auth.example.com/",
      "OIDC_CLIENT_ID=abc",
      "# OIDC_CLIENT_SECRET_FILE=/run/orbit-secrets/orbit-oidc-client-secret",
      "OIDC_CALLBACK_URL=https://x/api/auth/callback",
    ].join("\n") + "\n";
    writeFileSync(envPath(), original, { mode: 0o600 });
    updateManagedKeys(deployDir, [["OIDC_CLIENT_SECRET_FILE", CANONICAL_OIDC_SECRET_FILE_PATH]]);
    expect(readEnv()).toBe(
      [
        "OIDC_ISSUER=https://auth.example.com/",
        "OIDC_CLIENT_ID=abc",
        `OIDC_CLIENT_SECRET_FILE=${CANONICAL_OIDC_SECRET_FILE_PATH}`,
        "OIDC_CALLBACK_URL=https://x/api/auth/callback",
      ].join("\n") + "\n",
    );
  });

  it("guarantee #8: relocates OIDC_CLIENT_SECRET_FILE immediately after an active OIDC_CLIENT_SECRET= line when no commented selector exists", () => {
    const original = "OIDC_CLIENT_SECRET=\nOIDC_CALLBACK_URL=https://x/api/auth/callback\n";
    writeFileSync(envPath(), original, { mode: 0o600 });
    updateManagedKeys(deployDir, [["OIDC_CLIENT_SECRET_FILE", CANONICAL_OIDC_SECRET_FILE_PATH]]);
    expect(readEnv()).toBe(
      `OIDC_CLIENT_SECRET=\nOIDC_CLIENT_SECRET_FILE=${CANONICAL_OIDC_SECRET_FILE_PATH}\nOIDC_CALLBACK_URL=https://x/api/auth/callback\n`,
    );
  });

  it("guarantee #8: only one active OIDC_CLIENT_SECRET_FILE copy survives when both a stale active line and the commented selector exist", () => {
    const original = [
      "OIDC_CLIENT_SECRET_FILE=/stale",
      "# OIDC_CLIENT_SECRET_FILE=/run/orbit-secrets/orbit-oidc-client-secret",
    ].join("\n") + "\n";
    writeFileSync(envPath(), original, { mode: 0o600 });
    updateManagedKeys(deployDir, [["OIDC_CLIENT_SECRET_FILE", CANONICAL_OIDC_SECRET_FILE_PATH]]);
    const matches = readEnv().match(/OIDC_CLIENT_SECRET_FILE=/g) ?? [];
    expect(matches.length).toBe(1);
    expect(readEnv()).toBe(`OIDC_CLIENT_SECRET_FILE=${CANONICAL_OIDC_SECRET_FILE_PATH}\n`);
  });

  it("mode stays restricted to 600 after an atomic rewrite", () => {
    writeFileSync(envPath(), "APP_URL=https://old\n", { mode: 0o600 });
    updateManagedKeys(deployDir, [["APP_URL", "https://new"]]);
    expect(statSync(envPath()).mode & 0o777).toBe(0o600);
  });

  // O1-R8: reproduces the race by simulating another writer already
  // holding the lock, rather than actually racing two threads — the
  // deterministic way to test a mutual-exclusion guard.
  it("O1-R8: refuses when another writer already holds the deployment lock", () => {
    const lockPath = join(deployDir, ".orbit-engine.lock");
    writeFileSync(lockPath, "");
    try {
      expect(() => updateManagedKeys(deployDir, [["APP_URL", "https://blocked"]])).toThrow(ConfigureEngineRefusal);
      // Refused before ever touching .env-orbit.
      expect(readEnv()).not.toContain("https://blocked");
    } finally {
      rmSync(lockPath, { force: true });
    }
  });

  it("O1-R8: releases the lock after a successful call, so a later call succeeds", () => {
    updateManagedKeys(deployDir, [["APP_URL", "https://first"]]);
    expect(() => statSync(join(deployDir, ".orbit-engine.lock"))).toThrow();
    updateManagedKeys(deployDir, [["APP_URL", "https://second"]]);
    expect(readEnv()).toContain("https://second");
  });

  it("O1-R8: a stale lock (older than the staleness window) is taken over rather than blocking forever", () => {
    const lockPath = join(deployDir, ".orbit-engine.lock");
    writeFileSync(lockPath, "");
    const old = new Date(Date.now() - TWENTY_MINUTES_MS);
    utimesSync(lockPath, old, old);
    updateManagedKeys(deployDir, [["APP_URL", "https://after-stale-lock"]]);
    expect(readEnv()).toContain("https://after-stale-lock");
  });
});

describe("persistOrbitImage", () => {
  beforeEach(() => {
    ensureEnvironmentFile(deployDir);
  });

  it("guarantee #9: is a no-op when no image is given", () => {
    const before = readEnv();
    persistOrbitImage(deployDir, undefined);
    expect(readEnv()).toBe(before);
  });

  it("guarantee #9: refuses a mutable/unpinned image reference", () => {
    expect(() => persistOrbitImage(deployDir, "ghcr.io/tomlawesome/orbit:latest")).toThrow(ConfigureEngineRefusal);
  });

  it("guarantee #9: persists a digest-pinned image reference", () => {
    const digestImage = "ghcr.io/tomlawesome/orbit@sha256:" + "a".repeat(64);
    persistOrbitImage(deployDir, digestImage);
    expect(readEnv()).toContain(`ORBIT_IMAGE=${digestImage}`);
  });

  it("guarantee #9: persists an installer-local build tag", () => {
    persistOrbitImage(deployDir, "orbit-local:abcdef123456");
    expect(readEnv()).toContain("ORBIT_IMAGE=orbit-local:abcdef123456");
  });
});

describe("ensureSecretsDirectory", () => {
  it("guarantee #17: creates a fresh, mode-0700 directory", () => {
    ensureSecretsDirectory(deployDir);
    const stat = statSync(join(deployDir, SECRETS_DIRECTORY_NAME));
    expect(stat.isDirectory()).toBe(true);
    expect(stat.mode & 0o777).toBe(0o700);
  });

  it("guarantee #17: refuses a symlinked .orbit-secrets", () => {
    const realDir = join(deployDir, "elsewhere");
    mkdirSync(realDir);
    symlinkSync(realDir, join(deployDir, SECRETS_DIRECTORY_NAME));
    expect(() => ensureSecretsDirectory(deployDir)).toThrow(ConfigureEngineRefusal);
  });

  it("guarantee #17: refuses a non-directory .orbit-secrets", () => {
    writeFileSync(join(deployDir, SECRETS_DIRECTORY_NAME), "not a directory");
    expect(() => ensureSecretsDirectory(deployDir)).toThrow(ConfigureEngineRefusal);
  });

  it("guarantee #17: forces an existing directory's permissions to 700", () => {
    mkdirSync(join(deployDir, SECRETS_DIRECTORY_NAME), { mode: 0o755 });
    ensureSecretsDirectory(deployDir);
    expect(statSync(join(deployDir, SECRETS_DIRECTORY_NAME)).mode & 0o777).toBe(0o700);
  });
});

describe("ensureSecretFile", () => {
  beforeEach(() => {
    ensureSecretsDirectory(deployDir);
  });

  it("guarantee #16: generates a mode-0600 64-hex-character secret when absent", () => {
    const result = ensureSecretFile(deployDir, `${SECRETS_DIRECTORY_NAME}/session-secret`, true);
    expect(result.generated).toBe(true);
    const path = join(deployDir, SECRETS_DIRECTORY_NAME, "session-secret");
    const { mode, content } = statAndReadNoFollow(path);
    expect(mode).toBe(0o600);
    expect(content).toMatch(/^[0-9a-f]{64}\n$/);
  });

  it("guarantee #15: preserves an existing valid secret byte-for-byte", () => {
    const path = join(deployDir, SECRETS_DIRECTORY_NAME, "session-secret");
    const value = "b".repeat(64);
    writeFileSync(path, `${value}\n`, { mode: 0o600 });
    const result = ensureSecretFile(deployDir, `${SECRETS_DIRECTORY_NAME}/session-secret`, false);
    expect(result.generated).toBe(false);
    expect(readFileSync(path, "utf8")).toBe(`${value}\n`);
  });

  it("guarantee #15: rejects a malformed existing secret", () => {
    const path = join(deployDir, SECRETS_DIRECTORY_NAME, "session-secret");
    writeFileSync(path, "not-hex\n", { mode: 0o600 });
    expect(() => ensureSecretFile(deployDir, `${SECRETS_DIRECTORY_NAME}/session-secret`, false)).toThrow(ConfigureEngineRefusal);
  });

  it("guarantee #15: rejects a symlinked existing secret file", () => {
    const real = join(deployDir, "elsewhere-secret");
    writeFileSync(real, "b".repeat(64) + "\n");
    symlinkSync(real, join(deployDir, SECRETS_DIRECTORY_NAME, "session-secret"));
    expect(() => ensureSecretFile(deployDir, `${SECRETS_DIRECTORY_NAME}/session-secret`, false)).toThrow(ConfigureEngineRefusal);
  });

  // O1-S1/SS1-S2: the finding this reproduces — a missing DOCUMENT_KEK/
  // SESSION_SECRET file on an existing deployment used to be silently
  // treated exactly like a fresh install and regenerated, making every
  // encrypted document unreadable / every session invalid.
  it("O1-S1: refuses rather than regenerates a missing secret on an existing deployment (isFreshInstall=false)", () => {
    const path = `${SECRETS_DIRECTORY_NAME}/document-kek`;
    expect(() => ensureSecretFile(deployDir, path, false)).toThrow(ConfigureEngineRefusal);
    try {
      ensureSecretFile(deployDir, path, false);
    } catch (error) {
      expect((error as ConfigureEngineRefusal).code).toBe("secret-file-invalid");
      expect((error as Error).message).toContain(path);
    }
    expect(() => statSync(join(deployDir, SECRETS_DIRECTORY_NAME, "document-kek"))).toThrow();
  });

  it("O1-S1: a genuinely fresh install (isFreshInstall=true) still generates normally", () => {
    const result = ensureSecretFile(deployDir, `${SECRETS_DIRECTORY_NAME}/document-kek`, true);
    expect(result.generated).toBe(true);
  });

  it("O1-S1: a stat error that is not ENOENT is always a hard refusal, even on a fresh install", () => {
    // Removing the parent directory's execute bit makes statSync on the
    // child fail with EACCES rather than ENOENT — pathInfo's own blanket
    // catch used to treat this identically to "doesn't exist" and
    // generate a replacement secret regardless.
    const secretsDir = join(deployDir, SECRETS_DIRECTORY_NAME);
    chmodSync(secretsDir, 0o000);
    try {
      expect(() => ensureSecretFile(deployDir, `${SECRETS_DIRECTORY_NAME}/document-kek`, true)).toThrow(ConfigureEngineRefusal);
    } finally {
      chmodSync(secretsDir, 0o700);
    }
  });
});

describe("ensureOidcSecretPlaceholder", () => {
  beforeEach(() => {
    ensureEnvironmentFile(deployDir);
    ensureSecretsDirectory(deployDir);
  });

  it("guarantee #19: creates a zero-byte, mode-0600 placeholder when absent", () => {
    ensureOidcSecretPlaceholder(deployDir);
    const path = join(deployDir, OIDC_SECRET_RELATIVE_PATH);
    expect(statSync(path).size).toBe(0);
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  it("guarantee #18: does not create a placeholder when a direct OIDC_CLIENT_SECRET is already active alone", () => {
    updateManagedKeys(deployDir, [["OIDC_CLIENT_SECRET", "direct-value"]]);
    ensureOidcSecretPlaceholder(deployDir);
    expect(() => statSync(join(deployDir, OIDC_SECRET_RELATIVE_PATH))).toThrow();
  });

  it("guarantee #19: refuses a symlinked placeholder path", () => {
    const real = join(deployDir, "elsewhere");
    writeFileSync(real, "");
    symlinkSync(real, join(deployDir, OIDC_SECRET_RELATIVE_PATH));
    expect(() => ensureOidcSecretPlaceholder(deployDir)).toThrow(ConfigureEngineRefusal);
  });

  // O1-S5: the finding this reproduces — once OIDC_CLIENT_SECRET_FILE is
  // already configured, a missing secret file used to be silently replaced
  // by a fresh zero-byte placeholder, disabling OIDC sign-in while
  // `orbit configure` still reported success.
  it("O1-S5: refuses rather than writing an empty placeholder when OIDC_CLIENT_SECRET_FILE is already configured and the file is missing", () => {
    updateManagedKeys(deployDir, [["OIDC_CLIENT_SECRET_FILE", CANONICAL_OIDC_SECRET_FILE_PATH]]);
    expect(() => ensureOidcSecretPlaceholder(deployDir)).toThrow(ConfigureEngineRefusal);
    expect(() => statSync(join(deployDir, OIDC_SECRET_RELATIVE_PATH))).toThrow();
  });

  it("O1-S5: still preserves an already-present file when OIDC_CLIENT_SECRET_FILE is configured", () => {
    updateManagedKeys(deployDir, [["OIDC_CLIENT_SECRET_FILE", CANONICAL_OIDC_SECRET_FILE_PATH]]);
    const path = join(deployDir, OIDC_SECRET_RELATIVE_PATH);
    writeFileSync(path, "real-secret", { mode: 0o600 });
    ensureOidcSecretPlaceholder(deployDir);
    expect(readFileSync(path, "utf8")).toBe("real-secret");
  });
});

describe("applySetOidcSecret", () => {
  it("guarantee #20-23: writes the secret to the canonical file (mode 0600, no trailing newline) and points .env-orbit at it with an empty direct value", () => {
    ensureEnvironmentFile(deployDir);
    const message = applySetOidcSecret(deployDir, "super-secret-value");
    expect(message).toContain(OIDC_SECRET_RELATIVE_PATH);
    const path = join(deployDir, OIDC_SECRET_RELATIVE_PATH);
    expect(readFileSync(path, "utf8")).toBe("super-secret-value");
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readEnv()).toContain("OIDC_CLIENT_SECRET=\n");
    expect(readEnv()).toContain(`OIDC_CLIENT_SECRET_FILE=${CANONICAL_OIDC_SECRET_FILE_PATH}`);
  });

  it("guarantee #22: refuses an empty secret", () => {
    ensureEnvironmentFile(deployDir);
    expect(() => applySetOidcSecret(deployDir, "")).toThrow(ConfigureEngineRefusal);
  });

  it("refuses while another run holds the deploy lock, before writing any secret file", () => {
    ensureEnvironmentFile(deployDir);
    writeFileSync(join(deployDir, ".orbit-engine.lock"), "");
    expect(() => applySetOidcSecret(deployDir, "super-secret-value")).toThrow(ConfigureEngineRefusal);
    expect(existsSync(join(deployDir, OIDC_SECRET_RELATIVE_PATH))).toBe(false);
  });

  it("guarantee #22: refuses a secret exceeding the maximum byte size", () => {
    ensureEnvironmentFile(deployDir);
    expect(() => applySetOidcSecret(deployDir, "a".repeat(MAXIMUM_SECRET_BYTES + 1))).toThrow(ConfigureEngineRefusal);
  });

  it("guarantee #21: the secret value never appears in the thrown refusal's message for an oversized secret", () => {
    ensureEnvironmentFile(deployDir);
    const secret = "s".repeat(MAXIMUM_SECRET_BYTES + 1);
    try {
      applySetOidcSecret(deployDir, secret);
      expect.fail("expected a refusal");
    } catch (error) {
      expect((error as Error).message).not.toContain(secret);
    }
  });

  // O1-R10: the secret file and its .env-orbit pointer are two separate
  // atomic writes — anything that stops the second one (here, simulated by
  // pre-holding the O1-R8 deployment lock) must not leave a first-time
  // secret orphaned on disk with nothing pointing at it.
  describe("O1-R10: rolls back a first-time secret write when the .env-orbit pointer update fails", () => {
    it("removes the just-written secret file", () => {
      ensureEnvironmentFile(deployDir);
      const path = join(deployDir, OIDC_SECRET_RELATIVE_PATH);
      expect(() => statSync(path)).toThrow();

      const lockPath = join(deployDir, ".orbit-engine.lock");
      writeFileSync(lockPath, "");
      try {
        expect(() => applySetOidcSecret(deployDir, "a-brand-new-secret")).toThrow(ConfigureEngineRefusal);
      } finally {
        rmSync(lockPath, { force: true });
      }
      expect(() => statSync(path)).toThrow();
    });

    it("never removes a rotation's existing secret: a refused rotation leaves the file exactly as it was", () => {
      ensureEnvironmentFile(deployDir);
      ensureSecretsDirectory(deployDir);
      const path = join(deployDir, OIDC_SECRET_RELATIVE_PATH);
      writeFileSync(path, "the-previous-secret", { mode: 0o600 });

      const lockPath = join(deployDir, ".orbit-engine.lock");
      writeFileSync(lockPath, "");
      try {
        expect(() => applySetOidcSecret(deployDir, "a-rotated-secret")).toThrow(ConfigureEngineRefusal);
      } finally {
        rmSync(lockPath, { force: true });
      }
      // Still there, and untouched: the deploy lock is taken before the
      // secret is written, so a refusal happens before either write.
      expect(readFileSync(path, "utf8")).toBe("the-previous-secret");
    });
  });
});

describe("applyGuidedInit", () => {
  it("guarantee #14: writes nothing when APP_URL is invalid", () => {
    ensureEnvironmentFile(deployDir);
    const before = readEnv();
    expect(() =>
      applyGuidedInit(deployDir, { appUrl: "http://insecure.example", issuer: "https://auth.configure-engine-test.invalid/", clientId: "client" }),
    ).toThrow(ConfigureEngineRefusal);
    expect(readEnv()).toBe(before);
  });

  it("guarantee #13: derives OIDC_CALLBACK_URL from the normalized APP_URL", () => {
    ensureEnvironmentFile(deployDir);
    applyGuidedInit(deployDir, {
      appUrl: "https://Orbit.Example.NET/",
      issuer: "https://auth.configure-engine-test.invalid/application/o/orbit/",
      clientId: "my-client",
    });
    expect(readEnv()).toContain("APP_URL=https://orbit.example.net");
    expect(readEnv()).toContain("OIDC_CALLBACK_URL=https://orbit.example.net/api/auth/callback");
  });

  it("guarantee #11: rejects a loopback APP_URL", () => {
    ensureEnvironmentFile(deployDir);
    expect(() =>
      applyGuidedInit(deployDir, { appUrl: "https://127.0.0.1", issuer: "https://auth.configure-engine-test.invalid/", clientId: "c" }),
    ).toThrow(ConfigureEngineRefusal);
  });

  // O1-F3: guided configuration used to accept OIDC_ISSUER/OIDC_CLIENT_ID
  // values containing `$`, a backtick, or a leading quote — characters
  // .env-orbit's own reader (env-orbit-file.ts's parseEnvOrbitContent,
  // mirroring configuration.sh's validate_value) refuses as a syntax error.
  // That meant `orbit configure --init` could write a value the very next
  // `orbit configure` (its own preflight) or app start would then refuse.
  it.each([
    ["a $VAR-style value", "https://auth.example/$unsafe"],
    ["a backtick", "https://auth.example/`unsafe`"],
  ])("O1-F3: rejects an OIDC_ISSUER containing %s, instead of writing a value the reader then refuses", (_label, issuer) => {
    ensureEnvironmentFile(deployDir);
    const before = readEnv();
    expect(() => applyGuidedInit(deployDir, { appUrl: "https://orbit.example.com", issuer, clientId: "client" })).toThrow(
      ConfigureEngineRefusal,
    );
    expect(readEnv()).toBe(before);
  });

  it("O1-F3: rejects an OIDC_CLIENT_ID containing a leading quote", () => {
    ensureEnvironmentFile(deployDir);
    const before = readEnv();
    expect(() =>
      applyGuidedInit(deployDir, {
        appUrl: "https://orbit.example.com",
        issuer: "https://auth.configure-engine-test.invalid/",
        clientId: "'quoted",
      }),
    ).toThrow(ConfigureEngineRefusal);
    expect(readEnv()).toBe(before);
  });

  it("O1-F3: demonstrates the round-trip the fix closes — a value the old validators accepted is exactly what parseEnvOrbitContent refuses", async () => {
    const { parseEnvOrbitContent } = await import("./env-orbit-file");
    const content = 'OIDC_CLIENT_ID=has$dollar\nORBIT_CONFIG_SCHEMA_VERSION=1\n';
    const parsed = parseEnvOrbitContent(content);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.code).toBe("configuration_syntax");
  });
});

describe("setDeploymentProfile", () => {
  beforeEach(() => {
    ensureEnvironmentFile(deployDir);
  });

  it("guarantee #10: standard accepts no model", () => {
    setDeploymentProfile(deployDir, "standard", undefined);
    expect(readEnv()).toContain("COMPOSE_PROFILES=\n");
  });

  it("guarantee #10: standard rejects a given model", () => {
    expect(() => setDeploymentProfile(deployDir, "standard", "some-model")).toThrow(ConfigureEngineRefusal);
  });

  it("guarantee #10: processing sets the profile and Tika URL, no model", () => {
    setDeploymentProfile(deployDir, "processing", undefined);
    expect(readEnv()).toContain("COMPOSE_PROFILES=processing\n");
    expect(readEnv()).toContain("TIKA_URL=http://orbit-tika:9998\n");
  });

  it("guarantee #10: ai requires a valid model", () => {
    expect(() => setDeploymentProfile(deployDir, "ai", undefined)).toThrow(ConfigureEngineRefusal);
    expect(() => setDeploymentProfile(deployDir, "ai", "bad model with spaces")).toThrow(ConfigureEngineRefusal);
    setDeploymentProfile(deployDir, "ai", "llama3:8b");
    expect(readEnv()).toContain("COMPOSE_PROFILES=ai\n");
    expect(readEnv()).toContain("OLLAMA_MODEL=llama3:8b\n");
  });

  it("guarantee #10: full combines both profiles and requires a model", () => {
    setDeploymentProfile(deployDir, "full", "llama3:8b");
    expect(readEnv()).toContain("COMPOSE_PROFILES=processing,ai\n");
    expect(readEnv()).toContain("TIKA_URL=http://orbit-tika:9998\n");
  });

  it("rejects an unknown preset", () => {
    expect(() => setDeploymentProfile(deployDir, "bogus", undefined)).toThrow(ConfigureEngineRefusal);
  });
});

// #1170: ClamAV is optional, on by default. DOCUMENT_SCAN_MODE is the one
// source of truth; the docker-compose.scanner-off.yml entry in COMPOSE_FILE is
// derived from it by the engine on every run.
describe("scanner mode and the scanner-off overlay (#1170)", () => {
  const OVERLAY = "docker-compose.scanner-off.yml";
  const value = (key: string): string | undefined => {
    const match = new RegExp(`^${key}=(.*)$`, "mu").exec(readEnv());
    return match ? match[1] : undefined;
  };
  const composeFiles = (separator = ":"): string[] => (value("COMPOSE_FILE") ?? "").split(separator).filter(Boolean);
  const withEnv = (...lines: string[]) => writeFileSync(envPath(), `${EXAMPLE_CONTENT}${lines.join("\n")}\n`, { mode: 0o600 });

  beforeEach(() => {
    ensureEnvironmentFile(deployDir);
  });

  it("off sets DOCUMENT_SCAN_MODE=disabled and lists the overlay after the base file", () => {
    setScannerMode(deployDir, "off");
    expect(value("DOCUMENT_SCAN_MODE")).toBe("disabled");
    expect(composeFiles()).toEqual(["docker-compose.yml", OVERLAY]);
  });

  it("on sets the mode to required and leaves the overlay out", () => {
    setScannerMode(deployDir, "off");
    setScannerMode(deployDir, "on");
    expect(value("DOCUMENT_SCAN_MODE")).toBe("required");
    expect(readEnv()).not.toContain(OVERLAY);
  });

  // #1170 review: values are read the way Compose's env-file parser reads them.
  it.each([
    ['"disabled"'],
    ["'disabled'"],
    [" disabled"],
    ["disabled   "],
    ['"disabled"  # chosen by hand'],
    ["disabled # chosen by hand"],
  ])("reads DOCUMENT_SCAN_MODE=%s as disabled: the overlay is added, the mode line is left as written", (raw) => {
    writeFileSync(envPath(), `${readEnv()}DOCUMENT_SCAN_MODE=${raw}\n`, { mode: 0o600 });
    expect(readScannerMode(deployDir)).toBe("off");
    syncScannerOverlay(deployDir);
    expect(composeFiles()).toEqual(["docker-compose.yml", OVERLAY]);
    expect(readEnv()).toContain(`DOCUMENT_SCAN_MODE=${raw}\n`);
  });

  it.each([['"disabled"'], ["'disabled'"]])("off over DOCUMENT_SCAN_MODE=%s writes nothing more", (raw) => {
    writeFileSync(envPath(), `${readEnv()}DOCUMENT_SCAN_MODE=${raw}\nCOMPOSE_FILE=docker-compose.yml:${OVERLAY}\n`, { mode: 0o600 });
    const before = readEnv();
    setScannerMode(deployDir, "off");
    expect(readEnv()).toBe(before);
  });

  it("treats ./docker-compose.scanner-off.yml as the overlay: on removes it, off does not add a second", () => {
    writeFileSync(envPath(), `${readEnv()}DOCUMENT_SCAN_MODE=disabled\nCOMPOSE_FILE=docker-compose.yml:./${OVERLAY}\n`, { mode: 0o600 });
    const before = readEnv();
    setScannerMode(deployDir, "off");
    expect(readEnv()).toBe(before);
    setScannerMode(deployDir, "on");
    expect(readEnv()).not.toContain(OVERLAY);
  });

  it("on writes nothing when the mode is unset, since unset already means required", () => {
    writeFileSync(envPath(), readEnv().replace(/^DOCUMENT_SCAN_MODE=.*\n/gmu, ""), { mode: 0o600 });
    const before = readEnv();
    expect(value("DOCUMENT_SCAN_MODE")).toBeUndefined();
    setScannerMode(deployDir, "on");
    expect(readEnv()).toBe(before);
  });

  it("on, off, on round-trips, and repeating either direction leaves the file byte-identical", () => {
    setScannerMode(deployDir, "off");
    const off = readEnv();
    setScannerMode(deployDir, "off");
    expect(readEnv()).toBe(off);
    setScannerMode(deployDir, "on");
    const on = readEnv();
    setScannerMode(deployDir, "on");
    expect(readEnv()).toBe(on);
    setScannerMode(deployDir, "off");
    expect(readEnv()).toBe(off);
    expect(readEnv().split(OVERLAY)).toHaveLength(2);
  });

  it("refuses a value that is neither on nor off, writing nothing", () => {
    const before = readEnv();
    expect(() => setScannerMode(deployDir, "maybe" as never)).toThrow(ConfigureEngineRefusal);
    expect(readEnv()).toBe(before);
  });

  it("keeps a mail overlay in place, after it for off and untouched for on", () => {
    withEnv("COMPOSE_FILE=docker-compose.yml:docker-compose.mail.yml");
    setScannerMode(deployDir, "off");
    expect(composeFiles()).toEqual(["docker-compose.yml", "docker-compose.mail.yml", OVERLAY]);
    setScannerMode(deployDir, "on");
    expect(composeFiles()).toEqual(["docker-compose.yml", "docker-compose.mail.yml"]);
  });

  it("honours COMPOSE_PATH_SEPARATOR when joining the overlay", () => {
    withEnv("COMPOSE_PATH_SEPARATOR=;", "COMPOSE_FILE=docker-compose.yml;docker-compose.mail.yml");
    setScannerMode(deployDir, "off");
    expect(composeFiles(";")).toEqual(["docker-compose.yml", "docker-compose.mail.yml", OVERLAY]);
    expect(value("COMPOSE_FILE")).not.toContain(":");
  });

  it("lists the overlay once even when it is already named", () => {
    withEnv("COMPOSE_FILE=docker-compose.yml:" + OVERLAY);
    setScannerMode(deployDir, "off");
    expect(composeFiles()).toEqual(["docker-compose.yml", OVERLAY]);
  });

  describe("syncScannerOverlay", () => {
    it("disabled with no overlay adds it", () => {
      withEnv("DOCUMENT_SCAN_MODE=disabled");
      syncScannerOverlay(deployDir);
      expect(composeFiles()).toEqual(["docker-compose.yml", OVERLAY]);
    });

    it("mismatch resolves toward scanning: required with the overlay listed removes it", () => {
      withEnv("DOCUMENT_SCAN_MODE=required", "COMPOSE_FILE=docker-compose.yml:docker-compose.mail.yml:" + OVERLAY);
      syncScannerOverlay(deployDir);
      expect(composeFiles()).toEqual(["docker-compose.yml", "docker-compose.mail.yml"]);
      expect(value("DOCUMENT_SCAN_MODE")).toBe("required");
    });

    it("mode unset with the overlay listed also removes it", () => {
      withEnv("COMPOSE_FILE=docker-compose.yml:" + OVERLAY);
      syncScannerOverlay(deployDir);
      expect(readEnv()).not.toContain(OVERLAY);
    });

    it("an existing file with no mode and no overlay is left byte-identical (upgrade safety)", () => {
      withEnv("COMPOSE_PROJECT_NAME=household", "COMPOSE_FILE=docker-compose.yml:docker-compose.mail.yml");
      const before = readEnv();
      syncScannerOverlay(deployDir);
      expect(readEnv()).toBe(before);
      expect(readEnv()).not.toContain("DOCUMENT_SCAN_MODE=disabled");
    });

    it("running twice changes nothing the second time", () => {
      withEnv("DOCUMENT_SCAN_MODE=disabled");
      syncScannerOverlay(deployDir);
      const once = readEnv();
      syncScannerOverlay(deployDir);
      expect(readEnv()).toBe(once);
    });
  });
});

describe("runConfigurePreflight", () => {
  it("guarantee #2: succeeds when .env-orbit does not exist yet", () => {
    expect(runConfigurePreflight(deployDir)).toEqual({ ok: true });
  });

  it("guarantee #2: fails closed on a syntactically invalid .env-orbit", () => {
    writeFileSync(envPath(), "not a valid line\n", { mode: 0o600 });
    expect(runConfigurePreflight(deployDir)).toEqual({ ok: false, code: "preflight-failed" });
  });

  it("guarantee #2: reports configuration-migration-required for a schema-less but otherwise valid file", () => {
    writeFileSync(envPath(), "APP_URL=https://orbit.example.com\n", { mode: 0o600 });
    expect(runConfigurePreflight(deployDir)).toEqual({ ok: false, code: "configuration-migration-required" });
  });

  it("guarantee #2 / configuration.sh #3: fails closed on a loosely-permissioned .env-orbit", () => {
    writeFileSync(envPath(), "ORBIT_CONFIG_SCHEMA_VERSION=1\nAPP_URL=https://orbit.example.com\n", { mode: 0o644 });
    expect(runConfigurePreflight(deployDir)).toEqual({ ok: false, code: "preflight-failed" });
  });

  it("P-36: names the unknown key when preflight fails on it", () => {
    writeFileSync(envPath(), "ORBIT_CONFIG_SCHEMA_VERSION=1\nAPP_URL=https://orbit.example.com\nORBIT_NOT_A_REAL_KEY_XYZ=1\n", { mode: 0o600 });
    const outcome = runConfigurePreflight(deployDir);
    expect(outcome.ok).toBe(false);
    expect(JSON.stringify(outcome)).toContain("ORBIT_NOT_A_REAL_KEY_XYZ");
  });

  it("succeeds for a fully current schema-versioned file", () => {
    writeFileSync(envPath(), "ORBIT_CONFIG_SCHEMA_VERSION=1\nAPP_URL=https://orbit.example.com\n", { mode: 0o600 });
    expect(runConfigurePreflight(deployDir)).toEqual({ ok: true });
  });
});

function lstatOrNull(path: string): ReturnType<typeof lstatSync> | null {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
}

describe("runConfigureApply (bare flow, minus ensure_vapid_keys)", () => {
  it("guarantee #33: is idempotent — a second run preserves already-generated secrets", () => {
    const first = runConfigureApply(deployDir, "orbit-local:abcdef123456");
    expect(first.messages.some((m) => m.includes("Created"))).toBe(true);
    const sessionSecretPath = join(deployDir, SECRETS_DIRECTORY_NAME, "session-secret");
    const generated = readFileSync(sessionSecretPath, "utf8");

    const second = runConfigureApply(deployDir, "orbit-local:abcdef123456");
    expect(second.messages.some((m) => m.includes("Created"))).toBe(false);
    expect(second.messages.some((m) => m.includes("Generated"))).toBe(false);
    expect(readFileSync(sessionSecretPath, "utf8")).toBe(generated);
  });

  it("an existing deployment keeps its pinned image unless the installer's trust marker says otherwise (configure.sh's persist_orbit_image rule)", () => {
    runConfigureApply(deployDir, "orbit-local:abcdef123456");
    expect(readEnv()).toMatch(/^ORBIT_IMAGE=orbit-local:abcdef123456$/mu);

    // A stale value left in the shell, through the container engine: ignored, and said so.
    const ignored = runConfigureApply(deployDir, "orbit-local:0000000aaaaa");
    expect(readEnv()).toMatch(/^ORBIT_IMAGE=orbit-local:abcdef123456$/mu);
    expect(ignored.messages.some((m) => m.includes("ignoring the environment's ORBIT_IMAGE value"))).toBe(true);

    // The installer, which checked the image itself, says so and the pin moves.
    runConfigureApply(deployDir, "orbit-local:111111bbbbbb", { trustOrbitImage: true });
    expect(readEnv()).toMatch(/^ORBIT_IMAGE=orbit-local:111111bbbbbb$/mu);
  });

  it("ends with the VAPID step (#1210 D7, guarantees #24-26): a key pair on the first run, kept on the next", () => {
    const first = runConfigureApply(deployDir, "orbit-local:abcdef123456");
    expect(first.messages.at(-1)).toBe("Generated VAPID push keys.");
    const keyPath = join(deployDir, SECRETS_DIRECTORY_NAME, "vapid-private-key");
    const key = readFileSync(keyPath, "utf8");
    expect(statSync(keyPath).mode & 0o777).toBe(0o600);
    expect(readEnv()).toMatch(/^VAPID_PUBLIC_KEY=[A-Za-z0-9_-]{87}$/m);
    expect(readEnv()).toContain("VAPID_PRIVATE_KEY_FILE=/run/orbit-secrets/orbit-vapid-private-key\n");
    const second = runConfigureApply(deployDir, undefined);
    expect(second.messages).not.toContain("Generated VAPID push keys.");
    expect(readFileSync(keyPath, "utf8")).toBe(key);
  });

  it("fails closed with configuration-migration-required when preflight finds a schema-less file", () => {
    ensureEnvironmentFile(deployDir);
    writeFileSync(envPath(), "APP_URL=https://orbit.example.com\n", { mode: 0o600 });
    expect(() => runConfigureApply(deployDir, undefined)).toThrow(ConfigureEngineRefusal);
  });

  // #1403 D3: ORBIT_SECRETS_DIR is no longer a setting at all, so a file that
  // still carries it fails preflight as an unknown key, before anything is
  // generated.
  it("refuses a .env-orbit that still sets ORBIT_SECRETS_DIR, and creates no ./.orbit-secrets", () => {
    writeFileSync(
      envPath(),
      "ORBIT_CONFIG_SCHEMA_VERSION=1\nAPP_URL=https://orbit.example.com\nORBIT_SECRETS_DIR=/srv/orbit-secrets\n",
      { mode: 0o600 },
    );
    expect(() => runConfigureApply(deployDir, undefined)).toThrow(ConfigureEngineRefusal);
    expect(lstatOrNull(join(deployDir, SECRETS_DIRECTORY_NAME))).toBeNull();
  });

  // Audit Low Config PR-22: a first configure killed after writing one secret
  // looks like an existing deployment; the advice must say it was interrupted.
  it("PR-22: a lone leftover secret from a killed first configure is called an interrupted run, not a lost backup", () => {
    mkdirSync(join(deployDir, SECRETS_DIRECTORY_NAME), { mode: 0o700 });
    writeFileSync(join(deployDir, SECRETS_DIRECTORY_NAME, "session-secret"), `${"a".repeat(64)}\n`, { mode: 0o600 });
    let message = "";
    try {
      runConfigureApply(deployDir, "orbit-local:abcdef123456");
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).not.toBe("");
    expect(message).toMatch(/interrupt/i);
  });

  // O1-S1/SS1-S2 end-to-end: on an existing deployment (recognized by a
  // generated secret already being present from the first run), a lost
  // DOCUMENT_KEK must never be silently regenerated by the next bare
  // `orbit configure`.
  it("O1-S1: refuses rather than regenerating a document KEK lost from an existing deployment", () => {
    runConfigureApply(deployDir, "orbit-local:abcdef123456");
    const documentKekPath = join(deployDir, SECRETS_DIRECTORY_NAME, "document-kek");
    const originalKek = readFileSync(documentKekPath, "utf8");
    rmSync(documentKekPath);

    expect(() => runConfigureApply(deployDir, "orbit-local:abcdef123456")).toThrow(ConfigureEngineRefusal);
    expect(() => statSync(documentKekPath)).toThrow();
    expect(originalKek).toMatch(/^[0-9a-f]{64}\n$/);
  });

  // #1316 (release audit): an upgraded deployment is recognised by its
  // migrated .env-orbit (ORBIT_CONFIG_APPLIED_VERSION recorded), not only by
  // an already generated secret. If .orbit-secrets is lost or empty, bare
  // configure must refuse rather than mint a new session secret, database
  // password and document KEK over live data.
  describe("#1316: a migrated deployment whose .orbit-secrets is missing or empty", () => {
    // A valid migrated file: applied version, matching digest, and an image
    // pinned to that digest (provenance is all-or-nothing).
    const digest = `sha256:${"a".repeat(64)}`;
    function writeMigratedEnv(): void {
      writeFileSync(
        envPath(),
        `${EXAMPLE_CONTENT.replace("ORBIT_IMAGE=\n", `ORBIT_IMAGE=registry.example.invalid/orbit@${digest}\n`)}ORBIT_CONFIG_APPLIED_VERSION=v0.3.0\nORBIT_CONFIG_APPLIED_DIGEST=${digest}\n`,
        { mode: 0o600 },
      );
      expect(runConfigurePreflight(deployDir)).toEqual({ ok: true });
    }

    function expectSecretRefusalAndNothingGenerated(): void {
      let thrown: unknown;
      try {
        runConfigureApply(deployDir, undefined);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(ConfigureEngineRefusal);
      const message = (thrown as ConfigureEngineRefusal).message;
      expect(message).toContain("missing on an existing Orbit deployment");
      expect(message).toContain("session-secret");
      expect(message).not.toContain("Generated .orbit-secrets/");

      for (const name of ["session-secret", "postgres-password", "document-kek"]) {
        expect(existsSync(join(deployDir, SECRETS_DIRECTORY_NAME, name))).toBe(false);
      }
    }

    it("refuses and generates nothing when .orbit-secrets does not exist", () => {
      writeMigratedEnv();
      expect(existsSync(join(deployDir, SECRETS_DIRECTORY_NAME))).toBe(false);
      expectSecretRefusalAndNothingGenerated();
    });

    it("refuses and generates nothing when .orbit-secrets exists but is empty", () => {
      writeMigratedEnv();
      mkdirSync(join(deployDir, SECRETS_DIRECTORY_NAME), { mode: 0o700 });
      expectSecretRefusalAndNothingGenerated();
    });

    // The migration that runs just before configure can itself write the
    // applied stamp on a first install, so the stamp alone no longer proves
    // an earlier install finished. The caller says whether the stamp was
    // absent before this run's migration; that statement makes a stamped,
    // secret-less deployment a fresh install. The option name
    // `stampAbsentBeforeMigration` is the test author's reading of the
    // specification's wording.
    it("a stamped .env-orbit with no generated secrets is a fresh install when the caller says the stamp was absent before this run's migration", () => {
      writeMigratedEnv();
      const result = runConfigureApply(deployDir, undefined, {
        stampAbsentBeforeMigration: true,
      } as Parameters<typeof runConfigureApply>[2]);
      for (const name of ["session-secret", "postgres-password", "document-kek"]) {
        expect(readFileSync(join(deployDir, SECRETS_DIRECTORY_NAME, name), "utf8")).toMatch(/^[0-9a-f]{64}\n$/);
        expect(result.messages).toContain(`Generated ${SECRETS_DIRECTORY_NAME}/${name}.`);
      }
    });

    it("the same stamped, secret-less .env-orbit without that statement still refuses (O1-S1 kept)", () => {
      writeMigratedEnv();
      expectSecretRefusalAndNothingGenerated();
    });

    it("an explicit statement that the stamp was NOT absent before the migration still refuses", () => {
      writeMigratedEnv();
      expect(() =>
        runConfigureApply(deployDir, undefined, { stampAbsentBeforeMigration: false } as Parameters<typeof runConfigureApply>[2]),
      ).toThrow(ConfigureEngineRefusal);
      expect(existsSync(join(deployDir, SECRETS_DIRECTORY_NAME, "document-kek"))).toBe(false);
    });
  });

  // #1151 RANGE-F1: install.sh runs `configure.sh --init` (which writes
  // .env-orbit) and then a bare configure in a second process. .env-orbit
  // existing is not a sign of an existing deployment; only an already
  // generated secret is, so this first bare run must generate all three.
  it("RANGE-F1: generates all three secrets on the install shape (guided init wrote .env-orbit first)", () => {
    ensureEnvironmentFile(deployDir);
    applyGuidedInit(deployDir, {
      appUrl: "https://orbit.configure-engine-test.invalid",
      issuer: "https://auth.configure-engine-test.invalid/application/o/orbit/",
      clientId: "install-shape-client",
    });

    const result = runConfigureApply(deployDir, "orbit-local:abcdef123456");

    for (const name of ["session-secret", "postgres-password", "document-kek"]) {
      expect(readFileSync(join(deployDir, SECRETS_DIRECTORY_NAME, name), "utf8")).toMatch(/^[0-9a-f]{64}\n$/);
      expect(result.messages).toContain(`Generated ${SECRETS_DIRECTORY_NAME}/${name}.`);
    }
  });

  // #1151 RANGE-R5: two concurrent first-time `orbit configure` runs used to
  // both see every generated secret missing and each write their own,
  // whichever finished last silently overwriting the other's file. Taking
  // the deploy lock around the generation loop makes a second, concurrent
  // run refuse instead of racing — simulated, as the O1-R8 tests above do,
  // by pre-holding the lock rather than actually racing two threads.
  it("RANGE-R5: refuses while another run holds the deploy lock, before generating any secret", () => {
    const lockPath = join(deployDir, ".orbit-engine.lock");
    writeFileSync(lockPath, "");
    try {
      expect(() => runConfigureApply(deployDir, "orbit-local:abcdef123456")).toThrow(ConfigureEngineRefusal);
    } finally {
      rmSync(lockPath, { force: true });
    }
    expect(() => statSync(join(deployDir, SECRETS_DIRECTORY_NAME, "session-secret"))).toThrow();
    expect(() => statSync(join(deployDir, SECRETS_DIRECTORY_NAME, "postgres-password"))).toThrow();
    expect(() => statSync(join(deployDir, SECRETS_DIRECTORY_NAME, "document-kek"))).toThrow();
  });
});

describe("machine prompts (v0) — configure.sh field vocabulary", () => {
  function scriptedDriver(answers: string[]): { driver: ConfigureMachinePromptDriver; lines: string[] } {
    const lines: string[] = [];
    const queue = [...answers];
    return {
      lines,
      driver: {
        write: (line) => lines.push(line),
        readLine: () => queue.shift(),
      },
    };
  }

  it("accepts a fully valid guided-init transcript on the first attempt", () => {
    const { driver, lines } = scriptedDriver(["https://orbit.configure-engine-test.invalid", "https://auth.configure-engine-test.invalid/", "my-client"]);
    const result = collectMachineGuidedInit(driver);
    expect(result).toEqual({ appUrl: "https://orbit.configure-engine-test.invalid", issuer: "https://auth.configure-engine-test.invalid/", clientId: "my-client" });
    expect(lines).toEqual([
      "prompt field=APP_URL kind=url required=true attempt=1",
      "prompt-accept field=APP_URL",
      "prompt field=OIDC_ISSUER kind=url required=true attempt=1",
      "prompt-accept field=OIDC_ISSUER",
      "prompt field=OIDC_CLIENT_ID kind=text required=true attempt=1",
      "prompt-accept field=OIDC_CLIENT_ID",
    ]);
  });

  it("rejects, retries, and classifies a loopback APP_URL as forbidden-host before accepting a valid answer", () => {
    const { driver, lines } = scriptedDriver(["https://127.0.0.1", "https://orbit.configure-engine-test.invalid", "https://auth.configure-engine-test.invalid/", "id"]);
    collectMachineGuidedInit(driver);
    expect(lines).toContain("prompt-reject field=APP_URL reason=forbidden-host");
    expect(lines).toContain("prompt field=APP_URL kind=url required=true attempt=2");
  });

  it("aborts after a third rejection, without a fourth prompt", () => {
    const { driver, lines } = scriptedDriver(["not-https", "still-not-https", "nope"]);
    expect(() => collectMachineGuidedInit(driver)).toThrow(ConfigureMachinePromptAbortedError);
    const promptLines = lines.filter((l) => l.startsWith("prompt field="));
    expect(promptLines).toHaveLength(3);
    expect(lines.at(-1)).toBe("prompt-abort field=APP_URL");
  });

  it("aborts on end-of-input without a fourth prompt", () => {
    const { driver, lines } = scriptedDriver([]);
    expect(() => collectMachineGuidedInit(driver)).toThrow(ConfigureMachinePromptAbortedError);
    expect(lines).toEqual(["prompt field=APP_URL kind=url required=true attempt=1", "prompt-abort field=APP_URL"]);
  });

  it("never echoes the OIDC_CLIENT_SECRET answer in any protocol line", () => {
    const secret = "top-secret-value";
    const { driver, lines } = scriptedDriver([secret]);
    const result = collectMachineOidcSecret(driver);
    expect(result).toBe(secret);
    for (const line of lines) {
      expect(line).not.toContain(secret);
    }
  });

  it("classifies an empty OIDC_CLIENT_SECRET answer as empty, and an oversized one as too-large", () => {
    const { driver: driver1, lines: lines1 } = scriptedDriver(["", "x".repeat(MAXIMUM_SECRET_BYTES + 1), "ok"]);
    collectMachineOidcSecret(driver1);
    expect(lines1).toContain("prompt-reject field=OIDC_CLIENT_SECRET reason=empty");
    expect(lines1).toContain(`prompt-reject field=OIDC_CLIENT_SECRET reason=too-large`);
  });
});

describe("internal", () => {
  it("exampleActiveValue requires exactly one active assignment", () => {
    expect(internal.exampleActiveValue("KEY=value\n", "KEY")).toBe("value");
    expect(internal.exampleActiveValue("# KEY=value\n", "KEY")).toBeUndefined();
    expect(internal.exampleActiveValue("KEY=a\nKEY=b\n", "KEY")).toBeUndefined();
  });

  it("isValidLocalModel bounds length and characters", () => {
    expect(internal.isValidLocalModel("llama3:8b")).toBe(true);
    expect(internal.isValidLocalModel("")).toBe(false);
    expect(internal.isValidLocalModel("a".repeat(129))).toBe(false);
    expect(internal.isValidLocalModel("has spaces")).toBe(false);
  });
});

// Confirms generateHexSecret is a real CSPRNG call (node:crypto.randomBytes),
// not a fixture — vi.spyOn used by the parity test file relies on this being
// the one and only source of secret material in this module.
describe("secret generation determinism seam", () => {
  it("produces different secrets across two calls without mocking", () => {
    ensureSecretsDirectory(deployDir);
    const a = ensureSecretFile(deployDir, `${SECRETS_DIRECTORY_NAME}/one`, true);
    const b = ensureSecretFile(deployDir, `${SECRETS_DIRECTORY_NAME}/two`, true);
    expect(a.generated && b.generated).toBe(true);
    const valueA = readFileSync(join(deployDir, SECRETS_DIRECTORY_NAME, "one"), "utf8");
    const valueB = readFileSync(join(deployDir, SECRETS_DIRECTORY_NAME, "two"), "utf8");
    expect(valueA).not.toBe(valueB);
  });
});
