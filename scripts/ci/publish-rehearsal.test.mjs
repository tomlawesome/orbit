import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";

import { describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS, failOnProcessDeadline, processGuard } from "../process-budget.mjs";

/*
 * scripts/ci/publish-rehearsal.sh (#1231, architecture ruling 2026-11-27 and
 * its amendment) is the one script line of the publish_rehearsal job. It runs
 * the publish stage's real scripts, unchanged, in order, against a disposable
 * loopback registry and a throwaway key:
 *
 *   1. docker load; the disposable registry; publish-image.sh pushes sha-<commit>
 *      to it; gitlab-record-tested-image.sh records the digest the registry returned
 *   2. cosign generate-key-pair into a job-local directory, random password
 *   3. attest-tested-image.sh, COSIGN_PRIVATE_KEY at that key
 *   4. write-release-manifest.sh, ORBIT_VERSION from the image's version label,
 *      the launcher pin read by read-launcher-pin.sh (as record_image does)
 *   5. sign-release-manifest.sh, the same key
 *   6. publish-channel.sh, CI_REGISTRY_IMAGE the loopback repository,
 *      ORBIT_PUBLISH_REHEARSAL=true, ORBIT_REHEARSAL_PUBLIC_KEY the throwaway
 *      public key
 *
 * CI_COMMIT_BRANCH=preview is faked for the two scripts that need it (4 and 6)
 * and for no other.
 *
 * How it is driven, with no Docker and no network: the script is copied into a
 * scratch copy of the repository layout in which each of those step scripts is
 * a shim at its real path (scripts/ci/<name>.sh), so what is proved is which
 * real script, in which order, with which inputs; docker, crane, curl and cosign
 * are shims on PATH. The shims' outputs (a version label, a digest) are
 * assumptions about what the script reads; the assertions are on the steps.
 * What this cannot prove, and the job's first real run does: that the real
 * scripts accept these inputs, that the registry starts, that cosign signs.
 */
vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS });

const realScript = new URL("./publish-rehearsal.sh", import.meta.url).pathname;
const realCi = dirname(realScript);
const DIGEST = `sha256:${"1".repeat(64)}`;
const POLICY = `sha256:${"3".repeat(64)}`;
// The registry image the job hands the driver (amendment 2): a made-up reference, never a real digest.
const REGISTRY_IMAGE = `registry.example.test/registry:test-pin@sha256:${"5".repeat(64)}`;
const COMMIT = "a".repeat(40);
const PROJECT_REGISTRY = "registry.example.test/ai/orbit";
const LOOPBACK = /^(127\.0\.0\.1|localhost):\d+\//u;
const STEPS = [
  "publish-image",
  "gitlab-record-tested-image",
  "attest-tested-image",
  "write-release-manifest",
  "sign-release-manifest",
  "publish-channel",
];
const FIELDS = [
  "CI_COMMIT_BRANCH",
  "CI_REGISTRY_IMAGE",
  "IMAGE_TAG",
  "ORBIT_PUBLISH_REHEARSAL",
  "ORBIT_REHEARSAL_PUBLIC_KEY",
  "COSIGN_PRIVATE_KEY",
  "COSIGN_PASSWORD",
  "COSIGN_PUBLIC_KEY",
  "ORBIT_VERSION",
  "ORBIT_LAUNCHER_TAG",
  "ORBIT_LAUNCHER_COMMIT",
  "ORBIT_SBOM_FILE",
  "ORBIT_PUBLISH_DRY_RUN",
];

