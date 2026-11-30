import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

// #2014 follow-up (ruling on finding A-S1, tracked on #2022): the Restore
// section of docs/upgrades-and-backups.md tells an operator on a file system
// that cannot make hard links to make .orbit-install-id by hand. The file is
// wrapped Markdown, so whitespace runs are compared as one space. Written from
// the ruling alone, before the change.

const root = join(import.meta.dirname, "..");
const doc = () => readFileSync(join(root, "docs", "upgrades-and-backups.md"), "utf8").replace(/\s+/gu, " ");

/** The text from the "## Restore" heading to the next "## " heading (or the end). */
function restoreSection() {
  const text = doc();
  const start = text.indexOf("## Restore ");
  expect(start, 'a "## Restore" section').toBeGreaterThanOrEqual(0);
  const rest = text.slice(start + "## Restore".length);
  const next = rest.indexOf(" ## ");
  return next === -1 ? rest : rest.slice(0, next);
}

describe("docs/upgrades-and-backups.md: no hard links, make the install id by hand (#2014, #2022)", () => {
  it("the Restore section gives the command and says the file system cannot make hard links", () => {
    const section = restoreSection();
    expect(section).toContain("openssl rand -hex 16 > .orbit-install-id");
    expect(section).toContain("hard links");
  });
});
