import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  databaseConnectionString: vi.fn(() => "postgres://configured"),
  getDb: vi.fn(),
}));

vi.mock("@/db", () => mocks);

import { ALLOWED_KEYS, envOrbitSchema, evaluateReadiness, type EnvOrbitRecord, type OidcSecretFileFacts } from "./config-contract";
import { getConfigurationProblems, resetConfigurationProblemsForTests } from "./configuration-problems";
import { migrateEnvironmentFile, preflightEnvironmentFile } from "./configuration-migration";
import { ENVIRONMENT_EXAMPLE_NAME, runConfigureApply } from "./configure-engine";
import { ENV_ORBIT_SCHEMA_VERSION } from "./env-orbit-file";
import { validateStartupConfiguration } from "./startup-config";

/*
 * ADR-0054 section 1, "How it travels", and build order step 5 (#2173): how
 * ORBIT_TRUSTED_PROXIES reaches Orbit. The setting itself is read by
 * parseTrustedProxies; these cases hold the places around it: the key list,
 * the readiness report, the example and the minimal file, the update path, and
 * start-up. Addresses are documentation addresses.
 */

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
const exampleSource = readFileSync(join(repoRoot, ENVIRONMENT_EXAMPLE_NAME), "utf8");
const IMAGE = "orbit-local:abcdef123456";
const PINNED_IMAGE = "registry.example.invalid/orbit@sha256:" + "a".repeat(64);

const NO_SECRET_FACTS: OidcSecretFileFacts = {
  secretsDirectoryExists: false,
  secretsDirectoryIsSymlink: false,
  secretsDirectoryMode: null,
  secretFileExists: false,
  secretFileIsRegular: false,
  secretFileIsSymlink: false,
  secretFileMode: null,
  secretFileSize: 0,
};
const completeCore: EnvOrbitRecord = {
  APP_URL: "https://orbit.contract-test.invalid",
  ORBIT_IMAGE: "registry.contract-test.invalid/orbit@sha256:" + "a".repeat(64),
};
const OPTIONS = { orbitImage: PINNED_IMAGE, appliedVersion: "v1.2.3", appliedDigest: `sha256:${"a".repeat(64)}`, composeProjectName: "orbit" };
const VALID = "192.0.2.1, 198.51.100.0/24";
const INVALID = ["proxy.example", "198.51.100.0/15", "192.0.2.1,,192.0.2.2"];

describe("ORBIT_TRUSTED_PROXIES is a supported key (#2173)", () => {
  it("is an allowed key, and a settings record holding it is accepted", () => {
    expect(ALLOWED_KEYS as readonly string[]).toContain("ORBIT_TRUSTED_PROXIES");
    expect(envOrbitSchema.safeParse({ ORBIT_TRUSTED_PROXIES: "192.0.2.1" }).success).toBe(true);
    expect(envOrbitSchema.safeParse({ ORBIT_TRUSTED_PROXIES: "" }).success).toBe(true);
  });

  it.each(["ADDRESS_HEADER", "XFF_DEPTH"])("%s, the adapter's own setting, is still refused", (key) => {
    expect(envOrbitSchema.safeParse({ [key]: "x-forwarded-for" }).success).toBe(false);
  });
});

describe("the readiness report names a setting that does not parse (#2173)", () => {
  it.each([
    ["absent", undefined],
    ["empty", ""],
    ["a valid list", VALID],
  ])("%s: no line, and ready", (_name, value) => {
    const record: EnvOrbitRecord = value === undefined ? completeCore : { ...completeCore, ORBIT_TRUSTED_PROXIES: value };
    const report = evaluateReadiness(record, NO_SECRET_FACTS);
    expect(report.ok).toBe(true);
    expect(report.lines.filter((line) => line.includes("trusted-proxies"))).toEqual([]);
  });

  it.each(INVALID)("%j: the line `missing trusted-proxies`, not ready, and the value is not printed", (value) => {
    const report = evaluateReadiness({ ...completeCore, ORBIT_TRUSTED_PROXIES: value }, NO_SECRET_FACTS);
    expect(report.ok).toBe(false);
    expect(report.lines).toContain("missing trusted-proxies");
    expect(report.lines.join("\n")).not.toContain(value);
  });
});

