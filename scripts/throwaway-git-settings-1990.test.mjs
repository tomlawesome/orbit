/**
 * Tests that make a throwaway git repository must not pick up the machine's
 * own git settings (#1990): a slow commit hook set there made them time out.
 * The default vitest project shuts the user and system settings out through
 * tests/support/throwaway-git.ts; node:test files get no vitest setup, so each
 * shuts them out itself.
 *
 * Real git runs here in a temporary HOME whose settings hold a made-up probe
 * probe value; nothing on the machine is read or written.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const repo = join(import.meta.dirname, "..");
const MADE_UP_VALUE = "Throwaway Probe 1990";
const PAIR_VALUE = "Pair Probe 1990";

const scratch = [];
afterEach(() => {
  while (scratch.length > 0) rmSync(scratch.pop(), { recursive: true, force: true });
});

/** A temporary HOME whose .gitconfig and XDG config both set a probe value. */
function fakeHome() {
  const home = mkdtempSync(join(tmpdir(), "throwaway-git-1990-"));
  scratch.push(home);
  writeFileSync(join(home, ".gitconfig"), `[throwaway]\n\tprobe = ${MADE_UP_VALUE}\n`);
  const xdg = join(home, "xdg");
  mkdirSync(join(xdg, "git"), { recursive: true });
  writeFileSync(join(xdg, "git", "config"), `[throwaway]\n\tprobe = ${MADE_UP_VALUE}\n`);
  return { home, xdg };
}

/** The inherited environment plus the fake HOME, minus any git config pairs. */
function inheritedEnv(extra = {}) {
  const env = { ...process.env };
  delete env.GIT_CONFIG_COUNT;
  for (const key of Object.keys(env)) {
    if (/^GIT_CONFIG_(KEY|VALUE)_\d+$/.test(key)) delete env[key];
  }
  return { ...env, ...extra };
}

function probeValue(env) {
  const r = spawnSync("git", ["config", "--get", "throwaway.probe"], { encoding: "utf8", env });
  return r.stdout.trim();
}

describe("the default vitest project shuts the machine's git settings out", () => {
  it("sets both switches in every test file's environment", () => {
    expect(process.env.GIT_CONFIG_GLOBAL).toBe("/dev/null");
    expect(process.env.GIT_CONFIG_NOSYSTEM).toBe("1");
  });

  it("is a setup file of the default project", () => {
    const config = readFileSync(join(repo, "vitest.config.ts"), "utf8");
    expect(config).toContain("tests/support/throwaway-git.ts");
  });

  it("makes git ignore the user's settings file in HOME", () => {
    const { home } = fakeHome();
    expect(probeValue(inheritedEnv({ HOME: home }))).toBe("");
  });

  it("makes git ignore the settings under XDG_CONFIG_HOME", () => {
    const { home, xdg } = fakeHome();
    rmSync(join(home, ".gitconfig"));
    expect(probeValue(inheritedEnv({ HOME: home, XDG_CONFIG_HOME: xdg }))).toBe("");
  });

  it("can tell the difference: without the two switches git finds the name", () => {
    const { home } = fakeHome();
    const env = inheritedEnv({ HOME: home });
    delete env.GIT_CONFIG_GLOBAL;
    delete env.GIT_CONFIG_NOSYSTEM;
    expect(probeValue(env)).toBe(MADE_UP_VALUE);
  });

  it("can tell the difference for the XDG file too", () => {
    const { home, xdg } = fakeHome();
    rmSync(join(home, ".gitconfig"));
    const env = inheritedEnv({ HOME: home, XDG_CONFIG_HOME: xdg });
    delete env.GIT_CONFIG_GLOBAL;
    delete env.GIT_CONFIG_NOSYSTEM;
    expect(probeValue(env)).toBe(MADE_UP_VALUE);
  });

  it("still reads settings passed through GIT_CONFIG_COUNT pairs", () => {
    const { home } = fakeHome();
    const env = inheritedEnv({
      HOME: home,
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "throwaway.probe",
      GIT_CONFIG_VALUE_0: PAIR_VALUE,
    });
    expect(probeValue(env)).toBe(PAIR_VALUE);
  });

  it("leaves the count and pair variables alone in the setup file", () => {
    const source = readFileSync(join(repo, "tests", "support", "throwaway-git.ts"), "utf8");
    expect(source).not.toMatch(/GIT_CONFIG_(COUNT|KEY|VALUE)/);
  });
});

describe("node:test files that commit in a throwaway repository", () => {
  const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: repo, encoding: "utf8" })
    .split("\0")
    .filter((f) => /\.test\.(mjs|js|ts)$/.test(f));
  const committers = tracked.filter((f) => {
    const text = readFileSync(join(repo, f), "utf8");
    return /from\s+["']node:test["']/.test(text) && /["']commit["']|git commit/.test(text);
  });

  it("finds at least the four known files", () => {
    for (const known of [
      "scripts/bump-launcher-pin.test.mjs",
      "scripts/test-backend-poppler-precheck.test.mjs",
      "scripts/test-backend-build-path.test.mjs",
      "scripts/ci/repin-base-image.test.mjs",
    ]) {
      expect(committers).toContain(known);
    }
  });

  it("shuts both git settings out in each one", () => {
    const missing = committers.filter((f) => {
      const text = readFileSync(join(repo, f), "utf8");
      return !(text.includes("GIT_CONFIG_GLOBAL") && text.includes("GIT_CONFIG_NOSYSTEM"));
    });
    expect(missing).toEqual([]);
  });
});
