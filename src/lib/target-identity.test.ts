import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  ComposeProjectNameRefusal,
  TargetValidationRefusal,
  deriveComposeProjectName,
  isPreprovisionedInput,
  readEnvironmentValue,
  validateTarget,
} from "./target-identity";

// Ported from scripts/install.sh's is_preprovisioned_input, validate_target
// and derive_compose_project_name (docs/installer-guarantees.md, Part 1 /
// install.sh, guarantees #6, #7, #12 — cited by number in test names below).
// See docs/adr-notes/295-install-port-plan.md for the slice this belongs to
// and byte-for-byte parity coverage against the real script.

let targetDir: string;

beforeEach(() => {
  targetDir = mkdtempSync(join(tmpdir(), "orbit-target-identity-"));
});

afterEach(() => {
  rmSync(targetDir, { recursive: true, force: true });
});

function seedPreprovisioned(): void {
  writeFileSync(join(targetDir, ".env-orbit"), "APP_URL=https://example.invalid\n", { mode: 0o600 });
  const secretsDir = join(targetDir, ".orbit-secrets");
  mkdirSync(secretsDir, { mode: 0o700 });
  writeFileSync(join(secretsDir, "oidc-client-secret"), "s3cr3t", { mode: 0o600 });
}

describe("isPreprovisionedInput (guarantee #6)", () => {
  it("accepts the exact contract: 600 env file, 700 secrets dir, only non-empty 600 files, nothing else", () => {
    seedPreprovisioned();
    expect(isPreprovisionedInput(targetDir)).toBe(true);
  });

  it("accepts multiple secret files as long as every one is non-empty, regular and 600", () => {
    seedPreprovisioned();
    writeFileSync(join(targetDir, ".orbit-secrets", "postgres-password"), "hunter2", { mode: 0o600 });
    expect(isPreprovisionedInput(targetDir)).toBe(true);
  });

  it("refuses a symlinked secret file inside .orbit-secrets, even to a valid file elsewhere", () => {
    seedPreprovisioned();
    const elsewhere = mkdtempSync(join(tmpdir(), "orbit-target-identity-elsewhere-"));
    try {
      writeFileSync(join(elsewhere, "real-secret"), "s3cr3t", { mode: 0o600 });
      rmSync(join(targetDir, ".orbit-secrets", "oidc-client-secret"));
      symlinkSync(join(elsewhere, "real-secret"), join(targetDir, ".orbit-secrets", "oidc-client-secret"));
      expect(isPreprovisionedInput(targetDir)).toBe(false);
    } finally {
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  it("refuses when .env-orbit is missing", () => {
    const secretsDir = join(targetDir, ".orbit-secrets");
    mkdirSync(secretsDir, { mode: 0o700 });
    writeFileSync(join(secretsDir, "oidc-client-secret"), "s3cr3t", { mode: 0o600 });
    expect(isPreprovisionedInput(targetDir)).toBe(false);
  });

  it("refuses a symlinked .env-orbit", () => {
    seedPreprovisioned();
    rmSync(join(targetDir, ".env-orbit"));
    writeFileSync(join(targetDir, "real-env"), "APP_URL=https://example.invalid\n", { mode: 0o600 });
    symlinkSync(join(targetDir, "real-env"), join(targetDir, ".env-orbit"));
    expect(isPreprovisionedInput(targetDir)).toBe(false);
  });

  it("refuses a loosely permissioned .env-orbit", () => {
    seedPreprovisioned();
    // writeFileSync's mode option only applies when a file is *created*; the
    // file already exists from seedPreprovisioned, so chmod it explicitly.
    chmodSync(join(targetDir, ".env-orbit"), 0o644);
    expect(isPreprovisionedInput(targetDir)).toBe(false);
  });

  it("refuses when .orbit-secrets is mode 755, not 700", () => {
    writeFileSync(join(targetDir, ".env-orbit"), "APP_URL=https://example.invalid\n", { mode: 0o600 });
    const secretsDir = join(targetDir, ".orbit-secrets");
    mkdirSync(secretsDir, { mode: 0o755 });
    writeFileSync(join(secretsDir, "oidc-client-secret"), "s3cr3t", { mode: 0o600 });
    expect(isPreprovisionedInput(targetDir)).toBe(false);
  });

  it("refuses when an extraneous entry exists in the target directory", () => {
    seedPreprovisioned();
    writeFileSync(join(targetDir, "docker-compose.yml"), "services: {}\n");
    expect(isPreprovisionedInput(targetDir)).toBe(false);
  });

  it("refuses when a secret file is empty", () => {
    seedPreprovisioned();
    writeFileSync(join(targetDir, ".orbit-secrets", "postgres-password"), "", { mode: 0o600 });
    expect(isPreprovisionedInput(targetDir)).toBe(false);
  });

  it("refuses when a secret file is loosely permissioned", () => {
    seedPreprovisioned();
    writeFileSync(join(targetDir, ".orbit-secrets", "postgres-password"), "hunter2", { mode: 0o640 });
    expect(isPreprovisionedInput(targetDir)).toBe(false);
  });

  it("refuses when a secret \"file\" is actually a directory", () => {
    seedPreprovisioned();
    mkdirSync(join(targetDir, ".orbit-secrets", "nested"), { mode: 0o700 });
    expect(isPreprovisionedInput(targetDir)).toBe(false);
  });

  it("refuses when the oidc-client-secret file is missing (SSO on)", () => {
    writeFileSync(join(targetDir, ".env-orbit"), "APP_URL=https://example.invalid\nORBIT_AUTH_OIDC=true\n", { mode: 0o600 });
    const secretsDir = join(targetDir, ".orbit-secrets");
    mkdirSync(secretsDir, { mode: 0o700 });
    writeFileSync(join(secretsDir, "postgres-password"), "hunter2", { mode: 0o600 });
    expect(isPreprovisionedInput(targetDir)).toBe(false);
  });

  it("refuses when the oidc-client-secret file is empty (SSO on)", () => {
    seedPreprovisioned();
    writeFileSync(join(targetDir, ".env-orbit"), "APP_URL=https://example.invalid\nORBIT_AUTH_OIDC=true\n", { mode: 0o600 });
    writeFileSync(join(targetDir, ".orbit-secrets", "oidc-client-secret"), "", { mode: 0o600 });
    expect(isPreprovisionedInput(targetDir)).toBe(false);
  });
});

describe("prepared directory for local accounts needs no OIDC secret (#1451, guarantees #6 and #24)", () => {
  const envPath = (): string => join(targetDir, ".env-orbit");
  const secretsPath = (): string => join(targetDir, ".orbit-secrets");

  function writeEnv(lines: string[], mode = 0o600): void {
    writeFileSync(envPath(), `${lines.join("\n")}\n`, { mode });
    chmodSync(envPath(), mode);
  }

  function makeSecretsDir(mode = 0o700): void {
    mkdirSync(secretsPath(), { mode });
    chmodSync(secretsPath(), mode);
  }

  function writeSecret(name: string, content: string, mode = 0o600): void {
    writeFileSync(join(secretsPath(), name), content, { mode });
    chmodSync(join(secretsPath(), name), mode);
  }

  const localModes: Array<[string, string[]]> = [
    ["ORBIT_AUTH_OIDC=false", ["APP_URL=https://example.invalid", "ORBIT_AUTH_OIDC=false"]],
    ["ORBIT_AUTH_OIDC absent", ["APP_URL=https://example.invalid"]],
    ["ORBIT_AUTH_OIDC=true commented out", ["APP_URL=https://example.invalid", "# ORBIT_AUTH_OIDC=true"]],
  ];

  describe.each(localModes)("local accounts: %s", (_label, lines) => {
    it("accepts .env-orbit (600) as the only entry in the directory", () => {
      writeEnv(lines);
      expect(isPreprovisionedInput(targetDir)).toBe(true);
    });

    it("accepts .env-orbit plus .orbit-secrets (700) holding valid files but no oidc-client-secret", () => {
      writeEnv(lines);
      makeSecretsDir();
      writeSecret("postgres-password", "hunter2");
      expect(isPreprovisionedInput(targetDir)).toBe(true);
    });

    it("still accepts a valid oidc-client-secret when one is present", () => {
      writeEnv(lines);
      makeSecretsDir();
      writeSecret("oidc-client-secret", "s3cr3t");
      expect(isPreprovisionedInput(targetDir)).toBe(true);
    });

    it("refuses a lone .env-orbit with mode 644", () => {
      writeEnv(lines, 0o644);
      expect(isPreprovisionedInput(targetDir)).toBe(false);
    });

    it("refuses a lone .env-orbit that is a symlink, even to a valid file elsewhere", () => {
      // The real file lives outside the target, so .env-orbit is the only
      // entry: only the symlink check can refuse this.
      const elsewhere = mkdtempSync(join(tmpdir(), "orbit-target-identity-elsewhere-"));
      try {
        writeFileSync(join(elsewhere, "real-env"), `${lines.join("\n")}\n`, { mode: 0o600 });
        symlinkSync(join(elsewhere, "real-env"), envPath());
        expect(isPreprovisionedInput(targetDir)).toBe(false);
      } finally {
        rmSync(elsewhere, { recursive: true, force: true });
      }
    });

    it("refuses an extra file beside a lone .env-orbit", () => {
      writeEnv(lines);
      writeFileSync(join(targetDir, "docker-compose.yml"), "services: {}\n");
      expect(isPreprovisionedInput(targetDir)).toBe(false);
    });

    it("refuses an extra file beside .env-orbit and .orbit-secrets", () => {
      writeEnv(lines);
      makeSecretsDir();
      writeSecret("postgres-password", "hunter2");
      writeFileSync(join(targetDir, "docker-compose.yml"), "services: {}\n");
      expect(isPreprovisionedInput(targetDir)).toBe(false);
    });

    it("refuses .orbit-secrets with mode 755", () => {
      writeEnv(lines);
      makeSecretsDir(0o755);
      writeSecret("postgres-password", "hunter2");
      expect(isPreprovisionedInput(targetDir)).toBe(false);
    });

    it("refuses an empty file inside .orbit-secrets", () => {
      writeEnv(lines);
      makeSecretsDir();
      writeSecret("postgres-password", "");
      expect(isPreprovisionedInput(targetDir)).toBe(false);
    });

    it("refuses a mode-644 file inside .orbit-secrets", () => {
      writeEnv(lines);
      makeSecretsDir();
      writeSecret("postgres-password", "hunter2", 0o644);
      expect(isPreprovisionedInput(targetDir)).toBe(false);
    });

    it("refuses a symlinked file inside .orbit-secrets", () => {
      writeEnv(lines);
      makeSecretsDir();
      const elsewhere = mkdtempSync(join(tmpdir(), "orbit-target-identity-elsewhere-"));
      try {
        writeFileSync(join(elsewhere, "real-secret"), "hunter2", { mode: 0o600 });
        symlinkSync(join(elsewhere, "real-secret"), join(secretsPath(), "postgres-password"));
        expect(isPreprovisionedInput(targetDir)).toBe(false);
      } finally {
        rmSync(elsewhere, { recursive: true, force: true });
      }
    });

    it("refuses a subdirectory inside .orbit-secrets", () => {
      writeEnv(lines);
      makeSecretsDir();
      mkdirSync(join(secretsPath(), "nested"), { mode: 0o700 });
      expect(isPreprovisionedInput(targetDir)).toBe(false);
    });

    it("refuses an empty or loosely permissioned oidc-client-secret that is present", () => {
      writeEnv(lines);
      makeSecretsDir();
      writeSecret("oidc-client-secret", "");
      expect(isPreprovisionedInput(targetDir)).toBe(false);
      writeSecret("oidc-client-secret", "s3cr3t", 0o644);
      expect(isPreprovisionedInput(targetDir)).toBe(false);
    });
  });

  describe("SSO on (ORBIT_AUTH_OIDC=true)", () => {
    const sso = ["APP_URL=https://example.invalid", "ORBIT_AUTH_OIDC=true"];

    it("accepts .env-orbit plus .orbit-secrets holding a valid oidc-client-secret", () => {
      writeEnv(sso);
      makeSecretsDir();
      writeSecret("oidc-client-secret", "s3cr3t");
      expect(isPreprovisionedInput(targetDir)).toBe(true);
    });

    it("refuses a lone .env-orbit with no .orbit-secrets", () => {
      writeEnv(sso);
      expect(isPreprovisionedInput(targetDir)).toBe(false);
    });

    it("refuses when .orbit-secrets has no oidc-client-secret", () => {
      writeEnv(sso);
      makeSecretsDir();
      writeSecret("postgres-password", "hunter2");
      expect(isPreprovisionedInput(targetDir)).toBe(false);
    });

    it("refuses an empty oidc-client-secret", () => {
      writeEnv(sso);
      makeSecretsDir();
      writeSecret("oidc-client-secret", "");
      expect(isPreprovisionedInput(targetDir)).toBe(false);
    });

    it("refuses a mode-644 .env-orbit even with a valid oidc-client-secret", () => {
      writeEnv(sso, 0o644);
      makeSecretsDir();
      writeSecret("oidc-client-secret", "s3cr3t");
      expect(isPreprovisionedInput(targetDir)).toBe(false);
    });

    it("finds the setting among other lines, wherever it sits", () => {
      writeEnv(["# generated", "APP_URL=https://example.invalid", "ORBIT_AUTH_OIDC=true", "OTHER=1"]);
      expect(isPreprovisionedInput(targetDir)).toBe(false);
    });
  });

  describe("only the exact value true means SSO on", () => {
    it.each(["TRUE", "True", "1", "yes", "tru", "truee"])("treats ORBIT_AUTH_OIDC=%s as local accounts", (value) => {
      writeEnv(["APP_URL=https://example.invalid", `ORBIT_AUTH_OIDC=${value}`]);
      expect(isPreprovisionedInput(targetDir)).toBe(true);
    });

    it("does not mistake a longer key ending in ORBIT_AUTH_OIDC for the setting", () => {
      writeEnv(["APP_URL=https://example.invalid", "NOT_ORBIT_AUTH_OIDC=true"]);
      expect(isPreprovisionedInput(targetDir)).toBe(true);
    });
  });

  describe("validateTarget", () => {
    it("treats a local-accounts lone .env-orbit as a pre-provisioned bootstrap (target_was_empty=true)", () => {
      writeEnv(["APP_URL=https://example.invalid", "ORBIT_AUTH_OIDC=false"]);
      expect(validateTarget(targetDir)).toEqual({ targetWasEmpty: true });
    });

    it("treats a lone .env-orbit with the key absent as a pre-provisioned bootstrap", () => {
      writeEnv(["APP_URL=https://example.invalid"]);
      expect(validateTarget(targetDir)).toEqual({ targetWasEmpty: true });
    });

    it("still refuses an SSO lone .env-orbit as not a recognisable bootstrap", () => {
      writeEnv(["APP_URL=https://example.invalid", "ORBIT_AUTH_OIDC=true"]);
      expect(() => validateTarget(targetDir)).toThrow(TargetValidationRefusal);
    });

    it("still refuses a local-accounts lone .env-orbit with mode 644", () => {
      writeEnv(["APP_URL=https://example.invalid", "ORBIT_AUTH_OIDC=false"], 0o644);
      expect(() => validateTarget(targetDir)).toThrow(TargetValidationRefusal);
    });
  });
});

describe("validateTarget (guarantee #7)", () => {
  it("treats a genuinely empty target as target_was_empty", () => {
    expect(validateTarget(targetDir)).toEqual({ targetWasEmpty: true });
  });

  it("recognizes an existing deployment: regular .env-orbit + docker-compose.yml + real .orbit-secrets", () => {
    writeFileSync(join(targetDir, ".env-orbit"), "APP_URL=https://example.invalid\n", { mode: 0o600 });
    writeFileSync(join(targetDir, "docker-compose.yml"), "services: {}\n");
    mkdirSync(join(targetDir, ".orbit-secrets"), { mode: 0o700 });
    expect(validateTarget(targetDir)).toEqual({ targetWasEmpty: false });
  });

  it("recognizes safe pre-provisioned input as target_was_empty=true even though the directory is not empty", () => {
    seedPreprovisioned();
    expect(validateTarget(targetDir)).toEqual({ targetWasEmpty: true });
  });

  it("refuses an arbitrary non-empty directory that is neither shape", () => {
    writeFileSync(join(targetDir, "README.md"), "hello\n");
    expect(() => validateTarget(targetDir)).toThrow(TargetValidationRefusal);
  });

  it("refuses when docker-compose.yml is a symlink, even with the other two files correct", () => {
    writeFileSync(join(targetDir, ".env-orbit"), "APP_URL=https://example.invalid\n", { mode: 0o600 });
    writeFileSync(join(targetDir, "real-compose.yml"), "services: {}\n");
    symlinkSync(join(targetDir, "real-compose.yml"), join(targetDir, "docker-compose.yml"));
    mkdirSync(join(targetDir, ".orbit-secrets"), { mode: 0o700 });
    expect(() => validateTarget(targetDir)).toThrow(TargetValidationRefusal);
  });

  it("names a leftover staging directory from an interrupted attempt instead of the generic refusal, and never removes it (#383, now the engine's)", () => {
    mkdirSync(join(targetDir, ".orbit-install-staging.AbC123"), { mode: 0o700 });
    expect(() => validateTarget(targetDir)).toThrow(
      "A previous install attempt was interrupted and left .orbit-install-staging.AbC123 behind in this directory. Review its contents, then remove it (safe once you have confirmed no install is still in progress) and retry.",
    );
    expect(lstatSync(join(targetDir, ".orbit-install-staging.AbC123")).isDirectory()).toBe(true);
  });

  it("names the engine's leftover deploy lock with the staging it was left beside on a pre-provisioned target (#1212)", () => {
    seedPreprovisioned();
    mkdirSync(join(targetDir, ".orbit-install-staging.AbC123"), { mode: 0o700 });
    writeFileSync(join(targetDir, ".orbit-engine.lock"), "1:owner\n", { mode: 0o600 });
    expect(() => validateTarget(targetDir)).toThrow(
      "A previous install attempt was interrupted and left .orbit-engine.lock .orbit-install-staging.AbC123 behind in this directory. Review its contents, then remove them (safe once you have confirmed no install is still in progress) and retry.",
    );
    expect(lstatSync(join(targetDir, ".orbit-engine.lock")).isFile()).toBe(true);
  });

  it("A-R1: names a leftover .orbit-engine.lock.stale-<pid> instead of the generic refusal", () => {
    writeFileSync(join(targetDir, ".orbit-engine.lock.stale-4242"), "1:owner\n", { mode: 0o600 });
    expect(() => validateTarget(targetDir)).toThrow(/left \.orbit-engine\.lock\.stale-4242 behind/);
  });

  it("A-S1: reports both a staging leftover and a non-folder orbit-install-backups", () => {
    mkdirSync(join(targetDir, ".orbit-install-staging.AbC123"), { mode: 0o700 });
    writeFileSync(join(targetDir, "orbit-install-backups"), "");
    let message = "";
    try {
      validateTarget(targetDir);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain(".orbit-install-staging.AbC123");
    expect(message).toContain("orbit-install-backups");
  });

  function seedRecognisedDeployment(): void {
    writeFileSync(join(targetDir, ".env-orbit"), "APP_URL=https://example.invalid\n", { mode: 0o600 });
    writeFileSync(join(targetDir, "docker-compose.yml"), "services: {}\n");
    mkdirSync(join(targetDir, ".orbit-secrets"), { mode: 0o700 });
  }

  function stagingEntries(): string[] {
    return readdirSync(targetDir).filter((entry) => entry.startsWith(".orbit-install-staging."));
  }

  it("refuses a recognised deployment that has a leftover staging directory, naming it and telling the operator to repair or remove it (#1316)", () => {
    seedRecognisedDeployment();
    mkdirSync(join(targetDir, ".orbit-install-staging.abc123"), { mode: 0o700 });

    let caught: unknown;
    try {
      validateTarget(targetDir);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(TargetValidationRefusal);
    const message = (caught as Error).message;
    expect(message).toContain(".orbit-install-staging.abc123");
    expect(message).toMatch(/repair/i);
    expect(message).toMatch(/remove/i);
    expect(message).toMatch(/committed/i);
    // The refusal must not clear or add staging directories itself.
    expect(stagingEntries()).toEqual([".orbit-install-staging.abc123"]);
    expect(lstatSync(join(targetDir, ".orbit-install-staging.abc123")).isDirectory()).toBe(true);
  });

  it("still accepts a recognised deployment with only the engine's lone deploy lock beside it (the lock has its own stale handling) (#1316)", () => {
    seedRecognisedDeployment();
    writeFileSync(join(targetDir, ".orbit-engine.lock"), "1:owner\n", { mode: 0o600 });
    expect(validateTarget(targetDir)).toEqual({ targetWasEmpty: false });
    expect(stagingEntries()).toEqual([]);
  });

  it("refuses when .orbit-secrets is a symlink, even with the other two files correct", () => {
    writeFileSync(join(targetDir, ".env-orbit"), "APP_URL=https://example.invalid\n", { mode: 0o600 });
    writeFileSync(join(targetDir, "docker-compose.yml"), "services: {}\n");
    mkdirSync(join(targetDir, "real-secrets"), { mode: 0o700 });
    symlinkSync(join(targetDir, "real-secrets"), join(targetDir, ".orbit-secrets"));
    expect(() => validateTarget(targetDir)).toThrow(TargetValidationRefusal);
  });
});

describe("readEnvironmentValue (install.sh's own line-scanner, used by derive_compose_project_name)", () => {
  it("returns undefined when .env-orbit does not exist", () => {
    expect(readEnvironmentValue(targetDir, "COMPOSE_PROJECT_NAME")).toBeUndefined();
  });

  it("returns undefined when the key is not assigned", () => {
    writeFileSync(join(targetDir, ".env-orbit"), "APP_URL=https://example.invalid\n");
    expect(readEnvironmentValue(targetDir, "COMPOSE_PROJECT_NAME")).toBeUndefined();
  });

  it("returns the last assignment when a key is duplicated, exactly like the bash while-read loop", () => {
    writeFileSync(join(targetDir, ".env-orbit"), "COMPOSE_PROJECT_NAME=first\nCOMPOSE_PROJECT_NAME=second\n");
    expect(readEnvironmentValue(targetDir, "COMPOSE_PROJECT_NAME")).toBe("second");
  });
});

describe("deriveComposeProjectName (guarantee #12)", () => {
  it("derives a sanitized name from the fallback basename when nothing else is configured", () => {
    const result = deriveComposeProjectName(targetDir, undefined, "My Orbit Deployment!");
    expect(result).toEqual({ composeProjectName: "my-orbit-deployment-", explicit: false, provisional: true });
  });

  it("strips leading dashes and underscores produced by sanitizing the fallback basename", () => {
    const result = deriveComposeProjectName(targetDir, undefined, "--_Orbit");
    expect(result.composeProjectName).toBe("orbit");
  });

  it("refuses when the sanitized fallback basename is empty or still invalid", () => {
    expect(() => deriveComposeProjectName(targetDir, undefined, "---___")).toThrow(ComposeProjectNameRefusal);
  });

  it("uses the configured .env-orbit value when present and valid", () => {
    writeFileSync(join(targetDir, ".env-orbit"), "COMPOSE_PROJECT_NAME=configured-project\n", { mode: 0o600 });
    const result = deriveComposeProjectName(targetDir, undefined, "fallback");
    expect(result).toEqual({ composeProjectName: "configured-project", explicit: true, provisional: false });
  });

  it("refuses an invalid configured .env-orbit project name", () => {
    writeFileSync(join(targetDir, ".env-orbit"), "COMPOSE_PROJECT_NAME=Not_Valid!\n", { mode: 0o600 });
    expect(() => deriveComposeProjectName(targetDir, undefined, "fallback")).toThrow(ComposeProjectNameRefusal);
  });

  it("ignores a configured value in a symlinked .env-orbit (only a real, regular file is trusted)", () => {
    writeFileSync(join(targetDir, "real-env"), "COMPOSE_PROJECT_NAME=configured-project\n");
    symlinkSync(join(targetDir, "real-env"), join(targetDir, ".env-orbit"));
    const result = deriveComposeProjectName(targetDir, undefined, "fallback-name");
    expect(result).toEqual({ composeProjectName: "fallback-name", explicit: false, provisional: true });
  });

  it("prefers an explicit requested name over the fallback when no file is configured", () => {
    const result = deriveComposeProjectName(targetDir, "requested-project", "fallback");
    expect(result).toEqual({ composeProjectName: "requested-project", explicit: true, provisional: false });
  });

  it("refuses an invalid requested project name", () => {
    expect(() => deriveComposeProjectName(targetDir, "Not_Valid!", "fallback")).toThrow(ComposeProjectNameRefusal);
  });

  it("accepts a requested name that matches the already-configured file value", () => {
    writeFileSync(join(targetDir, ".env-orbit"), "COMPOSE_PROJECT_NAME=same-project\n", { mode: 0o600 });
    const result = deriveComposeProjectName(targetDir, "same-project", "fallback");
    expect(result).toEqual({ composeProjectName: "same-project", explicit: true, provisional: false });
  });

  it("refuses when the requested name conflicts with the configured file value", () => {
    writeFileSync(join(targetDir, ".env-orbit"), "COMPOSE_PROJECT_NAME=configured-project\n", { mode: 0o600 });
    expect(() => deriveComposeProjectName(targetDir, "other-project", "fallback")).toThrow(ComposeProjectNameRefusal);
  });

  it("treats an empty requested name the same as unset (bash's -n test)", () => {
    writeFileSync(join(targetDir, ".env-orbit"), "COMPOSE_PROJECT_NAME=configured-project\n", { mode: 0o600 });
    const result = deriveComposeProjectName(targetDir, "", "fallback");
    expect(result).toEqual({ composeProjectName: "configured-project", explicit: true, provisional: false });
  });

  // #999/#1043: docker-compose.yml:1 declares `name: orbit` and nothing read
  // it, so a fresh install into ~/apps/household named the Compose project
  // "household". The declaration now outranks the basename and is not
  // provisional, so no caller derives again over the top of it.
  it("reads the target docker-compose.yml's own name: in preference to the fallback basename", () => {
    writeFileSync(join(targetDir, "docker-compose.yml"), "name: orbit\n\nservices: {}\n");
    const result = deriveComposeProjectName(targetDir, undefined, "household");
    expect(result).toEqual({ composeProjectName: "orbit", explicit: false, provisional: false });
  });

  it("marks the fallback basename provisional when no compose file is in the target yet", () => {
    const result = deriveComposeProjectName(targetDir, undefined, "household");
    expect(result).toEqual({ composeProjectName: "household", explicit: false, provisional: true });
  });

  it("keeps the configured .env-orbit value above the compose file's name:", () => {
    writeFileSync(join(targetDir, ".env-orbit"), "COMPOSE_PROJECT_NAME=configured-project\n", { mode: 0o600 });
    writeFileSync(join(targetDir, "docker-compose.yml"), "name: orbit\n");
    expect(deriveComposeProjectName(targetDir, undefined, "household")).toEqual({
      composeProjectName: "configured-project",
      explicit: true,
      provisional: false,
    });
  });

  it("keeps an explicitly requested name above the compose file's name:", () => {
    writeFileSync(join(targetDir, "docker-compose.yml"), "name: orbit\n");
    expect(deriveComposeProjectName(targetDir, "requested-project", "household")).toEqual({
      composeProjectName: "requested-project",
      explicit: true,
      provisional: false,
    });
  });

  it("falls through to the basename for a name: Compose itself would not accept, rather than refusing", () => {
    writeFileSync(join(targetDir, "docker-compose.yml"), "name: Not_Valid!\n");
    expect(deriveComposeProjectName(targetDir, undefined, "household")).toEqual({
      composeProjectName: "household",
      explicit: false,
      provisional: true,
    });
  });

  it("ignores a name: in a symlinked docker-compose.yml (only a real, regular file is trusted)", () => {
    writeFileSync(join(targetDir, "real-compose.yml"), "name: orbit\n");
    symlinkSync(join(targetDir, "real-compose.yml"), join(targetDir, "docker-compose.yml"));
    expect(deriveComposeProjectName(targetDir, undefined, "household")).toEqual({
      composeProjectName: "household",
      explicit: false,
      provisional: true,
    });
  });

  it("ignores a service-level or indented name key, reading only the top-level one", () => {
    writeFileSync(join(targetDir, "docker-compose.yml"), "services:\n  orbit-app:\n    name: sneaky\n");
    expect(deriveComposeProjectName(targetDir, undefined, "household")).toEqual({
      composeProjectName: "household",
      explicit: false,
      provisional: true,
    });
  });

  it("strips an inline comment and surrounding quotes from the declared name, as the bash does", () => {
    writeFileSync(join(targetDir, "docker-compose.yml"), 'name: "orbit"   # the project every script addresses\n');
    expect(deriveComposeProjectName(targetDir, undefined, "household")).toEqual({
      composeProjectName: "orbit",
      explicit: false,
      provisional: false,
    });
  });
});

// Redesign r5 (B27): `orbit-install-backups/` is install.sh's own folder
// inside the Orbit folder. A real directory of that name is ignored when the
// engine decides whether a folder is fresh; a symlink or a file of that name
// is refused, and named.
describe("validateTarget and isPreprovisionedInput: orbit-install-backups (redesign r5)", () => {
  const backups = () => join(targetDir, "orbit-install-backups");
  const linkTargets: string[] = [];
  const linkTarget = () => {
    const dir = mkdtempSync(join(tmpdir(), "orbit-target-identity-link-"));
    linkTargets.push(dir);
    return dir;
  };
  afterEach(() => {
    for (const dir of linkTargets.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function refusalOf(run: () => unknown): Error {
    let caught: unknown;
    try {
      run();
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(TargetValidationRefusal);
    return caught as Error;
  }

  it("a folder holding only a real orbit-install-backups directory is empty", () => {
    mkdirSync(join(backups(), "20261020T154502Z", "moved"), { recursive: true, mode: 0o700 });
    writeFileSync(join(backups(), "20261020T154502Z", "moved", "notes.txt"), "kept\n");
    expect(validateTarget(targetDir)).toEqual({ targetWasEmpty: true });
  });

  it(".env-orbit, .orbit-secrets and a real orbit-install-backups directory is pre-provisioned", () => {
    seedPreprovisioned();
    mkdirSync(backups(), { mode: 0o700 });
    expect(isPreprovisionedInput(targetDir)).toBe(true);
    expect(validateTarget(targetDir)).toEqual({ targetWasEmpty: true });
  });

  it.each([
    ["a symlink", () => symlinkSync(linkTarget(), backups())],
    ["a regular file", () => writeFileSync(backups(), "")],
  ])("%s at orbit-install-backups makes the folder not empty and not a recognizable deployment, and is named", (_kind, plant) => {
    plant();
    expect(refusalOf(() => validateTarget(targetDir)).message).toContain("orbit-install-backups");
  });

  it.each([
    ["a symlink", () => symlinkSync(linkTarget(), backups())],
    ["a regular file", () => writeFileSync(backups(), "")],
  ])("%s at orbit-install-backups beside the pre-provisioned files is refused, and named", (_kind, plant) => {
    seedPreprovisioned();
    plant();
    expect(isPreprovisionedInput(targetDir)).toBe(false);
    expect(refusalOf(() => validateTarget(targetDir)).message).toContain("orbit-install-backups");
  });

  // #1901 O-R1: a rollback's rename-aside (".<name>.orbit-restore.<pid>.aside") is install.sh's own entry, left only
  // if a restore was interrupted; it must not make the engine refuse an otherwise fresh or pre-provisioned folder.
  // #1943 O-S1 (ruling note 68569) narrows this: the aside is ignored only while its original is in the folder; a
  // lone aside means a killed restore, so the folder is not empty and the engine refuses it, as install.sh does.
  it.each([["..env-orbit.orbit-restore.4242.aside"], ["..orbit-secrets.orbit-restore.4242.aside"]])(
    "a leftover %s is ignored beside its original, and a lone one is refused (#1943 O-S1)",
    (aside) => {
      writeFileSync(join(targetDir, aside), "left by an interrupted restore\n");
      expect(() => validateTarget(targetDir)).toThrow(TargetValidationRefusal);
      rmSync(join(targetDir, aside));
      seedPreprovisioned();
      writeFileSync(join(targetDir, aside), "left by an interrupted restore\n");
      expect(isPreprovisionedInput(targetDir)).toBe(true);
      expect(validateTarget(targetDir)).toEqual({ targetWasEmpty: true });
    },
  );

  it("a recognised deployment with a real orbit-install-backups directory is still a deployment", () => {
    writeFileSync(join(targetDir, ".env-orbit"), "APP_URL=https://example.invalid\n", { mode: 0o600 });
    writeFileSync(join(targetDir, "docker-compose.yml"), "services: {}\n");
    mkdirSync(join(targetDir, ".orbit-secrets"), { mode: 0o700 });
    mkdirSync(backups(), { mode: 0o700 });
    expect(validateTarget(targetDir)).toEqual({ targetWasEmpty: false });
  });
});

describe("validateTarget in a forward plan-only run: .orbit-secrets missing beside a rollback's copy (#2028)", () => {
  function seedWithoutSecrets(): void {
    writeFileSync(join(targetDir, ".env-orbit"), "APP_URL=https://example.invalid\n", { mode: 0o600 });
    writeFileSync(join(targetDir, "docker-compose.yml"), "services: {}\n");
  }
  const copy = (digits: string) => join(targetDir, `.orbit-secrets.orbit-rollback.${digits}`);

  it("one copy: the plan run passes and reads the secrets from that copy", () => {
    seedWithoutSecrets();
    mkdirSync(copy("4242"), { mode: 0o700 });
    expect(validateTarget(targetDir, { forward: "plan" })).toEqual({ targetWasEmpty: false, secretsDirectoryName: ".orbit-secrets.orbit-rollback.4242" });
  });

  it("one copy: the apply run and a run that is not forward are refused as before", () => {
    seedWithoutSecrets();
    mkdirSync(copy("4242"), { mode: 0o700 });
    expect(() => validateTarget(targetDir, { forward: "apply" })).toThrow(TargetValidationRefusal);
    expect(() => validateTarget(targetDir)).toThrow(TargetValidationRefusal);
  });

  it("several copies: refused", () => {
    seedWithoutSecrets();
    mkdirSync(copy("4242"), { mode: 0o700 });
    mkdirSync(copy("4343"), { mode: 0o700 });
    expect(() => validateTarget(targetDir, { forward: "plan" })).toThrow(TargetValidationRefusal);
  });

  it("no copy, or one that is not a folder: refused", () => {
    seedWithoutSecrets();
    expect(() => validateTarget(targetDir, { forward: "plan" })).toThrow(TargetValidationRefusal);
    writeFileSync(copy("4242"), "not a folder\n", { mode: 0o600 });
    expect(() => validateTarget(targetDir, { forward: "plan" })).toThrow(TargetValidationRefusal);
  });

  it(".orbit-secrets present: read as always, the copy beside it ignored", () => {
    seedWithoutSecrets();
    mkdirSync(join(targetDir, ".orbit-secrets"), { mode: 0o700 });
    mkdirSync(copy("4242"), { mode: 0o700 });
    expect(validateTarget(targetDir, { forward: "plan" })).toEqual({ targetWasEmpty: false });
  });
});
