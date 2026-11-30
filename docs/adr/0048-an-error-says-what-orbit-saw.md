# ADR-0048: An error says what Orbit saw

**Status:** Accepted (#1384 ruling, note 72326)
**Date:** 2026-11-27
**Relates to:** #1384 (every error accurate or honest), #1978 (the door's unreached state, row 10)

## Context

Several of Orbit's error messages named a cause Orbit had not observed. The offline page blamed the connection for any failed navigation. "could not be reached" was said after the server had answered with a status. "Admin have been notified" was said by a browser that cannot see the mail. The door said "It's not you, it's us" when nothing had answered at all. #1384 listed every reader-facing failure string and ruled on each.

## Decision

**An error names only what Orbit saw.** Every message has three parts, in this order, and drops a part only when there is nothing true to put in it:

1. **What did not happen.** The thing the reader wanted: "not saved", "not shown", "Sign-in didn't complete", "Orbit's server didn't answer".
2. **Why, only if Orbit observed it.** The code path that says the words must hold the fact. A 503 with `smtp_unavailable` may say "the mail server could not be reached", because the server tried and saw it fail. A rejected `fetch` in the browser may not say "offline", because the browser saw only that no answer came.
3. **What to try.** "try again", "reload", "choose another file". A thing to try is not a cause: "try again" is fine; "check your connection" singles out one cause as if it were known, so it is not.

What a message must never do:

- Name a party or a cause Orbit did not observe. The words that do this today: "needs a connection", "when it is back", "check the connection", "could not be reached" after the server answered with a status, "It's not you, it's us" when nothing answered, "Admin have been notified" said by a browser that cannot see the mail.
- State a guess as a fact. When the cause is unknown, say so: "Orbit doesn't know why."
- Echo server or provider text onto a signed-out screen (ADR-0023 §8, unchanged).
- Reword an engine refusal (ADR-0034 decision 4, unchanged). The engine's refusal words are the engine's; this rule governs the browser's own words and the server's own envelope messages.

Tolerated, not changed: "Orbit could not reach the list of people" and its sixteen siblings on the administration screen. "Orbit" is the one failing and no outside cause is named. New text should prefer "could not read X" over "could not reach X"; the old lines stay.

## Enforcement

`tests/unit/error-wording-1384.test.mjs` reads every `.js`, `.svelte` and `.html` file under `web/src` (not tests, fixtures or the tour) and `web/static`, with comments stripped. It fails on any of these phrases: `needs a connection`, `check the connection`, `check your connection`, `when it is back`, `could not be reached (`, `have been notified`, `has been notified`, `it's not you` (straight or curly apostrophe), `reach your relay`.

It has one allowlisted entry. `door-state.js` keeps "It's not you, it's us" for its FAILED state, which is said only when something answered (#1978).

## Consequences

- The offline page picks one of two texts at load. `navigator.onLine === false` gives "You're offline". Anything else gives "Orbit couldn't reach its server, and doesn't know why", and its "try again" asks the worker to leave the next navigation to the browser, so the browser can show its own error. The worker and the push subscription stay (audit B, W-F1).
- A browser holding the old worker shows the old offline page until the worker updates.
- The ruled amendments to ratified wording, held paper (row 6) and the door (row 10), are recorded on #1384. The owner may overrule them.
