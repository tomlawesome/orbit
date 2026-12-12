# Inbox layout on a desk — round 3 (#2086)

Date: 2026-12-11. Issue: #2086 (desktop Inbox layout leaves the page empty
and splits its parts).

> **Verdict:** none yet. See "Owner verdicts" below.

## What this round draws

Round 2 offered one column two ways: the relay card only when nothing is
waiting (Y), or always shown under a "Your relay" heading between the mail
and Filed (Z). The owner's verdict (2026-12-11, verbatim): "69b but in a
collapsibel heading/drawer, and the relay is always at the top". 69b was Z.

So this round draws one direction, **AA · Relay drawer on top**: the relay
is the first section of the column in every state, as a "Your relay"
heading that opens and closes a drawer holding the relay card. Then what is
waiting, then Filed. Everything else is round 2's, unchanged.

## The ratified base, carried in unchanged

From round 2 (owner answers 68a and 69b):

- One column, 760 wide, centred, at 1280 and at 1600. The page heading
  stands on the column's left edge.
- Sections 36px apart. Filed is the done pile: 44px, one hairline, 36px.
- For your review, Still reading, Failed to process and the burn-up line
  are the page's own, in that order. A waiting section with nothing in it
  is not drawn.
- Filed is always drawn. With nothing filed it is one dashed slot.
- Nothing inside a card, a row or the relay card is redrawn.
- A held review's `Add to orbit` is shaded as batch-a shades it (#2088).
- Under 1080 wide the shipped page is already one column; under 840 the
  pocket inbox draws.

The verdict replaces the rule in `design/owner-decisions.md` that "the inbox
shows its relay bar ONLY when the queue is empty", and 68a already replaced
"The inbox is three lanes" on the desk. Both entries need amending in that
record when this round is ratified.

## Decisions made in this round, with reasons

**1. The drawer follows the queue: open when nothing is waiting, closed
when mail waits.** With nothing waiting the address is the thing to act on,
which is the reason the old rule gave for showing it. With mail waiting the
mail is the job, and a closed drawer costs it one line, not a card. The
owner's click holds for that visit and is not remembered. A remembered
"closed" would leave an inbox with nothing waiting as three thin lines,
which is the empty page this issue was opened about; a remembered "open"
would push waiting mail down for good after one look.

**2. Closed, the heading's line is still useful.** It reads: `YOUR RELAY ⌄`,
the relay address with a small `copy` (clicking the address copies it, as
in the card), and on the right a green dot with `listening · last caught 4m
ago`. So the address can be read and copied without opening anything, and
the line says the relay is alive. Open, the line is the heading and chevron
alone, because the card under it says the rest; nothing is shown twice.

**3. It is built from Orbit's two existing disclosures, not a new one.**

- The handle is a `<button aria-expanded aria-controls>` inside the
  section's `h2`, as the "name your own system" drawer
  (`lib/arrival/Newcomer.svelte`, `arrival.css`) and administration's "new
  system" toggle have it. The heading keeps the page's own heading type.
- The drawer opens the way that drawer does: `grid-template-rows` 0fr to
  1fr over .3s, no measured height.
- The chevron is the maintenance screen's "earlier updates" arrow
  (`routes/maintenance`): the same 16-unit path, turning 180° over .22s
  when open, hover and focus lifting it to full ink.
- A native `<details>` (maintenance's own element) was not used: its
  summary would have to hold the copy button, and a button inside a summary
  is one control inside another.
- Closed, the drawer's content is `inert` and hidden, so the keyboard does
  not land in it. `prefers-reduced-motion` drops every transition.

**4. Nothing waiting gets a slot, not the card.** Round 2 put the "dish is
listening" words above the relay card. The card now lives in the drawer,
which can be closed, so the words moved under "For your review" as one
dashed slot, the same slot Filed uses when nothing is filed: "the dish is
listening — nothing waiting · forward a document to your relay address and
it lands here". The page then has the same three parts in every state, and
says nothing is waiting whether the drawer is open or closed.

**5. The phone is not changed.** The issue and the verdict are about the
desk. The pocket inbox already leads with its relay card when nothing is
waiting and shows the dish beside its heading when mail waits. Whether it
should gain the same drawer is a question for the owner (below).

## The scenes

Six desk scenes, each at 1280 × 800 and 1600 × 1000:

| File | What it shows |
|---|---|
| `aa-several.html` | Mail waiting (2 to review, 1 being read, 2 failed, 5 filed). Relay starts closed. |
| `aa-several-open.html` | The same, after the heading is clicked: relay open. |
| `aa-nothing.html` | Nothing waiting, nothing filed. Relay starts open. |
| `aa-nothing-closed.html` | The same, after the heading is clicked: relay closed. |
| `aa-one-filed.html` | Nothing waiting, one filed. Relay starts open. |
| `aa-held.html` | Two reviews held until the sending address is checked, 3 filed. Relay starts closed. |

The pages are live: the heading opens and closes the drawer and the address
copies. The phone (390 × 844) is drawn once per state, as round 2 drew it.

## The data story

Unchanged from rounds 1 and 2: Ned Harlow's Orbit, on the fixtures' day
(13 Aug 2026). The relay address is `ned-k7f2m@in.orbit.harlow.example`.
Reviews: Home insurance renewal (Harbour Mutual) and Boiler service plan
(Northgate Heating). Filed: Car MOT, Car full service, Council tax, TV
licence, Broadband contract. All invented. No data palette is involved, so
the dataviz validator does not apply.

## How it is made

`build.mjs` copies the shipped stylesheets into `kit/` as they are and
writes the six scenes and `index.html`. The round's own rules are in
`kit-src/round.css`: the column (round 2's), the relay drawer (about
thirty lines), the desk frame, and the hand port of the phone's styles.

## Capture notes

`capture.mjs` wrote 16 shots to `shots/`: six scenes at two desk widths and
four phone shots. All 16 were looked at, and the index. The drawer was also
clicked open and shut in a browser and its state read back. Fixed before
hand-over:

- on the closed line the address sat about 5px above the heading and the
  status; all three now share one centre line;
- the status had a double gap before "· last caught";
- the closed line's fade-in ran on first paint and one shot caught it half
  way; it now runs only after the drawer is closed by hand.

Seen and left alone, because they are not this round's: the items round 2
listed (a filed row's empty right side at 760, a long failed message
wrapping, the phone's shorter empty words).

To rebuild: `node build.mjs`, then
`BASE=http://localhost:<port>/v19/inbox-layout/round-3 NODE_PATH=<playwright's node_modules> node capture.mjs`.

## Owner verdicts

None yet. For the owner:

- Is the drawer right as drawn: closed when mail waits, open when nothing
  does, and not remembered?
- Should the phone inbox gain the same relay drawer, or stay as it is?

## Verdict

2026-12-11: **AA** ratified. Owner 69b (relay always shown, at the top, collapsible) and 73a (starts open when nothing waits, closed when mail waits; not remembered). The phone question is still open.
