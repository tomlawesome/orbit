import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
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
import { DEPLOYMENT_ASSETS, deploymentAssetSource } from "./deployment-assets";
import { parseHostFacts } from "./host-facts";
import { type ConfigurationAnswers, type InstallContext, runInstall } from "./install-orchestrator";
import { InstallPromptStop } from "./install-terminal";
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

describe("the readiness report warns about a setting that does not parse, and stays ready (#2173)", () => {
  it.each([
    ["absent", undefined],
    ["empty", ""],
    ["a valid list", VALID],
  ])("%s: no line about it, and ready", (_name, value) => {
    const record: EnvOrbitRecord = value === undefined ? completeCore : { ...completeCore, ORBIT_TRUSTED_PROXIES: value };
    const report = evaluateReadiness(record, NO_SECRET_FACTS);
    expect(report.ok).toBe(true);
    expect(report.lines.filter((line) => /ORBIT_TRUSTED_PROXIES|trusted-proxies/.test(line))).toEqual([]);
  });

  it.each(INVALID)("%j: ready, exactly one line starting `warning ORBIT_TRUSTED_PROXIES`, without the value, and no `missing` line", (value) => {
    const report = evaluateReadiness({ ...completeCore, ORBIT_TRUSTED_PROXIES: value }, NO_SECRET_FACTS);
    expect(report.ok).toBe(true);
    expect(report.lines.filter((line) => line.startsWith("warning ORBIT_TRUSTED_PROXIES"))).toHaveLength(1);
    expect(report.lines).not.toContain("missing trusted-proxies");
    expect(report.lines.filter((line) => line.includes("trusted-proxies"))).toEqual([]);
    expect(report.lines.join("\n")).not.toContain(value);
  });
});

