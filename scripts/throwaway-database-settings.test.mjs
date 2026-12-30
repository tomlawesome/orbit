import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// The CI overlay's database is deleted after the job, so it may skip disk
// waits. No compose file Orbit ships or installs may do the same.

const repoRoot = join(import.meta.dirname, "..");
const read = (path) => readFileSync(join(repoRoot, path), "utf8").replaceAll("\r\n", "\n");
const OVERLAY = "compose/docker-compose.ci-cap.yml";
const SETTINGS = ["fsync", "synchronous_commit", "full_page_writes"];

/** The text without whole-line and trailing comments. */
const uncommented = (text) =>
  text
    .split("\n")
    .map((line) => line.replace(/(^|\s)#.*$/u, ""))
    .join("\n");

/** The durability settings named anywhere in the text. */
function namedSettings(text) {
  const pattern = /(?<![a-z_])(fsync|synchronous_commit|full_page_writes)(?![a-z_])/giu;
  return [...uncommented(text).matchAll(pattern)].map((m) => m[1].toLowerCase());
}

/** The words of a service's `command`, as a list or as one string. */
function commandWords(text, service) {
  const lines = uncommented(text).split("\n");
  const start = lines.findIndex((line) => line === `  ${service}:`);
  expect(start, `${service} is declared`).toBeGreaterThanOrEqual(0);
  const end = lines.findIndex((line, i) => i > start && /^ {0,2}\S/u.test(line));
  const block = lines.slice(start + 1, end < 0 ? undefined : end);
  const at = block.findIndex((line) => /^ {4}command:/u.test(line));
  expect(at, `${service} has a command`).toBeGreaterThanOrEqual(0);
  const rest = block.slice(at + 1);
  const stop = rest.findIndex((line) => /^ {4}\S/u.test(line));
  const body = [block[at].replace(/^ {4}command:/u, ""), ...rest.slice(0, stop < 0 ? undefined : stop)];
  return body.join(" ").replace(/[[\],"']|(^|\s)-(?=\s)/gu, " ").split(/\s+/u).filter(Boolean);
}

const listed = (dir, keep) =>
  readdirSync(join(repoRoot, dir), { recursive: true })
    .map((name) => join(dir, name))
    .filter((path) => statSync(join(repoRoot, path)).isFile() && keep(path));

describe("throwaway database settings", () => {
  it("the CI overlay starts postgres with the three settings off", () => {
    const words = commandWords(read(OVERLAY), "orbit-db");
    expect(words[0]).toBe("postgres");
    for (const setting of SETTINGS) {
      const at = words.indexOf(`${setting}=off`);
      expect(at, `${setting}=off`).toBeGreaterThan(0);
      expect(words[at - 1]).toBe("-c");
    }
  });

  it("the CI overlay keeps its limits", () => {
    const text = uncommented(read(OVERLAY));
    const block = (name) => text.slice(text.indexOf(`  ${name}:`)).split(/\n {2}\S/u)[0];
    expect(block("orbit-app")).toMatch(/cpus: "0\.6"[\s\S]*mem_limit: 640m/u);
    expect(block("orbit-db")).toMatch(/cpus: "0\.4"[\s\S]*mem_limit: 384m/u);
  });

  it("no docker-compose*.yml in the repository root has the settings", () => {
    const files = readdirSync(repoRoot).filter((n) => /^docker-compose.*\.yml$/u.test(n));
    expect(files).toContain("docker-compose.yml");
    for (const file of files) expect(namedSettings(read(file)), file).toEqual([]);
  });

  it("no other file in compose/ has the settings", () => {
    const files = listed("compose", (path) => path !== OVERLAY);
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) expect(namedSettings(read(file)), file).toEqual([]);
  });

  it("the check sees the settings and ignores comments", () => {
    expect(namedSettings("command: postgres -c fsync=off")).toEqual(["fsync"]);
    expect(namedSettings("environment:\n  X: synchronous_commit=off\n  Y: full_page_writes")).toHaveLength(2);
    expect(namedSettings("# fsync=off\nimage: x # full_page_writes")).toEqual([]);
  });
});
