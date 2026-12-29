import { chmodSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS } from "./process-budget.mjs";
import {
  composeUpCalls,
  makeFixture,
  runRepair,
  runRepairBetweenPlanAndExecute,
  stderrLines,
} from "./repair-test-harness.mjs";

// #2054: a Repair start loads the settings on disk into every container it
// starts, and never into one that is running. Written from the design ruling
// (D1-D12) alone. start-services runs
// `docker compose ... up -d --no-build --no-deps <the services not running>`,
// with no --no-recreate, --force-recreate or --remove-orphans, and Compose
// itself decides which stopped container is made again. The fake docker is the
// shared wrapper (repair-test-docker-wrapper.sh): it models `config --services`,
// an `up` that acts only on the services it names and marks a stopped service
// whose fixture says its settings changed ($S/changed-<service>) as recreated
// ($S/recreated-<service>), and every Docker state. Every docker argv is logged,
// so the assertions below read the exact call. D13 (real Docker) lives in
// scripts/test-repair-journeys.sh and is not part of this file.

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS });

const DB_VOLUME = { volumes: ["repairtest_orbit-db-data"] };
const CHANGED = { "changed-orbit-db": "", "changed-orbit-app": "" };
const EXECUTE = ["--execute", "--safe-only"];
const FRAME = "Orbit repair: start-services refused, nothing was changed: ";
const PLAN_LINE =
  "plan action=start-services resolves=services-not-running mutation=service-start backup=not-required target=container rollback=not-required expect=services-healthy";
const EXECUTE_LINE = "execute action=start-services resolves=services-not-running result=done";
const leftRunning = (names) =>
  `Orbit repair: start-services left these running services as they are: ${names}. If their settings changed since they were made, update to load them.`;
const SERVICES_REFUSAL = `${FRAME}repair could not list this deployment's services or their containers.`;
const IMAGE_REFUSAL = `${FRAME}the app container was not made from the image ORBIT_IMAGE in .env-orbit names, or repair could not compare the two; a start would switch Orbit to another version, so update instead.`;

// The services an `up` line names: every word after `up` that is not a flag.
const namedServices = (line) =>
  line
    .split(/\s+/u)
    .slice(line.split(/\s+/u).indexOf("up") + 1)
    .filter((word) => !word.startsWith("-"));
const onlyUp = (result) => {
  const calls = composeUpCalls(result);
  expect(calls, "expected exactly one compose up").toHaveLength(1);
  return calls[0];
};
const noForbiddenFlags = (line) => {
  expect(line).not.toContain("--no-recreate");
  expect(line).not.toContain("--force-recreate");
  expect(line).not.toContain("--remove-orphans");
};
// D11: no start in this file removes, stops, kills or takes anything down, and none names a volume.
const expectNothingDestructive = (result) => {
  expect(result.argv.filter((line) => /^(rm|stop|kill|down)\b/u.test(line) || /\bcompose\b.*\b(down|rm|stop|kill)\b/u.test(line))).toEqual([]);
  expect(result.argv.filter((line) => line.startsWith("compose ") && /(^| )(-v|--volumes)( |$)/u.test(line))).toEqual([]);
};
const leftRunningLines = (result) => stderrLines(result).filter((line) => line.includes("left these running services"));
const refusalLines = (result) => stderrLines(result).filter((line) => line.startsWith(FRAME));

// A run whose world changes after the plan is printed and before the confirmation is answered.
// The result says whether the change was made (`hookRan`), so a test cannot pass or fail because the hook never ran.
async function runChanged(targetDir, options, between) {
  let hookRan = false;
  const result = await runRepairBetweenPlanAndExecute(targetDir, EXECUTE, options, async (context) => {
    await between(context);
    hookRan = true;
  });
  expect(hookRan, "the between-plan-and-execute change was not made").toBe(true);
  return result;
}
const setState = (stateDir, service, state) => writeFileSync(join(stateDir, service), state);

