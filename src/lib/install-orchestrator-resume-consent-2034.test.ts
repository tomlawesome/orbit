import { describe, expect, it } from "vitest";

import * as orchestrator from "./install-orchestrator";

// #2034 (ruling U): the review screen's last sentence when an interrupted update is resumed. Written from the
// specification alone (point 6), before the change; expected to fail until it is built.
//
// The sentence, with <time> as the Backup row writes it:
//   "If this run fails or is stopped, it asks before it restores that backup, because anything Orbit stored after <time> would be lost."
// How the paragraph wraps is not specified, so the text is compared with its line breaks read as spaces.

const installed = { version: "v0.3.9", digest: `sha256:${"a".repeat(64)}` };
const target = { version: "v0.3.11", digest: `sha256:${"c".repeat(64)}` };
const backup = { path: "/srv/orbit/backups/orbit-20261127-101500.tar", takenAt: new Date(2026, 10, 27, 10, 15, 0) };
const resumeReview = (taken = backup) =>
  (orchestrator as unknown as Record<string, (...args: unknown[]) => string>).resumeReviewText("/srv/orbit", installed, target, taken);
const flat = (text: string) => text.replaceAll(/\s+/gu, " ").trim();
const SENTENCE = (time: string) => `If this run fails or is stopped, it asks before it restores that backup, because anything Orbit stored after ${time} would be lost.`;

describe("resumeReviewText: what the screen promises about the backup (#2034, point 6)", () => {
  it("ends its paragraph with the sentence that says the run asks before it restores that backup", () => {
    expect(flat(resumeReview())).toContain(SENTENCE("27 November 2026, 10:15"));
    expect(flat(resumeReview()).endsWith(SENTENCE("27 November 2026, 10:15"))).toBe(true);
  });

  it("names the time as the Backup row writes it: another time reads differently", () => {
    const other = resumeReview({ path: backup.path, takenAt: new Date(2026, 0, 5, 23, 59, 0) });
    expect(flat(other)).toContain(SENTENCE("5 January 2026, 23:59"));
    expect(flat(other)).not.toContain("27 November 2026, 10:15");
    expect(other).toContain("(taken 5 January 2026, 23:59)");
  });

  it("no longer promises that the old version is put back with the settings and data as they were", () => {
    const text = flat(resumeReview());
    expect(text).not.toContain("puts the old version back");
    expect(text).not.toContain("with your settings and data");
    expect(text).not.toContain("as they were when that backup was taken");
    expect(text).not.toContain("is not healthy within five minutes");
  });

  it("keeps the first part of the paragraph and the rows", () => {
    const text = flat(resumeReview());
    expect(text).toContain("An earlier update to v0.3.11 was interrupted. This carries on from where it stopped. No new backup is taken: the one above was taken and checked before that update changed anything.");
    expect(text).toContain("Backup /srv/orbit/backups/orbit-20261127-101500.tar (taken 27 November 2026, 10:15)");
  });
});
