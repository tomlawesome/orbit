// Every scene of every direction, desk and phone, into shots/. Usage: node capture.mjs <web/package.json>
import { createRequire } from "node:module"; import { mkdirSync } from "node:fs"; import path from "node:path"; import { fileURLToPath, pathToFileURL } from "node:url";
const { chromium } = createRequire(process.argv[2])("@playwright/test");
const dir = path.dirname(fileURLToPath(import.meta.url)); mkdirSync(path.join(dir, "shots"), { recursive: true });
const b = await chromium.launch();
for (const [kind, o] of [["desk", { viewport: { width: 1600, height: 1000 } }], ["phone", { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true }]]) {
  const p = await (await b.newContext(o)).newPage(); p.on("pageerror", (e) => console.log("ERROR", e.message));
  for (const f of ["ab-opens-in-place", "ac-side-list", "ad-one-page-and-a-panel"])
    for (const s of ["rest", "person", "disable", "invite", "many", "trouble", "mail", "documents", "systems", "mailall", "orbit"]) {
      await p.goto("about:blank"); await p.goto(`${pathToFileURL(path.join(dir, f + ".html"))}?shot#${s}`); await p.waitForTimeout(150);
      const m = await p.evaluate(() => ({ h: document.documentElement.scrollHeight, over: document.documentElement.scrollWidth - innerWidth, controls: document.querySelectorAll(".page button").length }));
      if (m.over > 0) console.log("WIDE", f, s, kind, m.over);
      if (s === "rest") console.log(f, kind, JSON.stringify(m));
      await p.screenshot({ path: path.join(dir, "shots", `${f.slice(0, 2)}-${s}-${kind}.jpg`), type: "jpeg", quality: 82, fullPage: !(f.startsWith("ad") && ["person", "disable", "invite", "mail", "documents", "mailall", "orbit"].includes(s)) });
    }
}
await b.close();
