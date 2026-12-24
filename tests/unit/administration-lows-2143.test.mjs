// @vitest-environment happy-dom
/*
 * The low findings on the administration screen that #2143 settles, each by the
 * label of the point it belongs to (W-F10, W-W16, ...): what the reader sees and
 * what is sent, on the desk and on the phone. Written from the specification
 * alone, before the code that makes them pass.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { themePreferenceUpdateSchema } from "../../src/lib/preferences.ts";
import { FAILED_JOB, FIVE, MAILBOX, NOW, PASSWORD, SCENES } from "../support/administration-answers.mjs";
import { administrationScreen, LAYOUTS } from "../support/administration-screen.mjs";

vi.mock("$lib/backdrops/station.js", () => ({ mountStation: () => () => {} }));
const screen = administrationScreen("lows-2143");
afterEach(() => { vi.restoreAllMocks(); });

const START = "POST /api/auth/step-up/start";
const DRAFT = "orbit-local-user-draft";
const MAILBOX_POST = "POST /api/admin/mailbox", SENDING_POST = "POST /api/admin/sending";
const USERS_POST = "POST /api/admin/users", SYSTEMS_POST = "POST /api/admin/systems";
const LIFECYCLE = "POST /api/households/hh-allotment/lifecycle";
const REFUSED = { status: 409, code: "conflict", message: "Orbit could not do that just now" };
const FAKE_ID = (/** @type {string} */ four) => `${four}0000-0000-4000-8000-000000000000`;

/** The place that answers for the screen's wording of the words in `scope`: the innermost elements that say this. @param {any} s @param {string} words */
const innermost = (s, words, scope = s.root()) => {
  const all = /** @type {Element[]} */ (s.all("*", scope).filter((/** @type {Element} */ el) => s.has(words, el)));
  return all.filter((el) => !all.some((other) => other !== el && el.contains(other)));
};
/** Whether a screen reader is told of this element when it appears. @param {Element} el */
const announced = (el) => el.getAttribute("role") === "alert" || el.closest("[role=alert]") !== null || el.querySelector("[role=alert]") !== null;
/** @param {any} s @param {string} words */
const alertsSaying = (s, words) => innermost(s, words).filter(announced);

/** What the way to the provider does on this page: the page is left, and the place it goes to is written down. */
const leave = () => {
  /** @type {string[]} */
  const handedOver = [];
  vi.spyOn(window.location, "assign").mockImplementation((to) => { handedOver.push(String(to)); });
  return handedOver;
};
const kept = () => JSON.parse(sessionStorage.getItem(DRAFT) ?? "null");

/* ───────────────────────────── 1. W-F10, W-W11 ───────────────────────────── */

describe.each(LAYOUTS)("W-F10, W-W11: the owner after the provider, on the %s", (layout) => {
  const phone = layout === "phone";
  const back = (/** @type {Record<string, any>} */ draft, /** @type {any} */ scene = {}) =>
    screen.open({ phone, scene: { hasPassword: false, handover: true, ...scene }, at: "?stepup=system_create", draft: { intent: "system_create", ...draft } });
  const create = async (/** @type {any} */ s) => { await s.press("create it"); return s.orbit.wrote(SYSTEMS_POST); };

  it("with yourself in the list, the owner is you, and is sent", async () => {
    const s = await back({ systemName: "Shed", systemOwner: "" });
    expect(s.field("Name").value).toBe("Shed");
    expect(s.text(s.picker("Owner"))).toMatch(/^Ned Harlow/);
    expect(await create(s)).toEqual([expect.objectContaining({ name: "Shed", ownerId: "u-fixture" })]);
  });

  it("with yourself not in the list, the owner is the first person shown, and is sent", async () => {
    const s = await back({ systemName: "Shed", systemOwner: "" }, { users: FIVE().filter((one) => one.id !== "u-fixture") });
    const shown = await s.options("Owner");
    await s.key("Escape");
    expect(shown[0]).toBe("Emma Harlow");
    expect(s.text(s.picker("Owner"))).toBe(shown[0]);
    expect(await create(s)).toEqual([expect.objectContaining({ name: "Shed", ownerId: "u-emma" })]);
  });

  it("an owner picked before the trip is kept, and is sent", async () => {
    const s = await back({ systemName: "Shed", systemOwner: "u-sue" });
    expect(s.text(s.picker("Owner"))).toMatch(/^Sue Harlow/);
    expect(await create(s)).toEqual([expect.objectContaining({ name: "Shed", ownerId: "u-sue" })]);
  });

  it("the whole way: press “new system”, prove who you are, come back, and the owner is you", async () => {
    const handedOver = leave();
    const first = await screen.open({ phone, scene: { hasPassword: false, handover: true } });
    await first.section("Systems");
    await first.press("new system");
    expect(handedOver, "it left for the provider").toHaveLength(1);
    const draft = kept();
    expect(draft).toMatchObject({ intent: "system_create" });
    first.close();
    sessionStorage.clear();
    const s = await back(draft);
    expect(s.text(s.picker("Owner"))).toMatch(/^Ned Harlow/);
    await s.fill("Name", "Shed");
    expect(await create(s)).toEqual([expect.objectContaining({ ownerId: "u-fixture" })]);
  });
});

