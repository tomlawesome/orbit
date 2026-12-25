import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS, failOnProcessDeadline, processGuard } from "../../scripts/process-budget.mjs";
import { DEPLOYMENT_ASSETS, buildManagedPaths, deploymentAssetSource } from "../lib/deployment-assets";

// The CLI wiring of the install engine (#1212): `orbit install|update` as
// install.sh runs it inside the image -- environment in, events on stdout,
// the outcome file install.sh reads back, exit codes 0/1/130/2/3. The
// engine's own decisions are proven in src/lib/install-orchestrator.test.ts;
// this proves the command around them, as a real subprocess, with a
// booby-trapped `docker` first on PATH so a passing run also proves the
// engine never reached for Docker (#295).

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS });

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
const cliEntry = fileURLToPath(new URL("./orbit.ts", import.meta.url));
const tsx = join(repoRoot, "node_modules", "tsx", "dist", "cli.mjs");
const DIGEST = `sha256:${"a".repeat(64)}`;
const REFERENCE = `ghcr.io/tomlawesome/orbit@${DIGEST}`;

const sandboxes: string[] = [];
afterEach(() => {
  for (const sandbox of sandboxes.splice(0)) rmSync(sandbox, { recursive: true, force: true });
});

function newSandbox(prefix: string): string {
  const sandbox = mkdtempSync(join(tmpdir(), prefix));
  sandboxes.push(sandbox);
  return sandbox;
}

const b64 = (value: string) => Buffer.from(value, "utf8").toString("base64");

function hostFacts(): string {
  return JSON.stringify({
    targetBasename: b64("household"),
    cosignUsable: false,
    imageVersion: "v1.2.3",
    imageRevision: "b".repeat(40),
    appliedDigest: DIGEST,
    volumeList: b64(""),
    volumes: [],
    projects: [],
    images: [],
  });
}

function assetsRoot(): string {
  const root = newSandbox("orbit-cli-install-assets-");
  for (const asset of DEPLOYMENT_ASSETS) {
    mkdirSync(dirname(join(root, asset)), { recursive: true });
    copyFileSync(join(repoRoot, deploymentAssetSource(asset)), join(root, asset));
  }
  return root;
}

/** A target the unattended path accepts (guarantee #6). */
function preprovisioned(env = "APP_URL=https://orbit.example.invalid\nORBIT_AUTH_OIDC=false\n"): string {
  const target = newSandbox("orbit-cli-install-target-");
  writeFileSync(join(target, ".env-orbit"), env, { mode: 0o600 });
  mkdirSync(join(target, ".orbit-secrets"), { mode: 0o700 });
  writeFileSync(join(target, ".orbit-secrets", "oidc-client-secret"), "s3cr3t", { mode: 0o600 });
  return target;
}

function trappedDocker(): { bin: string; log: string } {
  const bin = newSandbox("orbit-cli-install-bin-");
  const log = join(bin, "docker-calls.log");
  writeFileSync(log, "");
  writeFileSync(join(bin, "docker"), ["#!/usr/bin/env bash", `printf 'TRAPPED: docker %s\\n' "$*" >> '${log}'`, "exit 99", ""].join("\n"));
  chmodSync(join(bin, "docker"), 0o755);
  return { bin, log };
}

function runCli(args: string[], env: NodeJS.ProcessEnv = {}, cwd?: string): { stdout: string; stderr: string; status: number; dockerCalls: string } {
  const docker = trappedDocker();
  const result = failOnProcessDeadline(
    spawnSync("node", [tsx, cliEntry, ...args], {
      cwd,
      encoding: "utf8",
      env: {
        PATH: `${docker.bin}:${process.env.PATH}`,
        HOME: process.env.HOME,
        ORBIT_ENGINE_CONTEXT: "container",
        ORBIT_IMAGE: REFERENCE,
        ORBIT_INSTALL_HOST_FACTS: hostFacts(),
        ORBIT_INSTALL_TEST_ASSETS_ROOT: assetsRoot(),
        ...env,
      },
      ...processGuard(),
    }),
    { label: "runCli" },
  );
  return { stdout: result.stdout ?? "", stderr: result.stderr ?? "", status: result.status ?? -1, dockerCalls: readFileSync(docker.log, "utf8") };
}

function outcomeFile(): string {
  return join(newSandbox("orbit-cli-install-outcome-"), "outcome");
}

