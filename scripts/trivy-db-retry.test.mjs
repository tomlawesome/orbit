import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

import { describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS, failOnProcessDeadline, processGuard } from "./process-budget.mjs";

// Tests here run scripts/trivy-db-retry.sh under bash; a spawn that takes
// tens of milliseconds quiet takes seconds on a starved core (#698). Budget
// and reasoning: scripts/process-budget.mjs.
vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS });

const script = new URL("./trivy-db-retry.sh", import.meta.url).pathname;
// The exact-image scan lives in scripts/ci/scan-image.sh (#801), and it is the
// only place Orbit's own scripts download the Trivy database through Docker.
// The GitLab source-scan job runs Trivy as its job image instead.
const imageScan = readFileSync(
  new URL("./ci/scan-image.sh", import.meta.url),
  "utf8",
).replaceAll("\r\n", "\n");

// The exact FATAL shape Trivy 0.72 printed for the 403 that motivated #673,
// and the Java DB variant image scans can also hit.
const dbFailure =
  "FATAL Fatal error run error: init error: DB error: failed to download vulnerability DB: OCI repository error";
const javaDbFailure =
  "FATAL Fatal error run error: scan error: failed to download Java DB: OCI repository error";
// The image-cache refusal seen twice in sidecar_images (jobs 86536 and
// 93898): the layer fetch hits a cache that refuses the connection.
const layerPrefix =
  "FATAL Fatal error run error: image scan error: scan error: scan failed: failed analysis: analyze error: pipeline error: failed to analyze layer (sha256:981c693a): unable to get uncompressed layer sha256:981c693a: failed to get the layer content (sha256:981c693a): Get \"http://192.0.2.1:5000/v2/library/node/blobs/sha256:bb13f033\": ";
const layerRefused = `${layerPrefix}dial tcp 192.0.2.1:5000: connect: connection refused`;
// Same layer failure for a different reason: the scan must fail closed.
const layerNotFound = `${layerPrefix}unexpected status code 404 Not Found`;
const layerUnauthorized = `${layerPrefix}unexpected status code 401 Unauthorized`;
// A refused connection that is not a layer fetch is not ours to retry.
const refusedOnly = "dial tcp 192.0.2.1:443: connect: connection refused";
// A policy verdict exits nonzero through --exit-code with scan output on
// stderr that carries no DB-download signature.
const policyFailure = "Total: 3 (HIGH: 2, CRITICAL: 1)";

// The message Trivy printed when the cache refused the image lookup itself
// (#2171, sidecar_images job 102317): one FATAL line, then one tab-led line
// per lookup route. The scan job has no Docker, so the docker, containerd
// and podman lines are always there and always say "not found".
const lookupHead =
  'FATAL\tFatal error\trun error: image scan error: scan error: unable to initialize a scan service: unable to initialize artifact: unable to initialize container image: unable to find the specified image "192.0.2.10:5000/clamav/clamav:1.5.5@sha256:0123456789abcdef" in ["docker" "containerd" "podman" "remote"]: 4 errors occurred:';
const dockerLine =
  "\t* docker error: unable to inspect the image (192.0.2.10:5000/clamav/clamav:1.5.5): failed to connect to the docker API at unix:///var/run/docker.sock; check the daemon is running: dial unix /var/run/docker.sock: connect: no such file or directory";
const containerdLine =
  "\t* containerd error: containerd socket not found: /run/containerd/containerd.sock";
const podmanLine =
  "\t* podman error: unable to initialize Podman client: no podman socket found: stat podman/podman.sock: no such file or directory";
const remoteRefusedLine =
  '\t* remote error: Get "https://192.0.2.10:5000/v2/": http: server gave HTTP response to HTTPS client; Get "http://192.0.2.10:5000/v2/": dial tcp 192.0.2.10:5000: connect: connection refused';
const lookupMessage = (remoteLine, lines = [dockerLine, containerdLine, podmanLine]) =>
  [lookupHead, ...lines, remoteLine].join("\n");