/* ───────────────────────────── 2. W-F1, W-F5 ───────────────────────────── */

describe.each(LAYOUTS)("W-F1, W-F5: the day a setup link lapses, in the reader's own time zone, on the %s", (layout) => {
  const phone = layout === "phone";
  /** A zone, the instant the link ends, and its day in that zone (short, long). The UTC day is 28 December in both. */
  const CASES = [
    ["ahead of UTC: the local day is the next one", "Pacific/Auckland", "2026-12-28T23:30:00.000Z", "29 Dec", "29 December"],
    ["behind UTC: the local day is the one before", "America/Los_Angeles", "2026-12-28T01:30:00.000Z", "27 Dec", "27 December"],
  ];
  /** The server answers that the link ends then, on the answer and on the list of people. @param {string} iso */
  const endsAt = (iso) => (/** @type {any} */ orbit) => {
    const real = orbit.answer;
    orbit.answer = async (/** @type {string} */ method, /** @type {string} */ path, /** @type {any} */ body) => {
      const answer = await real(method, path, body);
      if (answer?.json?.expiresAt) {
        answer.json.expiresAt = iso;
        const id = answer.json.user?.id ?? /\/users\/([^/]+)\/setup-link$/.exec(path)?.[1];
        const user = orbit.state.users.find((/** @type {any} */ one) => one.id === id);
        if (user) user.setupLinkEndsAt = iso;
      }
      return answer;
    };
  };
  /** @param {string} zone @param {() => Promise<void>} run */
  const inZone = async (zone, run) => {
    const before = process.env.TZ;
    process.env.TZ = zone;
    try {
      expect(Intl.DateTimeFormat().resolvedOptions().timeZone, "the zone took").toBe(zone);
      await run();
    } finally {
      if (before === undefined) delete process.env.TZ; else process.env.TZ = before;
    }
  };

  it.each(CASES)("a new setup link, %s", async (_name, zone, iso, short, long) => {
    await inZone(zone, async () => {
      const s = await screen.open({ phone, before: endsAt(iso) });
      await s.press("Send a new setup link", await s.person("Emma Harlow"));
      await s.fill("Your password", PASSWORD);
      await s.press("send the link");
      expect(s.orbit.wrote("POST /api/admin/users/u-emma/setup-link")).toHaveLength(1);
      expect(s.has(`valid until ${long}`, s.card("Emma Harlow")), s.text()).toBe(true);
      if (phone) expect(s.wakes.join(" ")).toContain(`setup link sent · lapses ${short}`);
      if (phone) expect(s.wakes.join(" ")).not.toContain("lapses 28 Dec");
    });
  });

  it.each(CASES)("an invitation, %s", async (_name, zone, iso, short, long) => {
    await inZone(zone, async () => {
      const s = await screen.open({ phone, before: endsAt(iso) });
      if (phone) await s.section("People");
      await s.press("invite someone");
      await s.fill("Their email", "newcomer@harlow.example");
      await s.fill("Their name", "Newcomer Harlow");
      await s.fill("Your password", PASSWORD);
      await s.press("send the invite");
      expect(s.orbit.wrote(USERS_POST)).toHaveLength(1);
      s.row("Newcomer Harlow").click();
      await s.turn();
      expect(s.has(`The setup link works until ${long}.`, s.card("Newcomer Harlow")), s.text()).toBe(true);
      if (phone) expect(s.wakes.join(" ")).toContain(`setup link sent · lapses ${short}`);
      if (phone) expect(s.wakes.join(" ")).not.toContain("lapses 28 Dec");
    });
  });
});

/* ───────────────────────────── 3. W-W16 ───────────────────────────── */

