import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS, failOnProcessDeadline, processGuard } from "./process-budget.mjs";
import { FIXTURE_IMAGE, makeFixture, prepareRepair, repoDir, scratchDir } from "./repair-test-harness.mjs";

// #2106: Compose lets a variable exported in the operator's shell win over
// --env-file, so a Repair that proved the image .env-orbit names could still
// start another one. Repair drops every name the shipped Compose files
// interpolate from its own environment before it does anything. Written from
// the specification alone. A fake `docker` in front of the harness's own
// records the real environment of every `docker compose` process, so these
// tests judge what Compose would see, never the script's text.

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS });

const EXECUTE = ["--execute", "--safe-only"];
const STOPPED = { db: "stopped", app: "stopped" };
const RUNNING = { db: "running", app: "running" };
const MACHINE = { ORBIT_REPAIR_PROMPTS: "machine" };
// Well formed, so nothing refuses it for its shape, and not the image .env-orbit names.
const SHELL_IMAGE = `registry.example.test/other/orbit@sha256:${"e".repeat(64)}`;

const envPath = (targetDir) => join(targetDir, ".env-orbit");

// One repair.sh run. `result.compose` is every `docker compose` call in order: { argv: string[], env: object }.
// `absentImage` is an image this host does not have: `docker image inspect` of it fails.
function runRecorded(targetDir, args, { absentImage = "", ...options } = {}) {
  const { merged, decorate } = prepareRepair(targetDir, options);
  const binDir = merged.PATH.split(":")[0];
  const recordDir = scratchDir("orbit-repair-2106-compose-");
  renameSync(join(binDir, "docker"), join(binDir, "docker-harness"));
  writeFileSync(
    join(binDir, "docker"),
    `#!/usr/bin/env bash
if [[ "\${1:-}" == compose ]]; then
  n=1
  while ! mkdir '${recordDir}'/"$n" 2>/dev/null; do n=$((n + 1)); [[ "$n" -lt 1000 ]] || exit 99; done
  printf '%s\\0' "$@" > '${recordDir}'/"$n"/argv
  env -0 > '${recordDir}'/"$n"/env
fi
if [[ -n '${absentImage}' && "$*" == "image inspect "*'${absentImage}'* ]]; then exit 1; fi
exec '${join(binDir, "docker-harness")}' "$@"
`,
  );
  chmodSync(join(binDir, "docker"), 0o755);
  const result = decorate(
    failOnProcessDeadline(
      spawnSync("bash", [join(targetDir, "scripts", "repair.sh"), ...args], {
        cwd: targetDir,
        encoding: "utf8",
        input: options.input,
        env: merged,
        ...processGuard(),
      }),
      { label: "repair.sh" },
    ),
  );
  const fields = (call, name) => readFileSync(join(recordDir, call, name), "utf8").split("\0").slice(0, -1);
  const compose = readdirSync(recordDir)
    .sort((a, b) => Number(a) - Number(b))
    .map((call) => ({
      argv: fields(call, "argv"),
      env: Object.fromEntries(fields(call, "env").map((entry) => [entry.slice(0, entry.indexOf("=")), entry.slice(entry.indexOf("=") + 1)])),
    }));
  // The recorder and the harness's own log must agree, or a call went unseen.
  expect(compose.map((call) => call.argv.join(" ")).sort()).toEqual(result.argv.filter((line) => /^compose\b/u.test(line)).sort());
  return { ...result, compose };
}

const isUp = (call) => call.argv.includes("up");
// "<what compose was asked>: NAME=value" for each of `names` a compose process has in its environment.
const leaks = (calls, names) =>
  calls.flatMap((call) =>
    names
      .filter((name) => Object.hasOwn(call.env, name))
      .map((name) => `${call.argv.slice(call.argv.indexOf("--env-file") + 2).join(" ")}: ${name}=${call.env[name]}`),
  );
const expectNoLeak = (result, names) => {
  const ups = result.compose.filter(isUp);
  const others = result.compose.filter((call) => !isUp(call));
  expect(ups, "expected exactly one compose up").toHaveLength(1);
  expect(others.length, "expected other compose calls in the run").toBeGreaterThan(0);
  expect({ up: leaks(ups, names), others: leaks(others, names) }).toEqual({ up: [], others: [] });
  // With the shell out of the way, .env-orbit is where Compose looks.
  for (const call of result.compose) expect(call.argv[call.argv.indexOf("--env-file") + 1]).toMatch(/(^|\/)\.env-orbit$/u);
};

function movedDocker() {
  const scratch = scratchDir();
  const labelsPath = join(scratch, "labels");
  writeFileSync(labelsPath, `${join(scratch, "old-orbit-folder")}\n`);
  return { workingDirLabelsPath: labelsPath };
}

