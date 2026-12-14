import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
  appendFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

/*
 * scripts/ci/upgrade-shapes/<shape>.sh (#1662): the five configuration shapes
 * of the upgrade matrix (#1647). Written from the issue text alone.
 *
 * Spec gaps decided here (the builder should confirm or amend the spec):
 *  - the shapes run with the target as the working directory's argument
 *    only; a fake `docker` first on PATH plays the daemon. It prints the
 *    container environment as NAME=value lines for any command that is not
 *    `docker compose ...`, and for `docker compose ... ps` prints the service
 *    names. FAKE_DOCKER_DOWN=1 makes it behave as if nothing is running.
 *  - oidc drift is edited into .env-orbit, which also breaks env-file-intact;
 *    the test accepts either id because the snapshot layout is unspecified.
 *  - overlay-retired drift includes "nothing running" (the mail overlay adds
 *    no service of its own, only orbit-app environment and a secret).
 *  - #1817: the update retires the mail shape's SMTP_* lines, the overlay
 *    and the password file once Orbit reports the mail settings imported.
 *    retire() below plays that update (scripts/install.sh retire_smtp_lines);
 *    the fake answers `compose ... exec -T orbit-app ... mail-sending-status`
 *    with FAKE_MAIL_STATUS (default the imported line), exit
 *    FAKE_MAIL_STATUS_EXIT (default 0).
 */
const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
const shapesDir = join(repoRoot, "scripts/ci/upgrade-shapes");
const SHAPES = ["plain", "mail", "secrets-file", "oidc", "all-keys"];
const SECRET_FILE_SHAPES = ["secrets-file", "mail"];
const hasDocker = spawnSync("docker", ["compose", "version"], { stdio: "ignore" }).status === 0;

const scratch = [];
function tmp(label) {
  const dir = mkdtempSync(join(tmpdir(), `orbit-upgrade-shapes-${label}-`));
  scratch.push(dir);
  return dir;
}
afterEach(() => {
  while (scratch.length > 0) rmSync(scratch.pop(), { recursive: true, force: true });
});

const CONTAINER_ENV_SECRET = "fake-container-env-value-0a1b2c3d";

function fakeDocker(root) {
  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  const path = join(bin, "docker");
  writeFileSync(
    path,
    `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "\${FAKE_DOCKER_LOG:?}"
if [ "\${1:-}" = compose ]; then
  case " $* " in
    *" up "*) exit "\${FAKE_DOCKER_UP_EXIT:-0}" ;;
    *" ps "*) [ "\${FAKE_DOCKER_DOWN:-0}" = 1 ] || printf 'orbit-app\\norbit-db\\n' ;;
    *" exec "*mail-sending-status*)
      [ "\${FAKE_DOCKER_DOWN:-0}" = 1 ] && exit 1
      printf '%s\\n' "\${FAKE_MAIL_STATUS-mail-sending source=imported imported-from-environment=true}"
      exit "\${FAKE_MAIL_STATUS_EXIT:-0}" ;;
  esac
  exit 0
fi
[ "\${FAKE_DOCKER_DOWN:-0}" = 1 ] && exit 1
# docker inspect orbit ...: the Compose label com.docker.compose.project.config_files
# (the format string is ignored; FAKE_CONFIG_FILES is the label's value, #2118).
if [ "\${1:-}" = inspect ]; then
  printf '%s\\n' "\${FAKE_CONFIG_FILES-/srv/orbit/docker-compose.yml}"
  exit 0
fi
cat "\${FAKE_DOCKER_ENV:?}"
exit 0
`,
  );
  chmodSync(path, 0o755);
  return bin;
}

const mode = (p) => statSync(p).mode & 0o777;

function parseEnv(text) {
  const out = {};
  for (const line of text.split("\n")) {
    const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (m) out[m[1]] = m[2];
  }
  return out;
}

function makeWorld(shape) {
  const root = tmp(shape);
  const oldTree = join(root, "old");
  mkdirSync(oldTree);
  // Built from the real example, plus keys only this "old release" documents.
  copyFileSync(join(repoRoot, ".env-orbit.example"), join(oldTree, ".env-orbit.example"));
  appendFileSync(
    join(oldTree, ".env-orbit.example"),
    "\n# Documented only by the fixture's old release.\n# ORBIT_FIXTURE_OLD_ONLY_KEY=fixture-old-value\n",
  );
  const target = join(root, "target");
  mkdirSync(target);
  for (const f of ["docker-compose.yml", "docker-compose.mail.yml"]) {
    copyFileSync(join(repoRoot, f), join(target, f));
  }
  const bin = fakeDocker(root);
  const envFile = join(root, "container-env");
  const log = join(root, "docker.log");
  writeFileSync(log, "");
  const env = {
    PATH: `${bin}:${process.env.PATH}`,
    HOME: root,
    FAKE_DOCKER_LOG: log,
    FAKE_DOCKER_ENV: envFile,
  };
  return { root, oldTree, target, envFile, log, env, shape };
}

