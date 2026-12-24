import { readFileSync } from "node:fs";
import os from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/*
 * #1614, ADR-0039: web/playwright.config.js gains the rig, five projects for
 * the browsers and sizes the front end is judged on, beside the projects the
 * visual gate and the measurements already use. The repo-root config for the
 * stack suite is covered by e2e-playwright-config.test.mjs; this file covers
 * the web one.
 *
 * The config reads ORBIT_RIG_WORKERS when it is loaded, so each case loads a
 * fresh copy. tests/e2e/** and web/** are not vitest projects of their own,
 * hence this lives in scripts/.
 */
const web = fileURLToPath(new URL("../web/", import.meta.url));
const RIG = ["rig-desktop", "rig-phone", "rig-firefox", "rig-webkit-desktop", "rig-webkit-phone"];
const UNCHANGED = ["fidelity", "pocket-measure", "pocket-webkit", "launch-timing", "door-timing"];

let saved;
beforeEach(() => {
  saved = process.env.ORBIT_RIG_WORKERS;
  delete process.env.ORBIT_RIG_WORKERS;
  vi.resetModules();
});
afterEach(() => {
  if (saved === undefined) delete process.env.ORBIT_RIG_WORKERS;
  else process.env.ORBIT_RIG_WORKERS = saved;
});

async function loadConfig(env = {}) {
  Object.assign(process.env, env);
  vi.resetModules();
  const config = (await import("../web/playwright.config.js")).default;
  const byName = new Map(config.projects.map((project) => [project.name, project]));
  return { config, byName };
}

// A project's own setting wins over the config's.
const setting = (config, project, key) => project[key] ?? config[key];

describe("web/playwright.config.js rig projects", () => {
  it("has the five rig projects", async () => {
    const { byName } = await loadConfig();
    for (const name of RIG) expect(byName.has(name), name).toBe(true);
  });

  it("points every rig project at web/tests/rig", async () => {
    const { config, byName } = await loadConfig();
    for (const name of RIG) {
      const testDir = setting(config, byName.get(name), "testDir");
      expect(resolve(web, testDir), name).toBe(resolve(web, "tests/rig"));
    }
  });

  it("runs every rig project fully parallel", async () => {
    const { config, byName } = await loadConfig();
    for (const name of RIG) expect(setting(config, byName.get(name), "fullyParallel"), name).toBe(true);
  });

  it("takes the rig workers from ORBIT_RIG_WORKERS", async () => {
    const { config, byName } = await loadConfig({ ORBIT_RIG_WORKERS: "3" });
    // #2089: the WebKit phone runs one test at a time whatever the setting.
    for (const name of RIG) expect(setting(config, byName.get(name), "workers"), name).toBe(name === "rig-webkit-phone" ? 1 : 3);
  });

  it("defaults the rig workers to half the CPUs, at least two", async () => {
    const { config, byName } = await loadConfig();
    const expected = Math.max(2, Math.floor(os.cpus().length / 2));
    for (const name of RIG) expect(setting(config, byName.get(name), "workers"), name).toBe(name === "rig-webkit-phone" ? 1 : expected);
  });

  it("runs the engines the names promise", async () => {
    const { byName } = await loadConfig();
    const engine = (name) => byName.get(name).use?.browserName ?? "chromium";
    expect(engine("rig-desktop")).toBe("chromium");
    expect(engine("rig-phone")).toBe("chromium");
    expect(engine("rig-firefox")).toBe("firefox");
    expect(engine("rig-webkit-desktop")).toBe("webkit");
    expect(engine("rig-webkit-phone")).toBe("webkit");
  });

  it("gives the phone projects a touch phone viewport and the desktop ones a wide one", async () => {
    const { byName } = await loadConfig();
    for (const name of ["rig-phone", "rig-webkit-phone"]) {
      const use = byName.get(name).use;
      expect(use.isMobile, name).toBe(true);
      expect(use.hasTouch, name).toBe(true);
      expect(use.viewport.width, name).toBeLessThan(500);
    }
    for (const name of ["rig-desktop", "rig-webkit-desktop", "rig-firefox"]) {
      const use = byName.get(name).use;
      expect(use?.isMobile ?? false, name).toBe(false);
      // The top-level `use` is the 1600x1000 design viewport when a project sets none.
      expect(use?.viewport?.width ?? 1600, name).toBeGreaterThanOrEqual(1024);
    }
  });

  it("keeps the existing projects", async () => {
    const { byName } = await loadConfig();
    for (const name of UNCHANGED) expect(byName.has(name), name).toBe(true);
    expect(byName.get("fidelity").workers).toBe(1);
    expect(byName.get("pocket-measure").workers).toBe(4);
    expect(byName.get("pocket-webkit").testMatch).toEqual([
      "**/tour-pocket-webkit.spec.js",
      "**/pocket-belong-drawer.spec.js",
      "**/ring-faults.spec.js",
      "**/clock-settle.spec.js",
    ]);
  });

  it("shares the existing web servers, with the fixtures on", async () => {
    const { config } = await loadConfig();
    expect(config.webServer).toHaveLength(2);
    expect(config.webServer[0].env.ORBIT_FIXTURES).toBe("1");
  });
});

