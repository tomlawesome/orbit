import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

const root = join(import.meta.dirname, "..");
const docsDir = join(root, "docs");
const adrFile = "0049-update-is-a-checkpointed-transaction.md";
const read = (...parts) => readFileSync(join(root, ...parts), "utf8");

function markdownUnder(dir) {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? markdownUnder(path) : name.endsWith(".md") ? [path] : [];
  });
}

describe("update docs (#1989)", () => {
  it("names orbit-pre-upgrade.env nowhere under docs/", () => {
    const hits = markdownUnder(docsDir).filter((path) => readFileSync(path, "utf8").includes("orbit-pre-upgrade.env"));
    expect(hits.map((path) => path.slice(root.length + 1))).toEqual([]);
  });

  it("has ADR-0049 on disk", () => {
    expect(existsSync(join(docsDir, "adr", adrFile))).toBe(true);
  });

  it("lists ADR-0049 in the ADR index as a row linking to its file", () => {
    const rows = read("docs", "adr", "README.md").split("\n").filter((line) => line.startsWith("- [ADR-0049:"));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toContain(`](${adrFile})`);
  });

  it("ADR-0049 names ADR-0004 and #1518 as amended", () => {
    const file = join(docsDir, "adr", adrFile);
    expect(existsSync(file)).toBe(true);
    const text = readFileSync(file, "utf8");
    expect(text).toMatch(/ADR-0004/);
    expect(text).toMatch(/#1518/);
  });

  it("upgrades-and-backups.md drops the manual settings-copy block from Update", () => {
    // The first line of the 13-line manual block, unique to it.
    const line = "2. Keep a copy of your settings next to it, in the same directory as the";
    expect(read("docs", "upgrades-and-backups.md")).not.toContain(line);
  });
});