const lookupRefused = lookupMessage(remoteRefusedLine);
const remoteAnswer = (status) =>
  `\t* remote error: GET http://192.0.2.10:5000/v2/clamav/clamav/manifests/1.5.5: ${status}`;
const refusedLine = (route) =>
  `\t* ${route} error: dial tcp 192.0.2.10:5000: connect: connection refused`;

function makeStub({ failures, exitCode, message }) {
  const dir = mkdtempSync(join(tmpdir(), "trivy-retry-"));
  const countFile = join(dir, "count");
  writeFileSync(countFile, "0\n");
  // The message goes through a file so tabs and newlines reach stderr as is.
  const messageFile = join(dir, "message");
  writeFileSync(messageFile, `${message}\n`);
  const stub = join(dir, "stub.sh");
  writeFileSync(
    stub,
    [
      "#!/usr/bin/env bash",
      `count=$(($(cat "${countFile}") + 1))`,
      `printf '%s\\n' "$count" > "${countFile}"`,
      `if [ "$count" -le ${failures} ]; then`,
      `  cat "${messageFile}" >&2`,
      `  exit ${exitCode}`,
      "fi",
      'printf "scan-output\\n"',
      "exit 0",
      "",
    ].join("\n"),
  );
  chmodSync(stub, 0o755);
  return { stub, attempts: () => Number(readFileSync(countFile, "utf8")) };
}

function run(stub) {
  return failOnProcessDeadline(spawnSync("bash", [script, "bash", stub], {
    encoding: "utf8",
    env: { ...process.env, TRIVY_DB_RETRY_BACKOFF_SECONDS: "0" },
    ...processGuard(),
  }), { label: "run" });
}

describe("trivy-db-retry.sh", () => {
  it("passes a clean scan through on the first attempt", () => {
    const { stub, attempts } = makeStub({
      failures: 0,
      exitCode: 0,
      message: "",
    });
    const result = run(stub);
    expect(result.status).toBe(0);
    expect(attempts()).toBe(1);
    expect(result.stdout).toContain("scan-output");
  });

  it("never retries a policy verdict", () => {
    const { stub, attempts } = makeStub({
      failures: 99,
      exitCode: 1,
      message: policyFailure,
    });
    const result = run(stub);
    expect(result.status).toBe(1);
    expect(attempts()).toBe(1);
    expect(result.stderr).toContain(policyFailure);
    expect(result.stderr).not.toContain("infrastructure failure");
  });

  it("retries a vulnerability-DB download failure and succeeds", () => {
    const { stub, attempts } = makeStub({
      failures: 1,
      exitCode: 1,
      message: dbFailure,
    });
    const result = run(stub);
    expect(result.status).toBe(0);
    expect(attempts()).toBe(2);
    // The failed attempt's own words stay in the log.
    expect(result.stderr).toContain("failed to download vulnerability DB");
  });

  it("retries a Java DB download failure too", () => {
    const { stub, attempts } = makeStub({
      failures: 1,
      exitCode: 1,
      message: javaDbFailure,
    });
    const result = run(stub);
    expect(result.status).toBe(0);
    expect(attempts()).toBe(2);
  });

  it("exhausts its attempts, names the fault infrastructure, and still fails", () => {
    const { stub, attempts } = makeStub({
      failures: 99,
      exitCode: 2,
      message: dbFailure,
    });
    const result = run(stub);
    expect(result.status).toBe(2);
    expect(attempts()).toBe(3);
    expect(result.stderr).toContain("infrastructure failure");
    expect(result.stderr).toContain("not a scan verdict");
  });

  it("retries an image-layer fetch refused by the image cache and succeeds", () => {
    const { stub, attempts } = makeStub({
      failures: 1,
      exitCode: 1,
      message: layerRefused,
    });
    const result = run(stub);
    expect(result.status).toBe(0);
    expect(attempts()).toBe(2);
    // The failed attempt's own words stay in the log, printed exactly.
    expect(result.stderr).toContain(layerRefused);
  });

  it("exhausts its attempts on a refused layer fetch and names the layer download", () => {
    const { stub, attempts } = makeStub({
      failures: 99,
      exitCode: 2,
      message: layerRefused,
    });
    const result = run(stub);
    expect(result.status).toBe(2);
    expect(attempts()).toBe(3);
    expect(result.stderr).toContain("infrastructure failure");
    expect(result.stderr).toContain("not a scan verdict");
    expect(result.stderr).toContain("image layer download");
    expect(result.stderr).not.toContain("vulnerability DB download failed");
  });

  it("names the database download when the database download failed", () => {
    const { stub } = makeStub({ failures: 99, exitCode: 2, message: dbFailure });
    const result = run(stub);
    expect(result.stderr).toContain("vulnerability DB download failed");
    expect(result.stderr).not.toContain("image layer download");
  });

  it.each([
    ["a layer fetch that got 404 Not Found", layerNotFound],
    ["a layer fetch that got 401 Unauthorized", layerUnauthorized],
    ["a refused connection that is not a layer fetch", refusedOnly],
  ])("fails closed on one attempt for %s", (_name, message) => {
    const { stub, attempts } = makeStub({
      failures: 99,
      exitCode: 3,
      message,
    });
    const result = run(stub);
    expect(result.status).toBe(3);
    expect(attempts()).toBe(1);
    expect(result.stderr).toContain(message);
    expect(result.stderr).not.toContain("infrastructure failure");
  });
});