describe.each(LAYOUTS)("W-W16: a button that has sent something says so, on the %s", (layout) => {
  const phone = layout === "phone";
  const NEW = "ned.new@harlow.example";
  /** @typedef {{ name: string, busy: string, submit: string | null, back?: string | null, key: string, scene?: any, section?: string, prep?: (s: any) => Promise<void> }} Busy */
  /** @type {Busy[]} */
  const ROWS = [
    { name: "save", busy: "saving…", submit: "save", key: "POST /api/admin/upload-limit", section: "Documents",
      prep: async (s) => { await s.press("change largest document"); await s.fill("Largest document, in MB", "80"); } },
    { name: "check and save", busy: "checking…", submit: "check and save", key: SENDING_POST, scene: SCENES.sending, section: "Mail",
      prep: async (s) => { await s.press("set up sending"); } },
    { name: "test this mailbox", busy: "checking…", submit: "test this mailbox", key: "POST /api/admin/operations/imap-test", section: "Mail" },
    { name: "test outgoing mail", busy: "checking…", submit: "test outgoing mail", key: "POST /api/admin/operations/smtp-test", section: "Mail" },
    { name: "send the invite", busy: "sending…", submit: "send the invite", key: USERS_POST, section: "People",
      prep: async (s) => {
        await s.press("invite someone");
        await s.fill("Their email", "newcomer@harlow.example");
        await s.fill("Their name", "Newcomer Harlow");
        await s.fill("Your password", PASSWORD);
      } },
    { name: "send the link", busy: "sending…", submit: "send the link", key: "POST /api/admin/users/u-emma/setup-link",
      prep: async (s) => { await s.press("Send a new setup link", await s.person("Emma Harlow")); await s.fill("Your password", PASSWORD); } },
    { name: "change address", busy: "setting…", submit: "change address", key: "PUT /api/admin/users/u-emma/email",
      prep: async (s) => { await s.press("Change address", await s.person("Emma Harlow")); await s.fill("New address", "emma.new@harlow.example"); await s.fill("Your password", PASSWORD); } },
    { name: "set the address", busy: "setting…", submit: "set the address", key: "PUT /api/admin/users/u-sue/email", scene: SCENES.damaged,
      prep: async (s) => { await s.press("Set their address", await s.person("Sue Harlow")); await s.fill("Address", "sue.new@harlow.example"); await s.fill("Your password", PASSWORD); } },
    { name: "yes, use …", busy: "setting…", submit: `yes, use ${NEW}`, back: null, key: "PUT /api/admin/users/u-fixture/email",
      prep: async (s) => {
        await s.press("Change my address", await s.person("Ned Harlow"));
        await s.fill("New address", NEW);
        await s.fill("Your password", PASSWORD);
        await s.press("check the address");
      } },
    { name: "create it", busy: "creating…", submit: "create it", key: SYSTEMS_POST, section: "Systems",
      prep: async (s) => { await s.press("new system"); await s.fill("Name", "Shed"); await s.fill("Your password", PASSWORD); } },
  ];
  const ready = async (/** @type {Busy} */ row, /** @type {any} */ before = undefined) => {
    const s = await screen.open({ phone, scene: row.scene, before });
    if (row.section) await s.section(row.section);
    await row.prep?.(s);
    return s;
  };

  it.each(ROWS)("“$name” says “$busy” while it is out, sends once however often it is pressed, and has its own words back when it is done", async (row) => {
    const s = await ready(row);
    const release = s.orbit.hold(row.key);
    await s.press(/** @type {string} */ (row.submit));
    expect(s.orbit.wrote(row.key)).toHaveLength(1);
    expect(s.buttons(row.busy), s.text()).toHaveLength(1);
    expect(s.buttons(/** @type {string} */ (row.submit)), "its own words are not there while it is out").toEqual([]);
    s.button(row.busy).click();
    await s.turn();
    expect(s.orbit.wrote(row.key), "a second press sends nothing").toHaveLength(1);
    release();
    await s.turn();
    expect(s.buttons(row.busy), "done").toEqual([]);
  });

  it.each(ROWS)("“$name” has its own words back when it is refused", async (row) => {
    const s = await ready(row, (/** @type {any} */ orbit) => orbit.refuse(row.key, REFUSED));
    const release = s.orbit.hold(row.key);
    await s.press(/** @type {string} */ (row.submit));
    expect(s.buttons(row.busy), s.text()).toHaveLength(1);
    release();
    await s.turn();
    expect(s.orbit.wrote(row.key)).toHaveLength(1);
    expect(s.buttons(row.busy), "refused").toEqual([]);
    if (row.back !== null) s.button(/** @type {string} */ (row.submit));
  });

  it("“Run the setup check” says “Checking…” on its second line while it is out, and sends once", async () => {
    const s = await screen.open({ phone });
    await s.section("Mail");
    await s.press("More for the mailbox");
    const release = s.orbit.hold(MAILBOX_POST);
    await s.press("Run the setup check");
    expect(s.orbit.wrote(MAILBOX_POST)).toHaveLength(1);
    expect(s.has("Checking…", s.button("Run the setup check")), s.text()).toBe(true);
    expect(s.has("Tests that forwarded mail finds the right system", s.button("Run the setup check"))).toBe(false);
    s.button("Run the setup check").click();
    await s.turn();
    expect(s.orbit.wrote(MAILBOX_POST)).toHaveLength(1);
    release();
    await s.turn();
    expect(s.has("Checking…")).toBe(false);
  });

  it("a button with no word in that list, “resume”, keeps its own", async () => {
    const s = await screen.open({ phone, scene: { mailbox: MAILBOX({ enabled: false }) } });
    await s.section("Mail");
    const release = s.orbit.hold(MAILBOX_POST);
    await s.press("resume");
    expect(s.buttons("resume")).toHaveLength(1);
    expect(s.button("resume").getAttribute("aria-busy")).toBe("true");
    expect(s.text(s.button("resume"))).toBe("resume");
    release();
    await s.turn();
  });
});

/* ───────────────────────────── 3b. every other button that sends ───────────────────────────── */

