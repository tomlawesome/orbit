import { describe, expect, it } from "vitest";

import { afterAdd, sentWords } from "../../web/src/routes/settings/mail/sender.js";

/* #2076: after an add the screen says "check sent" or the refusal's own words. */
describe("#2076: what the screen says after an add", () => {
  it("says the check was sent when it went out", () => {
    expect(afterAdd({ checkSent: true }, "a@post.example")).toEqual({ said: sentWords("a@post.example") });
  });

  it("says the refusal's words, trimmed, when the send was refused", () => {
    expect(afterAdd({ checkSent: false, checkRefusal: { code: "sender_check_too_soon", message: " wait a minute " } }, "a@post.example"))
      .toEqual({ problem: "wait a minute" });
  });

  it("says nothing when nothing was added", () => {
    expect(afterAdd({}, "a@post.example")).toEqual({});
  });
});
