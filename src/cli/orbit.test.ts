import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS, failOnProcessDeadline, processGuard, processWatchdog } from "../../scripts/process-budget.mjs";
import { until } from "../../scripts/test-wait.mjs";

// Issue #296 slice 4 safety requirement: `orbit backup` / `orbit restore` /
// `orbit export-recovery-bundle` / `orbit import-recovery-bundle` must be
// explicit-invocation only (no default/implied execution) and must refuse
// without their required arguments — asserted here by actually spawning the
// real CLI entry point (never invoking it through a mocked argv), mirroring
// src/lib/config-contract.parity.test.ts's own CLI-spawn convention.

// Every test here spawns the real CLI, some three times over, and a spawn
// that takes 0.7s quiet took 4.3s on a starved core (#698). The budget and
// the reasoning live in scripts/process-budget.mjs.
vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS });

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
const cli = fileURLToPath(new URL("./orbit.ts", import.meta.url));
const tsx = join(repoRoot, "node_modules", "tsx", "dist", "cli.mjs");

let sandbox: string;

beforeEach(() => {
  sandbox = mkdtempSync(join(tmpdir(), "orbit-cli-explicit-invocation-"));
});

afterEach(() => {
  rmSync(sandbox, { recursive: true, force: true });
});

function runCli(args: string[], options: { input?: string; env?: NodeJS.ProcessEnv } = {}): { status: number; stdout: string; stderr: string } {
  const result = failOnProcessDeadline(spawnSync("node", [tsx, cli, ...args], {
    encoding: "utf8",
    input: options.input,
    // backup, restore and the recovery-bundle commands run only inside the
    // deployment since #1211; ORBIT_ENGINE_CONTEXT=container is what the
    // image bakes in, so these tests set it too.
    env: options.env ?? { ...process.env, ORBIT_ENGINE_CONTEXT: "container" },
    ...processGuard(),
  }), { label: "runCli" });
  return { status: result.status ?? -1, stdout: result.stdout, stderr: result.stderr };
}

