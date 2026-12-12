import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/*
 * #2089, owner verdict 7a: the WebKit phone rig runs one test at a time
 * (Playwright's per-project `workers` limit); the other rig projects keep the
 * rig's shared worker count. The phone-narrow sign-out-descent test leaves
 * quarantine in the same change.
 */
const root = (p) => fileURLToPath(new URL(`../../${p}`, import.meta.url));
const read = (p) => readFileSync(root(p), "utf8");
const OTHERS = ["rig-desktop", "rig-phone", "rig-firefox", "rig-webkit-desktop"];

let saved;
beforeEach(() => {
  saved = process.env.ORBIT_RIG_WORKERS;
  vi.resetModules();
});
afterEach(() => {
  if (saved === undefined) delete process.env.ORBIT_RIG_WORKERS;
  else process.env.ORBIT_RIG_WORKERS = saved;
});

async function loadProjects(workers) {
  process.env.ORBIT_RIG_WORKERS = workers;
  vi.resetModules();
  const config = (await import("../../web/playwright.config.js")).default;
  return new Map(config.projects.map((p) => [p.name, p]));
}

describe("#2089 rig-webkit-phone worker limit", () => {
  it("sets workers: 1 on rig-webkit-phone, whatever ORBIT_RIG_WORKERS says", async () => {
    for (const n of ["3", "6"]) {
      const projects = await loadProjects(n);
      expect(projects.get("rig-webkit-phone").workers, `ORBIT_RIG_WORKERS=${n}`).toBe(1);
    }
  });

  it("leaves the other rig projects on the shared ORBIT_RIG_WORKERS count", async () => {
    const projects = await loadProjects("3");
    for (const name of OTHERS) expect(projects.get(name).workers, name).toBe(3);
  });
});

describe("#2089 quarantine removal", () => {
  const spec = read("web/tests/rig/sign-out-descent.spec.js");
  const title = "sign out from another page's menu plays the descent";

  it("no longer tags the phone-narrow descent test @quarantine", () => {
    const at = spec.indexOf(`test(\`${title}`);
    expect(at).toBeGreaterThan(-1);
    const block = spec.slice(at, spec.indexOf("async ({", at));
    expect(block).not.toContain("@quarantine");
  });

  it("drops #2089 from tests/quarantine.txt but keeps #2006", () => {
    const lines = read("tests/quarantine.txt")
      .split("\n")
      .filter((l) => !l.startsWith("#"));
    const text = lines.join("\n");
    expect(text).not.toContain("#2089");
    expect(text).toContain("#2006");
  });

  it("has no #2089 heading in docs/flakes.md", () => {
    const headings = read("docs/flakes.md")
      .split("\n")
      .filter((l) => l.startsWith("## "));
    expect(headings.filter((h) => h.includes("#2089"))).toEqual([]);
  });
});
