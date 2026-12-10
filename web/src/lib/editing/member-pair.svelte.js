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

/** The signed-in member's id, or null when it cannot be told. @returns {Promise<string | null>} */
const memberOf = () => readSession().then((session) => session?.user?.id ?? null).catch(() => null);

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
      if (this.state === "ready") {
        const held = this.#member;
        memberOf().then((who) => { if (who !== held && who !== null && held !== null) this.load(); });
      }
    });
  }

  /** Asks again; the latest ask is the one whose answer counts. */
  async load() {
    const ask = ++this.#asked;
    this.#inflight = true;
    /* a good pair stays in use while it is read again; none, and the card waits */
    if (this.state !== "ready") this.state = "loading";
    const who = await memberOf();
    if (ask !== this.#asked) return;
    if (this.#member !== null && who !== null && who !== this.#member) {
      this.days = [];
      this.state = "loading";
    }
    if (who !== null) this.#member = who;
    try {
      const reminders = await readReminders({ within: WITHIN_MS });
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