describe("D1-D5: the start set is the services not running, and nothing else", () => {
  it("D1: both stopped, settings changed: one up naming both, in config order, and the exact stdout", () => {
    const targetDir = makeFixture();
    const result = runRepair(targetDir, EXECUTE, { db: "stopped", app: "stopped", stateFiles: CHANGED });

    const line = onlyUp(result);
    expect(line).toMatch(/ up -d --no-build --no-deps orbit-db orbit-app$/u);
    expect(line).toContain("--project-name repairtest");
    expect(line).toContain("--env-file");
    noForbiddenFlags(line);
    const out = result.stdout.split("\n");
    expect(runRepair(targetDir, ["--plan"], { db: "stopped", app: "stopped" }).stdout.split("\n")).toContain(PLAN_LINE);
    expect(out).toContain(EXECUTE_LINE);
    expect(result.stdout).toContain("execution result=complete done=1 failed=0");
    expect(result.stateOf("orbit-db")).toBe("running");
    expect(result.stateOf("orbit-app")).toBe("running");
    // Compose made both again on the new settings.
    expect(result.stateFileExists("recreated-orbit-db")).toBe(true);
    expect(result.stateFileExists("recreated-orbit-app")).toBe(true);
    expect(leftRunningLines(result)).toEqual([]);
    expect(result.status).toBe(0);
    expectNothingDestructive(result);
  });

  it("D1: the stdout lines are byte for byte the ones before #2054 (no new word)", () => {
    const targetDir = makeFixture();
    const plan = runRepair(targetDir, ["--plan"], { db: "stopped", app: "stopped" });
    expect(plan.stdout.split("\n")).toContain(PLAN_LINE);
    const result = runRepair(targetDir, EXECUTE, { db: "stopped", app: "stopped" });
    expect(result.stdout.split("\n").filter((line) => line.startsWith("execute action="))).toEqual([EXECUTE_LINE]);
  });

  it("D2: database stopped, app running: up names orbit-db only, the app is untouched, and the left-alone line names orbit-app", () => {
    const targetDir = makeFixture();
    const result = runRepair(targetDir, EXECUTE, { db: "stopped", app: "running", stateFiles: CHANGED });

    const line = onlyUp(result);
    expect(namedServices(line)).toEqual(["orbit-db"]);
    expect(line).toMatch(/ up -d --no-build --no-deps orbit-db$/u);
    noForbiddenFlags(line);
    expect(result.stateOf("orbit-app")).toBe("running");
    expect(result.stateFileExists("recreated-orbit-app")).toBe(false);
    expect(result.stateFileExists("recreated-orbit-db")).toBe(true);
    expect(leftRunningLines(result)).toEqual([leftRunning("orbit-app")]);
    expect(result.stdout.split("\n")).toContain(EXECUTE_LINE);
    expect(result.status).toBe(0);
    expectNothingDestructive(result);
  });

  it("D3: app stopped, database running: up names orbit-app only, and the line names orbit-db", () => {
    const targetDir = makeFixture();
    const result = runRepair(targetDir, EXECUTE, { db: "running", app: "stopped", stateFiles: CHANGED });

    const line = onlyUp(result);
    expect(line).toMatch(/ up -d --no-build --no-deps orbit-app$/u);
    noForbiddenFlags(line);
    expect(result.stateOf("orbit-db")).toBe("running");
    expect(result.stateFileExists("recreated-orbit-db")).toBe(false);
    expect(result.stateFileExists("recreated-orbit-app")).toBe(true);
    expect(leftRunningLines(result)).toEqual([leftRunning("orbit-db")]);
    expect(result.stdout.split("\n")).toContain(EXECUTE_LINE);
    expect(result.status).toBe(0);
    expectNothingDestructive(result);
  });

  it("D4: both stopped: no left-alone line", () => {
    const targetDir = makeFixture();
    const result = runRepair(targetDir, EXECUTE, { db: "stopped", app: "stopped" });

    expect(onlyUp(result)).toMatch(/ up -d --no-build --no-deps orbit-db orbit-app$/u);
    expect(result.stderr).not.toContain("left these running services");
  });

  it("D5: an optional service listed by config --services with no container is in the argv", () => {
    const targetDir = makeFixture();
    const result = runRepair(targetDir, EXECUTE, {
      db: "stopped",
      app: "stopped",
      stateFiles: { "config-services": "orbit-db\norbit-app\norbit-scanner\n" },
    });

    expect(onlyUp(result)).toMatch(/ up -d --no-build --no-deps orbit-db orbit-app orbit-scanner$/u);
    expect(result.stderr).not.toContain("left these running services");
    expect(result.stateOf("orbit-scanner")).toBe("running");
  });

  it("D5: one with a running container is not in the argv, and the line names it", () => {
    const targetDir = makeFixture();
    const result = runRepair(targetDir, EXECUTE, {
      db: "stopped",
      app: "stopped",
      stateFiles: { "config-services": "orbit-db\norbit-app\norbit-scanner\n", "orbit-scanner": "running" },
    });

    const line = onlyUp(result);
    expect(namedServices(line)).toEqual(["orbit-db", "orbit-app"]);
    expect(leftRunningLines(result)).toEqual([leftRunning("orbit-scanner")]);
  });

  it("D5: several left-alone services are named in config order, joined with a comma and a space", () => {
    const targetDir = makeFixture();
    const result = runRepair(targetDir, EXECUTE, {
      db: "running",
      app: "stopped",
      stateFiles: { "config-services": "orbit-db\norbit-app\norbit-scanner\n", "orbit-scanner": "running" },
    });

    expect(namedServices(onlyUp(result))).toEqual(["orbit-app"]);
    expect(leftRunningLines(result)).toEqual([leftRunning("orbit-db, orbit-scanner")]);
  });
});