describe("an image lookup refused by the image cache (#2171)", () => {
  it("retries when the remote error line ends in connection refused, and succeeds", () => {
    const { stub, attempts } = makeStub({
      failures: 1,
      exitCode: 1,
      message: lookupRefused,
    });
    const result = run(stub);
    expect(result.status).toBe(0);
    expect(attempts()).toBe(2);
    // The failed attempt's own words stay in the log, printed exactly.
    expect(result.stderr).toContain(lookupRefused);
  });

  it("makes three attempts, then fails as infrastructure with the scan's exit status", () => {
    const { stub, attempts } = makeStub({
      failures: 99,
      exitCode: 2,
      message: lookupRefused,
    });
    const result = run(stub);
    expect(result.status).toBe(2);
    expect(attempts()).toBe(3);
    expect(result.stderr).toContain("infrastructure failure");
    expect(result.stderr).toContain("not a scan verdict");
  });

  it("does not retry on the docker, containerd and podman lines alone", () => {
    // No remote line at all: only the always-present "not found" noise.
    const { stub, attempts } = makeStub({
      failures: 99,
      exitCode: 3,
      message: [lookupHead, dockerLine, containerdLine, podmanLine].join("\n"),
    });
    const result = run(stub);
    expect(result.status).toBe(3);
    expect(attempts()).toBe(1);
    expect(result.stderr).not.toContain("infrastructure failure");
  });

  it.each(["docker", "containerd", "podman"])(
    "does not retry a connection refused on the %s line when the remote error is an answer",
    (route) => {
      const lines = {
        docker: [refusedLine("docker"), containerdLine, podmanLine],
        containerd: [dockerLine, refusedLine("containerd"), podmanLine],
        podman: [dockerLine, containerdLine, refusedLine("podman")],
      }[route];
      const { stub, attempts } = makeStub({
        failures: 99,
        exitCode: 3,
        message: lookupMessage(remoteAnswer("401 Unauthorized"), lines),
      });
      const result = run(stub);
      expect(result.status).toBe(3);
      expect(attempts()).toBe(1);
      expect(result.stderr).not.toContain("infrastructure failure");
    },
  );

  it.each([
    ["a 401 Unauthorized", remoteAnswer("unexpected status code 401 Unauthorized")],
    ["a 404 Not Found", remoteAnswer("unexpected status code 404 Not Found")],
    [
      "an unknown manifest",
      '\t* remote error: MANIFEST_UNKNOWN: manifest unknown; map[Tag:1.5.5]',
    ],
  ])("does not retry when the remote error is %s, with the other lines present", (_name, remoteLine) => {
    const { stub, attempts } = makeStub({
      failures: 99,
      exitCode: 3,
      message: lookupMessage(remoteLine),
    });
    const result = run(stub);
    expect(result.status).toBe(3);
    expect(attempts()).toBe(1);
    expect(result.stderr).toContain(remoteLine);
    expect(result.stderr).not.toContain("infrastructure failure");
  });

  it("does not retry a refusal on the docker line when the remote error is a 404", () => {
    // The refusal sits on the docker line only; the remote line is an answer.
    const { stub, attempts } = makeStub({
      failures: 99,
      exitCode: 3,
      message: lookupMessage(remoteAnswer("unexpected status code 404 Not Found"), [
        `${dockerLine}: connect: connection refused`,
        containerdLine,
        podmanLine,
      ]),
    });
    const result = run(stub);
    expect(attempts()).toBe(1);
    expect(result.status).toBe(3);
  });

  it("never retries a scan verdict, even beside the lookup noise", () => {
    const { stub, attempts } = makeStub({
      failures: 99,
      exitCode: 1,
      message: `${dockerLine}\n${policyFailure}`,
    });
    const result = run(stub);
    expect(result.status).toBe(1);
    expect(attempts()).toBe(1);
    expect(result.stderr).toContain(policyFailure);
    expect(result.stderr).not.toContain("infrastructure failure");
  });
});

