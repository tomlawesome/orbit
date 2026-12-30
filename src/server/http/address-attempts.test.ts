import { describe, expect, it } from "vitest";
import { createAddressAttempts, type AddressAttempts } from "./address-attempts";

/*
 * ADR-0054 section 4 and 5 (#2173): the store of password failures per
 * address key, with an injected clock in milliseconds.
 *
 * - Brake: 5 failures from one key within a rolling 5 minutes refuse further
 *   attempts until the oldest of the 5 is more than 5 minutes old. Attempts
 *   still in progress count with the failures.
 * - Ban: the 100th failure within a rolling 24 hours bans the key for exactly
 *   24 hours, not extended by anything that happens during it.
 * - Memory only: at most 99 failure times per key, at most 4096 keys.
 */

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

function fixture() {
  let now = 0;
  /** Every call of `onEvent`, with exactly the arguments it was given. */
  const events: unknown[][] = [];
  const attempts = createAddressAttempts({ now: () => now, onEvent: (...args: unknown[]) => { events.push(args); } } as Parameters<typeof createAddressAttempts>[0]);
  return {
    attempts,
    events,
    at: (time: number) => { now = time; },
    advance: (by: number) => { now += by; },
    now: () => now,
  };
}

/** One failed sign-in from `key`, which must be allowed. */
function fail(attempts: AddressAttempts, key: string) {
  const place = attempts.begin(key);
  expect(place).not.toBeNull();
  place?.failed();
}

/** Whether an attempt from `key` is let in; the place is given back untouched. */
function admitted(attempts: AddressAttempts, key: string): boolean {
  const place = attempts.begin(key);
  place?.release();
  return place !== null;
}

/** 100 failures ten minutes apart, so the 5-minute brake never refuses. Leaves the clock after the last. */
function ban(f: ReturnType<typeof fixture>, key: string) {
  for (let count = 0; count < 100; count += 1) {
    fail(f.attempts, key);
    if (count < 99) f.advance(10 * MINUTE);
  }
}

describe("the brake: 5 failures from one address within 5 minutes (#2173)", () => {
  it("refuses the 6th attempt, and allows again once the oldest of the 5 is more than 5 minutes old", () => {
    const f = fixture();
    for (let count = 0; count < 5; count += 1) {
      f.at(count * SECOND);
      fail(f.attempts, "a");
    }
    f.at(299_999);
    expect(admitted(f.attempts, "a")).toBe(false);
    f.at(5 * MINUTE + 1);
    expect(admitted(f.attempts, "a")).toBe(true);
  });

  it("allows the 5th attempt after 4 failures", () => {
    const f = fixture();
    for (let count = 0; count < 4; count += 1) fail(f.attempts, "a");
    expect(admitted(f.attempts, "a")).toBe(true);
  });

  it("counts each address on its own", () => {
    const f = fixture();
    for (let count = 0; count < 5; count += 1) fail(f.attempts, "a");
    expect(admitted(f.attempts, "a")).toBe(false);
    expect(admitted(f.attempts, "b")).toBe(true);
  });

  it("does not count failures spread over more than 5 minutes", () => {
    const f = fixture();
    for (let count = 0; count < 20; count += 1) {
      fail(f.attempts, "a");
      f.advance(2 * MINUTE);
    }
    expect(admitted(f.attempts, "a")).toBe(true);
  });
});

