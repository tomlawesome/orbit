import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

import { NOT_UTF8_FAILURE_MESSAGE } from "./configuration-migration";
import { DEPLOYMENT_ASSETS, DEPLOYMENT_FILE_LIST, deploymentAssetSource, renderDeploymentFileList } from "./deployment-assets";
import type { EngineEvent } from "./engine-event";
import { type HostFacts, parseHostFacts } from "./host-facts";
import { type ConfigurationAnswers, type InstallContext, type InstallDependencies, runInstall } from "./install-orchestrator";
import { InstallPromptStop } from "./install-terminal";
import { scriptedTerminal } from "../../tests/support/scripted-terminal";

// The install/update engine (#1212), driven end to end against real
// directories: the deployment assets come from a fixture copy of this
// repository's own bundle, configuration is the real configure engine and
// migration, and the only seams are the ones the engine itself has -- the
// shell's Docker facts (F3), the operator's terminal (F4) and the OIDC
// transport (F5). Nothing here runs Docker, bash or a network call.

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
const DIGEST = `sha256:${"a".repeat(64)}`;
const REFERENCE = `ghcr.io/tomlawesome/orbit@${DIGEST}`;
const OLD_REFERENCE = `ghcr.io/tomlawesome/orbit@sha256:${"9".repeat(64)}`;
const VALID_DISCOVERY = JSON.stringify({
  issuer: "https://issuer.example.invalid",
  authorization_endpoint: "https://issuer.example.invalid/authorize",
  token_endpoint: "https://issuer.example.invalid/token",
  jwks_uri: "https://issuer.example.invalid/jwks",
});

const sandboxes: string[] = [];
afterEach(() => {
  for (const sandbox of sandboxes.splice(0)) rmSync(sandbox, { recursive: true, force: true });
});

function sandbox(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  sandboxes.push(dir);
  return dir;
}

/** A copy of the image's /opt/orbit/deploy: the nine assets, plus something outside the allowlist. */
function assetsRoot(): string {
  const root = sandbox("orbit-install-assets-");
  for (const asset of DEPLOYMENT_ASSETS) {
    mkdirSync(dirname(join(root, asset)), { recursive: true });
    copyFileSync(join(repoRoot, deploymentAssetSource(asset)), join(root, asset));
    chmodSync(join(root, asset), 0o755);
  }
  writeFileSync(join(root, "not-on-the-allowlist.txt"), "never installed\n");
  return root;
}

const b64 = (value: string) => Buffer.from(value, "utf8").toString("base64");

interface VolumeFacts {
  name: string;
  labels: string | null;
  containers: string | null;
}

function facts(options: { basename?: string; targetFolder?: string; targetFolderLogical?: string; workingDirs?: Array<[string, string | null]>; volumes?: VolumeFacts[]; projects?: Array<[string, string | null]>; images?: Array<[string, string | null]> } = {}): HostFacts {
  const volumes = options.volumes ?? [];
  return parseHostFacts(
    JSON.stringify({
      targetBasename: b64(options.basename ?? "household"),
      ...(options.targetFolder === undefined ? {} : { targetFolder: b64(options.targetFolder) }),
      ...(options.targetFolderLogical === undefined ? {} : { targetFolderLogical: b64(options.targetFolderLogical) }),
      ...(options.workingDirs === undefined
        ? {}
        : { workingDirs: options.workingDirs.map(([label, physical]) => ({ label: b64(label), exists: physical !== null, physical: physical === null ? null : b64(physical) })) }),
      cosignUsable: false,
      imageVersion: "v1.2.3",
      imageRevision: "b".repeat(40),
      appliedDigest: DIGEST,
      volumeList: b64(volumes.map((volume) => volume.name).join("\n")),
      volumes: volumes.map((volume) => ({
        name: b64(volume.name),
        labels: volume.labels === null ? null : b64(volume.labels),
        containers: volume.containers === null ? null : b64(volume.containers),
      })),
      projects: (options.projects ?? []).map(([name, containers]) => ({ name: b64(name), containers: containers === null ? null : b64(containers) })),
      images: (options.images ?? []).map(([container, image]) => ({ container: b64(container), image: image === null ? null : b64(image) })),
    }),
  );
}

/** The facts for an update whose own volume is proven: one orbit-db and one orbit-app container in its project, the app on the recorded image. */
function provenVolumeFacts(project: string, recordedImage: string): HostFacts {
  return facts({
    volumes: [{ name: `${project}_orbit-db-data`, labels: `${project}|orbit-db-data`, containers: `${"c".repeat(12)}|${project}|orbit-db` }],
    projects: [[project, `${"c".repeat(12)}|${project}|orbit-db\n${"d".repeat(12)}|${project}|orbit-app`]],
    images: [["d".repeat(12), recordedImage]],
  });
}

const ENV_LOCAL = ["APP_URL=https://orbit.example.invalid", "ORBIT_AUTH_OIDC=false", ""].join("\n");
const ENV_OIDC = [
  "APP_URL=https://orbit.example.invalid",
  "ORBIT_AUTH_OIDC=true",
  "OIDC_ISSUER=https://issuer.example.invalid",
  "OIDC_CLIENT_ID=orbit-client",
  "OIDC_CALLBACK_URL=https://orbit.example.invalid/api/auth/callback",
  "OIDC_CLIENT_SECRET_FILE=/run/orbit-secrets/orbit-oidc-client-secret",
  "",
].join("\n");

/** is_preprovisioned_input's exact shape (guarantee #6). */
function preprovisioned(env: string = ENV_LOCAL): string {
  const target = sandbox("orbit-install-target-");
  writeFileSync(join(target, ".env-orbit"), env, { mode: 0o600 });
  mkdirSync(join(target, ".orbit-secrets"), { mode: 0o700 });
  writeFileSync(join(target, ".orbit-secrets", "oidc-client-secret"), "s3cr3t", { mode: 0o600 });
  return target;
}

/** A recognised deployment that an earlier install left behind, on the old image. */
function recognised(extraEnv: string[] = []): string {
  const target = sandbox("orbit-install-target-");
  writeFileSync(join(target, "docker-compose.yml"), readFileSync(join(repoRoot, "docker-compose.yml")));
  writeFileSync(
    join(target, ".env-orbit"),
    [`ORBIT_IMAGE=${OLD_REFERENCE}`, "ORBIT_CONFIG_SCHEMA_VERSION=1", "COMPOSE_PROJECT_NAME=orbit", ...ENV_LOCAL.trim().split("\n"), ...extraEnv, ""].join("\n"),
    { mode: 0o600 },
  );
  mkdirSync(join(target, ".orbit-secrets"), { mode: 0o700 });
  for (const name of ["session-secret", "postgres-password", "document-kek"]) {
    writeFileSync(join(target, ".orbit-secrets", name), `${"e".repeat(64)}\n`, { mode: 0o600 });
  }
  return target;
}

function snapshot(dir: string): Record<string, string> {
  const result: Record<string, string> = {};
  const walk = (relative: string) => {
    for (const entry of readdirSync(join(dir, relative)).sort()) {
      const path = join(relative, entry);
      const stat = lstatSync(join(dir, path));
      if (stat.isDirectory()) {
        result[`${path}/`] = (stat.mode & 0o777).toString(8);
        walk(path);
      } else {
        result[path] = `${(stat.mode & 0o777).toString(8)}:${readFileSync(join(dir, path), "utf8")}`;
      }
    }
  };
  walk("");
  return result;
}

const noAnswers: ConfigurationAnswers = {
  guidedInit: () => {
    throw new InstallPromptStop(1, "no terminal");
  },
  oidcSecret: () => {
    throw new InstallPromptStop(1, "no terminal");
  },
};

function discoveryFetch(body = VALID_DISCOVERY, status = 200): typeof fetch {
  return async () => new Response(body, { status });
}

async function run(target: string, overrides: Partial<InstallContext> = {}, dependencies: Partial<InstallDependencies> = {}) {
  const events: EngineEvent[] = [];
  const said: string[] = [];
  const context: InstallContext = {
    targetDir: target,
    requestedAction: undefined,
    plainMode: false,
    interactive: false,
    resolvedReference: REFERENCE,
    channel: "latest",
    facts: facts(),
    assetsRoot: assetsRoot(),
    ...overrides,
  };
  const outcome = await runInstall(
    context,
    { answers: noAnswers, fetchImpl: discoveryFetch(), capacity: () => "sufficient", say: (line) => said.push(line), ...dependencies },
    (event) => events.push(event),
  );
  return { outcome, events, said, context };
}

const eventKey = (event: EngineEvent) => `${event.phase} ${event.component} ${event.state} ${event.reason} ${event.action}`;

describe("runInstall: success", () => {
  it("installs a pre-provisioned target unattended: assets from the image, secrets, migration, digest (#6, #42, #45, #53)", async () => {
    const target = preprovisioned();
    const { outcome, events } = await run(target);

    expect(outcome).toEqual({ status: "ok", fresh: true, selectedProfile: "standard", modelPullRequested: false, scanner: "on", databaseVolume: undefined, recreate: false });
    for (const asset of DEPLOYMENT_ASSETS) {
      expect(readFileSync(join(target, asset)).equals(readFileSync(join(repoRoot, deploymentAssetSource(asset)))), `${asset} is not byte-identical to the image copy`).toBe(true);
      expect(statSync(join(target, asset)).mode & 0o777, asset).toBe(asset === "update.sh" ? 0o755 : 0o644);
    }
    expect(existsSync(join(target, "not-on-the-allowlist.txt"))).toBe(false);
    const env = readFileSync(join(target, ".env-orbit"), "utf8");
    expect(env.match(/^ORBIT_IMAGE=.*$/gm)).toEqual([`ORBIT_IMAGE=${REFERENCE}`]);
    expect(env).toContain("ORBIT_CONFIG_SCHEMA_VERSION=1\n");
    expect(env).toContain("ORBIT_CONFIG_APPLIED_VERSION=v1.2.3\n");
    expect(env).toContain(`ORBIT_CONFIG_APPLIED_DIGEST=${DIGEST}\n`);
    for (const secret of ["session-secret", "postgres-password", "document-kek"]) {
      expect(statSync(join(target, ".orbit-secrets", secret)).mode & 0o777).toBe(0o600);
    }
    expect(events.map(eventKey)).toEqual([
      "assets assets starting assets-verified fetch",
      "assets assets completed assets-verified fetch",
      "configuration configuration starting configuration-migration configure",
      "configuration configuration running configuration-migration verify",
      "configuration configuration completed configuration-migration verify",
      "oidc oidc skipped provider-discovery skip",
    ]);
    // Nothing but the deployment is left in the target: no staging, scratch or lock.
    expect(readdirSync(target).filter((entry) => entry.startsWith(".orbit-")).sort()).toEqual([".orbit-files", ".orbit-secrets"]);
  });

  it("names a fresh install's Compose project from the bundled docker-compose.yml, not the directory (#999)", async () => {
    const target = preprovisioned();
    await run(target, { facts: facts({ basename: "household" }) });
    expect(readFileSync(join(target, ".env-orbit"), "utf8")).toContain("COMPOSE_PROJECT_NAME=orbit\n");
  });

  it("verifies OIDC discovery in the engine when the deployment turned a provider on (#25-27, F5)", async () => {
    const target = preprovisioned(ENV_OIDC);
    const { outcome, events } = await run(target);
    expect(outcome).toMatchObject({ status: "ok" });
    expect(events.map(eventKey)).toContain("oidc oidc completed provider-discovery verify");
  });

  it("updates a recognised deployment on its proven volume, preserving the profile and every secret (#13, #19)", async () => {
    const target = recognised(["COMPOSE_PROFILES=processing", "TIKA_URL=http://orbit-tika:9998"]);
    const secretsBefore = snapshot(join(target, ".orbit-secrets"));
    const { outcome } = await run(target, { facts: provenVolumeFacts("orbit", OLD_REFERENCE) });

    expect(outcome).toEqual({ status: "ok", fresh: false, selectedProfile: "processing", modelPullRequested: false, scanner: "on", databaseVolume: "orbit_orbit-db-data", recreate: false, droppedServices: ["orbit-ollama"] });
    const after = snapshot(join(target, ".orbit-secrets"));
    for (const [path, value] of Object.entries(secretsBefore)) expect(after[path]).toBe(value);
    expect(readFileSync(join(target, ".env-orbit"), "utf8")).toContain(`ORBIT_IMAGE=${REFERENCE}\n`);
  });

  // #1999: a deployment already on a local-model profile keeps running and keeps updating, services unchanged. It is
  // set up in the fixture, never through the wizard.
  it.each([
    ["ai", ["COMPOSE_PROFILES=ai", "OLLAMA_MODEL=llama3.2:3b"]],
    ["full", ["COMPOSE_PROFILES=processing,ai", "TIKA_URL=http://orbit-tika:9998", "OLLAMA_MODEL=llama3.2:3b"]],
  ])("updates a deployment already on the %s profile, leaving COMPOSE_PROFILES, TIKA_URL and OLLAMA_MODEL as they were (#1999)", async (profile, lines) => {
    const target = recognised(lines);
    const keys = ["COMPOSE_PROFILES", "TIKA_URL", "OLLAMA_MODEL"];
    const wanted = (text: string) => text.split("\n").filter((line) => keys.some((key) => line.startsWith(`${key}=`)));
    const before = wanted(readFileSync(join(target, ".env-orbit"), "utf8"));
    const { outcome } = await run(target, { facts: provenVolumeFacts("orbit", OLD_REFERENCE) });
    expect(outcome).toMatchObject({ status: "ok", fresh: false, selectedProfile: profile, modelPullRequested: false });
    // The local model server is never among the services an update stops and removes.
    expect((outcome as { droppedServices?: string[] }).droppedServices ?? []).not.toContain("orbit-ollama");
    const after = readFileSync(join(target, ".env-orbit"), "utf8");
    expect(wanted(after)).toEqual(before);
    expect(after).toContain("OLLAMA_MODEL=llama3.2:3b\n");
    expect(after).toContain(`ORBIT_IMAGE=${REFERENCE}\n`);
  });

  // #1770: update.sh is the one asset an operator runs as ./update.sh.
  it("installs update.sh executable (0755) and every other asset at 0644 on a fresh install (#1770)", async () => {
    const target = preprovisioned();
    const { outcome } = await run(target);
    expect(outcome).toMatchObject({ status: "ok", fresh: true });
    expect(statSync(join(target, "update.sh")).mode & 0o777).toBe(0o755);
    for (const asset of DEPLOYMENT_ASSETS.filter((name) => name !== "update.sh")) {
      expect(statSync(join(target, asset)).mode & 0o777, asset).toBe(0o644);
    }
  });

  it("replaces an older, non-executable update.sh on an update with this release's copy at 0755 (#1770)", async () => {
    const target = recognised();
    writeFileSync(join(target, "update.sh"), "#!/usr/bin/env bash\n# an older update.sh\n", { mode: 0o644 });
    const { outcome } = await run(target, { facts: provenVolumeFacts("orbit", OLD_REFERENCE) });
    expect(outcome).toMatchObject({ status: "ok", fresh: false });
    expect(readFileSync(join(target, "update.sh")).equals(readFileSync(join(repoRoot, "scripts", "update.sh")))).toBe(true);
    expect(statSync(join(target, "update.sh")).mode & 0o777).toBe(0o755);
    expect(statSync(join(target, "docker-compose.yml")).mode & 0o777).toBe(0o644);
  });

  it("puts the previous update.sh back, content and mode, when an update rolls back (#1770)", async () => {
    const target = recognised();
    writeFileSync(join(target, "update.sh"), "#!/usr/bin/env bash\n# an older update.sh\n", { mode: 0o644 });
    writeFileSync(join(target, ".env-orbit"), "not an assignment\n", { mode: 0o600 });
    const before = snapshot(target);
    const { outcome } = await run(target);
    expect(outcome).toMatchObject({ status: "failed" });
    expect(snapshot(target)).toEqual(before);
  });
});

