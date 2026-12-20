// Writes the scene files, and copies the shipped stylesheets they stand on
// into kit/ as they are. Run from anywhere: node build.mjs
import { copyFileSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
const web = path.resolve(here, "../../../../web/src");

// ── the kit: shipped files, unchanged ──────────────────────────────────────
const shipped = {
  "packs.css": "lib/packs.css",
  "atmosphere.css": "lib/atmosphere.css",
  "pocket-tokens.css": "lib/pocket/tokens.css",
  "pocket-kit.css": "lib/pocket/kit.css",
  "inbox.css": "routes/inbox/inbox.css",
};
for (const [name, from] of Object.entries(shipped)) copyFileSync(path.join(web, from), path.join(here, "kit", name));
copyFileSync(path.join(here, "kit-src/round.css"), path.join(here, "kit/round.css"));

// ── the sky: PageSky's recipe (lib/sky.js: seededRng, TILED_LAYERS, TILED_SEED) ──
function seededRng(seed) {
  let s = seed % 2147483647;
  if (s <= 0) s += 2147483646;
  return () => (s = (s * 48271) % 2147483647) / 2147483647;
}
function tiles(width, height) {
  const rng = seededRng(17170812);
  return [
    { count: 95, rMin: 0.4, rSpan: 0.5, oMin: 0.12, oSpan: 0.23 },
    { count: 46, rMin: 0.8, rSpan: 0.7, oMin: 0.3, oSpan: 0.4 },
  ].map(({ count, rMin, rSpan, oMin, oSpan }) => {
    let out = "";
    for (let i = 0; i < count; i++) {
      out += `<circle cx="${(rng() * width).toFixed(1)}" cy="${(rng() * height).toFixed(1)}" r="${(rMin + rng() * rSpan).toFixed(2)}" opacity="${(oMin + rng() * oSpan).toFixed(2)}"/>`;
    }
    return out;
  });
}
const [far, near] = tiles(1600, 1000);
const [pfar, pnear] = tiles(400, 850);
const deskSky = `<div class="sky" aria-hidden="true"><svg viewBox="0 0 1600 1000" preserveAspectRatio="xMidYMid slice">
<g class="far" fill="var(--star-far)"><g id="fartile">${far}</g><use href="#fartile" x="1600"/></g>
<g class="near" fill="var(--star-near)"><g id="neartile">${near}</g><use href="#neartile" x="1600"/></g>
</svg></div>
<div class="vignette" aria-hidden="true"></div>`;
const pocketSky = `<div class="p-sky" aria-hidden="true"><svg viewBox="0 0 400 850" preserveAspectRatio="xMidYMid slice">
<g fill="var(--star-far)">${pfar}</g><g fill="var(--star-near)">${pnear}</g>
</svg></div>
<div class="p-vignette" aria-hidden="true"></div>`;

// ── the data story: the Harlow household, on the fixtures' day (13 Aug 2026) ──
const RELAY = "ned-k7f2m@in.orbit.harlow.example";
const INSURANCE = {
  title: "Home insurance renewal", caught: "11 Aug", burns: 43,
  readings: [["provider", "Harbour Mutual", true], ["renews", "03 Oct 2026", true], ["cost", "£400.00", false]],
  paper: "policy-schedule.pdf", size: "812 KB",
};
const BOILER = {
  title: "Boiler service plan", caught: "12 Aug", burns: 44,
  readings: [["provider", "Northgate Heating", true], ["reference", "NH-20418", true], ["renews", "01 Sep 2026", true], ["cost", "£96.00", true]],
  paper: "service-plan-2026.pdf", size: "240 KB",
};
const READING = { ago: "4 minutes ago", message: "Orbit is reading its document — it will appear for review when it’s done" };
const FAILED = [
  { day: "09 Aug", label: "too large", words: "too large · Its attachment was larger than Orbit can store. You can add the item yourself and attach the file from Documents.", remove: false },
  { day: "06 Aug", label: "nothing to collect", words: "nothing to collect · no PDF attached", remove: true },
];
// The filed line reads "from <document name>" (#2085): one name, a name and
// "+ N more", or "forwarded email" when the mail carried no document.
const FILED = [
  { title: "Car MOT — Volvo V60", from: "mot-reminder.pdf", added: "30 Aug 2025", day: "30 Aug", band: "warm", tone: "soon" },
  { title: "Car full service", from: "service-invoice-2026.pdf", added: "12 Jun", day: "12 Jun", band: "ok", tone: "ok" },
  { title: "Council tax 2026/27", from: "council-tax-bill.pdf + 1 more", added: "02 Apr", day: "02 Apr", band: "upcoming", tone: "up" },
  { title: "TV licence", from: "forwarded email", added: "18 Mar", day: "18 Mar", band: "ok", tone: "ok" },
  { title: "Broadband contract", from: "Harbourline-contract.pdf", added: "09 Feb", day: "09 Feb", band: "upcoming", tone: "up" },
];
const HELD = "Please verify sending address";

const states = {
  "one-filed": { name: "Nothing waiting, one filed", review: [], reading: [], failed: [], filed: FILED.slice(0, 1), caught: "2d ago" },
  "several": { name: "Several waiting, several filed", review: [INSURANCE, BOILER], reading: [READING], failed: FAILED, filed: FILED, caught: "4m ago" },
  "nothing": { name: "Nothing at all", review: [], reading: [], failed: [], filed: [], caught: null },
  "held": {
    name: "Held mail",
    review: [{ ...INSURANCE, held: HELD }, { ...BOILER, held: `${HELD}. This mail goes in 2 days.` }],
    reading: [], failed: [], filed: FILED.slice(0, 3), caught: "1d ago",
  },
};

// ── the desk's parts: routes/inbox/+page.svelte's markup ───────────────────
const dish = `<div class="dish" aria-hidden="true"><span></span><span></span><span></span><i></i></div>`;
const filedLane = (s) => `<div class="lane filed">
      <div class="group">
        <h2>Filed${s.filed.length ? ` · ${s.filed.length}` : ""}</h2>
${s.filed.map((e) => `        <a class="item" href="#"><span class="dot" style="background:var(--${e.band})" aria-hidden="true"></span>
          <div class="flex"><b>${e.title}</b><span>from ${e.from} · added ${e.added}</span></div></a>`).join("\n")}
        ${s.filed.length
    ? `<div class="note">every item the relay has ever fed into your orbit —<br>tap one to open it; its documents ride with it</div>`
    : `<div class="note">nothing filed yet — approve an arrival<br>and it lands here, its documents riding with it</div>`}
      </div>
    </div>`;
const receipt = (r) => `        <div class="receipt">
          <div class="head"><span class="dot" aria-hidden="true"></span><b>${r.title}</b>
            <small>caught ${r.caught} · <span class="exp">burns up in ${r.burns}d</span></small></div>
          <div class="fields">
${r.readings.map(([label, value, sure]) => `            <div class="kv"><span>${label}</span><b>${value}<span class="conf">${sure ? "READ · SURE" : "READ · UNSURE"}</span></b></div>`).join("\n")}
          </div>
          <a class="attach" href="#">◆ <span class="name">${r.paper}</span> · ${r.size} · <span class="clean">scanned clean</span> · <span class="view">view →</span></a>
${r.held ? `          <div class="twotap" style="margin-top:10px">${r.held}</div>` : ""}
          <div class="actions">
            <button class="yes"${r.held ? " disabled" : ""}>Add to orbit</button>
            <button>Dismiss</button>
            <span class="twotap">— both ask twice</span>
${r.held ? "" : `            <a href="#">review &amp; amend →</a>`}
          </div>
        </div>`;
const reviewGroup = (s) => s.review.length ? `      <div class="group">
        <h2>For your review · ${s.review.length}</h2>
${s.review.map(receipt).join("\n")}
      </div>` : "";
const readingGroup = (s) => s.reading.length ? `      <div class="group">
        <h2>Still reading</h2>
${s.reading.map((r) => `        <div class="reading"><i aria-hidden="true"></i>
          <div class="body"><b>A message arrived ${r.ago}</b><span>${r.message}</span></div></div>`).join("\n")}
      </div>` : "";
const failedGroup = (s) => s.failed.length ? `      <div class="group">
        <h2>Failed to process</h2>
${s.failed.map((f) => `        <div class="failed"><i aria-hidden="true"></i>
          <div class="body"><b>A message from ${f.day}</b><span>${f.words}</span></div>
          ${f.remove ? "<button>remove</button>" : ""}</div>`).join("\n")}
      </div>` : "";
const retention = `<div class="retention">unreviewed arrivals burn up after 45 days · originals stay in your mailbox — Orbit only ever reads copies</div>`;
const relaybar = (s) => `<div class="relaybar">
          ${dish}
          <div class="alias">
            <button class="copy" aria-label="Copy your relay address"><b>${RELAY}</b><small aria-hidden="true">click to copy</small></button>
            <span><span class="live">connected · listening</span>${s.caught ? ` · last caught ${s.caught}` : ""}</span>
          </div>
          <a href="#">your relay →</a>
        </div>`;
// As shipped the note shows the dish twice: above its words and in the relay
// card. The column keeps the card's (once: false leaves the shipped pair).
const quietnote = (s, once) => `<div class="quietnote">
        ${once ? "" : dish}
        <p>the dish is listening — nothing waiting<br>forward a document to your relay address and it lands here</p>
        ${relaybar(s)}
      </div>`;
const empty = (s) => !s.review.length && !s.reading.length && !s.failed.length;
// The column's parts. Filed is always drawn; with nothing filed it is one
// dashed slot holding the page's own words for that case.
const filedGroup = (s) => `<div class="group filed">
        <h2>Filed${s.filed.length ? ` · ${s.filed.length}` : ""}</h2>
${s.filed.map((e) => `        <a class="item" href="#"><span class="dot" style="background:var(--${e.band})" aria-hidden="true"></span>
          <div class="flex"><b>${e.title}</b><span>from ${e.from} · added ${e.added}</span></div></a>`).join("\n")}
        ${s.filed.length
    ? `<div class="note">every item the relay has ever fed into your orbit — tap one to open it; its documents ride with it</div>`
    : `<div class="slot">nothing filed yet — approve an arrival and it lands here, its documents riding with it</div>`}
      </div>`;
const landing = (s) => `<div class="group">
        <h2>For your review</h2>
        ${quietnote(s, true)}
      </div>`;
const waiting = (s) => `${reviewGroup(s)}
${readingGroup(s)}
${failedGroup(s)}
      ${retention}`;

const layouts = {
  // As shipped: the lanes only when something is in them, the quiet note under the page.
  now: (s) => `${s.filed.length || !empty(s) ? `<div class="lanes">
    ${filedLane(s)}
    <div class="lane">
${reviewGroup(s)}
    </div>
    <div class="lane">
${readingGroup(s)}
${failedGroup(s)}
    </div>
    </div>` : ""}
    ${empty(s) ? quietnote(s) : retention}`,
  // Y: one column. What is waiting; with nothing waiting, the relay in its place; then Filed.
  y: (s) => `<div class="column">
      <div class="waiting">
      ${empty(s) ? landing(s) : waiting(s)}
      </div>
      ${filedGroup(s)}
    </div>`,
  // Z: Y, and with mail waiting the relay card also shows, between the queue and Filed.
  z: (s) => `<div class="column">
      <div class="waiting">
      ${empty(s) ? landing(s) : `${waiting(s)}
      <div class="group relay">
        <h2>Your relay</h2>
        ${relaybar(s)}
      </div>`}
      </div>
      ${filedGroup(s)}
    </div>`,
};

// ── the phone: routes/inbox/pocket.svelte, the same in every direction ─────
const row = (mark, title, meta) => `<div class="pki-slot"><div class="p-row"><div class="face"><a class="hit" href="#">
            <span class="mark" aria-hidden="true"><span class="p-body ${mark}"></span></span>
            <span class="text"><span class="title">${title}</span><span class="meta">${meta}</span></span></a></div></div></div>`;
const card = (r) => `<article class="p-card proposed p-review">
          <div class="rv-head"><span class="rv-touch" aria-hidden="true"><span class="p-body sug"></span></span>
            <div class="rv-words"><h3 class="rv-title">${r.title}</h3><p class="rv-when">caught ${r.caught}&nbsp;· burns up in ${r.burns}d</p></div></div>
          <dl class="rv-reads">
${r.readings.map(([label, value, sure]) => `            <div class="p-kv"><dt>${label}</dt><dd><b>${value}</b><i${sure ? "" : ' class="unsure"'}>${sure ? "sure" : "unsure"}</i></dd></div>`).join("\n")}
          </dl>
          <button type="button" class="rv-paper"><span class="p-paper" aria-hidden="true">◆</span><span class="rv-pname">${r.paper}</span><span class="clean">scanned clean</span><span class="rv-chev" aria-hidden="true">›</span></button>
${r.held ? `          <p class="p-prose rv-unread">${r.held}</p>` : ""}
          <div class="rv-acts">
            <button class="p-pill filled wide"${r.held ? " disabled" : ""}>Add to orbit</button>
            <button class="p-pill wide rv-no">Dismiss</button>
          </div>
${r.held ? "" : `          <button class="rv-amend">review &amp; amend →</button>`}
        </article>`;
const lanehead = (mark, words, count) => `<h2 class="p-caps pki-lanehead"><span class="p-body ${mark}" aria-hidden="true"></span>${words}${count ? `<span class="p-count">${count}</span>` : ""}</h2>`;
const pocket = (s) => `<div class="pk-inbox">
  ${pocketSky}
  <header class="p-chrome"><a class="pback" href="#">← your sky</a><button class="porb" aria-label="Account and menu"><span>NH</span></button></header>
  <main class="pki-column">
    <header class="pki-head"><div class="pki-headline"><h1 class="p-title">Inbox</h1>
      <div class="pki-dish" aria-hidden="true"><span></span><span></span><span></span><i></i></div></div></header>
${empty(s) ? `    <section class="p-card proposed pki-quiet">
      <h2 class="pki-quiet-h">relay listening · nothing waiting</h2>
      <p class="pki-alias">${RELAY}</p>
      <p class="pki-live"><span class="ok">connected · listening</span>${s.caught ? ` · last caught ${s.caught}` : ""}</p>
      <a class="p-pill act-accent wide" href="#">open the relay →</a>
    </section>` : ""}
${s.review.length ? `    <section class="pki-lane">${lanehead("sug", "for your review", s.review.length)}
        ${s.review.map(card).join("\n        ")}
    </section>` : ""}
${s.reading.length ? `    <section class="pki-lane">${lanehead("up", "still reading", s.reading.length)}
      <div class="p-card pki-rows">${s.reading.map((r) => row("up", `A message arrived ${r.ago}`, "still reading")).join("")}</div>
    </section>` : ""}
${s.failed.length ? `    <section class="pki-lane">${lanehead("pki-failmark", "failed to process", s.failed.length)}
      <div class="p-card pki-rows">${s.failed.map((f) => row("pki-failmark", `A message from ${f.day}`, f.label)).join("")}</div>
      <p class="p-hint">tap a message to remove it</p>
    </section>` : ""}
    <section class="pki-lane">${lanehead("ok", "filed", s.filed.length)}
${s.filed.length
    ? `      <div class="p-card pki-rows">${s.filed.map((e) => row(e.tone, e.title, `added ${e.day} · ${e.from}`)).join("")}</div>`
    : `      <div class="p-card proposed"><p class="p-empty pki-empty">nothing filed yet</p></div>`}
    </section>
${empty(s) ? "" : `    <p class="p-foot pki-foot">unreviewed arrivals burn up after 45d</p>`}
  </main>
</div>`;

// ── the pages ──────────────────────────────────────────────────────────────
const directions = {
  now: "As shipped",
  y: "Y · One column",
  z: "Z · One column, relay always shown",
};
const page = (dir, key, s) => `<!doctype html>
<html lang="en" data-theme="afterdark" data-text-size="comfortable">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${s.name} · ${directions[dir]} · inbox layout round 2</title>
<link rel="stylesheet" href="kit/packs.css">
<link rel="stylesheet" href="kit/atmosphere.css">
<link rel="stylesheet" href="kit/pocket-tokens.css">
<link rel="stylesheet" href="kit/pocket-kit.css">
<link rel="stylesheet" href="kit/inbox.css">
<link rel="stylesheet" href="kit/round.css">
</head>
<body>
<div class="inbox-page dir-${dir}" data-state="${key}">
${deskSky}
<a class="back" href="#">← YOUR SKY</a>
<button class="orb" title="Menu">NH</button>
${pocket(s)}
<div class="page" role="main">
  <header class="screen">
    <h1>Inbox</h1>
    <div class="sub">what your relay has caught · nothing enters your orbit without your say-so</div>
  </header>
    ${layouts[dir](s)}
</div>
</div>
</body>
</html>
`;
let count = 0;
for (const dir of Object.keys(layouts)) {
  for (const [key, s] of Object.entries(states)) {
    writeFileSync(path.join(here, `${dir}-${key}.html`), page(dir, key, s));
    count++;
  }
}
console.log(`${count} scenes`);
