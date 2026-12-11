// Writes the scene files, and copies the shipped stylesheets they stand on
// into kit/ as they are. Run from anywhere: node build.mjs
import { copyFileSync, writeFileSync } from "node:fs";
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
const waiting = (s) => `${reviewGroup(s)}
${readingGroup(s)}
${failedGroup(s)}
      ${retention}`;
// Nothing waiting: the heading stays and one dashed slot answers it, the
// same slot Filed uses when nothing is filed.
const nothingWaiting = `<div class="group">
        <h2>For your review</h2>
        <div class="slot">the dish is listening — nothing waiting · forward a document to your relay address and it lands here</div>
      </div>`;
// The relay drawer. The heading is the handle (a button with aria-expanded,
// as the "name your own system" drawer and administration's "new system"
// have it), with maintenance's chevron, which turns when open. Closed, the
// heading's line carries the address (click to copy) and the relay's state.
const chevron = `<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><path d="M3 6l5 5 5-5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const relayGroup = (s, open) => `<section class="group relay">
        <div class="relayhead">
          <h2><button type="button" class="handle" aria-expanded="${open}" aria-controls="relay-drawer">Your relay${chevron}</button></h2>
          <div class="closedline"${open ? " hidden" : ""}>
            <button class="copy" aria-label="Copy your relay address"><b>${RELAY}</b><small aria-hidden="true">copy</small></button>
            <span class="state"><i aria-hidden="true"></i><span class="live">listening</span>${s.caught ? ` · last caught ${s.caught}` : ""}</span>
          </div>
        </div>
        <div class="drawer${open ? " open" : ""}" id="relay-drawer"><div class="drawerin"${open ? "" : " inert"}>
        ${relaybar(s)}
        </div></div>
      </section>`;

// AA: one column. The relay drawer, then what is waiting, then Filed.
const column = (s, open) => `<div class="column">
      ${relayGroup(s, open)}
      <div class="waiting">
      ${empty(s) ? nothingWaiting : waiting(s)}
      </div>
      ${filedGroup(s)}
    </div>`;

// ── the phone: routes/inbox/pocket.svelte, not changed by this round ─────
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
// ── the pages ──────────────────────────────────────────────────────────────
const DIRECTION = "AA · Relay drawer on top";
// The drawer's handle and the copy buttons, so the page can be tried by hand.
const script = `<script>
(() => {
  const handle = document.querySelector(".relay .handle");
  const drawer = document.getElementById("relay-drawer");
  const line = document.querySelector(".relay .closedline");
  handle.addEventListener("click", () => {
    const open = handle.getAttribute("aria-expanded") !== "true";
    handle.setAttribute("aria-expanded", String(open));
    drawer.classList.toggle("open", open);
    drawer.firstElementChild.inert = !open;
    line.hidden = open;
    line.classList.toggle("back", !open);
  });
  for (const button of document.querySelectorAll(".relay .copy")) {
    button.addEventListener("click", () => {
      navigator.clipboard?.writeText("${RELAY}").catch(() => {});
      const word = button.querySelector("small");
      const was = word.textContent;
      word.textContent = "copied";
      setTimeout(() => { word.textContent = was; }, 1600);
    });
  }
})();
</script>`;
const page = (scene, s, open) => `<!doctype html>
<html lang="en" data-theme="afterdark" data-text-size="comfortable">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${scene.title} · ${DIRECTION} · inbox layout round 3</title>
<link rel="stylesheet" href="kit/packs.css">
<link rel="stylesheet" href="kit/atmosphere.css">
<link rel="stylesheet" href="kit/pocket-tokens.css">
<link rel="stylesheet" href="kit/pocket-kit.css">
<link rel="stylesheet" href="kit/inbox.css">
<link rel="stylesheet" href="kit/round.css">
</head>
<body>
<div class="inbox-page dir-aa" data-state="${scene.state}">
${deskSky}
<a class="back" href="#">← YOUR SKY</a>
<button class="orb" title="Menu">NH</button>
${pocket(s)}
<div class="page" role="main">
  <header class="screen">
    <h1>Inbox</h1>
    <div class="sub">what your relay has caught · nothing enters your orbit without your say-so</div>
  </header>
    ${column(s, open)}
