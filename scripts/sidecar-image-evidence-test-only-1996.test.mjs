// Tests for #1996 (CVEs found only in a test image warn, never block), written
// from the spec on the issue (note 84500) alone. The spec leaves the exact
// evidence JSON key for warned findings to the builder: `warned` is assumed
// here, as a per-image list separate from the `blocked` count. Rename it in
// these tests if the builder picks another key.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS, failOnProcessDeadline, processGuard } from "./process-budget.mjs";
import { validateSupplyChainPolicy } from "./supply-chain-policy.mjs";

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS });

const scriptsDir = dirname(fileURLToPath(import.meta.url));
const scriptPath = join(scriptsDir, "sidecar-image-evidence.mjs");
const realPolicyPath = join(scriptsDir, "..", ".github", "supply-chain-policy.json");
const SPAWN_OPTS = { stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", ...processGuard() };

const LIVE_DATE = "2099-12-31";
const REVISION = "c".repeat(40);
const DIGEST = `sha256:${"a".repeat(64)}`;

const scratchDirs = [];
afterEach(() => {
  while (scratchDirs.length > 0) rmSync(scratchDirs.pop(), { recursive: true, force: true });
});

function scratchDir() {
  const dir = mkdtempSync(join(tmpdir(), "orbit-sidecar-1996-"));
  scratchDirs.push(dir);
  return dir;
}

function containerImage(overrides = {}) {
  return {
    name: "Node.js build and runtime",
    tag: "node:22-alpine",
    reference: `node:22-alpine@${DIGEST}`,
    indexDigest: `sha256:${"f".repeat(64)}`,
    platform: "linux/amd64",
    locations: ["Dockerfile"],
    source: "https://github.com/nodejs/docker-node",
    registry: "https://hub.docker.com/_/node",
    license: "MIT",
    licenseSource: "https://github.com/nodejs/docker-node/blob/main/LICENSE",
    updateOwner: "Orbit maintainers",
    resolvedOn: "2026-07-30",
    reviewBy: LIVE_DATE,
    ...overrides,
  };
}

// node:24-alpine is the test-only image; postgres is shipped.
function testImage(overrides = {}) {
  return containerImage({
    name: "Node.js, used by tests only",
    tag: "node:24-alpine",
    reference: `node:24-alpine@${DIGEST}`,
    locations: ["tests/oidc/Dockerfile", "tests/dkim-dns/Dockerfile"],
    shipped: false,
    ...overrides,
  });
}

function shippedImage(overrides = {}) {
  return containerImage({
    name: "PostgreSQL database",
    tag: "postgres:17-alpine",
    reference: `postgres:17-alpine@${DIGEST}`,
    locations: ["docker-compose.yml"],
    source: "https://github.com/docker-library/postgres",
    registry: "https://hub.docker.com/_/postgres",
    licenseSource: "https://github.com/docker-library/postgres/blob/master/LICENSE",
    ...overrides,
  });
}

function policy(overrides = {}) {
  return {
    schemaVersion: 1,
    scanner: {
      name: "Trivy",
      version: "0.72.0",
      image: `aquasec/trivy@${DIGEST}`,
      license: "Apache-2.0",
      source: "https://github.com/aquasecurity/trivy/releases/tag/v0.72.0",
      updateOwner: "Orbit maintainers",
      reviewBy: LIVE_DATE,
    },
    attestationActions: [
      {
        name: "actions/attest",
        version: "v4.2.1",
        commit: "c".repeat(40),
        license: "MIT",
        source: "https://github.com/actions/attest/releases/tag/v4.2.1",
        updateOwner: "Orbit maintainers",
        reviewBy: LIVE_DATE,
      },
    ],
    dependencyReviewActions: [
      {
        name: "actions/dependency-review-action",
        version: "v5.0.0",
        commit: "d".repeat(40),
        license: "MIT",
        source: "https://github.com/actions/dependency-review-action/releases/tag/v5.0.0",
        updateOwner: "Orbit maintainers",
        reviewBy: LIVE_DATE,
      },
    ],
    thresholds: {
      sourceVulnerabilities: ["HIGH", "CRITICAL"],
      sourceSecrets: ["UNKNOWN", "LOW", "MEDIUM", "HIGH", "CRITICAL"],
      imageVulnerabilities: ["HIGH", "CRITICAL"],
    },
    exceptions: [],
    containerImages: [testImage(), shippedImage()],
    mutableImageReferences: [],
    ...overrides,
  };
}

function report(vulnerabilities = []) {
  return { SchemaVersion: 2, Results: [{ Target: "usr/lib/node", Vulnerabilities: vulnerabilities }] };
}

function vulnerability(overrides = {}) {
  return {
    VulnerabilityID: "CVE-2026-0001",
    PkgName: "example",
    InstalledVersion: "1.0.0",
    FixedVersion: "1.0.1",
    Severity: "HIGH",
    ...overrides,
  };
}

function runEvaluate({ policyDocument, reports }) {
  const dir = scratchDir();
  const policyPath = join(dir, "policy.json");
  writeFileSync(policyPath, JSON.stringify(policyDocument), "utf8");
  const scansDir = join(dir, "scans");
  mkdirSync(scansDir, { recursive: true });
  for (const [slug, doc] of Object.entries(reports)) {
    writeFileSync(join(scansDir, `${slug}.json`), JSON.stringify(doc), "utf8");
  }
  const outputPath = join(dir, "evidence.json");
  const result = failOnProcessDeadline(
    spawnSync(
      process.execPath,
      [scriptPath, "evaluate", "--policy", policyPath, "--scans", scansDir, "--output", outputPath, "--revision", REVISION],
      SPAWN_OPTS,
    ),
    { label: "evaluate" },
  );
  let evidence;
  try {
    evidence = JSON.parse(readFileSync(outputPath, "utf8"));
  } catch {
    evidence = undefined;
  }
  return { result, evidence, all: `${result.stdout}\n${result.stderr}` };
}

const imageOf = (evidence, tag) => evidence.images.find((image) => image.tag === tag);

describe("#1996 warned findings in a test-only image", () => {
  it("exits 0 and lists every warned finding when only a shipped:false image has findings", () => {
    const { result, evidence, all } = runEvaluate({
      policyDocument: policy(),
      reports: {
        "node-24-alpine": report([
          vulnerability({ VulnerabilityID: "CVE-2026-1111", PkgName: "busybox", InstalledVersion: "1.37.0-r1", FixedVersion: "1.37.0-r2", Severity: "HIGH" }),
          vulnerability({ VulnerabilityID: "CVE-2026-2222", PkgName: "openssl", InstalledVersion: "3.5.0", FixedVersion: "3.5.1", Severity: "CRITICAL" }),
        ]),
        "postgres-17-alpine": report(),
      },
    });

    expect(result.status).toBe(0);
    // Each warned finding: image, CVE, package, installed and fixed versions.
    for (const needle of [
      "node:24-alpine",
      "CVE-2026-1111", "busybox", "1.37.0-r1", "1.37.0-r2",
      "CVE-2026-2222", "openssl", "3.5.0", "3.5.1",
    ]) {
      expect(all).toContain(needle);
    }
    expect(all).toMatch(/warn/iu);

    const node = imageOf(evidence, "node:24-alpine");
    expect(node.blocked).toBe(0);
    // Key name `warned` is an assumption: the spec leaves the exact key to the builder.
    expect(node.warned).toHaveLength(2);
    expect(node.warned.map((f) => f.id ?? f.vulnerabilityId ?? f.VulnerabilityID).sort()).toEqual([
      "CVE-2026-1111",
      "CVE-2026-2222",
    ]);
  });

  it("blocks on the shipped finding and still lists the warned one", () => {
    const { result, evidence, all } = runEvaluate({
      policyDocument: policy(),
      reports: {
        "node-24-alpine": report([vulnerability({ VulnerabilityID: "CVE-2026-3333", PkgName: "zlib" })]),
        "postgres-17-alpine": report([vulnerability({ VulnerabilityID: "CVE-2026-4444", PkgName: "libpq" })]),
      },
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("postgres:17-alpine");
    expect(result.stderr).toMatch(/1 blocked finding\(s\)/u);
    expect(all).toContain("CVE-2026-3333");
    expect(all).toContain("zlib");

    expect(imageOf(evidence, "postgres:17-alpine").blocked).toBe(1);
    expect(imageOf(evidence, "node:24-alpine").blocked).toBe(0);
    expect(imageOf(evidence, "node:24-alpine").warned).toHaveLength(1);
    // The shipped image has nothing warned.
    expect(imageOf(evidence, "postgres:17-alpine").warned ?? []).toHaveLength(0);
  });

  it("treats a missing shipped field as shipped, so a finding blocks", () => {
    const { result, evidence } = runEvaluate({
      policyDocument: policy({
        containerImages: [
          testImage({ shipped: undefined, locations: ["tests/oidc/Dockerfile"] }),
          shippedImage(),
        ],
      }),
      reports: {
        "node-24-alpine": report([vulnerability()]),
        "postgres-17-alpine": report(),
      },
    });

    expect(result.status).toBe(1);
    expect(imageOf(evidence, "node:24-alpine").blocked).toBe(1);
    expect(imageOf(evidence, "node:24-alpine").warned ?? []).toHaveLength(0);
  });

  it("does not warn about findings below the threshold", () => {
    const { result, evidence } = runEvaluate({
      policyDocument: policy(),
      reports: {
        "node-24-alpine": report([vulnerability({ Severity: "MEDIUM" })]),
        "postgres-17-alpine": report(),
      },
    });
    expect(result.status).toBe(0);
    expect(imageOf(evidence, "node:24-alpine").warned ?? []).toHaveLength(0);
  });

  it("keeps an excepted finding in a test image excepted, not warned", () => {
    const { result, evidence } = runEvaluate({
      policyDocument: policy({
        exceptions: [
          {
            kind: "vulnerability", scope: "image", id: "CVE-2026-0001", package: "example",
            owner: "Orbit maintainers", rationale: "Bounded compatibility check.",
            expiresOn: LIVE_DATE, trackingIssue: 81,
          },
        ],
      }),
      reports: {
        "node-24-alpine": report([vulnerability()]),
        "postgres-17-alpine": report(),
      },
    });
    expect(result.status).toBe(0);
    const node = imageOf(evidence, "node:24-alpine");
    expect(node.excepted).toBe(1);
    expect(node.warned ?? []).toHaveLength(0);
  });
});

describe("#1996 unchanged behaviour", () => {
  it("an expired exception still fails the job, even for a test-only image", () => {
    const { result } = runEvaluate({
      policyDocument: policy({
        exceptions: [
          {
            kind: "vulnerability", scope: "image", id: "CVE-2026-0001", package: "example",
            owner: "Orbit maintainers", rationale: "Was bounded.",
            expiresOn: "2000-01-01", trackingIssue: 81,
          },
        ],
      }),
      reports: {
        "node-24-alpine": report([vulnerability()]),
        "postgres-17-alpine": report(),
      },
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/expir|live|past/iu);
  });

  it("a malformed exception still fails", () => {
    const { result } = runEvaluate({
      policyDocument: policy({
        exceptions: [{ kind: "vulnerability", scope: "image", id: "CVE-2026-0001" }],
      }),
      reports: {
        "node-24-alpine": report([vulnerability()]),
        "postgres-17-alpine": report(),
      },
    });
    expect(result.status).toBe(1);
  });

  it("a scan that could not run (missing report for a test image) still fails", () => {
    const { result } = runEvaluate({
      policyDocument: policy(),
      reports: { "postgres-17-alpine": report() },
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("node:24-alpine");
  });

  it("a shipped finding alone still blocks", () => {
    const { result, evidence } = runEvaluate({
      policyDocument: policy(),
      reports: {
        "node-24-alpine": report(),
        "postgres-17-alpine": report([vulnerability({ Severity: "CRITICAL" })]),
      },
    });
    expect(result.status).toBe(1);
    expect(imageOf(evidence, "postgres:17-alpine").blocked).toBe(1);
  });
});

describe("#1996 policy loader", () => {
  const now = "2026-12-11";

  it("accepts shipped:false when every location is under tests/", () => {
    expect(() => validateSupplyChainPolicy(policy(), now)).not.toThrow();
  });

  it("refuses shipped:false when any location is outside tests/", () => {
    const bad = policy({
      containerImages: [
        testImage({ locations: ["tests/oidc/Dockerfile", "docker-compose.yml"] }),
        shippedImage(),
      ],
    });
    expect(() => validateSupplyChainPolicy(bad, now)).toThrow(/shipped/iu);
  });

  it("refuses shipped:false on a lookalike path such as tests-extra/", () => {
    const bad = policy({
      containerImages: [testImage({ locations: ["tests-extra/Dockerfile"] }), shippedImage()],
    });
    expect(() => validateSupplyChainPolicy(bad, now)).toThrow(/shipped/iu);
  });

  it("accepts an entry with no shipped field wherever it is used", () => {
    expect(() => validateSupplyChainPolicy(policy({ containerImages: [shippedImage()] }), now)).not.toThrow();
  });

  it("refuses the end-to-end evaluate CLI when the policy is invalid", () => {
    const { result } = runEvaluate({
      policyDocument: policy({
        containerImages: [testImage({ locations: ["Dockerfile"] }), shippedImage()],
      }),
      reports: { "node-24-alpine": report(), "postgres-17-alpine": report() },
    });
    expect(result.status).toBe(1);
  });
});

describe("#1996 the real policy file", () => {
  const real = JSON.parse(readFileSync(realPolicyPath, "utf8"));
  const find = (tag) => real.containerImages.find((entry) => entry.tag === tag);

  it("loads and marks node:24-alpine as not shipped, with a tests-only name", () => {
    expect(() => validateSupplyChainPolicy(real, new Date().toISOString().slice(0, 10))).not.toThrow();
    const node = find("node:24-alpine");
    expect(node.shipped).toBe(false);
    expect(node.name).not.toMatch(/build and runtime/iu);
    expect(node.name).toMatch(/test/iu);
    expect(node.locations.every((location) => location.startsWith("tests/"))).toBe(true);
  });

  it("marks no other image as not shipped", () => {
    for (const entry of real.containerImages) {
      if (entry.tag !== "node:24-alpine") expect(entry.shipped).not.toBe(false);
    }
  });
});