// #1496: .orbit-files, the list of what Orbit installed, goes in with the
// assets inside the same transaction and is read by the launcher's Remove.
describe("runInstall: the .orbit-files list (#1496)", () => {
  it("writes it on a pre-provisioned unattended install, at 0644, with the rendered list", async () => {
    const target = preprovisioned();
    const { outcome } = await run(target);
    expect(outcome).toMatchObject({ status: "ok", fresh: true });
    expect(existsSync(join(target, DEPLOYMENT_FILE_LIST))).toBe(true);
    expect(statSync(join(target, DEPLOYMENT_FILE_LIST)).mode & 0o777).toBe(0o644);
    expect(readFileSync(join(target, DEPLOYMENT_FILE_LIST), "utf8")).toBe(renderDeploymentFileList(DEPLOYMENT_ASSETS));
  });

  it("rewrites a stale one on an update", async () => {
    const target = recognised();
    writeFileSync(join(target, DEPLOYMENT_FILE_LIST), "# stale\nold-file\n", { mode: 0o600 });
    const { outcome } = await run(target, { facts: provenVolumeFacts("orbit", OLD_REFERENCE) });
    expect(outcome).toMatchObject({ status: "ok", fresh: false });
    expect(readFileSync(join(target, DEPLOYMENT_FILE_LIST), "utf8")).toBe(renderDeploymentFileList(DEPLOYMENT_ASSETS));
    expect(statSync(join(target, DEPLOYMENT_FILE_LIST)).mode & 0o777).toBe(0o644);
  });

  it("leaves no .orbit-files after a rolled-back install", async () => {
    const target = preprovisioned("ORBIT_AUTH_OIDC=false\n");
    const { outcome } = await run(target);
    expect(outcome).toMatchObject({ status: "failed" });
    expect(existsSync(join(target, DEPLOYMENT_FILE_LIST))).toBe(false);
  });

  it("puts a previous .orbit-files back when an update rolls back", async () => {
    const target = recognised();
    writeFileSync(join(target, DEPLOYMENT_FILE_LIST), "# previous\n", { mode: 0o644 });
    writeFileSync(join(target, ".env-orbit"), "not an assignment\n", { mode: 0o600 });
    const { outcome } = await run(target);
    expect(outcome).toMatchObject({ status: "failed" });
    expect(readFileSync(join(target, DEPLOYMENT_FILE_LIST), "utf8")).toBe("# previous\n");
  });
});

describe("runInstall: target and action (guarantees #7, #21)", () => {
  it("refuses an unrecognisable directory, changing nothing", async () => {
    const target = sandbox("orbit-install-target-");
    writeFileSync(join(target, "notes.txt"), "mine\n");
    const { outcome } = await run(target);
    expect(outcome).toMatchObject({ status: "failed", phase: "host", reason: "docker-host" });
    expect(readdirSync(target)).toEqual(["notes.txt"]);
  });

  it("refuses an update whose optional-service configuration matches no supported profile (#23)", async () => {
    const target = recognised(["COMPOSE_PROFILES=ai"]);
    const before = snapshot(target);
    const { outcome } = await run(target, { facts: provenVolumeFacts("orbit", OLD_REFERENCE) });
    expect(outcome).toMatchObject({ status: "failed", phase: "host", message: "The existing optional-service configuration is unsupported or ambiguous." });
    expect(snapshot(target)).toEqual(before);
  });

  // An open document-key rotation (the .orbit-secrets/document-kek-next
  // overlay) must be finished or aborted before anything else changes the
  // deployment (#1316).
  it("refuses an update while a document-key rotation is open, before any file changes (#1316)", async () => {
    const target = recognised();
    writeFileSync(join(target, ".orbit-secrets", "document-kek-next"), `${"f".repeat(64)}\n`, { mode: 0o600 });
    const before = snapshot(target);
    const { outcome } = await run(target, { facts: provenVolumeFacts("orbit", OLD_REFERENCE) });

    expect(outcome.status).toBe("failed");
    const message = outcome.status === "failed" ? outcome.message : "";
    expect(message).toMatch(/document-key rotation is open/i);
    expect(message).toMatch(/finish/i);
    expect(message).toMatch(/rewrap/i);
    expect(message).toMatch(/overlay/i);
    expect(message).toMatch(/abort/i);
    expect(snapshot(target)).toEqual(before);
  });

  it("refuses an explicit install over a recognised deployment, and an explicit update of an empty target", async () => {
    expect((await run(recognised(), { requestedAction: "install" })).outcome).toMatchObject({
      status: "failed",
      message: "Install requires an empty target or safe pre-provisioned bootstrap; use Update for a recognized deployment.",
    });
    expect((await run(sandbox("orbit-install-target-"), { requestedAction: "update" })).outcome).toMatchObject({
      status: "failed",
      message: "Update requires a recognized existing Orbit deployment.",
    });
  });

  it("signposts repair from the menu and changes nothing (#22)", async () => {
    const target = sandbox("orbit-install-target-");
    const { outcome, events } = await run(target, { interactive: true }, { terminal: scriptedTerminal(["repair"]) });
    expect(outcome).toEqual({ status: "repair" });
    expect(events.map(eventKey)).toEqual(["rollback installer blocked repair-unavailable repair"]);
    expect(readdirSync(target)).toEqual([]);
  });

  it("treats Exit on the menu as the operator declining (130)", async () => {
    const { outcome } = await run(sandbox("orbit-install-target-"), { interactive: true }, { terminal: scriptedTerminal(["exit"]) });
    expect(outcome).toMatchObject({ status: "stopped", exitCode: 130 });
  });

  it("asks no question in plain mode, even at a terminal", async () => {
    const terminal = scriptedTerminal([]);
    const { outcome } = await run(preprovisioned(), { interactive: true, plainMode: true }, { terminal });
    expect(outcome.status).toBe("ok");
    expect(terminal.output()).toBe("");
  });
});

describe("runInstall: database volume safety from the shell's facts (#13-18, F3)", () => {
  it("refuses a fresh install whose own volume already exists, naming it and the removal command", async () => {
    const { outcome } = await run(preprovisioned(), {
      facts: facts({ volumes: [{ name: "orbit_orbit-db-data", labels: "orbit|orbit-db-data", containers: "" }] }),
    });
    expect(outcome).toMatchObject({ status: "failed", phase: "host" });
    if (outcome.status === "failed") expect(outcome.message).toContain("docker volume rm -- orbit_orbit-db-data");
  });

  it("ignores another project's volume on a fresh install (#1239)", async () => {
    const { outcome } = await run(preprovisioned(), {
      facts: facts({ volumes: [{ name: "other_orbit-db-data", labels: "other|orbit-db-data", containers: "" }] }),
    });
    expect(outcome.status).toBe("ok");
  });

  it("fails closed when a fact the proof needs is missing, as a failed docker call did (#14)", async () => {
    const target = recognised();
    const before = snapshot(target);
    const { outcome } = await run(target, {
      facts: facts({ volumes: [{ name: "orbit_orbit-db-data", labels: "orbit|orbit-db-data", containers: null }] }),
    });
    expect(outcome).toMatchObject({ status: "failed", message: "Could not verify the existing Orbit database volume ownership; refusing to start Compose." });
    expect(snapshot(target)).toEqual(before);
  });

  // #1570: an update refused because the volume's ownership was not proven says
  // which proof failed and what to do, and its next action is not "retry".
  const DB_LINE = `${"c".repeat(12)}|orbit|orbit-db`;
  const APP_LINE = `${"d".repeat(12)}|orbit|orbit-app`;
  const SECOND_DB_LINE = `${"e".repeat(12)}|orbit|orbit-db`;
  const SECOND_APP_LINE = `${"f".repeat(12)}|orbit|orbit-app`;
  const OTHER_IMAGE = `ghcr.io/tomlawesome/orbit@sha256:${"7".repeat(64)}`;

  function ownershipFacts(options: { dbLines?: string; projectLines?: string; image?: string }): HostFacts {
    return facts({
      volumes: [{ name: "orbit_orbit-db-data", labels: "orbit|orbit-db-data", containers: options.dbLines ?? DB_LINE }],
      projects: [["orbit", options.projectLines ?? `${DB_LINE}\n${APP_LINE}`]],
      images: [["d".repeat(12), options.image ?? OLD_REFERENCE]],
    });
  }

  it.each([
    ["a container that is not the database mounts the volume", ownershipFacts({ dbLines: `${"c".repeat(12)}|orbit|some-other-service` }), /some-other-service/],
    ["no orbit-db container uses the volume", ownershipFacts({ dbLines: "" }), /orbit-db/],
    ["two orbit-db containers use the volume", ownershipFacts({ dbLines: `${DB_LINE}\n${SECOND_DB_LINE}` }), /orbit-db/],
    ["the project has no orbit-app container", ownershipFacts({ projectLines: DB_LINE }), /orbit-app/],
    ["the project has two orbit-app containers", ownershipFacts({ projectLines: `${DB_LINE}\n${APP_LINE}\n${SECOND_APP_LINE}` }), /orbit-app/],
    ["the app container runs another image than ORBIT_IMAGE", ownershipFacts({ image: OTHER_IMAGE }), /ORBIT_IMAGE/],
  ])("an update refuses with its own message and a next action that is not retry when %s (#1570)", async (_name, hostFacts, fact) => {
    const target = recognised();
    const before = snapshot(target);
    const { outcome } = await run(target, { facts: hostFacts });
    expect(outcome).toMatchObject({ status: "failed", phase: "host" });
    if (outcome.status === "failed") {
      expect(outcome.message).toMatch(fact);
      expect(outcome.message).not.toContain("Could not prove that the existing Orbit database volume belongs to this Orbit deployment");
      expect(outcome.action).not.toBe("retry");
    }
    expect(snapshot(target)).toEqual(before);
  });

  // A plain `docker run` container on the volume has no Compose labels at all
  // (`<id>|||`): it is a foreign container, named by its id.
  it("an update refuses, naming a label-less container by its id, when a plain docker run container mounts the volume (#1570)", async () => {
    const target = recognised();
    const before = snapshot(target);
    const { outcome } = await run(target, { facts: ownershipFacts({ dbLines: `${"e".repeat(12)}|||` }) });
    expect(outcome).toMatchObject({ status: "failed", phase: "host", reason: "docker-host", action: "abort" });
    if (outcome.status === "failed") {
      expect(outcome.message).toContain("eeeeeeeeeeee");
      expect(outcome.message).not.toContain('""');
    }
    expect(snapshot(target)).toEqual(before);
  });

  // The containers' working_dir label rides on the container lines; the
  // folders the update runs in ride on the facts (physical, and logical).
  function folderFacts(label: string, folders: { targetFolder: string; targetFolderLogical?: string; workingDirs?: Array<[string, string | null]> }): HostFacts {
    return facts({
      ...folders,
      volumes: [{ name: "orbit_orbit-db-data", labels: "orbit|orbit-db-data", containers: `${DB_LINE}|${label}` }],
      projects: [["orbit", `${DB_LINE}|${label}\n${APP_LINE}|${label}`]],
      images: [["d".repeat(12), OLD_REFERENCE]],
    });
  }

  it("an update refuses, naming the other folder and sending the operator there, when the containers belong to another folder (#1570)", async () => {
    const target = recognised();
    const before = snapshot(target);
    const { outcome } = await run(target, { facts: folderFacts("/srv/old-orbit", { targetFolder: "/srv/orbit" }) });
    expect(outcome).toMatchObject({ status: "failed", phase: "host" });
    if (outcome.status === "failed") {
      expect(outcome.message).toContain("/srv/old-orbit");
      expect(outcome.message).toMatch(/run the update (?:there|in)/i);
      expect(outcome.message).not.toMatch(/docker[ -]compose/i);
      expect(outcome.action).not.toBe("retry");
    }
    expect(snapshot(target)).toEqual(before);
  });

  it.each([
    ["the logical path while the physical one differs", "/srv/orbit"],
    ["the physical path", "/mnt/data/orbit"],
    ["the logical path with a trailing slash", "/srv/orbit/"],
  ])("an update in a symlinked folder is proven when the label is %s (#1570)", async (_name, label) => {
    const { outcome } = await run(recognised(), { facts: folderFacts(label, { targetFolder: "/mnt/data/orbit", targetFolderLogical: "/srv/orbit" }) });
    expect(outcome.status).toBe("ok");
  });

  it("an update in a symlinked folder is refused as another folder when the label matches neither path (#1570)", async () => {
    const { outcome } = await run(recognised(), { facts: folderFacts("/srv/old-orbit", { targetFolder: "/mnt/data/orbit", targetFolderLogical: "/srv/orbit" }) });
    expect(outcome).toMatchObject({ status: "failed", phase: "host" });
    if (outcome.status === "failed") {
      expect(outcome.message).toContain("/srv/old-orbit");
      expect(outcome.action).not.toBe("retry");
    }
  });

  it("an update with a fully matching volume is still proven (#1570)", async () => {
    const { outcome } = await run(recognised(), { facts: ownershipFacts({}) });
    expect(outcome.status).toBe("ok");
  });

  // #1570 (review): the shell reports, per working_dir label, whether the folder
  // exists and its physical path (workingDirs); a moved folder is not another one.
  it("an update from a moved folder is proven when the label names a folder that no longer exists (#1570)", async () => {
    const target = recognised();
    const { outcome } = await run(target, {
      facts: folderFacts("/srv/before-the-move", { targetFolder: "/srv/orbit", targetFolderLogical: "/srv/orbit", workingDirs: [["/srv/before-the-move", null]] }),
      requestedFolderMoved: "recreate",
    } as Partial<InstallContext>);
    expect(outcome).toMatchObject({ status: "ok", recreate: true });
  });

  it("an update from a moved folder still refuses on another proof (#1570)", async () => {
    const target = recognised();
    const before = snapshot(target);
    const hostFacts = facts({
      targetFolder: "/srv/orbit",
      targetFolderLogical: "/srv/orbit",
      workingDirs: [["/srv/before-the-move", null]],
      volumes: [{ name: "orbit_orbit-db-data", labels: "orbit|orbit-db-data", containers: `${DB_LINE}|/srv/before-the-move` }],
      projects: [["orbit", `${DB_LINE}|/srv/before-the-move\n${APP_LINE}|/srv/before-the-move`]],
      images: [["d".repeat(12), OTHER_IMAGE]],
    });
    const { outcome } = await run(target, { facts: hostFacts });
    expect(outcome).toMatchObject({ status: "failed", phase: "host" });
    if (outcome.status === "failed") {
      expect(outcome.message).toMatch(/ORBIT_IMAGE/);
      expect(outcome.message).not.toContain("/srv/before-the-move");
      expect(outcome.message).not.toMatch(/recreat/i);
      expect(outcome.message).not.toMatch(/docker[ -]compose/i);
      expect(outcome.action).not.toBe("retry");
    }
    expect(snapshot(target)).toEqual(before);
  });

  it("an update through another symlink to the same folder is proven when the label's physical path is the folder's (#1570)", async () => {
    const { outcome } = await run(recognised(), {
      facts: folderFacts("/home/owner/orbit-link", {
        targetFolder: "/mnt/data/orbit",
        targetFolderLogical: "/srv/orbit",
        workingDirs: [["/home/owner/orbit-link", "/mnt/data/orbit"]],
      }),
    });
    expect(outcome.status).toBe("ok");
  });

  it("an update refuses, naming the folder, when the label names a folder that exists elsewhere (#1570)", async () => {
    const target = recognised();
    const before = snapshot(target);
    const { outcome } = await run(target, {
      facts: folderFacts("/srv/old-orbit", { targetFolder: "/mnt/data/orbit", targetFolderLogical: "/srv/orbit", workingDirs: [["/srv/old-orbit", "/srv/old-orbit"]] }),
    });
    expect(outcome).toMatchObject({ status: "failed", phase: "host" });
    if (outcome.status === "failed") {
      expect(outcome.message).toContain("/srv/old-orbit");
      expect(outcome.message).not.toMatch(/docker[ -]compose/i);
      expect(outcome.action).not.toBe("retry");
    }
    expect(snapshot(target)).toEqual(before);
  });

  it("an image-mismatch refusal says what to compare and never claims that stopping the container recreates it (#1570)", async () => {
    const { outcome } = await run(recognised(), { facts: ownershipFacts({ image: OTHER_IMAGE }) });
    expect(outcome).toMatchObject({ status: "failed", phase: "host" });
    if (outcome.status === "failed") {
      expect(outcome.message).toMatch(/compare[^.]*image[^.]*ORBIT_IMAGE[^.]*\.env-orbit/i);
      expect(outcome.message).not.toMatch(/recreat/i);
      expect(outcome.message).not.toMatch(/docker[ -]compose/i);
    }
  });
});

