import { readdirSync, readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

/*
 * #1629: the sending half's wire. The two halves, their words and their forms
 * are mounted in administration-mail-2131.test.mjs. Source text: the page and
 * the modules beside it are read together, so where the call lives is free.
 */
const dir = new URL("../../web/src/routes/administration/", import.meta.url);
const all = readdirSync(dir)
  .filter((name) => /\.(svelte|js)$/u.test(name) && !name.includes("server"))
  .map((name) => readFileSync(new URL(name, dir), "utf8"))
  .join("\n");
describe("the Mail card (#1629)", () => {
  it("reads and writes the sending half through /api/admin/sending", () => {
    const workspace = readFileSync(new URL("../../web/src/lib/data/workspace.js", import.meta.url), "utf8");
    expect(`${all}\n${workspace}`).toMatch(/["'`]\/api\/admin\/sending["'`]/u);
  });
});