describe("D6-D7: what is running at execution time, not at diagnosis", () => {
  it.each(["restarting"])("D6: a container %s at execution: its service is not in the argv", async (state) => {
    const targetDir = makeFixture();
    const result = await runChanged(targetDir, { db: "stopped", app: "stopped" }, ({ stateDir }) => setState(stateDir, "orbit-app", state));

    // Compose was not asked to touch it: the container is still in the state the change gave it.
    expect(result.stateOf("orbit-app")).toBe(state);
    const line = onlyUp(result);
    expect(namedServices(line)).toEqual(["orbit-db"]);
    noForbiddenFlags(line);
    expect(leftRunningLines(result)).toEqual([leftRunning("orbit-app")]);
    expectNothingDestructive(result);
  });

  // #1990: a start leaves a paused container paused, so the action refuses and says so rather than reporting done.
  it("D6: a container paused at execution: refused before any up, naming it, and nothing is started", async () => {
    const targetDir = makeFixture();
    const result = await runChanged(targetDir, { db: "stopped", app: "stopped" }, ({ stateDir }) => setState(stateDir, "orbit-app", "paused"));

    expect(composeUpCalls(result)).toEqual([]);
    expect(result.stateOf("orbit-app")).toBe("paused");
    expect(result.stateOf("orbit-db")).toBe("stopped");
    expect(refusalLines(result)).toEqual([`${FRAME}the orbit-app container is paused; resume it with docker unpause, then re-run repair.`]);
    expect(result.stdout).toContain("execute action=start-services resolves=services-not-running result=failed");
    expectNothingDestructive(result);
  });

  it.each(["created", "dead"])("D6: a container %s at execution is still in the start set", async (state) => {
    const targetDir = makeFixture();
    const result = await runChanged(targetDir, { db: "stopped", app: "stopped" }, ({ stateDir }) => setState(stateDir, "orbit-app", state));

    expect(namedServices(onlyUp(result))).toEqual(["orbit-db", "orbit-app"]);
    expect(result.stderr).not.toContain("left these running services");
  });

  it("D7: everything running by execution time: no up at all, and the action is done", async () => {
    const targetDir = makeFixture();
    const result = await runChanged(targetDir, { db: "stopped", app: "stopped" }, ({ stateDir }) => {
      setState(stateDir, "orbit-db", "running");
      setState(stateDir, "orbit-app", "running");
    });

    expect(composeUpCalls(result)).toEqual([]);
    expect(result.stdout.split("\n")).toContain(EXECUTE_LINE);
    expect(result.stderr).not.toContain("Docker said:");
    expect(refusalLines(result)).toEqual([]);
    expect(result.status).toBe(0);
    expectNothingDestructive(result);
  });
});

