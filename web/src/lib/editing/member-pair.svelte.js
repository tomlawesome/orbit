/**
 * THE VIEWING MEMBER'S TWO SETTINGS WARNINGS, for the drawer's reminders row
 * (#2084; design/v19/reminders-row/round-1/x-settings-days-lit.html): what a
 * blank item sends them, read from /api/settings/reminders (workspace.js
 * readReminders) once, shared by every drawer (and again after a minute, when
 * an edit begins, so a change in Settings is picked up), and again when the
 * member presses `try again`. Held by DrawerModes, so the read view, the row and the chooser
 * card all say the same thing.
 */
import { untrack } from "svelte";
import { readReminders } from "$lib/data/workspace.js";
import { settingsPairOf } from "./item-draft.js";

/** A read that outlasts this is a failed one (readReminders' own `within`). */
const WITHIN_MS = 3000;
/** A read this old is read again the next time a drawer opens on an item. */
const STALE_MS = 60_000;

export class MemberPair {
  /** @type {"idle" | "loading" | "ready" | "failed"} */
  state = $state("idle");
  /** The pair as days, furthest first, a 0 meaning "on the day"; empty until read. @type {number[]} */
  days = $state([]);
  #asked = 0;
  /** When the last good read landed. */
  #at = 0;

  /**
   * Reads the pair if it has not been read lately. Every view of any drawer
   * asks, so the one read is shared; a failed read stays failed until `load`
   * (try again).
   */
  ensure() {
    /* untracked: the effect that asks must hang on nothing the answer changes */
    untrack(() => {
      const stale = this.state === "ready" && Date.now() - this.#at > STALE_MS;
      if (this.state === "idle" || stale) this.load();
    });
  }

  /** Asks again; the latest ask is the one whose answer counts. */
  async load() {
    const ask = ++this.#asked;
    this.state = "loading";
    try {
      const reminders = await readReminders({ within: WITHIN_MS });
      if (ask !== this.#asked) return;
      this.days = settingsPairOf(reminders);
      this.state = "ready";
      this.#at = Date.now();
    } catch {
      if (ask !== this.#asked) return;
      this.days = [];
      this.state = "failed";
    }
  }

  /** A screen has opened: the next ask reads afresh. */
  reset() {
    this.#asked += 1;
    this.state = "idle";
    this.days = [];
    this.#at = 0;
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

/**
 * The one pair every drawer shares: the desk page mounts the phone's drawers
 * beside its own, and they must not each read Settings. A screen resets it as
 * it opens (DrawerModes).
 */
export const memberPair = new MemberPair();
