import { describe, expect, it } from "vitest";
import { renderPasswordChangedMail, renderResetMail } from "./mail";

/**
 * The two mails around a forgotten-password reset, pinned (#2172, ADR-0053 §3
 * and §8). Rendering only: nothing here reaches a database or a clock.
 *
 * The reset mail is asked for by anybody who types an address, so it must
 * never read as if an administrator had sent it; the "password changed" mail
 * is a notice and carries no way to set a password.
 */

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;

const RESET = {
  displayName: "Priya Raman",
  link: "https://orbit.example/setup/HBNyRhRPr4dnzt9Y1KAZjB2rGCNFhTe7",
  expiresInMs: 20 * MINUTE_MS,
};

/*
 * ADR-0053 §8 ends the changed mail three ways, by the account as it is when
 * the mail is made: `wayBack` names who or what can get its owner in again.
 */
const MEMBER = {
  displayName: "Priya Raman",
  appUrl: "https://orbit.example",
  wayBack: "sign_in_page" as const,
};
const ADMINISTRATOR = { ...MEMBER, wayBack: "another_administrator" as const };
const PRIMARY = { ...MEMBER, wayBack: "server" as const };

/** The text part with every run of white space made one space, so line breaks do not matter. */
function flat(part: string): string {
  return part.replace(/\s+/gu, " ").trim();
}

const PLAIN_ASCII = /^[\u0000-\u007f]*$/u;

