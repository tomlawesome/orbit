import { describe, expect, it } from "vitest";
import { tellsOf } from "../../web/src/routes/administration/words.js";

/*
 * #1316 A1-F1: a warm service row's tell used to say `retrying` whatever the
 * row's detail was, so a virus scanner whose signatures are nine days old
 * read "virus scanner retrying" -- the opposite of what is wrong with it. The
 * tell now reads the row's detail: `out of date` for stale signatures,
 * `retrying` for a worker that is retrying, `signature age unknown` when the
 * scanner cannot say, and `down` for an overdue row.
 *
 * Evaluated: the tells are words.js's tellsOf, called with the failing
 * services ({ services: true }); it is run here over a
 * stand-in `view` with no jobs and no mail probes.
 */

/** @param {unknown[]} services @returns {string[]} the tell words, in order */
function tellWords(services) {
  return tellsOf(/** @type {any} */ ({ services, mailbox: null }), [], { services: true }).map((tell) => tell.text);
}

describe("the service tells say what the row says (#1316 A1-F1)", () => {
  it("names a stale virus scanner as out of date, not retrying", () => {
    const words = tellWords([
      ["warm", "virus scanner", "out of date · signatures 9d ago"],
      ["warm", "notification worker", "retrying · last error 2m ago"],
    ]);
    expect(words).toContain("virus scanner out of date");
    expect(words).not.toContain("virus scanner retrying");
  });

  it("still says retrying for a worker whose detail says it is retrying", () => {
    const words = tellWords([
      ["warm", "virus scanner", "out of date · signatures 9d ago"],
      ["warm", "notification worker", "retrying · last error 2m ago"],
    ]);
    expect(words).toContain("notification worker retrying");
  });

  it("says down for an overdue service", () => {
    expect(tellWords([["overdue", "relay", "unreachable"]])).toEqual(["relay down"]);
  });

  it("says the signature age is unknown when the scanner row says so", () => {
    expect(tellWords([["warm", "virus scanner", "signature age unknown"]])).toEqual([
      "virus scanner signature age unknown",
    ]);
  });
});