function run(world, verb, extraEnv = {}) {
  const r = spawnSync(
    "bash",
    [join(shapesDir, `${world.shape}.sh`), verb, world.target, world.oldTree],
    { cwd: repoRoot, encoding: "utf8", env: { ...world.env, ...extraEnv }, timeout: 60_000 },
  );
  world.outputs = (world.outputs ?? "") + r.stdout + r.stderr;
  return r;
}

// The container as the (fake) daemon reports it: every *_FILE name from
// .env-orbit, the names compose always sets, and one value-bearing variable
// that must never be echoed.
function writeContainerEnv(world) {
  const names = new Set([
    "SESSION_SECRET_FILE",
    "DOCUMENT_KEK_FILE",
    "POSTGRES_PASSWORD_FILE",
    "VAPID_PRIVATE_KEY_FILE",
    "ORBIT_IMAGE",
  ]);
  const dotenv = parseEnv(readFileSync(join(world.target, ".env-orbit"), "utf8"));
  for (const k of Object.keys(dotenv)) if (k.endsWith("_FILE")) names.add(k);
  if (world.shape === "mail" && !world.retired) names.add("SMTP_PASSWORD_FILE");
  const lines = [...names].map((n) => `${n}=/run/orbit-secrets/${n.toLowerCase()}`);
  lines.push(`ORBIT_UNRELATED_TOKEN=${CONTAINER_ENV_SECRET}`);
  writeFileSync(world.envFile, `${lines.join("\n")}\n`);
}

function secretValues(world) {
  const values = new Set([CONTAINER_ENV_SECRET]);
  const dir = join(world.target, ".orbit-secrets");
  if (existsSync(dir)) {
    for (const f of readdirSync(dir)) {
      const v = readFileSync(join(dir, f), "utf8").trim();
      if (v.length >= 8) values.add(v);
    }
  }
  const envPath = join(world.target, ".env-orbit");
  if (existsSync(envPath)) {
    for (const [k, v] of Object.entries(parseEnv(readFileSync(envPath, "utf8")))) {
      if (!k.endsWith("_FILE") && /(SECRET|PASSWORD|KEK|TOKEN|PRIVATE_KEY)$/.test(k) && v.length >= 8) {
        values.add(v);
      }
    }
  }
  return [...values];
}

function expectNoSecrets(world) {
  const secrets = secretValues(world);
  for (const s of secrets) expect(world.outputs).not.toContain(s);
}

function installed(shape) {
  const world = makeWorld(shape);
  const p = run(world, "provision");
  expect(p.status, p.stdout + p.stderr).toBe(0);
  writeContainerEnv(world);
  const a = run(world, "after_install");
  expect(a.status, a.stdout + a.stderr).toBe(0);
  if (shape === "mail") writeContainerEnv(world); // COMPOSE_FILE line is now in .env-orbit
  return world;
}

// What the update does to the mail shape once the settings are imported (#1817,
// scripts/install.sh retire_smtp_lines): the SMTP_* keys and the overlay's
// COMPOSE_FILE entry leave .env-orbit, the overlay and the password file are
// deleted (the secrets directory stays), and orbit-app runs without the overlay.
const SMTP_KEYS = /^SMTP_(HOST|PORT|SECURITY|USER|PASSWORD|PASSWORD_FILE|FROM)=/;
function retire(world) {
  const p = join(world.target, ".env-orbit");
  const kept = readFileSync(p, "utf8")
    .split("\n")
    .filter((l) => !SMTP_KEYS.test(l))
    .map((l) => (l === "COMPOSE_FILE=docker-compose.yml:docker-compose.mail.yml" ? "COMPOSE_FILE=docker-compose.yml" : l));
  writeFileSync(p, kept.join("\n"));
  rmSync(join(world.target, "docker-compose.mail.yml"));
  rmSync(join(world.target, ".orbit-secrets/smtp-password"));
  world.retired = true;
  writeContainerEnv(world);
}

// Installed, then updated: the mail shape's update retires the SMTP lines.
function updated(shape) {
  const world = installed(shape);
  if (shape === "mail") retire(world);
  return world;
}

function snapshotFiles(world) {
  const dir = join(world.target, ".upgrade-snapshot");
  expect(existsSync(dir)).toBe(true);
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((d) => d.isFile())
    .map((d) => join(d.parentPath ?? d.path, d.name));
}

