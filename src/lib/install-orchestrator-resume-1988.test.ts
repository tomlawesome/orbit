import { describe, expect, it } from "vitest";

import * as orchestrator from "./install-orchestrator";

// #1988 with the lead's ruling of 2026-11-27 (note 72943): the confirmation
// screen when an interrupted update is resumed. Written from that note alone,
// before the change; expected to fail until it is built.
//
// NAMING CHOICE (the note does not name how the screen is built; this is the
// test writer's decision, in the way #1986 chose its room object): the
// orchestrator exports
//
//   resumeReviewText(folder, installed, target, backup, room?)
//
// where `installed` and `target` are { version, digest } as for
// updateReviewText, `backup` is { path: string; takenAt: Date } (the file the
// update record names and when it was made), and `room` is the room object of
// #1986 ({ needsBytes, freeBytes, rollbackNeedsBytes }), used only for the
// short-rollback-room line. `installed` is the release the interrupted update
// was leaving (from the record), `target` the one it was going to.
//
// The note's screen, less the title and the prompt line, which the note does
// not give:
//
//   Folder      /srv/orbit
//   Installed   v0.3.9  (build sha256:ab12...)
//   Update to   v0.3.11  (build sha256:cd34...)
//   Backup      /srv/orbit/backups/orbit-20261127-101500.tar  (taken 27 November 2026, 10:15)
//
// The time is rendered in the machine's own zone, so the test fixes the zone's
// effect by building the date from local parts.

const MIB = 1024 * 1024;
const installed = { version: "v0.3.9", digest: `sha256:${"a".repeat(64)}` };
const target = { version: "v0.3.11", digest: `sha256:${"c".repeat(64)}` };
const backup = { path: "/srv/orbit/backups/orbit-20261127-101500.tar", takenAt: new Date(2026, 10, 27, 10, 15, 0) };
type Room = { needsBytes: number; freeBytes: number; rollbackNeedsBytes: number };
const resumeReview = (room?: Room, taken = backup) =>
  (orchestrator as unknown as Record<string, (...args: unknown[]) => string>).resumeReviewText("/srv/orbit", installed, target, taken, room);
// #2034: the paragraph's last sentence (the promise to put the old version back, with settings and data) is replaced; its new
// wording is pinned in install-orchestrator-resume-consent-2034.test.ts. The part that stays:
const PARAGRAPH = [
  "An earlier update to v0.3.11 was interrupted. This carries on from where it",
  "stopped. No new backup is taken: the one above was taken and checked before",
  "that update changed anything.",
].join("\n");

describe("resumeReviewText: the screen for resuming an interrupted update (#1988, note 72943)", () => {
  it("is exported", () => {
    expect(typeof (orchestrator as Record<string, unknown>).resumeReviewText).toBe("function");
  });

  it("has the rows Folder, Installed, Update to and Backup, in that order, as the update's review lays them out", () => {
    const text = resumeReview();
    const lines = text.split("\n");
    const at = (label: string) => lines.findIndex((line) => line.startsWith(`  ${label.padEnd(12)}`));
    expect(lines[at("Folder")]).toBe("  Folder      /srv/orbit");
    expect(lines[at("Installed")]).toBe(`  Installed   v0.3.9  (build sha256:${"a".repeat(64)})`);
    expect(lines[at("Update to")]).toBe(`  Update to   v0.3.11  (build sha256:${"c".repeat(64)})`);
    expect(at("Folder")).toBeLessThan(at("Installed"));
    expect(at("Installed")).toBeLessThan(at("Update to"));
    expect(at("Update to")).toBeLessThan(at("Backup"));
  });

  it("the row is `Backup`, not `Backup to`, and names the file with the time it was taken", () => {
    const text = resumeReview();
    expect(text).not.toContain("Backup to");
    const row = text.split("\n").find((line) => line.startsWith("  Backup "));
    expect(row).toBeDefined();
    expect(row).toMatch(/^ {2}Backup {6}\/srv\/orbit\/backups\/orbit-20261127-101500\.tar {2}\(taken 27 November 2026, 10:15\)$/u);
  });

  it("shows no room figures on that row", () => {
    const row = resumeReview({ needsBytes: 300 * MIB, freeBytes: 1024 * MIB, rollbackNeedsBytes: 600 * MIB })
      .split("\n")
      .find((line) => line.startsWith("  Backup "));
    expect(row).not.toMatch(/needs about|free/u);
  });

  it("carries the note's paragraph in its words and wrapping, after the rows", () => {
    const text = resumeReview();
    expect(text).toContain(PARAGRAPH);
    expect(text.indexOf(PARAGRAPH)).toBeGreaterThan(text.indexOf("  Backup "));
  });

  it("names the release the interrupted update was going to, in the paragraph's first sentence", () => {
    expect(resumeReview()).toContain("An earlier update to v0.3.11 was interrupted.");
  });

  it("does not say a backup is taken first (the fresh update's paragraph is not used)", () => {
    expect(resumeReview()).not.toContain("while a backup is taken and checked");
  });

  it("free below the rollback figure: the short-rollback-room line follows the Backup row, as on a fresh update", () => {
    const text = resumeReview({ needsBytes: 300 * MIB, freeBytes: 400 * MIB, rollbackNeedsBytes: 600 * MIB });
    const lines = text.split("\n");
    const row = lines.findIndex((line) => line.startsWith("  Backup "));
    expect(lines[row + 1]).toBe("  If the update had to be rolled back, about 200.0 MB more would be needed here; the rollback would then stop and say what to do instead.");
  });

  it("room enough, or no figures: no short-rollback-room line", () => {
    expect(resumeReview({ needsBytes: 300 * MIB, freeBytes: 1024 * MIB, rollbackNeedsBytes: 600 * MIB })).not.toContain("If the update had to be rolled back");
    expect(resumeReview()).not.toContain("If the update had to be rolled back");
  });

  it("the time shown is the backup's own: another time reads differently", () => {
    const other = resumeReview(undefined, { path: backup.path, takenAt: new Date(2026, 0, 5, 23, 59, 0) });
    expect(other).toContain("(taken 5 January 2026, 23:59)");
    expect(other).not.toContain("27 November 2026");
  });
});
