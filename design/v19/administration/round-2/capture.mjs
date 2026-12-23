// Every scene, desk and phone, plus the theme packs, into shots/. Usage: node capture.mjs <web/package.json>
import { createRequire } from "node:module"; import { mkdirSync } from "node:fs"; import path from "node:path"; import { fileURLToPath, pathToFileURL } from "node:url";
const { chromium } = createRequire(process.argv[2])("@playwright/test");
const dir = path.dirname(fileURLToPath(import.meta.url)); mkdirSync(path.join(dir, "shots"), { recursive: true });
const url = pathToFileURL(path.join(dir, "ae-side-list.html"));
const b = await chromium.launch();
for (const [kind, o] of [["desk", { viewport: { width: 1600, height: 1000 } }], ["phone", { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true }]]) {
  const p = await (await b.newContext(o)).newPage(); p.on("pageerror", (e) => console.log("ERROR", e.message));
  const go = async (s) => { await p.goto("about:blank"); await p.goto(`${url}?shot#${s}`); await p.waitForTimeout(150); };
  const shot = async (n) => { const over = await p.evaluate(() => document.documentElement.scrollWidth - innerWidth); if (over > 0) console.log("WIDE", n, kind, over); await p.screenshot({ path: path.join(dir, "shots", `${n}-${kind}.jpg`), type: "jpeg", quality: 82, fullPage: true }); };
  await go("rest"); const scenes = await p.evaluate(() => Object.keys(SCENES));
  for (const s of scenes) { await go(s); await shot(s); }
  for (const t of ["starchart", "dawn", "clouds", "retrograde"]) for (const s of ["unread", "sending"]) { await go(s); await p.evaluate((t) => { document.documentElement.dataset.theme = t; }, t); await p.waitForTimeout(100); await shot(`${s}-${t}`); }
}
await b.close();
