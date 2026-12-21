# Administration, round 2 (#2131, a simpler and clearer administration screen)

Date: 2026-12-21. Branch `design/2131-administration`. Round 1's accepted side list (AC, "106a"), carried forward with the parts it left out.

## Direction

- **AE, the side list, complete**: `ae-side-list.html`. `index.html` shows every new scene on one page.

## New in this round

- Problems block: key change open, key change never finished with the second key gone, encrypted details locked, damaged (the three repairs open in place), no recovery bundle (two presses hide it until the next key change), parts not read. A row with no fix inside Orbit links to the administrator guide. Amber when nothing in it is broken yet, red otherwise.
- A setup or not-read problem is left out of the block on a page that already shows it. The count under the title and the dot in the side list stay.
- A part that can't be read says so in its own place, with "try again". The mock-up shows People and Sending; every other part uses the same line. If nothing can be read, that line is the whole screen.
- Locked details: nobody's address can be changed until the key is back. Damaged address: "Set their address" is the person's first action.
- Old sign-in provider, at the foot of People, only while links remain: confirm with password, result, and one "send again" line per refused email. Only the primary admin with a password gets the button; other admins see the line without it. If sending isn't set up, removal is refused there with a link to Mail.
- A waiting person's card says when their setup link runs out.
- Mail not set up, the mailbox form and the sending form for both routes. Fields are those of `mail-setup/round-1` (owner decision 50); the ones that rarely change are folded under "More settings, already filled in".
- The notice for sending settings copied from the old file, and test results beside the test buttons.
- An invite says so when sending isn't set up.
- All five theme packs, on a plain ground outside after dark because the sky is a still photograph.

## Corrected from round 1

- Changing every system's address: the old ones keep working for a chosen number of days, 14 unless changed, 0 to 90. Round 1 said they stop at once.
- Changing someone's address: links and approvals already sent stop working. Changing your own: the next sign-in waits for an approval sent to the new address, so it is checked before saving.

## Build and capture

`python3 build.py <web/node_modules>`, then `node capture.mjs <web/package.json>`: every scene plus two scenes in the four other packs, desk 1600x1000 and phone 390x844. Data story as round 1. Scenes by `#name`, listed in `SCENES` in `shared.js`; `?shot` hides the scene bar.

Fixed after looking at the shots: a white border on the amber block, the after dark sky behind the other packs, and the same problem said twice on one page.

## Owner verdicts

2026-12-21, asked "Is this the administration screen to build?" (107a yes, build it as drawn; 107b not yet): "107a".

- **AE, the side list, complete: ratified for building**, desk and phone. Recorded as owner decision 52.