describe("places in progress count against the 5 (#2173)", () => {
  it("5 attempts in progress refuse the 6th, however few failures there are", () => {
    const f = fixture();
    const places = Array.from({ length: 5 }, () => f.attempts.begin("a"));
    expect(places.every((place) => place !== null)).toBe(true);
    expect(f.attempts.begin("a")).toBeNull();
  });

  it("3 recorded failures and 2 places in progress refuse the next attempt; giving one place back without a failure allows it", () => {
    const f = fixture();
    for (let count = 0; count < 3; count += 1) fail(f.attempts, "a");
    const first = f.attempts.begin("a");
    const second = f.attempts.begin("a");
    expect(first).not.toBeNull();
    expect(second).not.toBeNull();
    expect(f.attempts.begin("a")).toBeNull();

    first?.release();
    const next = f.attempts.begin("a");
    expect(next).not.toBeNull();
    next?.release();
    second?.release();
  });

  it("another address is not held back by places in progress", () => {
    const f = fixture();
    for (let count = 0; count < 5; count += 1) f.attempts.begin("a");
    expect(admitted(f.attempts, "b")).toBe(true);
  });

  it("a failure gives its place back and counts once, however often it is called", () => {
    const f = fixture();
    const place = f.attempts.begin("a");
    place?.failed();
    place?.failed();
    place?.release();
    for (let count = 0; count < 3; count += 1) fail(f.attempts, "a");
    /* 1 + 3 = 4 failures and no place in progress: the 5th is let in. */
    expect(admitted(f.attempts, "a")).toBe(true);
  });

  it("a place given back without a failure records nothing, and a failure after that is ignored", () => {
    const f = fixture();
    for (let count = 0; count < 4; count += 1) {
      const place = f.attempts.begin("a");
      place?.release();
      place?.failed();
    }
    for (let count = 0; count < 4; count += 1) fail(f.attempts, "a");
    expect(admitted(f.attempts, "a")).toBe(true);
  });

  it("giving a place back twice frees one place, not two", () => {
    const f = fixture();
    const places = Array.from({ length: 5 }, () => f.attempts.begin("a"));
    places[0]?.release();
    places[0]?.release();
    expect(f.attempts.begin("a")).not.toBeNull();
    expect(f.attempts.begin("a")).toBeNull();
  });

  it("a right password clears nothing: 4 failures stay after any number of sign-ins that gave their place back", () => {
    const f = fixture();
    for (let count = 0; count < 4; count += 1) fail(f.attempts, "a");
    for (let count = 0; count < 10; count += 1) {
      const place = f.attempts.begin("a");
      expect(place).not.toBeNull();
      place?.release();
    }
    fail(f.attempts, "a");
    expect(admitted(f.attempts, "a")).toBe(false);
  });
});

describe("the ban: the 100th failure within 24 hours (#2173)", () => {
  it("99 failures do not ban; the 100th bans for exactly 24 hours", () => {
    const f = fixture();
    for (let count = 0; count < 99; count += 1) {
      fail(f.attempts, "a");
      f.advance(10 * MINUTE);
    }
    expect(f.attempts.bannedCount).toBe(0);
    expect(admitted(f.attempts, "a")).toBe(true);

    fail(f.attempts, "a");
    const banStart = f.now();
    expect(f.attempts.bannedCount).toBe(1);
    expect(admitted(f.attempts, "a")).toBe(false);

    f.at(banStart + DAY - 1);
    expect(admitted(f.attempts, "a")).toBe(false);
    f.at(banStart + DAY + 1);
    expect(admitted(f.attempts, "a")).toBe(true);
    expect(f.attempts.bannedCount).toBe(0);
  });

  it("a ban is refused at once, with nothing counting towards the 5 places", () => {
    const f = fixture();
    ban(f, "a");
    for (let count = 0; count < 10; count += 1) expect(f.attempts.begin("a")).toBeNull();
  });

  it("failures made during the ban do not extend it: a place taken before it began and failed during it", () => {
    const f = fixture();
    for (let count = 0; count < 99; count += 1) {
      fail(f.attempts, "a");
      f.advance(10 * MINUTE);
    }
    const early = f.attempts.begin("a");
    expect(early).not.toBeNull();
    fail(f.attempts, "a");
    const banStart = f.now();
    expect(f.attempts.bannedCount).toBe(1);

    f.at(banStart + 12 * HOUR);
    early?.failed();
    f.at(banStart + DAY + 1);
    expect(admitted(f.attempts, "a")).toBe(true);
    expect(f.attempts.bannedCount).toBe(0);
  });

  it("failures older than 24 hours do not count towards the 100", () => {
    const f = fixture();
    for (let count = 0; count < 50; count += 1) {
      fail(f.attempts, "a");
      f.advance(10 * MINUTE);
    }
    f.advance(DAY);
    for (let count = 0; count < 50; count += 1) {
      fail(f.attempts, "a");
      f.advance(10 * MINUTE);
    }
    expect(f.attempts.bannedCount).toBe(0);
    expect(admitted(f.attempts, "a")).toBe(true);
  });

  it("counts live bans over every address", () => {
    const f = fixture();
    ban(f, "a");
    f.advance(10 * MINUTE);
    ban(f, "b");
    expect(f.attempts.bannedCount).toBe(2);
    expect(admitted(f.attempts, "c")).toBe(true);
  });
});