// A step shim: records its name, arguments, the variables above and whether the
// key files exist at that moment; fails when told to; the publish-image shim
// also reports the digest the registry "returned".
const stepShim = (name) => `#!/usr/bin/env bash
{
  printf 'step=%s\\x1f' "${name}"
  printf 'args=%s\\x1f' "$*"
  for v in ${FIELDS.join(" ")}; do printf '%s=%s\\x1f' "$v" "\${!v-}"; done
  for v in COSIGN_PRIVATE_KEY ORBIT_REHEARSAL_PUBLIC_KEY ORBIT_SBOM_FILE; do
    f="\${!v-}"
    printf 'exists_%s=%s\\x1f' "$v" "$([ -n "$f" ] && [ -f "$f" ] && echo yes || echo no)"
  done
  printf '\\x1e'
} >> "$STUB_LOG"
if [ "\${STUB_FAIL_STEP:-}" = "${name}" ]; then
  echo "shim refusal" >&2
  exit 1
fi
${
  name === "publish-image"
    ? `[ -z "\${GITHUB_OUTPUT:-}" ] || printf 'digest=%s\\n' "$STUB_DIGEST" >> "$GITHUB_OUTPUT"\nprintf 'digest=%s\\n' "$STUB_DIGEST"`
    : ""
}
exit 0
`;

// Tools on PATH. docker prints a version label for any inspect; crane a digest.
const DOCKER = `#!/usr/bin/env bash
printf 'step=docker\\x1fargs=%s\\x1e' "$*" >> "$STUB_LOG"
case "$*" in *inspect*) printf 'v0.4.8' ;; esac
# A registry container whose start fails (the call is logged first, as a real daemon would have seen it).
if [ "$1" = "run" ] && [ -n "\${STUB_DOCKER_RUN_FAIL:-}" ]; then
  echo "shim refusal: run" >&2
  exit 1
fi
exit 0
`;
const CRANE = `#!/usr/bin/env bash
printf 'step=crane\\x1fargs=%s\\x1e' "$*" >> "$STUB_LOG"
printf '%s' "$STUB_DIGEST"
exit 0
`;
const CURL = `#!/usr/bin/env bash
printf 'step=curl\\x1fargs=%s\\x1e' "$*" >> "$STUB_LOG"
exit 0
`;
// Like the real one, writes cosign.key and cosign.pub into the current directory.
const COSIGN = `#!/usr/bin/env bash
printf 'step=cosign\\x1fargs=%s\\x1fCOSIGN_PASSWORD=%s\\x1fcwd=%s\\x1e' "$*" "\${COSIGN_PASSWORD-}" "$PWD" >> "$STUB_LOG"
[ "$1" = "generate-key-pair" ] || exit 1
[ "\${STUB_FAIL_STEP:-}" = "generate-key-pair" ] && { echo "shim refusal" >&2; exit 1; }
printf 'PRIVATE-KEY-SHIM' > cosign.key
printf 'PUBLIC-KEY-SHIM' > cosign.pub
`;

