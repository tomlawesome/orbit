import { describe, expect, it } from "vitest";
import { renderInvitationMail, renderMail, type MailCardInput } from "./mail";

/**
 * The words are readable from the first frame (#2083).
 *
 * Owner 2026-12-09: not a redesign. The headline, the body text and the button
 * (and every element they sit inside, up to the card) are fully visible from
 * the first frame: no animation delay, and no starting keyframe that is
 * transparent, hidden or moved off its place. The sky, stars, sun and ring keep
 * their motion. Covers the invitation and the generic card with a button.
 */

const INVITE = {
  inviterName: "Sam Okafor",
  householdName: "Harbour House",
  email: "priya@example.com",
  link: "https://orbit.example/invite/HBNyRhRPr4dnzt9Y1KAZjB2rGCNFhTe7",
  expiresAt: new Date("2026-09-20T11:22:33.000Z"),
};

const CARD: MailCardInput = {
  subject: "Orbit review available",
  preheader: "Orbit has an update waiting in your private inbox.",
  headline: "A review is ready",
  body: ["Open Orbit to read it.", "A second paragraph."],
  text: "A review is ready.\n",
  button: { label: "Open Orbit", href: "https://orbit.example/review" },
};

const MAILS: Array<[string, string]> = [
  ["invitation", renderInvitationMail(INVITE).html],
  ["card with button", renderMail(CARD).html],
];

/* ---- style block ---- */

interface Anim { name: string; delay: number }

function styleBlock(html: string): string {
  return [...html.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/gi)].map((m) => m[1]!).join("\n").replace(/\/\*[\s\S]*?\*\//g, "");
}

/** Remove @media blocks (reduced motion switches motion off; the default state is what counts). */
function withoutMedia(css: string): string {
  let out = "";
  let i = 0;
  while (i < css.length) {
    const at = css.indexOf("@media", i);
    if (at < 0) { out += css.slice(i); break; }
    out += css.slice(i, at);
    let depth = 0;
    let j = css.indexOf("{", at);
    for (; j < css.length; j++) {
      if (css[j] === "{") depth++;
      else if (css[j] === "}" && --depth === 0) break;
    }
    i = j + 1;
  }
  return out;
}

function seconds(token: string): number {
  return token.endsWith("ms") ? parseFloat(token) / 1000 : parseFloat(token);
}

/** class name -> the animations its rule applies. */
function animationsByClass(css: string): Map<string, Anim[]> {
  const result = new Map<string, Anim[]>();
  for (const m of withoutMedia(css).matchAll(/([^{}@]+)\{([^{}]*)\}/g)) {
    const decl = /(?:^|;|\s)animation\s*:\s*([^;]+)/i.exec(m[2]!);
    if (!decl) continue;
    const anims = decl[1]!.replace(/(cubic-bezier|steps)\([^)]*\)/g, "").split(",").map((part) => {
      const times = part.match(/-?[\d.]+m?s\b/g) ?? [];
      const name = /(?:^|\s)(orbit-[\w-]+)/.exec(part)?.[1] ?? part.trim();
      return { name, delay: times[1] ? seconds(times[1]) : 0 };
    });
    for (const sel of m[1]!.split(",")) {
      for (const cls of sel.match(/\.[\w-]+/g) ?? []) {
        const key = cls.slice(1);
        result.set(key, [...(result.get(key) ?? []), ...anims]);
      }
    }
  }
  return result;
}

/** keyframes name -> its first frame's declarations. */
function firstFrames(css: string): Map<string, string> {
  const result = new Map<string, string>();
  for (const m of css.matchAll(/@keyframes\s+([\w-]+)\s*\{((?:[^{}]*\{[^{}]*\})*)\s*\}/g)) {
    const frames = [...m[2]!.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((f) => ({ sel: f[1]!.trim(), body: f[2]! }));
    const first = frames.find((f) => f.sel.split(",").some((s) => s.trim() === "from" || s.trim() === "0%"));
    if (first) result.set(m[1]!, first.body);
  }
  return result;
}

/** Why a first frame is not fully visible, or null. */
function hiddenReason(decls: string): string | null {
  const d = decls.replace(/\s+/g, "").toLowerCase();
  if (/(^|;)opacity:0(\.0*)?(;|$)/.test(d)) return "opacity:0";
  if (/(^|;)visibility:hidden(;|$)/.test(d)) return "visibility:hidden";
  const tr = /(^|;)transform:([^;]*)/.exec(d)?.[2];
  if (tr) {
    for (const m of tr.matchAll(/translate(?:[xy]|3d)?\(([^)]*)\)/g)) {
      if (m[1]!.split(",").some((v) => parseFloat(v) !== 0 && !Number.isNaN(parseFloat(v)))) return `transform:${tr}`;
    }
  }
  return null;
}