describe("no default/implied execution", () => {
  it("invoking the CLI with no subcommand never touches the filesystem and exits nonzero with a usage message", () => {
    const result = runCli(["--dir", sandbox]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("orbit:");
    expect(existsSync(join(sandbox, "backups"))).toBe(false);
    expect(existsSync(join(sandbox, ".orbit-secrets"))).toBe(false);
  });

  it("an unrecognised subcommand refuses rather than falling through to any backup/restore action", () => {
    const result = runCli(["totally-not-a-command", "--dir", sandbox]);
    expect(result.status).not.toBe(0);
    expect(existsSync(join(sandbox, "backups"))).toBe(false);
  });
});

function writeValidDocumentKek(deployDir: string): void {
  const kekDir = join(deployDir, ".orbit-secrets");
  mkdirSync(kekDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(kekDir, "document-kek"), `${"a".repeat(64)}\n`, { mode: 0o600 });
}

describe("orbit backup: refuses without its required document KEK / arguments", () => {
  it("refuses when the document KEK file is missing, before creating a backup directory", () => {
    const result = runCli(["backup", "--dir", sandbox]);
    expect(result.status).not.toBe(0);
    expect(existsSync(join(sandbox, "backups"))).toBe(false);
  });

  it("--verify requires exactly one bundle path argument", () => {
    // backup.sh itself reads the document KEK before dispatching on
    // --verify (backup.sh:181-193's require_tools/read_document_kek runs
    // ahead of the --verify branch) — this CLI mirrors that order exactly,
    // so a usage-argument test provides a valid KEK first to actually reach
    // the argument-count check being tested.
    writeValidDocumentKek(sandbox);
    const result = runCli(["backup", "--verify", "--dir", sandbox]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("usage");
  });

  it("rejects extra positional arguments", () => {
    writeValidDocumentKek(sandbox);
    const result = runCli(["backup", "unexpected-argument", "--dir", sandbox]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("usage");
  });
});

describe("orbit restore: refuses without its required backup-bundle argument", () => {
  it("refuses with a usage message when no bundle path and no --recover are given", () => {
    const result = runCli(["restore", "--dir", sandbox]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("usage");
    expect(existsSync(join(sandbox, "backups"))).toBe(false);
  });

  it("--recover refuses if combined with a bundle path", () => {
    const result = runCli(["restore", "--recover", "some-bundle.tar", "--dir", sandbox]);
    expect(result.status).not.toBe(0);
  });

  it("a nonexistent bundle path refuses cleanly rather than crashing", () => {
    const result = runCli(["restore", join(sandbox, "does-not-exist.tar"), "--dir", sandbox]);
    expect(result.status).not.toBe(0);
  });

  // Amendment E3a: --preflight only validates, so it never asks and never
  // recovers; combining it with either is a mistake, not a choice.
  it.each([
    ["--preflight", "--yes"],
    ["--yes", "--preflight"],
    ["--preflight", "--recover"],
  ])("restore %s %s is a usage error", (first, second) => {
    writeValidDocumentKek(sandbox);
    const result = runCli(["restore", first, second, join(sandbox, "bundle.tar"), "--dir", sandbox]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("usage");
    expect(result.stderr).toContain("--preflight");
    expect(existsSync(join(sandbox, "backups"))).toBe(false);
  });

  it("import-recovery-bundle --preflight accepts exactly one bundle", () => {
    const result = runCli(["import-recovery-bundle", "--preflight", "--dir", sandbox]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("usage");
  });
});

describe("orbit export-recovery-bundle: refuses without its required backup-bundle argument", () => {
  it("refuses with a usage message when no bundle path is given", () => {
    const result = runCli(["export-recovery-bundle", "--dir", sandbox]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("usage");
  });

  it("refuses on a nonexistent source bundle before ever prompting for a passphrase", () => {
    const result = runCli(["export-recovery-bundle", join(sandbox, "does-not-exist.tar"), "--dir", sandbox], { input: "" });
    expect(result.status).not.toBe(0);
  });
});

describe("orbit import-recovery-bundle: refuses without its required recovery-bundle argument", () => {
  it("refuses with a usage message when no bundle path is given", () => {
    const result = runCli(["import-recovery-bundle", "--dir", sandbox]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("usage");
  });

  it("refuses on a nonexistent recovery bundle before ever prompting for a passphrase", () => {
    const result = runCli(["import-recovery-bundle", join(sandbox, "does-not-exist.tar"), "--dir", sandbox], { input: "" });
    expect(result.status).not.toBe(0);
  });
});

describe("ORBIT_RECOVERY_PROMPTS=machine end-to-end (docs/engine-events.md's extended vocabulary)", () => {
  it("export-recovery-bundle drives the machine-prompt grammar over stdin/stdout and still refuses cleanly for a missing bundle", () => {
    // A full happy-path machine-mode export needs a real document KEK/backup
    // bundle (covered end-to-end, Docker-free, in
    // src/lib/backup-restore-cli.test.ts); this proves the CLI layer itself
    // switches into the line-grammar rather than the TTY path when the
    // bundle is missing, refusing before any prompt is ever written.
    const result = runCli(["export-recovery-bundle", join(sandbox, "missing.tar"), "--dir", sandbox], {
      input: "",
      env: { ...process.env, ORBIT_ENGINE_CONTEXT: "container", ORBIT_RECOVERY_PROMPTS: "machine" },
    });
    expect(result.status).not.toBe(0);
    expect(result.stdout).not.toContain("prompt field=");
  });
});

describe("no shipped path reaches the hidden rehearsal subcommands", () => {
  it("the usage message never mentions the hidden __*-rehearse subcommands", () => {
    const result = runCli([]);
    expect(result.stderr).not.toContain("rehearse");
  });
});

describe("secrets hygiene: no argv, stdout, or stderr ever carries a passphrase", () => {
  it("a machine-mode export-recovery-bundle run never echoes the supplied passphrase anywhere in its own output", () => {
    const secretMarker = "zzz-unmistakable-secret-marker-zzz";
    const passphrase = `${secretMarker}-0123456789ab`;
    const result = runCli(["export-recovery-bundle", join(sandbox, "missing.tar"), "--dir", sandbox], {
      input: `${passphrase}\n${passphrase}\n`,
      env: { ...process.env, ORBIT_ENGINE_CONTEXT: "container", ORBIT_RECOVERY_PROMPTS: "machine" },
    });
    expect(result.stdout).not.toContain(secretMarker);
    expect(result.stderr).not.toContain(secretMarker);
  });
});

// A regular file, not a symlink or missing path, so `backup --verify`
// reaches its actual verification logic (proving the refusal is a real
// bundle-content refusal, not just an argument-count refusal).
describe("orbit backup --verify: reaches real verification for a present-but-invalid bundle", () => {
  it("refuses a non-tar file with a content-level (not usage-level) message", () => {
    const kekDir = join(sandbox, ".orbit-secrets");
    mkdirSync(kekDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(kekDir, "document-kek"), `${"a".repeat(64)}\n`, { mode: 0o600 });
    const notATar = join(sandbox, "not-a-tar.tar");
    writeFileSync(notATar, "definitely not a tar file");

    const result = runCli(["backup", "--verify", notATar, "--dir", sandbox]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).not.toContain("usage");
  });
});

// Engine-delivery slice (issue #295, owner decision 2026-08-13: "the engine
// can never manage the Docker socket. Ever."): ORBIT_ENGINE_CONTEXT=container
// is the one fact the engine trusts about where it runs (baked into the shipped
// image via a Dockerfile ENV instruction — see docs/engine-events.md,
// "In-container engine invocation (v0)"). Every command whose adapters would
// spawn `docker` must refuse before constructing that adapter; `check` must
// be completely unaffected. Proven here by actually spawning the CLI with a
// booby-trapped `docker` ahead of the real one on PATH, so a passing test
// means the code path was never reached, not merely that it failed cleanly.
describe("in-container fail-closed guard (ORBIT_ENGINE_CONTEXT=container)", () => {
  // No command spawns docker any more: backup, restore and the
  // recovery-bundle commands run only inside the deployment (#1211), and
  // install/update only inside the image (#1212, build note F7, below).
  const DEPLOYMENT_COMMANDS = ["backup", "restore", "export-recovery-bundle", "import-recovery-bundle"];

  // Placed inside `sandbox` (not a separate mkdtemp) so the shared afterEach
  // cleanup above removes it along with everything else.
  function makeBoobyTrappedDockerBinDir(callLogPath: string): string {
    const binDir = join(sandbox, "fakebin");
    mkdirSync(binDir, { recursive: true });
    const script = ["#!/usr/bin/env bash", `printf 'TRAPPED: docker %s\\n' "$*" >> '${callLogPath}'`, "exit 99", ""].join("\n");
    writeFileSync(join(binDir, "docker"), script, { mode: 0o755 });
    return binDir;
  }

  it.each(DEPLOYMENT_COMMANDS)("%s runs in container mode without ever calling docker", (command) => {
    const callLogPath = join(sandbox, "docker-calls.log");
    writeFileSync(callLogPath, "");
    const trapBinDir = makeBoobyTrappedDockerBinDir(callLogPath);

    const result = runCli([command, "--dir", sandbox], {
      env: { ...process.env, PATH: `${trapBinDir}:${process.env.PATH}`, ORBIT_ENGINE_CONTEXT: "container" },
    });

    expect(result.status).not.toBe(9);
    expect(result.stderr).not.toContain("docker-command-forbidden-in-container");
    expect(readFileSync(callLogPath, "utf8")).toBe("");
  });

  it.each(DEPLOYMENT_COMMANDS)("%s refuses outside the deployment, naming the script that runs it there", (command) => {
    const result = runCli([command, "--dir", sandbox], { env: { ...process.env, ORBIT_ENGINE_CONTEXT: "" } });
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(new RegExp(`^orbit: ${command} runs inside the deployment; use bash scripts/[a-z-]+\\.sh\\.\\n$`));
    expect(existsSync(join(sandbox, "backups"))).toBe(false);
  });

  it("check is completely unaffected: it works fully against a bind-mounted-shaped deploy directory in container mode", () => {
    mkdirSync(join(sandbox, ".orbit-secrets"), { recursive: true, mode: 0o700 });
    writeFileSync(join(sandbox, ".orbit-secrets", "oidc-client-secret"), "fixture-secret\n", { mode: 0o600 });
    const record = [
      "APP_URL=https://orbit.guard-test.invalid",
      "OIDC_ISSUER=https://oidc.guard-test.invalid/application/o/orbit/",
      "OIDC_CLIENT_ID=orbit-guard-test",
      "OIDC_CLIENT_SECRET_FILE=/run/orbit-secrets/orbit-oidc-client-secret",
      "OIDC_CALLBACK_URL=https://orbit.guard-test.invalid/api/auth/callback",
      `ORBIT_IMAGE=registry.guard-test.invalid/acceptance/orbit@sha256:${"a".repeat(64)}`,
      "",
    ].join("\n");
    writeFileSync(join(sandbox, ".env-orbit"), record, { mode: 0o600 });

    const callLogPath = join(sandbox, "docker-calls.log");
    writeFileSync(callLogPath, "");
    const trapBinDir = makeBoobyTrappedDockerBinDir(callLogPath);

    const result = runCli(["check", "--dir", sandbox], {
      env: { ...process.env, PATH: `${trapBinDir}:${process.env.PATH}`, ORBIT_ENGINE_CONTEXT: "container" },
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("ready APP_URL");
    expect(readFileSync(callLogPath, "utf8")).toBe("");
  });

  // #1212 (build note F7): install and update no longer have Docker
  // adapters at all, so the guard has nothing to refuse for them; the rule is
  // the reverse one. They run only inside the image, started by install.sh,
  // and refuse on a host before reading the target or spawning anything.
  it.each(["install", "update"])("%s refuses to run outside the image, touching nothing", (command) => {
    const targetDir = join(sandbox, "target");
    mkdirSync(targetDir);
    const callLogPath = join(sandbox, "docker-calls.log");
    writeFileSync(callLogPath, "");
    const trapBinDir = makeBoobyTrappedDockerBinDir(callLogPath);

    for (const context of [undefined, "host"]) {
      const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${trapBinDir}:${process.env.PATH}` };
      if (context === undefined) delete env.ORBIT_ENGINE_CONTEXT;
      else env.ORBIT_ENGINE_CONTEXT = context;
      const result = runCli([command, "--dir", targetDir], { env });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(`orbit: ${command} runs only inside the Orbit image, started by scripts/install.sh.`);
    }
    expect(readFileSync(callLogPath, "utf8")).toBe("");
    expect(readdirSync(targetDir)).toEqual([]);
  });
});

// #1151 O1-R1: Ctrl-C (SIGINT) or a supervisor's SIGTERM during `orbit
// backup`/`orbit restore` used to leave the private mkdtempSync scratch
// directory — which can hold decrypted document bytes and database dumps —
// behind in os.tmpdir() forever. Two distinct bugs, both fixed by
// withScratchDirectory in src/cli/orbit.ts: (1) commandBackup/commandRestore
// called `process.exit(0)` *inside* their try block on the success path, and
// process.exit() does not run a pending `finally` — confirmed directly: a
// bare `try { process.exit(0) } finally { ... }` never runs the finally at
// all, signal or no signal, so every successful run leaked its scratch
// directory, not only an interrupted one; (2) a signal is not JS-exception
// unwinding, so it never ran a pending `finally` either.
//
// The hidden `__scratch-directory-signal-rehearse` subcommand exercises the
// same withScratchDirectory/signal-handler code those commands now share,
// blocking on a real `spawnSync("sleep", ...)` call — the same blocking
// shape the real docker-compose adapters use — rather than needing a real
// docker backup/restore run to create a window to test against.
//
// Run through `node --import tsx` (a loader hook, not tsx's own CLI, which
// spawns the script as a forked child and relays signals to it on its own
// schedule): that would test tsx's relay behavior, not this file's.
const nodeImportTsxArgs = ["--import", "tsx", cli];

describe("backup/restore scratch directories are cleaned up on exit and on SIGINT/SIGTERM (#1151 O1-R1)", () => {
  it("removes the scratch directory on ordinary successful completion (the process.exit(0)-inside-try bug)", async () => {
    const workDir = await new Promise<string>((resolvePromise, reject) => {
      const child = spawn("node", [...nodeImportTsxArgs, "__scratch-directory-signal-rehearse", "0.2"]);
      let stdout = "";
      let stderr = "";
      let capturedWorkDir: string | undefined;
      const watchdog = processWatchdog({ label: "scratchRehearsalNormalExit", kill: () => child.kill("SIGKILL") });
      child.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString();
        watchdog.touch();
        const match = stdout.match(/^workDir=(.+)$/m);
        if (match) capturedWorkDir = match[1];
      });
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString();
        watchdog.touch();
      });
      child.on("error", (error) => {
        watchdog.stop();
        reject(error);
      });
      child.on("close", (status, signal) => {
        watchdog.stop();
        if (watchdog.reason) {
          reject(watchdog.error({ stdout, stderr }));
          return;
        }
        if (capturedWorkDir === undefined) {
          reject(new Error(`the rehearsal process closed before printing its workDir (status ${status}, signal ${signal}; stdout: ${stdout}; stderr: ${stderr})`));
          return;
        }
        if (status !== 0 || signal !== null) {
          reject(new Error(`expected a clean exit 0, got status ${status} signal ${signal} (stdout: ${stdout}; stderr: ${stderr})`));
          return;
        }
        resolvePromise(capturedWorkDir);
      });
    });
    expect(existsSync(workDir)).toBe(false);
  });

  it.each([["SIGINT"], ["SIGTERM"]] as const)(
    "ends by the signal itself, without needing SIGKILL, when %s is sent to the whole process group mid-run (crash-only: no handler, the next run sweeps the scratch directory)",
    async (signal) => {
      const { killedOnDeadline, status, closeSignal } = await new Promise<{ killedOnDeadline: boolean; status: number | null; closeSignal: NodeJS.Signals | null }>((resolvePromise, reject) => {
        // detached: true gives this process its own process group (pgid ===
        // its own pid), matching src/lib/install-transaction.interruption.test.ts's
        // established convention — and matching the real mechanism a
        // terminal Ctrl-C uses: the signal reaches every process in the
        // group at once, including whatever the rehearsal (or a real `orbit
        // backup`) has blocked on via spawnSync, which is what actually lets
        // that blocking call return.
        const child = spawn("node", [...nodeImportTsxArgs, "__scratch-directory-signal-rehearse", "20"], {
          detached: true,
          stdio: ["ignore", "pipe", "pipe"],
        });
        const closed = new Promise((resolveClosed) => child.once("close", resolveClosed));
        let stdout = "";
        let stderr = "";
        let capturedWorkDir: string | undefined;
        let killedOnDeadline = false;
        const watchdog = processWatchdog({
          label: "scratchRehearsalSignalled",
          kill: () => {
            killedOnDeadline = true;
            process.kill(-child.pid!, "SIGKILL");
          },
        });
        child.stdout.on("data", (chunk: Buffer) => {
          stdout += chunk.toString();
          watchdog.touch();
          if (capturedWorkDir === undefined) {
            const match = stdout.match(/^workDir=(.+)$/m);
            if (match) {
              capturedWorkDir = match[1];
              if (!existsSync(capturedWorkDir)) {
                reject(new Error(`expected the scratch directory to exist before signalling it: ${capturedWorkDir}`));
                return;
              }
              // Not the instant the "workDir=" line arrives: printing that
              // line and starting the blocking spawnSync("sleep", ...) call
              // are two separate steps in the child, and signalling the
              // process group before the sleep grandchild exists sends the
              // signal to a group that does not yet contain it; spawnSync's
              // own wait loop (confirmed separately not to service the
              // default loop's pending signal data) then blocks for the full
              // sleep regardless. So wait for the sleep to be in the group.
              until("the rehearsal's sleep child to join its process group", () => spawnSync("pgrep", ["-g", String(child.pid), "-x", "sleep"]).status === 0, { unless: closed }).then(
                () => process.kill(-child.pid!, signal),
                reject,
              );
            }
          }
        });
        child.stderr.on("data", (chunk: Buffer) => {
          stderr += chunk.toString();
          watchdog.touch();
        });
        child.on("error", (error) => {
          watchdog.stop();
          reject(error);
        });
        child.on("close", (closeStatus, closeSignal) => {
          watchdog.stop();
          if (capturedWorkDir === undefined) {
            reject(new Error(`the rehearsal process closed before printing its workDir (stdout: ${stdout}; stderr: ${stderr})`));
            return;
          }
          resolvePromise({ killedOnDeadline, status: closeStatus, closeSignal });
        });
      });
      // The point of this test (#1316 note 35314, crash-only engine): the
      // signal ends the process itself, with no in-process handler turning
      // it into an exit code, and not the watchdog's SIGKILL. The scratch
      // directory is left for the next run to sweep, so it is not asserted.
      expect(killedOnDeadline).toBe(false);
      expect(status).toBeNull();
      expect(closeSignal).toBe(signal);
    },
  );
});

// #1151 O1-R6: commandEndMaintenance and commandAuthRecoveryLink each
// resolve their dynamic import()s inside a
// `void (async () => {...})()` IIFE; a module-load failure in one of those
// imports used to escape as an unhandled promise rejection instead of the
// command's own clean, bounded failure message, because the imports ran
// before any try block. Driving a real import failure would mean breaking
// a real module file out from under a real CLI process, which risks leaving
// it broken for whatever else reads the same checkout; this instead proves
// the structural fix directly from the source: each command's own
// `import(` call sites are now textually inside that function's own `try`,
// not before it, so a regression moving them back out fails here.
describe("orbit end-maintenance/auth commands keep their dynamic imports inside a try (#1151 O1-R6)", () => {
  const source = readFileSync(cli, "utf8");

  function functionBody(name: string): string {
    const match = source.match(new RegExp(`function ${name}\\([^)]*\\): void \\{([\\s\\S]*?)\\n\\}\\n`, "mu"));
    if (!match) throw new Error(`Could not find function ${name} in ${cli}`);
    return match[1];
  }

  it.each(["commandEndMaintenance", "commandStartMaintenance", "commandAuthRecoveryLink"])(
    "%s's first import( call comes after its first try {",
    (name) => {
      const body = functionBody(name);
      const firstTry = body.indexOf("try {");
      const firstImport = body.indexOf("import(");
      expect(firstTry).toBeGreaterThanOrEqual(0);
      expect(firstImport).toBeGreaterThanOrEqual(0);
      expect(firstTry).toBeLessThan(firstImport);
    },
  );
});

// #1387: `orbit start-maintenance [--notice <text>] [--until <RFC 3339>]` and
// the one machine-readable stdout line both maintenance commands print. These
// spawn the real CLI. Argument validation happens before any database use, so
// the failed outcomes need no database; the database-unavailable cases point at
// a loopback port nothing listens on. The started / already-active outcomes
// need a database and are proved in tests/integration/maintenance.test.ts.
// Validation failures print result=failed with exit 1.
describe("orbit start-maintenance and the maintenance event line (#1387)", () => {
  const noDatabase = (): NodeJS.ProcessEnv => ({
    ...process.env,
    ORBIT_ENGINE_CONTEXT: "container",
    DATABASE_URL: "postgres://orbit:placeholder@127.0.0.1:1/orbit",
  });
  const run = (args: string[]) => runCli(args, { env: noDatabase() });
  const startLine = /^maintenance action=start result=failed reason=([a-z-]+) until=\S+$/mu;

  it("is a supported command named in the usage list", () => {
    const result = runCli(["totally-not-a-command"]);
    expect(result.stderr).toContain("start-maintenance");
  });

  it.each([
    [["--bogus"]],
    [["extra-positional"]],
    [["--notice"]],
    [["--until"]],
  ])("start-maintenance %j is a usage error: exit 2, no event line", (args) => {
    const result = run(["start-maintenance", ...args]);
    expect(result.status).toBe(2);
    expect(result.stdout).not.toContain("maintenance action=");
    expect(result.stderr).toContain("orbit:");
  });

  it("end-maintenance with an argument is still a usage error: exit 2", () => {
    const result = run(["end-maintenance", "--bogus"]);
    expect(result.status).toBe(2);
  });

  it.each([
    ["an empty notice", ["--notice", ""]],
    ["a 501 character notice", ["--notice", "x".repeat(501)]],
  ])("%s is reason=notice-invalid, exit 1", (_label, args) => {
    const result = run(["start-maintenance", ...args]);
    expect(result.status).toBe(1);
    expect(startLine.exec(result.stdout)?.[1]).toBe("notice-invalid");
  });

  it.each(["tomorrow", "2099-01-01", "2099-01-01T12:00:00", "not a time"])(
    "--until %j is reason=until-invalid, exit 1",
    (until) => {
      const result = run(["start-maintenance", "--until", until]);
      expect(result.status).toBe(1);
      expect(startLine.exec(result.stdout)?.[1]).toBe("until-invalid");
    },
  );

  it.each(["2099-02-30T00:00:00Z", "2099-01-01T24:00:00Z", "2099-13-01T00:00:00Z", "2099-01-01T12:60:00Z", "2099-01-01T12:00:60Z", "2099-01-01T12:00:00+24:00"])(
    "--until %j (a date or time that rolls over) is reason=until-invalid, exit 1",
    (until) => {
      const result = run(["start-maintenance", "--until", until]);
      expect(result.status).toBe(1);
      expect(startLine.exec(result.stdout)?.[1]).toBe("until-invalid");
    },
  );

  it.each([
    ["a control character", "bad\u0007bell"],
    ["more than 8 lines", Array.from({ length: 9 }, (_v, n) => `line ${n}`).join("\n")],
  ])("a notice with %s is reason=notice-invalid even with the database down", (_label, notice) => {
    const result = run(["start-maintenance", "--notice", notice]);
    expect(result.status).toBe(1);
    expect(startLine.exec(result.stdout)?.[1]).toBe("notice-invalid");
  });

  it("--until in the past is reason=until-in-past, exit 1", () => {
    const result = run(["start-maintenance", "--until", "2000-01-01T00:00:00Z"]);
    expect(result.status).toBe(1);
    expect(startLine.exec(result.stdout)?.[1]).toBe("until-in-past");
  });

  it("a 500 character notice and a future offset time pass validation (the failure is then the database)", () => {
    const result = run(["start-maintenance", "--notice", "x".repeat(500), "--until", "2099-01-01T12:00:00+02:00"]);
    expect(result.status).toBe(1);
    expect(startLine.exec(result.stdout)?.[1]).toBe("database-unavailable");
  });

  it("the default notice is accepted: with no arguments the only failure is the database", () => {
    const result = run(["start-maintenance"]);
    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(/^maintenance action=start result=failed reason=database-unavailable until=none$/mu);
    expect(result.stdout + result.stderr).not.toContain("placeholder");
  });

  it("end-maintenance prints its event line when the database is unavailable, and keeps exit 1", () => {
    const result = run(["end-maintenance"]);
    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(/^maintenance action=end result=failed reason=database-unavailable cancelled=0$/mu);
    expect(result.stdout + result.stderr).not.toContain("placeholder");
  });
});
