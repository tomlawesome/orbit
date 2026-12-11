# Inbox layout on a desk — round 2 (#2086)

Date: 2026-12-09. Issue: #2086 (desktop Inbox layout leaves the page empty
and splits its parts).

> **Verdict:** none yet. See "Owner verdicts" below.

## The problem

With nothing waiting, the desk Inbox draws the Filed list top left and the
"dish is listening" note with the relay card centred under it, 60px lower
and a third of the screen away (owner, 2026-12-08: "layout here sucks?").
A lane with nothing in it stays as a hole, and at 1280 the middle lane is
too narrow for a review card's readings.

Round 1 offered three lanes with the empty queue seated in them (W) and two
seats side by side (X). The owner's verdict (2026-12-09): both "equally
appalling". The direction given (owner answer 68a): **one column**. What is
waiting first (For your review, Still reading, Failed to process); then the
relay section (the "dish is listening" note and the relay address card);
then Filed below it.

## Shared by both directions

- **One column, 760 wide, centred, at 1280 and at 1600.** It is a reading
  column, so it does not grow with the screen: a wider screen gives it more
  sky. At 760 a review card's readings and its attachment line each sit on
  one line. The page heading stands on the column's left edge.
- **Order:** For your review, Still reading, Failed to process, the
  burn-up line, then Filed. A section with nothing in it is not drawn,
  except Filed.
- **Spacing:** 36px between sections. Filed is the done pile, so it stands
  off from what is waiting: 44px, one hairline, 36px.
- **Headings** are the page's own, unchanged. With nothing waiting, "For
  your review" stays as the standing heading and the note's words answer
  it: "the dish is listening — nothing waiting".
- **Nothing waiting:** the note's two lines sit on the column's left edge
  and lead into the relay card, which runs the column's width. No outline
  is drawn round the pair (round 1's dashed box is gone).
- **The dish shows once.** As shipped the quiet note draws it above its
  words and again in the relay card; the column keeps the card's.
- **Filed is always drawn.** With nothing filed it is one dashed slot the
  size of a filed row, holding the page's own words for that case, on one
  line. With items, its closing note is one line too.
- A held review's `Add to orbit` is shaded as batch-a shades it (#2088).
  This branch's `inbox.css` does not carry that rule yet, so it is copied
  into `kit-src/round.css` as it is.
- Nothing inside a card, a row or the relay card is redrawn.
- Under 1080 wide the shipped page is already one column; under 840 the
  pocket inbox draws. Neither is touched.

## The ratified base, carried in unchanged

Owner decisions this round stands on (`design/owner-decisions.md`):

- "**Relay lives in one place, wears two hats elsewhere** … the inbox shows
  its relay bar ONLY when the queue is empty (the address is the call to
  action)".

Y keeps it. Z asks the owner to change it. The earlier "**The inbox is
three lanes**" is replaced on the desk by owner answer 68a (one column);
when a direction here is ratified, that entry needs amending in the same
record.

`build.mjs` copies the shipped stylesheets into `kit/` as they are
(`packs.css`, `atmosphere.css`, `inbox.css`, the pocket's `tokens.css` and
`kit.css`), and the desk markup is the page's own
(`web/src/routes/inbox/+page.svelte`). The round's own rules are in
`kit-src/round.css`: about fifteen lines for the column, the desk frame
from `PageSky.svelte` and `Chrome.svelte`, and a hand port of the phone's
scoped component styles.

## The directions

| Letter | Name | What is different |
|---|---|---|
| — | As shipped | The lanes show only when something is in them; the quiet note sits under the page, centred. |
| Y | One column | Waiting, then Filed. The relay words and card show only when nothing is waiting, at the top of the column, where the mail would be. |
| Z | One column, relay always shown | Y, and with mail waiting the relay card also shows under the heading "Your relay", between the queue and Filed. Without its "nothing waiting" words, which would be untrue. With nothing waiting it is Y exactly. |

**Recommended: Y.** With mail waiting the page has one job, and the relay
address is not part of it; in Z a busy inbox is a card longer and the
address sits between the two things the owner came for. Y also keeps the
ratified rule, so nothing needs re-deciding, and the address is one click
away on the relay's own screen.

What Z buys: the address can be copied from the Inbox at any time, and the
column has the same three parts in every state.

## The scenes

Every direction draws the same four states, at 1280 × 800 and 1600 × 1000:

| State | Waiting | Filed |
|---|---|---|
| Nothing waiting, one filed (`*-one-filed.html`) | nothing | 1 |
| Several waiting, several filed (`*-several.html`) | 2 to review, 1 being read, 2 failed | 5 |
| Nothing at all (`*-nothing.html`) | nothing | none |
| Held mail (`*-held.html`) | 2 to review, both held until the sending address is checked | 3 |

Y and Z are the same picture in the two states with nothing waiting.

The phone (390 × 844) is drawn once per state. Under 840 wide the page draws
the pocket inbox (`routes/inbox/pocket.svelte`), which this round does not
touch; its order is already waiting first, then filed.

## The data story

Unchanged from round 1: Ned Harlow's Orbit, on the fixtures' day
(13 Aug 2026). The relay address is `ned-k7f2m@in.orbit.harlow.example`.
Reviews: Home insurance renewal (Harbour Mutual) and Boiler service plan
(Northgate Heating). Filed: Car MOT, Car full service, Council tax, TV
licence, Broadband contract. All invented. No data palette is involved, so
the dataviz validator does not apply.

## Capture notes

`capture.mjs` wrote 28 shots to `shots/`: twelve scenes at two desk widths
and four phone shots. All 28 were looked at, and the index. Fixed before
hand-over:

- in Z's long pages the relay card's dish is below the fold, where its
  signal does not tick, so the shot showed a bare dot. The capture now holds
  every dish 1.4s into its signal by stylesheet. The pages are not changed.

Seen and left alone, because they are not this round's:

- a filed row at 760 wide has its two short lines on the left and nothing
  on the right. The row is not redrawn here.
- on a long failed message the words wrap under themselves to a second
  line, as shipped.
- the phone's quiet card has no dish of its own, and its Filed note for
  nothing filed is shorter than the desk's.

To rebuild: `node build.mjs`, then
`BASE=http://localhost:<port>/v19/inbox-layout/round-2 NODE_PATH=<playwright's node_modules> node capture.mjs`.

## Owner verdicts

None yet. One thing is for the owner: whether the relay card shows on the
Inbox when mail is waiting.

- (a) One column (Y): only when nothing is waiting, as ratified. Recommended.
- (b) One column, relay always shown (Z).