describe("Trivy wiring in scripts/ci/scan-image.sh", () => {
  const lines = imageScan.split("\n");

  it("routes every DB-downloading Trivy invocation through the retry wrapper", () => {
    const scanSites = lines
      .map((line, index) => ({ line, index }))
      .filter(({ line }) => /"\$\{TRIVY_IMAGE\}" (fs|image) \\/.test(line));
    expect(scanSites.length).toBe(2);
    for (const site of scanSites) {
      let start = site.index;
      while (start >= 0 && !lines[start].includes("docker run")) {
        start -= 1;
      }
      expect(
        lines[start],
        `docker run for line ${site.index + 1} must use the retry wrapper`,
      ).toContain("bash scripts/trivy-db-retry.sh docker run");
    }
  });

  it("leaves the offline version stamps unwrapped", () => {
    const versionSites = lines.filter((line) =>
      line.includes('"${TRIVY_IMAGE}" version'),
    );
    expect(versionSites.length).toBeGreaterThan(0);
    const wrapped = lines.filter(
      (line) =>
        line.includes("trivy-db-retry.sh") && line.includes('" version'),
    );
    expect(wrapped.length).toBe(0);
  });

  it("keeps the gate unweakened where the retry is introduced", () => {
    // #673: no continue-on-error, no || true anywhere in the change. The
    // wrapper and the scan invocations it guards stay fail-closed; the
    // sidecar job's pre-existing continue-on-error is #647's, not ours.
    const wrapper = readFileSync(
      new URL("./trivy-db-retry.sh", import.meta.url),
      "utf8",
    );
    expect(wrapper).not.toContain("|| true");
    for (const line of lines) {
      if (line.includes("${TRIVY_IMAGE}") || line.includes("trivy-db-retry")) {
        expect(line).not.toContain("|| true");
      }
    }
  });
});