describe("runInstall: deployment assets from the image (F2, #42, #45)", () => {
  it.each([
    ["missing", (root: string) => rmSync(join(root, "config/tika-config.json")), "Bundled config/tika-config.json is not a regular file."],
    ["a symlink", (root: string) => {
      rmSync(join(root, "scripts/repair.sh"));
      symlinkSync("/etc/passwd", join(root, "scripts/repair.sh"));
    }, "Bundled scripts/repair.sh is not a regular file."],
    ["empty", (root: string) => writeFileSync(join(root, "docker-compose.mail.yml"), ""), "Bundled docker-compose.mail.yml is empty."],
    ["a directory", (root: string) => {
      rmSync(join(root, "scripts/backup.sh"));
      mkdirSync(join(root, "scripts/backup.sh"));
    }, "Bundled scripts/backup.sh is not a regular file."],
  ])("refuses a bundle whose asset is %s, before touching the target", async (_label, damage, message) => {
    const target = preprovisioned();
    const before = snapshot(target);
    const root = assetsRoot();
    damage(root);
    const { outcome } = await run(target, { assetsRoot: root });
    expect(outcome).toMatchObject({ status: "failed", phase: "assets", reason: "image-registry", message });
    expect(snapshot(target)).toEqual(before);
  });
});

describe("runInstall: refusals inside the transaction roll back (#11, #56)", () => {
  it("refuses an unattended run with required fields missing, printing the remediation guidance (#24)", async () => {
    const target = preprovisioned("ORBIT_AUTH_OIDC=false\n");
    const before = snapshot(target);
    const { outcome } = await run(target);
    expect(outcome).toMatchObject({
      status: "failed",
      phase: "configuration",
      reason: "configuration-failure",
      action: "retry",
      message: "Required configuration fields require attention; refusing to start Compose.",
    });
    if (outcome.status === "failed") expect(outcome.guidance?.[0]).toMatch(/^Orbit installer: configuration fields requiring attention: /);
    expect(snapshot(target)).toEqual(before);
  });

  it("reports the retired ORBIT_SECRETS_DIR setting of a recognised update in the failure message, and rolls back (#1316)", async () => {
    const target = recognised(["ORBIT_SECRETS_DIR=/srv/secrets"]);
    const before = snapshot(target);
    const { outcome } = await run(target, { facts: provenVolumeFacts("orbit", OLD_REFERENCE) });
    expect(outcome).toMatchObject({ status: "failed", phase: "configuration", reason: "configuration-failure" });
    if (outcome.status === "failed") expect(outcome.message).toContain("ORBIT_SECRETS_DIR");
    expect(snapshot(target)).toEqual(before);
  });

  it("rolls back on an unavailable provider, with its own reason (#25)", async () => {
    const target = preprovisioned(ENV_OIDC);
    const before = snapshot(target);
    const { outcome } = await run(target, {}, { fetchImpl: async () => Promise.reject(new Error("offline")) });
    expect(outcome).toMatchObject({ status: "failed", phase: "oidc", reason: "provider-unavailable", action: "retry" });
    expect(snapshot(target)).toEqual(before);
  });

  it("hands the launcher its tree once, before rolling back, on a configuration failure such as a non-2xx discovery answer (#1225)", async () => {
    const target = preprovisioned(ENV_OIDC);
    const before = snapshot(target);
    let handedOver = 0;
    let targetAtHandOver: Record<string, string> | undefined;
    const { outcome } = await run(target, {}, {
      fetchImpl: discoveryFetch("not here", 404),
      onConfigurationFailure: () => {
        handedOver += 1;
        targetAtHandOver = snapshot(target);
      },
    });
    expect(outcome).toMatchObject({ status: "failed", phase: "oidc", reason: "configuration-failure" });
    expect(handedOver).toBe(1);
    // Called while the transaction still held the run's changes: before the rollback.
    expect(targetAtHandOver).not.toEqual(before);
    expect(snapshot(target)).toEqual(before);
  });

  it("never offers the launcher tree for a failure that is not a configuration failure", async () => {
    let handedOver = 0;
    const { outcome } = await run(preprovisioned(ENV_OIDC), {}, {
      fetchImpl: async () => Promise.reject(new Error("offline")),
      onConfigurationFailure: () => {
        handedOver += 1;
      },
    });
    expect(outcome).toMatchObject({ status: "failed", reason: "provider-unavailable" });
    expect(handedOver).toBe(0);
  });

  it("rolls back a recognised update if configuration changed the preserved database password (#19)", async () => {
    const target = recognised();
    const before = snapshot(target);
    const password = join(target, ".orbit-secrets", "postgres-password");
    let tampered = false;
    const { outcome } = await run(target, { facts: provenVolumeFacts("orbit", OLD_REFERENCE) }, {
      // Inside the transaction (after its backup), as a misbehaving configure step would.
      say: () => {
        if (tampered) return;
        tampered = true;
        writeFileSync(password, `${"f".repeat(64)}\n`, { mode: 0o600 });
      },
    });
    expect(tampered).toBe(true);
    expect(outcome).toMatchObject({
      status: "failed",
      message: "The existing POSTGRES_PASSWORD_FILE changed during configuration; refusing to start Compose.",
    });
    expect(snapshot(target)).toEqual(before);
  });

  it("persists exactly one resolved image line on its own line, from a file with no final newline (#53)", async () => {
    const target = recognised();
    const environment = join(target, ".env-orbit");
    writeFileSync(environment, readFileSync(environment, "utf8").replace(/\n$/, ""), { mode: 0o600 });
    const { outcome } = await run(target, { facts: provenVolumeFacts("orbit", OLD_REFERENCE) });
    expect(outcome).toMatchObject({ status: "ok" });
    const content = readFileSync(environment, "utf8");
    expect(content.split("\n").filter((line) => line.startsWith("ORBIT_IMAGE"))).toEqual([`ORBIT_IMAGE=${REFERENCE}`]);
    expect(content.endsWith("\n")).toBe(true);
  });

  it("refuses, and rolls back, a file that assigns the image twice: the preflight never lets a duplicated key through (#50, #53)", async () => {
    const target = recognised();
    const environment = join(target, ".env-orbit");
    writeFileSync(environment, `${readFileSync(environment, "utf8")}ORBIT_IMAGE=${OLD_REFERENCE}\n`, { mode: 0o600 });
    const before = snapshot(target);
    const { outcome } = await run(target, { facts: provenVolumeFacts("orbit", OLD_REFERENCE) });
    expect(outcome).toMatchObject({ status: "failed", message: "Configuration preflight failed; restoring the previous deployment." });
    expect(snapshot(target)).toEqual(before);
  });

  it("names an unknown setting in the failure, with what to do about it (#1316)", async () => {
    const target = recognised(["IMAP_HOST=mail.example.test"]);
    const before = snapshot(target);
    const { outcome } = await run(target, { facts: provenVolumeFacts("orbit", OLD_REFERENCE) });
    expect(outcome).toMatchObject({ status: "failed", phase: "configuration", reason: "configuration-failure" });
    const message = outcome.status === "failed" ? outcome.message : "";
    expect(message).toContain("IMAP_HOST");
    expect(message).toMatch(/not an Orbit setting/);
    expect(message).toMatch(/delete or correct (the|that) line/i);
    expect(message).toMatch(/re-?run/i);
    expect(snapshot(target)).toEqual(before);
  });

  it("names the conflicting pair when a secret and its _FILE twin are both set (#1316)", async () => {
    const target = recognised(["SESSION_SECRET=direct-value", "SESSION_SECRET_FILE=/run/orbit-secrets/session-secret"]);
    const before = snapshot(target);
    const { outcome } = await run(target, { facts: provenVolumeFacts("orbit", OLD_REFERENCE) });
    expect(outcome).toMatchObject({ status: "failed", phase: "configuration", reason: "configuration-failure" });
    const message = outcome.status === "failed" ? outcome.message : "";
    expect(message).toContain("SESSION_SECRET");
    expect(message).toContain("SESSION_SECRET_FILE");
    expect(message).not.toBe("Configuration preflight failed; restoring the previous deployment.");
    expect(snapshot(target)).toEqual(before);
  });

  it("names only session-ttl when SESSION_TTL_SECONDS is out of range in an otherwise complete deployment (#1316)", async () => {
    const target = recognised(["SESSION_TTL_SECONDS=100"]);
    const before = snapshot(target);
    const { outcome } = await run(target, { facts: provenVolumeFacts("orbit", OLD_REFERENCE) });
    expect(outcome).toMatchObject({ status: "failed", phase: "configuration", reason: "configuration-failure" });
    const message = outcome.status === "failed" ? outcome.message : "";
    expect(message).toContain("session-ttl");
    expect(message).not.toContain("APP_URL");
    expect(message).not.toContain("ORBIT_IMAGE");
    expect(message).not.toMatch(/OIDC_/);
    expect(snapshot(target)).toEqual(before);
  });

  it("names memory-limit when ORBIT_MEMORY_LIMIT is malformed in an otherwise complete deployment (F2)", async () => {
    const target = recognised(["ORBIT_MEMORY_LIMIT=lots"]);
    const before = snapshot(target);
    const { outcome } = await run(target, { facts: provenVolumeFacts("orbit", OLD_REFERENCE) });
    expect(outcome).toMatchObject({ status: "failed", phase: "configuration", reason: "configuration-failure" });
    const message = outcome.status === "failed" ? outcome.message : "";
    expect(message).toContain("memory-limit");
    expect(message).not.toContain("lots");
    expect(message).not.toContain("APP_URL");
    expect(message).not.toContain("ORBIT_IMAGE");
    expect(snapshot(target)).toEqual(before);
  });

  it("says the memory warning once, in the installer window, when ORBIT_MEMORY_LIMIT is below 1g (F2)", async () => {
    const target = recognised(["ORBIT_MEMORY_LIMIT=512m"]);
    const { said } = await run(target, { facts: provenVolumeFacts("orbit", OLD_REFERENCE) });
    expect(said.filter((line) => line.startsWith("warning ORBIT_MEMORY_LIMIT is below about 1 GB"))).toHaveLength(1);
  });

  it("says no memory warning at 2g (F2)", async () => {
    const target = recognised(["ORBIT_MEMORY_LIMIT=2g"]);
    const { said } = await run(target, { facts: provenVolumeFacts("orbit", OLD_REFERENCE) });
    expect(said.filter((line) => line.includes("ORBIT_MEMORY_LIMIT"))).toEqual([]);
  });

  it("rolls back an update whose configuration does not pass the preflight (#50)", async () => {
    const target = recognised();
    writeFileSync(join(target, ".env-orbit"), "not an assignment\n", { mode: 0o600 });
    const before = snapshot(target);
    const { outcome } = await run(target);
    expect(outcome).toMatchObject({ status: "failed", message: "Configuration preflight failed; restoring the previous deployment." });
    expect(snapshot(target)).toEqual(before);
  });

  it("reports a .env-orbit that is not valid UTF-8 as a failed outcome, not a thrown refusal, and leaves the target unchanged (#1316)", async () => {
    const target = recognised();
    const envPath = join(target, ".env-orbit");
    writeFileSync(envPath, Buffer.concat([readFileSync(envPath), Buffer.from("# caf"), Buffer.from([0xe9]), Buffer.from("\n")]), { mode: 0o600 });
    const bytesBefore = readFileSync(envPath);
    const before = snapshot(target);
    const { outcome } = await run(target);
    expect(outcome).toMatchObject({ status: "failed", message: NOT_UTF8_FAILURE_MESSAGE });
    expect(snapshot(target)).toEqual(before);
    expect(readFileSync(envPath).equals(bytesBefore)).toBe(true);
  });
});