/*
 * The four package scripts. A script may name its projects itself
 * (--project=NAME or --project NAME) or call another script (pnpm rig:webkit);
 * both are followed so the test pins what runs, not how it is written.
 */
const { scripts } = JSON.parse(readFileSync(new URL("package.json", `file://${web}`), "utf8"));

function projectsOf(name, seen = new Set()) {
  if (seen.has(name)) return new Set();
  seen.add(name);
  const text = scripts[name];
  const projects = new Set([...text.matchAll(/--project[= ]([\w-]+)/g)].map((m) => m[1]));
  for (const m of text.matchAll(/\bpnpm (?:run )?(rig[\w:]*)/g)) {
    if (scripts[m[1]]) for (const p of projectsOf(m[1], seen)) projects.add(p);
  }
  return projects;
}

/*
 * #1964 step 1 (owner decisions 110a, 111a): a hung rig test fails fast. Every
 * rig project carries the same limits, so no spec has to: expect timeout
 * 15 s (RIG_EXPECT_MS), test timeout 60 s (RIG_TEST_MS), reduced motion on.
 * The projects keep their own `use`; the others keep their limits and motion.
 */
describe("web/playwright.config.js rig time limits and motion (#1964)", () => {
  it.each(RIG)("%s expects within 15 s and times a test out at 60 s", async (name) => {
    const { config, byName } = await loadConfig();
    const project = byName.get(name);
    expect(project.expect?.timeout ?? config.expect?.timeout, "expect.timeout").toBe(15_000);
    expect(setting(config, project, "timeout"), "timeout").toBe(60_000);
  });

  it.each(RIG)("%s reduces motion", async (name) => {
    const { config, byName } = await loadConfig();
    const project = byName.get(name);
    expect(project.use?.reducedMotion ?? config.use?.reducedMotion).toBe("reduce");
  });

  it("keeps each rig project's own browser, device and service-worker setting", async () => {
    const { byName } = await loadConfig();
    expect(byName.get("rig-desktop").use.browserName).toBe("chromium");
    expect(byName.get("rig-phone").use.browserName).toBe("chromium");
    expect(byName.get("rig-phone").use.isMobile).toBe(true);
    expect(byName.get("rig-firefox").use.browserName).toBe("firefox");
    expect(byName.get("rig-webkit-desktop").use.browserName).toBe("webkit");
    expect(byName.get("rig-webkit-desktop").use.serviceWorkers).toBe("block");
    expect(byName.get("rig-webkit-phone").use.browserName).toBe("webkit");
    expect(byName.get("rig-webkit-phone").use.isMobile).toBe(true);
    expect(byName.get("rig-webkit-phone").use.serviceWorkers).toBe("block");
  });

  it.each(UNCHANGED)("%s keeps its timeouts and motion", async (name) => {
    const { config, byName } = await loadConfig();
    const project = byName.get(name);
    expect(project.use?.reducedMotion ?? config.use?.reducedMotion).toBe("no-preference");
    expect(project.expect?.timeout ?? config.expect?.timeout, "expect.timeout").not.toBe(15_000);
    // pocket-measure sets 60 s itself; the rest take the config's, which is not the rig's.
    if (name === "pocket-measure") expect(project.timeout).toBe(60_000);
    else expect(setting(config, project, "timeout")).not.toBe(60_000);
  });
});

