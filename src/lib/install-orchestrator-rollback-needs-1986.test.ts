import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { formatBackupSize, updateReviewText } from "./install-orchestrator";

// #1986 with #1984 (note on #1573, "Build specification: two trailing fields on
// the plan line", sections 2 and 4, test 8). Written from that note alone,
// before the change; expected to fail until it is built.
//
// NAMING CHOICE (the note does not name how `updateReviewText` receives the
// figure; this is the coordinator's decision): the room object passed as the
// last argument gains a third property, `rollbackNeedsBytes`, beside
// `needsBytes` and `freeBytes`:
//
//   room?: { needsBytes: number; freeBytes: number; rollbackNeedsBytes: number }
//
// The note: the review's fifth line appears when `free` is below the figure it
// was handed, and the amount in it is that figure less `free`; the engine no
// longer multiplies `needs` itself. So a figure that is NOT twice `needs`
// proves the engine uses the one it was handed. Where the tests below compare
// a whole screen, it is against the existing fixtures, whose figure is twice
// needs (600 MiB for needs of 300 MiB).

const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");
const MIB = 1024 * 1024;
const installed = { version: "v1.2.0", digest: `sha256:${"9".repeat(64)}` };
const target = { version: "v1.2.3", digest: `sha256:${"a".repeat(64)}` };
type Room = { needsBytes: number; freeBytes: number; rollbackNeedsBytes: number };
const review = (room?: Room) => (updateReviewText as (...args: unknown[]) => string)("/srv/orbit", installed, target, "/srv/orbit/backups", room);
const FIFTH_LINE = "If the update had to be rolled back";
const amountIn = (text: string) => /If the update had to be rolled back, about (.+?) more would be needed here/u.exec(text)?.[1];

describe("updateReviewText with the three figures: the fifth line follows the handed figure (#1986)", () => {
  it("free below the handed figure: the whole screen is the short-rollback fixture (figure 600 MiB, free 400 MiB)", () => {
    expect(review({ needsBytes: 300 * MIB, freeBytes: 400 * MIB, rollbackNeedsBytes: 600 * MIB })).toBe(fixture("update-review-1986-short-rollback.txt"));
  });

  it("free above the handed figure: the whole screen is the room fixture, with no fifth line", () => {
    const text = review({ needsBytes: 300 * MIB, freeBytes: 1024 * MIB, rollbackNeedsBytes: 600 * MIB });
    expect(text).toBe(fixture("update-review-1986-room.txt"));
    expect(text).not.toContain(FIFTH_LINE);
  });

  it("free exactly the handed figure: room enough, no fifth line", () => {
    const text = review({ needsBytes: 300 * MIB, freeBytes: 600 * MIB, rollbackNeedsBytes: 600 * MIB });
    expect(text).toContain("(needs about 300.0 MB; 600.0 MB free)");
    expect(text).not.toContain(FIFTH_LINE);
  });

  it("free one byte below the handed figure: the line appears, and the amount is that one byte, rounded up", () => {
    const text = review({ needsBytes: 300 * MIB, freeBytes: 600 * MIB - 1, rollbackNeedsBytes: 600 * MIB });
    expect(text).toContain(FIFTH_LINE);
    expect(amountIn(text)).toBe(formatBackupSize(1));
    expect(amountIn(text)).toBe("0.1 MB");
  });

  it("free one byte above the handed figure: no fifth line", () => {
    expect(review({ needsBytes: 300 * MIB, freeBytes: 600 * MIB + 1, rollbackNeedsBytes: 600 * MIB })).not.toContain(FIFTH_LINE);
  });

  it("the line keeps its place and words: straight after the Backup row, before the blank line and the paragraph", () => {
    const text = review({ needsBytes: 300 * MIB, freeBytes: 400 * MIB, rollbackNeedsBytes: 600 * MIB });
    const lines = text.split("\n");
    const backup = lines.findIndex((line) => line.trimStart().startsWith("Backup to"));
    expect(backup).toBeGreaterThan(-1);
    expect(lines[backup + 1]).toBe("  If the update had to be rolled back, about 200.0 MB more would be needed here; the rollback would then stop and say what to do instead.");
    expect(lines[backup + 2]).toBe("");
  });
});

describe("a handed figure that is not twice needs proves the engine uses it, not its own sum (#1986)", () => {
  it("figure above twice needs: the line appears where twice needs would have left room, and the amount is figure less free", () => {
    // Twice needs is 600 MiB, which 800 MiB free covers; the handed 1000 MiB it does not.
    const text = review({ needsBytes: 300 * MIB, freeBytes: 800 * MIB, rollbackNeedsBytes: 1000 * MIB });
    expect(text).toContain(FIFTH_LINE);
    expect(amountIn(text)).toBe("200.0 MB");
  });

  it("figure below twice needs: the amount is figure less free, not twice needs less free", () => {
    // Twice needs less free would read 200.0 MB; figure less free is 100.0 MB.
    const text = review({ needsBytes: 300 * MIB, freeBytes: 400 * MIB, rollbackNeedsBytes: 500 * MIB });
    expect(text).toContain(FIFTH_LINE);
    expect(amountIn(text)).toBe("100.0 MB");
  });

  it("figure below twice needs, free between them: no line, where twice needs would have shown one", () => {
    // Free 400 MiB is below twice needs (600 MiB) but covers the handed 350 MiB.
    expect(review({ needsBytes: 300 * MIB, freeBytes: 400 * MIB, rollbackNeedsBytes: 350 * MIB })).not.toContain(FIFTH_LINE);
  });

  it("figure of zero (nothing to measure): never a fifth line", () => {
    expect(review({ needsBytes: 0, freeBytes: 0, rollbackNeedsBytes: 0 })).not.toContain(FIFTH_LINE);
    expect(review({ needsBytes: 300 * MIB, freeBytes: 0, rollbackNeedsBytes: 0 })).not.toContain(FIFTH_LINE);
  });

  it.each([
    [300 * MIB, 600 * MIB, 599 * MIB],
    [300 * MIB, 600 * MIB, 600 * MIB],
    [300 * MIB, 601 * MIB, 600 * MIB],
    [300 * MIB, 1000 * MIB, 999 * MIB],
    [300 * MIB, 1000 * MIB, 1000 * MIB],
    [300 * MIB, 350 * MIB, 349 * MIB],
    [5 * MIB, 40 * MIB, 10 * MIB],
    [5 * MIB, 40 * MIB, 41 * MIB],
    [1234567890, 3000000000, 2469135780],
    [1234567890, 3000000000, 3000000000],
    [1234567890, 3000000001, 3000000000],
  ])("needs %d, figure %d, free %d: the line appears exactly when free is below the figure, and says figure less free", (needsBytes, rollbackNeedsBytes, freeBytes) => {
    const text = review({ needsBytes, freeBytes, rollbackNeedsBytes });
    if (freeBytes < rollbackNeedsBytes) {
      expect(text).toContain(FIFTH_LINE);
      expect(amountIn(text)).toBe(formatBackupSize(rollbackNeedsBytes - freeBytes));
    } else {
      expect(text).not.toContain(FIFTH_LINE);
    }
    // The Backup row still gives needs and free, whatever the figure.
    expect(text).toContain(`(needs about ${formatBackupSize(needsBytes)}; ${formatBackupSize(freeBytes, "down")} free)`);
  });
});