/* ---- body elements and their ancestors ---- */

interface El { tag: string; attrs: string; classes: string[]; ancestors: El[]; text: string }

function elements(html: string): El[] {
  const body = html.replace(/<!--[\s\S]*?-->/g, "").replace(/<head[\s\S]*?<\/head>/i, "");
  const out: El[] = [];
  const stack: El[] = [];
  const re = /<(\/?)([a-z0-9]+)([^>]*)>|([^<]+)/gi;
  for (const m of body.matchAll(re)) {
    if (m[4] !== undefined) { for (const el of stack) el.text += m[4]; continue; }
    const [, close, tag, attrs] = m;
    if (close) {
      while (stack.length && stack.pop()!.tag !== tag!.toLowerCase());
    } else {
      const classes = (/class="([^"]*)"/.exec(attrs!)?.[1] ?? "").split(/\s+/).filter(Boolean);
      const el: El = { tag: tag!.toLowerCase(), attrs: attrs!, classes, ancestors: [...stack], text: "" };
      out.push(el);
      if (!/\/$/.test(attrs!)) stack.push(el);
    }
  }
  return out;
}

/** The headline, body paragraphs and button of a mail: the cells and links carrying them. */
function wordElements(html: string): Array<{ role: string; el: El }> {
  const els = elements(html);
  const roles: Array<{ role: string; el: El }> = [];
  for (const el of els) {
    if (el.classes.includes("o-title")) roles.push({ role: "headline", el });
    if (el.classes.includes("o-lede")) roles.push({ role: "body text", el });
    if (el.classes.includes("o-act") || el.classes.includes("o-button")) roles.push({ role: "button", el });
    if (el.tag === "a" && /background|border-radius|padding/.test(el.attrs) && /button|o-button/.test(el.ancestors.map((a) => a.classes.join(" ")).join(" "))) roles.push({ role: "button", el });
  }
  return roles;
}

/** Everything that applies to an element: itself, then each ancestor inside the card. */
function chain(el: El): El[] {
  return [el, ...el.ancestors];
}

describe.each(MAILS)("the %s mail", (_kind, html) => {
  const css = styleBlock(html);
  const anims = animationsByClass(css);
  const frames = firstFrames(css);

  it("has a headline, body text and button to check", () => {
    const roles = new Set(wordElements(html).map((w) => w.role));
    expect(roles).toEqual(new Set(["headline", "body text", "button"]));
  });

  it("starts no animation with a non-zero delay on the headline, body text, button or what holds them", () => {
    const late: string[] = [];
    for (const { role, el } of wordElements(html)) {
      for (const e of chain(el)) {
        for (const cls of e.classes) {
          for (const a of anims.get(cls) ?? []) {
            if (a.delay !== 0) late.push(`${role}: .${cls} runs ${a.name} after ${a.delay}s`);
          }
        }
      }
    }
    expect([...new Set(late)]).toEqual([]);
  });

  it("starts no animation on them from a hidden, transparent or off-place first keyframe", () => {
    const hidden: string[] = [];
    for (const { role, el } of wordElements(html)) {
      for (const e of chain(el)) {
        for (const cls of e.classes) {
          for (const a of anims.get(cls) ?? []) {
            const why = hiddenReason(frames.get(a.name) ?? "");
            if (why) hidden.push(`${role}: .${cls} starts ${a.name} at ${why}`);
          }
        }
      }
    }
    expect([...new Set(hidden)]).toEqual([]);
  });

  it("does not hide them with an inline style", () => {
    const inline: string[] = [];
    for (const { role, el } of wordElements(html)) {
      for (const e of chain(el)) {
        const style = /style="([^"]*)"/.exec(e.attrs)?.[1] ?? "";
        const why = hiddenReason(style);
        if (why) inline.push(`${role}: <${e.tag}> has ${why}`);
      }
    }
    expect(inline).toEqual([]);
  });

  it("keeps the decorative twinkle, sun and ring animations", () => {
    const names = new Set([...anims.values()].flat().map((a) => a.name));
    expect(names).toContain("orbit-twinkle");
    expect(names).toContain("orbit-breathe");
    expect(names).toContain("orbit-lap");
    // each is still applied to an element in the card
    const used = (cls: string) => elements(html).some((e) => e.classes.includes(cls));
    expect(used("o-s1")).toBe(true);
    expect(used("o-sun")).toBe(true);
    expect(used("o-in")).toBe(true);
    // the twinkle and the ring turn forever, as today
    expect(css).toMatch(/orbit-twinkle[^;}]*infinite/);
    expect(css).toMatch(/orbit-lap[^;}]*infinite/);
  });
});
