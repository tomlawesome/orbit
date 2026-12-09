import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS, failOnProcessDeadline, processGuard } from "./process-budget.mjs";

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS });

/**
 * #725: docs/installer-guarantees.md (update-and-start.sh, guarantee 3) says
 * the script updates with `git pull --ff-only`, so a checkout whose history
 * has diverged from its remote is refused rather than merged or rebased, and
 * nothing is built. This runs the real script, unchanged, from a scratch clone
 * of a bare "origin", with scripts/deploy-container.sh replaced by a stub that
 * records its arguments. HOME and GIT_CONFIG_GLOBAL point into the scratch
 * directory so the host's git configuration cannot change the outcome.
 */
const repoRoot = resolve(import.meta.dirname, "..");

let root;
let origin;
let clone;
let deployLog;
let gitEnv;

function git(cwd, ...args) {
  const result = spawnSync("git", args, { ...processGuard(), cwd, env: gitEnv, encoding: "utf8" });
  failOnProcessDeadline(result, { label: `git ${args.join(" ")}` });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  return result.stdout.trim();
}

function configure(cwd) {
  git(cwd, "config", "user.name", "Test");
  git(cwd, "config", "user.email", "test@example.test");
  git(cwd, "config", "commit.gpgsign", "false");
}

function writeStub(exitCode) {
  const stub = join(clone, "scripts", "deploy-container.sh");
  writeFileSync(stub, `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> ${JSON.stringify(deployLog)}\nexit ${exitCode}\n`);
  chmodSync(stub, 0o755);
}

function commitFile(cwd, name, body, message) {
  writeFileSync(join(cwd, name), body);
  git(cwd, "add", name);
  git(cwd, "commit", "-q", "-m", message);
}

/** A second clone used to push commits to origin that the checkout lacks. */
function pushToOrigin(name, body) {
  const other = join(root, "other");
  if (!existsSync(other)) {
    git(root, "clone", "-q", origin, other);
    configure(other);
  }
  git(other, "pull", "-q", "--ff-only");
  commitFile(other, name, body, `origin: ${name}`);
  git(other, "push", "-q", "origin", "HEAD");
  return git(other, "rev-parse", "HEAD");
}

function runUpdate() {
  const result = spawnSync("bash", [join(clone, "scripts", "update-and-start.sh")], {
    ...processGuard(),
    cwd: root,
    env: gitEnv,
    encoding: "utf8",
  });
  return failOnProcessDeadline(result, { label: "update-and-start.sh" });
}

function deployCalls() {
  return existsSync(deployLog) ? readFileSync(deployLog, "utf8").split("\n").filter(Boolean) : [];
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "orbit-update-and-start-"));
  const home = join(root, "home");
  mkdirSync(home);
  const globalConfig = join(home, "gitconfig");
  writeFileSync(globalConfig, "");
  gitEnv = {
    PATH: process.env.PATH,
    HOME: home,
    GIT_CONFIG_GLOBAL: globalConfig,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    LANG: "C",
  };
  deployLog = join(root, "deploy.log");
  origin = join(root, "origin.git");
  clone = join(root, "checkout");

  git(root, "init", "-q", "--bare", "-b", "main", origin);
  git(root, "clone", "-q", origin, clone);
  configure(clone);
  git(clone, "checkout", "-q", "-b", "main");
  mkdirSync(join(clone, "scripts"));
  copyFileSync(join(repoRoot, "scripts", "update-and-start.sh"), join(clone, "scripts", "update-and-start.sh"));
  writeStub(0);
  // The deploy log lives outside the checkout, so the tree stays clean.
  git(clone, "add", "scripts");
  git(clone, "commit", "-q", "-m", "initial");
  git(clone, "push", "-q", "-u", "origin", "main");
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("update-and-start.sh (#725)", () => {
  it("refuses a checkout that has diverged from origin and never builds", () => {
    pushToOrigin("remote.txt", "remote\n");
    commitFile(clone, "local.txt", "local\n", "local change");
    const localHead = git(clone, "rev-parse", "HEAD");

    const result = runUpdate();

    expect(result.status).not.toBe(0);
    // The refusal is git's own fast-forward check, not some other failure.
    expect(result.stderr).toMatch(/fast-forward/i);
    expect(deployCalls()).toEqual([]);
    expect(git(clone, "rev-parse", "HEAD")).toBe(localHead);
    expect(git(clone, "rev-list", "--merges", "--count", "HEAD")).toBe("0");
  });

  it("fast-forwards when origin is ahead, then builds exactly once", () => {
    const originHead = pushToOrigin("remote.txt", "remote\n");

    const result = runUpdate();

    expect(result.status, result.stderr).toBe(0);
    expect(git(clone, "rev-parse", "HEAD")).toBe(originHead);
    expect(deployCalls()).toEqual(["--build"]);
  });

  it("passes a failing build's exit status through", () => {
    writeStub(7);
    git(clone, "commit", "-q", "-am", "failing build stub");
    git(clone, "push", "-q", "origin", "main");

    const result = runUpdate();

    expect(result.status).toBe(7);
    expect(deployCalls()).toEqual(["--build"]);
  });
});