describe("web/package.json rig scripts", () => {
  const cases = [
    ["rig", ["rig-desktop", "rig-phone"]],
    ["rig:firefox", ["rig-firefox"]],
    ["rig:webkit", ["rig-webkit-desktop", "rig-webkit-phone"]],
    // #2089: one script per WebKit project, for the two CI jobs.
    ["rig:webkit:desktop", ["rig-webkit-desktop"]],
    ["rig:webkit:phone", ["rig-webkit-phone"]],
    ["rig:all", RIG],
  ];
  for (const [name, projects] of cases) {
    it(`${name} exists and runs exactly ${projects.join(", ")}`, () => {
      expect(scripts[name], `no "${name}" script`).toBeTypeOf("string");
      expect(scripts[name]).toMatch(/playwright test|\bpnpm (?:run )?rig/);
      expect([...projectsOf(name)].sort()).toEqual([...projects].sort());
    });
  }
});

/*
 * #1280: a local fidelity run never silently uses a server it did not start.
 * web/playwright.config.js stands up two web servers (the built app and the
 * mockup host). Each may reuse a server already on its port only when
 * FIDELITY_REUSE=1 is set; otherwise a busy port fails the run with
 * Playwright's own message, which names the URL and port. CI never reuses.
 * With FIDELITY_REUSE=1 the run prints one line naming each reused port.
 *
 * The config reads the environment when it is loaded, so each case loads a
 * fresh copy. web/** is excluded from the vitest projects, hence this lives in
 * scripts/ (the same arrangement as e2e-playwright-config.test.mjs).
 */

describe("web/playwright.config.js server reuse environment (#1280)", () => {
  const VARIABLES = ["CI", "FIDELITY_REUSE", "FIDELITY_PORT", "FIDELITY_MOCKUP_PORT"];
  const APP_PORT = "4871";
  const MOCKUP_PORT = "5871";
  let saved;
  let printed;
  let restores;

  beforeEach(() => {
    saved = Object.fromEntries(VARIABLES.map((name) => [name, process.env[name]]));
    for (const name of VARIABLES) delete process.env[name];
    printed = [];
    restores = [];
    const record = (text) => printed.push(String(text));
    for (const method of ["log", "info", "warn", "error"]) {
      const spy = vi.spyOn(console, method).mockImplementation((...args) => record(args.join(" ")));
      restores.push(() => spy.mockRestore());
    }
    for (const stream of [process.stdout, process.stderr]) {
      const spy = vi.spyOn(stream, "write").mockImplementation((chunk) => {
        record(chunk);
        return true;
      });
      restores.push(() => spy.mockRestore());
    }
    vi.resetModules();
  });

  afterEach(() => {
    for (const restore of restores) restore();
    for (const name of VARIABLES) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  });

  async function loadServers(env) {
    Object.assign(process.env, { FIDELITY_PORT: APP_PORT, FIDELITY_MOCKUP_PORT: MOCKUP_PORT, ...env });
    vi.resetModules();
    const config = (await import("../web/playwright.config.js")).default;
    const servers = [config.webServer].flat();
    return { servers, output: printed.join("\n") };
  }

  describe("web/playwright.config.js reuse of an existing server (#1280)", () => {
    it("stands up the two servers the gate needs, on the ports given", async () => {
      const { servers } = await loadServers({});
      expect(servers).toHaveLength(2);
      expect(servers[0].url).toContain(`:${APP_PORT}/`);
      expect(servers[1].url).toContain(`:${MOCKUP_PORT}/`);
    });

    it("does not reuse either server with CI and FIDELITY_REUSE both unset", async () => {
      const { servers } = await loadServers({});
      expect(servers.map((server) => server.reuseExistingServer)).toEqual([false, false]);
    });

    it("reuses both servers with FIDELITY_REUSE=1", async () => {
      const { servers } = await loadServers({ FIDELITY_REUSE: "1" });
      expect(servers.map((server) => server.reuseExistingServer)).toEqual([true, true]);
    });

    it("does not reuse either server when FIDELITY_REUSE is 0", async () => {
      const { servers } = await loadServers({ FIDELITY_REUSE: "0" });
      expect(servers.map((server) => server.reuseExistingServer)).toEqual([false, false]);
    });

    it("does not reuse either server under CI", async () => {
      const { servers } = await loadServers({ CI: "true" });
      expect(servers.map((server) => server.reuseExistingServer)).toEqual([false, false]);
    });

    it("with FIDELITY_REUSE=1 prints a line naming each reused port, one line per port", async () => {
      const { output } = await loadServers({ FIDELITY_REUSE: "1" });
      const lines = output.split("\n");
      expect(lines.filter((line) => line.includes(APP_PORT))).toHaveLength(1);
      expect(lines.filter((line) => line.includes(MOCKUP_PORT))).toHaveLength(1);
    });
  });
});