function run({ failStep, sbom = false, env = {}, omit = [] } = {}) {
  const root = mkdtempSync(join(tmpdir(), "publish-rehearsal-"));
  const tmp = join(root, "..", `${root.split("/").pop()}-tmp`);
  mkdirSync(tmp);
  const put = (path, body) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), body);
    chmodSync(join(root, path), 0o755);
  };
  // The rest of scripts/ci as it is (libraries the script may source), then the
  // script itself, then each step as a shim at its real path.
  for (const file of readdirSync(realCi)) {
    if (file.endsWith(".sh")) {
      mkdirSync(join(root, "scripts", "ci"), { recursive: true });
      copyFileSync(join(realCi, file), join(root, "scripts", "ci", file));
    }
  }
  copyFileSync(new URL("../release-metadata-patterns.sh", import.meta.url), join(root, "scripts", "release-metadata-patterns.sh"));
  for (const step of [...STEPS, "start-installer-registry"]) put(`scripts/ci/${step}.sh`, stepShim(step));
  put("scripts/ci/policy-version.sh", `#!/usr/bin/env bash\nprintf '%s' '${POLICY}'\n`);
  put("bin/docker", DOCKER);
  put("bin/crane", CRANE);
  put("bin/curl", CURL);
  put("bin/cosign", COSIGN);
  put("scripts/ci/ensure-cosign.sh", `#!/usr/bin/env bash\nprintf '%s\\n' '${join(root, "bin", "cosign")}'\n`);
  put("launcher/pin.json", JSON.stringify({ tag: "v0.4.8", commit: "b".repeat(40) }));
  writeFileSync(join(root, "image.tar"), "");
  if (sbom) {
    mkdirSync(join(root, ".orbit-supply-chain"));
    writeFileSync(join(root, ".orbit-supply-chain", "image.spdx.json"), "{}");
  }
  const log = join(root, "calls.log");
  writeFileSync(log, "");
  // Variables the job would not hand the driver at all (not set to empty: absent).
  const withoutOmitted = (variables) => Object.fromEntries(Object.entries(variables).filter(([name]) => !omit.includes(name)));
  const result = failOnProcessDeadline(
    spawnSync("bash", ["scripts/ci/publish-rehearsal.sh"], {
      encoding: "utf8",
      cwd: root,
      env: withoutOmitted({
        PATH: `${join(root, "bin")}:${process.env.PATH}`,
        TMPDIR: tmp,
        HOME: tmp,
        CI_PROJECT_DIR: root,
        CI_PIPELINE_SOURCE: "merge_request_event",
        CI_COMMIT_SHA: COMMIT,
        CI_COMMIT_REF_NAME: "feature/x",
        CI_REGISTRY_IMAGE: PROJECT_REGISTRY,
        CI_REGISTRY: "registry.example.test",
        CI_PIPELINE_ID: "4242",
        CI_PIPELINE_URL: "https://gitlab.example.test/ai/orbit/-/pipelines/4242",
        ORBIT_IMAGE_TAG: "orbit:ci",
        ORBIT_IMAGE_ID: `sha256:${"4".repeat(64)}`,
        ORBIT_COSIGN: join(root, "bin", "cosign"),
        ORBIT_INSTALLER_REGISTRY_IMAGE: REGISTRY_IMAGE,
        GITHUB_OUTPUT: join(root, "github-output"),
        STUB_LOG: log,
        STUB_DIGEST: DIGEST,
        ...(failStep ? { STUB_FAIL_STEP: failStep } : {}),
        ...env,
      }),
      ...processGuard(),
    }),
    { label: "publish-rehearsal" },
  );
  const calls = () =>
    readFileSync(log, "utf8")
      .split("\x1e")
      .filter(Boolean)
      .map((call) => Object.fromEntries(call.split("\x1f").filter(Boolean).map((field) => [field.slice(0, field.indexOf("=")), field.slice(field.indexOf("=") + 1)])));
  const stepCalls = () => calls().filter((call) => STEPS.includes(call.step));
  const only = (step) => {
    const found = calls().filter((call) => call.step === step);
    expect(found, `${step} is called once`).toHaveLength(1);
    return found[0];
  };
  return { result, calls, stepCalls, only, root, tmp };
}

describe("publish-rehearsal.sh runs the six real steps", () => {
  it("passes, running each real step once, in the ruled order", () => {
    const { result, stepCalls } = run();
    expect(result.status, result.stderr).toBe(0);
    expect(stepCalls().map((call) => call.step)).toEqual(STEPS);
  });

  it("loads the image before it does anything else", () => {
    const { calls } = run();
    expect(calls()[0].step).toBe("docker");
    expect(calls()[0].args).toMatch(/^load\b/u);
  });

  it("makes the key pair after the push and the record, and before the attestation", () => {
    const { calls } = run();
    const order = calls().map((call) => (call.step === "cosign" && call.args.startsWith("generate-key-pair") ? "keygen" : call.step));
    expect(order.indexOf("keygen")).toBeGreaterThan(order.indexOf("gitlab-record-tested-image"));
    expect(order.indexOf("keygen")).toBeLessThan(order.indexOf("attest-tested-image"));
    expect(order.filter((step) => step === "keygen")).toHaveLength(1);
  });

  it("records the digest the registry returned, and hands the same one to the manifest writer", () => {
    const { only } = run();
    expect(only("gitlab-record-tested-image").args).toContain(DIGEST);
    expect(only("write-release-manifest").args).toContain(DIGEST);
  });

  it("reaches no registry but the loopback one: the project registry is in no step's arguments or variables", () => {
    const { stepCalls } = run();
    for (const call of stepCalls()) expect(JSON.stringify(call), call.step).not.toContain("registry.example.test");
  });

  it("gives the manifest writer the loopback repository, the image's own version label and the launcher pin", () => {
    const { only } = run();
    const write = only("write-release-manifest");
    expect(write.args.split(" ")[0]).toMatch(LOOPBACK);
    expect(write.ORBIT_VERSION).toBe("v0.4.8");
    expect(write.ORBIT_LAUNCHER_TAG).toBe("v0.4.8");
    expect(write.ORBIT_LAUNCHER_COMMIT).toBe("b".repeat(40));
  });
});