describe("runInstall: at the operator's terminal (F4)", () => {
  it("stages a guided fresh install and applies it only after the final review (#30-32)", async () => {
    const target = sandbox("orbit-install-target-");
    const terminal = scriptedTerminal(["install", "standard", "", "apply", "apply"]);
    const answers: ConfigurationAnswers = {
      guidedInit: (hint) => {
        expect(hint).toBeUndefined();
        return { appUrl: "https://guided.example.invalid", authMode: "local" };
      },
      oidcSecret: () => {
        throw new Error("local-only: no secret is asked");
      },
    };
    const { outcome } = await run(target, { interactive: true }, { terminal, answers });
    expect(outcome).toMatchObject({ status: "ok", fresh: true, selectedProfile: "standard" });
    expect(readFileSync(join(target, ".env-orbit"), "utf8")).toContain("APP_URL=https://guided.example.invalid\n");
    expect(terminal.output()).toContain("Final review: apply the collected core settings and selected standard profile.");
    expect(terminal.remaining()).toBe(0);
  });

  it("asks for the OIDC client secret when the guided answers turned a provider on", async () => {
    const target = sandbox("orbit-install-target-");
    const answers: ConfigurationAnswers = {
      guidedInit: () => ({ appUrl: "https://guided.example.invalid", authMode: "oidc", issuer: "https://issuer.example.invalid", clientId: "orbit-client" }),
      oidcSecret: () => "s3cr3t-guided",
    };
    const { outcome } = await run(target, { interactive: true }, { terminal: scriptedTerminal(["install", "standard", "", "apply", "apply"]), answers });
    expect(outcome.status).toBe("ok");
    expect(readFileSync(join(target, ".orbit-secrets", "oidc-client-secret"), "utf8")).toBe("s3cr3t-guided");
  });

  it("changes nothing when the final review is cancelled (130)", async () => {
    const target = sandbox("orbit-install-target-");
    const answers: ConfigurationAnswers = { ...noAnswers, guidedInit: () => ({ appUrl: "https://guided.example.invalid", authMode: "local" }) };
    const { outcome } = await run(target, { interactive: true }, { terminal: scriptedTerminal(["install", "standard", "", "apply", "cancel"]), answers });
    expect(outcome).toMatchObject({ status: "stopped", exitCode: 130 });
    expect(readdirSync(target)).toEqual([]);
  });

  it("fails as a configuration failure, target unchanged, when guided answers are cancelled", async () => {
    const target = sandbox("orbit-install-target-");
    const { outcome } = await run(target, { interactive: true }, { terminal: scriptedTerminal(["install", "standard", "", "apply"]) });
    expect(outcome).toMatchObject({
      status: "failed",
      phase: "configuration",
      reason: "configuration-failure",
      message: "Guided configuration was cancelled or invalid; the target remains unchanged.",
    });
    expect(readdirSync(target)).toEqual([]);
  });

  it("asks an update's missing fields with the deployment's own sign-in mode (#918)", async () => {
    const target = recognised();
    writeFileSync(join(target, ".env-orbit"), readFileSync(join(target, ".env-orbit"), "utf8").replace("APP_URL=https://orbit.example.invalid\n", ""), { mode: 0o600 });
    let hint: string | undefined = "unset";
    const answers: ConfigurationAnswers = {
      ...noAnswers,
      guidedInit: (authModeHint) => {
        hint = authModeHint;
        return { appUrl: "https://asked.example.invalid", authMode: "local" };
      },
    };
    const { outcome } = await run(target, { interactive: true, requestedAction: "update" }, { answers, terminal: scriptedTerminal(["yes"]) });
    expect(outcome.status).toBe("ok");
    expect(hint).toBe("local");
    expect(readFileSync(join(target, ".env-orbit"), "utf8")).toContain("APP_URL=https://asked.example.invalid\n");
  });

  // #1999: the install wizard no longer offers a local model, so no run can record a confirmed download; the one test
  // of that ("records a confirmed model download for the shell (#20)") is removed with the choice it exercised.
});

// Redesign r5 (B27, section 13.5): the drill's `transaction-committed` kill
// point is the `afterTransactionCommitted` dependency, beside
// `afterTransactionBegun`, which the orchestrator calls right after
// `transaction.commit()`, before it hands back the outcome the CLI writes.
// The CLI maps ORBIT_INSTALL_TEST_HARD_INTERRUPT_STAGE=transaction-committed
// to it (src/cli/orbit.install.test.ts drives that half).
describe("runInstall: the hook after the transaction commits (redesign r5)", () => {
  it("calls afterTransactionCommitted once, after the commit put the files in place and before the outcome is returned", async () => {
    const target = preprovisioned();
    const before = readFileSync(join(target, ".env-orbit"), "utf8");
    const order: string[] = [];
    const seen: { composeFile?: boolean; envRewritten?: boolean } = {};
    const hook = () => {
      order.push("committed");
      seen.composeFile = existsSync(join(target, "docker-compose.yml"));
      seen.envRewritten = readFileSync(join(target, ".env-orbit"), "utf8") !== before;
    };
    const { outcome } = await run(target, {}, { afterTransactionCommitted: hook } as Partial<InstallDependencies>);
    order.push("returned");
    expect(outcome).toMatchObject({ status: "ok", fresh: true });
    expect(order).toEqual(["committed", "returned"]);
    expect(seen).toEqual({ composeFile: true, envRewritten: true });
  });

  it("guard: never calls it when nothing is committed (a refused target, or a refusal inside the transaction)", async () => {
    const calls: string[] = [];
    const hook = () => calls.push("committed");
    const unrecognisable = sandbox("orbit-install-target-");
    writeFileSync(join(unrecognisable, "notes.txt"), "mine\n");
    expect((await run(unrecognisable, {}, { afterTransactionCommitted: hook } as Partial<InstallDependencies>)).outcome.status).toBe("failed");
    expect((await run(preprovisioned("ORBIT_AUTH_OIDC=false\n"), {}, { afterTransactionCommitted: hook } as Partial<InstallDependencies>)).outcome.status).toBe("failed");
    expect(calls).toEqual([]);
  });
});

// #1504: ORBIT_INSTALL_PROFILE, as the CLI hands it to the engine in
// InstallContext.requestedProfile, picks the profile of a plain-mode fresh
// install. The engine runs no Docker: the shell starts the services named by
// the outcome's selectedProfile (orbit-tika for processing).
describe("runInstall: requested profile on a non-interactive install (#1504)", () => {
  it("installs the processing profile: Tika configured and the outcome naming processing (#1504)", async () => {
    const target = preprovisioned();
    const { outcome } = await run(target, { requestedProfile: "processing" });
    expect(outcome).toEqual({ status: "ok", fresh: true, selectedProfile: "processing", modelPullRequested: false, scanner: "on", databaseVolume: undefined, recreate: false });
    const env = readFileSync(join(target, ".env-orbit"), "utf8");
    expect(env).toContain("COMPOSE_PROFILES=processing\n");
    expect(env).toContain("TIKA_URL=http://orbit-tika:9998\n");
  });

  it.each([["standard"], [undefined]])("installs the standard profile for requestedProfile %j, as before (#1504)", async (requestedProfile) => {
    const target = preprovisioned();
    const { outcome } = await run(target, { requestedProfile });
    expect(outcome).toEqual({ status: "ok", fresh: true, selectedProfile: "standard", modelPullRequested: false, scanner: "on", databaseVolume: undefined, recreate: false });
    const env = readFileSync(join(target, ".env-orbit"), "utf8");
    expect(env).not.toContain("COMPOSE_PROFILES=processing");
    expect(env).not.toContain("TIKA_URL=http://orbit-tika:9998");
  });

  it.each([["ai"], ["full"], ["bogus"]])("refuses the %s profile in the host phase, before anything is written (#1504)", async (requestedProfile) => {
    const target = preprovisioned();
    const before = snapshot(target);
    const { outcome } = await run(target, { requestedProfile });
    expect(outcome).toMatchObject({ status: "failed", phase: "host", component: "host", message: "ORBIT_INSTALL_PROFILE must be standard or processing." });
    expect(snapshot(target)).toEqual(before);
    expect(readdirSync(target).sort()).toEqual([".env-orbit", ".orbit-secrets"]);
  });

  it("ignores the request when the interactive wizard was shown: the wizard's answer wins (#1504)", async () => {
    const target = sandbox("orbit-install-target-");
    const terminal = scriptedTerminal(["install", "standard", "", "apply", "apply"]);
    const answers: ConfigurationAnswers = {
      guidedInit: () => ({ appUrl: "https://guided.example.invalid", authMode: "local" }),
      oidcSecret: () => {
        throw new Error("local-only: no secret is asked");
      },
    };
    const { outcome } = await run(target, { interactive: true, requestedProfile: "processing" }, { terminal, answers });
    expect(outcome).toMatchObject({ status: "ok", fresh: true, selectedProfile: "standard" });
    expect(readFileSync(join(target, ".env-orbit"), "utf8")).not.toContain("COMPOSE_PROFILES=processing");
  });

  it("ignores an invalid request when the interactive wizard was shown (#1504)", async () => {
    const target = sandbox("orbit-install-target-");
    const terminal = scriptedTerminal(["install", "standard", "", "apply", "apply"]);
    const answers: ConfigurationAnswers = {
      guidedInit: () => ({ appUrl: "https://guided.example.invalid", authMode: "local" }),
      oidcSecret: () => {
        throw new Error("local-only: no secret is asked");
      },
    };
    const { outcome } = await run(target, { interactive: true, requestedProfile: "bogus" }, { terminal, answers });
    expect(outcome).toMatchObject({ status: "ok", fresh: true, selectedProfile: "standard" });
  });

  it("keeps the existing profile on an update when no profile is requested (#1504, #1542)", async () => {
    const requestedProfile = undefined;
    const target = recognised(["COMPOSE_PROFILES=processing", "TIKA_URL=http://orbit-tika:9998"]);
    const { outcome } = await run(target, { requestedProfile, facts: provenVolumeFacts("orbit", OLD_REFERENCE) });
    expect(outcome).toEqual({ status: "ok", fresh: false, selectedProfile: "processing", modelPullRequested: false, scanner: "on", databaseVolume: "orbit_orbit-db-data", recreate: false, droppedServices: ["orbit-ollama"] });
    expect(readFileSync(join(target, ".env-orbit"), "utf8")).toContain("COMPOSE_PROFILES=processing\n");
  });
});

// #1542: ORBIT_INSTALL_PROFILE on a plain-mode update changes a standard or
// processing deployment's profile in the engine, and refuses before writing
// anything when the deployment uses a local model.
describe("runInstall: requested profile on a non-interactive update (#1542)", () => {
  const PROCESSING = ["COMPOSE_PROFILES=processing", "TIKA_URL=http://orbit-tika:9998"];
  const update = (target: string, requestedProfile?: string) => run(target, { requestedProfile, facts: provenVolumeFacts("orbit", OLD_REFERENCE) });

  it("changes processing to standard: COMPOSE_PROFILES and TIKA_URL go, the outcome names standard (#1542)", async () => {
    const target = recognised(PROCESSING);
    const { outcome } = await update(target, "standard");
    expect(outcome).toMatchObject({ status: "ok", fresh: false, selectedProfile: "standard" });
    const env = readFileSync(join(target, ".env-orbit"), "utf8");
    expect(env).not.toMatch(/^COMPOSE_PROFILES=.*\S/m);
    expect(env).not.toMatch(/^TIKA_URL=.*\S/m);
  });

  it("changes standard to processing: COMPOSE_PROFILES and TIKA_URL are set, the outcome names processing (#1542)", async () => {
    const target = recognised();
    const { outcome } = await update(target, "processing");
    expect(outcome).toMatchObject({ status: "ok", fresh: false, selectedProfile: "processing" });
    const env = readFileSync(join(target, ".env-orbit"), "utf8");
    expect(env).toContain("COMPOSE_PROFILES=processing\n");
    expect(env).toContain("TIKA_URL=http://orbit-tika:9998\n");
  });

  it("keeps processing when the same profile is requested (#1542)", async () => {
    const target = recognised(PROCESSING);
    const { outcome } = await update(target, "processing");
    expect(outcome).toMatchObject({ status: "ok", selectedProfile: "processing" });
    expect(readFileSync(join(target, ".env-orbit"), "utf8")).toContain("COMPOSE_PROFILES=processing\n");
  });

  it.each([
    ["ai", ["COMPOSE_PROFILES=ai", "OLLAMA_MODEL=llama3.2:3b"]],
    ["full", ["COMPOSE_PROFILES=processing,ai", "TIKA_URL=http://orbit-tika:9998", "OLLAMA_MODEL=llama3.2:3b"]],
  ])("refuses a change of a %s deployment in the host phase, writing nothing (#1542)", async (_name, lines) => {
    const target = recognised(lines);
    const before = snapshot(target);
    const { outcome } = await update(target, "standard");
    expect(outcome).toMatchObject({
      status: "failed",
      phase: "host",
      component: "host",
      message: "ORBIT_INSTALL_PROFILE cannot change a deployment that uses a local model; use the installer at a terminal.",
    });
    expect(snapshot(target)).toEqual(before);
  });

  it("refuses an unsupported value on an update, writing nothing (#1542)", async () => {
    const target = recognised(PROCESSING);
    const before = snapshot(target);
    const { outcome } = await update(target, "bogus");
    expect(outcome).toMatchObject({ status: "failed", phase: "host", message: "ORBIT_INSTALL_PROFILE must be standard or processing." });
    expect(snapshot(target)).toEqual(before);
  });
});

// #1542: `up -d --remove-orphans` leaves a service behind a now-inactive
// profile running, so the outcome names each service a profile change drops
// for install.sh to stop and remove -- from ORBIT_INSTALL_PROFILE and from the
// wizard's change path alike.
describe("runInstall: services a profile change drops (#1542)", () => {
  const facts = provenVolumeFacts("orbit", OLD_REFERENCE);

  it("names orbit-tika and orbit-ollama when a non-interactive update changes processing to standard", async () => {
    const target = recognised(["COMPOSE_PROFILES=processing", "TIKA_URL=http://orbit-tika:9998"]);
    const { outcome } = await run(target, { requestedProfile: "standard", facts });
    expect(outcome).toMatchObject({ status: "ok", selectedProfile: "standard", droppedServices: ["orbit-tika", "orbit-ollama"] });
  });

  it("requested processing over standard names only orbit-ollama", async () => {
    const target = recognised();
    const { outcome } = await run(target, { requestedProfile: "processing", facts });
    expect(outcome).toMatchObject({ status: "ok", droppedServices: ["orbit-ollama"] });
  });

  // #1803 L-install: an unchanged profile run still reconciles, so a run interrupted after a change is put right.
  it.each([["standard"], [undefined]])("an unchanged standard profile (requested %j) still names orbit-tika and orbit-ollama", async (requestedProfile) => {
    const target = recognised();
    const { outcome } = await run(target, { requestedProfile, facts });
    expect(outcome).toMatchObject({ status: "ok", selectedProfile: "standard", droppedServices: ["orbit-tika", "orbit-ollama"] });
  });

  // #1998: the menu's Update keeps the profile and asks only "Start the update?" (the Optional services wizard is gone).
  it("names only orbit-ollama, outside the processing profile, when the menu's update keeps it", async () => {
    const target = recognised(["COMPOSE_PROFILES=processing", "TIKA_URL=http://orbit-tika:9998"]);
    const terminal = scriptedTerminal(["update", "yes"]);
    const { outcome } = await run(target, { interactive: true, facts }, { terminal });
    expect(outcome).toMatchObject({ status: "ok", selectedProfile: "processing", droppedServices: ["orbit-ollama"] });
  });
});