/** A letter, an apostrophe in either form, a letter: "don't", "it's". */
const CONTRACTION = /[a-z]['’][a-z]/iu;

/** The words a reader of the html sees: style and script blocks and tags gone, the entities an apostrophe can be written as decoded. */
function readerWords(html: string): string {
  return html
    .replace(/<(style|script)\b[\s\S]*?<\/\1\s*>/giu, " ")
    .replace(/<[^>]*>/gu, " ")
    .replace(/&(?:#39|#x27|apos|rsquo|#8217);/giu, "'");
}

describe("the reset mail (ADR-0053 §1, reworded 2026-12-26)", () => {
  it("carries the link exactly as it was given, in the text and in the html", () => {
    const mail = renderResetMail(RESET);
    expect(mail.text).toContain(RESET.link);
    expect(mail.html).toContain(RESET.link);
    expect(mail.text.match(/https?:\/\/\S+/gu)).toEqual([RESET.link]);
  });

  it("states the lifetime it was given: 20 minutes, or 4 hours", () => {
    const short = renderResetMail(RESET);
    expect(short.text).toMatch(/20 minutes/u);
    expect(short.html).toMatch(/20 minutes/u);
    expect(short.text).not.toMatch(/4 hours/u);
    const long = renderResetMail({ ...RESET, expiresInMs: 4 * HOUR_MS });
    expect(long.text).toMatch(/4 hours/u);
    expect(long.html).toMatch(/4 hours/u);
    expect(long.text).not.toMatch(/20 minutes/u);
  });

  it("keeps the subject, the greeting by first name and the button label", () => {
    const mail = renderResetMail(RESET);
    expect(mail.subject).toBe("Reset your Orbit password");
    expect(mail.text).toMatch(/^Hello Priya,/u);
    expect(mail.html).toContain("choose a new password");
  });

  it("says the three paragraphs of section 1, letter for letter, in the text part", () => {
    const text = flat(renderResetMail(RESET).text);
    expect(text).toContain("Somebody asked to reset your Orbit password, most likely you. Choose a new one and you are back in.");
    expect(text).toContain("The link works once, and for 20 minutes only.");
    expect(text).toContain("Not you? There is nothing to do - your password stays as it is.");
  });

  it("puts the link after the first paragraph, on its own line, and before the second", () => {
    const { text } = renderResetMail(RESET);
    const first = text.indexOf("you are back in.");
    const link = text.indexOf(RESET.link);
    const second = text.indexOf("The link works once");
    expect(first).toBeGreaterThan(-1);
    expect(link).toBeGreaterThan(first);
    expect(second).toBeGreaterThan(link);
    expect(text.split("\n").some((line) => line.trim() === RESET.link)).toBe(true);
  });

  it("has the new preheader and the new words in the html too", () => {
    const { html } = renderResetMail(RESET);
    expect(html).toContain("Here is your link to choose a new password.");
    expect(html).toContain("Somebody asked to reset your Orbit password, most likely you.");
    expect(html).toContain("Not you? There is nothing to do");
  });

  it("no longer uses the first wording", () => {
    const mail = renderResetMail(RESET);
    for (const part of [mail.text, mail.html]) {
      expect(part).not.toMatch(/somebody who typed your address/iu);
      expect(part).not.toMatch(/has not changed/iu);
      expect(part).not.toMatch(/Choose a new password, or do nothing/iu);
    }
  });

  it("never says an administrator sent it or that one should be asked", () => {
    const mail = renderResetMail(RESET);
    for (const part of [mail.subject, mail.text, mail.html]) {
      expect(part).not.toMatch(/administrator/iu);
    }
  });

  it("uses no contraction, in the text or the html", () => {
    const mail = renderResetMail(RESET);
    for (const words of [mail.text, readerWords(mail.html)]) expect(words).not.toMatch(CONTRACTION);
  });

  it("the contraction check sees an apostrophe written as an entity in the html, and ignores quotes in tags and styles", () => {
    for (const written of ["&#39;", "&#x27;", "&apos;", "&rsquo;", "&#8217;", "'", "\u2019"]) {
      expect(readerWords(`<p>do${written}nt</p>`), written).toMatch(CONTRACTION);
    }
    expect(readerWords(`<style>a { font-family: 'Arial' } p:not(.x){}</style><a href='x' title="it's">don't</a>`)).toMatch(CONTRACTION);
    expect(readerWords(`<style>td{font-family:'a'}</style><a href='x' title="it's">fine words</a>`)).not.toMatch(CONTRACTION);
  });

  it("greets by first name, escapes a hostile name in the html and stays plain ASCII in the text", () => {
    const hostile = renderResetMail({ ...RESET, displayName: "<script>alert(1)</script> Raman" });
    expect(hostile.html).not.toContain("<script>");
    expect(hostile.text).toMatch(PLAIN_ASCII);
    expect(renderResetMail(RESET).text).toMatch(PLAIN_ASCII);
    expect(renderResetMail(RESET).text).toContain("Priya");
    expect(renderResetMail(RESET).text).not.toContain("Raman");
  });
});

describe("the password changed mail (ADR-0053 §8, reworded 2026-12-26)", () => {
  it("is titled that the password was changed, with the new preheader", () => {
    const mail = renderPasswordChangedMail(MEMBER);
    expect(mail.subject).toBe("Your Orbit password was changed");
    expect(mail.html).toContain("If that was you, there is nothing to do.");
  });

  it("greets by first name and says the first two paragraphs of section 8, in the text part", () => {
    const text = flat(renderPasswordChangedMail(MEMBER).text);
    expect(text).toMatch(/^Hello Priya,/u);
    expect(text).toContain("Your Orbit password at orbit.example has just been changed.");
    expect(text).toContain(
      "The device that changed it is still signed in. Every other one has been signed out.",
    );
  });

  it("says the same two paragraphs in the html", () => {
    const { html } = renderPasswordChangedMail(MEMBER);
    expect(html).toContain("has just been changed.");
    expect(html).toContain("The device that changed it is still signed in.");
  });

  it("ends, for an account that may reset by mail, by sending it to the sign-in page", () => {
    const { text, html } = renderPasswordChangedMail(MEMBER);
    expect(flat(text)).toContain(
      "Was that not you? Reset your password from the sign-in page now, then tell your administrator.",
    );
    expect(html).toContain("from the sign-in page");
    expect(text).not.toMatch(/another administrator/iu);
    expect(text).not.toMatch(/recovery link on the server/iu);
  });

  it("ends, for an administrator, by sending them to another one", () => {
    const { text, html } = renderPasswordChangedMail(ADMINISTRATOR);
    expect(flat(text)).toContain(
      "Was that not you? Ask another administrator for a new link now.",
    );
    for (const part of [text, html]) {
      expect(part).not.toMatch(/sign-in page/iu);
      expect(part).toMatch(/another administrator/iu);
      expect(part).not.toMatch(/recovery link/iu);
    }
  });

  it("ends, for the primary administrator, with the server: no other administrator can send them a link", () => {
    const { text, html } = renderPasswordChangedMail(PRIMARY);
    expect(flat(text)).toContain("Was that not you? Make a recovery link on the server now.");
    for (const part of [text, html]) {
      expect(part).not.toMatch(/sign-in page/iu);
      expect(part).not.toMatch(/another administrator/iu);
      expect(part).toMatch(/recovery link/iu);
    }
  });

  it("holds no link that sets a password, for any ending", () => {
    for (const context of [MEMBER, ADMINISTRATOR, PRIMARY]) {
      const { text, html } = renderPasswordChangedMail(context);
      expect(text).not.toContain("/setup/");
      expect(html).not.toContain("/setup/");
      expect(text).not.toMatch(/reset-password|\/reset/iu);
      expect(text).not.toMatch(/https?:\/\/[^\s]*\/setup/iu);
    }
  });

  it("no longer uses the first wording", () => {
    for (const context of [MEMBER, ADMINISTRATOR, PRIMARY]) {
      const { text, html } = renderPasswordChangedMail(context);
      for (const part of [text, html]) {
        expect(part).not.toMatch(/was changed\.\s*Only the device/iu);
        expect(part).not.toMatch(/whoever runs this Orbit/iu);
        expect(part).not.toMatch(/Every other\s+device was signed out\./iu);
      }
    }
  });

  it("greets by first name, escapes a hostile name in the html and stays plain ASCII in the text, for every ending", () => {
    for (const context of [MEMBER, ADMINISTRATOR, PRIMARY]) {
      const hostile = renderPasswordChangedMail({ ...context, displayName: "<script>alert(1)</script> Raman" });
      expect(hostile.html).not.toContain("<script>");
      expect(hostile.text).toMatch(PLAIN_ASCII);
      expect(renderPasswordChangedMail(context).text).toContain("Priya");
    }
  });
});
