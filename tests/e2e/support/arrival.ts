import type { Page } from "@playwright/test";
import { SETTLE } from "./settle";

/**
 * #840: wait for the arrival at `/` to finish deciding before doing anything
 * else.
 *
 * The arrival decides asynchronously (Arrival.svelte's `decide()`): it reads
 * the session, and where that is not answer enough it reads the workspace,
 * and a reader with somewhere onward is handed to /home with
 * `location.replace`. Since #840 an administrator with no household of their
 * own lands here rather than on the returnTo they asked for, so a spec that
 * signs in and immediately seeds a household is racing that read -- the seed
 * turns the decision ONWARD while it is still in flight, and the redirect
 * that follows aborts whatever the spec navigated to in the meantime. It
 * surfaces as `net::ERR_ABORTED` on an ordinary `goto`, which names the
 * navigation rather than the redirect that cancelled it.
 *
 * Waiting for the decision to land first removes the race: either the
 * arrival has already left for /home, or it is showing the newcomer's
 * question ("where do you belong?", whose drawer holds `#gobtn` since #1263)
 * -- and from there it never navigates again without the reader.
 *
 * Sign-in that lands somewhere else entirely is left alone: a spec whose
 * account already has a household never meets the arrival, and this returns
 * as soon as that page is up.
 */
export async function settleArrival(page: Page, timeout = SETTLE, returnTo?: string) {
  /* #1233: a sign-in that asked for somewhere other than /home lands there
     instead, and that landing is as much "settled" as /home is. */
  const asked = returnTo ? new URL(returnTo, "http://orbit.invalid").pathname : null;
  await Promise.any([
    page.waitForURL(/\/home$/, { timeout }),
    ...(asked && asked !== "/home" ? [page.waitForURL((url) => url.pathname === asked, { timeout })] : []),
    page.locator("#gobtn").waitFor({ state: "visible", timeout }),
    page.getByRole("heading", { name: "where do you belong?" }).waitFor({ state: "visible", timeout }),
  ]);
}

/**
 * #1233: every class <body> ever wears, recorded from inside the page.
 *
 * The climb is a 4.6 s window of `showwarp` (web/src/lib/flight/timeline.js:
 * warp at 200 ms, land at 4800 ms), and an assertion polling from outside the
 * page can miss the whole of it: on desktop-webkit the page went quiet for
 * longer than that between two polls, and the next poll saw "bare" (pipeline
 * 2203, job 32546, v19-arrival.spec.ts:166). A MutationObserver sees every
 * state however the polls fall: its records carry each change's old class list
 * (#1962). Reading only the list as it stands when the observer runs would miss
 * a class put on and taken off in one task, as the climb's warp and land beats
 * are when a page that paints rarely lets them fall due in the same frame.
 * Install before the document that flies; read with `bodyClassSeen`.
 */
export async function witnessBodyClasses(page: Page) {
  await page.addInitScript(() => {
    const seen = new Set<string>();
    /* #1263: how many times each class was put ON, so "the climb flew once"
       is a number and not just a sighting. */
    const added = new Map<string, number>();
    const order: string[] = [];
    /* T-Q3: every pair of classes <body> wore at the same moment, as "a b" with
       the names in order, so "the question stays away while the climb flies"
       is checked on every look, not just on which class was seen first. */
    const together = new Set<string>();
    let wearing = new Set<string>();
    (window as unknown as { __orbitBodyClassOrder: string[] }).__orbitBodyClassOrder = order;
    (window as unknown as { __orbitBodyClasses: Set<string> }).__orbitBodyClasses = seen;
    (window as unknown as { __orbitBodyClassAdds: Map<string, number> }).__orbitBodyClassAdds = added;
    (window as unknown as { __orbitBodyClassTogether: Set<string> }).__orbitBodyClassTogether = together;
    /* One state <body> wore: a class list, as it stands or as a record's old value. */
    const wore = (now: Set<string>) => {
      const names = [...now].sort();
      names.forEach((first, index) => names.slice(index + 1).forEach((second) => together.add(`${first} ${second}`)));
      now.forEach((name) => {
        if (!seen.has(name)) order.push(name);
        seen.add(name);
        if (!wearing.has(name)) added.set(name, (added.get(name) ?? 0) + 1);
      });
      wearing = now;
    };
    const current = () => new Set<string>(document.body ? [...document.body.classList] : []);
    /* Each record's old value is the state just before its change, so the
       records in order, then the list as it stands, are every state since the
       last call (the first old value is the state already noted). */
    const note = (records: MutationRecord[]) => {
      for (const record of records) wore(new Set((record.oldValue ?? "").split(/\s+/).filter(Boolean)));
      wore(current());
    };
    const start = () => {
      wore(current());
      new MutationObserver(note).observe(document.body, { attributes: true, attributeFilter: ["class"], attributeOldValue: true });
    };
    if (document.body) start();
    else document.addEventListener("DOMContentLoaded", start, { once: true });
  });
}

/** Whether `witnessBodyClasses` has seen <body> wear `name` in this document. */
export async function bodyClassSeen(page: Page, name: string) {
  return page.evaluate(
    (wanted) => Boolean((window as unknown as { __orbitBodyClasses?: Set<string> }).__orbitBodyClasses?.has(wanted)),
    name,
  );
}

/** #1263: how many times `witnessBodyClasses` saw <body> put `name` on in this document. */
export async function bodyClassAdds(page: Page, name: string) {
  return page.evaluate(
    (wanted) => (window as unknown as { __orbitBodyClassAdds?: Map<string, number> }).__orbitBodyClassAdds?.get(wanted) ?? 0,
    name,
  );
}

/** #1263: every class <body> has worn in this document, in the order each was first seen. */
export async function bodyClassOrder(page: Page) {
  return page.evaluate(() => [...((window as unknown as { __orbitBodyClassOrder?: string[] }).__orbitBodyClassOrder ?? [])]);
}

/**
 * T-Q3: whether `witnessBodyClasses` ever saw <body> wear both `a` and `b` at
 * once in this document. `bodyClassOrder` says which class came first; this
 * says the two never overlapped.
 */
export async function bodyClassesTogether(page: Page, a: string, b: string) {
  return page.evaluate(
    (key) => Boolean((window as unknown as { __orbitBodyClassTogether?: Set<string> }).__orbitBodyClassTogether?.has(key)),
    [a, b].sort().join(" "),
  );
}
