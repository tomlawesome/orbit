import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";

/*
 * #680: exact-image repair, backup and restore against a supported prior
 * version is a live journey of the repair-journeys harness, and it runs last.
 * `--list` reports the journeys without starting Docker.
 */
const harness = new URL("./test-repair-journeys.sh", import.meta.url).pathname;

function run(...args) {
  return spawnSync("bash", [harness, ...args], { encoding: "utf8", timeout: 30_000 });
}

const existing = [
  "cancelled-repair",
  "signal-cleanup",
  "credential-drift",
  "idempotent-rerun",
  "hostile-value-privacy-negatives",
  "retained-volume-new-target",
  "interrupted-configuration-migration",
  "unsafe-permissions",
  "missing-files",
  "failed-db-migration",
  "unhealthy-app",
  "successful-rollback",
  "locked-key",
];

function lines(kind) {
  const result = run("--list");
  expect(result.status).toBe(0);
  return result.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith(`${kind} `))
    .map((line) => line.slice(kind.length + 1).trim());
}

describe("repair journeys --list (#680)", () => {
  it("exits 0", () => {
    expect(run("--list").status).toBe(0);
  });

  it("lists exact-image-prior-version as live", () => {
    expect(lines("live")).toContain("exact-image-prior-version");
  });

  it("lists no absent journey at all", () => {
    expect(lines("absent")).toEqual([]);
  });

  it("runs exact-image-prior-version last", () => {
    const live = lines("live");
    expect(live[live.length - 1]).toBe("exact-image-prior-version");
  });

  it("keeps the 13 existing journeys, in order, before it", () => {
    expect(lines("live").slice(0, existing.length)).toEqual(existing);
  });

  it("still exits 2 on an unknown option", () => {
    expect(run("--no-such-option").status).toBe(2);
  });
});
