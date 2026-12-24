# Administration, round 1 (#2131, a simpler and clearer administration screen)

Date: 2026-12-21. Branch `design/2131-administration`.

## The problem

The owner: "honestly, the settings and admin screens look very cluttered overall, we should ideally rework them to be simpler, more user friendly. Clearer", then "To be fair, settings is actually OK. It's administration that's cluttered."

Today people, one-off settings and "is it working?" checks all sit at equal weight, as nine cards with nearly every action showing. The invite form is always open, and every person carries up to five actions and a red button.

## Shared decisions (every direction)

- Five groups instead of nine cards: People, Systems, Mail, Documents (jobs, largest document, exports kept) and This Orbit (services, public contact, version). The one page direction shows the same content as a status strip, two lists and "Set once".
- One line under the title says whether everything is working. Problems come first, in one block, each with one button.
- A person's row is name, address and, only when it says something, one word: admin, disabled, hasn't joined yet. "User" is no longer said on every row.
- A person's actions show once they are opened, each with a line saying what it does. "Disable" is quiet until pressed, then asks once more and says what happens.
- The invite and new system forms open from their buttons.
- Mail keeps Mailbox then Sending, and "test this mailbox" and "test outgoing mail" (owner decisions 46 and 50). Rare actions and the connection details are folded away, not removed.
- Restore and delete now stay on the deleted system's own row, with the typed name (owner decision 19).
- Past eight people, a search box appears. It also finds people by system.
- Reading text is the body face at 12.5px and up; the code face is kept for buttons.
- Everything on today's screen has a place. Wording changed for clarity: "address generation" is "address round", "rotate every address" is "change every system's address", "run setup probe" is "run the setup check".

## Not drawn yet, for the round that follows the choice

- Key rotation in progress, locked or damaged encrypted details, and "not shown, try again" lines: these go in the problems block.
- Removing links to a switched-off sign-in provider: goes at the foot of People, only when there is something to remove.
- Mailbox and sending setup forms, already ratified in `mail-setup/round-1`; mail not set up yet.
- The other theme packs. The backdrop here is a still photograph of the running one; the built screen keeps the moving one.

## Data story

Ned Harlow's instance; every name and host is invented. Five people and five systems, or 24 and nine. In "something wrong", the mail server refused the password at 09:40, the virus scanner missed one document, no recovery bundle is saved and one system is awaiting deletion.

## Directions

- AB, one list that opens in place: `ab-opens-in-place.html`
- AC, a side list: `ac-side-list.html` (recommended: nothing moves when something opens, it copes with a long list of people, and the phone works the same way)
- AD, one page and a side panel: `ad-one-page-and-a-panel.html`

Scenes, by `#name`: rest, person, disable, invite, many, trouble, mail, documents, systems, mailall, orbit. `?shot` hides the scene bar.

## Build and capture

`python3 build.py <web/node_modules>` makes the pages from `shared.css`, `shared.js` and `ab.html`, `ac.html`, `ad.html`. `node capture.mjs <web/package.json>` writes 66 shots, desk 1600x1000 and phone 390x844. Fixed after looking at them: grey action titles, the side list lying on the backdrop's lines, curved divider ends, a clipped line on the deleted system, and cramped setting rows on the phone.

## Owner verdicts

2026-12-21, asked which layout to take forward (106a side list, 106b one list that opens in place, 106c one page and a side panel): "106a".

- **AC, a side list: accepted.** Round 2 carries `ac.html`, `shared.css` and `shared.js` forward as they are and adds the parts not drawn yet.
- AB, one list that opens in place: dropped. Nothing left to carry.
- AD, one page and a side panel: dropped. Nothing left to carry.