describe("addresses that cannot be told apart are never stored (#2173)", () => {
  it("a null key always gets a place, and nothing is stored for it", () => {
    const f = fixture();
    for (let count = 0; count < 200; count += 1) {
      const place = f.attempts.begin(null);
      expect(place).not.toBeNull();
      place?.failed();
    }
    expect(f.attempts.size).toBe(0);
    expect(f.attempts.bannedCount).toBe(0);
  });

  it("places for a null key are not limited at 5", () => {
    const f = fixture();
    const places = Array.from({ length: 30 }, () => f.attempts.begin(null));
    expect(places.every((place) => place !== null)).toBe(true);
  });
});

describe("the store is bounded, and drops the least live first (#2173)", () => {
  const LIMIT = 4096;

  it("holds one entry per key and no more than 4096 keys, and a banned key stays banned", () => {
    const f = fixture();
    ban(f, "banned");
    for (let count = 0; count < LIMIT + 5; count += 1) {
      f.advance(SECOND);
      fail(f.attempts, `key-${count}`);
    }
    expect(f.attempts.size).toBe(LIMIT);
    expect(f.attempts.begin("banned")).toBeNull();
    expect(f.attempts.bannedCount).toBe(1);
  });

  it("when full, the least recently active counts go first", () => {
    const f = fixture();
    /* Two braked keys, the older active one first, then filler to the limit. */
    for (let count = 0; count < 5; count += 1) fail(f.attempts, "oldest");
    f.advance(SECOND);
    for (let count = 0; count < 5; count += 1) fail(f.attempts, "newer");
    for (let count = 0; count < LIMIT - 2; count += 1) {
      f.advance(1);
      fail(f.attempts, `filler-${count}`);
    }
    expect(f.attempts.size).toBe(LIMIT);

    f.advance(1);
    fail(f.attempts, "one-more");
    expect(f.attempts.size).toBe(LIMIT);
    expect(f.attempts.begin("newer")).toBeNull();
    expect(admitted(f.attempts, "oldest")).toBe(true);
  });

  it("an entry with an attempt in progress survives when the store is full", () => {
    const f = fixture();
    const open = [f.attempts.begin("busy"), f.attempts.begin("busy")];
    for (let count = 0; count < 3; count += 1) fail(f.attempts, "busy");
    for (let count = 0; count < LIMIT + 5; count += 1) {
      f.advance(1);
      fail(f.attempts, `key-${count}`);
    }
    expect(f.attempts.size).toBe(LIMIT);
    /* 3 failures and 2 places in progress still stand: the next is refused. */
    expect(f.attempts.begin("busy")).toBeNull();
    open.forEach((place) => place?.release());
  });

  it("times older than 24 hours are dropped when the key is touched again", () => {
    const f = fixture();
    for (let count = 0; count < 4; count += 1) fail(f.attempts, "a");
    f.advance(DAY + MINUTE);
    for (let count = 0; count < 4; count += 1) fail(f.attempts, "a");
    expect(admitted(f.attempts, "a")).toBe(true);
  });
});