function withMail() {
  const targetDir = makeFixture();
  appendFileSync(
    envPath(targetDir),
    [
      "COMPOSE_FILE=docker-compose.yml:docker-compose.mail.yml",
      "SMTP_HOST=smtp.example.test",
      "SMTP_PORT=587",
      "SMTP_SECURITY=starttls",
      "SMTP_USER=orbit@example.test",
      "SMTP_PASSWORD_FILE=/run/orbit-secrets/orbit-smtp-password",
      "SMTP_FROM=Orbit <orbit@example.test>",
      "",
    ].join("\n"),
  );
  writeFileSync(join(targetDir, "docker-compose.mail.yml"), "services:\n  orbit-app:\n    secrets:\n      - orbit-smtp-password\n");
  writeFileSync(join(targetDir, ".orbit-secrets", "smtp-password"), "TEST-NOT-A-REAL-PASSWORD", { mode: 0o600 });
  return targetDir;
}

const ACTIONS = [
  {
    action: "start-services",
    resolves: "services-not-running",
    fixture: makeFixture,
    options: () => STOPPED,
    after: (result) => {
      expect(result.stateOf("orbit-db")).toBe("running");
      expect(result.stateOf("orbit-app")).toBe("running");
    },
  },
  {
    action: "recreate-services",
    resolves: "folder-moved",
    fixture: makeFixture,
    options: () => ({ ...RUNNING, docker: movedDocker() }),
    after: (result) => expect(result.stateOf("orbit-app")).toBe("recreated"),
  },
  {
    action: "retire-smtp-lines",
    resolves: "smtp-lines-retirable",
    fixture: withMail,
    options: () => ({
      ...RUNNING,
      mailStatus: "mail-sending source=imported imported-from-environment=true",
      env: MACHINE,
      input: "y\n",
    }),
    after: (_result, targetDir) => {
      expect(existsSync(join(targetDir, ".orbit-secrets", "smtp-password"))).toBe(false);
      expect(readFileSync(envPath(targetDir), "utf8")).not.toMatch(/^SMTP_/mu);
    },
  },
];

describe("#2106 points 1 and 3: ORBIT_IMAGE exported to another value never reaches Compose", () => {
  it.each(ACTIONS)("$action: goes through, and neither its up nor any other compose call has the shell's image", ({ action, resolves, fixture, options, after }) => {
    const targetDir = fixture();
    const chosen = options();
    const result = runRecorded(targetDir, EXECUTE, { ...chosen, env: { ...chosen.env, ORBIT_IMAGE: SHELL_IMAGE } });

    // The action went through, on a file that still names the proved image.
    expect(result.stdout).toContain(`execute action=${action} resolves=${resolves} result=done`);
    after(result, targetDir);
    expect(readFileSync(envPath(targetDir), "utf8").split("\n")).toContain(`ORBIT_IMAGE=${FIXTURE_IMAGE}`);
    expect(result.status).toBe(0);

    expectNoLeak(result, ["ORBIT_IMAGE"]);
  });
});

describe("#2106 point 4: an exported name .env-orbit does not set is left to Compose's own default", () => {
  it("DOCUMENTS_ROOT exported and absent from .env-orbit: no compose call has it, and nothing writes it to the file", () => {
    const targetDir = makeFixture();
    expect(readFileSync(envPath(targetDir), "utf8")).not.toMatch(/DOCUMENTS_ROOT/u);
    const result = runRecorded(targetDir, EXECUTE, { ...STOPPED, env: { DOCUMENTS_ROOT: "/shell-2106/documents" } });

    expect(result.stdout).toContain("execute action=start-services resolves=services-not-running result=done");
    expect(readFileSync(envPath(targetDir), "utf8")).not.toMatch(/DOCUMENTS_ROOT/u);
    expectNoLeak(result, ["DOCUMENTS_ROOT"]);
  });
});

describe("#2106 point 5: ORBIT_IMAGE only in the shell is the same as ORBIT_IMAGE nowhere", () => {
  it.each([
    { title: "the shell's image is present locally (configure.sh would run it)", absentImage: "" },
    { title: "the shell's image is not present locally (the configuration check would be skipped)", absentImage: SHELL_IMAGE },
  ])("--check, $title: the same stdout, stderr, exit status and docker calls", ({ absentImage }) => {
    const targetDir = makeFixture();
    const text = readFileSync(envPath(targetDir), "utf8");
    writeFileSync(envPath(targetDir), text.replace(/^ORBIT_IMAGE=.*\n/mu, ""));
    expect(readFileSync(envPath(targetDir), "utf8")).not.toMatch(/^ORBIT_IMAGE=/mu);
    const observe = (env) => {
      const { stdout, stderr, status, argv } = runRecorded(targetDir, ["--check"], { ...RUNNING, env, absentImage });
      // Sorted: repair pipes one docker call into another, and which of the two logs first varies.
      return { stdout, stderr, status, dockerCalls: [...argv].sort() };
    };

    const nowhere = observe({});
    // The comparison is worth making only if a missing image is something the diagnosis reports.
    expect(nowhere.stdout).toContain("finding class=configuration-invalid target=configuration severity=fail");
    expect(nowhere.status).toBe(4);

    expect(observe({ ORBIT_IMAGE: SHELL_IMAGE })).toEqual(nowhere);
  });
});