/*
 * #1546: the browser CI jobs shard with Playwright's own `--shard`, set from the
 * variables GitLab's `parallel:` gives each job: CI_NODE_INDEX (1-based) and
 * CI_NODE_TOTAL. GitLab sets the total to 1 for a job without `parallel:`; a
 * local run has neither. Only a total above one shards.
 */
const SHARD_VARIABLES = ["CI_NODE_TOTAL", "CI_NODE_INDEX"];
let savedShard;
beforeEach(() => {
  savedShard = Object.fromEntries(SHARD_VARIABLES.map((name) => [name, process.env[name]]));
  for (const name of SHARD_VARIABLES) delete process.env[name];
});
afterEach(() => {
  for (const name of SHARD_VARIABLES) {
    if (savedShard[name] === undefined) delete process.env[name];
    else process.env[name] = savedShard[name];
  }
});

describe("web/playwright.config.js sharding (#1546)", () => {
  it("shards from CI_NODE_INDEX and CI_NODE_TOTAL", async () => {
    const { config } = await loadConfig({ CI_NODE_TOTAL: "3", CI_NODE_INDEX: "2" });
    expect(config.shard).toEqual({ current: 2, total: 3 });
  });

  it("reads them as numbers, not strings", async () => {
    const { config } = await loadConfig({ CI_NODE_TOTAL: "2", CI_NODE_INDEX: "1" });
    expect(config.shard?.current).toBe(1);
    expect(config.shard?.total).toBe(2);
  });

  it("does not shard with neither variable set (a local run)", async () => {
    const { config } = await loadConfig({});
    expect(config.shard).toBeUndefined();
  });

  it("does not shard when GitLab says the total is 1 (a job without parallel:)", async () => {
    const { config } = await loadConfig({ CI_NODE_TOTAL: "1", CI_NODE_INDEX: "1" });
    expect(config.shard).toBeUndefined();
  });

  it("keeps the list reporter and adds the blob reporter, so the job log stays readable and browser_report can merge the shards", async () => {
    const { config } = await loadConfig({ CI_NODE_TOTAL: "2", CI_NODE_INDEX: "1" });
    const names = config.reporter.map((entry) => (Array.isArray(entry) ? entry[0] : entry));
    expect(names).toContain("list");
    expect(names).toContain("blob");
  });
});

describe("the pocket-webkit project splits by test, not by file (#1546)", () => {
  // With fullyParallel off Playwright shards by file, and the film's two files
  // hold 9 tests and 1: the halves would not balance. One worker still plays
  // one phone at a time.
  it("is fullyParallel with one worker", async () => {
    const { config } = await loadConfig({});
    const project = config.projects.find((entry) => entry.name === "pocket-webkit");
    expect(project, "pocket-webkit is defined").toBeDefined();
    expect(project.fullyParallel).toBe(true);
    expect(project.workers).toBe(1);
  });
});

describe("web/package.json rig:chromium scripts (#1546)", () => {
  const { scripts } = JSON.parse(readFileSync(new URL("../web/package.json", import.meta.url), "utf8"));

  // The pixel screens are their own job, screens_chromium, in three chunks of one
  // worker each (#2163): they must not share a job's CPUs with parallel workers (#1148).
  it("no longer run the fidelity project in rig:chromium or its quarantine run", () => {
    for (const name of ["rig:chromium", "rig:chromium:quarantine"]) {
      expect(scripts[name], name).not.toMatch(/--project=fidelity\b/u);
      expect(scripts[name], name).toMatch(/--project=rig-desktop --project=rig-phone/u);
    }
  });

  // #2163: the retry, the one worker and the shard come from the config (CI_NODE_*); a flag here would override them.
  it("give the fidelity scripts no flag that overrides the config's retries, workers, shard or parallelism", () => {
    for (const name of ["fidelity", "fidelity:quarantine"]) {
      expect(scripts[name], name).not.toMatch(/--(retries|workers|shard|fully-parallel)\b/u);
    }
  });

  it("leave the fidelity scripts as they are", () => {
    expect(scripts.fidelity).toMatch(/--project=fidelity\b/u);
    expect(scripts["fidelity:quarantine"]).toMatch(/--project=fidelity\b/u);
  });
});

/*
 * #1546 review: the blob reporter and the shard come from the variables GitLab
 * sets. A blob is written in CI, sharded or not (screens_chromium's three chunks
 * feed the merged report too), and never on a local run.
 */