describe("D8: the service list is read, and trusted only when it is sane", () => {
  const CASES = [
    ["config --services fails", { "config-services-fails": "" }],
    ["it prints nothing", { "config-services": "" }],
    ["a name has a space", { "config-services": "orbit-db\norbit app\n" }],
    ["a name starts with a dash", { "config-services": "orbit-db\n--no-deps\n" }],
    ["a name starts with a dot", { "config-services": ".orbit-db\n" }],
  ];

  it.each(CASES)("%s: the refusal line, no up, exit 4", (_label, stateFiles) => {
    const targetDir = makeFixture();
    const result = runRepair(targetDir, EXECUTE, { db: "stopped", app: "stopped", stateFiles });

    expect(refusalLines(result)).toEqual([SERVICES_REFUSAL]);
    expect(composeUpCalls(result)).toEqual([]);
    expect(result.stdout).toContain("execute action=start-services resolves=services-not-running result=failed");
    expect(result.status).toBe(4);
    expectNothingDestructive(result);
  });
});

describe("D9: the image proof at execution", () => {
  it("the app container's image id differs from ORBIT_IMAGE's: refused, no up, exit 4", async () => {
    const targetDir = makeFixture();
    const result = await runChanged(targetDir, { db: "stopped", app: "stopped" }, ({ stateDir }) =>
      writeFileSync(join(stateDir, "app-image-id"), `sha256:${"2".repeat(64)}\n`),
    );

    expect(refusalLines(result)).toEqual([IMAGE_REFUSAL]);
    expect(composeUpCalls(result)).toEqual([]);
    expect(result.status).toBe(4);
  });

  it("the pinned image is absent locally: refused, because repair cannot compare", () => {
    const targetDir = makeFixture();
    const result = runRepair(targetDir, EXECUTE, { db: "stopped", app: "stopped", docker: { imageInspect: { present: false } } });

    expect(refusalLines(result)).toEqual([IMAGE_REFUSAL]);
    expect(composeUpCalls(result)).toEqual([]);
    expect(result.status).toBe(4);
  });

  it("two app containers: refused", async () => {
    const targetDir = makeFixture();
    const result = await runChanged(targetDir, { db: "stopped", app: "stopped" }, ({ stateDir }) =>
      writeFileSync(join(stateDir, "second-app"), ""),
    );

    expect(refusalLines(result)).toEqual([IMAGE_REFUSAL]);
    expect(composeUpCalls(result)).toEqual([]);
    expect(result.status).toBe(4);
  });

  it("the image proof is a read at execution: it adds no finding, so --check and --plan are unchanged by a missing local image", () => {
    const targetDir = makeFixture();
    const options = { db: "stopped", app: "stopped", docker: { imageInspect: { present: false } } };
    expect(runRepair(targetDir, ["--check"], options).stdout).not.toContain("class=image-identity-mismatch");
    expect(runRepair(targetDir, ["--plan"], options).stdout.split("\n")).toContain(PLAN_LINE);
  });

  it("no app container: no check, and the start runs even with the pinned image absent", () => {
    const targetDir = makeFixture();
    const result = runRepair(targetDir, EXECUTE, { db: "stopped", app: "absent", docker: { imageInspect: { present: false } } });

    expect(onlyUp(result)).toMatch(/ up -d --no-build --no-deps orbit-db orbit-app$/u);
    expect(refusalLines(result)).toEqual([]);
    expect(result.status).toBe(0);
  });

  it("no containers at all but the database volume kept: the start runs", () => {
    const targetDir = makeFixture();
    const result = runRepair(targetDir, EXECUTE, { db: "absent", app: "absent", docker: DB_VOLUME });

    expect(onlyUp(result)).toMatch(/ up -d --no-build --no-deps orbit-db orbit-app$/u);
    expect(result.status).toBe(0);
  });
});

