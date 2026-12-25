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

const CHANGED = {
  displayName: "Priya Raman",
  appUrl: "https://orbit.example",
};

const PLAIN_ASCII = /^[\u0000-\u007f]*$/u;

describe("the reset mail", () => {
  it("carries the link exactly as it was given, in the text and in the html", () => {
    const mail = renderResetMail(RESET);
    expect(mail.text).toContain(RESET.link);
    expect(mail.html).toContain(RESET.link);
    expect(mail.text.match(/https?:\/\/\S+/gu)).toEqual([RESET.link]);
  });

  it("says the link works for 20 minutes when it was given 20 minutes", () => {
    const mail = renderResetMail(RESET);
    expect(mail.text).toMatch(/20 minutes/u);
    expect(mail.html).toMatch(/20 minutes/u);
    expect(mail.text).not.toMatch(/4 hours/u);
  });

  it("says the link works for 4 hours when it was given 4 hours", () => {
    const mail = renderResetMail({ ...RESET, expiresInMs: 4 * HOUR_MS });
    expect(mail.text).toMatch(/4 hours/u);
    expect(mail.html).toMatch(/4 hours/u);
    expect(mail.text).not.toMatch(/20 minutes/u);
  });

  it("tells somebody who did not ask that nothing has changed", () => {
    const { text, html } = renderResetMail(RESET);
    expect(text).toMatch(/password has not changed/iu);
    expect(html).toMatch(/password has not changed/iu);
  });

  it("never says an administrator sent it or that one should be asked", () => {
    const mail = renderResetMail(RESET);
    for (const part of [mail.subject, mail.text, mail.html]) {
      expect(part).not.toMatch(/administrator/iu);
    }
  });

  it("greets by first name, escapes a hostile name in the html and stays plain ASCII in the text", () => {
    const hostile = renderResetMail({ ...RESET, displayName: "<script>alert(1)</script> Raman" });
    expect(hostile.html).not.toContain("<script>");
    expect(hostile.text).toMatch(PLAIN_ASCII);
    expect(renderResetMail(RESET).text).toContain("Priya");
    expect(renderResetMail(RESET).text).not.toContain("Raman");
  });
});

describe("the password changed mail", () => {
  it("is titled that the password was changed", () => {
    expect(renderPasswordChangedMail(CHANGED).subject).toBe("Your Orbit password was changed");
  });

  it("says every session was signed out and what to do if it was not you", () => {
    const { text, html } = renderPasswordChangedMail(CHANGED);
    for (const part of [text, html]) {
      expect(part).toMatch(/signed out/iu);
      expect(part).toMatch(/not you/iu);
    }
  });

  it("holds no link that sets a password", () => {
    const { text, html } = renderPasswordChangedMail(CHANGED);
    expect(text).not.toContain("/setup/");
    expect(html).not.toContain("/setup/");
    expect(text).not.toMatch(/reset-password|\/reset/iu);
  });

  it("greets by first name, escapes a hostile name in the html and stays plain ASCII in the text", () => {
    const hostile = renderPasswordChangedMail({ ...CHANGED, displayName: "<script>alert(1)</script> Raman" });
    expect(hostile.html).not.toContain("<script>");
    expect(hostile.text).toMatch(PLAIN_ASCII);
    expect(renderPasswordChangedMail(CHANGED).text).toContain("Priya");
  });
});