describe.each(SHAPES)("%s shape: provision", (shape) => {
  it("writes .env-orbit at 600 and any secrets dir at 700 with 600 files", () => {
    const world = makeWorld(shape);
    const r = run(world, "provision");
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(mode(join(world.target, ".env-orbit"))).toBe(0o600);
    const secrets = join(world.target, ".orbit-secrets");
    if (existsSync(secrets)) {
      expect(mode(secrets)).toBe(0o700);
      for (const f of readdirSync(secrets)) expect(mode(join(secrets, f))).toBe(0o600);
    }
    expectNoSecrets(world);
  });

  it("gives a complete headless config: 64-hex secret files, https APP_URL, loopback bind (spike findings)", () => {
    const world = makeWorld(shape);
    run(world, "provision");
    const secrets = join(world.target, ".orbit-secrets");
    for (const f of readdirSync(secrets)) {
      expect(readFileSync(join(secrets, f), "utf8").trim(), f).toMatch(/^[0-9a-f]{64}$/);
    }
    expect(readdirSync(secrets)).toContain("postgres-password");
    const env = parseEnv(readFileSync(join(world.target, ".env-orbit"), "utf8"));
    expect(env.APP_URL).toMatch(/^https:\/\//);
    expect(env.ORBIT_BIND_ADDRESS).toBe("127.0.0.1");
    expect(env.ORBIT_PORT).toBeTruthy();
  });

  it("builds only from keys the old release's example documents", () => {
    const world = makeWorld(shape);
    run(world, "provision");
    const keys = Object.keys(parseEnv(readFileSync(join(world.target, ".env-orbit"), "utf8")));
    const documented = new Set(
      [...readFileSync(join(world.oldTree, ".env-orbit.example"), "utf8").matchAll(/^#?\s*([A-Z][A-Z0-9_]*)=/gm)].map((m) => m[1]),
    );
    for (const k of keys) {
      // COMPOSE_FILE is added by after_install in the mail shape, not here.
      expect(documented.has(k), `${shape} wrote undocumented key ${k}`).toBe(true);
    }
  });

  it.skipIf(!hasDocker)("gives a .env-orbit that docker compose config accepts", () => {
    const world = makeWorld(shape);
    run(world, "provision");
    const r = spawnSync("docker", ["compose", "--env-file", ".env-orbit", "config", "-q"], {
      cwd: world.target,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        HOME: world.root,
        ORBIT_IMAGE: `127.0.0.1:5000/orbit/test@sha256:${"1".repeat(64)}`,
      },
    });
    expect(r.status, r.stderr).toBe(0);
  });
});

// Reason shown when docker is absent, so a skip is never silent.
it.skipIf(hasDocker)("docker compose config checks are skipped: docker is not installed on this host", () => {});

describe("shape contents", () => {
  it("plain keeps the example's defaults: OIDC off, no SMTP host", () => {
    const world = makeWorld("plain");
    run(world, "provision");
    const env = parseEnv(readFileSync(join(world.target, ".env-orbit"), "utf8"));
    expect(env.ORBIT_AUTH_OIDC ?? "false").toBe("false");
    expect(env.SMTP_HOST ?? "").toBe("");
  });

  it("secrets-file keeps every secret as a *_FILE reference to an existing 600 file", () => {
    const world = makeWorld("secrets-file");
    run(world, "provision");
    const env = parseEnv(readFileSync(join(world.target, ".env-orbit"), "utf8"));
    for (const direct of ["SESSION_SECRET", "DOCUMENT_KEK", "POSTGRES_PASSWORD", "SMTP_PASSWORD", "OIDC_CLIENT_SECRET"]) {
      expect(env[direct] ?? "", `${direct} must not be set directly`).toBe("");
    }
    for (const ref of ["SESSION_SECRET_FILE", "DOCUMENT_KEK_FILE", "POSTGRES_PASSWORD_FILE"]) {
      expect(env[ref], ref).toBeTruthy();
      const file = join(world.target, env[ref]);
      expect(existsSync(file), file).toBe(true);
      expect(mode(file)).toBe(0o600);
    }
  });

  it("oidc sets issuer, client id and a client-secret file", () => {
    const world = makeWorld("oidc");
    run(world, "provision");
    const env = parseEnv(readFileSync(join(world.target, ".env-orbit"), "utf8"));
    expect(env.OIDC_ISSUER).toBeTruthy();
    expect(env.OIDC_CLIENT_ID).toBeTruthy();
    expect(env.OIDC_CLIENT_SECRET_FILE).toBeTruthy();
    expect(env.OIDC_CLIENT_SECRET ?? "").toBe("");
  });

  it("oidc issues from the stand-in provider's issuer (#1750)", () => {
    const world = makeWorld("oidc");
    run(world, "provision");
    const env = parseEnv(readFileSync(join(world.target, ".env-orbit"), "utf8"));
    expect(env.OIDC_ISSUER).toBe("https://orbit-oidc.invalid:4443/");
  });

  it("mail provisions without the overlay line, SMTP_HOST or the password file (#1748)", () => {
    const world = makeWorld("mail");
    run(world, "provision");
    const env = parseEnv(readFileSync(join(world.target, ".env-orbit"), "utf8"));
    expect(env.SMTP_HOST ?? "").toBe("");
    expect(env.COMPOSE_FILE ?? "").toBe("");
  });

  it("all-keys sets a key only the old example documents, and every uncommented key", () => {
    const world = makeWorld("all-keys");
    run(world, "provision");
    const text = readFileSync(join(world.target, ".env-orbit"), "utf8");
    const env = parseEnv(text);
    expect(env.ORBIT_FIXTURE_OLD_ONLY_KEY).toBeTruthy();
    const example = readFileSync(join(world.oldTree, ".env-orbit.example"), "utf8");
    for (const m of example.matchAll(/^([A-Z][A-Z0-9_]*)=/gm)) {
      expect(Object.keys(env), m[1]).toContain(m[1]);
    }
  });

  it("other shapes do not set the fixture's old-only key", () => {
    const world = makeWorld("plain");
    run(world, "provision");
    const env = parseEnv(readFileSync(join(world.target, ".env-orbit"), "utf8"));
    expect(env.ORBIT_FIXTURE_OLD_ONLY_KEY).toBeUndefined();
  });
});

/*
 * #1748: the old release (v0.3.4 to v0.3.6) must be handed a complete config.
 * Expectations come from v0.3.6 src/lib/config-contract.ts:
 *  - mail group (around 568-577): ready only when SMTP_HOST and SMTP_USER are
 *    set and exactly one of SMTP_PASSWORD / SMTP_PASSWORD_FILE is set. The
 *    contract puts no constraint on the SMTP_PASSWORD_FILE path and does not
 *    stat the file. The path chosen is `.orbit-secrets/smtp-password`: the host
 *    file docker-compose.mail.yml (v0.3.6) mounts (`file: ./.orbit-secrets/smtp-password`),
 *    the name create-test-configuration.sh writes, and the form every other
 *    *_FILE key in this shape uses. Modes: directory 700, file 600, as the
 *    installer's other secret files.
 *  - oidc (106-108, 526-541): OIDC_CLIENT_SECRET_FILE must equal
 *    /run/orbit-secrets/orbit-oidc-client-secret, OIDC_CLIENT_SECRET empty,
 *    host `.orbit-secrets` mode 700 and the host file mode 600, regular, non-empty.
 */
describe.each(["mail", "all-keys"])("%s shape: no mail group for the old install (#1748)", (shape) => {
  it("provision leaves SMTP_HOST out, so the seed login is not 'pending'", () => {
    const world = makeWorld(shape);
    const r = run(world, "provision");
    expect(r.status, r.stdout + r.stderr).toBe(0);
    const env = parseEnv(readFileSync(join(world.target, ".env-orbit"), "utf8"));
    expect(env.SMTP_HOST ?? "").toBe("");
  });
});

it("all-keys still sets the other keys: the old-only key and the example's active keys (#1748)", () => {
  const world = makeWorld("all-keys");
  run(world, "provision");
  const env = parseEnv(readFileSync(join(world.target, ".env-orbit"), "utf8"));
  expect(env.ORBIT_FIXTURE_OLD_ONLY_KEY).toBeTruthy();
  expect(env.SMTP_HOST ?? "").toBe("");
  for (const k of ["SMTP_PORT", "SMTP_SECURITY", "SMTP_FROM"]) expect(env[k], k).toBeTruthy();
});

describe("mail shape: complete mail group after after_install (#1748)", () => {
  it("sets SMTP_HOST, SMTP_USER, SMTP_PASSWORD_FILE and the overlay in COMPOSE_FILE", () => {
    const world = installed("mail");
    const env = parseEnv(readFileSync(join(world.target, ".env-orbit"), "utf8"));
    expect(env.SMTP_HOST).toBeTruthy();
    expect(env.SMTP_USER).toBeTruthy();
    expect(env.SMTP_PASSWORD_FILE).toBe(".orbit-secrets/smtp-password");
    expect(env.SMTP_PASSWORD ?? "").toBe("");
    expect(env.COMPOSE_FILE).toContain("docker-compose.mail.yml");
  });

  it("writes a non-empty smtp-password at 600 in a 700 directory", () => {
    const world = installed("mail");
    const dir = join(world.target, ".orbit-secrets");
    const file = join(dir, "smtp-password");
    expect(existsSync(file), file).toBe(true);
    expect(statSync(file).size).toBeGreaterThan(0);
    expect(mode(file)).toBe(0o600);
    expect(mode(dir)).toBe(0o700);
    expect(mode(join(world.target, ".env-orbit"))).toBe(0o600);
    expectNoSecrets(world);
  });

  it("has no password file before after_install", () => {
    const world = makeWorld("mail");
    run(world, "provision");
    expect(existsSync(join(world.target, ".orbit-secrets/smtp-password"))).toBe(false);
  });
});

describe("oidc shape: secret file the old release accepts (#1748)", () => {
  it("points OIDC_CLIENT_SECRET_FILE at the canonical container path, with the direct secret empty", () => {
    const world = makeWorld("oidc");
    const r = run(world, "provision");
    expect(r.status, r.stdout + r.stderr).toBe(0);
    const env = parseEnv(readFileSync(join(world.target, ".env-orbit"), "utf8"));
    expect(env.OIDC_CLIENT_SECRET_FILE).toBe("/run/orbit-secrets/orbit-oidc-client-secret");
    expect(env.OIDC_CLIENT_SECRET ?? "").toBe("");
  });

  it("writes the host file as a non-empty regular 600 file in a 700 directory", () => {
    const world = makeWorld("oidc");
    run(world, "provision");
    const dir = join(world.target, ".orbit-secrets");
    const file = join(dir, "oidc-client-secret");
    expect(existsSync(file), file).toBe(true);
    expect(lstatSync(dir).isSymbolicLink()).toBe(false);
    expect(lstatSync(file).isSymbolicLink()).toBe(false);
    expect(lstatSync(file).isFile()).toBe(true);
    expect(statSync(file).size).toBeGreaterThan(0);
    expect(mode(file)).toBe(0o600);
    expect(mode(dir)).toBe(0o700);
    expectNoSecrets(world);
  });
});

describe("after_install", () => {
  it("mail writes smtp-password (600), adds the overlay line and runs compose up -d", () => {
    const world = installed("mail");
    const pw = join(world.target, ".orbit-secrets/smtp-password");
    expect(existsSync(pw)).toBe(true);
    expect(mode(pw)).toBe(0o600);
    const env = parseEnv(readFileSync(join(world.target, ".env-orbit"), "utf8"));
    expect(env.COMPOSE_FILE).toContain("docker-compose.mail.yml");
    expect(readFileSync(world.log, "utf8")).toMatch(/compose .*--env-file \.env-orbit .*up -d/);
    expect(mode(join(world.target, ".env-orbit"))).toBe(0o600);
    expectNoSecrets(world);
  });

  it.each(["plain", "secrets-file", "oidc", "all-keys"])("%s does not start anything", (shape) => {
    const world = installed(shape);
    expect(readFileSync(world.log, "utf8")).not.toMatch(/ up /);
  });

  it.each(SHAPES)("%s writes a snapshot holding no secret value", (shape) => {
    const world = installed(shape);
    const files = snapshotFiles(world);
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) {
      const text = readFileSync(f, "utf8");
      for (const s of secretValues(world)) expect(text, f).not.toContain(s);
    }
    expect(files.map((f) => readFileSync(f, "utf8")).join("\n")).toContain("SESSION_SECRET_FILE");
    expectNoSecrets(world);
  });
});

describe.each(SHAPES)("%s shape: assert", (shape) => {
  const bumpImage = (world) => {
    const p = join(world.target, ".env-orbit");
    const text = readFileSync(p, "utf8")
      .split("\n")
      .filter((l) => !l.startsWith("ORBIT_IMAGE="))
      .join("\n");
    writeFileSync(p, `${text.replace(/\n*$/, "\n")}ORBIT_IMAGE=127.0.0.1:5000/orbit/new@sha256:${"2".repeat(64)}\n`);
  };

  it("passes silently on a matching snapshot, whatever ORBIT_IMAGE became", () => {
    const world = updated(shape);
    bumpImage(world);
    const r = run(world, "assert");
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout + r.stderr).toBe("");
  });

  it("allows exactly the four update-managed keys to change", () => {
    const world = updated(shape);
    const p = join(world.target, ".env-orbit");
    appendFileSync(
      p,
      "ORBIT_CONFIG_APPLIED_VERSION=9.9.9\nORBIT_CONFIG_APPLIED_DIGEST=sha256:" + "3".repeat(64) +
        "\nORBIT_PREVIOUS_IMAGE=127.0.0.1:5000/orbit/old@sha256:" + "4".repeat(64) + "\n",
    );
    const r = run(world, "assert");
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout + r.stderr).toBe("");
  });

  it("reports env-file-intact when .env-orbit gained a line", () => {
    const world = updated(shape);
    appendFileSync(join(world.target, ".env-orbit"), "ORBIT_LOG_LEVEL=debug\n");
    const r = run(world, "assert");
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/^assertion=env-file-intact detail="[^"\n]*"\n?$/);
    expectNoSecrets(world);
  });

  it("reports env-file-intact when a value changed, without printing either value", () => {
    const world = updated(shape);
    const p = join(world.target, ".env-orbit");
    const changed = readFileSync(p, "utf8").replace(/^ORBIT_PORT=.*$/m, "ORBIT_PORT=4999-fake-drift-value");
    writeFileSync(p, changed);
    const r = run(world, "assert");
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/^assertion=env-file-intact /);
    expect(r.stdout.trimEnd().split("\n")).toHaveLength(1);
    expectNoSecrets(world);
  });

  it("does not print a secret that drifted into .env-orbit", () => {
    const world = updated(shape);
    const drifted = "fake-drifted-secret-value-9f8e7d6c";
    appendFileSync(join(world.target, ".env-orbit"), `SESSION_SECRET=${drifted}\n`);
    const r = run(world, "assert");
    expect(r.status).toBe(1);
    expect(r.stdout + r.stderr).not.toContain(drifted);
    expectNoSecrets(world);
  });

  if (SECRET_FILE_SHAPES.includes(shape)) {
    it("reports secret-file-referenced when a referenced file is gone", () => {
      const world = updated(shape);
      rmSync(join(world.target, ".orbit-secrets/session-secret"), { force: true });
      const r = run(world, "assert");
      expect(r.status).toBe(1);
      expect(r.stdout).toMatch(/^assertion=secret-file-referenced detail="[^"\n]*"\n?$/);
      expectNoSecrets(world);
    });

    it("reports secret-file-referenced when a *_FILE variable left the container env", () => {
      const world = updated(shape);
      const kept = readFileSync(world.envFile, "utf8")
        .split("\n")
        .filter((l) => !l.startsWith("DOCUMENT_KEK_FILE="))
        .join("\n");
      writeFileSync(world.envFile, kept);
      const r = run(world, "assert");
      expect(r.status).toBe(1);
      expect(r.stdout).toMatch(/^assertion=secret-file-referenced /);
      expectNoSecrets(world);
    });
  }

  if (shape === "mail") {
    const expectAssertion = (r, id) => {
      expect(r.status, r.stdout + r.stderr).toBe(1);
      expect(r.stdout).toMatch(new RegExp(`^assertion=${id} detail="[^"\\n]*"\\n?$`));
    };

    it("reports smtp-lines-retired on the pre-#1817 state: the update left the SMTP lines and overlay", () => {
      const world = installed(shape);
      const r = run(world, "assert");
      expectAssertion(r, "smtp-lines-retired");
      expectNoSecrets(world);
    });

    it.each(["SMTP_HOST", "SMTP_PORT", "SMTP_SECURITY", "SMTP_FROM", "SMTP_USER", "SMTP_PASSWORD_FILE", "SMTP_PASSWORD"])(
      "reports smtp-lines-retired when %s is still in .env-orbit",
      (key) => {
        const world = updated(shape);
        appendFileSync(join(world.target, ".env-orbit"), `${key}=fake-left-behind-value\n`);
        const r = run(world, "assert");
        expectAssertion(r, "smtp-lines-retired");
        expect(r.stdout).not.toContain("fake-left-behind-value");
      },
    );

    it("reports smtp-lines-retired when COMPOSE_FILE still lists the mail overlay", () => {
      const world = updated(shape);
      const p = join(world.target, ".env-orbit");
      writeFileSync(p, readFileSync(p, "utf8").replace(/^COMPOSE_FILE=.*$/m, "COMPOSE_FILE=docker-compose.yml:docker-compose.mail.yml"));
      expectAssertion(run(world, "assert"), "smtp-lines-retired");
    });

    it("reports env-file-intact when COMPOSE_FILE lost more than the overlay", () => {
      const world = updated(shape);
      const p = join(world.target, ".env-orbit");
      writeFileSync(p, readFileSync(p, "utf8").replace(/^COMPOSE_FILE=.*\n/m, ""));
      expectAssertion(run(world, "assert"), "env-file-intact");
    });

    it("reports env-file-intact when COMPOSE_FILE gained another file", () => {
      const world = updated(shape);
      const p = join(world.target, ".env-orbit");
      writeFileSync(p, readFileSync(p, "utf8").replace(/^COMPOSE_FILE=.*$/m, "COMPOSE_FILE=docker-compose.yml:docker-compose.extra.yml"));
      expectAssertion(run(world, "assert"), "env-file-intact");
    });

    it("reports env-file-intact when a non-SMTP key went missing with the SMTP lines", () => {
      const world = updated(shape);
      const p = join(world.target, ".env-orbit");
      writeFileSync(p, readFileSync(p, "utf8").replace(/^ORBIT_PORT=.*\n/m, ""));
      expectAssertion(run(world, "assert"), "env-file-intact");
    });

    it("reports overlay-retired when docker-compose.mail.yml is still in the folder", () => {
      const world = updated(shape);
      copyFileSync(join(repoRoot, "docker-compose.mail.yml"), join(world.target, "docker-compose.mail.yml"));
      expectAssertion(run(world, "assert"), "overlay-retired");
    });

    // #2118: on a two-hop cell the stop's installer already retired SMTP, and the
    // candidate's update lays docker-compose.mail.yml again as a deployment asset.
    // The cell exports UPGRADE_CELL_STOP_VERSION to the assert step then.
    describe("two hops: the overlay file may be present only when inert (#2118)", () => {
      const TWO_HOPS = { UPGRADE_CELL_STOP_VERSION: "v0.3.10" };
      const laidAgain = () => {
        const world = updated(shape);
        copyFileSync(join(repoRoot, "docker-compose.mail.yml"), join(world.target, "docker-compose.mail.yml"));
        return world;
      };
      const failsNaming = (r, detail) => {
        expectAssertion(r, "overlay-retired");
        expect(r.stdout).toMatch(detail);
        expect(r.stdout).not.toMatch(/still in the folder/);
      };

      it("one hop: the file present still fails with 'still in the folder'", () => {
        const world = laidAgain();
        const r = run(world, "assert", { UPGRADE_CELL_STOP_VERSION: "" });
        expectAssertion(r, "overlay-retired");
        expect(r.stdout).toMatch(/docker-compose\.mail\.yml is still in the folder/);
      });

      it("passes when the file is present but inert", () => {
        const world = laidAgain();
        const r = run(world, "assert", TWO_HOPS);
        expect(r.status, r.stdout + r.stderr).toBe(0);
      });

      it("passes when the file is absent", () => {
        const world = updated(shape);
        const r = run(world, "assert", TWO_HOPS);
        expect(r.status, r.stdout + r.stderr).toBe(0);
      });

      it("fails, naming the label, when the running app's config_files lists the mail overlay", () => {
        const world = laidAgain();
        const r = run(world, "assert", {
          ...TWO_HOPS,
          FAKE_CONFIG_FILES: "/srv/orbit/docker-compose.yml,/srv/orbit/docker-compose.mail.yml",
        });
        failsNaming(r, /config_files/);
      });

      it("fails, naming COMPOSE_FILE, when .env-orbit's COMPOSE_FILE lists the mail overlay", () => {
        const world = laidAgain();
        const p = join(world.target, ".env-orbit");
        writeFileSync(p, readFileSync(p, "utf8").replace(/^COMPOSE_FILE=.*$/m, "COMPOSE_FILE=docker-compose.yml:docker-compose.mail.yml"));
        const r = run(world, "assert", TWO_HOPS);
        // smtp-lines-retired runs first and already fails on this line; either
        // assertion is right, as long as the cell fails naming COMPOSE_FILE.
        expect(r.status).not.toBe(0);
        expect(r.stdout).toMatch(/assertion=(smtp-lines-retired|overlay-retired) detail="[^"]*COMPOSE_FILE/);
        expect(r.stdout).not.toMatch(/still in the folder/);
      });

      it("fails, naming SMTP_PASSWORD_FILE, when the app container's environment has it", () => {
        const world = laidAgain();
        appendFileSync(world.envFile, "SMTP_PASSWORD_FILE=/run/orbit-secrets/orbit-smtp-password\n");
        const r = run(world, "assert", TWO_HOPS);
        failsNaming(r, /SMTP_PASSWORD_FILE/);
      });

      it("still fails on a two-hop cell when the secrets folder's smtp-password is left behind", () => {
        const world = laidAgain();
        writeFileSync(join(world.target, ".orbit-secrets/smtp-password"), `${"a".repeat(64)}\n`, { mode: 0o600 });
        expectAssertion(run(world, "assert", TWO_HOPS), "overlay-retired");
      });
    });

    it("reports overlay-retired when the SMTP password file is still in the secrets folder", () => {
      const world = updated(shape);
      writeFileSync(join(world.target, ".orbit-secrets/smtp-password"), `${"a".repeat(64)}\n`, { mode: 0o600 });
      const r = run(world, "assert");
      expectAssertion(r, "overlay-retired");
      expect(r.stdout).not.toContain("a".repeat(64));
    });

    it("reports overlay-retired when the secrets folder itself was removed", () => {
      const world = updated(shape);
      rmSync(join(world.target, ".orbit-secrets"), { recursive: true, force: true });
      const r = run(world, "assert");
      expect(r.status).toBe(1);
      expect(r.stdout).toMatch(/^assertion=(overlay-retired|secret-file-referenced) /);
    });

    it("reports overlay-retired when the retirement's step record is left behind", () => {
      const world = updated(shape);
      writeFileSync(join(world.target, ".orbit-smtp-retirement"), "step=restarted\n", { mode: 0o600 });
      expectAssertion(run(world, "assert"), "overlay-retired");
    });

    it("reports overlay-retired when nothing of the stack is running", () => {
      const world = updated(shape);
      expectAssertion(run(world, "assert", { FAKE_DOCKER_DOWN: "1" }), "overlay-retired");
    });

    it("reports overlay-retired when orbit-app still runs with the overlay's SMTP_PASSWORD_FILE (#1665, #1817)", () => {
      const world = updated(shape);
      appendFileSync(world.envFile, "SMTP_PASSWORD_FILE=/run/orbit-secrets/orbit-smtp-password\n");
      expectAssertion(run(world, "assert"), "overlay-retired");
    });

    it("does not need SMTP_PASSWORD_FILE in the container to pass secret-file-referenced once retired", () => {
      const world = updated(shape);
      expect(readFileSync(world.envFile, "utf8")).not.toMatch(/^SMTP_PASSWORD_FILE=/m);
      const r = run(world, "assert");
      expect(r.status, r.stdout + r.stderr).toBe(0);
    });

    it("asks orbit-app for mail-sending-status through compose exec -T", () => {
      const world = updated(shape);
      run(world, "assert");
      expect(readFileSync(world.log, "utf8")).toMatch(
        /compose .*--env-file \.env-orbit .*exec -T orbit-app node \/opt\/orbit\/cli\/orbit\.js mail-sending-status/,
      );
    });

    it.each([
      ["source=none", "mail-sending source=none imported-from-environment=false"],
      ["source=ui", "mail-sending source=ui imported-from-environment=false"],
      ["imported but not from the environment", "mail-sending source=imported imported-from-environment=false"],
      ["no answer (an older image)", ""],
      ["an answer outside the vocabulary", "mail-sending source=imported imported-from-environment=true extra"],
    ])("reports mail-settings-imported on %s", (_label, line) => {
      const world = updated(shape);
      expectAssertion(run(world, "assert", { FAKE_MAIL_STATUS: line }), "mail-settings-imported");
    });

    it("reports mail-settings-imported when the status command exits non-zero", () => {
      const world = updated(shape);
      expectAssertion(run(world, "assert", { FAKE_MAIL_STATUS_EXIT: "1" }), "mail-settings-imported");
    });
  }

  if (shape === "all-keys") {
    it("still reports env-file-intact when an SMTP line disappears: only mail expects retirement (#1817)", () => {
      const world = updated(shape);
      const p = join(world.target, ".env-orbit");
      writeFileSync(p, readFileSync(p, "utf8").replace(/^SMTP_PORT=.*\n/m, ""));
      const r = run(world, "assert");
      expect(r.status).toBe(1);
      expect(r.stdout).toMatch(/^assertion=env-file-intact /);
    });
  }

  if (shape === "oidc") {
    it("reports oidc-intact (or env-file-intact, which sees the same edit) when an OIDC key changes", () => {
      const world = updated(shape);
      const p = join(world.target, ".env-orbit");
      writeFileSync(
        p,
        readFileSync(p, "utf8").replace(/^OIDC_ISSUER=.*$/m, "OIDC_ISSUER=https://drifted.invalid/"),
      );
      const r = run(world, "assert");
      expect(r.status).toBe(1);
      expect(r.stdout).toMatch(/^assertion=(oidc-intact|env-file-intact) detail="[^"\n]*"\n?$/);
    });
  }

  if (shape === "plain") {
    it("checks only env-file-intact: a missing container does not fail it", () => {
      const world = updated(shape);
      const r = run(world, "assert", { FAKE_DOCKER_DOWN: "1" });
      expect(r.status, r.stdout + r.stderr).toBe(0);
    });
  }
});