describe("D10: what recreate-services checks at execution, the start checks too", () => {
  const environmentFile = (d) => join(d, ".env-orbit");
  const CHANGES = [
    ["a secret is removed", (d) => rmSync(join(d, ".orbit-secrets", "session-secret")), /^a secret is missing or has the wrong permissions\.$/u],
    [
      "a secret's mode is loosened",
      (d) => chmodSync(join(d, ".orbit-secrets", "postgres-password"), 0o644),
      /^a secret is missing or has the wrong permissions\.$/u,
    ],
    [
      ".env-orbit is made mode 644",
      (d) => chmodSync(environmentFile(d), 0o644),
      /(?:^|\/)\.env-orbit has changed or is not valid \(owner-only KEY=value lines naming this project\)\.$/u,
    ],
    [".env-orbit is removed", (d) => rmSync(environmentFile(d)), /(?:^|\/)\.env-orbit is missing\.$/u],
    ["the Compose file is removed", (d) => rmSync(join(d, "docker-compose.yml")), /^the Compose file (?:.*\/)?docker-compose\.yml is missing\.$/u],
  ];

  it.each(CHANGES)("after the plan, %s: the matching refusal, no up", async (_label, change, reason) => {
    const targetDir = makeFixture();
    const result = await runChanged(targetDir, { db: "stopped", app: "stopped" }, () => change(targetDir));

    const lines = refusalLines(result);
    expect(lines).toHaveLength(1);
    expect(lines[0].slice(FRAME.length)).toMatch(reason);
    expect(composeUpCalls(result)).toEqual([]);
    expect(result.stdout).toContain("execute action=start-services resolves=services-not-running result=failed");
    expect(result.status).toBe(4);
    expectNothingDestructive(result);
  });
});

describe("D12: diagnosis and planning start nothing and ask for no service list", () => {
  it.each([["--check"], ["--plan"]])("%s: no up, and no config --services", (flag) => {
    const targetDir = makeFixture();
    const result = runRepair(targetDir, [flag], { db: "stopped", app: "running", stateFiles: CHANGED });

    expect(composeUpCalls(result)).toEqual([]);
    expect(result.argv.filter((line) => line.includes("--services"))).toEqual([]);
    expect(result.stderr).not.toContain("left these running services");
    expectNothingDestructive(result);
  });
});

describe("the shim's argv log can fail (so the assertions above are not vacuous)", () => {
  it("records the up line and its flags, and an assertion on a wrong word fails", () => {
    const targetDir = makeFixture();
    const result = runRepair(targetDir, EXECUTE, { db: "stopped", app: "stopped" });

    const calls = composeUpCalls(result);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain("up -d --no-build");
    expect(() => expect(calls[0]).toContain("--definitely-not-a-flag")).toThrow();
    expect(() => expect(calls[0]).toMatch(/ up -d --no-build --no-deps orbit-app$/u)).toThrow();
  });

  it("a run that starts nothing logs no up line, so an assertion that one exists fails", () => {
    const targetDir = makeFixture();
    const result = runRepair(targetDir, ["--check"], { db: "running", app: "running" });
    // --check starts nothing: no up line is logged, so an assertion that one exists would fail.
    expect(composeUpCalls(result)).toEqual([]);
    expect(() => expect(composeUpCalls(result)).toHaveLength(1)).toThrow();
  });
});