// Every name Compose interpolates in `text`: ${X}, ${X:-..}, ${X:?..} and the other operators, a name nested in
// a default, and $X. `$$` is Compose's escape for a plain dollar, so what follows it is not a name. `unread` counts the
// dollars that are neither, so a form this reader does not know fails the guard rather than passing unseen.
// Comments are read too: at worst that asks for one name more.
function interpolatedNames(text) {
  const names = new Set();
  let unread = 0;
  for (const [token, braced, bare] of text.matchAll(/\$\$|\$\{([A-Za-z_][A-Za-z0-9_]*)|\$([A-Za-z_][A-Za-z0-9_]*)|\$/gu)) {
    if (braced ?? bare) names.add(braced ?? bare);
    else if (token === "$") unread += 1;
  }
  return { names: [...names].sort(), unread };
}

describe("#2106 point 2: every name the shipped Compose files interpolate is dropped", () => {
  it("the reader finds each form and leaves $$ alone (passes today: it checks this file's own reader)", () => {
    const text = "a: ${A}\nb: ${B:-x}\nc: \"${C:?say so}\"\nd: $D/x\ne: ${E-${F:-1}}:${G}\nf: $$H $${I:-} $$! $$((j + 1)) $$$K\n";
    expect(interpolatedNames(text)).toEqual({ names: ["A", "B", "C", "D", "E", "F", "G", "K"], unread: 0 });
    expect(interpolatedNames("a: $ {A} ${1}").unread).toBe(2);
  });

  it("all of them exported at once: start-services goes through and no compose call has any", () => {
    const files = readdirSync(repoDir).filter((name) => /^docker-compose.*\.yml$/u.test(name));
    const found = files.map((file) => ({ file, ...interpolatedNames(readFileSync(join(repoDir, file), "utf8")) }));
    expect(found.filter(({ unread }) => unread > 0), "a dollar this test cannot read").toEqual([]);
    const names = [...new Set(found.flatMap((entry) => entry.names))].sort();
    // Never by finding nothing: the main file is read, and one name of each form it uses is among them.
    expect(files).toContain("docker-compose.yml");
    expect(names).toEqual(expect.arrayContaining(["DOCUMENTS_ROOT", "ORBIT_IMAGE", "ORBIT_PORT", "POSTGRES_DB"]));

    const exported = Object.fromEntries(names.map((name) => [name, name === "ORBIT_IMAGE" ? SHELL_IMAGE : `shell-2106-${name}`]));
    // COMPOSE_PROFILES is not an interpolated name and does not change (point 6): it shows an exported variable does
    // reach the recorder, so an empty list below means dropped, not unrecorded.
    const result = runRecorded(makeFixture(), EXECUTE, { ...STOPPED, env: { ...exported, COMPOSE_PROFILES: "recorder-2106" } });

    expect(result.stdout).toContain("execute action=start-services resolves=services-not-running result=done");
    expect(result.compose.map((call) => call.env.COMPOSE_PROFILES)).toEqual(result.compose.map(() => "recorder-2106"));
    expect(names.filter((name) => result.compose.some((call) => Object.hasOwn(call.env, name))), "names Compose still takes from the shell").toEqual([]);
    expectNoLeak(result, names);
  });
});

describe("#2106 point 6: Compose's own variables stay as they are (passes today, must keep passing)", () => {
  it("COMPOSE_PROJECT_NAME missing from .env-orbit and exported names the project; COMPOSE_FILE, its separator and COMPOSE_PROFILES still pass through", () => {
    const targetDir = makeFixture();
    const text = readFileSync(envPath(targetDir), "utf8");
    writeFileSync(envPath(targetDir), text.replace(/^COMPOSE_PROJECT_NAME=.*\n/mu, ""));
    const kept = {
      COMPOSE_PROJECT_NAME: "shellproject",
      COMPOSE_FILE: join(realpathSync(targetDir), "docker-compose.yml"),
      COMPOSE_PATH_SEPARATOR: ":",
      COMPOSE_PROFILES: "shellprofile",
    };
    const result = runRecorded(targetDir, EXECUTE, { ...STOPPED, env: kept });

    expect(result.stdout).toContain("execute action=start-services resolves=services-not-running result=done");
    expect(result.compose.some(isUp)).toBe(true);
    for (const call of result.compose) {
      expect(call.argv[call.argv.indexOf("--project-name") + 1]).toBe("shellproject");
      expect(call.env).toMatchObject(kept);
    }
    expect(result.status).toBe(0);
  });
});
