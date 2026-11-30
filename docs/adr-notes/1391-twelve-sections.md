# #1391: the household section limit stays at twelve

Status: ruled 2026-11-27 (#1391). A recorded parameter, not an architecture
decision, so a note and not an ADR.

## Where twelve is enforced

One constant, `MAX_SECTIONS_PER_HOUSEHOLD` in `src/lib/domain.ts`, read by the
household workspace, replace and create/update schemas in `src/lib/workspace.ts`,
`sectionPreferenceSchema` in `src/lib/preferences.ts`, and the portable-archive
repository, both archive schemas and the "more than 12 sections" refusal
(#1316). The web does not import the engine, so `MAX_SECTIONS` in
`web/src/lib/data/household.js` is a copy; `tests/unit/section-limit.test.mjs`
pins the two equal. The desk and phone household editors read it for the
"n of 12" count and the disabled "+ add a section".

## What leans on it

- **Marks** (`web/src/lib/marks.js`): four shipped glyphs in use (a fifth,
  `calendar`, is reserved and no section wears it) plus seven asterisms is
  eleven distinct marks. Four shipped plus eight of the household's own is
  twelve, so at the cap exactly one section repeats an asterism.
- **Colours**: four sky colours, so two sections may share one at any count
  above four. The cap does not change that.
- **The home key** (`web/src/lib/SectionKey.svelte`): one `nowrap` line under
  the sky naming every visible section by colour. Twelve names at 0.72rem mono
  is the most it carries on a laptop width.
- **The Sections card**: one 44px row per section; twelve fit on the desk card
  and the phone list without a second scroll region. The entry form's chips
  scroll, so any count works there.
- **Data**: the cap has held since the first commit, so nothing needs
  migrating, and lowering it would break a household already at twelve.

## Decision

The limit stays at twelve: four shipped sections and room for eight of the
household's own. The marks and the home key's one line are sized for exactly
that, and nothing asks for more. Raising it is a sky-design change, not a
number change: the key needs a second line or a different shape, and the pen
repeats marks more than once. A design round on the home key and the marks
comes first, the number afterwards.

The alternative considered was sixteen (four shipped plus twelve of the
household's own). It needs the home key redesigned, five more asterisms or an
accepted second repeat, and the Sections card checked at sixteen rows on the
phone.