describe("publish-rehearsal.sh and the throwaway key", () => {
  it("attests and signs with one throwaway key, a random password, in a directory of its own outside the repository", () => {
    const { only, root } = run();
    const attest = only("attest-tested-image");
    const sign = only("sign-release-manifest");
    expect(attest.COSIGN_PRIVATE_KEY).not.toBe("");
    expect(sign.COSIGN_PRIVATE_KEY).toBe(attest.COSIGN_PRIVATE_KEY);
    expect(attest.exists_COSIGN_PRIVATE_KEY).toBe("yes");
    expect(sign.exists_COSIGN_PRIVATE_KEY).toBe("yes");
    expect(attest.COSIGN_PRIVATE_KEY.startsWith(`${root}/`), "the key is not under the repository").toBe(false);
    expect(attest.COSIGN_PASSWORD.length).toBeGreaterThanOrEqual(16);
    expect(sign.COSIGN_PASSWORD).toBe(attest.COSIGN_PASSWORD);
  });

  it("makes the key where it will be used: cosign is run in the key directory, and no key lands in the repository", () => {
    const { calls, only, root } = run();
    const keygen = calls().find((call) => call.step === "cosign");
    expect(dirname(only("attest-tested-image").COSIGN_PRIVATE_KEY)).toBe(keygen.cwd);
    expect(existsSync(join(root, "cosign.key"))).toBe(false);
    expect(existsSync(join(root, "cosign.pub"))).toBe(false);
  });

  it("publishes in rehearsal mode against the loopback repository, trusting the throwaway public key beside the private one", () => {
    const { only } = run();
    const publish = only("publish-channel");
    expect(publish.ORBIT_PUBLISH_REHEARSAL).toBe("true");
    expect(publish.CI_REGISTRY_IMAGE).toMatch(LOOPBACK);
    expect(publish.exists_ORBIT_REHEARSAL_PUBLIC_KEY).toBe("yes");
    expect(dirname(publish.ORBIT_REHEARSAL_PUBLIC_KEY)).toBe(dirname(only("sign-release-manifest").COSIGN_PRIVATE_KEY));
    expect(publish.COSIGN_PUBLIC_KEY).toBe("");
    expect(publish.ORBIT_PUBLISH_DRY_RUN).toBe("");
  });

  it("hands the attestation the SBOM when supply_chain_image ran, and none when it did not", () => {
    const withSbom = run({ sbom: true });
    expect(withSbom.only("attest-tested-image").ORBIT_SBOM_FILE).toBe(join(withSbom.root, ".orbit-supply-chain", "image.spdx.json"));
    const without = run();
    expect(without.only("attest-tested-image").ORBIT_SBOM_FILE).toBe("");
  });

  it("is not talked into a real key: an ambient key and password are not what the attestation and signature use", () => {
    const { only } = run({
      env: { COSIGN_PRIVATE_KEY: "/etc/ambient-placeholder/cosign.key", COSIGN_PASSWORD: "ambient-placeholder-password" },
    });
    for (const step of ["attest-tested-image", "sign-release-manifest"]) {
      const call = only(step);
      expect(call.COSIGN_PRIVATE_KEY, step).not.toBe("/etc/ambient-placeholder/cosign.key");
      expect(call.COSIGN_PASSWORD, step).not.toBe("ambient-placeholder-password");
      expect(call.exists_COSIGN_PRIVATE_KEY, step).toBe("yes");
    }
  });
});

