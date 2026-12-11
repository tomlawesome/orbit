# The reminders row when editing an item — round 1 (#2084)

2026-12-08. Owner, on the edit drawer: "Is the reminders broken? It's just a
field..?" The row is a free-text value (`EditRows.svelte`): numbers typed
become days before. Blank means the item has no days of its own, so each
member gets their own two warnings from Settings (first and final, 14 and 3
days by default; `notification-worker.ts`). Nothing on screen says so, and
the Add form's day chips are not offered. This round settles how the edit
row shows and sets reminders, and what a blank row says.

Served from the design container at
`http://<the design host>:8314/v19/reminders-row/round-1/index.html`. The
scene bar on each page is sheet furniture, not design.

## Ratified base carried in, verbatim

- **The edit grammar** (belt-purpose round 8, M; owner-decisions §34): edit
  is literal; a chosen value is the value with a small chevron and the 1px
  accent line; pressed, the row is lit in the accent and the chooser card
  stands beside the drawer, or as the bottom sheet under 1200px.
- **The reminders chooser** (#1892 round 1, T, "61a T"; shipped as
  `DayChips.svelte` in `ChooserCard.svelte`): chips 1 / 3 / 7 / 14 / 30 / 60
  / 90 and the "other" field, 1 to 365; a typed day stands on the scale with
  a cross; the one line's voices (add, refusal, already chosen, the cap of
  8); the foot line with the days and the dates they land on.

## Decisions shared by both directions

- **The row is a chosen value, not typed text**: the value, the chevron, the
  same press as due date, section, importance and orbital period. It opens
  the Add form's chooser body, unchanged. Free text goes.
- **A blank row says `from Settings · 14d · 3d`** in the quiet ink (the
  importance row's "not set" ink), naming the member's own two warnings,
  furthest first. A row with its own days reads as today:
  `21d before · 7d before`.
- **The read view gets the row too.** Today a blank item shows no reminders
  row at all until it is edited; it now reads the same quiet line, so the
  row does not appear from nowhere on edit.
- **The way back to blank is a button**: `use Settings warnings`, under the
  foot, shown only when the item has days of its own. It is the calendar's
  `clear date` (#1738 W-F23) in the same place and clothes.
- **Not in this round**: an item cannot be told to send no reminders at all
  (the engine has no such state); the Add form's chooser is untouched (there
  a new entry already starts with the Settings pair lit as its own days).

## Directions

**X — Settings days shown lit** (`x-settings-days-lit.html`). On a blank
item the chooser opens with the Settings days on, edged in the accent
without the fill: on, but not yet this item's own. The line says
*from your Settings · press to change*. A press toggles from what is lit:
30 pressed gives 3, 14 and 30, filled, now the item's own. What is lit is
always what will be sent. Honest costs: one more chip state to learn; a
final warning set to "on the day" in Settings has no chip (the scale is 1
to 365), so it is named in words only and is dropped once the item has its
own days; three days wrap the phone row to two lines.

**Y — nothing lit, a line says it** (`y-nothing-lit.html`). On a blank item
no chip is lit; the line says *none chosen · Settings warnings apply* and
the foot gives the two days and their dates in the quiet ink. A press
starts from nothing: 30 pressed gives 30 alone, and the line then reads
*instead of your Settings warnings*. It is exactly what the engine stores.
Honest cost: the chips all read off while two reminders will be sent, and
adding one day silently takes the other two away unless the line is read.

**As shipped** (`as-shipped.html`) is the current row, for comparison.

Recommended: X. It matches the Add form, where the same pair starts lit.

## Scenes (both directions, desk and phone)

reading, blank · editing, blank · blank, chooser open · blank, then 30
pressed · custom days · custom days, chooser open. As shipped: blank ·
custom days.

## Data story

Belt-purpose round 8's: Harlow Home, **Car MOT — Volvo V60**, Vehicles,
Northgate MOT Centre (invented), £54.85, yearly, due Sat 29 Aug 2026; today
is Thu 13 Aug. The member's Settings pair is 14 and 3 (15 Aug and 26 Aug).
The custom days are that round's 21 and 7 (8 Aug and 22 Aug).

## For the build (noted, not drawn)

- The pair shown is the viewing member's; other members get their own. Days
  chosen on the item apply to every member, as the Add form's already do.
- A Settings day that is not a preset (say 10) stands on the scale, lit, as
  a typed day does.
- The chooser needs the member's pair passed in (the `ask`), as the Add
  form reads it (`readReminders`).

## Gates

- Dataviz palette validator: N/A, no data palette on this surface. Inks are
  after dark's tokens (packs.css).
- Screenshots: 28 (`capture.mjs`): 2 directions × 6 scenes and as shipped ×
  2, each at desk 1440×900 and phone 390×844. All looked at. Fixed from the
  first captures: the desk card changing height on the page when the
  chooser opened; the new line wrapping to two lines in the 320px card
  (reworded shorter); Y's foot repeating its own line; the phone row hidden
  behind the sheet once the sheet grew.
- Tap floor: the new `use Settings warnings` button is 44px tall; everything
  else is the shipped chooser's.
- Fonts are the app's own Inter and JetBrains Mono, served from `fonts/`.

## Owner verdicts

None yet.

## Verdict

2026-12-10: **X** (owner 58a): "everything active is ticket/shown. Otherwise people don't know they're cancelling the others." `compare.html` is the step-by-step view the owner chose from.