describe("orbit install: arguments and the shell's environment", () => {
  it("refuses without --dir", () => {
    expect(runCli(["install"])).toMatchObject({ status: 1, stderr: expect.stringContaining("orbit: install requires --dir <deployment>") });
  });

  it("refuses an unknown option as a usage error", () => {
    const result = runCli(["install", "--dir", preprovisioned(), "--bogus"]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("orbit: usage: orbit install --dir <deployment>");
  });

  it.each([
    ["a mutable image tag", { ORBIT_IMAGE: "ghcr.io/tomlawesome/orbit:latest" }, "orbit: ORBIT_IMAGE must be the immutable digest reference install.sh resolved."],
    ["no image at all", { ORBIT_IMAGE: "" }, "orbit: ORBIT_IMAGE must be the immutable digest reference install.sh resolved."],
    ["malformed Docker facts", { ORBIT_INSTALL_HOST_FACTS: "{" }, "orbit: The installer's Docker facts are missing or malformed; refusing to continue."],
    ["no Docker facts", { ORBIT_INSTALL_HOST_FACTS: "" }, "orbit: The installer's Docker facts are missing or malformed; refusing to continue."],
    ["an invalid channel", { ORBIT_CHANNEL: "not a channel!" }, "orbit: ORBIT_CHANNEL is invalid."],
  ])("refuses %s before touching the target", (_label, env, message) => {
    const target = preprovisioned();
    const before = readdirSync(target).sort();
    const result = runCli(["install", "--dir", target], env);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(message);
    expect(readdirSync(target).sort()).toEqual(before);
  });
});

describe("orbit install: a run, as install.sh starts it", () => {
  it("installs, prints the plain event stream, writes the outcome for the shell, and never runs docker", () => {
    const target = preprovisioned();
    const outcome = outcomeFile();
    const result = runCli(["install", "--action", "auto", "--dir", target, "--outcome", outcome], { ORBIT_INSTALLER_ELAPSED: "7" });

    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(result.dockerCalls).toBe("");
    expect(result.stdout).toMatch(/^phase=configuration component=configuration state=starting reason=configuration-migration action=configure elapsed=([7-9]|[1-9][0-9])s$/m);
    expect(result.stdout).toContain("phase=oidc component=oidc state=skipped reason=provider-discovery action=skip");
    expect(readFileSync(outcome, "utf8")).toBe("status=ok\nfresh=1\nprofile=standard\nscanner=on\nmodel-pull=0\ndatabase-volume=\nrecreate=0\n");
    expect(statSync(outcome).mode & 0o777).toBe(0o600);
    expect(readFileSync(join(target, ".env-orbit"), "utf8")).toContain(`ORBIT_IMAGE=${REFERENCE}\n`);
  });

  it("leaves a failure's terminal event to the shell, handing it the reason in the outcome, with the guidance on stderr", () => {
    const target = preprovisioned("ORBIT_AUTH_OIDC=false\n");
    const outcome = outcomeFile();
    const result = runCli(["install", "--dir", target, "--outcome", outcome]);

    expect(result.status).toBe(1);
    expect(result.stdout).not.toContain("state=failed");
    expect(result.stderr).toContain("Orbit installer: configuration fields requiring attention: APP_URL.");
    expect(readFileSync(outcome, "utf8")).toBe(
      [
        "status=failed",
        "phase=configuration",
        "component=configuration",
        "reason=configuration-failure",
        "action=retry",
        "message=Required configuration fields require attention; refusing to start Compose.",
        "",
      ].join("\n"),
    );
  });

  it("prints the terminal event itself when no outcome file was asked for", () => {
    const result = runCli(["update", "--dir", newSandbox("orbit-cli-install-empty-")]);
    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(/^phase=host component=host state=failed reason=docker-host action=retry elapsed=\d+s$/m);
    expect(result.stderr).toContain("Orbit installer: Update requires a recognized existing Orbit deployment.");
  });
});

// #1170: the shell's ORBIT_INSTALL_SCANNER reaches the engine, which reports
// the result as the outcome file's `scanner=` line for install.sh to act on.
describe("orbit install: ORBIT_INSTALL_SCANNER from the shell's environment (#1170)", () => {
  const install = (env: Record<string, string>) => {
    const target = preprovisioned();
    const outcome = outcomeFile();
    const result = runCli(["install", "--action", "auto", "--dir", target, "--outcome", outcome], env);
    return { target, outcome, result };
  };

  it("reports scanner=on by default and writes no overlay", () => {
    const { target, outcome, result } = install({});
    expect(result.status).toBe(0);
    expect(readFileSync(outcome, "utf8")).toMatch(/^scanner=on$/mu);
    expect(readFileSync(join(target, ".env-orbit"), "utf8")).not.toContain("docker-compose.scanner-off.yml");
  });

  it("reports scanner=on when the shell asks for on", () => {
    const { outcome, result } = install({ ORBIT_INSTALL_SCANNER: "on" });
    expect(result.status).toBe(0);
    expect(readFileSync(outcome, "utf8")).toMatch(/^scanner=on$/mu);
  });

  it("reports scanner=off when the shell asks for off, and writes the mode and the overlay", () => {
    const { target, outcome, result } = install({ ORBIT_INSTALL_SCANNER: "off" });
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(result.dockerCalls).toBe("");
    expect(readFileSync(outcome, "utf8")).toMatch(/^scanner=off$/mu);
    const env = readFileSync(join(target, ".env-orbit"), "utf8");
    expect(env).toMatch(/^DOCUMENT_SCAN_MODE=disabled$/mu);
    expect(env).toMatch(/^COMPOSE_FILE=.*docker-compose\.scanner-off\.yml$/mu);
  });

  it.each(["maybe", "OFF", "false"])("refuses %j before touching the target", (requested) => {
    const target = preprovisioned();
    const before = readdirSync(target).sort();
    const outcome = outcomeFile();
    const result = runCli(["install", "--action", "auto", "--dir", target, "--outcome", outcome], { ORBIT_INSTALL_SCANNER: requested });
    expect(result.status).toBe(1);
    expect(readFileSync(outcome, "utf8")).toContain("status=failed\nphase=host\ncomponent=host\n");
    expect(readFileSync(outcome, "utf8")).toContain("message=ORBIT_INSTALL_SCANNER must be on or off.\n");
    expect(readdirSync(target).sort()).toEqual(before);
  });
});

// #1576 step 1: the shell's ORBIT_INSTALL_FOLDER_MOVED reaches the engine; the outcome always carries recreate=0|1.
describe("orbit install: ORBIT_INSTALL_FOLDER_MOVED from the shell's environment (#1576)", () => {
  it.each([[undefined], [""], ["recreate"]])("a run with no moved folder writes recreate=0 whatever the request (%j)", (requested) => {
    const target = preprovisioned();
    const outcome = outcomeFile();
    const result = runCli(["install", "--action", "auto", "--dir", target, "--outcome", outcome], requested === undefined ? {} : { ORBIT_INSTALL_FOLDER_MOVED: requested });
    expect(result.status).toBe(0);
    expect(readFileSync(outcome, "utf8")).toMatch(/^recreate=0$/mu);
  });

  it.each(["yes", "RECREATE", "1", "true"])("refuses %j before touching the target", (requested) => {
    const target = preprovisioned();
    const before = readdirSync(target).sort();
    const outcome = outcomeFile();
    const result = runCli(["install", "--action", "auto", "--dir", target, "--outcome", outcome], { ORBIT_INSTALL_FOLDER_MOVED: requested });
    expect(result.status).toBe(1);
    expect(readFileSync(outcome, "utf8")).toContain("status=failed\nphase=host\ncomponent=host\n");
    expect(readFileSync(outcome, "utf8")).toContain("message=ORBIT_INSTALL_FOLDER_MOVED must be recreate.\n");
    expect(readdirSync(target).sort()).toEqual(before);
  });
});

// #1504: the launcher forwards ORBIT_INSTALL_PROFILE by name; the CLI hands it
// to the engine as the requested profile of a plain-mode fresh install.
describe("orbit install: ORBIT_INSTALL_PROFILE from the shell's environment (#1504)", () => {
  it("installs the processing profile when the shell asks for it (#1504)", () => {
    const target = preprovisioned();
    const outcome = outcomeFile();
    const result = runCli(["install", "--action", "auto", "--dir", target, "--outcome", outcome], { ORBIT_INSTALL_PROFILE: "processing" });

    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(result.dockerCalls).toBe("");
    expect(readFileSync(outcome, "utf8")).toBe("status=ok\nfresh=1\nprofile=processing\nscanner=on\nmodel-pull=0\ndatabase-volume=\nrecreate=0\n");
    const env = readFileSync(join(target, ".env-orbit"), "utf8");
    expect(env).toContain("COMPOSE_PROFILES=processing\n");
    expect(env).toContain("TIKA_URL=http://orbit-tika:9998\n");
  });

  it("installs the standard profile when the shell asks for it (#1504)", () => {
    const outcome = outcomeFile();
    const result = runCli(["install", "--action", "auto", "--dir", preprovisioned(), "--outcome", outcome], { ORBIT_INSTALL_PROFILE: "standard" });
    expect(result.status).toBe(0);
    expect(readFileSync(outcome, "utf8")).toBe("status=ok\nfresh=1\nprofile=standard\nscanner=on\nmodel-pull=0\ndatabase-volume=\nrecreate=0\n");
  });

  it.each(["ai", "full", "bogus"])("refuses the unsupported profile %j before touching the target (#1504)", (requested) => {
    const target = preprovisioned();
    const before = readdirSync(target).sort();
    const outcome = outcomeFile();
    const result = runCli(["install", "--action", "auto", "--dir", target, "--outcome", outcome], { ORBIT_INSTALL_PROFILE: requested });

    expect(result.status).toBe(1);
    expect(readFileSync(outcome, "utf8")).toContain("status=failed\nphase=host\ncomponent=host\n");
    expect(readFileSync(outcome, "utf8")).toContain("message=ORBIT_INSTALL_PROFILE must be standard or processing.\n");
    expect(readdirSync(target).sort()).toEqual(before);
  });
});

describe("orbit install: the launcher's configure tree on a configuration-failure (#1225)", () => {
  function launcherTree(): string {
    const tree = join(newSandbox("orbit-cli-install-launcher-"), "tree");
    mkdirSync(tree, { mode: 0o700 });
    chmodSync(tree, 0o700);
    return tree;
  }

  it("writes the image's tree and pin before rolling the target back", () => {
    const target = preprovisioned("ORBIT_AUTH_OIDC=false\n");
    const before = readFileSync(join(target, ".env-orbit"), "utf8");
    const tree = launcherTree();
    const uid = process.getuid?.() ?? 0;
    const gid = process.getgid?.() ?? 0;
    const result = runCli(["install", "--dir", target, "--outcome", outcomeFile()], {
      ORBIT_LAUNCHER_CONFIG_TREE: tree,
      ORBIT_HOST_UID: String(uid),
      ORBIT_HOST_GID: String(gid),
    });

    expect(result.status).toBe(1);
    expect(result.stderr).not.toContain("ORBIT_LAUNCHER_CONFIG_TREE");
    expect(readdirSync(tree).sort()).toEqual([".env-orbit.example", ".orbit-image", "scripts"]);
    // The launcher (v0.4.0, internal/deploy/trusted.go) refuses a tree with an
    // entry owned by another uid, world-writable, or a symlink.
    const entries = [".env-orbit.example", ".orbit-image", "scripts", "scripts/configure.sh", "scripts/installer-ui.sh"];
    expect(readdirSync(join(tree, "scripts")).sort()).toEqual(["configure.sh", "installer-ui.sh"]);
    expect(lstatSync(tree).uid).toBe(uid);
    for (const entry of entries) {
      const stat = lstatSync(join(tree, entry));
      expect(stat.isSymbolicLink(), entry).toBe(false);
      expect(stat.uid, `${entry} uid`).toBe(uid);
      expect(stat.gid, `${entry} gid`).toBe(gid);
      expect(stat.mode & 0o002, `${entry} world-write`).toBe(0);
      expect(stat.mode & 0o777, `${entry} mode`).toBe(stat.isDirectory() ? 0o700 : 0o600);
    }
    expect(readFileSync(join(tree, "scripts", "configure.sh"))).toEqual(readFileSync(join(repoRoot, "scripts", "configure.sh")));
    expect(readFileSync(join(tree, ".orbit-image"), "utf8")).toBe(`${REFERENCE}\n`);
    expect(readFileSync(join(target, ".env-orbit"), "utf8")).toBe(before);
    expect(readdirSync(target).sort()).toEqual([".env-orbit", ".orbit-secrets"]);
  });

  it("says why when the shell could not mount the launcher's directory", () => {
    const result = runCli(["install", "--dir", preprovisioned("ORBIT_AUTH_OIDC=false\n"), "--outcome", outcomeFile()], {
      ORBIT_LAUNCHER_CONFIG_TREE_UNAVAILABLE: "it is a symlink",
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Orbit installer: ORBIT_LAUNCHER_CONFIG_TREE was not written because it is a symlink.\n");
  });

  it("writes nothing on a failure whose reason is not configuration-failure", () => {
    const tree = launcherTree();
    const result = runCli(["update", "--dir", newSandbox("orbit-cli-install-empty-"), "--outcome", outcomeFile()], {
      ORBIT_LAUNCHER_CONFIG_TREE: tree,
    });
    expect(result.status).toBe(1);
    expect(readdirSync(tree)).toEqual([]);
  });
});

// #1519: the launcher leaves its configuration in the mounted tree; the
// engine takes it in through its own transaction and is the only writer of the
// deployment folder.
describe("orbit install: the launcher's configuration in ORBIT_LAUNCHER_CONFIG_TREE (#1519)", () => {
  const TREE_ENV = "APP_URL=https://tree.example.invalid\nORBIT_AUTH_OIDC=false\n";
  const TREE_SECRET = "tree-s3cr3t\n";

  function launcherTree(files: { env?: string; secret?: string } = {}): string {
    const tree = join(newSandbox("orbit-cli-install-launcher-"), "tree");
    mkdirSync(tree, { mode: 0o700 });
    chmodSync(tree, 0o700);
    if (files.env !== undefined) writeFileSync(join(tree, ".env-orbit"), files.env, { mode: 0o600 });
    if (files.secret !== undefined) {
      mkdirSync(join(tree, ".orbit-secrets"), { mode: 0o700 });
      chmodSync(join(tree, ".orbit-secrets"), 0o700);
      writeFileSync(join(tree, ".orbit-secrets", "oidc-client-secret"), files.secret, { mode: 0o600 });
    }
    return tree;
  }

  const hostIds = () => ({ ORBIT_HOST_UID: String(process.getuid?.() ?? 0), ORBIT_HOST_GID: String(process.getgid?.() ?? 0) });

  function snapshotTree(dir: string, relative = ""): Record<string, string> {
    const found: Record<string, string> = {};
    for (const name of readdirSync(join(dir, relative)).sort()) {
      const path = join(relative, name);
      const stat = lstatSync(join(dir, path));
      if (stat.isDirectory()) {
        found[`${path}/`] = (stat.mode & 0o777).toString(8);
        Object.assign(found, snapshotTree(dir, path));
      } else {
        found[path] = `${(stat.mode & 0o777).toString(8)}:${readFileSync(join(dir, path), "utf8")}`;
      }
    }
    return found;
  }

  it("installs a fresh folder from the tree's configuration: no terminal, the files in place byte for byte, the tree left as it was", () => {
    const target = newSandbox("orbit-cli-install-target-");
    const tree = launcherTree({ env: TREE_ENV, secret: TREE_SECRET });
    const treeBefore = snapshotTree(tree);
    const outcome = outcomeFile();
    const result = runCli(["install", "--action", "auto", "--dir", target, "--outcome", outcome], { ORBIT_LAUNCHER_CONFIG_TREE: tree, ...hostIds() });

    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(result.dockerCalls).toBe("");
    expect(readFileSync(outcome, "utf8")).toBe("status=ok\nfresh=1\nprofile=standard\nscanner=on\nmodel-pull=0\ndatabase-volume=\nrecreate=0\n");
    const env = readFileSync(join(target, ".env-orbit"), "utf8");
    expect(env).toContain("APP_URL=https://tree.example.invalid\n");
    expect(env).toContain(`ORBIT_IMAGE=${REFERENCE}\n`);
    expect(statSync(join(target, ".env-orbit")).mode & 0o777).toBe(0o600);
    expect(readFileSync(join(target, ".orbit-secrets", "oidc-client-secret"), "utf8")).toBe(TREE_SECRET);
    expect(statSync(join(target, ".orbit-secrets")).mode & 0o777).toBe(0o700);
    expect(snapshotTree(tree)).toEqual(treeBefore);
  });

  it("journals .env-orbit and .orbit-secrets/ as paths the transaction may create, before it writes them", () => {
    const target = newSandbox("orbit-cli-install-target-");
    const outcome = outcomeFile();
    const result = runCli(["install", "--action", "auto", "--dir", target, "--outcome", outcome], {
      ORBIT_LAUNCHER_CONFIG_TREE: launcherTree({ env: TREE_ENV, secret: TREE_SECRET }),
      ...hostIds(),
    });
    expect(result.status).toBe(0);
    const lines = readFileSync(join(dirname(outcome), "written"), "utf8").split("\n").filter(Boolean);
    expect(lines.filter((line) => line === ".env-orbit")).toHaveLength(1);
    expect(lines.filter((line) => line === ".orbit-secrets/")).toHaveLength(1);
    // #1496: the generated file list is journalled like .env-orbit, so a killed engine's rollback removes it.
    expect(lines.filter((line) => line === ".orbit-files")).toHaveLength(1);
  });

  it("fails an incomplete configuration as a configuration failure, leaves the folder empty, and writes the configure tree beside the handed-in files", () => {
    const target = newSandbox("orbit-cli-install-target-");
    const incomplete = "ORBIT_AUTH_OIDC=false\n";
    const tree = launcherTree({ env: incomplete, secret: TREE_SECRET });
    const outcome = outcomeFile();
    const result = runCli(["install", "--dir", target, "--outcome", outcome], { ORBIT_LAUNCHER_CONFIG_TREE: tree, ...hostIds() });

    expect(result.status).toBe(1);
    expect(readFileSync(outcome, "utf8")).toContain("status=failed\nphase=configuration\ncomponent=configuration\nreason=configuration-failure\naction=retry\n");
    expect(readdirSync(target)).toEqual([]);
    expect(readdirSync(tree).sort()).toEqual([".env-orbit", ".env-orbit.example", ".orbit-image", ".orbit-secrets", "scripts"]);
    expect(readFileSync(join(tree, ".env-orbit"), "utf8")).toBe(incomplete);
    expect(statSync(join(tree, ".env-orbit")).mode & 0o777).toBe(0o600);
    expect(readFileSync(join(tree, ".orbit-secrets", "oidc-client-secret"), "utf8")).toBe(TREE_SECRET);
    expect(readFileSync(join(tree, ".orbit-image"), "utf8")).toBe(`${REFERENCE}\n`);
    expect(readFileSync(join(tree, "scripts", "configure.sh"))).toEqual(readFileSync(join(repoRoot, "scripts", "configure.sh")));
    expect(result.stderr).not.toContain("was not written because");
  });

  it("refuses a .env-orbit that is a symlink, reads nothing through it, and leaves the folder empty", () => {
    const target = newSandbox("orbit-cli-install-target-");
    const outside = newSandbox("orbit-cli-install-outside-");
    writeFileSync(join(outside, "config"), "APP_URL=https://outside-leak.example.invalid\nORBIT_AUTH_OIDC=false\n", { mode: 0o600 });
    const tree = launcherTree();
    symlinkSync(join(outside, "config"), join(tree, ".env-orbit"));
    const outcome = outcomeFile();
    const result = runCli(["install", "--dir", target, "--outcome", outcome], { ORBIT_LAUNCHER_CONFIG_TREE: tree, ...hostIds() });

    expect(result.status).toBe(1);
    expect(readFileSync(outcome, "utf8")).toContain("reason=configuration-failure\naction=retry\n");
    expect(readdirSync(target)).toEqual([]);
    expect(result.stdout + result.stderr).not.toContain("outside-leak");
  });

  it("ignores the tree's configuration when the folder already has a .env-orbit: one stderr line, the folder's own settings used", () => {
    const target = preprovisioned();
    const tree = launcherTree({ env: "APP_URL=https://tree-should-lose.example.invalid\nORBIT_AUTH_OIDC=false\n", secret: TREE_SECRET });
    const treeBefore = snapshotTree(tree);
    const result = runCli(["install", "--action", "auto", "--dir", target, "--outcome", outcomeFile()], { ORBIT_LAUNCHER_CONFIG_TREE: tree, ...hostIds() });

    expect(result.status).toBe(0);
    const lines = result.stderr.split("\n").filter(Boolean);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("ORBIT_LAUNCHER_CONFIG_TREE");
    expect(lines[0]).toMatch(/ignored/i);
    const env = readFileSync(join(target, ".env-orbit"), "utf8");
    expect(env).toContain("APP_URL=https://orbit.example.invalid\n");
    expect(env).not.toContain("tree-should-lose");
    expect(readFileSync(join(target, ".orbit-secrets", "oidc-client-secret"), "utf8")).toBe("s3cr3t");
    expect(snapshotTree(tree)).toEqual(treeBefore);
  });

  it("guard: with no tree set, a fresh folder with no configuration still ends in a configuration failure", () => {
    const target = newSandbox("orbit-cli-install-target-");
    const outcome = outcomeFile();
    const result = runCli(["install", "--dir", target, "--outcome", outcome]);
    expect(result.status).toBe(1);
    expect(readFileSync(outcome, "utf8")).toContain("reason=configuration-failure\naction=retry\n");
    expect(readdirSync(target)).toEqual([]);
  });
});

describe("orbit install: the interruption drill's kill point (guarantee #31)", () => {
  it("kills itself right after the transaction begins: staging is owner-only and .env-orbit is untouched", () => {
    const target = preprovisioned();
    const before = readFileSync(join(target, ".env-orbit"));
    const outcome = outcomeFile();
    const docker = trappedDocker();
    const result = failOnProcessDeadline(
      spawnSync("node", [tsx, cliEntry, "install", "--dir", target, "--outcome", outcome], {
        encoding: "utf8",
        env: {
          PATH: `${docker.bin}:${process.env.PATH}`,
          HOME: process.env.HOME,
          ORBIT_ENGINE_CONTEXT: "container",
          ORBIT_IMAGE: REFERENCE,
          ORBIT_INSTALL_HOST_FACTS: hostFacts(),
          ORBIT_INSTALL_TEST_ASSETS_ROOT: assetsRoot(),
          ORBIT_INSTALL_TEST_HARD_INTERRUPT_STAGE: "transaction-begun",
        },
        ...processGuard(),
      }),
      { label: "hard interrupt" },
    );
    // tsx relays the child's death as its own exit status or signal.
    expect(result.signal === "SIGKILL" || result.status === 137).toBe(true);
    const staging = readdirSync(target).filter((entry) => entry.startsWith(".orbit-install-staging."));
    expect(staging).toHaveLength(1);
    expect(statSync(join(target, staging[0])).mode & 0o777).toBe(0o700);
    expect(readFileSync(join(target, ".env-orbit"))).toEqual(before);
    expect(() => readFileSync(outcome)).toThrow();

    // The next run names everything the killed one left, for the operator
    // to review and remove; it never rolls a leftover back itself.
    const rerun = runCli(["install", "--dir", target]);
    expect(rerun.status).toBe(1);
    expect(rerun.stderr).toContain(`A previous install attempt was interrupted and left .orbit-engine.lock ${staging[0]} behind in this directory.`);
    expect(readdirSync(target).filter((entry) => entry.startsWith(".orbit-install-staging."))).toEqual(staging);
  });
});

// Redesign r5 (B27, B29): a second kill point, right after the transaction
// commits and before the outcome is written, so the drill's byte-identical
// check exercises install.sh's restore of a committed folder.
describe("orbit install: the interruption drill's kill point after the commit (redesign r5)", () => {
  it("kills itself right after the transaction commits: the committed files are in the target, the journal is written, and no outcome is", () => {
    const target = preprovisioned();
    const before = readFileSync(join(target, ".env-orbit"));
    const outcome = outcomeFile();
    const docker = trappedDocker();
    const result = failOnProcessDeadline(
      spawnSync("node", [tsx, cliEntry, "install", "--dir", target, "--outcome", outcome], {
        encoding: "utf8",
        env: {
          PATH: `${docker.bin}:${process.env.PATH}`,
          HOME: process.env.HOME,
          ORBIT_ENGINE_CONTEXT: "container",
          ORBIT_IMAGE: REFERENCE,
          ORBIT_INSTALL_HOST_FACTS: hostFacts(),
          ORBIT_INSTALL_TEST_ASSETS_ROOT: assetsRoot(),
          ORBIT_INSTALL_TEST_HARD_INTERRUPT_STAGE: "transaction-committed",
        },
        ...processGuard(),
      }),
      { label: "hard interrupt after the commit" },
    );
    // tsx relays the child's death as its own exit status or signal.
    expect(result.signal === "SIGKILL" || result.status === 137).toBe(true);
    expect(existsSync(outcome)).toBe(false);
    expect(existsSync(join(dirname(outcome), "written"))).toBe(true);
    // Committed: the engine's files are in place and .env-orbit is the engine's.
    expect(lstatSync(join(target, "docker-compose.yml")).isFile()).toBe(true);
    expect(readFileSync(join(target, ".env-orbit"))).not.toEqual(before);
    expect(readFileSync(docker.log, "utf8")).toBe("");
  });
});

// Redesign r2: with --outcome, the engine journals the names it may write
// (`<outcome dir>/written`) before it touches the target, so install.sh can
// remove exactly those after an engine that died without a result, and move
// anything else new aside. Redesign r5 (section 2, B27): one line per managed
// path, a file as its relative path and a directory the engine owns whole
// with a trailing slash, so a file the person put inside a directory the
// engine created is not claimed.
describe("orbit install: the journal of what it may write (redesign r2, r5)", () => {
  const managedPaths = buildManagedPaths(DEPLOYMENT_ASSETS);
  /** install.sh's grammar for a journal line (redesign r5 section 2). */
  const journalLine = /^[A-Za-z0-9._-]{1,255}(\/[A-Za-z0-9._-]{1,255})*\/?$/u;

  function expectJournal(outcome: string): void {
    const written = join(dirname(outcome), "written");
    expect(existsSync(written), `${written} exists`).toBe(true);
    expect(statSync(written).mode & 0o777).toBe(0o600);
    const text = readFileSync(written, "utf8");
    expect(text.endsWith("\n")).toBe(true);
    const lines = text.slice(0, -1).split("\n");
    for (const line of lines) {
      expect(line).toMatch(journalLine);
      expect(line.replace(/\/$/u, "").split("/")).not.toContain("..");
      expect(line.replace(/\/$/u, "").split("/")).not.toContain(".");
    }
    for (const asset of DEPLOYMENT_ASSETS) expect(lines.filter((line) => line === asset), asset).toHaveLength(1);
    expect(lines.filter((line) => line === ".env-orbit")).toHaveLength(1);
    expect(lines.filter((line) => line === ".orbit-secrets/")).toHaveLength(1);
    for (const topLevel of [".orbit-secrets", "scripts", "config"]) expect(lines).not.toContain(topLevel);
    expect(new Set(lines).size).toBe(lines.length);
    expect(lines).toHaveLength(managedPaths.length);
  }

  function filesNamedWritten(root: string): string[] {
    const found: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir)) {
        const path = join(dir, entry);
        if (entry === "written") found.push(path);
        if (lstatSync(path).isDirectory()) walk(path);
      }
    };
    walk(root);
    return found;
  }

  it("E1: the journal is in place when the transaction has just begun, owner-only, one line per managed path", () => {
    const target = preprovisioned();
    const outcome = outcomeFile();
    const docker = trappedDocker();
    const result = failOnProcessDeadline(
      spawnSync("node", [tsx, cliEntry, "install", "--dir", target, "--outcome", outcome], {
        encoding: "utf8",
        env: {
          PATH: `${docker.bin}:${process.env.PATH}`,
          HOME: process.env.HOME,
          ORBIT_ENGINE_CONTEXT: "container",
          ORBIT_IMAGE: REFERENCE,
          ORBIT_INSTALL_HOST_FACTS: hostFacts(),
          ORBIT_INSTALL_TEST_ASSETS_ROOT: assetsRoot(),
          ORBIT_INSTALL_TEST_HARD_INTERRUPT_STAGE: "transaction-begun",
        },
        ...processGuard(),
      }),
      { label: "hard interrupt" },
    );
    expect(result.signal === "SIGKILL" || result.status === 137).toBe(true);
    expectJournal(outcome);

    // The next run refuses the target (the killed run's leftovers) before any transaction; its journal is still written first.
    const refusedOutcome = outcomeFile();
    const rerun = runCli(["install", "--dir", target, "--outcome", refusedOutcome]);
    expect(rerun.status).toBe(1);
    // Given --outcome, the refusal goes to the outcome file for the shell to report, not to stderr.
    expect(readFileSync(refusedOutcome, "utf8")).toContain("A previous install attempt was interrupted");
    expectJournal(refusedOutcome);
  });

  it("E1: the journal is written even when the run refuses the target before any transaction", () => {
    const outcome = outcomeFile();
    const result = runCli(["update", "--dir", newSandbox("orbit-cli-install-empty-"), "--outcome", outcome]);
    expect(result.status).toBe(1);
    expectJournal(outcome);
  });

  it("E2: without --outcome, no journal is written anywhere", () => {
    const target = preprovisioned();
    const cwd = newSandbox("orbit-cli-install-cwd-");
    const home = newSandbox("orbit-cli-install-home-");
    const tmp = newSandbox("orbit-cli-install-tmp-");
    const result = runCli(["install", "--action", "auto", "--dir", target], { HOME: home, TMPDIR: tmp }, cwd);
    expect(result.status).toBe(0);
    expect([target, cwd, home, tmp].flatMap(filesNamedWritten)).toEqual([]);
  });
});

