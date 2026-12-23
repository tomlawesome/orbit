# Owner design decisions — the v19 record

Distilled from the full design conversation of 11–14 August 2026 (747 turns,
both sides). **Supersessions are resolved**: where a decision was later
overturned, only the final position is stated as current, with the earlier one
shown as history so it is not accidentally reinstated.

## How to read this

The design ran 19 iterations. **Where something was judged good, it stopped
being discussed** — so the late-version conversation alone does not describe
what v19 is. A ruling made at v7 and never revisited still binds. That is what
this file exists to hold.

Three sources sit above it, and win on conflict:
`design/v19/home.html` and `design/family/*.html` (the ratified screens),
`design/polish-register.md` (POL/CON units and their status), and
`design/mockups-brand-decision.html` (the ratified mark).

**Owner's binding statement on fidelity (14 Aug):**

> "The new UI must look exactly, almost pixel for pixel like the new mock up.
> It was pored over at great length. Spacing, colours, every single tiny aspect
> of the design was pored over until it was approved. It took us NINETEEN
> iterations to get to that mock up. It is the very identity of the new
> product. We should not shoe horn old elements of the old UI just to satisfy
> them. If things are missing along the way you should stop and ask me
> specifically what I want to do, but the answer is for now mostly going to be;
> implement the approved design, raise the missing functionality in an issue
> against the new front end and we will work through it when appropriate."

---

## 1. The identity

**The year is the orbit.** One ring, twelve months, the household's obligations
as bodies approaching perihelion. The same drawing is the mark, the dashboard
hero, and the explanation of the product.

