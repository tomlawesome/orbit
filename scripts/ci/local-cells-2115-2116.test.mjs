import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

/*
 * #2116 (throwaway registry leaves its volume) and #2115 (local upgrade cell
 * takes the Compose name "orbit"). Everything runs against stub `docker`,
 * `git` and installer scripts on PATH; no real container or volume is touched.
 *
 * #2116: registry:2 declares a volume for /var/lib/registry, so every removal
 * of the throwaway registry container must pass --volumes / -v.
 * #2115: every local stack the upgrade cells start gets its own Compose project
 * name `orbit-cell-<slot>-<shape>-<random>`, set before the old installer runs
 * (environment or .env-orbit); cleanup names that project, never bare `orbit`.
 * The cells are driven end to end with the REAL shapes (plain.sh) and stub
 * installers, so the test is indifferent to whether the name is set by the
 * cell script or by the shape's provision step.
 */
const ci = fileURLToPath(new URL(".", import.meta.url));
const cleanScript = join(ci, "clean-up-installer.sh");
const cellScript = join(ci, "upgrade-cell.sh");
const rollbackScript = join(ci, "upgrade-cell-rollback.sh");
const shapesDir = join(ci, "upgrade-shapes");
const repairScript = join(ci, "..", "test-repair-journeys.sh");

const scratch = [];
afterEach(() => {
  for (const d of scratch.splice(0)) rmSync(d, { recursive: true, force: true });
});
function tmp() {
  const d = mkdtempSync(join(tmpdir(), "cells-2115-"));
  scratch.push(d);
  return d;
}
function exe(path, body) {
  writeFileSync(path, `#!/usr/bin/env bash\n${body}\n`);
  chmodSync(path, 0o755);
}

const hasVolumeFlag = (args) => args.some((a) => a === "--volumes" || a === "-v" || /^-[a-zA-Z]*v[a-zA-Z]*$/.test(a));

describe("#2116 registry removal takes its volume", () => {
  it("clean-up-installer.sh removes the registry with --volumes", () => {
    const root = tmp();
    const bin = join(root, "bin");
    mkdirSync(bin);
    const log = join(root, "calls.log");
    writeFileSync(log, "");
    const id = "a".repeat(64);
    exe(
      join(bin, "docker"),
      `printf '%s\\n' "$*" >> "${log}"
if [ "$1" = inspect ]; then echo ${id}; fi
exit 0`,
    );
    const r = spawnSync("bash", [cleanScript], {
      encoding: "utf8",
      env: { PATH: `${bin}:${process.env.PATH}`, HOME: root, RUNNER_TEMP: root, REGISTRY_NAME: "orbit-fake-registry", REGISTRY_ID: id },
    });
    expect(r.status, r.stderr).toBe(0);
    const rm = readFileSync(log, "utf8").split("\n").filter((l) => /^rm\b/.test(l));
    expect(rm.length).toBeGreaterThan(0);
    for (const line of rm) expect(hasVolumeFlag(line.split(/\s+/)), `docker ${line}`).toBe(true);
  });

  it("test-repair-journeys.sh removes the registry container with --volumes everywhere", () => {
    const src = readFileSync(repairScript, "utf8").split("\n");
    const rm = src
      .map((text, i) => ({ text, n: i + 1 }))
      .filter(({ text }) => /docker\s+rm\b/.test(text) && /\$\{?registry_name\}?/.test(text));
    expect(rm.length).toBeGreaterThanOrEqual(2);
    for (const { text, n } of rm) expect(hasVolumeFlag(text.trim().split(/\s+/)), `line ${n}: ${text.trim()}`).toBe(true);
  });
});

