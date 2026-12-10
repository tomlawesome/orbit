/**
 * THE VIEWING MEMBER'S TWO SETTINGS WARNINGS, for the drawer's reminders row
 * (#2084; design/v19/reminders-row/round-1/x-settings-days-lit.html): what a
 * blank item sends them, read from /api/settings/reminders (workspace.js
 * readReminders). One instance is shared by every drawer a screen holds (the
 * desk page and the phone's drawers beside it; drawer-acts.svelte.js hands it
 * down by context), so they read Settings once between them.
 *
 * It belongs to the signed-in member: the days are kept with the member's id
 * (readSession), and a different member never sees the previous one's. A
 * re-read (after a minute, as an edit begins, or `try again`) keeps a good pair
 * in use while it is on its way, and a failed re-read keeps it: `failed`
 * means no good pair has been read at all (points 13-16 of the spec).
 */
import { untrack } from "svelte";
import { readReminders, readSession } from "$lib/data/workspace.js";
import { settingsPairOf } from "./item-draft.js";

/** A read that outlasts this is a failed one (readReminders' own `within`). */
const WITHIN_MS = 3000;
/** A good pair this old is read again the next time an edit begins. */
const STALE_MS = 60_000;

/**
 * The signed-in member's id (null when the session names none); a lookup that
 * fails refuses. `refresh` asks the server again, as a lookup that hung or
 * failed left nothing worth reusing.
 * @param {boolean} [refresh]
 * @returns {Promise<string | null>}
 */
const memberOf = (refresh = false) => readSession({ refresh }).then((session) => session?.user?.id ?? null);

/** Waits for `work` for at most `ms`, refusing when it is late. @template T @param {Promise<T>} work @param {number} ms @returns {Promise<T>} */
function within(work, ms) {
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  const late = new Promise((_, refuse) => { timer = setTimeout(() => refuse(new Error("the Settings read was late")), ms); });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

export class MemberPair {
  /** @type {"idle" | "loading" | "ready" | "failed"} */
  state = $state("idle");
  /** The pair as days, furthest first, a 0 meaning "on the day"; empty until read. @type {number[]} */
  days = $state([]);
  #asked = 0;
  /** A read is on its way. */
  #inflight = false;
  /** When the last good read landed. */
  #at = 0;
  /** The member the days belong to. @type {string | null} */
  #member = null;
  /** The last session lookup hung or failed: the next one asks the server afresh. */
  #sessionLost = false;

  /**
   * Reads the pair if it has not been read lately, or is another member's.
   * Every view of any drawer asks, so the one read is shared; a failed read
   * stays failed until `load` (try again).
   */
  ensure() {
    /* untracked: the effect that asks must hang on nothing the answer changes */
    untrack(() => {
      if (this.#inflight) return;
      if (this.state === "idle") { this.load(); return; }
      if (this.state === "ready" && Date.now() - this.#at > STALE_MS) { this.load(); return; }
    });
  }

  /**
   * As an edit begins, asks the server who is signed in (inside the same
   * limit) and checks the held pair is that member's: a different member
   * reads afresh; a lookup that hangs or fails leaves the pair unvouched
   * for, so it ends `failed` with a try again, never a stale `loading`.
   */
  async verify() {
    const ask = this.#asked;
    if (this.#inflight || this.state !== "ready") return;
    const held = this.#member;
    /** @type {string | null} */
    let who;
    try {
      who = await within(memberOf(true), WITHIN_MS);
    } catch {
      if (ask === this.#asked && this.state === "ready") { this.#sessionLost = true; this.days = []; this.state = "failed"; }
      return;
    }
    if (ask !== this.#asked) return;
    if (held !== null && who !== null && who !== held) this.load();
  }

  /** Asks again; the latest ask is the one whose answer counts. */
  async load() {
    const ask = ++this.#asked;
    this.#inflight = true;
    /* a good pair stays in use while it is read again; none, and the card waits */
    if (this.state !== "ready") this.state = "loading";
    const started = Date.now();
    try {
      /* the one limit covers the whole read: who the member is, then Settings */
      let who;
      try {
        who = await within(memberOf(this.#sessionLost), WITHIN_MS);
        this.#sessionLost = false;
      } catch (error) {
        this.#sessionLost = true;
        throw error;
      }
      if (ask !== this.#asked) return;
      if (this.#member !== null && who !== null && who !== this.#member) {
        this.days = [];
        this.state = "loading";
      }
      if (who !== null) this.#member = who;
      const reminders = await readReminders({ within: Math.max(1, WITHIN_MS - (Date.now() - started)) });
      if (ask !== this.#asked) return;
      this.days = settingsPairOf(reminders);
      this.state = "ready";
      this.#at = Date.now();
    } catch {
      if (ask !== this.#asked) return;
      if (this.state !== "ready") { this.days = []; this.state = "failed"; }
    } finally {
      if (ask === this.#asked) this.#inflight = false;
    }
  }

  /** The Settings days the chooser can light: 1 and up. */
  get lit() {
    return this.days.filter((day) => day >= 1);
  }

  /** What a blank row says, with the pair when it is known. @returns {number[] | null} */
  get known() {
    return this.state === "ready" ? this.days : null;
  }
}