describe("Trivy databases through the runner host's image cache (#1547)", () => {
  const ci = readFileSync(
    new URL("../.gitlab-ci.yml", import.meta.url),
    "utf8",
  ).replaceAll("\r\n", "\n");
  const block = (anchor) => {
    const start = ci.indexOf(`${anchor}: &`);
    expect(start, `${anchor} anchor`).toBeGreaterThan(-1);
    const end = ci.indexOf("\n\n", start);
    return ci.slice(start, end);
  };

  it("builds both database repositories from CI_IMAGE_CACHE_GHCR inside a job script", () => {
    const dir = block(".trivy_db_dir");
    expect(dir).toContain(
      'export TRIVY_DB_REPOSITORY="$CI_IMAGE_CACHE_GHCR/aquasecurity/trivy-db:2"',
    );
    expect(dir).toContain(
      'export TRIVY_JAVA_DB_REPOSITORY="$CI_IMAGE_CACHE_GHCR/aquasecurity/trivy-java-db:1"',
    );
    // The cache is plain HTTP.
    expect(dir).toContain("export TRIVY_INSECURE=true");
  });

  it("names neither database on ghcr.io directly nor in the variables block", () => {
    expect(ci).not.toMatch(/(?<!GHCR\/)ghcr\.io\/aquasecurity/);
    expect(ci).not.toMatch(/^ {2}TRIVY_(JAVA_)?(DB_REPOSITORY|INSECURE):/m);
  });

  it("downloads both databases through the retry wrapper, with the long timeout", () => {
    expect(ci).not.toContain("trivy_fetch");
    expect(block(".trivy_db_warm")).toContain(
      "bash scripts/trivy-db-retry.sh trivy image --download-db-only --timeout 40m",
    );
    expect(ci).toContain(
      "bash scripts/trivy-db-retry.sh trivy image --download-java-db-only --timeout 40m",
    );
  });

  it("gives supply_chain_source the bash the wrapper needs", () => {
    const job = ci.slice(ci.indexOf("\nsupply_chain_source:"));
    expect(job.slice(0, job.indexOf("\n  artifacts:"))).toContain(
      "apk_add bash nodejs",
    );
  });

  it("passes the repositories and TRIVY_INSECURE into scan-image.sh's scanner", () => {
    for (const name of [
      "TRIVY_DB_REPOSITORY",
      "TRIVY_JAVA_DB_REPOSITORY",
      "TRIVY_INSECURE",
    ]) {
      expect(imageScan.split(`  --env ${name} \\`).length - 1, name).toBe(2);
    }
  });
});

describe("Trivy wiring in the sidecar_images job", () => {
  const ci = readFileSync(
    new URL("../.gitlab-ci.yml", import.meta.url),
    "utf8",
  ).replaceAll("\r\n", "\n");
  const start = ci.search(/^sidecar_images:/m);
  expect(start, "sidecar_images job").toBeGreaterThan(-1);
  const rest = ci.slice(ci.indexOf("\n", start) + 1);
  const next = rest.search(/^[A-Za-z_.]/m);
  const jobLines = (next === -1 ? rest : rest.slice(0, next))
    .split("\n")
    .filter((line) => !/^\s*#/.test(line));

  // Each command, with its backslash-continued lines joined, so a flag on a
  // later line still belongs to the command that starts the statement.
  const commands = [];
  for (let i = 0; i < jobLines.length; i += 1) {
    let text = jobLines[i];
    while (text.trimEnd().endsWith("\\") && i + 1 < jobLines.length) {
      i += 1;
      text = `${text.trimEnd().slice(0, -1)} ${jobLines[i].trim()}`;
    }
    commands.push(text);
  }
  const scans = commands.filter(
    (text) => /\btrivy image\b/.test(text) && !/--download-/.test(text),
  );

  it("finds the image scan in the job", () => {
    expect(scans.length).toBeGreaterThan(0);
  });

  it("sends every image scan through the retry wrapper with the long timeout", () => {
    for (const text of scans) {
      expect(text).toContain("bash scripts/trivy-db-retry.sh trivy image");
      expect(text).toContain("--timeout 10m");
    }
  });

  it("does not turn a failed scan into success", () => {
    for (const text of scans) {
      expect(text).not.toContain("|| true");
    }
  });

  it("leaves trivy version unwrapped", () => {
    const versions = commands.filter((text) => /\btrivy version\b/.test(text));
    expect(versions.length).toBeGreaterThan(0);
    for (const text of versions) {
      expect(text).not.toContain("trivy-db-retry.sh");
    }
  });
});