// #1170: ClamAV is optional, on by default. ORBIT_INSTALL_SCANNER, as the CLI
// hands it over in InstallContext.requestedScanner, picks scanning on a plain
// fresh install; DOCUMENT_SCAN_MODE is the source of truth and the
// docker-compose.scanner-off.yml entry in COMPOSE_FILE follows it. The
// engine's outcome line (`scanner=on|off`) is asserted in orbit.install.test.ts.
describe("runInstall: scanner choice (#1170)", () => {
  const OVERLAY = "docker-compose.scanner-off.yml";
  const envOf = (target: string) => readFileSync(join(target, ".env-orbit"), "utf8");
  const wizardAnswers: ConfigurationAnswers = {
    guidedInit: () => ({ appUrl: "https://guided.example.invalid", authMode: "local" }),
    oidcSecret: () => {
      throw new Error("local-only: no secret is asked");
    },
  };

  it.each([[undefined], ["on"]])("keeps scanning for requestedScanner %j: no overlay, mode not disabled", async (requestedScanner) => {
    const target = preprovisioned();
    const { outcome } = await run(target, { requestedScanner } as Partial<InstallContext>);
    expect(outcome).toMatchObject({ status: "ok", fresh: true });
    expect(envOf(target)).not.toContain(OVERLAY);
    expect(envOf(target)).not.toMatch(/^DOCUMENT_SCAN_MODE=disabled$/mu);
  });

  it("requestedScanner=off sets the mode to disabled and lists the overlay after the base file", async () => {
    const target = preprovisioned();
    const { outcome } = await run(target, { requestedScanner: "off" } as Partial<InstallContext>);
    expect(outcome).toMatchObject({ status: "ok", fresh: true });
    expect(envOf(target)).toMatch(/^DOCUMENT_SCAN_MODE=disabled$/mu);
    expect(envOf(target)).toMatch(/^COMPOSE_FILE=docker-compose\.yml(:.*)?:docker-compose\.scanner-off\.yml$/mu);
    expect(existsSync(join(target, OVERLAY))).toBe(true);
  });

  it.each([["maybe"], ["OFF"], ["false"]])("refuses requestedScanner %j in the host phase, before anything is written", async (requestedScanner) => {
    const target = preprovisioned();
    const before = snapshot(target);
    const { outcome } = await run(target, { requestedScanner } as Partial<InstallContext>);
    expect(outcome).toMatchObject({ status: "failed", phase: "host", component: "host", message: "ORBIT_INSTALL_SCANNER must be on or off." });
    expect(snapshot(target)).toEqual(before);
  });

  it("respects a handed-in DOCUMENT_SCAN_MODE=disabled when nothing is requested", async () => {
    const target = preprovisioned(`${ENV_LOCAL}DOCUMENT_SCAN_MODE=disabled\n`);
    const { outcome } = await run(target, {});
    expect(outcome).toMatchObject({ status: "ok", fresh: true });
    expect(envOf(target)).toMatch(/^DOCUMENT_SCAN_MODE=disabled$/mu);
    expect(envOf(target)).toContain(OVERLAY);
  });

  it("lets an explicit requestedScanner=on win over a handed-in disabled mode", async () => {
    const target = preprovisioned(`${ENV_LOCAL}DOCUMENT_SCAN_MODE=disabled\n`);
    await run(target, { requestedScanner: "on" } as Partial<InstallContext>);
    expect(envOf(target)).not.toMatch(/^DOCUMENT_SCAN_MODE=disabled$/mu);
    expect(envOf(target)).not.toContain(OVERLAY);
  });

  it("interactive: the default answer keeps ClamAV", async () => {
    const target = sandbox("orbit-install-target-");
    const terminal = scriptedTerminal(["install", "standard", "", "apply", "apply"]);
    const { outcome } = await run(target, { interactive: true }, { terminal, answers: wizardAnswers });
    expect(outcome).toMatchObject({ status: "ok", fresh: true });
    expect(envOf(target)).not.toContain(OVERLAY);
    expect(envOf(target)).not.toMatch(/^DOCUMENT_SCAN_MODE=disabled$/mu);
  });

  it("interactive: choosing off sets the mode and the overlay", async () => {
    const target = sandbox("orbit-install-target-");
    const terminal = scriptedTerminal(["install", "standard", "off", "apply", "apply"]);
    const { outcome } = await run(target, { interactive: true }, { terminal, answers: wizardAnswers });
    expect(outcome).toMatchObject({ status: "ok", fresh: true });
    expect(envOf(target)).toMatch(/^DOCUMENT_SCAN_MODE=disabled$/mu);
    expect(envOf(target)).toContain(OVERLAY);
  });

  it.each([["off"], ["on"], ["bogus"]])("ignores requestedScanner %j on an update of an install with no mode set: the container stays", async (requestedScanner) => {
    const target = recognised();
    const { outcome } = await run(target, { requestedScanner, facts: provenVolumeFacts("orbit", OLD_REFERENCE) } as Partial<InstallContext>);
    expect(outcome).toMatchObject({ status: "ok", fresh: false });
    expect(envOf(target)).not.toContain(OVERLAY);
    expect(envOf(target)).not.toMatch(/^DOCUMENT_SCAN_MODE=/mu);
  });

  it("an update of an install with no mode set writes no scanner setting at all", async () => {
    const target = recognised(["COMPOSE_FILE=docker-compose.yml:docker-compose.mail.yml"]);
    await run(target, { facts: provenVolumeFacts("orbit", OLD_REFERENCE) });
    expect(envOf(target)).toContain("COMPOSE_FILE=docker-compose.yml:docker-compose.mail.yml\n");
    expect(envOf(target)).not.toContain("DOCUMENT_SCAN_MODE");
    expect(envOf(target)).not.toContain(OVERLAY);
  });

  it("an update of an install that was set to disabled by hand adds the overlay", async () => {
    const target = recognised(["DOCUMENT_SCAN_MODE=disabled"]);
    const { outcome } = await run(target, { facts: provenVolumeFacts("orbit", OLD_REFERENCE) });
    expect(outcome).toMatchObject({ status: "ok", fresh: false });
    expect(envOf(target)).toMatch(/^COMPOSE_FILE=.*docker-compose\.scanner-off\.yml$/mu);
    expect(envOf(target)).toMatch(/^DOCUMENT_SCAN_MODE=disabled$/mu);
  });

  // #1170 review, moved by #1998: an update no longer asks about the scanner; Configure does, with the same
  // question, and its default is the deployment's own choice, so Enter never turns a disabled scanner back on.
  // Configure ends at the menu's choosing run (#2001; nothing written, no review); the apply run's writing is proven in orbit.install-configure-1998.test.ts.
  it("Configure on a disabled install: Enter at the scanner step keeps it off, and the choice says so", async () => {
    const target = recognised(["DOCUMENT_SCAN_MODE=disabled"]);
    const before = envOf(target);
    const terminal = scriptedTerminal(["configure", "processing", ""]);
    const { outcome } = await run(target, { interactive: true, chooseOnly: true, facts: provenVolumeFacts("orbit", OLD_REFERENCE) }, { terminal });
    expect(outcome).toMatchObject({ status: "ok", choice: true, configure: true, profile: "processing", scanner: "off" });
    expect(envOf(target)).toBe(before);
    expect(terminal.output()).toContain("Keep running without ClamAV (current)");
  });

  it("Configure on a disabled install: choosing on chooses scanning back on", async () => {
    const target = recognised(["DOCUMENT_SCAN_MODE=disabled"]);
    const before = envOf(target);
    const terminal = scriptedTerminal(["configure", "processing", "on"]);
    const { outcome } = await run(target, { interactive: true, chooseOnly: true, facts: provenVolumeFacts("orbit", OLD_REFERENCE) }, { terminal });
    expect(outcome).toMatchObject({ status: "ok", choice: true, configure: true, scanner: "on" });
    expect(envOf(target)).toBe(before);
  });

  // A quoted value is refused by the configuration contract's preflight
  // before any scanner step runs, so an update never reads it as required.
  it("an update over a quoted DOCUMENT_SCAN_MODE fails the preflight and leaves the file as it was", async () => {
    const target = recognised(['DOCUMENT_SCAN_MODE="disabled"']);
    const before = envOf(target);
    const { outcome } = await run(target, { facts: provenVolumeFacts("orbit", OLD_REFERENCE) });
    expect(outcome).toMatchObject({ status: "failed", phase: "configuration" });
    expect(envOf(target)).toBe(before);
  });

  it("an update resolves a mismatch toward scanning: required with the overlay listed loses the overlay", async () => {
    const target = recognised(["DOCUMENT_SCAN_MODE=required", `COMPOSE_FILE=docker-compose.yml:${OVERLAY}`]);
    await run(target, { facts: provenVolumeFacts("orbit", OLD_REFERENCE) });
    expect(envOf(target)).not.toContain(OVERLAY);
  });

  it("an update of a disabled install is idempotent: a second update changes nothing more", async () => {
    const target = recognised(["DOCUMENT_SCAN_MODE=disabled"]);
    await run(target, { facts: provenVolumeFacts("orbit", OLD_REFERENCE) });
    const scannerLines = (text: string) => text.split("\n").filter((line) => /^(COMPOSE_FILE|DOCUMENT_SCAN_MODE)=/u.test(line));
    const once = scannerLines(envOf(target));
    await run(target, { facts: provenVolumeFacts("orbit", OLD_REFERENCE) });
    expect(scannerLines(envOf(target))).toEqual(once);
  });
});

