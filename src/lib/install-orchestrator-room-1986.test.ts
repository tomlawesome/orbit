import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { updateReviewText } from "./install-orchestrator";

// #1986 (slice 3 of #1573): the review screen's backup row gains the room
// figures, and a fifth line appears only when the rollback's room is short
// (free < 2 x needs). Written from the issue's specification alone.
// Naming choice (the issue names no TypeScript API): `updateReviewText` takes
// a fifth argument `room?: { needsBytes: number; freeBytes: number }`; with it
// omitted the text is #1984's byte for byte. The size formatter has no module
// of its own to name, so it is checked here through that text and in
// scripts/install.update-room-1986.test.mjs through the stderr message:
// binary units labelled MB and GB, rounded up to one decimal.

const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");
const MIB = 1024 * 1024;
const installed = { version: "v1.2.0", digest: `sha256:${"9".repeat(64)}` };
const target = { version: "v1.2.3", digest: `sha256:${"a".repeat(64)}` };
// The rollback figure is the installer's to work out and hand over (#1573 note
// 72942); these cases hand over twice the needs, the installer's rule today.
const review = (room?: { needsBytes: number; freeBytes: number }) =>
  (updateReviewText as (...args: unknown[]) => string)("/srv/orbit", installed, target, "/srv/orbit/backups", room && { ...room, rollbackNeedsBytes: 2 * room.needsBytes });

describe("updateReviewText with the room figures (#1986)", () => {
  it("without the figures, is #1984's text byte for byte", () => {
    expect(review()).toBe(fixture("update-review-1984.txt"));
  });

  it("with room for the rollback too: the row gains the figures, and there is no extra line", () => {
    const text = review({ needsBytes: 300 * MIB, freeBytes: 1024 * MIB });
    expect(text).toBe(fixture("update-review-1986-room.txt"));
    expect(text).not.toContain("If the update had to be rolled back");
  });

  it("with room for the backup but not the rollback: the extra line follows the row, naming 2 x needs - free", () => {
    expect(review({ needsBytes: 300 * MIB, freeBytes: 400 * MIB })).toBe(fixture("update-review-1986-short-rollback.txt"));
  });

  it("free exactly 2 x needs is room enough for the rollback: no extra line", () => {
    const text = review({ needsBytes: 300 * MIB, freeBytes: 600 * MIB });
    expect(text).toContain("(needs about 300.0 MB; 600.0 MB free)");
    expect(text).not.toContain("If the update had to be rolled back");
  });

  it.each([
    [1234567890, "1.2 GB"],
    [52428800, "50.0 MB"],
    [1073741824, "1.0 GB"],
    [5 * MIB, "5.0 MB"],
  ])("formats %d bytes as %s", (bytes, words) => {
    // Free well above 2 x needs, so only the needs figure varies.
    expect(review({ needsBytes: bytes, freeBytes: 100 * 1024 * 1024 * 1024 })).toContain(`(needs about ${words};`);
  });
});

// Added by the build (review of d31f64051): free space is rounded down, needs up,
// so a short folder never reads as if it had the room asked for.
describe("updateReviewText: the free figure rounds down (#1986)", () => {
  it("free just under 1.2 GB reads 1.1 GB free, while needs of the same bytes read 1.2 GB", () => {
    const bytes = 1288490188; // 1.19999999 GB
    expect(review({ needsBytes: bytes, freeBytes: 4 * bytes })).toContain("(needs about 1.2 GB;");
    expect(review({ needsBytes: 1, freeBytes: bytes })).toContain("; 1.1 GB free)");
  });
});