describe.each(LAYOUTS)("every other button that sends keeps its words and says aria-busy while it is out, on the %s", (layout) => {
  const phone = layout === "phone";
  /** @typedef {{ name: string, final: string, key: string, scene?: any, section?: string, prep?: (s: any) => Promise<void> }} Quiet */
  /** @type {Quiet[]} */
  const ROWS = [
    { name: "resume", final: "resume", key: MAILBOX_POST, scene: { mailbox: MAILBOX({ enabled: false }) }, section: "Mail" },
    { name: "pause", final: "Pause collecting", key: MAILBOX_POST, section: "Mail", prep: async (s) => { await s.press("More for the mailbox"); } },
    { name: "restore", final: "restore", key: LIFECYCLE, scene: SCENES.systems, section: "Systems" },
    { name: "placing", final: "place Emma", key: "POST /api/households/hh-mumdad-2480/members",
      prep: async (s) => { await s.press("Place in a system", await s.person("Emma Harlow")); await s.choose("System", "Mum & Dad’s"); } },
    { name: "disabling", final: "disable Emma", key: "PATCH /api/admin/users",
      prep: async (s) => { await s.press("Disable", await s.person("Emma Harlow")); } },
    { name: "letting someone sign in again", final: "enable Hugo", key: "PATCH /api/admin/users", scene: SCENES.many,
      prep: async (s) => { const card = await s.person("Hugo Lind"); await s.press(s.buttons("Enable", card).length ? "Enable" : "Let them sign in again", card); } },
    { name: "admin access", final: "give admin access", key: "PUT /api/admin/users",
      prep: async (s) => { await s.press("Give admin access", await s.person("Emma Harlow")); await s.fill("Your password", PASSWORD); } },
    { name: "delete for good", final: "delete for good", key: LIFECYCLE, scene: SCENES.systems, section: "Systems",
      prep: async (s) => { await s.press("delete now…"); await s.fill("Type The Allotment to confirm", "The Allotment"); } },
    { name: "removing the mailbox password", final: "remove it", key: MAILBOX_POST, section: "Mail",
      prep: async (s) => { await s.press("More for the mailbox"); await s.press("Remove the mailbox password"); } },
    { name: "changing every address", final: "change every address", key: MAILBOX_POST, section: "Mail",
      prep: async (s) => { await s.press("More for the mailbox"); await s.press("Change every system’s address"); } },
  ];

  it.each(ROWS)("$name: “$final” is aria-busy while out, and not after", async (row) => {
    const s = await screen.open({ phone, scene: row.scene });
    if (row.section) await s.section(row.section);
    await row.prep?.(s);
    const found = () => s.buttons(row.final);
    const release = s.orbit.hold(row.key);
    await s.press(row.final);
    expect(s.orbit.wrote(row.key)).toHaveLength(1);
    expect(found(), s.text()).toHaveLength(1);
    expect(found()[0].getAttribute("aria-busy")).toBe("true");
    release();
    await s.turn();
    expect(found().filter((el) => el.getAttribute("aria-busy") === "true")).toEqual([]);
  });
});

/* ───────────────────────────── 4. W-W19 ───────────────────────────── */

describe.each(LAYOUTS)("W-W19: a job being retried says why it failed and how often it was tried, on the %s", (layout) => {
  const phone = layout === "phone";
  const retrying = (/** @type {object} */ over) => ({ ...FAILED_JOB(), status: "retry", attempts: 2, lastErrorCode: "scanner_timeout", ...over });
  const open = async (/** @type {any} */ job, /** @type {any} */ jobCounts = { completed: 41, retry: 1 }) => {
    const s = await screen.open({ phone, scene: { jobs: [...SCENES.trouble.jobs.filter((/** @type {any} */ one) => one.status !== "failed"), job], jobCounts } });
    await s.section("Documents");
    await s.press("Recent jobs");
    return s;
  };
  /** The row of a job: the smallest place that has its name and its state. @param {any} s @param {string} id @param {string} state */
  const rowOf = (s, id, state) => /** @type {Element} */ (s.all("*").filter((/** @type {Element} */ el) => s.has(`job ${id}`, el) && s.has(state, el)).at(-1));

  it("gives the reason and the tries, as a failed job does", async () => {
    const s = await open(retrying({}));
    expect(s.has("The scanner took too long. Tried 2 times", rowOf(s, "4c1e", "retrying")), s.text()).toBe(true);
    expect(s.has("retrying", rowOf(s, "4c1e", "retrying"))).toBe(true);
  });

  it("gives the reason the scanner not answering has", async () => {
    const s = await open(retrying({ lastErrorCode: "scanner_unavailable", attempts: 3 }));
    expect(s.has("The virus scanner didn’t answer. Tried 3 times", rowOf(s, "4c1e", "retrying"))).toBe(true);
  });

  it("with no reason from the server, says only the tries", async () => {
    const s = await open(retrying({ lastErrorCode: null }));
    const row = rowOf(s, "4c1e", "retrying");
    expect(s.has("Tried 2 times", row), s.text()).toBe(true);
    expect(s.text(row)).not.toMatch(/reason not named|scanner|took too long|null|undefined/);
  });

  it("says one try as one", async () => {
    const s = await open(retrying({ attempts: 1 }));
    expect(s.has("The scanner took too long. Tried 1 time", rowOf(s, "4c1e", "retrying"))).toBe(true);
    expect(s.text(rowOf(s, "4c1e", "retrying"))).not.toMatch(/Tried 1 times/);
  });

  it.each([["a running job", "processing", "running"], ["a queued job", "pending", "queued"], ["a finished job", "completed", "done"]])(
    "%s is unchanged: no reason, no tries", async (_name, status, word) => {
      const s = await open({ ...FAILED_JOB(), status, attempts: 2, lastErrorCode: "scanner_timeout" }, { completed: 41 });
      const row = rowOf(s, "4c1e", word);
      expect(s.has(word, row), s.text()).toBe(true);
      expect(s.text(row)).not.toMatch(/Tried|took too long/);
    });
});