// #1985 (note 72862, decisions 1 and 4): the flags of the two runs an update is
// made of. A `--planned` run is told where to keep the previous files by
// ORBIT_INSTALL_UPDATE_FILES_DIR (relative to the deployment folder); without it
// the run is a usage error that changes nothing and runs no transaction.
// The menu or auto-detect may choose the update only after the first run has started: that first run is `--action auto --choose`
// (#2001; it was `--action auto --plan` in #1985 decision 1, which is now a usage error, below).
describe("orbit install: --planned and the first run of an auto action (#1985, #2001)", () => {
  const plannedFacts = {
    ORBIT_INSTALL_PLANNED_FROM_VERSION: "v1.2.0",
    ORBIT_INSTALL_PLANNED_FROM_DIGEST: `sha256:${"9".repeat(64)}`,
    ORBIT_INSTALL_PLANNED_TO_DIGEST: DIGEST,
    ORBIT_INSTALL_PLANNED_FOLDER: "/srv/orbit",
    // #1998: the deployment's profile and scanner when planned, the apply run's other two facts.
    ORBIT_INSTALL_PLANNED_FROM_PROFILE: "standard",
    ORBIT_INSTALL_PLANNED_FROM_SCANNER: "on",
  };
  const filesDir = "orbit-install-backups/20260101T000000Z/files";

  it("a --planned run without ORBIT_INSTALL_UPDATE_FILES_DIR is a usage error that changes nothing", () => {
    const target = preprovisioned();
    const before = readdirSync(target).sort();
    const outcome = outcomeFile();
    const result = runCli(["install", "--action", "update", "--planned", "--dir", target, "--outcome", outcome], plannedFacts);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("orbit: usage:");
    expect(result.stdout).toBe("");
    expect(result.dockerCalls).toBe("");
    expect(existsSync(outcome)).toBe(false);
    expect(readdirSync(target).sort()).toEqual(before);
    expect(readdirSync(target).filter((name) => name.startsWith(".orbit-install-staging"))).toEqual([]);
  });

  it("the same, for an empty value", () => {
    const target = preprovisioned();
    const result = runCli(["install", "--action", "update", "--planned", "--dir", target], { ...plannedFacts, ORBIT_INSTALL_UPDATE_FILES_DIR: "" });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("orbit: usage:");
    expect(result.stdout).toBe("");
  });

  it("with the variable given, a --planned run is not a usage error (neighbour: it goes on to its own checks)", () => {
    const target = preprovisioned();
    const result = runCli(["install", "--action", "update", "--planned", "--dir", target], { ...plannedFacts, ORBIT_INSTALL_UPDATE_FILES_DIR: filesDir });
    expect(result.status).not.toBe(2);
    expect(result.stderr).not.toContain("orbit: usage:");
  });

  it("a --plan run needs no files folder (neighbour: only the apply run keeps the previous files)", () => {
    const result = runCli(["update", "--plan", "--dir", newSandbox("orbit-cli-install-empty-")]);
    expect(result.stderr).not.toContain("orbit: usage:");
  });

  it("--action auto --choose is accepted; when the run goes on to install it is the install it is today", () => {
    const target = preprovisioned();
    const outcome = outcomeFile();
    const result = runCli(["install", "--action", "auto", "--choose", "--dir", target, "--outcome", outcome], { ORBIT_INSTALLER_ELAPSED: "7" });
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(result.dockerCalls).toBe("");
    expect(readFileSync(outcome, "utf8")).toBe("status=ok\nfresh=1\nprofile=standard\nscanner=on\nmodel-pull=0\ndatabase-volume=\nrecreate=0\n");
    expect(readFileSync(join(target, ".env-orbit"), "utf8")).toContain(`ORBIT_IMAGE=${REFERENCE}\n`);
  });

  it("--plan with --planned, and --plan with an explicit --action install, are still usage errors (neighbours)", () => {
    const target = preprovisioned();
    expect(runCli(["install", "--action", "update", "--plan", "--planned", "--dir", target], { ...plannedFacts, ORBIT_INSTALL_UPDATE_FILES_DIR: filesDir }).status).toBe(2);
    expect(runCli(["install", "--action", "install", "--plan", "--dir", target]).status).toBe(2);
  });
});

