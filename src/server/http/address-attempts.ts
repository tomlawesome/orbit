/*
 * Failed password sign-ins per address (ADR-0054 sections 4 and 5, #2173).
 * Memory only: nothing here is written down, and a restart clears it. The server
 * calls `sweep()` on a timer, so what is over is forgotten on time as well.
 */

const BRAKE_FAILURES = 5;
const BRAKE_WINDOW_MS = 5 * 60 * 1000;
const BAN_FAILURES = 100;
const BAN_WINDOW_MS = 24 * 60 * 60 * 1000;
const BAN_LENGTH_MS = 24 * 60 * 60 * 1000;
const MAX_KEYS = 4096;

/** One attempt in progress. The first call settles it; any later call does nothing. */
export interface AttemptPlace {
  /** The attempt was rejected: records a failure and gives the place back. */
  failed(): void;
  /** Anything else (a right password, a refusal by the gate, an error): gives the place back. */
  release(): void;
}

export interface AddressAttempts {
  /**
   * Takes a place for one attempt from `key`, or `null` when it must be
   * refused. A `null` key cannot be told apart from others, so it always gets a
   * place and nothing is stored for it.
   */
  begin(key: string | null): AttemptPlace | null;
  /** Forgets failures older than 24 hours, bans that have ended, and keys left with nothing. */
  sweep(): void;
  /** How many keys are held. */
  readonly size: number;
  /** How many keys are banned now. */
  readonly bannedCount: number;
}

/**
 * `ban_started`: a ban began. `entry_evicted`: a key with a live count or ban
 * was dropped to make room. Neither says which key.
 */
export type AddressAttemptsEvent = "ban_started" | "entry_evicted";

interface Entry {
  /**
   * Failures in the last 24 hours, oldest first: at most 99, because the 100th
   * becomes a ban. Empty while banned: a ban keeps only the time it ends.
   */
  failures: number[];
  inProgress: number;
  /** When the ban ends; 0 when there is none. */
  bannedUntil: number;
}

const UNCOUNTED: AttemptPlace = { failed() {}, release() {} };

/** `now` is in milliseconds and must never go back; the default is a monotonic clock. */
export function createAddressAttempts(
  options: { now?: () => number; onEvent?: (event: AddressAttemptsEvent) => void } = {},
): AddressAttempts {
  const now = options.now ?? (() => performance.now());
  const report = (event: AddressAttemptsEvent) => options.onEvent?.(event);
  /* A key is in one of the two. Both stay in order of time without sorting:
     `counts` by last failure (a new key by its arrival), so entries with nothing
     live come before the rest; `bans` by start, which is also by end. */
  const counts = new Map<string, Entry>();
  const bans = new Map<string, Entry>();

  /** Lifts the bans that have ended. Each ban is lifted once, so this costs nothing over time. */
  function liftEndedBans(time: number): void {
    for (const [key, entry] of bans) {
      if (entry.bannedUntil > time) return;
      bans.delete(key);
      entry.bannedUntil = 0;
      if (entry.inProgress > 0) counts.set(key, entry);
    }
  }

  function dropOldFailures(entry: Entry, time: number): void {
    const live = entry.failures.findIndex((at) => time - at <= BAN_WINDOW_MS);
    entry.failures.splice(0, live === -1 ? entry.failures.length : live);
  }

  /** Drops the first entry with no attempt in progress; false when there is none. */
  function dropFirstIdle(entries: Map<string, Entry>, time: number): boolean {
    for (const [key, entry] of entries) {
      if (entry.inProgress > 0) continue;
      entries.delete(key);
      dropOldFailures(entry, time);
      if (entry.bannedUntil > 0 || entry.failures.length > 0) report("entry_evicted");
      return true;
    }
    return false;
  }

  /**
   * Makes room for one key: entries with nothing live, then the least recently
   * active counts, then the ban that ends soonest; never one with an attempt in
   * progress. The two walks pass over attempts in progress alone, so they take
   * at most 4096 steps together, and one step when nothing is in progress.
   */
  function makeRoom(time: number): boolean {
    return counts.size + bans.size < MAX_KEYS || dropFirstIdle(counts, time) || dropFirstIdle(bans, time);
  }

  function settle(key: string, entry: Entry, rejected: boolean): void {
    const time = now();
    liftEndedBans(time);
    entry.inProgress -= 1;
    if (entry.bannedUntil > 0) return;
    dropOldFailures(entry, time);
    if (rejected) {
      counts.delete(key);
      if (entry.failures.length + 1 >= BAN_FAILURES) {
        entry.failures = [];
        entry.bannedUntil = time + BAN_LENGTH_MS;
        bans.set(key, entry);
        report("ban_started");
      } else {
        entry.failures.push(time);
        counts.set(key, entry);
      }
    } else if (entry.failures.length === 0 && entry.inProgress === 0) {
      counts.delete(key);
    }
  }

  return {
    begin(key) {
      if (key === null) return UNCOUNTED;
      const time = now();
      liftEndedBans(time);
      if (bans.has(key)) return null;

      let entry = counts.get(key);
      if (entry) {
        dropOldFailures(entry, time);
        const braking = entry.failures.filter((at) => time - at <= BRAKE_WINDOW_MS).length;
        if (braking + entry.inProgress >= BRAKE_FAILURES) return null;
      } else {
        /* Every key held has an attempt in progress. The attempt goes ahead
           uncounted: nobody is refused because of somebody else, and the
           password gate still bounds the work. */
        if (!makeRoom(time)) return UNCOUNTED;
        entry = { failures: [], inProgress: 0, bannedUntil: 0 };
        counts.set(key, entry);
      }

      const held = entry;
      held.inProgress += 1;
      let settled = false;
      const settleOnce = (rejected: boolean) => {
        if (settled) return;
        settled = true;
        settle(key, held, rejected);
      };
      return { failed: () => settleOnce(true), release: () => settleOnce(false) };
    },
    sweep() {
      const time = now();
      liftEndedBans(time);
      for (const [key, entry] of counts) {
        dropOldFailures(entry, time);
        if (entry.failures.length === 0 && entry.inProgress === 0) counts.delete(key);
      }
    },
    get size() {
      return counts.size + bans.size;
    },
    get bannedCount() {
      liftEndedBans(now());
      return bans.size;
    },
  };
}