</div>
</div>
${script}
</body>
</html>
`;

// The scenes. `open` left out means the drawer is as the page first draws it:
// open when nothing is waiting, closed when mail waits.
const scenes = [
  { file: "aa-several", state: "several", title: "Mail waiting",
    caption: "Mail is waiting, so the relay starts closed: one line at the top with the address, then the mail, then Filed." },
  { file: "aa-several-open", state: "several", open: true, title: "Mail waiting, relay opened",
    caption: "The same page after clicking “Your relay”: the card drops open and the mail moves down." },
  { file: "aa-nothing", state: "nothing", title: "Nothing at all",
    caption: "Nothing waiting and nothing filed, so the relay starts open: the address is the thing to act on." },
  { file: "aa-nothing-closed", state: "nothing", open: false, title: "Nothing at all, relay closed",
    caption: "The same page after clicking “Your relay” to close it. The address still shows on the line." },
  { file: "aa-one-filed", state: "one-filed", title: "Nothing waiting, one filed",
    caption: "Nothing waiting and one item filed. The relay starts open, as it does whenever nothing is waiting." },
  { file: "aa-held", state: "held", title: "Held mail",
    caption: "Two arrivals held until the sending address is checked. Mail is waiting, so the relay starts closed." },
];
for (const scene of scenes) {
  const s = states[scene.state];
  writeFileSync(path.join(here, `${scene.file}.html`), page(scene, s, scene.open ?? empty(s)));
}
console.log(`${scenes.length} scenes`);

// ── the index: one page the owner scrolls, a plain caption on every picture ──
const phones = [
  ["several", "Mail waiting"], ["nothing", "Nothing at all"],
  ["one-filed", "Nothing waiting, one filed"], ["held", "Held mail"],
];
writeFileSync(path.join(here, "index.html"), `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Inbox layout on a desk · round 3 (relay drawer on top)</title>
<style>
  body{margin:0;background:#05070d;color:#e7e9ee;font:15px/1.55 system-ui,-apple-system,'Segoe UI',sans-serif}
  main{max-width:1500px;margin:0 auto;padding:40px 24px 80px}
  h1{font-size:1.5rem;margin:0 0 10px}
  h2{font-size:1.1rem;margin:52px 0 4px}
  p{color:#9fa6b2;margin:0 0 12px;max-width:74ch}
  p.lead{color:#e7e9ee;font-size:1.05rem}
  .grid{display:grid;grid-template-columns:repeat(2,1fr);gap:28px 22px;margin-top:18px;align-items:start}
  .phones{grid-template-columns:repeat(4,1fr);max-width:1100px}
  @media (max-width:900px){.grid{grid-template-columns:1fr}}
  figure{margin:0}
  figcaption{margin-bottom:8px;min-height:4.6em}
  .phones figcaption{min-height:0}
  figcaption b{display:block;color:#e7e9ee;font-weight:600}
  figcaption span{font-size:.9rem;color:#9fa6b2}
  figure a.shot{display:block;border:1px solid #1c2434;border-radius:8px;overflow:hidden}
  figure a.shot:hover{border-color:#7dd3fc}
  img{display:block;width:100%;height:auto}
  .more{font-size:.8rem;margin-top:6px;color:#9fa6b2}
  a{color:#7dd3fc}
</style>
</head>
<body>
<main>
<h1>Inbox layout on a desk · round 3</h1>
<p class="lead">What changed since round 2: the relay is now always the first thing on the page, as a “Your relay” heading you click to open or close, instead of a card between the mail and Filed.</p>
<p>Issue #2086. One direction, six pictures. Closed, the heading still shows your relay address, and clicking the address copies it. The relay starts closed when mail is waiting and open when nothing is. Each picture is the 1600-wide shot; under it are the 1280 shot and the live page, where the heading can be clicked. The data is invented.</p>
<div class="grid">
${scenes.map((scene, n) => `<figure><figcaption><b>${n + 1}. ${scene.title}</b><span>${scene.caption}</span></figcaption><a class="shot" href="shots/${scene.file}-1600.png"><img src="shots/${scene.file}-1600.png" alt="${scene.title}, 1600 wide" loading="lazy"></a><div class="more"><a href="shots/${scene.file}-1280.png">1280 wide</a> · <a href="${scene.file}.html">open the live page</a></div></figure>`).join("\n")}
</div>

<h2>On a phone</h2>
<p>Not changed by this round. The phone draws its own inbox, shown here so the family is whole: its relay card shows only when nothing is waiting.</p>
<div class="grid phones">
${phones.map(([key, title]) => `<figure><figcaption><b>${title}</b></figcaption><a class="shot" href="shots/phone-${key}.png"><img src="shots/phone-${key}.png" alt="${title}, phone" loading="lazy"></a></figure>`).join("\n")}
</div>
</main>
</body>
</html>
`);