/* ───────────────────────────── 5. W-F2, W-F3 ───────────────────────────── */

describe.each(LAYOUTS)("W-F2, W-F3: “documents couldn’t be read” only when every failure is listed and is a scan, on the %s", (layout) => {
  const phone = layout === "phone";
  const scan = FAILED_JOB();
  const another = { ...scan, id: FAKE_ID("7e5a") };
  const preview = { ...scan, id: FAKE_ID("8d22"), kind: "preview", lastErrorCode: null };
  const COUNTS = (/** @type {number} */ failed) => ({ completed: 41, failed });
  /** What “Needs you” says, what the Documents section says, and what the phone's list says of Documents. @param {any[]} failed @param {number} failures */
  const read = async (failed, failures) => {
    const s = await screen.open({ phone, scene: { jobs: [...SCENES.trouble.jobs.filter((/** @type {any} */ one) => one.status !== "failed"), ...failed], jobCounts: COUNTS(failures) } });
    const needs = s.problems().map((/** @type {Element} */ row) => s.text(row));
    const summary = phone ? s.text(s.navButton("Documents")) : "";
    await s.section("Documents");
    const said = s.text(/** @type {Element} */ (s.all("h2").find((/** @type {Element} */ h) => s.text(h) === "Documents")?.closest("section")));
    return { needs, said, summary };
  };

  it.each([
    ["more failed than the list holds", [scan], 3, "3 document jobs failed", "Three jobs failed"],
    ["one listed scan and one that is not listed", [scan], 2, "2 document jobs failed", "Two jobs failed"],
    ["two listed scans and one that is not listed", [scan, another], 3, "3 document jobs failed", "Three jobs failed"],
    ["every one listed, one of them not a scan", [scan, another, preview], 3, "3 document jobs failed", "Three jobs failed"],
  ])("%s: the jobs are counted, not said to be unread documents", async (_name, failed, failures, title, line) => {
    const { needs, said, summary } = await read(failed, failures);
    expect(needs).toHaveLength(1);
    expect(needs[0].startsWith(title), needs[0]).toBe(true);
    expect(said).toContain(`${title}.`);
    expect(`${needs[0]} ${said} ${summary}`).not.toMatch(/couldn’t be read/);
    if (phone) expect(summary).toContain(line);
  });

  it("all listed and all scans: still “couldn’t be read”", async () => {
    const { needs, said, summary } = await read([scan, another], 2);
    expect(needs).toHaveLength(1);
    expect(needs[0].startsWith("2 documents couldn’t be read"), needs[0]).toBe(true);
    expect(said).toContain("Two documents couldn’t be read.");
    if (phone) expect(summary).toContain("Two couldn’t be read");
  });

  it("one listed scan and no more: still “couldn’t be read”", async () => {
    const { needs, said, summary } = await read([scan], 1);
    expect(needs[0].startsWith("A document couldn’t be read"), needs[0]).toBe(true);
    expect(said).toContain("One document couldn’t be read.");
    if (phone) expect(summary).toContain("One couldn’t be read");
  });

  it("one failure that is not a scan: “A document job failed”", async () => {
    const { needs, said, summary } = await read([preview], 1);
    expect(needs[0].startsWith("A document job failed"), needs[0]).toBe(true);
    expect(said).toContain("A document job failed.");
    expect(`${needs[0]} ${said} ${summary}`).not.toMatch(/couldn’t be read/);
  });
});

/* ───────────────────────────── 6. W-W1 ───────────────────────────── */

describe.each(LAYOUTS)("W-W1: a mail test while another runs, on the %s", (layout) => {
  it.each([
    ["test this mailbox", "mailbox", "verification_pending"],
    ["test this mailbox", "mailbox", "retrying"],
    ["test outgoing mail", "relay", "verification_pending"],
    ["test outgoing mail", "relay", "retrying"],
  ])("“%s”, answered “%s”: says a test is already running, never that it passed", async (button, probe, result) => {
    const s = await screen.open({ phone: layout === "phone" });
    await s.section("Mail");
    s.orbit.state.probes[probe] = { result, at: NOW };
    await s.press(button);
    const WORDS = "A test is already running. Try again in a moment.";
    expect(s.has(WORDS), s.text()).toBe(true);
    expect(s.has("The test passed just now.")).toBe(false);
    expect(s.all("[role=status]").filter((/** @type {Element} */ el) => s.has(WORDS, el)), "announced").not.toEqual([]);
  });
});

/* ───────────────────────────── 7. W-S1 ───────────────────────────── */

describe.each(LAYOUTS)("W-S1: the exports form says what the old one said, on the %s", (layout) => {
  it("the oldest goes, then the oldest downloaded one", async () => {
    const s = await screen.open({ phone: layout === "phone" });
    await s.section("Documents");
    await s.press("change exports kept");
    expect(s.has("When a system has more than its number, the oldest goes. When all of them pass the space, the oldest downloaded one goes first.")).toBe(true);
    expect(s.has("The oldest export goes first when there’s no room.")).toBe(false);
  });
});

/* ───────────────────────────── 8. W-R1 ───────────────────────────── */

