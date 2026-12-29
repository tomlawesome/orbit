import { inspect } from "node:util";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/*
 * #2166 points 1 to 3, 7 and 8: tests/e2e/playwright.config.ts reads
 * ORBIT_E2E_CHUNK (`i/n`), or CI_NODE_INDEX / CI_NODE_TOTAL when it is unset and
 * the total is above 1, and builds the project graph of that chunk. The real
 * config is loaded, once per case, as e2e-playwright-config.test.mjs does; the
 * tests of what each chunk lists are in e2e-chunk-listing.test.mjs.
 *
 * The job's own variables (`smoke`: Chromium, the OIDC sidecar) are the base.
 */
const VARIABLES = [
  "ORBIT_E2E_CHUNK",
  "CI_NODE_INDEX",
  "CI_NODE_TOTAL",
  "ORBIT_E2E_REUSE",
  "ORBIT_E2E_QUARANTINE",
  "ORBIT_E2E_ENGINES",
  "ORBIT_E2E_WEBKIT_DEVICES",
  "ORBIT_ACCEPTANCE_OIDC",
];
const SMOKE = { ORBIT_E2E_ENGINES: "chromium", ORBIT_ACCEPTANCE_OIDC: "true", ORBIT_E2E_QUARANTINE: "exclude" };
let saved;

beforeEach(() => {
  saved = Object.fromEntries(VARIABLES.map((name) => [name, process.env[name]]));
  for (const name of VARIABLES) delete process.env[name];
  vi.resetModules();
});

afterEach(() => {
  for (const name of VARIABLES) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
});

async function load(env = {}) {
  for (const name of VARIABLES) delete process.env[name];
  Object.assign(process.env, SMOKE, env);
  vi.resetModules();
  const config = (await import("../tests/e2e/playwright.config.ts")).default;
  return { config, byName: new Map(config.projects.map((project) => [project.name, project])), names: config.projects.map((project) => project.name) };
}
const shape = (config) => inspect(config, { depth: null });

describe("which chunk a run is (#2166 points 1 and 2)", () => {
  it("is exactly today's graph when ORBIT_E2E_CHUNK is unset", async () => {
    const { names } = await load();
    expect(names).toEqual(["unclaimed", "setup", "desktop-chromium", "mobile-chromium", "maintenance-desktop", "maintenance-mobile"]);
  });

  it("is the same configuration for 1/1 as for no chunk at all, and for a total of 1", async () => {
    const plain = shape((await load()).config);
    expect(shape((await load({ ORBIT_E2E_CHUNK: "1/1" })).config)).toBe(plain);
    expect(shape((await load({ CI_NODE_TOTAL: "1", CI_NODE_INDEX: "1" })).config)).toBe(plain);
  });

  it("takes CI_NODE_INDEX/CI_NODE_TOTAL when ORBIT_E2E_CHUNK is unset and the total is above 1", async () => {
    const second = shape((await load({ ORBIT_E2E_CHUNK: "2/2" })).config);
    const first = shape((await load({ ORBIT_E2E_CHUNK: "1/2" })).config);
    expect(second, "chunks 1 and 2 differ, or this proves nothing").not.toBe(first);
    expect(shape((await load({ CI_NODE_INDEX: "2", CI_NODE_TOTAL: "2" })).config)).toBe(second);
    expect(shape((await load({ CI_NODE_INDEX: "1", CI_NODE_TOTAL: "2" })).config)).toBe(first);
  });

  it("lets ORBIT_E2E_CHUNK win over CI_NODE_*", async () => {
    const first = shape((await load({ ORBIT_E2E_CHUNK: "1/2" })).config);
    expect(shape((await load({ ORBIT_E2E_CHUNK: "1/2", CI_NODE_INDEX: "2", CI_NODE_TOTAL: "2" })).config)).toBe(first);
  });

  it("does not set ORBIT_E2E_REUSE for a chunk, so the database guard stays on (point 8)", async () => {
    await load({ ORBIT_E2E_CHUNK: "2/2" });
    expect(process.env.ORBIT_E2E_REUSE).toBeUndefined();
  });
});