// #1519: the launcher leaves its configuration (.env-orbit, .orbit-secrets/)
// in the tree it mounted into the engine; the engine takes it in through its
// own transaction, so the engine is the only writer of the deployment folder.
// `InstallContext.launcherConfigTree` and `InstallDependencies.notice` are the
// new seams; until they exist these tests fail on behaviour and, under tsc,
// on the unknown fields.
describe("runInstall: the launcher's configuration goes through the install transaction (#1519)", () => {
  const TREE_ENV = ["APP_URL=https://tree.example.invalid", "ORBIT_AUTH_OIDC=false", ""].join("\n");
  const TREE_SECRETS = { "oidc-client-secret": "tree-s3cr3t\n" };

  /** The directory the launcher mounted (mode 0700), holding what the launcher saved there. */
  function launcherTree(files: { env?: string; secrets?: Record<string, string> } = {}): string {
    const tree = join(sandbox("orbit-install-launcher-"), "tree");
    mkdirSync(tree, { mode: 0o700 });
    chmodSync(tree, 0o700);
    if (files.env !== undefined) writeFileSync(join(tree, ".env-orbit"), files.env, { mode: 0o600 });
    if (files.secrets) {
      mkdirSync(join(tree, ".orbit-secrets"), { mode: 0o700 });
      chmodSync(join(tree, ".orbit-secrets"), 0o700);
      for (const [name, content] of Object.entries(files.secrets)) writeFileSync(join(tree, ".orbit-secrets", name), content, { mode: 0o600 });
    }
    return tree;
  }

  const treeNotices = (said: string[]) => said.filter((line) => line.includes("ORBIT_LAUNCHER_CONFIG_TREE"));

  async function runWithTree(target: string, tree: string | undefined, overrides: Partial<InstallContext> = {}, dependencies: Partial<InstallDependencies> = {}) {
    const notices: string[] = [];
    const result = await run(target, { launcherConfigTree: tree, ...overrides }, { notice: (line) => notices.push(line), ...dependencies });
    return { ...result, notices };
  }

  describe("taken in", () => {
    it("installs a complete handed-in configuration with no terminal, asking nothing, and leaves the launcher's tree as it was", async () => {
      const target = sandbox("orbit-install-target-");
      const tree = launcherTree({ env: TREE_ENV, secrets: TREE_SECRETS });
      const treeBefore = snapshot(tree);
      const { outcome, notices } = await runWithTree(target, tree);

      expect(outcome).toMatchObject({ status: "ok", fresh: true, selectedProfile: "standard" });
      const env = readFileSync(join(target, ".env-orbit"), "utf8");
      expect(env).toContain("APP_URL=https://tree.example.invalid\n");
      expect(env).toContain("ORBIT_AUTH_OIDC=false\n");
      expect(env.match(/^ORBIT_IMAGE=.*$/gm)).toEqual([`ORBIT_IMAGE=${REFERENCE}`]);
      expect(statSync(join(target, ".env-orbit")).mode & 0o777).toBe(0o600);
      expect(readFileSync(join(target, ".orbit-secrets", "oidc-client-secret"))).toEqual(Buffer.from(TREE_SECRETS["oidc-client-secret"]));
      expect(statSync(join(target, ".orbit-secrets")).mode & 0o777).toBe(0o700);
      expect(statSync(join(target, ".orbit-secrets", "oidc-client-secret")).mode & 0o777).toBe(0o600);
      expect(notices).toEqual([]);
      // The engine copies; it never moves or edits what the launcher left.
      expect(snapshot(tree)).toEqual(treeBefore);
    });

    it("takes it in at a terminal in plain mode too, without showing a prompt", async () => {
      const target = sandbox("orbit-install-target-");
      const terminal = scriptedTerminal([]);
      const { outcome } = await runWithTree(target, launcherTree({ env: TREE_ENV, secrets: TREE_SECRETS }), { interactive: true, plainMode: true }, { terminal });
      expect(outcome.status).toBe("ok");
      expect(terminal.output()).toBe("");
      expect(readFileSync(join(target, ".env-orbit"), "utf8")).toContain("APP_URL=https://tree.example.invalid\n");
    });

    it("takes in a .env-orbit that comes without a .orbit-secrets directory, and the engine makes the secrets it needs", async () => {
      const target = sandbox("orbit-install-target-");
      const { outcome } = await runWithTree(target, launcherTree({ env: TREE_ENV }));
      expect(outcome.status).toBe("ok");
      expect(readFileSync(join(target, ".env-orbit"), "utf8")).toContain("APP_URL=https://tree.example.invalid\n");
      for (const secret of ["session-secret", "postgres-password", "document-kek"]) {
        expect(statSync(join(target, ".orbit-secrets", secret)).mode & 0o777).toBe(0o600);
      }
    });
  });

  // L-F1 (v0.3.2 audit): an unset ORBIT_INSTALL_PROFILE on a handed-in install
  // keeps the launcher's profile; a set one wins and the install says so.
  describe("profile of a handed-in configuration (L-F1)", () => {
    const PROCESSING_ENV = [TREE_ENV.trimEnd(), "COMPOSE_PROFILES=processing", "TIKA_URL=http://orbit-tika:9998", ""].join("\n");
    const REPLACE_LINE = "ORBIT_INSTALL_PROFILE=standard replaces the processing profile in the handed-in configuration";

    // Fails today: the handed-in branch resolves standard with profileChange=true
    // when the variable is unset and calls setDeploymentProfile, which strips
    // COMPOSE_PROFILES and TIKA_URL and reports standard.
    it("keeps the handed-in processing profile and its TIKA_URL when the variable is unset", async () => {
      const target = sandbox("orbit-install-target-");
      const tree = launcherTree({ env: PROCESSING_ENV, secrets: TREE_SECRETS });
      const { outcome, said, notices } = await runWithTree(target, tree, { requestedProfile: undefined });
      expect(outcome).toMatchObject({ status: "ok", fresh: true, selectedProfile: "processing" });
      const env = readFileSync(join(target, ".env-orbit"), "utf8");
      expect(env).toContain("COMPOSE_PROFILES=processing\n");
      expect(env).toContain("TIKA_URL=http://orbit-tika:9998\n");
      expect([...said, ...notices]).not.toContain(REPLACE_LINE);
    });

    // Fails today: the variable already wins, but no line says it replaced the
    // handed-in profile, so the said-line assertion fails.
    it("lets ORBIT_INSTALL_PROFILE=standard win over a handed-in processing profile, and says so in one line", async () => {
      const target = sandbox("orbit-install-target-");
      const tree = launcherTree({ env: PROCESSING_ENV, secrets: TREE_SECRETS });
      const { outcome, said } = await runWithTree(target, tree, { requestedProfile: "standard" });
      expect(outcome).toMatchObject({ status: "ok", fresh: true, selectedProfile: "standard" });
      const env = readFileSync(join(target, ".env-orbit"), "utf8");
      expect(env).not.toContain("COMPOSE_PROFILES=processing");
      expect(env).not.toContain("TIKA_URL=http://orbit-tika:9998");
      expect(said.filter((line) => line === REPLACE_LINE)).toHaveLength(1);
    });

    // Passes today and must keep passing: a regression guard for the no-profile case.
    it("installs standard when the variable is unset and the handed-in file names no profile", async () => {
      const target = sandbox("orbit-install-target-");
      const tree = launcherTree({ env: TREE_ENV, secrets: TREE_SECRETS });
      const { outcome, said } = await runWithTree(target, tree, { requestedProfile: undefined });
      expect(outcome).toMatchObject({ status: "ok", fresh: true, selectedProfile: "standard" });
      expect(readFileSync(join(target, ".env-orbit"), "utf8")).not.toContain("COMPOSE_PROFILES=processing");
      expect(said).not.toContain(REPLACE_LINE);
    });
  });

  // G2-R2 (#1536): a handed-in profile kept because ORBIT_INSTALL_PROFILE is
  // unset is a chosen profile all the same, so a local-AI one gets the capacity
  // check the wizard gives it. A non-interactive run has no download
  // confirmation to ask, so nothing here expects a model pull to be requested.
  describe("capacity check for a kept handed-in local-AI profile (G2-R2)", () => {
    const withProfile = (...lines: string[]) => [TREE_ENV.trimEnd(), ...lines, ""].join("\n");
    const AI_ENV = withProfile("COMPOSE_PROFILES=ai", "OLLAMA_MODEL=llama3.2:3b");
    const FULL_ENV = withProfile("COMPOSE_PROFILES=processing,ai", "TIKA_URL=http://orbit-tika:9998", "OLLAMA_MODEL=llama3.2:3b");
    const PROCESSING_ENV = withProfile("COMPOSE_PROFILES=processing", "TIKA_URL=http://orbit-tika:9998");
    const capacityLines = (lines: string[]) => lines.filter((line) => line.startsWith("Host capacity check:"));

    it.each([
      ["ai", AI_ENV],
      ["full", FULL_ENV],
    ])("checks the host's capacity once and reports it for a kept %s profile, as the wizard does for a chosen one", async (profileName, env) => {
      const target = sandbox("orbit-install-target-");
      const tree = launcherTree({ env, secrets: TREE_SECRETS });
      let checks = 0;
      const { outcome, said, notices } = await runWithTree(target, tree, { requestedProfile: undefined }, {
        capacity: () => {
          checks += 1;
          return "below";
        },
      });
      expect(outcome).toMatchObject({ status: "ok", fresh: true, selectedProfile: profileName });
      expect(checks).toBe(1);
      const lines = capacityLines([...said, ...notices]);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatch(/below/);
    });

    // Passes today and must keep passing: only the local-AI profiles ask about capacity.
    it("does not check capacity for a kept processing profile", async () => {
      const target = sandbox("orbit-install-target-");
      const tree = launcherTree({ env: PROCESSING_ENV, secrets: TREE_SECRETS });
      let checks = 0;
      const { outcome, said, notices } = await runWithTree(target, tree, { requestedProfile: undefined }, {
        capacity: () => {
          checks += 1;
          return "sufficient";
        },
      });
      expect(outcome).toMatchObject({ status: "ok", selectedProfile: "processing" });
      expect(checks).toBe(0);
      expect(capacityLines([...said, ...notices])).toEqual([]);
    });
  });

  // RG-R5 (#1536): the handed-in file's profile lines match no known profile
  // and ORBIT_INSTALL_PROFILE is unset. Running the same command again cannot
  // succeed, so the outcome must not say "retry" (docs/engine-events.md: the
  // only other action is "abort", for a failure no retry can clear), and it
  // must name the edit.
  describe("a handed-in configuration whose profile cannot be read (RG-R5)", () => {
    const BAD_PROFILE_ENV = [TREE_ENV.trimEnd(), "COMPOSE_PROFILES=ai", "TIKA_URL=http://orbit-tika:9998", ""].join("\n");

    it("fails with action abort, not retry, and names the lines to edit", async () => {
      const target = sandbox("orbit-install-target-");
      const tree = launcherTree({ env: BAD_PROFILE_ENV, secrets: TREE_SECRETS });
      const { outcome } = await runWithTree(target, tree, { requestedProfile: undefined });
      expect(outcome).toMatchObject({ status: "failed", phase: "configuration", reason: "configuration-failure" });
      if (outcome.status !== "failed") return;
      expect(outcome.action).toBe("abort");
      const text = [outcome.message, ...(outcome.guidance ?? [])].join("\n");
      expect(text).toContain("COMPOSE_PROFILES");
      expect(readdirSync(target)).toEqual([]);
    });
  });

  // D-F5 (#1536): the tree holds a .orbit-secrets and no .env-orbit. The
  // secrets are not taken in (there is no configuration to go with them), and
  // the operator must be told so rather than get fresh secrets in silence.
  describe("a tree that holds only a .orbit-secrets (D-F5)", () => {
    const told = (lines: string[]) => lines.some((line) => line.includes("ORBIT_LAUNCHER_CONFIG_TREE") && line.includes(".orbit-secrets"));

    it("tells the operator it was not used, on a guided install at a terminal", async () => {
      const target = sandbox("orbit-install-target-");
      const tree = launcherTree({ secrets: TREE_SECRETS });
      const treeBefore = snapshot(tree);
      const terminal = scriptedTerminal(["install", "standard", "", "apply", "apply"]);
      const answers: ConfigurationAnswers = {
        guidedInit: () => ({ appUrl: "https://guided.example.invalid", authMode: "local" }),
        oidcSecret: () => {
          throw new Error("local-only: no secret is asked");
        },
      };
      const { outcome, said, notices } = await runWithTree(target, tree, { interactive: true }, { terminal, answers });
      const shown = terminal.output().split("\n");
      const outcomeText = outcome.status === "failed" ? [outcome.message, ...(outcome.guidance ?? [])] : [];
      expect(told([...notices, ...said, ...shown, ...outcomeText]), `nothing told the operator; notices=${JSON.stringify(notices)}`).toBe(true);
      expect(snapshot(tree)).toEqual(treeBefore);
    });

    it("tells the operator it was not used, with no terminal", async () => {
      const target = sandbox("orbit-install-target-");
      const tree = launcherTree({ secrets: TREE_SECRETS });
      const { outcome, said, notices } = await runWithTree(target, tree);
      const outcomeText = outcome.status === "failed" ? [outcome.message, ...(outcome.guidance ?? [])] : [];
      expect(told([...notices, ...said, ...outcomeText]), `nothing told the operator; notices=${JSON.stringify(notices)}`).toBe(true);
    });
  });

  // O-R2 (#1536): copying the launcher's configuration into the install's
  // scratch directory fails (a full /tmp in the engine). It must come back as
  // the normal configuration failure, with the launcher's tree handed back,
  // not as an error thrown out of runInstall. The failure is real, not mocked:
  // the test makes a directory of the name the copy creates, once the assets
  // are staged and the scratch directory is known.
  describe("a write failure while copying the handed-in configuration into scratch (O-R2)", () => {
    it("is a configuration failure, hands the tree back once, and leaves the target and scratch clean", async () => {
      const target = sandbox("orbit-install-target-");
      const tree = launcherTree({ env: TREE_ENV, secrets: TREE_SECRETS });
      const treeBefore = snapshot(tree);
      const scratchRoot = sandbox("orbit-install-scratch-root-");
      const context: InstallContext = {
        targetDir: target,
        requestedAction: undefined,
        plainMode: false,
        interactive: false,
        resolvedReference: REFERENCE,
        channel: "latest",
        facts: facts(),
        assetsRoot: assetsRoot(),
        launcherConfigTree: tree,
      };
      let handedBack = 0;
      vi.stubEnv("TMPDIR", scratchRoot);
      try {
        const outcome = await runInstall(
          context,
          {
            answers: noAnswers,
            fetchImpl: discoveryFetch(),
            capacity: () => "sufficient",
            onConfigurationFailure: () => {
              handedBack += 1;
            },
          },
          (event) => {
            if (event.phase !== "assets" || event.state !== "completed") return;
            for (const name of readdirSync(scratchRoot)) {
              if (name.startsWith("orbit-install-scratch-")) mkdirSync(join(scratchRoot, name, ".env-orbit"));
            }
          },
        );
        expect(outcome).toMatchObject({ status: "failed", phase: "configuration", reason: "configuration-failure" });
      } finally {
        vi.unstubAllEnvs();
      }
      expect(handedBack).toBe(1);
      expect(readdirSync(target)).toEqual([]);
      expect(readdirSync(scratchRoot)).toEqual([]);
      expect(snapshot(tree)).toEqual(treeBefore);
    });
  });

  describe("incomplete", () => {
    it.each([
      ["APP_URL missing", "ORBIT_AUTH_OIDC=false\n"],
      ["APP_URL empty", "APP_URL=\nORBIT_AUTH_OIDC=false\n"],
    ])("fails as a configuration failure when %s, changing nothing and offering the configure tree", async (_label, env) => {
      const target = sandbox("orbit-install-target-");
      const tree = launcherTree({ env, secrets: TREE_SECRETS });
      const treeBefore = snapshot(tree);
      let handedOver = 0;
      const { outcome } = await runWithTree(target, tree, {}, { onConfigurationFailure: () => { handedOver += 1; } });

      expect(outcome).toMatchObject({ status: "failed", phase: "configuration", reason: "configuration-failure", action: "retry" });
      // The readiness check ran on the handed-in settings: it names the field, it does not ask for everything again.
      if (outcome.status === "failed") expect(outcome.guidance?.[0]).toMatch(/^Orbit installer: configuration fields requiring attention: APP_URL\b/);
      expect(readdirSync(target)).toEqual([]);
      expect(handedOver).toBe(1);
      // Writing the configure tree is the callback's job; the orchestrator itself leaves the handed-in files alone.
      expect(snapshot(tree)).toEqual(treeBefore);
    });
  });

  describe("unsafe", () => {
    const outsideConfig = () => {
      const outside = sandbox("orbit-install-outside-");
      writeFileSync(join(outside, "config"), TREE_ENV, { mode: 0o600 });
      mkdirSync(join(outside, "secrets"), { mode: 0o700 });
      writeFileSync(join(outside, "secrets", "oidc-client-secret"), "outside\n", { mode: 0o600 });
      return outside;
    };

    const writeMode = (path: string, content: string, mode: number) => {
      writeFileSync(path, content, { mode });
      chmodSync(path, mode);
    };
    const withSecrets = (tree: string, mode: number) => {
      writeMode(join(tree, ".env-orbit"), TREE_ENV, 0o600);
      mkdirSync(join(tree, ".orbit-secrets"), { mode: 0o700 });
      writeMode(join(tree, ".orbit-secrets", "oidc-client-secret"), "x\n", mode);
    };

    it.each([
      ["a symlink to a complete configuration", (tree: string) => symlinkSync(join(outsideConfig(), "config"), join(tree, ".env-orbit"))],
      ["a directory", (tree: string) => mkdirSync(join(tree, ".env-orbit"), { mode: 0o700 })],
      ["readable by other users (0644)", (tree: string) => writeMode(join(tree, ".env-orbit"), TREE_ENV, 0o644)],
      ["readable by its group (0640)", (tree: string) => writeMode(join(tree, ".env-orbit"), TREE_ENV, 0o640)],
      ["next to a .orbit-secrets that is a symlink to a directory of secrets", (tree: string) => {
        writeMode(join(tree, ".env-orbit"), TREE_ENV, 0o600);
        symlinkSync(join(outsideConfig(), "secrets"), join(tree, ".orbit-secrets"));
      }],
      ["next to a secret readable by other users (0644)", (tree: string) => withSecrets(tree, 0o644)],
      ["next to a secret readable by its group (0640)", (tree: string) => withSecrets(tree, 0o640)],
    ])("refuses a tree whose configuration is %s, as a configuration failure, changing nothing", async (_label, arrange) => {
      const target = sandbox("orbit-install-target-");
      const tree = launcherTree();
      arrange(tree);
      const { outcome } = await runWithTree(target, tree);

      expect(outcome).toMatchObject({ status: "failed", reason: "configuration-failure", action: "retry" });
      expect(readdirSync(target)).toEqual([]);
    });
  });

  describe("already configured", () => {
    it("ignores the handed-in configuration of a pre-provisioned folder: one notice, the folder's own .env-orbit used, the rest as without a tree", async () => {
      const target = preprovisioned();
      const control = preprovisioned();
      const tree = launcherTree({ env: "APP_URL=https://tree-should-lose.example.invalid\nORBIT_AUTH_OIDC=false\n", secrets: TREE_SECRETS });
      const treeBefore = snapshot(tree);

      const { outcome, notices } = await runWithTree(target, tree);
      const without = await runWithTree(control, undefined);

      expect(treeNotices(notices)).toHaveLength(1);
      expect(notices).toHaveLength(1);
      expect(notices[0]).toContain("ORBIT_LAUNCHER_CONFIG_TREE");
      expect(notices[0]).toMatch(/ignored/i);
      expect(without.notices).toEqual([]);
      expect(outcome).toEqual(without.outcome);
      const env = readFileSync(join(target, ".env-orbit"), "utf8");
      expect(env).toContain("APP_URL=https://orbit.example.invalid\n");
      expect(env).not.toContain("tree-should-lose");
      // Every run generates its own VAPID key pair, so those lines are left out of the comparison.
      const withoutVapid = (text: string) => text.split("\n").filter((line) => !line.startsWith("VAPID_")).join("\n");
      expect(withoutVapid(env)).toEqual(withoutVapid(readFileSync(join(control, ".env-orbit"), "utf8")));
      expect(readFileSync(join(target, ".orbit-secrets", "oidc-client-secret"), "utf8")).toBe("s3cr3t");
      expect(snapshot(tree)).toEqual(treeBefore);
    });

    it("ignores it on an update of a recognised deployment, the same way", async () => {
      const target = recognised();
      const tree = launcherTree({ env: "APP_URL=https://tree-should-lose.example.invalid\nORBIT_AUTH_OIDC=false\n", secrets: TREE_SECRETS });
      const { outcome, notices } = await runWithTree(target, tree, { facts: provenVolumeFacts("orbit", OLD_REFERENCE) });

      expect(outcome).toMatchObject({ status: "ok", fresh: false });
      expect(notices).toHaveLength(1);
      expect(notices[0]).toContain("ORBIT_LAUNCHER_CONFIG_TREE");
      expect(notices[0]).toMatch(/ignored/i);
      expect(readFileSync(join(target, ".env-orbit"), "utf8")).toContain("APP_URL=https://orbit.example.invalid\n");
      expect(readFileSync(join(target, ".env-orbit"), "utf8")).not.toContain("tree-should-lose");
    });

    it("says nothing about a tree when none was set", async () => {
      const { notices } = await runWithTree(preprovisioned(), undefined);
      expect(notices).toEqual([]);
    });
  });

  describe("rollback of the handed-in files", () => {
    it("removes them again when a later step fails before the commit: the folder is as the person had it, the tree untouched", async () => {
      const target = sandbox("orbit-install-target-");
      const tree = launcherTree({ env: ENV_OIDC, secrets: { "oidc-client-secret": "tree-s3cr3t\n" } });
      const treeBefore = snapshot(tree);
      const { outcome } = await runWithTree(target, tree, {}, { fetchImpl: async () => Promise.reject(new Error("offline")) });

      expect(outcome).toMatchObject({ status: "failed", phase: "oidc", reason: "provider-unavailable", action: "retry" });
      expect(readdirSync(target)).toEqual([]);
      expect(existsSync(join(target, ".env-orbit"))).toBe(false);
      expect(existsSync(join(target, ".orbit-secrets"))).toBe(false);
      expect(snapshot(tree)).toEqual(treeBefore);
    });
  });

  describe("guard: no handed-in configuration", () => {
    it("still ends in a configuration failure for a non-interactive fresh install with no tree set", async () => {
      const target = sandbox("orbit-install-target-");
      const { outcome, notices } = await runWithTree(target, undefined);
      expect(outcome).toMatchObject({ status: "failed", reason: "configuration-failure", action: "retry" });
      expect(readdirSync(target)).toEqual([]);
      expect(notices).toEqual([]);
    });

    it("still ends in a configuration failure when the tree is empty", async () => {
      const target = sandbox("orbit-install-target-");
      const { outcome } = await runWithTree(target, launcherTree());
      expect(outcome).toMatchObject({ status: "failed", reason: "configuration-failure", action: "retry" });
      expect(readdirSync(target)).toEqual([]);
    });
  });
});