describe.each(LAYOUTS)("W-R1: backing out of the provider's page, on the %s", (layout) => {
  const phone = layout === "phone";
  const pageshow = (/** @type {boolean} */ persisted) => window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted }));
  /** An invitation typed in, its proof already spent on a refused send, so the next press goes to the provider: the page is left. */
  const gone = async () => {
    const handedOver = leave();
    const local = { email: "newcomer@harlow.example", displayName: "Newcomer Harlow", expiresInDays: 5 };
    const s = await screen.open({
      phone, scene: { hasPassword: false, handover: true }, at: "?stepup=local_user_create", draft: { intent: "local_user_create", local },
      before: (orbit) => orbit.refuse(USERS_POST, { status: 409, code: "conflict", message: "That person is already gone" }),
    });
    await s.press("send the invite");
    expect(s.orbit.wrote(START), "the proof that came back is used first").toEqual([]);
    await s.press("send the invite");
    expect(s.orbit.wrote(START), "the trip began").toHaveLength(1);
    expect(handedOver).toHaveLength(1);
    expect(kept(), "the draft is kept for the way back").not.toBeNull();
    return { s, handedOver };
  };

  it("a page brought back from memory: the same press starts the trip again, with what was typed, and the draft is dropped", async () => {
    const { s, handedOver } = await gone();
    pageshow(true);
    await s.turn();
    expect(sessionStorage.getItem(DRAFT), "the draft kept for the way back is dropped").toBeNull();
    expect(s.field("Their email").value).toBe("newcomer@harlow.example");
    expect(s.field("Their name").value).toBe("Newcomer Harlow");
    expect(s.button("send the invite").getAttribute("aria-busy")).not.toBe("true");
    await s.press("send the invite");
    expect(s.orbit.wrote(START)).toHaveLength(2);
    expect(handedOver).toHaveLength(2);
    expect(kept(), "and the new trip keeps its own").not.toBeNull();
  });

  it("a pageshow that is not from memory changes nothing", async () => {
    const { s, handedOver } = await gone();
    const draft = sessionStorage.getItem(DRAFT);
    pageshow(false);
    await s.turn();
    expect(sessionStorage.getItem(DRAFT)).toBe(draft);
    await s.press("send the invite");
    expect(s.orbit.wrote(START)).toHaveLength(1);
    expect(handedOver).toHaveLength(1);
  });
});

/* ───────────────────────────── 9. W-F11, W-W2 ───────────────────────────── */

describe.each(LAYOUTS)("W-F11, W-W2: “hide it” with the signed-in account unread, on the %s", (layout) => {
  const phone = layout === "phone";
  const ROW = "No recovery bundle saved";
  /* Stored values that are none of the defaults, so a guess could not pass for them. */
  const STORED = { themeId: "clouds", textSize: "large", labelDays: 14, skyDriver: "warning", planetSize: "importance" };
  const BUNDLE = { ...SCENES.bundle, preferences: STORED };
  const hide = async (/** @type {any} */ s) => {
    await s.press("hide", s.problem(ROW));
    await s.press("hide it");
  };
  const said = (/** @type {any} */ s) => s.all("[role=alert]").map((el) => s.text(el)).filter(Boolean);

  it("the account answers again by the time it is pressed: one save with the stored choices, and the row goes", async () => {
    const s = await screen.open({ phone, scene: BUNDLE, before: (orbit) => orbit.fails("session") });
    s.orbit.recovers();
    await hide(s);
    const sent = s.orbit.wrote("PUT /api/preferences");
    expect(sent).toHaveLength(1);
    expect(sent[0].recoveryBundleWarningDismissedAt).toEqual(expect.any(String));
    expect(sent[0].theme, "stored theme").toBe("clouds");
    expect(sent[0].textSize, "stored text size").toBe("large");
    expect(sent[0].labelDays, "stored label days").toBe(14);
    expect(sent[0].skyDriver, "stored sky driver").toBe("warning");
    expect(sent[0].planetSize, "stored planet size").toBe("importance");
    expect(themePreferenceUpdateSchema.safeParse(sent[0]).success, "the route takes it").toBe(true);
    expect(s.has(ROW), s.text()).toBe(false);
    expect(s.buttons("hide it")).toEqual([]);
  });

  it("the account still cannot be read when it is pressed: nothing is sent, it is said and announced, and the row stays", async () => {
    const s = await screen.open({ phone, scene: BUNDLE, before: (orbit) => orbit.fails("session") });
    await hide(s);
    expect(s.orbit.wrote("PUT /api/preferences"), "no guessed settings go out").toHaveLength(0);
    expect(said(s), "it is said, and announced").not.toEqual([]);
    expect(s.has(ROW), s.text()).toBe(true);
  });

  it("the account answers again but the save is refused: it is said, and the row stays", async () => {
    const s = await screen.open({ phone, scene: BUNDLE, before: (orbit) => {
      orbit.fails("session");
      orbit.refuse("PUT /api/preferences", { status: 409, code: "conflict", message: "Somebody else changed it first" });
    } });
    s.orbit.recovers();
    await hide(s);
    expect(s.orbit.wrote("PUT /api/preferences")).toHaveLength(1);
    expect(said(s), "it is said, and announced").not.toEqual([]);
    expect(s.has(ROW), s.text()).toBe(true);
  });

  it("a key change completed after hiding it brings the row back", async () => {
    const s = await screen.open({ phone, scene: BUNDLE, before: (orbit) => orbit.fails("session") });
    s.orbit.recovers();
    await hide(s);
    expect(s.has(ROW)).toBe(false);
    s.orbit.state.bundle.rotationCompletedAt = "2026-12-22T09:00:00.000Z";
    await s.section("People");
    await s.press("try again");
    if (phone) await s.press("‹ Administration");
    s.problem(ROW);
  });
});