describe("when every key is banned, or every key has an attempt in progress (#2173)", () => {
  const LIMIT = 4096;

  it("4096 banned keys and one more failing key: size stays 4096 and the ban that was ending soonest is gone", () => {
    const f = fixture();
    const keys = Array.from({ length: LIMIT }, (_, index) => `banned-${index}`);
    /* One failure each per round, rounds ten minutes apart: key 0 is banned first, so its ban ends first. */
    for (let round = 0; round < 100; round += 1) {
      for (const key of keys) {
        f.advance(1);
        fail(f.attempts, key);
      }
      if (round < 99) f.advance(10 * MINUTE);
    }
    expect(f.attempts.size).toBe(LIMIT);
    expect(f.attempts.bannedCount).toBe(LIMIT);

    f.advance(1);
    fail(f.attempts, "one-more");
    expect(f.attempts.size).toBe(LIMIT);
    expect(f.attempts.begin("banned-1")).toBeNull();
    expect(admitted(f.attempts, "banned-0")).toBe(true);
    /* 409,600 failures: 5 s on a quiet machine, over 15 s on a busy runner. */
  }, 60_000);

  it("4096 keys all with an attempt in progress: an attempt from a new key goes ahead, and nothing is stored for it", () => {
    const f = fixture();
    const held = Array.from({ length: LIMIT }, (_, index) => f.attempts.begin(`busy-${index}`));
    expect(held.every((place) => place !== null)).toBe(true);
    expect(f.attempts.size).toBe(LIMIT);

    const extra = f.attempts.begin("new-key");
    expect(extra).not.toBeNull();
    extra?.failed();
    expect(f.attempts.size).toBe(LIMIT);
    held.forEach((place) => place?.release());
  });
});

describe("what is forgotten with no key touched again: sweep() (#2173)", () => {
  it("a key with one failure is still held at 23 hours and gone after a sweep at 24 hours and 1 second", () => {
    const f = fixture();
    fail(f.attempts, "a");
    f.at(23 * HOUR);
    f.attempts.sweep();
    expect(f.attempts.size).toBe(1);
    f.at(DAY + SECOND);
    f.attempts.sweep();
    expect(f.attempts.size).toBe(0);
  });

  it("a banned key is held one second before its ban ends and gone after a sweep one second past it", () => {
    const f = fixture();
    ban(f, "a");
    const banEnd = f.now() + DAY;
    f.at(banEnd - SECOND);
    f.attempts.sweep();
    expect(f.attempts.size).toBe(1);
    expect(f.attempts.bannedCount).toBe(1);
    f.at(banEnd + SECOND);
    f.attempts.sweep();
    expect(f.attempts.size).toBe(0);
    expect(f.attempts.bannedCount).toBe(0);
  });

  it("a sweep keeps what is still live: a key that failed an hour ago and one with an attempt in progress", () => {
    const f = fixture();
    fail(f.attempts, "recent");
    const open = f.attempts.begin("open");
    f.advance(HOUR);
    f.attempts.sweep();
    expect(f.attempts.size).toBe(2);
    open?.release();
  });
});

describe("what the store reports: onEvent (#2173)", () => {
  const LIMIT = 4096;

  it("ban_started comes exactly once, at the 100th failure, and carries nothing else", () => {
    const f = fixture();
    for (let count = 0; count < 99; count += 1) {
      fail(f.attempts, "a");
      f.advance(10 * MINUTE);
    }
    expect(f.events).toEqual([]);
    fail(f.attempts, "a");
    expect(f.events).toEqual([["ban_started"]]);
    f.advance(HOUR);
    admitted(f.attempts, "a");
    expect(f.events).toEqual([["ban_started"]]);
  });

  it("entry_evicted comes when a key with a live count is pushed out for room, and carries nothing else", () => {
    const f = fixture();
    for (let count = 0; count < LIMIT; count += 1) {
      f.advance(1);
      fail(f.attempts, `key-${count}`);
    }
    expect(f.events).toEqual([]);
    f.advance(1);
    fail(f.attempts, "one-more");
    expect(f.events).toEqual([["entry_evicted"]]);
  });

  it("entry_evicted does not come when only an expired entry is cleared for room", () => {
    const f = fixture();
    for (let count = 0; count < LIMIT; count += 1) {
      f.advance(1);
      fail(f.attempts, `key-${count}`);
    }
    f.advance(DAY + MINUTE);
    fail(f.attempts, "one-more");
    expect(f.events).toEqual([]);
    expect(f.attempts.size).toBeLessThanOrEqual(LIMIT);
  });
});
