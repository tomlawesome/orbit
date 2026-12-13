import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

/*
 * #2118: `upgrade-seed.sh wait-health <target> <base-url>` polls GET /api/health
 * every 2 s until it answers 200 with {"status":"ready"}, up to
 * UPGRADE_SEED_HEALTH_WAIT_SECONDS (default 90). Success exits 0; the deadline
 * fails like readback: one line
 * `step=readback assertion=health-ready detail="health answered <last status>"`.
 */
const script = join(dirname(fileURLToPath(import.meta.url)), "upgrade-seed.sh");
const cleanups = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()();
});

// answers[i] is the i-th health reply: a number (status, empty body) or an object body at 200.
async function fakeHealth(answers) {
  const state = { calls: 0 };
  const server = createServer((req, res) => {
    if (req.url !== "/api/health") {
      res.writeHead(404).end();
      return;
    }
    const answer = answers[Math.min(state.calls, answers.length - 1)];
    state.calls += 1;
    if (typeof answer === "number") {
      res.writeHead(answer).end();
    } else {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(answer));
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise((resolve) => server.close(resolve)));
  state.url = `http://127.0.0.1:${server.address().port}`;
  return state;
}

function waitHealth(url, env = {}) {
  const target = mkdtempSync(join(tmpdir(), "orbit-wait-health-"));
  cleanups.push(async () => rmSync(target, { recursive: true, force: true }));
  return new Promise((resolve) => {
    const child = spawn("bash", [script, "wait-health", target, url], {
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", (c) => { output += c; });
    child.stderr.on("data", (c) => { output += c; });
    child.on("close", (status) => resolve({ status, output }));
  });
}

describe("upgrade-seed.sh wait-health (#2118)", () => {
  it("exits 0 at once when health is already ready", async () => {
    const fake = await fakeHealth([{ status: "ready" }]);
    const r = await waitHealth(fake.url, { UPGRADE_SEED_HEALTH_WAIT_SECONDS: "10" });
    expect(r.status, r.output).toBe(0);
    expect(fake.calls).toBe(1);
  }, 30_000);

  it("keeps polling through 503 and a not-ready 200, then exits 0 once ready", async () => {
    const fake = await fakeHealth([503, 503, { status: "starting" }, { status: "ready" }]);
    const r = await waitHealth(fake.url, { UPGRADE_SEED_HEALTH_WAIT_SECONDS: "30" });
    expect(r.status, r.output).toBe(0);
    expect(fake.calls).toBe(4);
  }, 40_000);

  it("fails at the deadline with the readback health-ready line and the last status (503)", async () => {
    const fake = await fakeHealth([503]);
    const r = await waitHealth(fake.url, { UPGRADE_SEED_HEALTH_WAIT_SECONDS: "3" });
    expect(r.status).toBe(1);
    const lines = r.output.split("\n").filter((l) => l.startsWith("step="));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^step=readback assertion=health-ready detail="[^"]*503[^"]*"$/u);
    expect(fake.calls).toBeGreaterThanOrEqual(2);
  }, 30_000);

  it("fails at the deadline when health answers 200 but never ready", async () => {
    const fake = await fakeHealth([{ status: "starting" }]);
    const r = await waitHealth(fake.url, { UPGRADE_SEED_HEALTH_WAIT_SECONDS: "3" });
    expect(r.status).toBe(1);
    expect(r.output).toMatch(/^step=readback assertion=health-ready detail="[^"]*"$/mu);
  }, 30_000);

  it("fails at the deadline with status 000 when nothing listens", async () => {
    const fake = await fakeHealth([200]);
    const dead = fake.url;
    await cleanups.pop()(); // close the server, keeping the temp-dir cleanups that come later
    const r = await waitHealth(dead, { UPGRADE_SEED_HEALTH_WAIT_SECONDS: "3" });
    expect(r.status).toBe(1);
    expect(r.output).toMatch(/^step=readback assertion=health-ready detail="[^"]*000[^"]*"$/mu);
  }, 30_000);

  it("defaults the deadline to 90 seconds when UPGRADE_SEED_HEALTH_WAIT_SECONDS is unset", () => {
    const source = readFileSync(script, "utf8");
    expect(source).toMatch(/UPGRADE_SEED_HEALTH_WAIT_SECONDS:-90\}/u);
  });
});