describe("web/playwright.config.js CI sharding", () => {
  const KEYS = ["CI", "CI_NODE_TOTAL", "CI_NODE_INDEX"];
  let before;
  beforeEach(() => {
    before = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));
    for (const key of KEYS) delete process.env[key];
  });
  afterEach(() => {
    for (const key of KEYS) {
      if (before[key] === undefined) delete process.env[key];
      else process.env[key] = before[key];
    }
  });
  const reporters = async (env) => {
    const { config } = await loadConfig(env);
    return config.reporter.map((entry) => (Array.isArray(entry) ? entry[0] : entry));
  };

  it("writes a blob in CI when unsharded (CI_NODE_TOTAL=1)", async () => {
    const names = await reporters({ CI: "true", CI_NODE_TOTAL: "1" });
    expect(names).toContain("blob");
    expect(names).toContain("list");
  });

  it("writes a blob in CI when sharded", async () => {
    const names = await reporters({ CI: "true", CI_NODE_TOTAL: "3", CI_NODE_INDEX: "2" });
    expect(names).toContain("blob");
    expect(names).toContain("list");
  });

  it("writes no blob on a local run", async () => {
    const names = await reporters({});
    expect(names).toContain("list");
    expect(names).not.toContain("blob");
  });

  it("shards by CI_NODE_INDEX of CI_NODE_TOTAL", async () => {
    const { config } = await loadConfig({ CI: "true", CI_NODE_TOTAL: "3", CI_NODE_INDEX: "2" });
    expect(config.shard).toEqual({ current: 2, total: 3 });
  });

  it("throws when sharded with no CI_NODE_INDEX", async () => {
    await expect(loadConfig({ CI: "true", CI_NODE_TOTAL: "3" })).rejects.toThrow(/CI_NODE_INDEX/u);
  });

  it.each(["0", "4", "-1", "x"])("throws when sharded with CI_NODE_INDEX=%s out of range", async (index) => {
    await expect(loadConfig({ CI: "true", CI_NODE_TOTAL: "3", CI_NODE_INDEX: index })).rejects.toThrow(/CI_NODE_INDEX/u);
  });
});

/*
 * #1744: in CI each rig project retries a failed test once, so a pass on retry
 * can be reported as flaky. Local runs and every non-rig project keep zero
 * retries. A project's own `retries` wins over the config-level one.
 */
describe("web/playwright.config.js retries (#1744, #2163)", () => {
  const KEYS = ["CI", "CI_NODE_TOTAL", "CI_NODE_INDEX"];
  let before;
  beforeEach(() => {
    before = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));
    for (const key of KEYS) delete process.env[key];
  });
  afterEach(() => {
    for (const key of KEYS) {
      if (before[key] === undefined) delete process.env[key];
      else process.env[key] = before[key];
    }
  });

  const retries = (config, project) => setting(config, project, "retries") ?? 0;

  it.each(RIG)("%s retries once in CI", async (name) => {
    const { config, byName } = await loadConfig({ CI: "true" });
    expect(retries(config, byName.get(name))).toBe(1);
  });

  it.each(RIG)("%s does not retry on a local run", async (name) => {
    const { config, byName } = await loadConfig({});
    expect(retries(config, byName.get(name))).toBe(0);
  });

  // #2163: the pixel screens repeat a failed test once by itself in CI, as the rig does.
  it("fidelity retries a failed test once in CI", async () => {
    const { config, byName } = await loadConfig({ CI: "true" });
    expect(retries(config, byName.get("fidelity"))).toBe(1);
  });

  it("fidelity does not retry on a local run", async () => {
    const { config, byName } = await loadConfig({});
    expect(retries(config, byName.get("fidelity"))).toBe(0);
  });

  it("fidelity retries once in a sharded CI chunk too", async () => {
    const { config, byName } = await loadConfig({ CI: "true", CI_NODE_TOTAL: "3", CI_NODE_INDEX: "2" });
    expect(retries(config, byName.get("fidelity"))).toBe(1);
  });

  it("fidelity keeps one worker and no fullyParallel, so a file is never divided between chunks and tests run one at a time (#2163 point 2)", async () => {
    const { config, byName } = await loadConfig({ CI: "true", CI_NODE_TOTAL: "3", CI_NODE_INDEX: "2" });
    expect(setting(config, byName.get("fidelity"), "workers")).toBe(1);
    expect(setting(config, byName.get("fidelity"), "fullyParallel") ?? false).toBe(false);
    expect(config.shard).toEqual({ current: 2, total: 3 });
  });

  // #2168 point 3: split in two by Playwright's --shard, pocket-measure keeps four workers,
  // fullyParallel (so a shard divides by test, not by file), its 60 s limit and no retry.
  it("pocket-measure keeps four workers, fullyParallel, 60 s and no retry in a sharded CI chunk, and takes the shard (#2168 point 3)", async () => {
    const { config, byName } = await loadConfig({ CI: "true", CI_NODE_TOTAL: "2", CI_NODE_INDEX: "2" });
    const project = byName.get("pocket-measure");
    expect(setting(config, project, "workers")).toBe(4);
    expect(setting(config, project, "fullyParallel")).toBe(true);
    expect(setting(config, project, "timeout")).toBe(60_000);
    expect(retries(config, project)).toBe(0);
    expect(config.shard).toEqual({ current: 2, total: 2 });
  });

  it("the pocket-measure scripts carry no flag that overrides the config's workers, retries, shard or parallelism (#2168 points 3, 14)", () => {
    const { scripts } = JSON.parse(readFileSync(new URL("../web/package.json", import.meta.url), "utf8"));
    for (const name of ["pocket-measure", "pocket-measure:quarantine"]) {
      expect(scripts[name], `${name} exists`).toMatch(/--project=pocket-measure\b/u);
      expect(scripts[name], name).not.toMatch(/--(retries|workers|shard|fully-parallel)\b/u);
    }
  });

  it.each(UNCHANGED.filter((name) => name !== "fidelity"))("%s never retries, in CI or locally", async (name) => {
    for (const env of [{ CI: "true" }, {}]) {
      for (const key of KEYS) delete process.env[key];
      const { config, byName } = await loadConfig(env);
      expect(retries(config, byName.get(name)), `${name} ${JSON.stringify(env)}`).toBe(0);
    }
  });

  it("no project outside the rig and fidelity retries, in CI", async () => {
    const { config } = await loadConfig({ CI: "true" });
    for (const project of config.projects) {
      if (RIG.includes(project.name) || project.name === "fidelity") continue;
      expect(retries(config, project), project.name).toBe(0);
    }
  });
});

