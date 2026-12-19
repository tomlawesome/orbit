import { describe, expect, it } from "vitest";
import { renderInvitationMail, renderMail, type MailCardInput } from "./mail";

/**
 * The preheader is hidden properly (#2082).
 *
 * Mail apps show the first text they find in the html as the preview line.
 * The hidden preheader must carry every hiding property, and be followed by
 * filler characters, so a preview stops after the preheader and never reaches
 * the visible "orbit" mark or the "A SUN · ONE RING · TWELVE MONTHS" caption.
 * Covers every mail built from the template: the invitation, and the generic
 * card (`renderMail`) with and without its optional slots.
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
  body: ["Open Orbit to read it."],
  text: "A review is ready.\n",
};

const KINDS: Array<[string, string, string]> = [
  ["invitation", renderInvitationMail(INVITE).html, "Sam has a place for you in Harbour House. The link is good until 20 Sep 2026."],
  ["card with no slots", renderMail(CARD).html, CARD.preheader],
  [
    "card with button, facts and footer",
    renderMail({
      ...CARD,
      button: { label: "Open Orbit", href: "https://orbit.example/review" },
      facts: [{ label: "Where", value: "Harbour House" }],
      footer: ["Orbit at orbit.example, run by a household, not a company."],
    }).html,
    CARD.preheader,
  ],
];

/* Filler: combining grapheme joiner, zero-width non-joiner, no-break space. */
const FILLER = /^[͏‌ \s]*$/u;

function decode(s: string): string {
  return s
    .replace(/&#(\d+);/g, (_m, n: string) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_m, n: string) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&zwnj;/g, "‌")
    .replace(/&nbsp;/g, " ")
    .replace(/&middot;/g, "·")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

/** The body's text nodes in document order, as a mail app would meet them. */
function textNodes(html: string): string[] {
  const body = html.replace(/<!--[\s\S]*?-->/g, "").replace(/<head[\s\S]*?<\/head>/i, "").replace(/<(style|script)[\s\S]*?<\/\1>/gi, "");
  return body.replace(/<[^>]*>/g, "\u0001").split("\u0001").map(decode).filter((t) => t.trim() !== "" || /[͏‌ ]/u.test(t));
}

/** The first element hidden with display:none: its style and its inner html. */
function hiddenPreheader(html: string): { style: string; inner: string } | null {
  const m = /<div style="([^"]*display:\s*none[^"]*)">([\s\S]*?)<\/div>/i.exec(html);
  return m ? { style: m[1]!, inner: m[2]! } : null;
}

describe.each(KINDS)("the preheader of the %s mail", (_kind, html, preheader) => {
  it("is hidden with display:none, max-height:0, overflow:hidden, opacity:0 and mso-hide:all", () => {
    const hidden = hiddenPreheader(html);
    expect(hidden).not.toBeNull();
    const style = hidden!.style.replace(/\s+/g, "");
    for (const rule of ["display:none", "max-height:0", "overflow:hidden", "opacity:0", "mso-hide:all"]) {
      expect(style).toContain(rule);
    }
  });

  it("is followed, inside the hidden element, by at least 100 filler characters", () => {
    const hidden = hiddenPreheader(html)!;
    const text = decode(hidden.inner);
    expect(text.startsWith(preheader)).toBe(true);
    const filler = text.slice(preheader.length);
    expect(filler.length).toBeGreaterThanOrEqual(100);
    expect(filler).toMatch(FILLER);
    expect(filler).toContain("͏");
    expect(filler).toContain("‌");
    expect(filler).toContain(" ");
  });

  it("reads as the preheader plus filler only before the first visible text", () => {
    const nodes = textNodes(html);
    expect(nodes[0]).toContain(preheader);
    // Everything up to the first node with real words is the preheader plus filler.
    const joined = nodes.join("");
    const afterPreheader = joined.slice(joined.indexOf(preheader) + preheader.length);
    const firstWord = afterPreheader.search(/[^͏‌ \s]/u);
    expect(firstWord).toBeGreaterThanOrEqual(100);
  });

  it("puts no caption text in the first 200 characters a preview could read", () => {
    const preview = textNodes(html).join("").slice(0, 200);
    expect(preview).not.toContain("A SUN");
    expect(preview).not.toContain("ONE RING");
    expect(preview.toLowerCase()).not.toContain("orbit a sun");
    // The "orbit" mark is visible text; the preview must run out before it.
    const afterPreheader = preview.slice(preview.indexOf(preheader) + preheader.length);
    expect(afterPreheader).toMatch(FILLER);
  });
});