describe("publish-rehearsal.sh fakes CI_COMMIT_BRANCH=preview for exactly two scripts", () => {
  it("sets it for the manifest writer and publish-channel", () => {
    const { only } = run();
    expect(only("write-release-manifest").CI_COMMIT_BRANCH).toBe("preview");
    expect(only("publish-channel").CI_COMMIT_BRANCH).toBe("preview");
  });

  it("leaves it unset for every other step", () => {
    const { stepCalls } = run();
    for (const call of stepCalls()) {
      if (["write-release-manifest", "publish-channel"].includes(call.step)) continue;
      expect(call.CI_COMMIT_BRANCH, call.step).not.toBe("preview");
    }
  });
});

describe("publish-rehearsal.sh fails closed", () => {
  for (const step of STEPS) {
    it(`stops, non-zero, naming ${step}, when it fails`, () => {
      const { result, stepCalls } = run({ failStep: step });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain(step);
      expect(stepCalls().map((call) => call.step)).toEqual(STEPS.slice(0, STEPS.indexOf(step) + 1));
    });
  }

  it("stops, non-zero, when cosign cannot make a key pair: nothing is attested, written, signed or published", () => {
    const { result, stepCalls } = run({ failStep: "generate-key-pair" });
    expect(result.status).not.toBe(0);
    expect(stepCalls().map((call) => call.step)).toEqual(["publish-image", "gitlab-record-tested-image"]);
  });
});

/*
 * Amendment 2, E: the driver still fails when it is handed no image, because a
 * green rehearsal that published nothing is what #1231 exists to stop. build_image
 * leaves a placeholder build.env with only ORBIT_IMAGE_BUILT=false (no
 * ORBIT_IMAGE_TAG) when it built nothing. The driver checks that an image was
 * built before it asks for the tag, and its message names no lane.
 */
describe("publish-rehearsal.sh handed a placeholder build.env (amendment 2 E)", () => {
  const placeholder = (extra = {}) => ({ env: { ORBIT_IMAGE_BUILT: "false", ...extra }, omit: ["ORBIT_IMAGE_TAG", "ORBIT_IMAGE_ID"] });

  it("fails, says no image was built, and does not complain about ORBIT_IMAGE_TAG", () => {
    const { result, stepCalls, calls } = run(placeholder());
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/no image was built/iu);
    expect(result.stderr).not.toContain("ORBIT_IMAGE_TAG");
    expect(stepCalls(), "no publish step ran").toEqual([]);
    expect(calls().filter((call) => call.step === "docker"), "no docker call was made").toEqual([]);
  });

  it("names no lane in the message", () => {
    const { result } = run(placeholder({ ORBIT_LANE: "ci" }));
    expect(result.stderr).not.toMatch(/lane/iu);
  });

  it("gives the same message whatever ORBIT_LANE is", () => {
    const messages = ["ci", "ignore_policy", "full", "no_change", "nightly_idle", undefined].map((lane) => {
      const { result } = run(placeholder(lane === undefined ? {} : { ORBIT_LANE: lane }));
      expect(result.status, `ORBIT_LANE=${lane}`).not.toBe(0);
      return result.stderr;
    });
    expect(new Set(messages).size, messages.join("\n---\n")).toBe(1);
  });

  it("fails the same way when the tag and image id are there as well: ORBIT_IMAGE_BUILT=false is what decides", () => {
    const { result, stepCalls } = run({ env: { ORBIT_IMAGE_BUILT: "false" } });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/no image was built/iu);
    expect(stepCalls()).toEqual([]);
  });

  it("still names the missing tag when an image was built: ORBIT_IMAGE_BUILT=true and no ORBIT_IMAGE_TAG", () => {
    const { result } = run({ env: { ORBIT_IMAGE_BUILT: "true" }, omit: ["ORBIT_IMAGE_TAG"] });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("ORBIT_IMAGE_TAG");
    expect(result.stderr).not.toMatch(/no image was built/iu);
  });
});