/*
 * #2163 point 4: Playwright counts skipped tests when it divides the files, and
 * 771 of the fidelity project's 955 listed tests are always skipped. The project
 * leaves those two files out unless the file's own switch is set. The listing
 * itself, on real data, is in web-screens-chunks.test.mjs.
 */
describe("web/playwright.config.js fidelity opt-in files (#2163)", () => {
  const KEYS = ["CI", "CI_NODE_TOTAL", "CI_NODE_INDEX", "POCKET_SHOTS", "TOUR_CLASH"];
  let before;
  beforeEach(() => {
    before = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));
    for (const key of KEYS) delete process.env[key];
  });
  afterEach(() => {
    for (const key of KEYS) {
      if (before[key] === undefined) delete process.env[key];
      else process.env[key] = before[key];
    }
  });

  const ignored = async (env) => {
    const { byName } = await loadConfig(env);
    return [byName.get("fidelity").testIgnore].flat().filter(Boolean).map(String);
  };
  const names = (list, file) => list.some((glob) => glob.includes(file));

  it("ignores both opt-in files by default", async () => {
    const list = await ignored({});
    expect(names(list, "pocket-review-shots.spec.js")).toBe(true);
    expect(names(list, "tour-pocket-clash.spec.js")).toBe(true);
  });

  it("takes pocket-review-shots.spec.js back when POCKET_SHOTS is set, and only that file", async () => {
    const list = await ignored({ POCKET_SHOTS: "1" });
    expect(names(list, "pocket-review-shots.spec.js")).toBe(false);
    expect(names(list, "tour-pocket-clash.spec.js")).toBe(true);
  });

  it("takes tour-pocket-clash.spec.js back when TOUR_CLASH is set, and only that file", async () => {
    const list = await ignored({ TOUR_CLASH: "1" });
    expect(names(list, "tour-pocket-clash.spec.js")).toBe(false);
    expect(names(list, "pocket-review-shots.spec.js")).toBe(true);
  });

  it("keeps ignoring the files the project ignored before", async () => {
    const list = await ignored({});
    for (const file of ["launch-timing.spec.js", "door-reveal-timing.spec.js", "pocket-measure.spec.js", "tour-pocket-webkit.spec.js", "ring-faults.spec.js", "clock-settle.spec.js"]) {
      expect(names(list, file), file).toBe(true);
    }
  });
});