**The gravity well is the instrument** (the owner's own concept, v4):

- **angle** = the calendar month
- **radius** = time remaining — nearer to due sits closer in
- **size** = typical cost
- a dashed **perihelion threshold**; inside it is overdue
- so every item traces a slow inward spiral over the year, and **closer means
  more danger**

**Star-chart is the primary identity**: deep navy void, fine graticule
linework, gold accents, layered drifting starfield, the household as a sun.

> History: star-chart was first built as bright aged paper and rejected — "quite
> bright for something named 'star chart'". The paper treatment survives
> renamed **Atlas**.

**Mission vocabulary**: `T−16d` / `T+16d` countdowns, "orbital period · 1 year".

## 2. The mark (CON-19, ratified — do not re-open)

**Exactly three flat geometric shapes: the ring, the planet riding it, and a
plain filled circle at the centre (the household).** No gradients, no glow, no
3D, no decoration of any kind, at any size, in any medium. Colour comes only
from the theme tokens. **The word always sets plain, beside or under the
glyph** — never with the ring through it, and nothing inside the ring.

The only motion permitted anywhere in the identity: **the planet drifts slowly
around the ring, once per 40s, on live surfaces.**

Ratified geometry (200-unit viewBox): ring `cx100 cy100 r72` stroke-width 7;
centre `r7` filled `--sun`; planet `cx163 cy63.5 r16` filled `--accent`; drift
`spinback 40s linear infinite` about `100px 100px`.

> History, in order: the three-arc mark retired; all wordmark decoration
> rejected across three passes ("the brand parts I don't like are the word mark
> words"); ring + planet only; then "we do need something in the middle but
> it's just a simple filled circle"; then "I said no 3D effects. Just flat
> geometric shapes." The mark was found in the product, not invented for it —
> it is the gravity-well dial reduced to a glyph.

**Strapline:** none on the sign-in — *"the hero is the name."* CON-11 records
*"your year, in orbit"* for surfaces that want words (README, launcher splash).

**Addendum, 2026-10-01 (owner, on #1177, the README art):** outside the app's
own themed screens the mark is drawn at its **standard proportion** — ring,
planet, centre dot, the word plain beside or under — never the sign-in's thin
cut; and the planet is **always gold `#d8b45a`**, whatever ground it sits on
(it stays gold on After Dark's river). Owner verbatim: *"The simple ring and
planet is orbit's brand identity, and for something like this, it's always
the gold colour. Changing the colour would only be appropriate in certain
places and situations."* Theme tokens recolour the mark only inside the app's
themed screens. The README tagline is CON-11's *"your year, in orbit"* (owner,
same day).

## 3. The home screen

### The hero

- The splash is **just the star chart**. No header, no top bar, no left column.
- The search field sits **midway between the bottom of the screen and the
  dial**, placeholder **`explore your world`**, and doubles as the POL-9
  command palette (⌘K focuses it; matches items *and* actions).
- **No count anywhere on the sky.** "N need your attention" was rejected three
  times — as a band, as an arc annotation on the threshold, and inside the
  dial ("it clutters and adds no value at all"). The ambient forms instead
  (CON-4): the **tab title** and the **PWA app badge**.
- The summary, where it appears at all, is a **full-width row beneath the
  chart** — never an area on the left.
- **"Everything in your orbit" was cut** as clutter.
- The starfield **drifts constantly** in the real product, not just the mockup:
  perceptible within **3–5 seconds without staring**, parallax by depth,
  seamless tiled wrap, no snap or reversal (POL-11).

### The bodies

- **Everything is circular** — "all be circular to represent planets". The type
  language (CON-3): **● service · ◉ concentric renewal · ◐ terminator
  inspection · ○ hollow suggestion**. Below ~5px radius the character degrades
  to a plain dot and the callout carries the type in words.
- **Planet materials** (POL-14): ruby, jade, amber and sky radial bodies with a
  lit limb toward the sun — "richness not flat colour". **Chart only** —
  manifest dots and key swatches stay flat tokens so the colour language stays
  honest.
- **Belts mean attached documents** (CON-1) and are **passive badges** — not
  click targets.
- **Hovering** a body shows a glass-backed chart callout at 13.5px, quadrant-
  aware so the leader line never crosses the cluster, with bidirectional
  highlight between dial and manifest.

> History: diamonds and triangles were tried and rejected. Belts were briefly
> clickable; that was withdrawn because threading a 1.3px ellipse with a cursor
> is fiddly.

### Click grammar (CON-5)

**Exactly one clickable thing per body — the planet.** Click = approach (fly to
the manifest entry; for an asset centre, zoom into its sub-system). Everything
else lives in the hover callout, including the documents chip. **Touch:** first
tap summons the callout, second tap approaches.

### The manifest

Grouped, not a flat chronology: **"Needs attention" / "Suggested from your
documents" / "Later this year"**, ordered by date within each group. Each row is
a colour dot, a bold title, one quiet line (`Home · orbital period 1 year ·
~£150`) and a T-minus with the date. **Costs are printed** so size is never
geometry-alone.

### Chrome — the four edges

- **Left edge**: a single vertical word, always present. Green **`status`** when
  healthy, orange **`degraded`**, red **`offline`** (front end serving, back end
  worse than degraded). `degraded` must be **clearly orange** — gold read as
  normal.
- **Right edge**: **`key`**, in a theme-appropriate white, opening the key as a
  list (shapes, colours, belts, physics).
- **Top centre**: the **north star** (CON-12) — one slightly brighter star with
  a four-point glint; click opens a full-width top drawer for creation. The star
  is the drawer's handle and rides the slide. It gained a **scrim** (the sky
  dims beneath) and an explicit **close** chip, because when open it was hard to
  find the way back up.
- **Top right**: the account orb — identity, menu, theme swatches, sign out.

**Drawer rules:** the edge word **rides its drawer**, staying attached as it
slides; clicking pulls it out and pushes it home. **All drawers animate back to
their closed positions on scroll down** (POL-12). Layout must **pad for the
scrollbar**, which was overlaying the `key` label.

**Light dismiss (owner, 2026-08-14, amending the create-drawer-only rule
above; issue #416).** One rule for every transient surface on home — the three
drawers, the document card and the account panel. Clicking anywhere outside an
open surface closes it, Escape closes it, and opening one closes the others,
so **only ever one sits over the hero**. The scrim remains create-only, exactly
as CON-18 ratified: nothing else dims the sky. Previously click-outside
belonged to the create drawer alone, which left all three drawers able to sit
open together and left the document card — opened from a callout that then
vanishes — with no exit but its own close button.

**Status drawer contents** — bounded states only, never values: per-container
rows with status, last health-check result and how long ago, a reason from the
fixed vocabulary. **Never** versions, ports, paths, config values or raw
provider errors. Deep detail belongs to container logs and the repair flow.

### Documents

The document view opens from the callout's chip, sited **midway between the dial
edge and the screen edge**, vertically centred, breathing symmetrically up and
down as the count changes, capped with internal scroll.

### The galaxy (CON-13)

- A user belongs to **at most 5 households** — a product cap.
- Households hold **permanent coordinates in a shared map**; the layout is
  **stable across sessions** so it becomes learnable muscle memory.
- **You never see your own constellation — you are inside it.**
- Others sit in the backdrop as small living systems, **dimmed by distance**,
  wearing their status colours dimmed for at-a-glance cross-household health,
  each with a cartographer's annotation: the rule runs **underneath the name**,
  extends past it, then breaks at an angle toward the system.
- Clicking one **never swaps**. The **camera** travels: the starfield streams
  with parallax, the destination holds its bearing and grows, and the household
  you left appears on the **reverse bearing**.
- **Clean flights** (CON-18): the departing chart leaves *completely* with the
  camera — no low-opacity remnant trailing like a catch-up.
- **One motion, no dwell, no pop** (v18.2): the destination arrives *precisely*
  at centre screen — the two suns align concentrically (measured to 0.02px) —
  and only then does the dial bloom out of that shared centre over **2.4s**.

### Sky moods

- **Quiet** (POL-8, v19 rewrite): **the chart itself fades away** — chrome to
  6% over a slow two-second dissolve, name to 30%. The sun, the far jade
  planets and the celebrating sky remain. **No words, ever** — order is
  rewarded atmospherically, not announced.
- **Storm** (POL-10, v19 rewrite): the camera **leans in** — the dial zooms
  1.26 toward the trouble, far greens are pushed out past the month ring, the
  danger ring thickens and glows, angry colours saturate, and meteors burn
  **red, orange and gold**.

## 4. The page family (CON-9)

One identity, a distinct personality per page, each with a full-screen starfield
moving in its own way.

| Screen | Personality | Notes |
| --- | --- | --- |
| **Sign-in** | first light | The dawn breaks **once on load**. "This is our ultimate hero moment — the first screen after the install launcher." Horizon low, in the bottom fifth. Starfield "a fair bit faster, not fast, slow, but not glacial — constantly buttery smooth". |
| **Sign-out** | sunset (CON-17) | The same limb world performing the day ending well: the sun sinks, scattering cools amber→ember→indigo, the stars take over, an ember rim holds. Bookends for every session. |
| **404** | the gravity well (CON-14) | **The gravity well ships as the one served 404.** The conjunction and uncharted concepts stay in the repo, unrouted — "you never know". Anything crossing the page travels **behind** the content, never over it. |
| **Maintenance** | totality (CON-15) | A total eclipse: the corona only a black sun can show, eclipse-dark sky with daytime stars, a 360° horizon sunset, the moon's transit doubling as the progress bar, and a diamond-ring flash as the service returns. Copy is **three words: "maintenance — back soon"**. |
| **Admin** | observatory | Instrumented, telemetric. Judged "perfectly acceptable" and deliberately parked for another time. |
| **Create** | genesis (CON-12) | A document condenses into a world. Four type chips plus a live document drop target. Progressive disclosure — the fuller field set unfolds once there is something to describe. The left-offset card layout was rejected as "a weird layout". |
| **Settings — mail** | relay | Per-user mail-in with signal rings; the user's own listening address, rotate and pause. |
| **Mobile** | the pocket sky (CON-10) | The dial owns the width; callouts, drawers and the doc panel become bottom sheets; households collapse into an "other skies" strip. **First-class concern** — "incredible on a laptop but it gets squashed on mobile". |

> History: the 404 was briefly "all three served at random" (v17). The owner
> changed his mind at v18 — the gravity well serves alone. The maintenance copy
> was briefly "There's a hiccup in the flux capacitor, but we'll be right with
> you"; that was cut as cheesy in favour of three words.

## 5. Craft standard

Stated when v16 was rejected: *"There's no detail in any of it, it's just basic
shapes blobbing around. There's no blur, no pulse, no sense of entropy."*

The light stack (POL-13) is the answer, and it is the standard for every
atmosphere page: every bright body layered (core + blurred halos), edges
noise-displaced with `feTurbulence` + `feDisplacementMap`, whole-frame film
grain, several slow animations on **distinct periods so nothing beats in sync**,
depth via differential blur, and a vignette.

Two further rules:

- **Show-stopper or nothing** — "this has to be an all out show stopper to pull
  it off." A merely promising effect is a failed effect.
- **Motion must be perceptible without staring**, and buttery smooth: seamless,
  linear, no snap, no stutter.

## 6. Theme architecture

Four packs — **star-chart** (primary), **after dark**, **atlas**, **dawn** — as
semantic token sets under `[data-theme]`. Components reference tokens only,
never raw colour. **The separate light/dark/system toggle is retired: lightness
lives in the pack choice.**

**The urgency palette retired the orange tier** as provably CVD-inseparable from
amber. Four states only: on-track green, upcoming ice, due-soon amber, overdue
red. On light surfaces overdue shifts toward raspberry for the same reason.
`--degraded` is its own orange token, hotter than the gold accent.

Contrast is not negotiable: filled accent buttons carry **dark** text
(`--accent-ink`) because every pack failed white-on-accent, worst case 1.66:1.

## 7. Function decided during the design

These are real product commitments, not decoration:

- **Mail-in never opens a port.** One user-supplied mail server, one mailbox;
  per-user addresses are plus-addressing aliases delivering into it; Orbit
  **pulls** and sorts locally. Providers that matter: **Mailcow, Gmail,
  Outlook/Hotmail** (the last needs OAuth2 — consumer IMAP basic auth died in
  late 2024). Container mail config becomes **sending only**.
  *Superseded in part, 2026-11-08 (on #1312): "If Microsoft can't do the relay
  email setup then we just won't support outlook." Outlook/Hotmail is dropped
  and no OAuth2 is built (#1780).*
- **Per-user mail settings**, not admin-only — explicitly flagged as "not just
  mockup front end work it's real feature. You should track it."
- **The dial is not the accessible source of truth — the manifest list is**, and
  costs are printed so size is never geometry-alone.
- **Reduced motion and non-JS both degrade to the plain list.**
- Sub-systems / assets (CON-2): a car is not one obligation but a small system
  — approved in concept, zoom by the same click grammar.

## 8. Process rules the owner has set

- **Collect the whole feedback batch, then ask before building.** "Ask before
  building a new mock up v because you keep racing off before I've finished."
- **Direction is settled only when the owner says so.**
- **Concise, layman's terms, bulleted sections, questions at the end — not mid
  prose.** The owner is technical; the failure mode is verbosity and jargon,
  not vocabulary. **Do not use the question card** — ask in plain text.
- **No third-party hosting.** Serve locally.
- **Nothing development-internal under `docs/`** — that folder is the public
  Pages site. The mockups now live at top-level `design/` for this reason.
- **main is the branded relaunch.** "I'm not launching subpar. All release on
  main shipped broken and under delivering. We're going to polish and ratify
  before shipping to main this time." Gaps become promotion blockers, not
  interim patches.

## 9. Why #408 happened — the failure to avoid

The overnight build was told to preserve the existing app and keep its tests
green. Those tests encoded the old copy, so the old markup and words survived
and the new artwork was painted behind them. The clearest case: the approved
sign-in is three elements, and what shipped re-added a tagline, a headline and a
privacy paragraph, and reworded the button.

The builder also **put the section list back** into the account panel
*because* v19 didn't have one — overruling the design to preserve a working
feature. The owner's verdict: *"the single clearest example of shoehorning the
old thing into the new one."*

**The rule that follows:** the mockup is the specification for the *markup* —
its structure, class names, copy and controls — not a reference for the look.
The old front end is not an input to any decision, and its tests are not the
specification. A faithful port can be checked by diffing rendered structure
against the mockup; nothing like that existed before.

## 10. Decisions taken after ratification (this rebuild)

These post-date the mockups and supersede them where they conflict:

- **Sections are gone as navigation.** Search plus the manifest carry it. (The
  manifest still prints the section name as each row's category, as drawn.)
- **The sign-in ribbon `PRIVATE · SELF-HOSTED · YOURS` is removed entirely.**
- **The sign-in button reads `Authenticate`**, is smaller than before, and is a
  thin white outline pill with a transparent centre, sitting inside the ring
  directly beneath the word, its line thinner than the ring's.
- **The lockup is centred** in the viewport.
- **The mark is much larger** on the sign-in, with the word `orbit` set plain
  *inside* the ring and no filled centre (the word occupies that space).
  **CON-19 is amended for the sign-in hero only** (owner, 2026-08-14, recorded
  in the register). Everywhere else the ratified rule stands unchanged: three
  flat shapes, nothing inside the ring, the word plain beside or under the
  glyph.
- **A planet-orbit loading animation on sign-in was built and then dropped** for
  now.

## 11. Membership and the empty sky (owner, 2026-08-15)

The design family gains the journeys the ratified eight never covered:

- **The remaining screens get mockups** — due next, documents, inbox, settings,
  administration — built in the established star-chart identity. The owner
  expects these to converge in few iterations now the identity is strong.
- **Core membership model.** Any user can create a household and becomes its
  owner. Instance admins see everything by default. Ordinary users can see what
  households (sub-systems) exist.
- **The empty sky.** A signed-in user with no household still sees the
  starfield and the sub-systems — but each constellation shows only its basic
  household label, none of its contents. Clicking one asks
  **“Request to join X system?”**; the request goes to that household's owners
  to approve.
- **Adding members.** Owners can add any user to their household; instance
  admins can add any user to any household.

## 12. Nothing on the dial is decoration (owner, 2026-08-16)

**"Nothing on the dial is there for decoration, it's all real information.
Planet colour, location, size, style, rings etc etc."** The dial is totally
empty at zero entries; green planets exist only when entries are months away
from needing attention. The mockups' hand-drawn "asteroid field" (and the
pocket dial's decorative dots) are removed from the designs and the product
alike — every body drawn is a real item placed by the law.

## 13. The v1 batch is ratified for build (owner, 2026-08-16)

**"Honestly, let's just build them for now. They look great and small front
end tweaks will be easy to rectify later. We should continue."** The six #452
proposals — due next, documents, inbox, settings, administration, and the
pocket's signals surface — are ratified as-is at v1. They are built now, each
through the fidelity gate like the original eight; visual tweaks arrive later
as ordinary fix-both changes rather than blocking the build.

## 14. The walk-stack review batch (owner, 2026-08-16)

- **One schedule surface.** The home manifest is displayed exactly like the
  due-next corridor — a full scrollback through events, nearest at the top
  down to the furthest away — with suggestions appearing in chronological
  order within it. The due-next page therefore does not need to exist; it
  retires (mothballed, not deleted).
- **Documents retires too** (mothballed, not deleted): the coming asteroid
  belt (#458) with a well-placed search box is the document surface. People
  mostly want the item; the document is a click away from it.
- **Forms dismiss on click-off.** Clicking off the create form returns to the
  landing page; clicking off the relay card returns to the previous screen.
- **Form-specific backdrops, mockups first.** Rather than patching missing
  starfields, forms may earn their own backdrops (settings: star charts;
  new items: charts in progress; and so on) — designed as mockups before
  anything is built.
- **Considered, mockups first:** an inbox button next to the menu orb that
  changes colour when something waits; the inbox screen using its left
  section for mail-found items.
- **Constellations spread out when space allows** (owner, mid-review): rings
  were overlapping while a laptop/desktop sky had room to spare. Separation
  scales with the viewport, the universe arrangement stays natural, and
  bearings remain sacred.
- **Settings uses the desk** (owner, mid-review): the single 640px column is
  too narrow on a laptop/desktop — at least a third of the screen, ideally
  half. The helm widens to the administration screen's scale: the pack cards
  earn one full row, the remaining cards sit in two columns.
- **Backdrop verdicts** (owner, mid-review): the inbox orb is approved as
  drawn. The v1 settings/create backdrops are the right idea but overly
  subtle and overly simple — "a good start but not enough". The starfield
  overlay reads well but must not be overused: **create keeps the
  starfield** (bolder chart-in-progress); **settings and admin try totally
  new ideas** — a charting / tool / spaceship / observatory vibe, classy
  and elegant, never tacky.
- **The inbox is three lanes** (owner, mid-review): "what your mail became"
  is titled **Filed**; on a large screen the inbox runs Filed → For your
  review → Failed to process as three lanes, stacking vertically on mobile.
  Amended on seeing the v2 mockup: **Still reading lives in the right-hand
  lane, above Failed to process** (superseding the earlier
  below-the-review-items placement).
  *Superseded on a desk, 2026-12-11 (on #2086, verdicts 68a, 69b, 73a and 74a): the
  desk inbox is **one column, 760 wide and centred, at every desk width** —
  the relay drawer, then For your review, Still reading and Failed to process
  (a section with nothing in it is not drawn), then the burn-up line, then
  Filed, set off by one hairline. Nothing waiting draws For your review as one
  dashed slot; nothing filed draws Filed as one. The relay drawer (69b, 73a,
  74a) sits first in every state, starting open when nothing waits and closed
  when mail waits. There are no lanes on the desk. Built from
  design/v19/inbox-layout/round-3 (AA).*
- **The corridor spine fades out** (owner, mid-review): the manifest's
  time-spine is right, but its ends fade into the background rather than
  stopping hard; the red zone's edge-line fades in the same way.
- **Any scroll closes the drawers** (owner, mid-review): the v17 retract only
  fired scrolling down; scroll movement in either direction now sends every
  open drawer home.
- **Still reading lives in the right lane** (owner, on the v2 inbox mockup):
  above Failed to process — superseding the earlier below-the-review-items
  placement. Ratified with "inbox looking good in v2"; the three-lane build
  proceeds from this.
- **The create screen grows from its centre** (owner, mid-review, mockup
  first): the create backdrop reads spartan — it should carry the instance's
  ACTUAL household constellations, display-only, never clickable. The New
  Entry card sits vertically centred until a document is added, then expands
  symmetrically up and down as fields are required. Adding a document splits
  the screen into two lanes: the form slides left, a new card fades in on the
  right and "Focusing on the anomaly" quietly pulses until a real top-sheet
  snapshot of the document — an image of its first page — lets the user
  visually confirm it's the right one at a glance. (The snapshot needs a
  server ask: no page-one thumbnail rendering exists yet.)
- **Create v3 is nailed; both backdrops are still too quiet** (owner, on the
  #474/#475 proposals): the create-v3 flow is ratified as drawn ("that agent
  NAILED the create-v3") but its backdrop — and the relay's — need more
  presence. The satellites must vary in size, shape and position, and the
  roster grows to famous craft: the James Webb telescope, the famous probes
  of the years of space exploration. And the administration backdrop could
  be based around the International Space Station ("YES I love this train
  of thought") — superseding the plotting-sheet chartroom proposal as the
  admin direction to explore.
- **The sky drifts as one** (owner, on the living-backdrop proposals): the
  satellites — and the constellations — are part of the sky behind, so they
  drift with the starfield. "We can't have a drifting starfield with fixed
  objects, it doesn't make sense." Nothing in the sky sits static while the
  stars stream past; near objects may drift faster than far ones (parallax),
  and the test is WHERE an object exists: anything that lives in the space
  field lives with the space field in motion; anything that's an overlay —
  chart marks, cards, forms and their furniture — can stay static with the
  forms. The one screen where the constellations don't move is the dial
  view: there they're functional — flyable, law-positioned — and we need
  them still. Everywhere else they're scenery and they drift.
- **The sky never loops** (owner, same batch): the drift is a constantly
  changing backdrop, not a carousel — the current seamless-tile repeat is
  out. As the sky drifts, newly revealed regions roll fresh from the seed
  stream and what scrolls away doesn't come back. And the constellation
  population grows: the real instance households are obviously limited, so
  the sky mixes in random non-real constellations bearing actual
  galaxy/constellation names (genuine astronomy — Lyra, Vela, Cassiopeia,
  Andromeda — never invented words), so the universe reads bigger than the
  instance while the household marks stay the only ones that mean anything.
- **The living backdrops are ratified; the real world reads a notch clearer**
  (owner: "Love love love the new back drops"): the direction stands, but
  the names and lines of the real-world objects — the famous craft, the
  real star systems and constellations — are all a bit too faded. They
  must be easier to read without becoming bright or distracting: up from
  too-subtle, still below the household marks that mean something.
- **Backdrops are alive, and never the same twice** (owner, mid-review,
  mockups first): the relay backdrop gets 2–3 satellites — "we're conveying
  messages after all" — not too big, not too small, placed at random. The
  same concept applies to every screen: each keeps its own style, but is
  somewhat random within that style on every load. The instance's own
  households float in the distance of the backdrops — not necessarily all of
  them every time. (Build note: the fidelity gate needs a seeded arrangement
  under fixtures so mockup and app can still be compared; live loads roll
  fresh.)

## 15. The walkthrough batch (owner, 2026-08-16)

The full open-questions list, walked in order and ruled:

- **The living backdrops are ratified for build**: relay-satellites v2,
  administration-iss, and create-v3's loudened backdrop — all approved as
  drawn. *Amended 2026-09-02, superseding "admin's bolder atlas rendering
  included":* the admin backdrop is damped on the pale packs after all, by
  create-v3's own `--chart-alpha` (`.82` on atlas and dawn, `1` on the dark
  packs). Drifting labels that transiently brush each other — a filler name
  passing a household label — are accepted as living behaviour; no collision
  avoidance is to be added without a fresh ruling. Both on #475.
- **Settings gets no verdict yet — three concepts instead**: the
  observatory-slit proposal is set aside; the owner likes all three of the
  new directions in text — *inside the observatory* (sky only through the
  slit), *the cartographer's desk* (no sky at all; your chart being drawn),
  *the gimbal room* (inside your own craft; stars only through portholes) —
  and wants all three mocked for review.
- **Relay lives in one place, wears two hats elsewhere**: settings keeps
  the full relay card; the inbox shows its relay bar ONLY when the queue is
  empty (the address is the call to action); administration's panel
  retitles to mail machinery and sits with operations.
  *Superseded on the inbox, 2026-12-11 (on #2086, verdicts 69b, 73a and
  74a): the inbox shows its relay **always**, as the first section, under a
  "Your relay" heading that opens and closes a **drawer** holding the relay
  card. The drawer starts open when nothing waits and closed when mail waits
  (Filed does not count), decided by the visit's first read; a press holds for
  that visit and nothing is remembered. Closed, the heading's line shows the
  address with a copy control and the relay's state. The phone inbox gets the
  same drawer.*
- **The pack refresh is ordered**: atlas re-materialises as a printed
  thing (opaque paper panels, engraving hatch, ink planets, gold-leaf sun,
  paper grain); dawn gets a temperature story (cool-to-warm vertical
  ground, hazy pastel planets, sunrise amber); retrograde earns its
  structural signature (faint horizon grid low in the sky, restrained
  bloom on accents only, brighter mid-ink).
- **A manifest row expands in place** (#424): everything Orbit holds about
  the item, in the row, at a real address — the browser bar quietly updates
  as it opens; the URL itself is never printed in the interface (a small
  copy-link affordance is fine).
- **The sky is a fixed map** (#428): placements derive from absolute
  coordinates, relaxation is deterministic, flights never reshuffle what
  the sky already taught.
- **Dawn-terminator: liked, and the scroll is a descent** (owner): on
  scrolling down, the sky — the terminator crossing and its stars — goes
  out of view above, "like you're going down over the planet/sun's
  surface", leaving a gradient that changes very slowly as you scroll
  further: from the lighter colour at the top down to the pinky-orange
  that sits at the bottom of the dial screen. The deep manifest reads
  over warm surface light, not sky.
- **The launch, second pass** (owner: "a great first pass! I love it"):
  logout is a DIRECT REVERSAL of login — the same flight backwards, not
  a bespoke quieter descent. The bloom at the end becomes a slower, more
  careful reveal (extend the time as needed). The 3-second dwell comes
  BEFORE the dial lines or any annotations: the arrival settles on just
  the planet symbols and the centre sun — no dial rings, no inbox orb,
  no menu, no search box — dwells there, and only then does the
  instrument draw in. And the non-admin newcomer (not the first user)
  gets the same login launch, settling on the dial screen with NO dial
  and every household as sub-systems, under the question "Where do you
  belong?"
- **The slit, second pass** (owner: "I like it! But—"): REVERSE the
  scroll — start more open, CLOSE UP as you scroll down. The doors must
  not be straight verticals: real observatory domes have curved,
  spherical shutter forms — reflect that for intrigue and depth. And
  it's missing something that makes it unmistakably OBSERVATORY DOORS —
  research real observatories for the telling details, and subtly
  name-drop a real one in the background.
- **The login/logout flight is ratified verbatim** (owner: "nothing
  short of amazing... Ship these in that exact form."): first-run v2's
  ascent (ignition, climb, slowed bloom reveal, bodies condensing, the
  dwell) and its mirrored descent (logout = the login played backwards,
  name written on the void, dusk farewell) ship into the app exactly
  as the mockup plays them at 159ec9f. And they are NOT first-run
  dressing (owner: "they're too good") — they ship as THE login and
  logout screens for every user, every time; first-run just happens
  to use them. The create-system card is NOT part of this ratification
  (it failed separately, below).
- **Newcomer arrival is ratified verbatim** (owner: "fantastic, great
  job. It ships exactly like that."): the non-admin newcomer's journey
  as first-run v2 plays it at 159ec9f — the same login climb, settling
  on the labelled sky with every household as sub-systems, the 3s bare
  dwell, then the north star and the centred "where do you belong?"
  card (ask to join, or name your own system) — ships exactly as is,
  with one amendment (owner, immediately after): the "N systems
  discovered in this universe" count belongs to the NEWCOMER journey,
  not the first admin's create screen — a first admin always joins
  with 0 households, so it would be pointless there. And it is not a
  fixture but a MOMENT in the choreography, boxless (no card, no
  border, words and number directly on the sky): starburst, the dwell
  over the households that exist, the count fades in then out over
  2–3s, and only then does the "Where do you belong?" card come in.
  Trimmed and sealed (owner, after seeing it built): the dwell before
  the count REDUCES BY 1s — everything after shifts earlier with it,
  the beat's internal rhythm unchanged — "otherwise perfect."
- **The observatory has failed** (owner, after the second pass): the
  slit/dome-doors concept is retired for settings — two passes could
  not make it earn the screen. Three fresh concepts commissioned in
  text; go mad with creativity.
- **First-run fails at the card** (owner): the create-system card is
  stuffed full — dense helper prose crowding three simple fields — and
  it buries the sunrise behind it. Strip it to almost nothing: the
  fields, the button, air. The launch sky must stay visible through
  and around it.
- **The #424/#428 ratifications** (owner): off-screen constellations are
  rejected — the shipped never-on-chart trade stands (crowding accepted
  as the lesser wrong, as long as it functionally works). The expanded
  row's scroll-survival is blessed "for now". And the item's command
  surface (complete, reschedule, snooze, edit, retire) MOVES INTO the
  expanded row form — the row becomes the whole item, /item's fate to be
  settled once the commands have moved.
- **Retrograde keeps the ceiling — and the corridor turns on scroll**
  (owner: "I'm still undecided... I think it should.. probably"): the
  top grid stays, and retrograde's scroll answer is the corridor
  cleverly transitioning into grids at the SIDES, either side of the
  manifest, fading at the edge closest to the manifest — the room
  rotating around you as you descend from the dial to the list.
- **Accessibility wins, originals banked** (owner, 2026-08-17): the
  accessibility-friendly option is adopted IN ALL CASES — star-chart's
  faint tier lifts to #737e9e, the clouds/dawn deep marks gain the
  knockout halo. The original values are recorded in a dedicated
  issue whose closing gate is the owner's acceptance; anything that
  ruins the aesthetic gets reverted surgically from the bank, one by
  one. The a11y-options-menu idea remains the mitigation of last
  resort.
- **The GPU law** (owner, 2026-08-17): visuals are produced in ways
  every engine hardware-accelerates. Live SVG filter math is the known
  slow lane (WebKit rasterises it on CPU regardless of device GPU);
  the sanctioned lanes are transforms, opacity, canvas, and
  pre-rasterised textures composited as images. Expensive effects are
  computed once and blitted (the belt haze, the plane, #499's grain),
  never re-derived per frame. New backdrops and symbols are built to
  this law from the start.
- **The contrast trilogy, ruled in part** (owner, 2026-08-17): the
  household back link FOLLOWS WHERE YOU CAME FROM ("← YOUR SKY" via
  the sun, "← SETTINGS" via the helm). Star-chart's faint-ink lift and
  the clouds/dawn deep-descent fixes are HELD FOR COMPARISON
  SCREENSHOTS — the owner judges by eye; if the fix ruins the
  aesthetic, the accessibility failure is accepted rather than the
  experience spent. Recorded idea, not yet ruled: an accessibility
  options menu behind a small top-right button, present from the very
  first login, as the mitigation for accepted failures.
- **The card loses its mark; the logo was there all along** (owner,
  ruling 6b): the ring-mark is removed from the create-system card
  entirely. On submit the card just fades out, revealing the login
  screen's bigger logo hidden behind it, which melts into the flight
  at its own size — from there everything is exactly the login
  journey's departure. The create path and login path converge on one
  ignition.
- **The batch of seals and rulings, 2026-08-17 morning** (owner):
  retrograde walls-only CONFIRMED with the haze kept gone. Belt: the
  sooner-end ambient sowing fix is authorized; the documents mark is
  ring + glow + PULSE; the thinner right flank is fine as is. The
  first-run landing PASSES the deliberate-wait test. The flight's
  login screen uses THE MOST RECENT APPROVED LOGIN (the 08-14 rulings:
  no ribbon, the current lockup) — the sheet's accidental resurrection
  of the older styling loses; and THERE SHOULD BE NO FOOTER on the
  login. The descent is the default logout (re-confirmed) and must
  carry the same reversed planet motion the login's climb has, with
  the sign-in button IDENTICAL on login and logout surfaces; the old
  /logout sunset retires. NEW: clicking the SUN at the centre of the
  dial navigates to that household's view.
- **Settings: EVA wins, the Movement dies** (owner): the Movement is
  a no (file stays as the record). EVA is the settings concept — and
  (owner, later): EVA SHIPS AS IT IS for now; the "needs work" second
  pass is deferred to some future time, not a v1.3 gate.
- **EVA is dropped; settings stays as it is** (owner, 2026-09-03, on
  the EVA hull built into the app, #472): "super cheesey. It was ok
  when it was only line drawn." The hull, panels and tether do not
  ship; settings keeps its cards over the sky (`settings.html`). The
  concept sheets stay as the record; no replacement is commissioned.
- **Household backdrop: inside this system** (owner): the berth is a
  no (record kept); H2 — the household's own constellation at room
  scale, fully data-true — is the household screen's backdrop.
- **The galactic plane is approved — with a bottom glow in the deep**
  (owner: "excellent... Very good though"): after dark's plane ships
  as its default sky, with one amendment — after scrolling down, the
  bottom edge of the frame gains a slight gradient glow, so the deep
  manifest's foot carries a glow similar to the plane's own.
- **Retrograde goes walls-only** (owner: "the same concept just more
  elegant"): the bare-dial trial WINS — no floor, no ceiling, no
  horizon haze at rest; only the side walls arrive on descent, with
  the trial's delayed, eased entrance. Supersedes the shipped
  floor+ceiling corridor from #480/cff21ea; fix-both into the app and
  home.html. The trial file stays as the record.
- **The landing dwell trims, the dial slows** (owner: "First run is
  excellent, but—"): the dwell on the bare sky before the instrument
  arrives is 1s too long (3s → 2s), and the dial's pop is slightly too
  fast — slow its draw-in a touch. The stated test: it must feel like
  a DELIBERATE WAIT, not a slow load. Otherwise perfect.
- **Retrograde trial: bare dial, walls only** (owner): try a version
  with NO grid on the dial view — no floor, no ceiling at rest — where
  the only grids are the side walls that rotate in as you scroll down.
  A trial mockup beside the shipped treatment, not a replacement;
  the shipped corridor-turn stays ratified until the owner compares.
- **Belt v4 sealed, one criticism: no discoloured box** (owner: "Belt
  v4 is great, only one criticism left"): the band's glow/haze must
  not read as a discoloured rectangle at the screen edges — the
  discolouration was already asked to go. Fix: fade the band's edges
  to nothing (owner's own suggestion) so the glow dies smoothly before
  any hard bound can show.
- **The create screen is not "form over login"** (owner: "this is a
  mess!"): the create-system card appears AFTER login, so the login
  screen must be gone entirely while it shows — no identity-provider
  button, no orbit wordmark, no orbit logo, no footer. Clean sky, the
  small centred card, nothing else. When the user submits, the orbit
  logo and word REAPPEAR and the ratified login intro runs exactly as
  approved, with one tweak only: no login button this time (already
  authenticated). Otherwise identical.
- **Theme-morph is a YES — and the judder was always hated** (owner,
  correcting the record): the accidental juddery blend seen when
  switching themes was not liked, it was hated; the ask was always to
  make the transition SMOOTH. A deliberate, smooth sky-morph on theme
  switch is approved for development.
- **Settings concepts ruled** (owner): the Projection Room is a NO.
  Try THE MOVEMENT (clockwork behind the dial) and EVA (the spacewalk
  along the hull) as mockups — the owner favours the spacewalk so far.
- **Household backdrop: try H1 and H2** (owner): mock the berth (the
  household as a craft in for service) and inside-this-system (the
  household's own constellation huge and faint behind the cards). H3,
  the registry annex, dies with the observatory it leaned on.
- **Homescreen style roster ruled** (owner): aurora, deep field, orbit
  trails and galactic plane go forward. METEORS ARE A NO for styles —
  meteors are reserved for THE DANGER: the danger/storm mode will be
  reworked at some point (quiet mode is good; the danger mode sucked),
  and meteors belong to that vocabulary. Also try: colourful gas
  clouds, and things of interest that GLINT. Confirmed alongside:
  galactic plane doubles as AFTER DARK'S DEFAULT sky (owner: "I am
  happy with galactic plane belonging to after dark as its default")
  while remaining a selectable style.
- **#484 demo data is ratified** (owner: "Yes, that was the idea I laid
  out"): first-run populates the workspace with fake data for the
  welcome tour, and it CLEANS ITSELF at the end of the tour — or the
  moment the tour is skipped. Nothing demo survives past the tour.
- **Dawn cloud sea is approved as a main lighter theme** (owner):
  clouds (the cloud-sea pack on the final roster) is not merely
  admitted — it is one of Orbit's MAIN LIGHTER THEMES. This supersedes
  the "no light pack" consequence noted under the roster ruling:
  clouds carries the lighter end of the range.
- **After dark adopts the happy accident** (owner): the galactic-plane
  style — the warm band lying diagonally across the sky, reading as
  the Milky Way, born as an accident during the dawn work — becomes
  part of AFTER DARK's own identity, not merely a homescreen style
  candidate. Mockup first, as always; the universal scroll-descent law
  applies to how the plane leaves as you scroll from the dial.
- **Retrograde: the top grid returns for everyone, and the walls close
  in** (owner): the ceiling grid is IN on all viewports — the
  tall-viewport gate goes. As you scroll down, the horizontal grids
  rotate and align as walls (the corridor-turn, as shipped) — but the
  walls must stand CLOSER to the manifest items: if they currently
  come in 1/3 of the gap from the edges toward the manifest, they
  should come in 2/3 of the gap, on both sides.
- **Belt: the centred item's documents ride IN the band** (owner):
  when an item seats at the apex, its documents appear as bodies in
  the band beside it — not as a list on the card — made easily seen
  by obvious highlighting: a different-coloured perimeter line around
  them, some sort of glow/pulse, possibly both (owner offered the
  treatments as candidates; try them and show).
- **Solarium is a no, and the v1.3.0 roster is FINAL** (owner, "for
  now, haha!"): the release theme list is star chart, after dark,
  CLOUDS (cloud sea graduates from a dawn treatment to its own
  selectable pack), dawn terminator, and retrograde. Solarium joins
  the records shelf with the other retirees (code and file stay).
  Consequences: the release ships without a true light pack — ruled
  and accepted; "dawn" the pack means the terminator treatment (its
  post-fix form is hereby confirmed in); clouds needs pack tokens, its
  own custom symbols (every-theme-owns-symbols law) and its
  through-the-deck descent ported app-side.
- **Miami is ruled: day drops, dusk keeps on file** (owner): Miami day
  is dropped outright. Miami dusk stays on file as a record — "it's a
  no for now" — not in the release, not built, revisitable. Neither
  enters the roster; #438 closes on this ruling. With atlas, hanami
  and porcelain retired and Miami day dropped, the release ships
  without a true light pack unless solarium is later admitted.
- **Atlas and hanami are officially retired; solarium is reserved**
  (owner): both retire from the RELEASE — their code and files stay, but
  neither ships as a selectable pack in v1.3. Solarium's judgement is
  deliberately reserved. The release roster stands at star-chart, after
  dark, dawn and retrograde, plus whatever the owner later admits from
  the candidates (solarium, Miami day/dusk). Removing atlas from the
  live swatch rosters is a release-build task alongside #480.
- **Hanami is dropped** (owner: "still sucks"): the washi-and-blossom
  direction ends; the v2 file stays as the record. In its place, the
  Miami Beach concept (#438) goes for a spin — a light form (sun-bleached
  sand and stucco, turquoise structure, coral accent, engraved treatment
  per #426) and a dusk form (deep ocean indigo, neon coral and aqua,
  visibly its own thing rather than retrograde re-neoned). Ground first;
  the §15 symbols and scroll-descent laws apply to both.
- **First-run asks three things only** (owner): the first user ever — the
  admin — gives the first system's name, the time zone and the currency.
  Nothing else: sections auto-populate from the defaults, changeable on
  the household screen after the tour. The "you are not the first here"
  notice becomes a see-through card OFF TO THE LEFT with a BIG number —
  "5 systems discovered in this universe already.." — the number real,
  and shown only once the first admin exists. A non-admin newcomer gets
  the card in the MIDDLE — "Where do you belong?" — choosing one of the
  households to ask to join, or the option to name their own system;
  options kept similarly thin, the rest changeable in settings later.
- **The observatory becomes the slit itself** (owner, rejecting the
  polished room as "clunky and clumsy — the basic premise feels like it
  could have real impact but..."): the left and right sides of the
  SCREEN are the shutters, their inner edges near the edges of the
  settings cards; the backdrop behind the cards is the starfield — you
  are looking out of the slit. ALL the linework goes: no instrument, no
  setting circles, no ribs, no log.
- **Belt, second pass** (owner: "GREAT first pass. But..."): the actual
  CARD rides in the belt — no crown asteroid standing in for it; the
  card moves up and sits in the belt itself, with the arc reaching its
  apex at the centre of the screen. The arc is not a literal semicircle
  ("the rainbow was just a description... I could think of at the
  time") — and real asteroid belts are denser and disorderly: make the
  belt WIDER, more items, a scattered band rather than beads on a line.
- **The belt corrected: it is an ITEM belt** (owner, superseding the
  third pass below): #458 was always meant as an alternative way to
  view the MANIFEST — all the household's items together in the band,
  with a search box, in chronological order by renewal/required date
  (direction immaterial; each asteroid sits among its date-neighbours
  from the linear list). But NOT an orderly line — the items are
  jumbled around a little within the band, scattered members that
  happen to run in date order. v2's rock aesthetic was better; the
  v3 paper-document symbols are hated and dead. Documents belong to
  the centred item's card, a click away.
- **Belt, third pass** (owner: "Better... but" — SUPERSEDED above; the
  "document items" here were a misreading of intent): the asteroid belt
  should be made up of document items — LOTS of them, all over the
  place. The band's ambient population reads as tumbling sheets of
  paper at every attitude, not anonymous rocks and dust; the item's
  real documents stay clearly more substantial than the ambient paper.
- **The belt is a rainbow, and the card rides in it** (owner, correcting
  the #458 shape): the documents do NOT orbit the item card. The
  documents nestle in a rainbow-shaped belt — an arc of asteroids — and
  the card itself is one of the asteroids. Clicking an asteroid moves
  the belt so that one comes to the centre and displays. (Display shows
  what Orbit honestly has: details and download until #476's page
  render exists, then the page itself.)
- **Cloud sea is approved too** (owner): both dawn skies are ratified —
  the terminator (with its visibility fix) and the cloud sea with its
  through-the-deck descent. Cloud sea survives as an approved treatment
  for the homescreen-style family rather than retiring; how the two are
  offered (which is dawn's default, where the other is selected) is a
  build-time question for the style selector.
- **Dawn is the terminator, approved — except the crossing must be seen**
  (owner, with screenshot): the diagonal split's position/scale fails in
  practice — "mostly non-existent on a 14-inch laptop, barely shows on a
  32-inch desktop, won't show on mobile at all". The night side must
  occupy a meaningful, always-visible share of the sky at every viewport;
  the seeded variation gets bounded so no roll can hide it. (This also
  resolves the earlier mis-send: the "approved + custom symbols" message
  said solarium but the owner had dawn-terminator open.)
- **Every theme earns its own symbols** (owner): every theme gains real
  character the way retrograde did — custom theme-specific symbols.
  ALL themes carry their own symbol
  vocabulary, EXCEPT star-chart and after dark, which SHARE theirs:
  "they just both look great, they're slight twists on one theme."
  (Hanami's symbol set follows once its base is reviewed.)
- **Every theme's backdrop changes as you scroll away from the dial**
  (owner): the descent law goes universal. Dawn's variants already
  descend; each theme answers in its own vocabulary. For star-chart and
  after dark specifically: the heliosphere lifts up out of sight as you
  scroll down, leaving the plain starfield behind the deep manifest.
- **Porcelain: the palette pleases, the pattern doesn't fit** (owner):
  "the blues, the whites, the gradient, nice, but the pattern just does
  not fit with the starfield." In its place, try a JAPANESE-INSPIRED
  light theme: soft creamy whites, cherry-blossom hues, elegant not
  tacky — the starfield a mix of cherries, plums and pinks. The
  porcelain file stays as the record.
- **The heliosphere is home's default — and home styles become a choice**
  (owner): the sub-identity mockups were a happy misunderstanding (the
  ask had been backdrops for the HOUSEHOLD screen), but the heliosphere
  is kept as the home screen's DEFAULT dressing, and since the route is
  now open, the homescreen style becomes selectable somewhere — a
  second axis beside the theme pack (pack = palette, style = weather).
  Bridge is a no — "not in its current form at least" — it doesn't join
  the selectable styles as drawn (the file stays as the record). Meanwhile
  household-manage is "90% there — the actual form, everything is
  great; the background is the only issue" — its backdrop ideas are
  still owed.
- **Dawn-rays is dropped** (owner): the crepuscular-rays concept is out;
  the dawn decision now sits between terminator and cloud sea, both of
  which gain scroll-descents. The rays file stays as the record.
- **Dawn-cloudsea: nice idea, and its scroll descends too** (owner):
  scrolling down takes you below the cloudline and into more blue hues —
  the deep page reads as under-the-weather altitude, not sky.
- **Home's sub-identity: heliosphere and bridge go to mockup** (owner):
  of the three directions pitched, the living heliosphere (the sun's
  weather) and the bridge view (faint HUD furniture) are to be tried;
  the master-plate margin treatment is not pursued.
- **Two light-theme candidates, and dawn stays** (owner, on the atlas
  succession): Porcelain (cobalt underglaze on glazed white) and Solarium
  (light through frosted glass, etched lines, stained-glass bodies) are
  both to be tried — with the explicit warning that each "will require
  very clever execution to be visually impressive and remain clear...
  do it your way." The inlaid orrery is rejected. Dawn is liked and
  keeps its place; the new pair are additional options, not dawn
  replacements.
- **Household-manage v2 review** (owner, with screenshot): sections moves
  UNDER "the system" card in the left column, and members takes the
  right-hand side instead of sitting below — no awkward unfilled area.
  And the danger line must look like one: request-deletion gets far more
  angry — red, a proper danger zone, not a polite paragraph.
- **Settings is the observatory** (owner, choosing among the three §15
  concepts): "Observatory is the strongest, but it definitely needs a lot
  more polish." The slit-and-instrument room is the direction; the
  cartographer's desk and the gimbal room are set aside (their files stay
  as the record). Polish before any build.
- **The household-management rulings (2a–2m)** (owner, on the first
  drafts): email invitations are deferred as a cleanly isolated later
  package — v1.3 adds members from registered accounts only. Sections:
  the editor is visible to owners (and admins wearing the owner screen),
  never to plain members; their icons and accent marks return to the UI
  (mock to judge). Fields save independently to the eye — "it's more
  human" — while the client quietly sends the bundled command. Hard
  delete is admin-only and appears in no household UI; the
  restore-from-deletion banner lives on the admin panel only. Join
  requests live in household management ONLY — the administration screen
  drops its block; admin surfaces are for admin-only functions, and an
  instance admin needing owner powers simply sees the owner's screen for
  the household selected from the dial (no separate admin variant,
  ever). First-run seeds a generous set of sections — four might not be
  enough; onboarding must not feel bare. Member rows stay single-line
  (instances are small; no joined-date route change). Settings' "Your
  systems" rows become the door into household management. The
  sign-out-everywhere audit stays; and BEFORE any sign-out-all, the user
  should see where they're currently signed in, with the choice of
  signing out just one place — a new server ask. Filed-lane provenance
  keeps riding the inbox's single request.
- **Retrograde is fully approved** (owner): the §15 refresh ships as the
  pack — horizon-grid floor, the mirrored ceiling (gated to tall viewports
  per the honest read, not shrunk), the neon wireframe Tron beacon as this
  pack's north star (classic glint stays elsewhere), the brighter mid-ink
  family, bloom on accents only. pack-retrograde-refresh.html graduates
  from proposal to spec; the treatment migrates into packs.css and the
  home screen fix-both.
- **Atlas is retired** (owner, after the materiality rescue): "we've tried
  to save it" — the aged-paper concept never quite worked as a screen and
  the §15 refresh, though its best version, didn't change that. The pack
  leaves the roster once a replacement is ratified (no interim removal —
  the five swatches stay functional until the successor lands). In its
  place: 1–2 totally different light-theme concepts, to be explored fresh
  — not paper. pack-atlas-refresh.html stays in the tree as the record of
  the rescue attempt.
- **First-run is a launch, not a form** (owner, on the first draft): the
  first-run screen was too plain and it doesn't get its own page — it sits
  ON TOP of the login screen, filled out over the login's dawn. No reveal
  until everything is ready: when the user hits enter and the server
  succeeds (no errors), the screen ACCELERATES UP — away from the dawn of
  the login screen and into the dark of space, colour-matching the default
  theme, a cool trip through impressive visuals, the whole thing lasting
  3–4 seconds — landing on the populated home page. Dwell 3 seconds so the
  demo data can be seen, then the welcome tour (#477) pops up to guide.
  Errors keep you on the form; the launch only fires on success.
  Amended in the same breath: the launch belongs to EVERY successful
  login, not just first-run (first-run simply adds the form stage), and
  logout plays the reverse — it is already the reverse in the family's
  own palette: dawn to log in, dusk to log out. Ascend into your sky on
  arrival; descend into dusk on leaving.
- **Engineering calls**: #298 closed as delivered (plumbing may be large;
  the brains are out and tested); #301 closed on the coverage map (the
  20-run ceremony waived — real flakes recur and get fixed then); #303 and
  #308 closed as overtaken/spent; #235 re-scoped to the server half; #365
  scheduled (v1.3, Phase-4 family); #261 stays open until its live
  break-and-repair drill runs — deferred, not v1.3 critical path.

## 16. The 404's sky falls in (owner, 2026-09-04)

Rulings on #790 (starfield infall) and #798 (first-load cost), taken over
the day's rounds on Windows/Firefox; the phone's Safari is not required
("I'll ask again if need be").

- **The spiral is the choice.** Stars fall in toward the hole from every
  direction, turning as they go, never drifting past it. Three canvas
  copies per band, a third of a cycle apart, each renewed with fresh stars
  as it wraps unseen: the field never empties, nothing spawns in view, and
  it must never read as a loop ("should look like it's continuous").
- **Nothing hangs, nothing pops.** The first cut hung a laptop (scaled SVG
  groups; Safari bitmaps the whole extent) — canvases from then on. A
  white box, an empty sky before the stars appear, and a visible loop were
  each rejected in turn; stars are there from the first frame.
- **The whole arrival in 1–1.5 s, without tanking quality.** Parts landing
  one after another read as a delay, so every arrival on this page is a
  fade: a filter-free backdrop at once, the still sky cross-fading into
  the falling one, the halo's blurred layers waiting hidden and fading in
  as one. Grain fades in on every screen. The halo lights before the stars
  start to fall — it was the one thing still arriving late.
- **Accepted** on the build at `1dd44bc` ("good"); the 404 baseline was
  re-captured on that acceptance.

## 17. The door is mode-aware; every card is the first-household card (owner, 2026-09-09)

The composition for M7's local accounts (#259), ruled directly rather than
through a design round: #906 (mockups) was closed as superseded the same day.
The full text stands in `docs/plans/m7-local-accounts.md` §2.7 and is the
specification; this records that it is the owner's, and when.

- **One card, repurposed, everywhere.** The styling source for every new
  card is the first-household card — `web/src/lib/arrival/CreateSystem.svelte`'s
  `form.card` inside the ring (`design/v19/first-run-card/round-3/ring.html`)
  — with sign-in fields in it instead of a system's name. Not a lookalike:
  the drawing itself is shared (`web/src/lib/ringcard.css`), so the five
  places it appears cannot drift apart one padding at a time.
- **Unclaimed.** The ring shows that card with one field, "claim code" —
  pre-filled and submitted from the `#claim=` fragment when the operator
  arrived by the link in the container's log, typed by hand otherwise — and
  one sentence saying where the code is (`docker compose logs orbit-app`,
  last line). **No Sign in gate**: there is nobody to sign in as yet.
- **Local-only, claimed.** The ring shows the same card with email (or
  username — the field accepts the account's email) and password.
- **Mixed mode** (an identity provider is on and local accounts exist). The
  ratified door is **unchanged** — the Sign in gate exactly as today — plus
  one subtle line under the gate, "local login", which opens that same card
  in the ring. `GET /api/auth/availability` reports `methods.localAccounts`
  so the line appears only when a local credential exists.
- **Create mode**, after a successful claim. The same card asks email,
  display name and password: the identity of the first administrator. When
  an identity provider is enabled, a single "continue with your identity
  provider" line sits under the fields **instead of a gate**. The
  create-system card that follows is untouched (three things only, §15).
- **The setup screen** `/setup/<token>`: the same card in a fourth mode —
  password, password again — taking the shape of
  `web/src/routes/invite/[token]/`.

Two further composition calls were made in the same ruling and belong to the
slices that build them, not to this screen: settings' **Sign-in methods**
block with its inline recent-authentication challenge, and administration's
**Add a local user** row with its shown-once setup link (§2.7, second half).

## 18. The document preview and the reader over the belt (owner, 2026-09-20)

**"Very good, all approved."** — #1059 (document previews and a reader) and
#1054 (download and restore), ratified against
`design/v19/document-card/round-6/h-preview-and-reader.html` after six
rounds (the owner counts five). The round READMEs hold every verdict
verbatim; this is the shape that stands.

- **A document is never the centred body.** The item card stays at the apex;
  a document is a paper riding the belt beside its item, and the item card
  says only `N documents.` (round 1, then round 6).
- **Pressing a paper opens the preview** in create-v3's reading card on the
  paper's own side — the one grid widening so the item card slides over and
  the reading card grows beside it, the pair centred together, exactly
  `design/v19/create-v3.html`'s `doc`/`snap` states (rounds 2–3: "That's the
  exact mockup I meant").
- **The preview is extremely basic.** The page nearly edge to edge, top, left
  and right, always whole and in its own proportions, on the cream sheet
  with the tilted second sheet under it for every file; beneath, `1 of 3`
  with an arrow either side only where there is a page that way. Nothing
  else: no head, no file row, no zoom, no close control of its own. Esc or
  dead space on the belt closes it; on a phone it is the bottom sheet.
- **The honest states** are the focus block held still: the line says what
  is happening; the foot holds only what can be done — `restore` for a
  removed file, `download` for one Orbit could not draw, nothing while
  scanning. While scanning, a line in the plate's outline colour sweeps the
  plate up and down with a glow.
- **The page is a button. Pressing it opens the reader** — round 1's reading
  room as a window over the belt, never a separate page. The belt dims and
  blurs beneath. Head: name · item · page N of M left, `fit − % +` centred,
  `close · esc` right. The page as large as the window allows; a round
  glass arrow either side of it, the left absent on page 1 and the right on
  the last. Foot: the page number centred; `download` and `remove` at the
  right as the item card's own action pills (download in the accent, remove
  in the overdue tone, filled when armed for the two-press remove). Zoom by
  keys, ctrl+wheel and pinch; past fit the page scrolls inside the window.
  No thumbnail rail.

Left open by the rounds and not decided here: pages after the first (a page
parameter on the preview endpoint or PDF.js in the browser — round 1's
question 2), which is a build call for #1059.

## 19. Household recovery lives on the household's row in Systems (owner, 2026-09-20)

Asked A (a danger banner per household on the clock, above the
administration grid) or B (the household's own row in the Systems card
carries the state and both acts), the owner ruled: **"56 b the row."**

- A household on its 30-day clock shows in Systems with a dashed red ring,
  a red sun and the line "on the clock · N days left · gone for good <date>"
  in place of members/owner/items; beneath the name sit `restore` (the
  accent, one tap) and `delete now →`.
- `delete now` is the household danger line's own protocol: the opener
  prints the cost, the system's name is typed exactly, then the button asks
  twice. Admin-only, as §15 already ruled.
- **Restore is admin-only in the interface too** (owner: "57 admin only").
  The server lets a household owner call it; the household page still never
  draws it — its danger line keeps saying "an instance admin can turn this
  back until then".
- Nothing is drawn when nothing is scheduled; a second household on the
  clock costs one more row, not one more card.
- **Ratified as drawn** (owner: "58. As drawn."). Record:
  `design/v19/household-recovery/round-1/b-the-row-on-the-clock.html` and
  its README.


## 20. Sent to you lately — notification history in the Reminders card (owner, 2026-09-20)

Asked whether a member should see the reminders Orbit has sent them, and
where, the owner ruled **"60. a."**: yes, in the settings Reminders card
under the two switches. Round 1 was then approved as drawn (**"61
approved"**).

- The last five sends for the signed-in user, newest first, read from
  `notification_deliveries`: the item's name (a link to the item), the
  small line "first warning · email" / "final warning · browser alert", and
  when it went.
- A send that did not go says so in its row — "couldn't send · <plain
  reason>" in `--overdue`, "still trying · <reason>" in `--warm`. Nothing
  is hidden.
- Nothing sent yet: one line saying when the first warning goes out.
  Both switches off: a warm line above the list; past sends stay.
- Nothing in the list is a control; the switches are the controls.
- Record: `design/v19/notification-history/round-1/a-sent-to-you-lately.html`
  and its README.

## 21. The archive — one owner-only card on the household page (owner, 2026-09-20)

Seven rounds, 2026-09-20. Round 1's card stood from the start ("The UI
itself is fine otherwise"); the rest was what it holds and how it reads.
Rulings, verbatim: **"63. What's the point in exporting if there's no
documents?"** and **"64a yeah documents always in because there's zero
point in an export without them, as there's nothing to then import."**;
**"I'd rather it read more as a list."**; **"I don't hate it but this could
be two tabs on the same card"**; then **"Round 7 approved."**

- One card, **The archive**, on the household's own page above the danger
  line, owner-only (`own-only`; members never see it). Two tabs on it:
  **take it with you** (export) · **bring one in** (import). Everything on
  each tab is a sentence, a list and one quiet button at rest; it opens
  only when stepped toward.
- Documents are always in the file, both ways. There is no "without
  documents" option on the surface or the route. Over the 128 MiB cap the
  card says so under the list and offers no button.
- What a file holds is a **list** (`.man`): a figure, a name, a small note
  — entries, dates (and the reminders on them), sections, documents with
  their size, and `0 people · never in the file`. The same list says what
  an import holds, what was written, and what was brought in.
- Export asks for the account password again at the point of export
  ("nothing leaves without it"), then a passphrase twice, 12+ characters,
  and says in warm on the surface that Orbit never keeps it. The written
  file is offered for 24 hours and leaves one line on the household's
  record.
- Import: choose a file, its passphrase, `look inside`; the preview lists
  what is in it and names each entry already here — those stay out, said
  in warm, never merged over. `bring in N entries` is the household page's
  own two-tap. People never come in from a file; the card says so.
- Refusals in the preview's place, in `--overdue`: wrong passphrase; file
  too big (said before upload, from the file's size); not an Orbit
  archive.
- Record: `design/v19/portable-archive/round-7/g-a-switch-not-a-hint.html`
  and the seven READMEs.

## 22. Tabs on a card — the grammar, and where it applies (owner, 2026-09-20)

v19 had no tabs before #1002. Three tries at making the two tabs read as
tabs and the heading as a heading ("This makes it look like it's three
tabs but the archive is just a heading." / "68 still unclear." / "69. Try
one more time, they're still too subtle.") settled it:

- The card heading stays left in its own grammar. The tabs are one joined
  pill pair at the **far end of the card head**, in the page's ghost-button
  voice (11px mono, 1px `--line`); the chosen tab is **filled with
  `--accent`** in `--bg` text, as the page's primary button is. No
  underlines, nothing between heading and tabs.
- `role=tablist` labelled by the heading; `role=tab` with `aria-selected`
  and `aria-controls`; the panel `role=tabpanel`; one tab in the Tab
  order, ← → between them; the unchosen panel `hidden`. An act that opens
  on a panel selects its tab first.
- Under 560px the pair follows the heading on its line if it fits, else
  wraps under it.
- Where tabs go, asked and answered (**"67. a reminders only."**): the
  settings **Reminders** card becomes *reminders · sent to you lately*
  (§20's list on the second tab). The household **Members** card is not
  tabbed; nothing else is. "We don't need to tab everything."

## 23. There is one tour, and it is the one-take film (owner, 2026-09-20)

Said when a build turned out to have followed the superseded ten-beat
design: **"The only tour is the one with the play and pause buttons.
Anything else is old and superseded."** The approved tour is rounds 4 and
5's **one take** — `design/v19/tour/round-5/f-one-take.html` and its
README — where the beats are gone and the film runs as one continuous
take.

- **One tour, for everybody.** No second cut for a reader with no
  household. The nine-beat adrift film and everything serving it is
  superseded: **"No one should see the tour without a household anyway"**,
  because the first screen a reader lands on already invites them to ask
  to join one or start their own.
- **When it plays.** On the first login after the reader has a household,
  joined or created.
- **Waiting to be let in.** A reader whose join request has not been
  answered is told, when they log in again, that the owner or an
  administrator has to approve it first. The households list already puts
  a "waiting" word on the row they asked for, and that is not the same as
  telling them what is happening.
- **Once approved**, their next login plays the full film.

## 24. A phone waits for the film rather than seeing an old one (owner, 2026-09-23)

The one-take film is drawn for the desk only. Its pocket cut was never
drawn and is #1083, deferred to M14. So #866 lands a film a phone cannot
play, and the question was what a phone reader gets on their first login
in the meantime. Asked as three options; answered **"3c"**.

- **Nothing plays on a phone.** The superseded eight-stop card walk is not
  kept alive as a stand-in; §23 already retired it, and running it on
  phones would put the old design back in front of readers on the one
  surface where it is hardest to correct later.
- **`tourSeenAt` is not spent by a phone login.** The flag is written only
  when the film itself is skipped or finished. A reader who signs in on
  their phone first still gets the whole film the first time they sit at a
  desk — otherwise their one chance at it would be consumed by a screen
  that showed them nothing.
- **What this costs.** A phone-only reader sees no first-run welcome at all
  until #1083 ships. That is the accepted price of not shipping a design
  that has been superseded.

The cut is the desk dialect's own, `(min-width: 901px)` — the same one home
uses to choose between its two dialects (CON-10) — so "desk" means exactly
what it already means everywhere else in v19.

**Shipped by #1083 on 2026-09-30:** the pocket cut plays on a pocket
viewport and spends `tourSeenAt` the same way the desk cut does.

## 25. Accessibility means real access, not conformance wording (owner, 2026-09-25)

WCAG is the default check. A departure from a criterion is fine if keyboard,
screen-reader, voice and switch users can all still reach everything, tested
on a real iPhone, a real Android phone and the desk, and recorded on the
issue. Departures are the owner's decision. Agents raise gaps; they don't
decide them. First case: #1122 (swipe-only row actions; departs from WCAG
2.5.1).

That first case is withdrawn (owner, 2026-09-25, after using it on a real
phone): row actions open on a tap, on every phone row that has them, so it
no longer departs from 2.5.1. The principle above stands.

## 26. The belt's end-caps stand at the screen's middle (owner, 2026-09-26)

Asked whether "sooner" and "later" should be centred on the band where it
leaves the frame or on the screen, the owner chose **the screen's vertical
middle** ("Centred in the screen"), on the desk, whatever height the band
is at on that side. This overturns #1010's placement (held above the band's
upper edge) for the desk only. The pocket keeps #1035's rule, because its
band is a plate at the top of a page that scrolls, not the whole screen.

## 27. A suggestion opens as a drawer, and rides the belt (owner, 2026-09-27)

**"Let the suggested items open as a drawer like the manifest items, and
then I think we should merge the suggested item screen into the item belt"**
— then: **"the same familiar item belt just with a similar card to the
suggested item screen, but on the belt instead."** And, on being offered a
design first: **"Don't build a mock up - just build it."** #1145.

- **On the desk home** a suggestion row opens in place, exactly as a filed
  row does (#424): the row at rest keeps the hollow mark, the title and the
  `Found in … · renews … · ~£…` line, and loses its inline `Add to orbit` /
  `Dismiss`; the drawer holds the relay's readings with how sure it was,
  when it burns up, the paper it came in (`attached on acceptance`), the two
  decisions (two taps, as before), `copy link` and `review in the belt →`
  (`manage this item →`'s twin). The phone's drawer (round 3) is unchanged.
- **`/item/<receiptId>` is the belt.** The suggestion is seated at the date
  the relay read, among its neighbours in time, as a hollow rock in the
  accent (CON-3's hollow body, in stone); its forwarded paper rides beside
  it, staged, and pressing it opens the reading card's fifth honest state,
  `Not yet in orbit.` (§18's grammar). The card is the amend-then-accept
  card in the belt's card position: on the desk the fields are editable in
  the card with `accept into orbit` / `dismiss`; on a phone the readings and
  the two decisions, with `review & amend →` raising the shared review
  sheet. Accepted, it becomes the new item's seat in place; dismissed, the
  apex moves to the neighbour it sat beside. Only the arrival seats it: a
  filed item's belt carries no suggestions, because the belt is the manifest
  and a suggestion is not in it until accepted.
- **The promise line is cut on the desk too**, extending 10b: the sub line
  says when the suggestion burns up, and `accept into orbit` is the promise.
  `← back to your orbit` goes with the page; the chrome carries the way back.
- The separate suggestion page (`Suggestion.svelte`, `item.css`) and the
  phone's receipt page (`ReceiptPocket.svelte`, round 3 §4) retire.

Calls made by the build without a fresh ruling, for the owner to overturn:
the dismissal's landing (the later neighbour, else the sooner, else home);
the desk drawer's foot wording (`review in the belt →`); the hollow rock's
draw (outline in the accent, 12% wash, no pip); the fifth honest state's
words; the find note's `· 1 suggested`.

## 28. Escape on the dial puts the open row away (build's call, 2026-09-27)

Not the owner's ruling: a call made by the build for #1149, for the owner
to overturn. A planet pressed with Enter opens its manifest row in place
and, by answer 6a, leaves focus on the planet so a second Enter goes to
the item. The row's own Escape (row.js) listens on the row, so a keyboard
user standing on the dial had no way to close what they had just opened.

- **Escape on a dial body closes the lit row, and focus stays on the body.**
  The rule is the kit's own: a sheet hears Escape wherever focus is and
  hands focus back to its opener (sheet.js); here the opener never lost
  focus, so it keeps it. The planet's ring goes out with the row.
- The second-Enter rule stands unchanged. Focus is not moved into the row
  on Enter (that would spend the second Enter on the row's face), and
  Escape is not made page-wide (a sheet's Escape is its own; a page-wide
  listener would race it).
- A reader whose focus is inside the row still closes it with Escape and
  lands on the row's face, as before.

## 29. A signal is its own dashed card, and opens as the desk's does (Fable's call, 2026-09-27)

Not the owner's ruling: a call made by Fable for #1142, for the owner to
overturn. Three looks on the live phone build the same day:

- First: the Home insurance signal opened inside home's signals pen (round
  3 §2) with the kit's opened-row plate — fill, accent rail, 12px corners
  — edge to edge inside the dashed card: **"a card inside the drawer"**.
- Second, with the plate gone but the rail kept: the rail ran down the
  pen's left edge on the dashed border: **"Then you haven't fixed
  anything."**
- Third, the owner set the target from the desk, where the suggestion is
  its own dashed card seated in the manifest (#1145, §27): **"On the
  desktop it's a dashed line that expands to a solid blue line. On
  mobile, it's a dashed line with a random solid blue line with too much
  line weight."**

The ruling follows the desk:

- **Each signal is its own row-card, as the manifest's rows are.** Under
  32px of clear sky and the `SIGNALS` caps head, drawn on the sky as
  `NEEDS ATTENTION` is, a suggestion wears the dashed accent pen at rest.
  Opened, that same outline turns a thin solid accent line — the same 1px,
  nothing heavier — round the face and the drawer together, with no line
  between them, as the desk's row and `.itemview` join. **No rail**: a line
  along an outline is a card edge, and nothing on a phone signal may look
  like one. The plate under the face and drawer is the manifest rows' own.
  The mail summary row (`reading 1 · 2 couldn't be read`, `inbox →`,
  answer 12a) wears the manifest's plain hairline: it is not a proposal.
- **The whole outline goes solid, which is one step past the desk's
  code.** On the desk the opened row's own face keeps its dashes, turned
  accent (`home.css`, `.desk .item.suggest.open`, #1145), and the drawer
  that opens under it (`.itemview`) wears a solid accent outline: that is
  the "dashed line that expands to a solid blue line" the owner saw. On
  the phone the face and the drawer share one outline, so the whole of it
  turns solid, as the owner asked. If the desk's face should go solid
  too, that is a one-line desk change for its own issue, not made here.
- **Nothing else moves.** The row's panel, `Add to orbit`, `Dismiss` and
  `review & amend →` (raising the shared review sheet), the count bead,
  the north star's stations and the foot pad are as round 3 §2 has them.
- **Overturns, for the pen only:** round 3 §2's "the break is a pen" —
  one `.p-card.proposed` holding every signal with its caps head inside,
  rows as transparent card rows with hairlines between, the per-row
  dashed border (`.pk-sugg .p-row`) gone, and "the open row keeps its
  accent rail". The break survives as the 32px gap and the dashed
  outlines against the manifest's plain ones; the per-row dashed border
  returns because it is what the desk draws, on the owner's own
  direction.
- **The rail goes from every opened row on the phone, at the kit level
  (owner, 2026-09-27).** Asked whether the blue side line should also go
  from opened manifest items such as Boiler service, to match the desk:
  **"yeah why not."** So `Row.svelte` and `kit.css` draw no inset accent
  rail on the opened face or its panel anywhere — home's manifest,
  household members, the inbox, settings, administration, create, the
  item page — and a row with an outline of its own (the manifest's
  hairline, a signal's dashed pen) turns it the desk's thin solid accent
  line; a row on a card's glass keeps the plate and nothing else marks
  it, as review round §1.1's plate did on the household card. This
  overturns review round §1.1's "the same accent rail" for the phone.
- **Not chosen:** the first cut, `4a933b3e`'s "no plate in the pen" (the
  rail on the pen's edge was the second look above); a dashed accent
  outline when open, the desk's literal code (the owner asked for solid);
  a thinner or shorter rail (any rail along an outline is the fault); and
  raising the review sheet from the face instead of opening in place
  (overturns round 3 §2 and §27, and puts a decision behind a second tap).
- **Left as it is:** the desk suggestion card and the desk's open item.

## 30. The desk search field's focus ring has rounded ends (owner, 2026-09-27)

On the live build of #1057 the owner asked: *"I would like the search box to
have rounded ends please."* The box they saw is the focus ring #847 gave the
field. It is now a pill: the outline takes a full radius, and the hairline
under the text is hidden while the ring shows, since a bottom border under a
full radius bends into a curve. At rest the field is unchanged: a hairline
under centred type, no box.

## 31. Searching unrolls the year (owner, 2026-09-27)

Round 1 of #1161 drew three desk searches (`design/v19/search/round-1/`):
A lifts the built palette above the field as bare rows; B lights the
matching planets on the dial and hangs the chart's callout on the top
match; C dissolves the ring on focus and draws the year as a line above
the field, with the matches standing on it as their own planets at their
due dates. The owner chose C: *"Great job Fable! Three really cool
options, but I think the one that's going to give us the most going
forward, has to be C - unrolled!"*

What is fixed by that choice: the field stays where §3 put it, with no box
and no icon; results never go below it; the ring gives way to the line on
focus and comes back on blur (POL-8's own dissolve); a match is drawn by
the same code and tokens as its planet on the dial; matching stays
`pocket-search.js`'s, shared with the phone. Round 1's B survives as a
feature idea (search that lights the dial); A is the fallback that was not
needed. The build brief is `design/v19/search/round-1/BUILD.md`.

## 32. The pocket cut of the one-take film (Fable's call, 2026-09-30)

#1083's build notes (`design/v19/tour/round-8/build-notes.md`) translate the
desk's one-take film (§23) to the pocket dialect. No verdicted design round
first (owner, 2026-09-30): the desk film is precedent and this is a
translation, not a new design; the owner reviews the built pocket film.
Round 8 (`design/1083-tour-pocket`, 2026-09-24) drew the cut and the owner
answered its three questions on 2026-09-25 (1a, 2c, 3b — see the issue).
Calls below are Fable's own, made while writing the build notes, each with
its reason:

- **The transport is 64px tall with 12px type**, not round 8's 60px/9.5px,
  because the kit's own type floor is 12px and the pill is drawn on the kit.
- **The twelve chapter ticks are painted marks, not buttons**, on the
  pocket: twelve 44px hit boxes cannot fit a 250px rail without lying about
  their hit box, so the rail itself is the one slider target and the
  keyboard route the desk's tick buttons were.
- **The transport moves between its three places by a fade, never a
  slide.** A pill sliding across a rising sheet clashes with it by
  definition; the clash sampler is what decides, and a fade cannot clash.
- **Chapter 2's recurrence beat is dropped on the pocket.** The pocket form
  only renders "comes round" once a kind is really chosen, and really
  choosing one dirties the form, so `/create`'s "Leave without adding?"
  sheet would block chapter 3's `setScreen("/home")`. The one place the
  pocket plays fewer beats than the desk; a product change could let it
  come back (#1083 §11).
- **A sky line** (a callout whose subject is the dial or a body on it)
  anchors to the household's own sun, side `bottom`, `dy: 30`: it sits in
  the dial's lower half beneath the household's name rather than over the
  bodies, since the pocket dial has no empty quarter to put a line in.

**Corrections on the owner's iPhone (Fable's calls, #1174 and #1175,
2026-09-30).** The built cut passed every Chromium check and broke on the
phone. What changed, and why:

- **The film's marks follow the page.** Rings, typed lines and the callout
  re-measure on scroll and resize (as the veil's holes always did), so a
  screen scrolling under the film — a `goto` into the band, chapter 4's
  manifest, a row opening, a browser bar collapsing — never leaves a
  spotlight where a control was. A jump or a stop puts the page back at the
  top, where every chapter opens.
- **The film's own scrolls are instant or on its clock**, never the page's
  smooth scroll: chapter 4 glides on a tween over `T.scroll`, and a `goto`
  scrolls its control in at once, so the next beat measures a page that has
  arrived.
- **`unread()` is marked as the film's own Escape**, as `close()` always
  was. Unmarked, the transport stopped the film at chapter 8 on both
  dialects (a regression in #1083, which moved the dispatch to the
  document).
- **Only what a reader can see is lit** (`visible`): chips scrolled off
  the strip and captions of papers rolled off the sky are scenery, not
  spotlights. On the pocket a paper's whole caption seat is ringed once,
  not each of its two lines; the read prefers a paper that is out and falls
  back to the first paper the belt holds, as the desk always has.
- **Chapter 5's reminder line is pinned to the dial's top** under the
  chrome (round 8's toast position) rather than flipped under the dial.
- **Chapter 6 rings the pocket relay's own address card**; the desk
  `.relay-card` is a 0x0 box on the phone since the relay got its pocket
  dialect.
- **Chapter 7 waits for the pocket inbox to draw its lanes**, and drops the
  orb's line before the hatch rises so the docking pill has nothing to land
  on.
- **The pill and the callouts blur with `-webkit-backdrop-filter` too**:
  iOS Safari before 18 knows only the prefixed name, and without it both
  were see-through boxes with the page's words showing through their own.
- **The first-run create card takes the door's own phone column** (#1175,
  door-phone.css's `.ringcard`): the login ring at its station holding the
  question "Name your first system", the fields beneath, the act a
  full-width pill, the ring closing while you type — because a 500px ring
  cannot hold a 300px card on a 390px screen. The desk is untouched.
- **The phone in WebKit is now a check** (`pocket-webkit`,
  `web/tests/fidelity/tour-pocket-webkit.spec.js` and
  `pocket-create-ring.spec.js`): the film played through and every mark
  held at two widths, and the create card's ring, in Safari's engine, run
  by CI's `fidelity` job.

Both new phone strings (owner's 3b, and the belt's label) are recorded
where they are said, `chapters/08-the-belt.js`; no other copy changed.

**Round 3 on the owner's iPhone (2026-10-01; owner's 7a and 11, calls by
Opus 5.5 finishing Fable's round, #1174).**

- **The play bar is always in front (owner's 7a).** On the phone it stays
  at full strength while the film plays and after it ends (no 38%/16%
  recede). Its ground is the pack's `--panel-raised` laid over the pack's
  `--bg`, so it is opaque over the veil, a sheet or a light page, with the
  kit's lifted-row shadow (`0 10px 28px rgb(0 0 0 / .35)`). Chapter name
  and clock step up from `--ink-quiet` to `--ink-mid` and the rail from
  `--line-soft` to `--line`: over 5:1 on every pack. No blur, because
  nothing shows through. Its places, docking and round 8's fade between
  places are unchanged. The desk pill is unchanged.
- **Veil depth stays at the ratified 0.62.** The veil now really cuts its
  holes: the CSS `mask-image` data URI never did in any engine (an image
  mask works on alpha, and the black hole shapes were opaque), so every
  lit control sat dimmed under the veil. The veil is an inline SVG
  `<mask>`, with no image to decode. Holes open and close on a 180ms fade,
  and rings fade out over the same 180ms instead of snapping.
- **The page under the pocket film takes no touches while the film runs.**
  A clear pane under the pill catches them, whether the film is playing or
  paused, and goes when the film ends or is stopped. A tap on /create's
  "suggestion" chip had removed the field the film named next, and the
  film stopped itself. The desk is unchanged.
- **Every screen the film walks to opens at its top**, as a jump already
  does.
- **The check** (`tour-pocket-webkit.spec.js`) plays under normal motion at
  430x932 end to end, and at 390x844 and 360x780 through chapter 3. It
  includes a reader's tap. It asks that the clock keeps moving, that the
  pill is in front, never faint and its readout at 4.5:1, that no hole or
  ring snaps, and that at every held mark the lit control is not dimmed.

**Round 5 on the owner's iPhone (2026-10-01; owner's decision on the danger
ring, calls by Opus 5.5, #1174).**

- **Chapter 4 stages example rows on a new household.** No first-run data
  is seeded, so a new household's pocket manifest is empty and chapter 4's
  two lines pointed at blank sky. Round 8's pocket one-take holds three rows
  at this mark. Where the pocket manifest has no "Needs attention" row, the
  film draws its own: a "Needs attention" header and the mockup's three rows,
  nearest first (Gutter clearing T+16d, Car MOT — Volvo V60 T−16d, Boiler
  service T−22d), with dates counted from today. Each row's meta line opens
  with "example" in the accent. The rows wear the real row's solid hairline,
  not the dashed pen, because a dashed row means a suggestion on the
  pocket. They fade in before the scroll and fade out once the page is back
  at the top. They are gone at the chapter's end, and on a jump or a stop,
  and are never written to the account. A household with rows of its own
  sees those instead. The desk is unchanged. On a new household it already
  shows its "TODAY" header and "nothing scheduled", but its row line points
  at nothing (follow-up).
- **The danger ring pulses red in chapter 5 (owner's decision).** "Time
  runs" is where the film shows the danger zone: a body walks in toward the
  sun. From the moment the body lands until the chapter ends, the film lays
  its own ring over the dial's r=62 circle, on the desk and the phone. The
  ring is a solid `--overdue` line, 2.5 units wide, and the zone is washed
  in the same red at 14%. Every 1.4s the line dips to 55% and back, and a
  second red ring swells to 1.22x and fades. The pulse runs on the film's
  clock, so it pauses and stops with the film. Under reduced motion the
  ring is steady and fully red, with no pulse. Each pack's own red is at
  least 3:1 against its ground: about 3.7:1 on dawn and clouds, 7:1 on the
  dark packs. The ring is drawn under the bodies and the sun.

**Round 6 on the owner's iPhone (2026-10-01; calls by Opus 5.5, #1174).**

- **Chapter 8 plays on through a household with no belt or no papers.**
  The film stood still at 1:56. On a household with nothing in it the
  phone has no body to open, so the film walks to /item, which shows the
  empty household's card, and waited 12 seconds for a belt that is never
  drawn. Then it stopped itself at 2:09, at a preview sheet that no paper
  could open. A household whose items carry no papers stopped there too.
  Now the empty household's card counts as /item having arrived. The
  preview sheet is required only when a paper was opened, and is then
  waited for, in case a phone raises it after its 300ms. The desk is
  unchanged.
- **What chapter 8 shows a new household** was left open here, and is
  settled in the addendum below.
- **The check** fails on any wait for the page that runs out (the film
  records each one), and plays chapters 7 to 9 on an empty household at
  all three phone sizes, and on a household without papers at 390x844.

**Round 6 addendum, 2026-10-01: chapters 8 and 9 without papers (Fable's
call, built by Opus 5.5, #1174).**

- **Where no body carries a paper, chapters 8 and 9 open no item and
  point at nothing.** That covers a household with nothing in it, and one
  whose items carry no documents. Desk and phone alike.
- **Chapter 8 stays on the sky.** With the sun ringed, it reads "Every
  body carries its documents in a belt around it." and then "The belt is
  what you have attached to it." over the dial. The third line, about
  reading the page, is dropped, because there is no page to read.
- **Chapter 9 reads "MOT passed — mark it done and it swings back out to
  next year." over the dial,** with the sun ringed and no press. Its
  second line, and the drawn body swinging back out, play as before.
- **A household with a body carrying a paper plays both chapters exactly
  as before.**
- **How the film knows.** It asks the sky once, after home's own read has
  landed and before the film is measured: is there a body with documents?
  (`data-docs` on the desk, `data-papers` on the phone.) The answer holds
  for the whole run, so the chapter markers match what plays.
- **The film is shorter on this path.** Phone: 3:02 with normal motion,
  1:56 reduced (3:20 and 2:05 with papers). Desk: 3:00 and 1:56 (3:17 and
  2:07).
- **The check** plays chapters 8 and 9 on an empty household at 390x844.
  Every line must point at something on the screen, and no item may be
  opened.

## 33. The play bar's Stop becomes Skip, and the bar leaves (Fable 5.1, 2026-10-02)

The owner asked: *"The tour play bar needs a way to close it, and cancel/skip
the tour."* (#1190.) The bar's square Stop is now a cross, labelled "Skip the
tour" — the same control, same slot, same hit target, pressed or Escape ends
the film exactly as Stop always did. The bar then fades out and the film is
destroyed shortly after; a natural finish holds the bar at full strength for
3s first, then leaves the same way. This supersedes round 5's "the stopped
and ended state keeps the 16% ghost" (§32's round-5 text above): the ghost is
retired, because "Watch the tour" (#1189) now does its one job. Round 5's and
round 8's own READMEs (`design/v19/tour/round-5/`, `design/1083-tour-pocket/`)
are left as written; this entry is the record of what changed since.

## 34. The belt retires: home's drawer holds everything (owner, 2026-10-08)

Rounds 1–3 under `design/v19/belt-purpose/` (#1304), each README holding the
verdicts verbatim. Round 1: **"objectively I think the no belt at all version
is simpler and easier to use."** Round 3 (F,
`round-3/f-preview-beside-tracked.html`): **"approved. Very good."**

- **Home's item drawer holds everything** an item has: its fields, notes,
  documents and actions, on desk and phone alike. Notes sit above documents.
- **The preview opens beside the drawer** on a wide screen, its top level
  with the item card's top, moving with it on scroll and staying in view
  beside a card taller than the window. A press anywhere off it removes it at
  once, no fade. Under 1200px it is the phone's bottom sheet. Pressing the
  page opens the reader over home.
- **The foot row:** the four pills (snooze, complete, attach a document,
  retire) centred, no "actions" heading; the pencil (edit) and chain link
  (copy link) as 32px round glass icons at the row's right end.
- **Editing happens in the read view's own rows**, no form: same labels,
  right-aligned mono values, only the value live; save and cancel replace
  the pills.
- **No dropdowns and no typed date** (owner, on round 3): *"I don't like
  these as drop downs very much"*; *"typing the date isn't acceptable. We
  need a beautiful calendar picker to use with a mouse."* Settled in rounds
  4–8 (final: `round-8/m-colour-per-option.html`, "approved"):
  - **The chooser beside.** Pressing the due date, section, type or orbital
    period opens a chooser card beside the drawer, where a document's
    preview stands, in the accent outline the open item card wears; the
    drawer's rows never grow. On a phone it is the bottom sheet.
  - **The date:** a month calendar in that card, the due day filled, today
    ringed, the foot reading the day under the pointer with its T-minus.
  - **Section and type:** tiles, each choice its own glass tile in a grid,
    not a list of words (*"visually more taxing"*), with no marks and no
    counts.
  - **Orbital period:** the repeat band stood on end, six equal cells from
    once to 2 years, the chosen one filled, its next date read beneath.
  - **A colour per section and per type** (*"Over time users would
    associate colours with specific type/sections"*): the tile is washed
    and edged in it, filled when chosen, and the same colour marks the
    section and type words in the drawer and the section word on manifest
    rows. Never on the dial, whose colours mean urgency.
- **`/item/<id>` retires**: mothballed, with its links redirected to
  `/home?item=<id>`. This supersedes §27's "`/item/<receiptId>` is the
  belt": a suggestion is reviewed in its home drawer.
- **One search, one code path**, shown the same on home and wherever
  documents are (#1318).
- Scope: v0.3, after the door batch lands.

## 35. The dial drops its type marks; only the suggestion keeps one (owner, 2026-10-08)

On round 5's type chooser (#1304): **"Not sure I love these weird little
symbols at all, anywhere tbh."** — **"It makes the dial overly complex and
adds little value."** — **"The only useful one is the suggestion."**

- The dial's bodies lose their type faces: no crescent (inspection), no
  core (renewal), no dashed ring (expiry). Every filed item's body is
  plain, as a service's is now.
- The chart key loses its four type rows. It keeps the suggestion row
  ("suggestion — not yet accepted"), and the suggestion keeps its hollow
  accent body on the dial.
- Nowhere else draws these marks, the item chooser included (round 6).
- Type stays an item field; only its picture goes.

## 36. The tour is parked: it never starts, on any platform (owner, 2026-11-01)

On #1254 (weak steps, imaginary fields on desktop): **"I'm loathed to spend
too many tokens on this.. we've simplified Orbit significantly and I'd
rather let users figure it out than burn tokens over it. We'll just stop
the tour triggering ever, on any platform and come back to it in the future
if that sentiment changes."**

- The first-run tour never starts by itself: `trigger.js` does not play on
  the first visit to home, on desk or pocket, whatever `tourSeenAt` holds.
- The "Watch the tour" entries (settings, the pocket hatch, home) go too
  while it is parked (lane call, 2026-11-01): a manual way into a tour the
  owner has judged not good enough would show the broken steps. The code,
  the chapters, the round-5 design and the tests of the chapters' copy stay,
  so it can come back unchanged.
- #1516 (phone overlaps in the tour) is parked with it: nothing shows the
  tour, so nothing overlaps.

## 37. Distance from the sun is a log scale: close-up 14 days, horizon 365 (owner, 2026-11-01)

On #1464, after trying the round-4 tuner
(`design/v19/home-sun/round-4/g-log-tuner.html`): **"For the log scale, 14
days/365 days should be the default."**

- Radius = 62 + 104 · ln(1 + d/14) / ln(1 + 365/14) for d days until due.
  Roughly the next fortnight takes the inner half of the sky; a year out
  reaches the rim (r = 166).
- Further than a year sits on the rim, spread by bearing: nothing leaves the
  sky. Overdue items mirror the curve inward toward the event horizon
  (r = 24), as today.
- The two numbers are constants in v0.3.7. Whether they become a household
  setting is not decided. (Corrected 2026-11-03: this said v0.3.4; the sky
  moved to v0.3.7 after two hotfixes and the testing release, #1653.)

## 38. Planet size is a per-user choice, cost or importance; the "weight" palette retires (owner, 2026-11-01)

Shown the two round-4 palettes, the owner first asked why both could not
stay user-selectable, then: **"I think importance as size is best
actually"**, **"Let users decide what the size shows then, cost or
importance"**, **"Weight is not a good approach. Stick to size and colour.
Size is either cost or importance."** On what happens to the other
quantity: **"just don't show the cost if the user selects importance for
size, and visa versa."**

- One per-user setting: planet size shows cost (the sky's first law,
  decision 1) or importance (three sizes). The other is not drawn on the
  sky at all; the item card and drawer still print both.
- The default is cost, so nothing changes on upgrade. Lane call, recorded
  on #1463 for the owner to overrule.
- Neither round-4 palette ships: no "weight" (faded or ringed planets), no
  importance hue. What colour means is a separate decision (the owner:
  "Colour is the type"; which type is being settled on #1463).
- Importance itself stays as decided (7a): three levels, existing items
  read "importance not set".

## 39. Planet names show up to a per-user number of days (owner, 2026-11-01)

Offered off / near only / all, the owner chose finer: **"we could have this
as a far more granular slider, and let the user set the # of days. under or
equal to = label shows, over = hidden label."**

- One per-user setting, in days. A planet due in that many days or fewer
  shows its name; one due later hides it. The top of the range means every
  name; zero means none.
- The default is 30 days, the round-4 "near only" ring. Lane call, recorded
  on #1461 for the owner to overrule.

## 40. Sections are the categories; the type picker goes (owner, 2026-11-01)

On #1466, the owner chose 6a over editable item types.

- The item form no longer asks for a type (renewal, service, inspection).
  It asks how the item repeats, which is all the type ever decided.
- Grouping is by section, which households already name and order
  themselves. No new category object.

## 41. Planet colour is the item's section colour; types are gone (owner, 2026-11-01)

Verbatim: **"Size: Either cost or importance, it only shows one or the
other, no labels for importance or cost when it switches one way or
another. It's a simple choice from the user. Colour - the user selects the
colour for a section, the planet is the section colour for that item.
'Types' are gone."**

- Each section has a colour the user picks; every planet wears its
  section's colour. The urgency tones (green, blue, amber, red by days
  left) leave the sky; distance, the rings and the event horizon say how
  soon.
- Size shows cost or importance, one per-user switch, nothing drawn or
  labelled for the other, and no legend or caption when it changes.
- Item types (service, renewal, inspection) are removed as a concept, not
  only hidden from the form (#1466, 6a). The item asks how it repeats.
- Amends decision 1 (size = cost becomes a choice) and the colour law of
  decision 3; decision 38 stands for size.

## 42. The what's-new notice: one glass card, dismissed once (owner, 2026-11-01)

Round 5 direction J (`design/v19/home-sun/round-5/j-whats-new.html`), the
owner: **"14a looks fantastic, great job."**

- Desk: one rectangular glass card centred over the dimmed sky, max 460 px,
  the ring card's glass without the ring. Eyebrow `WHAT'S NEW · ORBIT
  <version>`, heading "New in this release", bullets with a bold lead and
  one sentence. Administrators get a divider and `FOR ADMINISTRATORS` in
  the same card, never a second pop-up.
- Phone: the same content as a bottom sheet with the app's handle and
  radius; footer pinned, "Got it" full width, the quiet link above it.
- Footer: "Got it" and "All release notes". No close cross, no "remind me
  later", no checkbox. Dismiss, Escape and the scrim all record the version
  seen.
- Build tweak: keep the planets faintly readable through the glass on desk.
- The mock-up's words are draft; the release notes file carries the real
  copy (#1618).

## 43. No native form pickers anywhere (owner, 2026-11-01)

Shown the desk Add form's browser-drawn date picker on the review bed:
**"I thought the point was we were not using the native forms like this
anymore."**

- No `<select>` and no `<input type="date">` in the app. Every choice is
  Orbit's own control: the chooser card's calendar, repeat band, pick-list
  and tiles (#1319, #1338), and the reminder chips of phone Add.
- Remaining native controls at the time of the ruling, all in #1468: desk
  Add's key date, recurrence and reminder; arrival's time zone and
  currency; administration's mail provider profile.
- Guarded by a test over `web/src` with an allow-list that starts empty.

## 44. The same job is done the same way on every screen (owner, 2026-11-01)

After decision 43: **"Ok, well the whole app needs a consistent
experience."**

- One control per job, desk and phone alike. Choosers are Orbit's own and
  open in the chooser card: calendar for dates, repeat band for
  recurrence, tiles for sections and short lists, pick-list for long
  lists, and a new reminders body of day chips. Money is one typed field
  with the currency prefix; small counts are the − / + stepper; yes/no is
  one switch; a destructive action is one two-tap arm, with
  type-the-name only for deleting a household or the instance's data.
- Text fields stay the kit's inputs: the browser draws no pop-up for them.
- No hover tooltips: a label the eye can see, or an aria-label.
- The inventory and the standard per job are on #1624; #1468 is the first
  slice (the native pickers). A guard test keeps strays from returning.

## 45. One layout switch for the whole app: 840 px wide, 480 px tall (owner, 2026-11-01)

On #1382, offered one rule, today's two, or a touch test: **16a**.

- The phone layout when the window is under 840 px wide or under 480 px
  tall; the desk layout otherwise. Material's window size classes, which
  Apple's size classes match.
- Door, goodbye, home and every page use the same pair of values. The
  door's 600 px (decision 3c, #1371) and the app's 900 px both go.
- No user-agent or device sniffing, and no pointer test: Orbit has two
  layouts, so width alone says which fits.
- Recorded in an ADR when built.

## 46. One place for mail settings (owner, 2026-11-01)

Setting up mail on a live install: **"And why are there two places to set
email settings. It should be one."** Overrules ADR-0017's "SMTP stays as it
is" (2026-08-13).

- Outgoing mail moves onto the administration screen beside the mailbox,
  defaulting to the same account, its password encrypted like the
  mailbox's. `SMTP_*` settings are imported once on upgrade and then
  retired, as `IMAP_*` were. #1629.
- Widened the same day: "The whole email setup really needs rework to be
  better laid out, and clearer. The whole process needs review, and
  everything should be set from the UI, not the .yml." A guided setup and
  one status card, designed in a mock-up round (#1629).
- Provider help is the provider's own article, linked from each setup step;
  Orbit writes no provider-specific guidance (owner, same day: "provide
  links to common provider's own knowledgebase articles (we won't write
  guidance ourselves though, for specific providers)"). Links kept in one
  data file, checked nightly.
- Each test sits on the step it proves, with its result beside it, and a
  step's Next waits for its test to pass (owner, same day: "show the
  relevant 'test it work buttons' along the way, at the right points").
- Setup tests diagnose in layers (name lookup, connect, TLS, protocol,
  sign-in, folder, round trip) and say which failed, what it usually
  means and what to do, in plain words (owner, same day: "for our setup
  tests to try and figure out what the exact error is, and communicate
  that clearly to the user").

## 47. An administrator is a member too: the relay is theirs as well (owner, 2026-11-01)

Seen on a live install, where the owner's own administrator account had no
relay: **"Yeah that's a critical bug. Most installs will have one admin and
one user, in reality."** and **"The admin will be one of the key actual
users."** Overrules the rule, kept since mail-in's first slices, that an
instance administrator has no private mailbox.

- An administrator gets a relay address, a sending-address check and a
  review queue exactly like any member. Reviewing and filing still need a
  real household membership, as for everyone.
- Being an administrator gives no sight of anyone else's mail: each queue
  stays its owner's alone.
- Critical: on most installs the one administrator is the main user, so
  without this nobody can use mail-in. #1632.

## 48. A hotfix train runs no browser or stack checks (owner, 2026-11-01)

On the first hotfix (#1632): **"hotfix should have zero browser checks, it
should have fast checks, functional review, and possibly some other very
quick checks"**, and of the acceptance stage, **"I don't think most of this
needs to run?"** Amends the rule that a `hotfix/*` push runs the same gate
as a `preview` push (docs/releasing.md; CI `browser_gate`, #1186).

- A push to `hotfix/*` runs: classify, the fast stage, the policy stage,
  the integration suite, the image build, the image supply-chain scan,
  the local-only smoke (Chromium, three minutes: proof the image starts
  and signs in; owner: "Maybe the local smoke?"), then record, sign and
  publish. Nothing else. About 30 minutes on the last train's timings.
- Also runs: the launcher archive build (publishing needs it) and the
  launcher install check, which shares that job's rules and finishes
  beside the integration suite at no extra time (decided in the build,
  2026-11-01, so the owner can overrule).
- Skipped on that push: the four full smoke suites, both visual gates, the
  install acceptance stack and the repair journeys. The merge request into the hotfix branch and the ordinary
  `preview` train are unchanged.
- Why: a hotfix is one small change on a release the full gate already
  passed; the browser and stack jobs took 28 to 38 minutes each on the
  last train and prove the whole app again, not the change. The owner's
  acceptance of the patch preview on a live install is the browser check.

### Amendment to 48 (owner, 2026-12-09, #2066: a hotfix may go through `preview`)

Decisions 70a and 71a (notes 83418 and 83436), with the ruling note 83438. This
supersedes the earlier options A to C (note 83150).

- A `hotfix/*` merge request into `preview` runs a short gate: `build_image`,
  `gitleaks`, `private-details`, `smoke_local_only` and `hotfix_tag_free`.
  `release_readiness` stays promotion-only, and `slow-gates-green` is not
  relaxed for `dev` into `preview`. The owner merges by hand.
- The `preview` push after that merge skips what the hotfix branch already
  proved, but only when the merge's second parent has an identical tree, an
  image from a `hotfix/*` branch, and evidence the unchanged verifier accepts.
  `gitleaks`, `private-details` and `flake_check` are never skipped.
  Any doubt runs the full lane. No new evidence is signed and no `sha-<merge
  commit>` tag is made.
- Stable promotion walks identical-tree second parents, at most three hops.
- The `preview` into `dev` back-merge runs the browser and acceptance suites
  when it is not empty; a failure opens its own issue for the back-merge, not the nightly's.

## 49. One card for every mail Orbit sends (owner, 2026-11-07)

Mock-up round `design/v19/mail/round-4/` (direction L): the ratified
invitation card (round 3, G) becomes the template for all twelve mails Orbit
sends: sending-address check, could-not-match, review available, reminder,
reminder expiry, sign-in approval, set password, reset password, key locked,
key restored, and the two administrator alerts (scanner down, import not
undone). Owner: **"9a everything else is great."**

- One renderer, five slots: headline, body, optional button, optional facts,
  footer. Everything above the headline is fixed.
- Every footer ends "Orbit at {host}, run by a household, not a company."
- Links only in the button and in the plain-text part; no "copy this into
  your browser" line.
- The administrator alert is the same card: no red, no banner; the facts
  block carries what, since when, where, and what Orbit did.
- The plain-text part of every mail is unchanged.
- Key-locked and key-restored go to the operator alert address only; members
  get no mail and see the in-app locked screen.
- Wording is #1648; the look is #1421. The twelve texts are posted on those
  issues.

## 50. Mail is set up on one card (owner, 2026-11-07)

Mock-up round `design/v19/mail-setup/round-1/`, direction J. Owner: **"One
card is better."** Settles #1629 ("why are there two places to set email
settings. It should be one").

- The Administration card "Mail machinery" becomes **Mail**, with two halves
  in a fixed order: **Mailbox** (where members' forwards arrive; the card as
  built today) then **Sending** (how Orbit sends; new). The two tests keep
  their #1627 names, `mailbox test` and `outgoing mail test`, with their
  buttons in the card head.
- Sending defaults to **the mailbox account**: same host login, the mailbox
  password reused, the server worked out from the mailbox's provider and shown
  read-only. **Another account** is the choice, not the start.
- **Verify and save**: the editor signs in to the server before storing
  anything; the password is never shown again. Inline form on the desk, sheet
  on the phone.
- Not set up: the Sending half says Orbit can't send invitations, reminders or
  address checks until sending is set up, with a `set up sending…` button.
- An upgrade imports `SMTP_*` once, encrypted, so reminders keep going with
  no operator step; the card then shows a calm notice until the lines are
  gone. Per decision of 2026-11-03 (on OIDC settings; applies to any setting)
  Orbit removes the lines itself: the launcher, which owns update and repair,
  strips them after the import (cross-repo issue).
- The direction not taken, K (two cards side by side), read as two places
  again on the desk.

## 51. Unchecked extra sending addresses: 14 days, and their mail waits (owner, 2026-11-07)

Settles #1650 session question 4; overrules the 30-day life in note 54553.
Owner: **"Yes, remove it after 14 days. If the user sends any valid mail to
the address before it's verified, send another email asking them to verify
the address. Mail received from an unverified address is unable to be added
to Orbit, until it's verified. The add to Orbit button is shaded out and a
warning somewhere appropriate says 'Please verify sending address'."**

- An extra sending address the member never checks is removed **14 days**
  after it was added; its row says `unchecked · removed in {n} days`.
- Mail from an address on one member's list that is not yet checked is kept
  in that member's inbox, in the review lane, and cannot be added: `Add to
  orbit` is shaded with "Please verify sending address" beside it, desk and
  phone; with three days or fewer left, "Please verify sending address. This
  mail goes in {n} days." ("1 day" on the last). The server refuses the add
  with 409 `sender_unchecked`. Once the address is checked, the mail is
  addable with no other step; if the address is removed, its mail goes too.
- Each such arrival sends the check email again, inside the existing
  per-member limit. "Orbit couldn't match your message" goes only to an
  address on nobody's list.
- Decided in the build, for the owner to overrule (notes 55316, 55326): an
  unchecked address listed by two or more members holds mail for nobody (it
  is treated as on nobody's list), so one member never sees another's mail
  and nobody can get the owner of an address to click a check for them.
- Decided in the build, for the owner to overrule (note 55373): the check
  mail for an extra address says it "cannot be added to Orbit" until checked
  (the inbox card's own wording follows in #1648); no check mail goes while
  the member has paused collection; at five addresses the limit answers before
  "unavailable"; held mail has no "review & amend"; held mail expires when its
  row is removed; held mail is stored with no attribution (`attributedBy`
  null), even once its address is checked.
- Decided in review (#1650): the five-a-day limit counts per member in a send
  log that removing or sweeping a row does not touch; a held arrival sends no
  new check while one sent inside 24 hours is still good; if the sign-in
  address changes to one already listed as an extra, that row becomes the
  seeded one.
- Recorded in ADR-0017's amendment of 2026-11-08 (#1650).

## 52. Administration is a side list with one section open (owner, 2026-12-21)

Settled in two mock-up rounds (#2131). The owner found the screen "very
cluttered" and wanted it "simpler, more user friendly. Clearer"; "106a" chose
the side list and "107a" ratified it for building. Build from
`design/v19/administration/round-2/ae-side-list.html` and its README.

- Screens covered: administration on desk and on phone, every scene of
  round 2. Settings is not part of it and does not change.
- Five sections: People, Systems, Mail, Documents and This Orbit. The desk
  shows them down the side with one open; on a phone each is its own page.
- One line under the title says whether everything is working. What needs the
  administrator comes first in one block, each with one button: amber can
  wait, red can't. A setup or not-read problem is not repeated on a page that
  already shows it.
- A person's actions show once that person is opened, each with a line saying
  what it does. Dangerous actions stay quiet until pressed and keep their
  second, confirming press.
- Nothing an administrator could do before is lost: rare actions and
  connection details are folded away.
- Decisions 46 and 50 (one place for mail, one card to set it up) and 19 (the
  typed name to delete) still hold inside the new layout.
- The nine-card administration layout is superseded.
- Approved by the owner as built, 2026-12-22 ("110a").
