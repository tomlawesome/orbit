// @vitest-environment happy-dom
/*
 * A saved setting on the administration screen (#2131, #2012): the row shows
 * what the save answered at once, while the screen is still being read again,
 * and then whatever that read says. A save that was refused never shows the
 * new value, not even while it is out.
 */
import { describe, expect, it, vi } from "vitest";
import { administrationScreen, LAYOUTS } from "../support/administration-screen.mjs";

vi.mock("$lib/backdrops/station.js", () => ({ mountStation: () => () => {} }));
const screen = administrationScreen("saved-first");
const MB = 1_048_576;

/**
 * `was`, `now` and `later`: the words on show before the save, from its answer,
 * and from a read that found somebody else's value; `other` makes that value so.
 * @type {{ name: string, section: string, open: string, field: string, value: string, submit: string, key: string,
 *   was: string, now: string, later: string, other: (orbit: any) => void }[]}
 */
const SETTINGS = [
  { name: "largest document", section: "Documents", open: "change largest document", field: "Largest document, in MB", value: "80", submit: "save",
    key: "POST /api/admin/upload-limit", was: "50 MB", now: "80 MB", later: "61 MB",
    other: (orbit) => Object.assign(orbit.limits.upload, { maxBytes: 61 * MB, overrideBytes: 61 * MB }) },
  { name: "largest message", section: "Mail", open: "change largest message", field: "Largest message, in MB", value: "40", submit: "save",
    key: "POST /api/admin/mail-limit", was: "25 MB", now: "40 MB", later: "31 MB",
    other: (orbit) => Object.assign(orbit.limits.mail, { maxBytes: 31 * MB, overrideBytes: 31 * MB }) },
  { name: "exports kept", section: "Documents", open: "change exports kept", field: "Keep for, in hours", value: "9", submit: "save",
    key: "POST /api/admin/archive-storage", was: "6 hours", now: "9 hours", later: "17 hours",
    other: (orbit) => { orbit.limits.archive.retentionHours = 17; } },
  { name: "public contact", section: "This Orbit", open: "set public contact", field: "Address", value: "ask@harlow.example", submit: "save",
    key: "POST /api/admin/contact", was: "set public contact", now: "ask@harlow.example", later: "help@harlow.example",
    other: (orbit) => { orbit.state.contact.address = "help@harlow.example"; } },
  { name: "sending", section: "Mail", open: "change sending…", field: "Sender address", value: "post@harlow.example", submit: "check and save",
    key: "POST /api/admin/sending", was: "Sending as orbit@harlow.example", now: "Sending as post@harlow.example", later: "Sending as desk@harlow.example",
    other: (orbit) => { orbit.state.sending.senderAddress = "desk@harlow.example"; } },
];

/** Whether the setting's row says what it did before the save. @param {any} s @param {typeof SETTINGS[number]} one */
const asBefore = (s, one) => (one.name === "public contact" ? s.buttons(one.was).length === 1 : s.has(one.was));

describe.each(LAYOUTS)("on the %s", (layout) => {
  /** The setting's form open, with its new value typed. @param {typeof SETTINGS[number]} one */
  async function typed(one) {
    const s = await screen.open({ phone: layout === "phone" });
    await s.section(one.section);
    if (one.name === "largest message") { s.buttons("Connection details")[0].click(); await s.turn(); }
    expect(asBefore(s, one), "the value before").toBe(true);
    expect(s.has(one.now), "the new value before it is saved").toBe(false);
    await s.press(one.open);
    await s.fill(one.field, one.value);
    return s;
  }

  it.each(SETTINGS)("$name: the save's answer shows before the screen is read again, and stays", async (one) => {
    const s = await typed(one);
    const reads = s.orbit.reads.length;
    const release = s.orbit.holdReads();
    await s.press(one.submit);
    expect(s.orbit.wrote(one.key)).toHaveLength(1);
    expect(s.orbit.reads.slice(reads).filter(({ path }) => path.startsWith("/api/admin/")), "nothing has been read again").toEqual([]);
    expect(s.has(one.now), s.text()).toBe(true);
    release();
    await s.turn();
    expect(s.orbit.reads.slice(reads).some(({ path }) => path.startsWith("/api/admin/")), "it was read again").toBe(true);
    expect(s.has(one.now)).toBe(true);
  });

  it.each(SETTINGS)("$name: a read that says something else wins", async (one) => {
    const s = await typed(one);
    const release = s.orbit.holdReads();
    await s.press(one.submit);
    expect(s.has(one.now), s.text()).toBe(true);
    one.other(s.orbit);
    release();
    await s.turn();
    expect(s.has(one.later), s.text()).toBe(true);
    expect(s.has(one.now)).toBe(false);
  });

  it.each(SETTINGS)("$name: a refused save never shows the new value", async (one) => {
    const s = await typed(one);
    s.orbit.refuse(one.key, { status: 409, code: "conflict", message: "Somebody else changed it first" });
    const answer = s.orbit.hold(one.key);
    const release = s.orbit.holdReads();
    await s.press(one.submit);
    expect(s.orbit.wrote(one.key)).toHaveLength(1);
    expect(s.has(one.now), "while the save is out").toBe(false);
    answer();
    await s.turn();
    expect(s.has(one.now), "once it is refused").toBe(false);
    expect(s.field(one.field).value, "what was typed is kept").toBe(one.value);
    /* The open form stands over the row, so it is closed to see what the row says. */
    await s.press("cancel");
    expect(asBefore(s, one), s.text()).toBe(true);
    expect(s.has(one.now), "with the form closed").toBe(false);
    release();
    await s.turn();
    expect(s.has(one.now), "after any read that follows").toBe(false);
  });

  it("sending: only a check that passed shows the new sender", async () => {
    const one = SETTINGS[SETTINGS.length - 1];
    const s = await typed(one);
    /* The answer carries the settings that were tried, so showing them without looking at how the check went is seen. */
    const real = s.orbit.answer;
    s.orbit.answer = async (method, path, body) => {
      if (`${method} ${path}` !== one.key) return real(method, path, body);
      s.orbit.sent.push({ method, path, body });
      return { status: 200, json: { sending: { ...s.orbit.state.sending, senderAddress: body.senderAddress }, outcome: "smtp_rejected" } };
    };
    await s.press(one.submit);
    expect(s.has("Nothing was saved."), s.text()).toBe(true);
    const release = s.orbit.holdReads();
    await s.press(one.submit);
    expect(s.orbit.wrote(one.key)).toHaveLength(2);
    /* The open form stands over the row, so it is closed to see what the row says. */
    await s.press("cancel");
    expect(asBefore(s, one), s.text()).toBe(true);
    expect(s.has(one.now)).toBe(false);
    release();
    await s.turn();
    expect(asBefore(s, one), s.text()).toBe(true);
    expect(s.has(one.now)).toBe(false);
  });
});