/* ───────────────────────────── 10. W-W9, W-W12 ───────────────────────────── */

describe.each(LAYOUTS)("W-W9, W-W12: “new system” missing with no reason, on the %s", (layout) => {
  const phone = layout === "phone";
  const HEADING = "A new system can’t be made just now.";
  const PEOPLE_WORDS = "Orbit couldn’t read the list of people, so there’s nobody to pick as its owner.";
  const ACCOUNT_WORDS = "Orbit couldn’t tell who is signed in.";
  const open = async (/** @type {string[]} */ ...failing) => {
    const s = await screen.open({ phone, before: (orbit) => orbit.fails(...failing) });
    await s.section("Systems");
    return s;
  };
  /** The warning rows that carry the heading: the innermost ones. @param {any} s */
  const rows = (s) => {
    const found = /** @type {HTMLElement[]} */ (s.all("[data-severity]").filter((/** @type {Element} */ el) => s.has(HEADING, el)));
    return found.filter((el) => !found.some((other) => other !== el && el.contains(other)));
  };

  it.each([
    ["the list of people unread", ["users"], `${PEOPLE_WORDS} Nothing has changed.`, `${PEOPLE_WORDS} Tried again, still no answer. Nothing has changed.`],
    ["the signed-in account unread", ["session"], `${ACCOUNT_WORDS} Nothing has changed.`, `${ACCOUNT_WORDS} Tried again, still no answer. Nothing has changed.`],
    ["both unread: one row, and it says only the account", ["users", "session"], `${ACCOUNT_WORDS} Nothing has changed.`, `${ACCOUNT_WORDS} Tried again, still no answer. Nothing has changed.`],
  ])("%s: no “new system”, a warning row says why, and says so again after a “try again” that did not help", async (_name, failing, first, again) => {
    const s = await open(...failing);
    expect(s.buttons("new system"), "nothing to press").toEqual([]);
    expect(rows(s), s.text()).toHaveLength(1);
    const row = () => rows(s)[0];
    expect(row().dataset.severity).toBe("warn");
    expect(s.has(first, row()), s.text(row())).toBe(true);
    expect(s.has("Tried again", row())).toBe(false);
    expect(announced(row()), "announced like the other unread parts").toBe(true);
    if (failing.length === 2) expect(s.has("list of people", row())).toBe(false);
    await s.press("try again", row());
    expect(rows(s)).toHaveLength(1);
    expect(s.has(again, row()), s.text(row())).toBe(true);
    expect(s.buttons("new system")).toEqual([]);
  });

  it("with both reads back, the row goes and “new system” returns", async () => {
    const s = await open("users", "session");
    s.orbit.recovers();
    await s.press("try again", rows(s)[0]);
    expect(rows(s)).toEqual([]);
    expect(s.has(HEADING)).toBe(false);
    s.button("new system");
  });

  it("with one of the two still unread, the row stays and says that one", async () => {
    const s = await open("users", "session");
    s.orbit.recovers();
    s.orbit.fails("session");
    await s.press("try again", rows(s)[0]);
    expect(s.has(ACCOUNT_WORDS, rows(s)[0])).toBe(true);
    expect(s.buttons("new system")).toEqual([]);
  });

  it("with nothing unread there is no such row", async () => {
    const s = await screen.open({ phone });
    await s.section("Systems");
    expect(rows(s)).toEqual([]);
    s.button("new system");
  });

  it.each([
    ["the list of people unread", "users"],
    ["the signed-in account unread", "session"],
  ])("back from the provider with a draft, %s: the row, not the form; after “try again” the form has what was typed", async (_name, key) => {
    leave();
    const s = await screen.open({
      phone, scene: { hasPassword: false, handover: true }, at: "?stepup=system_create",
      draft: { intent: "system_create", systemName: "Shed", systemOwner: "u-sue" }, before: (orbit) => orbit.fails(key),
    });
    if (!s.has(HEADING)) await s.section("Systems");
    expect(rows(s), s.text()).toHaveLength(1);
    expect(s.buttons("create it"), "no form to press").toEqual([]);
    expect(s.orbit.wrote(SYSTEMS_POST)).toHaveLength(0);
    s.orbit.recovers();
    await s.press("try again", rows(s)[0]);
    expect(rows(s)).toEqual([]);
    expect(s.field("Name").value).toBe("Shed");
    expect(s.text(s.picker("Owner"))).toMatch(/^Sue Harlow/);
    await s.press("create it");
    expect(s.orbit.wrote(SYSTEMS_POST)).toEqual([expect.objectContaining({ name: "Shed", ownerId: "u-sue" })]);
  });
});

/* ───────────────────────────── 11. W-W6 ───────────────────────────── */