/*
 * Amendment 2, smaller: the registry image comes from ORBIT_INSTALLER_REGISTRY_IMAGE,
 * which the job sets from the pin it already holds, so the pin is not written a
 * third time; and the registry container is removed on exit even when its start
 * failed half-way.
 */
describe("publish-rehearsal.sh and its registry container (amendment 2)", () => {
  it("refuses to start without ORBIT_INSTALLER_REGISTRY_IMAGE, naming it: no registry is started and no publish step runs", () => {
    for (const absent of [{ omit: ["ORBIT_INSTALLER_REGISTRY_IMAGE"] }, { env: { ORBIT_INSTALLER_REGISTRY_IMAGE: "" } }]) {
      const { result, calls, stepCalls } = run(absent);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain("ORBIT_INSTALLER_REGISTRY_IMAGE");
      expect(stepCalls()).toEqual([]);
      expect(calls().filter((call) => call.step === "docker" && /^run\b/u.test(call.args)), "no container was started").toEqual([]);
    }
  });

  it("starts the registry container from exactly the image it is given", () => {
    const { calls } = run();
    const start = calls().find((call) => call.step === "docker" && /^run\b/u.test(call.args));
    expect(start, "a docker run call").toBeDefined();
    expect(start.args.split(" ")).toContain(REGISTRY_IMAGE);
  });

  it("holds no registry image digest of its own", () => {
    expect(readFileSync(realScript, "utf8")).not.toMatch(/sha256:[0-9a-f]{64}/u);
  });

  it("removes the registry container on exit when its start failed half-way", () => {
    const { result, calls, stepCalls } = run({ env: { STUB_DOCKER_RUN_FAIL: "1" } });
    expect(result.status).not.toBe(0);
    expect(stepCalls(), "no step after the failed start ran").toEqual([]);
    const docker = calls().filter((call) => call.step === "docker");
    const start = docker.find((call) => /^run\b/u.test(call.args));
    const name = /--name[= ](\S+)/u.exec(start?.args ?? "")?.[1];
    expect(name, "the container is named when it is started").toBeDefined();
    const removal = docker.find((call) => /^(?:rm|container rm)\b/u.test(call.args));
    expect(removal, "docker rm was called").toBeDefined();
    expect(removal.args.split(" ")).toContain(name);
  });

  it("removes the registry container on exit after a good run too", () => {
    const { calls } = run();
    const start = calls().find((call) => call.step === "docker" && /^run\b/u.test(call.args));
    const name = /--name[= ](\S+)/u.exec(start.args)[1];
    const removals = calls().filter((call) => call.step === "docker" && /^(?:rm|container rm)\b/u.test(call.args) && call.args.split(" ").includes(name));
    expect(removals.length).toBeGreaterThanOrEqual(1);
  });
});

describe("publish-rehearsal.sh itself", () => {
  const text = readFileSync(realScript, "utf8");

  it("is valid bash", () => {
    const parsed = spawnSync("bash", ["-n", realScript], { encoding: "utf8" });
    expect(parsed.status, parsed.stderr).toBe(0);
  });

  it("calls the publish scripts as they are: no dry-run flag and no COSIGN_PUBLIC_KEY", () => {
    expect(text).not.toContain("ORBIT_PUBLISH_DRY_RUN");
    expect(text).not.toContain("COSIGN_PUBLIC_KEY");
  });
});