describe("the example file lists the setting, commented and empty (#2173)", () => {
  it("has one commented, empty ORBIT_TRUSTED_PROXIES line and no active one", () => {
    expect(exampleSource.match(/^#\s*ORBIT_TRUSTED_PROXIES=$/gm)).toHaveLength(1);
    expect(exampleSource).not.toMatch(/^ORBIT_TRUSTED_PROXIES=/m);
  });
});

describe("the file --init writes does not list the setting (#2173)", () => {
  let deployDir: string;
  beforeEach(() => {
    deployDir = mkdtempSync(join(tmpdir(), "orbit-trusted-proxies-"));
    writeFileSync(join(deployDir, ENVIRONMENT_EXAMPLE_NAME), exampleSource);
  });
  afterEach(() => rmSync(deployDir, { recursive: true, force: true }));

  it("holds no ORBIT_TRUSTED_PROXIES line, commented or not: the setting lives in the example alone", () => {
    runConfigureApply(deployDir, IMAGE, { trustOrbitImage: true });
    expect(readFileSync(join(deployDir, ".env-orbit"), "utf8")).not.toContain("ORBIT_TRUSTED_PROXIES");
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
  const proxyProblems = () => getConfigurationProblems().filter((problem) => problem.setting === "trusted-proxies");

  beforeEach(() => {
    vi.clearAllMocks();
    resetConfigurationProblemsForTests();
  });

  it.each(INVALID)("%j: Orbit starts, and reports an optional-configuration issue that does not hold the value", (value) => {
    expect(() => validateStartupConfiguration({ ...base(), ORBIT_TRUSTED_PROXIES: value })).not.toThrow();
    expect(proxyProblems()).toEqual([expect.objectContaining({ setting: "trusted-proxies", code: "configuration_optional" })]);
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

/*
 * The install engine's re-run and update decide on the readiness report's
 * `ok` (the same engine runs under scripts/update.sh, which adds no check of
 * its own). A value this setting cannot read starts Orbit safely with the
 * limits off, so it must not stop either; a bad session lifetime still does.
 */
describe("a re-run or an update goes ahead with a setting that does not parse (#2173)", () => {
  const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
  const DIGEST = `sha256:${"a".repeat(64)}`;
  const REFERENCE = `ghcr.io/tomlawesome/orbit@${DIGEST}`;
  const OLD_REFERENCE = `ghcr.io/tomlawesome/orbit@sha256:${"9".repeat(64)}`;
  const b64 = (value: string) => Buffer.from(value, "utf8").toString("base64");
  const sandboxes: string[] = [];
  afterEach(() => {
    for (const dir of sandboxes.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function sandbox(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    sandboxes.push(dir);
    return dir;
  }

  function assetsRoot(): string {
    const root = sandbox("orbit-proxies-assets-");
    for (const asset of DEPLOYMENT_ASSETS) {
      mkdirSync(dirname(join(root, asset)), { recursive: true });
      copyFileSync(join(repoRoot, deploymentAssetSource(asset)), join(root, asset));
      chmodSync(join(root, asset), 0o755);
    }
    return root;
  }

  /** Facts for a deployment whose own volume is proven, its app running the recorded image. */
  function provenFacts(recordedImage: string) {
    const project = "orbit";
    const db = `${"c".repeat(12)}|${project}|orbit-db`;
    return parseHostFacts(JSON.stringify({
      targetBasename: b64("household"),
      cosignUsable: false,
      imageVersion: "v1.2.3",
      imageRevision: "b".repeat(40),
      appliedDigest: DIGEST,
      volumeList: b64(`${project}_orbit-db-data`),
      volumes: [{ name: b64(`${project}_orbit-db-data`), labels: b64(`${project}|orbit-db-data`), containers: b64(db) }],
      projects: [{ name: b64(project), containers: b64(`${db}\n${"d".repeat(12)}|${project}|orbit-app`) }],
      images: [{ container: b64("d".repeat(12)), image: b64(recordedImage) }],
    }));
  }

  /** A deployment an earlier install left behind, recorded on `recordedImage`, plus these extra lines. */
  function deployment(recordedImage: string, extra: string[]): string {
    const target = sandbox("orbit-proxies-target-");
    writeFileSync(join(target, "docker-compose.yml"), readFileSync(join(repoRoot, "docker-compose.yml")));
    writeFileSync(
      join(target, ".env-orbit"),
      [`ORBIT_IMAGE=${recordedImage}`, "ORBIT_CONFIG_SCHEMA_VERSION=1", "COMPOSE_PROJECT_NAME=orbit", "APP_URL=https://orbit.example.invalid", "ORBIT_AUTH_OIDC=false", ...extra, ""].join("\n"),
      { mode: 0o600 },
    );
    mkdirSync(join(target, ".orbit-secrets"), { mode: 0o700 });
    for (const name of ["session-secret", "postgres-password", "document-kek"]) {
      writeFileSync(join(target, ".orbit-secrets", name), `${"e".repeat(64)}\n`, { mode: 0o600 });
    }
    return target;
  }

  const refuseQuestions: ConfigurationAnswers = {
    guidedInit: () => { throw new InstallPromptStop(1, "no terminal"); },
    oidcSecret: () => { throw new InstallPromptStop(1, "no terminal"); },
  };

  async function run(target: string, recordedImage: string) {
    const said: string[] = [];
    const context: InstallContext = {
      targetDir: target,
      requestedAction: undefined,
      plainMode: false,
      interactive: false,
      resolvedReference: REFERENCE,
      channel: "latest",
      facts: provenFacts(recordedImage),
      assetsRoot: assetsRoot(),
    };
    const outcome = await runInstall(
      context,
      { answers: refuseQuestions, fetchImpl: async () => new Response("{}", { status: 200 }), capacity: () => "sufficient", say: (line) => said.push(line) },
      () => undefined,
    );
    return { outcome, said };
  }

  it.each([
    ["an update to a new image", OLD_REFERENCE],
    ["a re-run on the image already recorded", REFERENCE],
  ])("%s goes ahead with ORBIT_TRUSTED_PROXIES=proxy.example, and says one warning without the value", async (_name, recorded) => {
    const { outcome, said } = await run(deployment(recorded, ["ORBIT_TRUSTED_PROXIES=proxy.example"]), recorded);
    expect(outcome).toMatchObject({ status: "ok" });
    expect(said.filter((line) => line.startsWith("warning ORBIT_TRUSTED_PROXIES"))).toHaveLength(1);
    expect(said.join("\n")).not.toContain("proxy.example");
  });

  it("the same deployments go ahead with the setting absent or valid, with no warning about it", async () => {
    for (const extra of [[], ["ORBIT_TRUSTED_PROXIES=192.0.2.1"]]) {
      const { outcome, said } = await run(deployment(OLD_REFERENCE, extra), OLD_REFERENCE);
      expect(outcome).toMatchObject({ status: "ok" });
      expect(said.filter((line) => line.includes("ORBIT_TRUSTED_PROXIES"))).toEqual([]);
    }
  });

  it("the same deployment with a session lifetime out of range is still refused", async () => {
    const { outcome } = await run(deployment(OLD_REFERENCE, ["SESSION_TTL_SECONDS=100"]), OLD_REFERENCE);
    expect(outcome).toMatchObject({ status: "failed", phase: "configuration", reason: "configuration-failure" });
  });
});