describe("mail shape: after_install waits for the recreated stack (#2118)", () => {
  function mailWorld() {
    const w = makeWorld("mail");
    const p = run(w, "provision");
    expect(p.status, p.stdout + p.stderr).toBe(0);
    writeContainerEnv(w);
    return w;
  }

  it("runs docker compose --env-file .env-orbit up -d --wait --wait-timeout 90", () => {
    const w = mailWorld();
    const a = run(w, "after_install");
    expect(a.status, a.stdout + a.stderr).toBe(0);
    const ups = readFileSync(w.log, "utf8").split("\n").filter((l) => / up /.test(` ${l} `));
    expect(ups).toHaveLength(1);
    expect(ups[0]).toContain("--env-file .env-orbit");
    expect(ups[0]).toContain("up -d");
    expect(ups[0]).toMatch(/(^| )--wait( |$)/);
    expect(ups[0]).toContain("--wait-timeout 90");
    expect(ups[0]).toMatch(/ orbit-app$/);
  });

  it("a compose up that fails (the wait timed out) fails after_install with a non-zero exit", () => {
    const w = mailWorld();
    const a = run(w, "after_install", { FAKE_DOCKER_UP_EXIT: "1" });
    expect(a.status, a.stdout + a.stderr).not.toBe(0);
  });
});