describe("the example file lists the setting, commented and empty (#2173)", () => {
  it("has one commented, empty ORBIT_TRUSTED_PROXIES line and no active one", () => {
    expect(exampleSource.match(/^#\s*ORBIT_TRUSTED_PROXIES=$/gm)).toHaveLength(1);
    expect(exampleSource).not.toMatch(/^ORBIT_TRUSTED_PROXIES=/m);
  });
});

describe("the minimal environment file lists the setting under Deployment, commented and empty (#2173)", () => {
  let deployDir: string;
  beforeEach(() => {
    deployDir = mkdtempSync(join(tmpdir(), "orbit-trusted-proxies-"));
    writeFileSync(join(deployDir, ENVIRONMENT_EXAMPLE_NAME), exampleSource);
  });
  afterEach(() => rmSync(deployDir, { recursive: true, force: true }));

  it("writes `# ORBIT_TRUSTED_PROXIES=` inside the Deployment section", () => {
    runConfigureApply(deployDir, IMAGE, { trustOrbitImage: true });
    const environment = readFileSync(join(deployDir, ".env-orbit"), "utf8");
    const start = environment.indexOf("# --- Deployment ---\n");
    expect(start).toBeGreaterThan(-1);
    const next = environment.indexOf("# --- ", start + 1);
    const deployment = environment.slice(start, next === -1 ? environment.length : next);
    expect(deployment).toContain("# ORBIT_TRUSTED_PROXIES=\n");
    expect(environment).not.toMatch(/^ORBIT_TRUSTED_PROXIES=/m);
  });
});

describe("the update path leaves an installation without the key as it is (#2173)", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "orbit-trusted-proxies-migrate-")); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const oldFile = [
    `ORBIT_IMAGE=${PINNED_IMAGE}`,
    "POSTGRES_DB=keep-me",
    "",
  ].join("\n");

  it("keeps the schema version where it is", () => {
    expect(ENV_ORBIT_SCHEMA_VERSION).toBe(1);
  });

  it("an old file without the key passes the preflight and is migrated with no ORBIT_TRUSTED_PROXIES line and the other lines unchanged", () => {
    const file = join(dir, ".env-orbit");
    writeFileSync(file, oldFile, { mode: 0o600 });
    expect(preflightEnvironmentFile(file)).toMatchObject({ status: 0 });
    expect(migrateEnvironmentFile(file, OPTIONS)).toMatchObject({ status: 0 });
    const migrated = readFileSync(file, "utf8");
    expect(migrated).not.toContain("ORBIT_TRUSTED_PROXIES");
    expect(migrated).toContain(`ORBIT_CONFIG_SCHEMA_VERSION=${ENV_ORBIT_SCHEMA_VERSION}\n`);
    expect(migrated).toContain("POSTGRES_DB=keep-me\n");
  });

  it("a file that names the key passes the preflight and keeps its line through the migration", () => {
    const file = join(dir, ".env-orbit");
    writeFileSync(file, `${oldFile}ORBIT_TRUSTED_PROXIES=192.0.2.1\n`, { mode: 0o600 });
    expect(preflightEnvironmentFile(file)).toMatchObject({ status: 0 });
    expect(migrateEnvironmentFile(file, OPTIONS)).toMatchObject({ status: 0 });
    expect(readFileSync(file, "utf8")).toContain("ORBIT_TRUSTED_PROXIES=192.0.2.1\n");
  });
});

describe("start-up with a setting that does not parse (#2173)", () => {
  const base = (): NodeJS.ProcessEnv => ({
    NODE_ENV: "test",
    ORBIT_CONFIG_SCHEMA_VERSION: "1",
    APP_URL: "https://orbit.example.invalid",
    SESSION_SECRET: "b".repeat(64),
    OIDC_ISSUER: "https://identity.example.invalid/issuer",
    OIDC_CLIENT_ID: "client-id",
    OIDC_CLIENT_SECRET: "client-secret",
    OIDC_CALLBACK_URL: "https://orbit.example.invalid/api/auth/callback",
    DOCUMENT_KEK: "a".repeat(64),
    POSTGRES_PASSWORD: "database-password",
  });
  const proxyProblems = () => getConfigurationProblems().filter((problem) => /proxies/i.test(problem.setting));

  beforeEach(() => {
    vi.clearAllMocks();
    resetConfigurationProblemsForTests();
  });

  it.each(INVALID)("%j: Orbit starts, and reports an optional-configuration issue that does not hold the value", (value) => {
    expect(() => validateStartupConfiguration({ ...base(), ORBIT_TRUSTED_PROXIES: value })).not.toThrow();
    expect(proxyProblems()).toEqual([expect.objectContaining({ code: "configuration_optional" })]);
    expect(JSON.stringify(getConfigurationProblems())).not.toContain(value);
  });

  it.each([
    ["absent", undefined],
    ["empty", ""],
    ["a valid list", VALID],
  ])("%s: no issue is reported", (_name, value) => {
    const environment = value === undefined ? base() : { ...base(), ORBIT_TRUSTED_PROXIES: value };
    expect(() => validateStartupConfiguration(environment)).not.toThrow();
    expect(proxyProblems()).toEqual([]);
  });
});