describe("a value that is not a chunk is an error naming the variable (#2166 point 3)", () => {
  it.each(["0/2", "3/2", "2/1", "1/0", "a/b", "1", "1/2/3", "-1/2", "1.5/2", "1/", "/2", "1/2x", "one/two"])(
    "rejects ORBIT_E2E_CHUNK=%j, naming ORBIT_E2E_CHUNK, and does not fall back to a chunk",
    async (value) => {
      await expect(load({ ORBIT_E2E_CHUNK: value })).rejects.toThrow(/ORBIT_E2E_CHUNK/u);
    },
  );

  it("rejects a bad ORBIT_E2E_CHUNK even when CI_NODE_* are fine", async () => {
    await expect(load({ ORBIT_E2E_CHUNK: "5/2", CI_NODE_INDEX: "1", CI_NODE_TOTAL: "2" })).rejects.toThrow(/ORBIT_E2E_CHUNK/u);
  });

  it.each([
    ["missing", undefined],
    ["0", "0"],
    ["3 (above the total)", "3"],
    ["not a number", "x"],
    ["a fraction", "1.5"],
    ["negative", "-1"],
  ])("rejects CI_NODE_TOTAL=2 with CI_NODE_INDEX %s, naming CI_NODE_INDEX", async (_name, index) => {
    const env = { CI_NODE_TOTAL: "2" };
    if (index !== undefined) env.CI_NODE_INDEX = index;
    await expect(load(env)).rejects.toThrow(/CI_NODE_INDEX/u);
  });
});

describe("the project graph of each chunk (#2166 points 7 and 8)", () => {
  it("chunk 1 keeps unclaimed, setup after it, both device projects after setup, and the maintenance chain", async () => {
    const { byName, names } = await load({ ORBIT_E2E_CHUNK: "1/2" });
    expect(names).toEqual(["unclaimed", "setup", "desktop-chromium", "mobile-chromium", "maintenance-desktop", "maintenance-mobile"]);
    expect(byName.get("setup").dependencies).toEqual(["unclaimed"]);
    expect(byName.get("desktop-chromium").dependencies).toEqual(["setup"]);
    expect(byName.get("maintenance-desktop").dependencies).toEqual(["desktop-chromium", "mobile-chromium"]);
    expect(byName.get("maintenance-mobile").dependencies).toEqual(["maintenance-desktop"]);
  });

  it.each(["2/2", "2/3", "3/3", "4/4"])("chunk %s has setup with no dependency, no unclaimed and no maintenance project", async (chunk) => {
    const { byName, names } = await load({ ORBIT_E2E_CHUNK: chunk });
    expect(names).toEqual(["setup", "desktop-chromium", "mobile-chromium"]);
    expect(byName.get("setup").dependencies ?? []).toEqual([]);
    expect(byName.get("desktop-chromium").dependencies).toEqual(["setup"]);
    expect(byName.get("mobile-chromium").dependencies).toEqual(["setup"]);
  });

  it("gives every chunk's setup the whole claim: its testMatch is unchanged", async () => {
    const plain = (await load()).byName.get("setup").testMatch;
    for (const chunk of ["1/2", "2/2"]) {
      expect(String((await load({ ORBIT_E2E_CHUNK: chunk })).byName.get("setup").testMatch), chunk).toBe(String(plain));
    }
  });

  it("drops unclaimed from every chunk of a quarantine run, which follows the gate on its stack", async () => {
    for (const chunk of ["1/2", "2/2"]) {
      const { names, byName } = await load({ ORBIT_E2E_CHUNK: chunk, ORBIT_E2E_QUARANTINE: "only" });
      expect(names, chunk).not.toContain("unclaimed");
      expect(byName.get("setup").dependencies ?? [], chunk).toEqual([]);
    }
  });
});