// An update that committed (the saved image names the new build) and then
// stopped before the containers were replaced leaves orbit-app on the old
// image. Its retry is proven on the image recorded beside the saved one.
describe("runInstall: the retry after a committed update, and the image the update records", () => {
  /** Rewrite the target's saved image, as an update that committed leaves it. */
  function savedImage(target: string, reference: string): void {
    const environment = join(target, ".env-orbit");
    const rewritten = readFileSync(environment, "utf8")
      .split("\n")
      .map((line) => (line.startsWith("ORBIT_IMAGE=") ? `ORBIT_IMAGE=${reference}` : line))
      .join("\n");
    writeFileSync(environment, rewritten, { mode: 0o600 });
  }
  const linesOf = (target: string, key: string) =>
    readFileSync(join(target, ".env-orbit"), "utf8")
      .split("\n")
      .filter((line) => line.startsWith(`${key}=`));

  it("proceeds when the app still runs the previous image the last committed update recorded, and keeps one line per key", async () => {
    const target = recognised([`ORBIT_PREVIOUS_IMAGE=${OLD_REFERENCE}`]);
    savedImage(target, REFERENCE);
    const { outcome } = await run(target, { facts: provenVolumeFacts("orbit", OLD_REFERENCE) });

    expect(outcome).toMatchObject({ status: "ok", databaseVolume: "orbit_orbit-db-data" });
    expect(linesOf(target, "ORBIT_IMAGE")).toEqual([`ORBIT_IMAGE=${REFERENCE}`]);
    expect(linesOf(target, "ORBIT_PREVIOUS_IMAGE")).toEqual([`ORBIT_PREVIOUS_IMAGE=${OLD_REFERENCE}`]);
  });

  it("still refuses the same facts when nothing recorded the previous image, changing nothing", async () => {
    const target = recognised();
    savedImage(target, REFERENCE);
    const before = snapshot(target);
    const { outcome } = await run(target, { facts: provenVolumeFacts("orbit", OLD_REFERENCE) });

    expect(outcome).toMatchObject({ status: "failed", phase: "host", action: "abort" });
    if (outcome.status === "failed") {
      expect(outcome.message).toContain("ORBIT_IMAGE");
      expect(outcome.message).toContain(".env-orbit");
      expect(outcome.message).toMatch(/start (?:the|this) deployment again/i);
    }
    expect(snapshot(target)).toEqual(before);
  });

  // The message gives no hand edit because the edit is refused: the migration
  // stamps the digest it validated the file for beside ORBIT_IMAGE, and the
  // provenance check wants the two to agree.
  it("refuses a file whose saved image was set back by hand after an update, at the configuration preflight", async () => {
    const target = recognised();
    const first = await run(target, { facts: provenVolumeFacts("orbit", OLD_REFERENCE) });
    expect(first.outcome.status).toBe("ok");

    savedImage(target, OLD_REFERENCE);
    const before = snapshot(target);
    const { outcome } = await run(target, { facts: provenVolumeFacts("orbit", OLD_REFERENCE) });

    expect(outcome).toMatchObject({
      status: "failed",
      phase: "configuration",
      message: "Configuration preflight failed; restoring the previous deployment.",
    });
    expect(snapshot(target)).toEqual(before);
  });

  // The neighbour's image is evidence about the neighbour: a second stack
  // still on the image this deployment replaced must not make every update
  // ambiguous until it catches up.
  it("proceeds beside another project's volume whose app still runs the previous image the record names", async () => {
    const target = recognised([`ORBIT_PREVIOUS_IMAGE=${OLD_REFERENCE}`]);
    savedImage(target, REFERENCE);
    const otherProject = "orbit-e2e-local-4242";
    const hostFacts = facts({
      volumes: [
        { name: `${otherProject}_orbit-db-data`, labels: `${otherProject}|orbit-db-data`, containers: `${"a".repeat(12)}|${otherProject}|orbit-db` },
        { name: "orbit_orbit-db-data", labels: "orbit|orbit-db-data", containers: `${"c".repeat(12)}|orbit|orbit-db` },
      ],
      projects: [
        [otherProject, `${"a".repeat(12)}|${otherProject}|orbit-db\n${"b".repeat(12)}|${otherProject}|orbit-app`],
        ["orbit", `${"c".repeat(12)}|orbit|orbit-db\n${"d".repeat(12)}|orbit|orbit-app`],
      ],
      images: [
        ["b".repeat(12), OLD_REFERENCE],
        ["d".repeat(12), OLD_REFERENCE],
      ],
    });
    const { outcome } = await run(target, { facts: hostFacts });

    expect(outcome).toMatchObject({ status: "ok", databaseVolume: "orbit_orbit-db-data" });
  });

  it("records the running image beside the new one when an update completes, ending the file with a newline", async () => {
    const target = recognised();
    const { outcome } = await run(target, { facts: provenVolumeFacts("orbit", OLD_REFERENCE) });

    expect(outcome).toMatchObject({ status: "ok" });
    expect(linesOf(target, "ORBIT_IMAGE")).toEqual([`ORBIT_IMAGE=${REFERENCE}`]);
    expect(linesOf(target, "ORBIT_PREVIOUS_IMAGE")).toEqual([`ORBIT_PREVIOUS_IMAGE=${OLD_REFERENCE}`]);
    expect(readFileSync(join(target, ".env-orbit"), "utf8").endsWith("\n")).toBe(true);
  });

  it("records the image the app was running, not the old saved value, when the retry follows a committed update", async () => {
    const running = `ghcr.io/tomlawesome/orbit@sha256:${"5".repeat(64)}`;
    const target = recognised([`ORBIT_PREVIOUS_IMAGE=${running}`]);
    savedImage(target, REFERENCE);
    const { outcome } = await run(target, { facts: provenVolumeFacts("orbit", running) });

    expect(outcome).toMatchObject({ status: "ok" });
    expect(linesOf(target, "ORBIT_PREVIOUS_IMAGE")).toEqual([`ORBIT_PREVIOUS_IMAGE=${running}`]);
  });

  it("refuses, and rolls back, a file that records the previous image twice, as it does for the saved image (#50, #53)", async () => {
    const target = recognised([`ORBIT_PREVIOUS_IMAGE=${OLD_REFERENCE}`, `ORBIT_PREVIOUS_IMAGE=${OLD_REFERENCE}`]);
    const before = snapshot(target);
    const { outcome } = await run(target, { facts: provenVolumeFacts("orbit", OLD_REFERENCE) });

    expect(outcome).toMatchObject({ status: "failed", message: "Configuration preflight failed; restoring the previous deployment." });
    expect(snapshot(target)).toEqual(before);
  });

  it("writes no record on a fresh install", async () => {
    const target = preprovisioned();
    const { outcome } = await run(target);

    expect(outcome).toMatchObject({ status: "ok" });
    expect(linesOf(target, "ORBIT_PREVIOUS_IMAGE")).toEqual([]);
  });

  it("removes a stale record when the update attached to no volume", async () => {
    const target = recognised([`ORBIT_PREVIOUS_IMAGE=${OLD_REFERENCE}`]);
    const { outcome } = await run(target, { facts: facts() });

    expect(outcome).toMatchObject({ status: "ok" });
    expect(linesOf(target, "ORBIT_PREVIOUS_IMAGE")).toEqual([]);
    expect(linesOf(target, "ORBIT_IMAGE")).toEqual([`ORBIT_IMAGE=${REFERENCE}`]);
  });

  it("accepts ORBIT_PREVIOUS_IMAGE as an Orbit setting in the configuration preflight", async () => {
    const target = recognised([`ORBIT_PREVIOUS_IMAGE=${OLD_REFERENCE}`]);
    const { outcome } = await run(target, { facts: provenVolumeFacts("orbit", OLD_REFERENCE) });

    expect(outcome).toMatchObject({ status: "ok" });
  });
});

// A deployment taken down keeps its volume and loses its containers; the
// refusal names the way back in words, through the engine as well.
describe("runInstall: an update refused after the containers were taken down (the way back)", () => {
  const DB_ONLY = `${"c".repeat(12)}|orbit|orbit-db`;

  it.each([
    ["no orbit-db container uses the volume", { volumes: [{ name: "orbit_orbit-db-data", labels: "orbit|orbit-db-data", containers: "" }], projects: [["orbit", ""]] }],
    ["the project has no orbit-app container", { volumes: [{ name: "orbit_orbit-db-data", labels: "orbit|orbit-db-data", containers: DB_ONLY }], projects: [["orbit", DB_ONLY]] }],
  ] as const)("names the way back, as an abort without a Compose command, when %s", async (_name, hostFacts) => {
    const target = recognised();
    const before = snapshot(target);
    const { outcome } = await run(target, {
      facts: facts({ volumes: hostFacts.volumes.map((volume) => ({ ...volume })), projects: hostFacts.projects.map(([name, containers]) => [name, containers]) }),
    });

    expect(outcome).toMatchObject({ status: "failed", phase: "host", action: "abort" });
    if (outcome.status === "failed") {
      expect(outcome.message).toMatch(/start (?:the|this) deployment again/i);
      expect(outcome.message).not.toMatch(/docker[ -]compose/i);
    }
    expect(snapshot(target)).toEqual(before);
  });
});

