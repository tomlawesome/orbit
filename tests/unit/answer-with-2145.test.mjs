import { describe, expect, it } from "vitest";
// The helper lives beside the fixtures folder, not in it: the contract test
// reads every export of that folder as a stored answer and would refuse a function.
import { answerWith } from "../../web/src/lib/data/answer-with.js";
import { SESSION_FIXTURE } from "../../web/src/lib/data/fixtures/workspace.js";
import { AVAILABILITY_FIXTURES } from "../../web/src/lib/data/fixtures/sign-in.js";

// Whole answers for the mechanics, so a change to a fixture cannot hide a fault here.
const answer = () => ({
  authenticated: true,
  user: { id: "u1", displayName: "Ned" },
  limits: { passphraseMin: 12 },
  note: "a",
});

describe("answerWith (#2145)", () => {
  it("changes a top-level field, and merges one level into user and limits", () => {
    const made = answerWith(answer(), { note: "b", user: { displayName: "Emma" }, limits: { passphraseMin: 16 } });
    expect(made).toEqual({ authenticated: true, user: { id: "u1", displayName: "Emma" }, limits: { passphraseMin: 16 }, note: "b" });
  });

  it("throws on a top-level field the answer does not have, naming it", () => {
    expect(() => answerWith(answer(), { bogusTop: 1 })).toThrow(/bogusTop/);
  });

  it("throws on a field one level down that the answer does not have, naming it", () => {
    expect(() => answerWith(answer(), { user: { bogusDeep: 1 } })).toThrow(/bogusDeep/);
    expect(() => answerWith(answer(), { limits: { bogusLimit: 1 } })).toThrow(/bogusLimit/);
  });

  it("leaves the original, and what it holds, unchanged", () => {
    const original = answer();
    const made = answerWith(original, { note: "b", user: { displayName: "Emma" } });
    expect(original).toEqual(answer());
    expect(made).not.toBe(original);
    expect(made.user).not.toBe(original.user);
    expect(made.limits).not.toBe(original.limits);
  });

  it("works on the stored answers, and refuses a field the session answer lacks", () => {
    expect(answerWith(SESSION_FIXTURE, { user: { displayName: "Emma" } }).user.displayName).toBe("Emma");
    expect(SESSION_FIXTURE.user.displayName).not.toBe("Emma");
    expect(() => answerWith(SESSION_FIXTURE, { user: { nickname: "x" } })).toThrow(/nickname/);
    expect(answerWith(AVAILABILITY_FIXTURES.mixed, { claimed: false }).claimed).toBe(false);
    expect(() => answerWith(AVAILABILITY_FIXTURES.mixed, { claimedd: false })).toThrow(/claimedd/);
  });
});