describe.each(LAYOUTS)("W-W6: a part that could not be read is announced, on the %s", (layout) => {
  const phone = layout === "phone";

  it.each([
    ["People", "users", "People can’t be shown"],
    ["Mail", "sending", "Sending can’t be shown"],
    ["Documents", "operations", "Document jobs can’t be shown"],
    ["Systems", "owners", "Systems can’t be shown"],
    ["This Orbit", "contact", "Public contact can’t be shown"],
  ])("in its section: %s (%s)", async (section, key, title) => {
    const s = await screen.open({ phone, before: (orbit) => orbit.fails(key) });
    await s.section(section);
    expect(innermost(s, title).length, s.text()).toBeGreaterThan(0);
    expect(alertsSaying(s, title), `“${title}” is announced`).not.toEqual([]);
  });

  it("“Your own row can’t be shown”", async () => {
    const s = await screen.open({ phone, before: (orbit) => orbit.fails("session") });
    await s.section("People");
    expect(innermost(s, "Your own row can’t be shown").length, s.text()).toBeGreaterThan(0);
    expect(alertsSaying(s, "Your own row can’t be shown")).not.toEqual([]);
  });

  it.each([
    ["Key change", "rotation"],
    ["Encrypted details", "metadata"],
    ["Recovery bundle", "recoveryBundle"],
  ])("the row under “Needs you” for %s, which offers “try again”", async (name, key) => {
    const s = await screen.open({ phone, before: (orbit) => orbit.fails(key) });
    const row = s.problem(`${name} can’t be shown`);
    s.button("try again", row);
    expect(announced(row), s.text(row)).toBe(true);
  });

  it("the row under “Needs you” that names several parts", async () => {
    const s = await screen.open({ phone, before: (orbit) => orbit.fails("sending", "users") });
    if (!phone) await s.section("Systems");
    const row = s.problem("Two parts of this page couldn’t be read");
    expect(announced(row), s.text(row)).toBe(true);
  });

  it("nothing is announced when everything was read", async () => {
    const s = await screen.open({ phone });
    await s.section("People");
    expect(s.all("[role=alert]")).toEqual([]);
  });
});

/* ───────────────────────────── 12. W-W18 ───────────────────────────── */

describe.each(LAYOUTS)("W-W18: each retry button names its job, on the %s", (layout) => {
  const phone = layout === "phone";
  const retryButtons = (/** @type {any} */ s) => s.all("button").filter((/** @type {HTMLElement} */ el) => s.text(el) === "retry");

  it("“Retry reading text, job 4c1e”, and the visible word stays “retry”", async () => {
    const s = await screen.open({ phone, scene: SCENES.trouble });
    await s.section("Documents");
    const [only, ...more] = retryButtons(s);
    expect(more).toEqual([]);
    expect(s.text(only)).toBe("retry");
    expect(only.getAttribute("aria-label")).toBe("Retry reading text, job 4c1e");
    s.button("Retry reading text, job 4c1e");
  });

  it("two failed jobs of one kind have different names, each with “retry”", async () => {
    const second = { ...FAILED_JOB(), id: FAKE_ID("1a2b"), updatedAt: "2026-12-21T10:05:00.000Z" };
    const s = await screen.open({ phone, scene: { jobs: [...SCENES.trouble.jobs, second], jobCounts: { completed: 41, failed: 2 } } });
    await s.section("Documents");
    const names = retryButtons(s).map((/** @type {HTMLElement} */ el) => el.getAttribute("aria-label") ?? "");
    expect(names).toHaveLength(2);
    expect(new Set(names).size).toBe(2);
    for (const name of names) expect(name).toMatch(/retry/i);
    expect(names.sort()).toEqual(["Retry reading text, job 1a2b", "Retry reading text, job 4c1e"]);
  });
});

/* ───────────────────────────── 14. W-W9, inviting ───────────────────────────── */

describe.each(LAYOUTS)("W-W9: “invite someone” while the list of people can't be read, on the %s", (layout) => {
  const phone = layout === "phone";

  it("is shown, and an invitation is sent", async () => {
    const s = await screen.open({ phone, before: (orbit) => orbit.fails("users") });
    await s.section("People");
    expect(s.has("People can’t be shown")).toBe(true);
    await s.press("invite someone");
    await s.fill("Their email", "newcomer@harlow.example");
    await s.fill("Their name", "Newcomer Harlow");
    await s.fill("Your password", PASSWORD);
    expect(await s.submitTwice("send the invite", USERS_POST)).toEqual({ once: 1, after: 1 });
    expect(s.orbit.wrote(USERS_POST)[0]).toEqual({ email: "newcomer@harlow.example", displayName: "Newcomer Harlow", expiresInDays: 7, currentPassword: PASSWORD });
  });
});

/* ───────────────────────────── 15. W-F6 ───────────────────────────── */

describe.each(LAYOUTS)("W-F6: the recent jobs say how many are shown, on the %s", (layout) => {
  it("“The 25 most recent are shown.”", async () => {
    const s = await screen.open({ phone: layout === "phone" });
    await s.section("Documents");
    await s.press("Recent jobs");
    expect(s.has("The 25 most recent are shown.")).toBe(true);
    expect(s.root().textContent, "a space between the two sentences").toMatch(/are shown\.\s+Page previews: /);
    expect(s.has("The 25 most recent are kept.")).toBe(false);
  });
});
