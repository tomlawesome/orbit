// Screenshots every scene into shots/: each at two desk widths, and the
// phone once per state (the drawer scenes are desk only).
// Run: BASE=http://localhost:<port>/v19/inbox-layout/round-3 NODE_PATH=<playwright's node_modules> node capture.mjs
import { createRequire } from "node:module";
import { readdirSync, mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const dir = path.dirname(fileURLToPath(import.meta.url));
const base = process.env.BASE;
if (!base) throw new Error("set BASE to the round's http address");
// ONLY=<scene name> retakes one scene
const files = readdirSync(dir)
  .filter((f) => /^aa-.*\.html$/.test(f) && (!process.env.ONLY || f === process.env.ONLY + ".html"))
  .sort();
mkdirSync(path.join(dir, "shots"), { recursive: true });
const sizes = [
  { suffix: "1280", width: 1280, height: 800, scale: 1 },
  { suffix: "1600", width: 1600, height: 1000, scale: 1 },
  { suffix: "phone", width: 390, height: 844, scale: 2, mobile: true, only: /^aa-(several|nothing|one-filed|held)\.html$/ },
];
const browser = await chromium.launch();
let shots = 0;
try {
  for (const size of sizes) {
    const ctx = await browser.newContext({
      viewport: { width: size.width, height: size.height },
      deviceScaleFactor: size.scale, isMobile: Boolean(size.mobile), hasTouch: Boolean(size.mobile),
    });
    const page = await ctx.newPage();
    for (const f of files) {
      if (size.only && !size.only.test(f)) continue;
      await page.goto(`${base}/${f}`, { waitUntil: "networkidle" });
      await page.evaluate(() => document.fonts.ready);
      // Every dish is held 1.4s into its signal so it shows its rings: one
      // below the fold does not tick while it is off screen.
      await page.addStyleTag({ content: `.dish span,.pki-dish span{animation-play-state:paused!important;animation-delay:-1.4s!important}
        .dish span:nth-child(2),.pki-dish span:nth-child(2){animation-delay:-.4s!important}
        .dish span:nth-child(3),.pki-dish span:nth-child(3){animation-delay:.6s!important}` });
      await page.waitForTimeout(300);
      const name = size.mobile ? f.replace(/^aa-/, "phone-").replace(".html", "") : `${f.replace(".html", "")}-${size.suffix}`;
      await page.screenshot({ path: path.join(dir, "shots", `${name}.png`), fullPage: true });
      shots++;
    }
    await ctx.close();
  }
} finally {
  await browser.close();
}
console.log(`${shots} shots`);
