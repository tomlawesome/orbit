// Screenshots every scene of every page at desk (1440x900) and phone (390x844) into shots/.
// Run: BASE=http://localhost:<port>/v19/reminders-row/round-1 NODE_PATH=<a node_modules holding @playwright/test> node capture.mjs
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const require = createRequire(import.meta.url);
const { chromium } = require("@playwright/test");
const dir = path.dirname(fileURLToPath(import.meta.url));
const base = process.env.BASE;
if (!base) throw new Error("set BASE to the round's http address");
const full = ["reading", "blank", "blank-choosing", "first-press", "custom", "custom-choosing"];
const pages = { "as-shipped": ["blank", "custom"], "x-settings-days-lit": full, "y-nothing-lit": full };
const sizes = [
  { suffix: "desk", width: 1440, height: 900, scale: 1 },
  { suffix: "phone", width: 390, height: 844, scale: 2, mobile: true },
];
mkdirSync(path.join(dir, "shots"), { recursive: true });
const browser = await chromium.launch();
const errors = [];
let count = 0;
try {
  for (const size of sizes) {
    const ctx = await browser.newContext({ viewport: { width: size.width, height: size.height },
      deviceScaleFactor: size.scale, isMobile: Boolean(size.mobile), hasTouch: Boolean(size.mobile) });
    for (const [name, scenes] of Object.entries(pages)) {
      for (const scene of scenes) {
        const page = await ctx.newPage();
        page.on("pageerror", (e) => errors.push(`${name} ${scene} ${size.suffix}: ${e.message}`));
        page.on("requestfailed", (r) => errors.push(`${name} ${scene} ${size.suffix}: failed ${r.url()}`));
        await page.goto(`${base}/${name}.html?scene=${scene}`);
        await page.evaluate(() => document.fonts.ready);
        await page.addStyleTag({ content: ".demos{display:none}" }); // sheet furniture stays out of the shots
        await page.waitForTimeout(400);
        await page.screenshot({ path: path.join(dir, "shots", `${name}-${scene}-${size.suffix}.png`) });
        await page.close();
        count += 1;
      }
    }
    await ctx.close();
  }
} finally {
  await browser.close();
}
console.log(`${count} shots`);
if (errors.length) { console.log(errors.join("\n")); process.exitCode = 1; }