// #1576 step 1: an update whose containers were made in a folder that no longer exists. The context field
// requestedFolderMoved carries ORBIT_INSTALL_FOLDER_MOVED (only "recreate" is valid); a successful outcome always
// carries `recreate`; a refusal carries reason "folder-moved".
describe("runInstall: an update from a moved folder (#1576)", () => {
  const GONE = "/srv/orbit-before-the-move";
  const ELSEWHERE = "/srv/old-orbit";
  const DB = `${"c".repeat(12)}|orbit|orbit-db`;
  const APP = `${"d".repeat(12)}|orbit|orbit-app`;

  function movedFacts(label: string, workingDirs: Array<[string, string | null]>): HostFacts {
    return facts({
      targetFolder: "/srv/orbit",
      targetFolderLogical: "/srv/orbit",
      workingDirs,
      volumes: [{ name: "orbit_orbit-db-data", labels: "orbit|orbit-db-data", containers: `${DB}|${label}` }],
      projects: [["orbit", `${DB}|${label}\n${APP}|${label}`]],
      images: [["d".repeat(12), OLD_REFERENCE]],
    });
  }
  const moved = () => movedFacts(GONE, [[GONE, null]]);
  const choiceText = /Run from this folder \(containers made again; data kept\)/;
  const moveBackText = new RegExp(`Move it back to ${GONE} first`);

  describe("at a terminal", () => {
    it("offers both choices, naming the full old path", async () => {
      const terminal = scriptedTerminal(["1"]);
      await run(recognised(), { interactive: true, requestedAction: "update", facts: moved() }, { terminal });
      expect(terminal.output()).toMatch(choiceText);
      expect(terminal.output()).toMatch(moveBackText);
      expect(terminal.output()).toContain(GONE);
    });

    it("'Run from this folder' goes on, and the outcome says recreate", async () => {
      const terminal = scriptedTerminal(["1", "yes"]);
      const { outcome } = await run(recognised(), { interactive: true, requestedAction: "update", facts: moved() }, { terminal });
      expect(outcome).toMatchObject({ status: "ok", fresh: false, recreate: true });
      expect(terminal.remaining()).toBe(0);
    });

    it("'Move it back first' stops, writes nothing, and says the folder must be back at the old path before the update is run again", async () => {
      const target = recognised();
      const before = snapshot(target);
      const terminal = scriptedTerminal(["2"]);
      const { outcome } = await run(target, { interactive: true, requestedAction: "update", facts: moved() }, { terminal });
      expect(outcome.status).toBe("stopped");
      const text = `${outcome.status === "stopped" ? outcome.message : ""}\n${terminal.output()}`;
      expect(text).toContain(GONE);
      expect(text).toMatch(/back at/i);
      expect(text).toMatch(/run again|again/i);
      expect(snapshot(target)).toEqual(before);
    });

    it.each([
      ["end of input", undefined, 1],
      ["Ctrl-C", "^C", 130],
    ] as const)("%s stops as for any prompt, writing nothing", async (_name, answer, exitCode) => {
      const target = recognised();
      const before = snapshot(target);
      const { outcome } = await run(target, { interactive: true, requestedAction: "update", facts: moved() }, { terminal: scriptedTerminal([answer]) });
      expect(outcome).toMatchObject({ status: "stopped", exitCode });
      expect(snapshot(target)).toEqual(before);
    });

    it("does not ask when requestedFolderMoved=recreate: recreate, no prompt", async () => {
      const terminal = scriptedTerminal(["yes"]);
      const { outcome } = await run(recognised(), { interactive: true, requestedAction: "update", facts: moved(), requestedFolderMoved: "recreate" } as Partial<InstallContext>, { terminal });
      expect(outcome).toMatchObject({ status: "ok", recreate: true });
      expect(terminal.output()).not.toMatch(choiceText);
    });
  });

  describe("plain or without a terminal", () => {
    it.each([
      ["--plain", { plainMode: true }],
      ["no terminal", { interactive: false }],
    ] as const)("with recreate (%s): no prompt, recreate=true", async (_name, mode) => {
      const { outcome } = await run(recognised(), { ...mode, requestedAction: "update", facts: moved(), requestedFolderMoved: "recreate" } as Partial<InstallContext>);
      expect(outcome).toMatchObject({ status: "ok", fresh: false, recreate: true });
    });

    it.each([
      ["--plain", { plainMode: true }],
      ["no terminal", { interactive: false }],
    ] as const)("without it (%s): refuses with reason folder-moved before anything is written, giving the old path and both ways on", async (_name, mode) => {
      const target = recognised();
      const before = snapshot(target);
      const { outcome } = await run(target, { ...mode, requestedAction: "update", facts: moved() });
      expect(outcome).toMatchObject({ status: "failed", phase: "host", reason: "folder-moved" });
      if (outcome.status === "failed") {
        expect(outcome.action).not.toBe("retry");
        expect(outcome.message).toContain(GONE);
        expect(outcome.message).toContain("ORBIT_INSTALL_FOLDER_MOVED=recreate");
        expect(outcome.message).toMatch(/put the folder back|back at/i);
        expect(outcome.message).not.toMatch(/docker[ -]compose/i);
        expect(outcome.message).not.toMatch(/\bmv /);
      }
      expect(snapshot(target)).toEqual(before);
    });

    it.each([["yes"], ["RECREATE"], ["1"], ["true"]])("refuses requestedFolderMoved %j in the host phase, before anything is written", async (requestedFolderMoved) => {
      const target = recognised();
      const before = snapshot(target);
      const { outcome } = await run(target, { requestedAction: "update", facts: moved(), requestedFolderMoved } as Partial<InstallContext>);
      expect(outcome).toMatchObject({ status: "failed", phase: "host", component: "host", message: "ORBIT_INSTALL_FOLDER_MOVED must be recreate." });
      expect(snapshot(target)).toEqual(before);
    });

    it("refuses a bad value even when there is no finding", async () => {
      const { outcome } = await run(recognised(), { requestedAction: "update", facts: provenVolumeFacts("orbit", OLD_REFERENCE), requestedFolderMoved: "yes" } as Partial<InstallContext>);
      expect(outcome).toMatchObject({ status: "failed", phase: "host", message: "ORBIT_INSTALL_FOLDER_MOVED must be recreate." });
    });
  });

  describe("the variable changes nothing without a finding", () => {
    it.each([[undefined], [""], ["recreate"]])("an update in its own folder: recreate=false for %j", async (requestedFolderMoved) => {
      const { outcome } = await run(recognised(), { requestedAction: "update", facts: provenVolumeFacts("orbit", OLD_REFERENCE), requestedFolderMoved } as Partial<InstallContext>);
      expect(outcome).toMatchObject({ status: "ok", recreate: false });
    });

    it("a fresh install: recreate=false, and nothing is read about folders", async () => {
      const { outcome } = await run(preprovisioned(), { facts: facts({ workingDirs: [[GONE, null]] }), requestedFolderMoved: "recreate" } as Partial<InstallContext>);
      expect(outcome).toMatchObject({ status: "ok", fresh: true, recreate: false });
    });

    it("a successful run with no moved folder always carries recreate (false)", async () => {
      const { outcome } = await run(recognised(), { facts: provenVolumeFacts("orbit", OLD_REFERENCE) });
      expect(outcome).toHaveProperty("recreate", false);
    });
  });

  describe("an old folder that still exists", () => {
    it("keeps the #1570 other-folder refusal, whatever the request", async () => {
      const target = recognised();
      const before = snapshot(target);
      const { outcome } = await run(target, { requestedAction: "update", facts: movedFacts(ELSEWHERE, [[ELSEWHERE, ELSEWHERE]]), requestedFolderMoved: "recreate" } as Partial<InstallContext>);
      expect(outcome).toMatchObject({ status: "failed", phase: "host" });
      if (outcome.status === "failed") {
        expect(outcome.reason).not.toBe("folder-moved");
        expect(outcome.message).toContain(ELSEWHERE);
        expect(outcome.message).toMatch(/run the update (?:there|in)/i);
      }
      expect(snapshot(target)).toEqual(before);
    });

    it("wins at a terminal too: no folder-moved choice is shown", async () => {
      const terminal = scriptedTerminal([]);
      const { outcome } = await run(recognised(), { interactive: true, requestedAction: "update", facts: movedFacts(ELSEWHERE, [[ELSEWHERE, ELSEWHERE]]) }, { terminal });
      expect(outcome.status).toBe("failed");
      expect(terminal.output()).not.toMatch(choiceText);
    });
  });

  it("an update whose label holds ESC refuses, and no output or event text carries the ESC byte", async () => {
    const label = "/srv/old-\u001b[31morbit";
    const target = recognised();
    const before = snapshot(target);
    const terminal = scriptedTerminal([]);
    const { outcome, events, said } = await run(target, { interactive: true, requestedAction: "update", facts: movedFacts(label, [[label, null]]) }, { terminal });
    expect(outcome).toMatchObject({ status: "failed", phase: "host" });
    const text = [terminal.output(), ...said, JSON.stringify(events), outcome.status === "failed" ? `${outcome.message}${(outcome.guidance ?? []).join("")}` : ""].join("\n");
    expect(text).not.toContain("\u001b");
    expect(snapshot(target)).toEqual(before);
  });

  it("no refusal, choice or stop text offers an mv command", async () => {
    const texts: string[] = [];
    const modes: Array<[Partial<InstallContext>, string[]]> = [
      [{ plainMode: true }, []],
      [{ interactive: true }, ["2"]],
      [{ interactive: true }, ["1"]],
    ];
    for (const [mode, answers] of modes) {
      const terminal = scriptedTerminal(answers);
      const { outcome } = await run(recognised(), { ...mode, requestedAction: "update", facts: moved() }, { terminal });
      texts.push(terminal.output());
      if (outcome.status === "failed" || outcome.status === "stopped") texts.push(outcome.message);
    }
    for (const text of texts) expect(text).not.toMatch(/(^|[\s`])mv /);
  });

  it("no run removes a volume or tells the operator to", async () => {
    const { outcome } = await run(recognised(), { plainMode: true, requestedAction: "update", facts: moved() });
    if (outcome.status === "failed") {
      expect(outcome.message).not.toMatch(/docker volume rm/);
      expect(outcome.message).not.toMatch(/compose down/);
    }
  });
});

// #2004: the scanner question names the scanner's memory limit as a size, not
// the setting's name. Written from the ruling (issue #2004, note 74837) alone.
// Choices made here where the ruling gives no form:
// - the wording is read off the whole question text the terminal shows, with the
//   line found by its menu label, so the tests do not depend on any helper name;
// - the default is tied to docker-compose.yml's `${CLAMAV_MEMORY_LIMIT:-...}` by
//   behaviour (no file or an empty key gives exactly the compose default, as a
//   size), since the ruling does not name the exported constant;
// - docs/overview.md is not asserted here: no test in this project reads docs.
describe("the scanner question's memory wording (#2004)", () => {
  const SCANNER_TEXT = "uploaded and mailed documents are virus-scanned";
  const wording = (size: string) => `(it may use up to ${size} of memory)`;
  const UNREADABLE = "(its memory limit, CLAMAV_MEMORY_LIMIT, is not a size Orbit can read)";
  const OFF = "DOCUMENT_SCAN_MODE=disabled";
  const limitLines = (value: string | undefined) => (value === undefined ? [] : [`CLAMAV_MEMORY_LIMIT=${value}`]);

  /** Everything the Configure screen shows up to the scanner question, for a recognised deployment. */
  async function configureShows(extraEnv: string[]): Promise<string> {
    const terminal = scriptedTerminal(["configure", "processing", "^C"]);
    await run(recognised(extraEnv), { interactive: true, chooseOnly: true, facts: provenVolumeFacts("orbit", OLD_REFERENCE) }, { terminal });
    return terminal.output();
  }
  /** The install wizard's output up to the scanner question, for a pre-provisioned folder. */
  async function installShows(extraEnv: string[]): Promise<string> {
    const target = preprovisioned(`${ENV_LOCAL}${extraEnv.map((line) => `${line}\n`).join("")}`);
    const terminal = scriptedTerminal(["install", "standard", "^C"]);
    await run(target, { interactive: true }, { terminal, answers: { guidedInit: () => ({ appUrl: "https://guided.example.invalid", authMode: "local" }), oidcSecret: () => { throw new Error("none"); } } });
    return terminal.output();
  }
  const lineWith = (output: string, label: string) => output.split("\n").find((line) => line.includes(label)) ?? "";
  const KEEP = "Keep ClamAV (recommended)";
  const TURN_ON = "Turn ClamAV on (recommended)";

  it("with no environment value: the Keep line says it may use up to 4 GB (the compose default), and keeps (default)", async () => {
    const output = await configureShows([]);
    expect(lineWith(output, KEEP)).toBe(`  1) ${KEEP}: ${SCANNER_TEXT} ${wording("4 GB")} (default)`);
  });

  it("with the scanner off: the Turn ClamAV on line says it may use up to 4 GB", async () => {
    const output = await configureShows([OFF]);
    expect(lineWith(output, TURN_ON)).toBe(`  2) ${TURN_ON}: ${SCANNER_TEXT} ${wording("4 GB")}`);
  });

  it.each([
    ["1536m", "1.5 GB"],
    ["512m", "512 MB"],
    ["2.5g", "2.5 GB"],
    ["8G", "8 GB"],
    ["4294967296", "4 GB"],
    ["4g", "4 GB"],
  ])("CLAMAV_MEMORY_LIMIT=%s reads as %s on both lines", async (value, size) => {
    const on = await configureShows(limitLines(value));
    expect(lineWith(on, KEEP)).toContain(wording(size));
    const off = await configureShows([...limitLines(value), OFF]);
    expect(lineWith(off, TURN_ON)).toContain(wording(size));
  });

  it.each([["lots"], ["0"]])("CLAMAV_MEMORY_LIMIT=%s: the unreadable wording, naming the setting, no 'up to', and the question is still asked", async (value) => {
    const output = await configureShows(limitLines(value));
    const line = lineWith(output, KEEP);
    expect(line).toBe(`  1) ${KEEP}: ${SCANNER_TEXT} ${UNREADABLE} (default)`);
    expect(line).not.toContain("up to");
    expect(output).toContain("Choose [keep/off] (default: keep): ");
    const off = await configureShows([...limitLines(value), OFF]);
    expect(lineWith(off, TURN_ON)).toBe(`  2) ${TURN_ON}: ${SCANNER_TEXT} ${UNREADABLE}`);
  });

  it("a key that is present but empty gives the default, 4 GB", async () => {
    const output = await configureShows(["CLAMAV_MEMORY_LIMIT="]);
    expect(lineWith(output, KEEP)).toContain(wording("4 GB"));
  });

  it("with a readable value the whole question shows neither the setting name nor 'about '", async () => {
    for (const extra of [[], ["CLAMAV_MEMORY_LIMIT=1536m"], [OFF], ["CLAMAV_MEMORY_LIMIT=512m", OFF]]) {
      const output = await configureShows(extra);
      const question = output.slice(output.indexOf("Private document scanner (ClamAV)"));
      expect(question).toContain("up to");
      expect(question).not.toContain("CLAMAV_MEMORY_LIMIT");
      expect(question).not.toContain("about ");
    }
  });

  it("the default equals docker-compose.yml's mem_limit fallback for the scanner", async () => {
    const compose = readFileSync(join(repoRoot, "docker-compose.yml"), "utf8");
    const fallback = /mem_limit: \$\{CLAMAV_MEMORY_LIMIT:-([^}]+)\}/u.exec(compose)?.[1];
    expect(fallback).toBeDefined();
    const withDefault = lineWith(await configureShows([]), KEEP);
    const withFallbackSet = lineWith(await configureShows([`CLAMAV_MEMORY_LIMIT=${fallback}`]), KEEP);
    expect(withDefault).toBe(withFallbackSet);
    expect(withDefault).toContain(wording("4 GB"));
  });

  it.each([
    ["no value", []],
    ["1536m", ["CLAMAV_MEMORY_LIMIT=1536m"]],
    ["lots", ["CLAMAV_MEMORY_LIMIT=lots"]],
  ])("install and Configure show the identical Keep line for the same deployment (%s)", async (_name, extra) => {
    expect(lineWith(await installShows(extra), KEEP)).toBe(lineWith(await configureShows(extra), KEEP));
  });

  it("install shows the new wording: it may use up to 4 GB", async () => {
    expect(lineWith(await installShows([]), KEEP)).toBe(`  1) ${KEEP}: ${SCANNER_TEXT} ${wording("4 GB")} (default)`);
  });

  it("install and Configure show the identical Turn ClamAV on line for a deployment with the scanner off", async () => {
    const extra = ["CLAMAV_MEMORY_LIMIT=2.5g", OFF];
    const configure = lineWith(await configureShows(extra), TURN_ON);
    expect(configure).toContain(wording("2.5 GB"));
    expect(lineWith(await installShows(extra), TURN_ON)).toBe(configure);
  });
});
