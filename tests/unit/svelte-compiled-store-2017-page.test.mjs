// @vitest-environment happy-dom
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { describe, expect, it, vi } from "vitest";

/*
 * #2017 behaviour B11, in a file of its own so the compiler-load count does not
 * depend on what other tests in a file loaded first (the mock fires once per file).
 */
const repo = resolve(import.meta.dirname, "../..");
const seen = vi.hoisted(() => ({ loads: 0 }));
vi.mock("../../web/node_modules/svelte/src/compiler/index.js", async () => {
  seen.loads += 1;
  return await vi.importActual("../../web/node_modules/svelte/src/compiler/index.js");
});

describe("#2017 through createPageLoader", () => {
  it("B11. a real page loads the compiler zero times; a host outside web/src loads it once and its real child still mounts", async () => {
    // chunk-inputs: tests/support/svelte-page.mjs
    const { createPageLoader } = await import(pathToFileURL(join(repo, "tests/support/svelte-page.mjs")).href);
    const loader = createPageLoader("store2017-real");
    try {
      const { target } = await loader.mount("lib/flight/RingCard.svelte", { word: true });
      expect(target.textContent).toContain("orbit");
      expect(seen.loads).toBe(0);
    } finally {
      loader.unmount();
      loader.teardown();
    }

    mkdirSync(join(repo, "tmp"), { recursive: true });
    const hostDir = mkdtempSync(join(repo, "tmp", "store2017-host-"));
    const hostFile = join(hostDir, "Host.svelte");
    writeFileSync(hostFile, '<script>\n  import RingCard from "../../web/src/lib/flight/RingCard.svelte";\n</script>\n<section id="host"><RingCard word={true} /></section>\n');
    const loader2 = createPageLoader("store2017-host");
    try {
      const { target } = await loader2.mount(hostFile, {});
      expect(target.querySelector("#host .ringword")?.textContent).toBe("orbit");
      expect(seen.loads).toBe(1);
    } finally {
      loader2.unmount();
      loader2.teardown();
      rmSync(hostDir, { recursive: true, force: true });
    }
  });
});