// #2001: `--choose` is the menu's choosing run: accepted only with `--action auto`; with `--plan`, `--planned` or a
// named action it is a usage error, and `--plan` with `--action auto` is a usage error now (a plan is always an update's).
describe("orbit install: --choose and --plan with --action auto (#2001)", () => {
  const plannedFacts = {
    ORBIT_INSTALL_PLANNED_FROM_VERSION: "v1.2.0",
    ORBIT_INSTALL_PLANNED_FROM_DIGEST: `sha256:${"9".repeat(64)}`,
    ORBIT_INSTALL_PLANNED_TO_DIGEST: DIGEST,
    ORBIT_INSTALL_PLANNED_FOLDER: "/srv/orbit",
    ORBIT_INSTALL_PLANNED_FROM_PROFILE: "standard",
    ORBIT_INSTALL_PLANNED_FROM_SCANNER: "on",
    ORBIT_INSTALL_UPDATE_FILES_DIR: "orbit-install-backups/20260101T000000Z/files",
  };

  it.each([
    ["--plan with --action auto", ["install", "--action", "auto", "--plan"]],
    ["--choose with --plan", ["install", "--action", "auto", "--choose", "--plan"]],
    ["--choose with --planned", ["install", "--action", "auto", "--choose", "--planned"]],
    ["--choose with --action update", ["install", "--action", "update", "--choose"]],
    ["--choose with --action install", ["install", "--action", "install", "--choose"]],
    ["--choose with the default action (install)", ["install", "--choose"]],
  ])("%s is a usage error that changes nothing", (_name, args) => {
    const target = preprovisioned();
    const before = readdirSync(target).sort();
    const outcome = outcomeFile();
    const result = runCli([...args, "--dir", target, "--outcome", outcome], plannedFacts);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("orbit: usage:");
    expect(result.stdout).toBe("");
    expect(result.dockerCalls).toBe("");
    expect(existsSync(outcome)).toBe(false);
    expect(readdirSync(target).sort()).toEqual(before);
  });

  it("--choose with --action auto is not a usage error (the choosing run's own flag)", () => {
    const target = preprovisioned();
    const result = runCli(["install", "--action", "auto", "--choose", "--dir", target, "--outcome", outcomeFile()], { ORBIT_INSTALLER_ELAPSED: "7" });
    expect(result.status).not.toBe(2);
    expect(result.stderr).not.toContain("orbit: usage:");
  });
});

