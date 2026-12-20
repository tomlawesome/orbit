# Inbox layout on a desk — round 1 (#2086)

Date: 2026-12-08. Issue: #2086 (desktop Inbox layout leaves the page empty
and splits its parts).

> **Verdict:** none yet. See "Owner verdicts" below.

## The problem

With nothing waiting, the desk Inbox draws the Filed list top left and the
"dish is listening" note with the relay card centred under it, 60px lower
and a third of the screen away (owner, 2026-12-08: "layout here sucks?").
The cause is in the page's shape: the three lanes are one block and the
quiet note is a second block under them, so the two never share a line.

The shots of the page as shipped show two more of the same kind:

- a lane with nothing in it stays as a hole. Held mail with nothing being
  read leaves the right third of a 1600 screen blank;
- at 1280 the middle lane is 450px wide, so a review card's readings and its
  attachment line each fold onto two lines.

## Shared by both directions

- **The empty queue takes the queue's seat.** The quiet note (dish, two
  lines, relay card) is drawn where the mail to review would be, under the
  standing heading "For your review", inside the dashed outline the Inbox
  already uses for "not yet in orbit". Its words say "it lands here", and
  now it is the place.
- **Filed is always drawn**, list or not. With nothing filed it shows the
  note the page already carries for that case ("nothing filed yet —
  approve an arrival and it lands here, its documents riding with it").
- The filed line reads "from <document name>" (#2085): one name, a name and
  "+ 1 more", or "forwarded email".
- Nothing inside a card, a row or the relay card is redrawn.

## The ratified base, carried in unchanged

Owner decisions this round stands on (`design/owner-decisions.md`):

- "**The inbox is three lanes** … on a large screen the inbox runs Filed →
  For your review → Failed to process as three lanes, stacking vertically on
  mobile", amended: "**Still reading lives in the right-hand lane, above
  Failed to process**".
- "**Relay lives in one place, wears two hats elsewhere** … the inbox shows
  its relay bar ONLY when the queue is empty (the address is the call to
  action)".

W keeps both. X keeps the second and changes the first: it asks the owner
to trade three lanes for two.

`build.mjs` copies the shipped stylesheets into `kit/` as they are
(`packs.css`, `atmosphere.css`, `inbox.css`, the pocket's `tokens.css` and
`kit.css`), and the desk markup is the page's own
(`web/src/routes/inbox/+page.svelte`). The round's own rules are in
`kit-src/round.css`: about ten lines for the two directions, the desk frame
from `PageSky.svelte` and `Chrome.svelte`, and a hand port of the phone's
scoped component styles.

## The directions

| Letter | Name | What is different |
|---|---|---|
| — | As shipped | The lanes show only when something is in them; the quiet note sits under the page, centred. |
| W | Three lanes, empty queue seated | Today's lanes and widths. With an empty queue, lanes two and three become one seat holding the quiet note, beside Filed. A busy inbox is exactly as shipped. |
| X | Two seats: waiting, then filed | The page is 1240 wide, centred. Left, the wide seat: For your review, Still reading, Failed to process stacked in that order, or the quiet note when all three are empty, with the burn-up line at its foot. Right, 400 wide: Filed. Under 1080 wide the seats stack, waiting first, the phone's order. |

**Recommended: X.** Each of its two seats always has something in it, so no
state leaves a hole, and the order is the order of attention: what needs you,
then what is done. It also gives a review card 750px at both desk widths, so
its readings and attachment line sit on one line each. W mends the empty
state and nothing else: the empty third with held mail and the folded cards
at 1280 stay.

What X costs: the three lanes the owner ratified, and Still reading moves
from beside the reviews to under them.

## The scenes

Every direction draws the same four states, at 1280 × 800 and 1600 × 1000:

| State | Waiting | Filed |
|---|---|---|
| Nothing waiting, one filed (`*-one-filed.html`) | nothing | 1 |
| Several waiting, several filed (`*-several.html`) | 2 to review, 1 being read, 2 failed | 5 |
| Nothing at all (`*-nothing.html`) | nothing | none |
| Held mail (`*-held.html`) | 2 to review, both held until the sending address is checked | 3 |

The phone (390 × 844) is drawn once per state. Under 840 wide the page draws
the pocket inbox (`routes/inbox/pocket.svelte`), which neither direction
touches; its order is already waiting first, then filed.

## The data story

The mail family's own: Ned Harlow's Orbit, on the fixtures' day
(13 Aug 2026). The relay address is `ned-k7f2m@in.orbit.harlow.example`.
Reviews: Home insurance renewal (Harbour Mutual) and Boiler service plan
(Northgate Heating). Filed: Car MOT, Car full service, Council tax, TV
licence, Broadband contract. All invented. No data palette is involved, so
the dataviz validator does not apply.

## Capture notes

`capture.mjs` wrote 28 shots to `shots/`: twelve scenes at two desk widths
and four phone shots. All 28 were looked at, and the index. Fixed before
hand-over:

- on the phone port, the desk sheet's margin reset had closed the gap
  between cards and pulled the "tap a message to remove it" hint to the
  edge; the kit's own margins are put back for the port.

Seen and left as shipped, because they are not this round's:

- on the desk, a held review's `Add to orbit` is disabled but drawn like a
  live button; no rule shades it. The phone's is shaded.
- the quiet note shows the dish twice, once above its words and once in the
  relay card.

To rebuild: `node build.mjs`, then
`BASE=http://localhost:<port>/v19/inbox-layout/round-1 NODE_PATH=<playwright's node_modules> node capture.mjs`.

## Owner verdicts

None yet. One thing is for the owner: which layout the desk Inbox takes.

- (a) Two seats (X): waiting first, Filed beside it. Recommended.
- (b) Three lanes kept (W): only the empty state moves.