describe("#2115 upgrade cells get their own Compose project name", () => {
  function world() {
    const root = tmp();
    const dirs = Object.fromEntries(["bin", "fakes", "old-tree", "target", "work"].map((d) => [d, join(root, d)]));
    for (const d of Object.values(dirs)) mkdirSync(d, { recursive: true });
    const calls = join(root, "calls.log");
    const installs = join(root, "installs.log");
    writeFileSync(calls, "");
    writeFileSync(installs, "");
    writeFileSync(join(dirs["old-tree"], ".env-orbit.example"), "ORBIT_PORT=3000\n");
    const manifest = join(root, "manifest.json");
    writeFileSync(manifest, JSON.stringify({ digest: `sha256:${"a".repeat(64)}`, image: { digest: `sha256:${"a".repeat(64)}` } }));
    // Old installer: what it sees is the env and the env file at that moment.
    exe(
      join(dirs.fakes, "old-install.sh"),
      `printf 'env=%s file=%s\\n' "\${COMPOSE_PROJECT_NAME:-}" "$(sed -n 's/^COMPOSE_PROJECT_NAME=//p' .env-orbit 2>/dev/null | tail -n 1)" >> "${installs}"
exit 0`,
    );
    exe(join(dirs.fakes, "new-install.sh"), "exit 0");
    exe(join(dirs.fakes, "seed.sh"), "exit 0");
    // docker: log args, the project env var and the cwd's env-file project.
    exe(
      join(dirs.bin, "docker"),
      `printf '%s\\t%s\\t%s\\n' "\${COMPOSE_PROJECT_NAME:-}" "$(sed -n 's/^COMPOSE_PROJECT_NAME=//p' .env-orbit 2>/dev/null | tail -n 1)" "$*" >> "${calls}"
exit 0`,
    );
    exe(join(dirs.bin, "git"), "exit 0");
    const env = {
      PATH: `${dirs.bin}:${process.env.PATH}`,
      HOME: root,
      SLOT: "latest-1",
      SHAPE: "plain",
      ORBIT_UPGRADE_MATRIX: "true",
      ORBIT_UPGRADE_SLOT_LATEST_1: "v0.3.5",
      IMAGE_NAME: "orbit/candidate-fake",
      ORBIT_RELEASE_MANIFEST: manifest,
      UPGRADE_CELL_OLD_INSTALLER: join(dirs.fakes, "old-install.sh"),
      UPGRADE_CELL_NEW_INSTALLER: join(dirs.fakes, "new-install.sh"),
      UPGRADE_CELL_SKIP_REGISTRY: "1",
      UPGRADE_CELL_SEED: join(dirs.fakes, "seed.sh"),
      UPGRADE_CELL_SHAPES_DIR: shapesDir,
      UPGRADE_CELL_OLD_TREE: dirs["old-tree"],
      UPGRADE_CELL_TARGET: dirs.target,
      RUNNER_TEMP: root,
    };
    return { dirs, calls, installs, env };
  }
  function run(script, w) {
    return spawnSync("bash", [script], { cwd: w.dirs.work, encoding: "utf8", env: w.env, timeout: 60_000 });
  }
  // The name the old installer saw: its environment, else the env file it read.
  function installerName(w) {
    const line = readFileSync(w.installs, "utf8").split("\n").find(Boolean) ?? "";
    const m = /^env=(\S*) file=(\S*)$/.exec(line);
    expect(m, `old installer was not run: ${JSON.stringify(line)}`).not.toBeNull();
    return m[1] || m[2];
  }
  // Project each `docker compose ... down` call acts on, as Compose resolves it:
  // -p/--project-name, else COMPOSE_PROJECT_NAME, else the env-file's.
  function downProjects(w) {
    return readFileSync(w.calls, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => l.split("\t"))
      .filter(([, , args]) => /^compose\b/.test(args) && /\bdown\b/.test(args))
      .map(([envVar, envFile, args]) => {
        const a = args.split(/\s+/);
        const i = a.findIndex((x) => x === "-p" || x === "--project-name");
        const eq = a.find((x) => x.startsWith("--project-name="));
        return (i >= 0 ? a[i + 1] : eq ? eq.slice(15) : envVar || envFile) || "";
      });
  }
  const cells = [
    ["upgrade-cell.sh (plain shape)", cellScript],
    ["upgrade-cell-rollback.sh", rollbackScript],
  ];

  for (const [label, script] of cells) {
    it(`${label}: the old installer sees an orbit-cell-* project name, not orbit`, () => {
      const w = world();
      run(script, w);
      const name = installerName(w);
      expect(name).not.toBe("orbit");
      expect(name).toMatch(/^orbit-cell-/);
    });

    it(`${label}: two runs get different project names`, () => {
      const a = world();
      const b = world();
      run(script, a);
      run(script, b);
      expect(installerName(a)).not.toBe(installerName(b));
    });

    it(`${label}: clean-up compose calls name the cell's project, never bare orbit`, () => {
      const w = world();
      run(script, w);
      const name = installerName(w);
      const downs = downProjects(w);
      expect(name).toMatch(/^orbit-cell-/);
      expect(downs.length).toBeGreaterThan(0);
      for (const p of downs) {
        expect(p).not.toBe("orbit");
        expect(p).toBe(name);
      }
    });
  }

  it("the rollback cell's name carries its own shape, not the plain cell's", () => {
    const w = world();
    run(rollbackScript, w);
    expect(installerName(w)).toMatch(/^orbit-cell-latest-1-rollback-/);
  });

  it("plain.sh provision alone leaves no bare orbit project in the env file", () => {
    const w = world();
    const r = spawnSync("bash", [join(shapesDir, "plain.sh"), "provision", w.dirs.target, w.dirs["old-tree"]], {
      encoding: "utf8",
      env: { ...w.env, COMPOSE_PROJECT_NAME: "orbit-cell-latest-1-plain-abc123" },
    });
    expect(r.status, r.stderr).toBe(0);
    const env = readFileSync(join(w.dirs.target, ".env-orbit"), "utf8");
    expect(env).not.toMatch(/^COMPOSE_PROJECT_NAME=orbit$/m);
  });
});