// #1990 (C/A-F1, engine half): ORBIT_INSTALL_RESUME_BACKUP_ZONE is optional, `+HHMM` or `-HHMM`; any other value is the
// same "set only by scripts/install.sh" refusal as for the other resume values, and names the variable.
describe("orbit update --plan: the resume backup's zone (#1990)", () => {
  const resumeFacts = {
    ORBIT_INSTALL_RESUME_FROM_VERSION: "v1.2.0",
    ORBIT_INSTALL_RESUME_FROM_DIGEST: `sha256:${"9".repeat(64)}`,
    ORBIT_INSTALL_RESUME_BACKUP: "/srv/orbit/backups/orbit-20261127-101500.tar",
    ORBIT_INSTALL_RESUME_BACKUP_TAKEN: "1767225600",
  };
  const plan = (extra: Record<string, string>) => runCli(["update", "--plan", "--dir", newSandbox("orbit-cli-install-empty-")], { ...resumeFacts, ...extra });

  it.each(["+5:30", "0530", "+05300", "UTC", "+0530 ", "+05:30"])("refuses %j, naming the variable", (zone) => {
    const result = plan({ ORBIT_INSTALL_RESUME_BACKUP_ZONE: zone });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("ORBIT_INSTALL_RESUME_BACKUP_ZONE");
    expect(result.stderr).toContain("set only by scripts/install.sh");
    expect(result.dockerCalls).toBe("");
  });

  it.each([undefined, "+0530", "-0800"])("does not refuse the resume values with the zone %j (control)", (zone) => {
    const result = plan(zone === undefined ? {} : { ORBIT_INSTALL_RESUME_BACKUP_ZONE: zone });
    expect(result.stderr).not.toContain("set only by scripts/install.sh");
  });
});
