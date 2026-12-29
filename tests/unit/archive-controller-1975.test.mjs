import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { nextTurn } from "../../scripts/test-wait.mjs";

/*
 * #1975 / #1354: the archive card's one state machine, shared by the desk's
 * DeskArchive and the phone's PocketArchive. These tests drive the real
 * controller; the workspace calls are stood in, and nothing touches the network.
 */
const ws = vi.hoisted(() => ({
  importPortableArchive: vi.fn(), previewPortableArchive: vi.fn(), readSignInMethods: vi.fn(),
  startStepUp: vi.fn(),
  /* #1774: the export is a job: POST starts it (202), GET {export, latest} follows it. */
  startPortableArchive: vi.fn(), fetchPortableArchiveState: vi.fn(), retryPortableArchive: vi.fn(),
  wordsOf: (/** @type {unknown} */ e, fallback = "failed") => (e instanceof Error ? e.message : fallback),
}));
const mounts = vi.hoisted(() => ({ fns: /** @type {Array<() => void>} */ ([]) }));
vi.mock("$lib/data/workspace.js", () => ws);

/* The suite has no Svelte plugin, so the runes module is compiled here with
   Svelte's own compiler (compileModule). The copy carries a source map back to
   the real file, so coverage is counted against web/src and not the copy. The
   copy's `svelte` import is a recorder: onMount needs a component, so the test
   calls the hooks by hand, as mounting the card would. */
const SOURCE = resolve(import.meta.dirname, "../../web/src/routes/household/[id]/archive-controller.svelte.js");
const RUNTIME = resolve(import.meta.dirname, "../../web/node_modules/svelte/src/internal/client/index.js");
/* The copy sits beside its source so the coverage include (web/src) matches it and the map reports it as the real file. */
const COPY_DIR = dirname(SOURCE);
/** @type {string} */
let outDir = "";
/** @type {(opts: any) => any} */
let createArchiveController = () => null;
beforeAll(async () => {
  // chunk-inputs: web/src/routes/household/[id]/archive-controller.svelte.js pnpm-lock.yaml
  const { compileModule } = await import(/* @vite-ignore */ pathToFileURL(resolve(import.meta.dirname, "../../web/node_modules/svelte/src/compiler/index.js")).href);
  const source = readFileSync(SOURCE, "utf8");
  /* JSDoc on an arrow's parameter prints as invalid JS; blank those comments but keep their lines. */
  const blanked = source.replace(/\/\*\*(?:(?!\*\/)[^])*\*\//g, (m) => m.replace(/[^\n]/g, " "));
  const out = compileModule(blanked, { filename: SOURCE, generate: "client", dev: false });
  const map = { ...out.js.map, sources: [SOURCE], sourcesContent: [source] };
  const code = out.js.code
    .replace(/import\s*\{\s*onMount\s*\}\s*from\s*"svelte";?/, "const onMount = (fn) => globalThis.__archiveMounts.push(fn);")
    .replace(/(["'])svelte\/internal\/client\1/g, JSON.stringify(RUNTIME))
    .replace(/import\s+["']svelte\/internal\/disclose-version["'];?/, "")
    .replace(/(["'])\.\/archive\.js\1/g, JSON.stringify(resolve(dirname(SOURCE), "archive.js")));
  outDir = join(COPY_DIR, `archive-controller-1975-${process.pid}-${Date.now()}.compiled.js`);
  const path = outDir;
  writeFileSync(path, `${code}\n//# sourceMappingURL=data:application/json;base64,${Buffer.from(JSON.stringify(map)).toString("base64")}\n`);
  /** @type {any} */ (globalThis).__archiveMounts = mounts.fns;
  /* The copy exists only while it loads: other tests walk web/src and must not meet it. */
  try {
    ({ createArchiveController } = await import(/* @vite-ignore */ path));
  } finally {
    rmSync(path, { force: true });
  }
});
afterAll(() => { if (outDir) rmSync(outDir, { force: true }); });

/* The unit environment is Node: a tiny sessionStorage and document stand in for the browser's. */
const store = new Map();
vi.stubGlobal("sessionStorage", {
  getItem: (/** @type {string} */ k) => store.get(k) ?? null,
  setItem: (/** @type {string} */ k, /** @type {string} */ v) => { store.set(k, v); },
  removeItem: (/** @type {string} */ k) => { store.delete(k); },
});
/* #1774: on mount the card listens for the tab coming back into view, to read the export job again. */
const listeners = new Map();
vi.stubGlobal("document", {
  getElementById: () => null,
  visibilityState: "visible",
  addEventListener: (/** @type {string} */ type, /** @type {() => void} */ fn) => { listeners.set(fn, type); },
  removeEventListener: (/** @type {string} */ _type, /** @type {() => void} */ fn) => { listeners.delete(fn); },
});
/** The reader comes back to the tab: every mounted card reads the job again. */
function backToTab() { for (const [fn, type] of listeners) if (type === "visibilitychange") fn(); }

const LIMITS = { passphraseMin: 8, passphraseMax: 64, archiveFileBytes: 1000 };
/** @param {string} code */
const coded = (code) => Object.assign(new Error(code), { code });
const PROOF = coded("recent_authentication_required");
const WRITTEN = { id: "a1", expiresAt: "2026-11-26T12:00:00.000Z" };
/** The job a start answers with (202), and the read once the worker has written it (#1774). */
const JOB = { id: "job-1", status: "pending", bytesDone: null, bytesTotal: null, createdAt: "2026-11-25T10:00:00Z", failureCode: null, failureMessage: null, canRetry: true };
const WRITTEN_STATE = { export: { ...JOB, status: "completed", bytesDone: 10, bytesTotal: 10 }, latest: WRITTEN };
const PREVIEW = { items: 5, conflicts: [{ id: "c1" }, { id: "c2" }] };

/** @param {Record<string, unknown>} [over] */
function make(over = {}) {
  const wake = vi.fn();
  const ctl = createArchiveController({ householdId: () => "h1", limits: () => /** @type {any} */ (LIMITS), tabIdPrefix: "tab-", wake, ...over });
  return { ctl, wake };
}
/** @param {string} [content] @param {string} [name] */
const aFile = (content = "{}", name = "x.orbit") => new File([content], name);
/** Picks a file the way the input's change event does. @param {any} ctl @param {File | undefined} f */
async function pick(ctl, f) {
  const input = { files: f ? [f] : [], value: "x" };
  await ctl.chose({ currentTarget: input });
  return input;
}
/** Writes an archive with a good passphrase. @param {any} ctl */
function fillOut(ctl, pass = "correct horse") { ctl.passOut = pass; ctl.passAgain = pass; }
const settle = () => nextTurn();

beforeEach(() => {
  for (const fn of Object.values(ws)) if (typeof fn.mockReset === "function") fn.mockReset();
  /* A household with no export yet, unless a test says otherwise. */
  ws.fetchPortableArchiveState.mockResolvedValue({ export: null, latest: null });
  mounts.fns.length = 0;
  listeners.clear();
  store.clear();
});

describe("archive card: take it with you (#1354)", () => {
  it("starts at rest on the 'out' tab and opens the form, then cancel wipes the passphrases", () => {
    const { ctl } = make();
    expect(ctl.tab).toBe("out");
    expect(ctl.outPhase).toBe("rest");
    ctl.startExport();
    expect(ctl.outPhase).toBe("form");
    fillOut(ctl);
    ctl.cancelExport();
    expect(ctl.outPhase).toBe("rest");
    expect([ctl.passOut, ctl.passAgain, ctl.outProblem]).toEqual(["", "", null]);
  });

  it("passphrase gate (#1336): says why until the pair is long enough and the same, and refuses to write", () => {
    const { ctl } = make();
    ctl.startExport();
    expect(ctl.passphraseMin).toBe(8);
    ctl.passOut = "short";
    expect(ctl.outRefusal).toBe("at least 8 characters");
    ctl.passOut = "long enough";
    ctl.passAgain = "different";
    expect(ctl.outRefusal).toMatch(/not the same/);
    ctl.writeArchive();
    expect(ws.startPortableArchive).not.toHaveBeenCalled();
    expect(ctl.outPhase).toBe("form");
  });

  it("passphrase gate stays shut while the engine's limits are unknown (#1605 O-R9)", () => {
    const { ctl } = make({ limits: () => null });
    expect(ctl.passphraseMin).toBe(Number.POSITIVE_INFINITY);
    expect(ctl.outRefusal).toMatch(/reload the page/);
  });

  it("writes the archive, sends the passphrase with no proof, clears the fields, and wakes with the deadline", async () => {
    /* #1774: the start answers with the queued job; the card follows it to written. */
    ws.startPortableArchive.mockResolvedValue(JOB);
    const { ctl, wake } = make();
    for (const fn of mounts.fns) fn();
    await settle();
    ctl.startExport();
    fillOut(ctl);
    ctl.writeArchive();
    /* The start is on its way: the form holds, its button held by `sending`. */
    expect(ctl.outPhase).toBe("form");
    expect(ctl.sending).toBe(true);
    await settle();
    expect(ws.startPortableArchive).toHaveBeenCalledWith("h1", { passphrase: "correct horse", currentPassword: undefined });
    expect(ctl.outPhase).toBe("queued");
    expect(ctl.sending).toBe(false);
    expect([ctl.passOut, ctl.passAgain]).toEqual(["", ""]);
    expect(wake).not.toHaveBeenCalled();
    ws.fetchPortableArchiveState.mockResolvedValueOnce({ export: { ...JOB, status: "processing", bytesDone: 5, bytesTotal: 10 }, latest: null });
    backToTab();
    await settle();
    expect(ctl.outPhase).toBe("writing");
    expect(wake).not.toHaveBeenCalled();
    ws.fetchPortableArchiveState.mockResolvedValueOnce(WRITTEN_STATE);
    backToTab();
    await settle();
    expect(ctl.outPhase).toBe("written");
    expect(ctl.written).toEqual(WRITTEN);
    expect([ctl.passOut, ctl.passAgain]).toEqual(["", ""]);
    expect(ctl.readyUntil).not.toBe("");
    expect(wake).toHaveBeenCalledWith(expect.stringContaining("the archive is written · download it before"), { wrap: true });
  });

  it("a refusal returns to the form in the server's words, 'not written — ...'", async () => {
    ws.startPortableArchive.mockRejectedValue(new Error("storage is full"));
    const { ctl } = make();
    ctl.startExport();
    fillOut(ctl);
    ctl.writeArchive();
    await settle();
    expect(ctl.outPhase).toBe("form");
    expect(ctl.outProblem).toBe("not written — storage is full");
    expect(ctl.passOut).toBe("correct horse");
  });

  it("a changed-on-disk or non-archive file gets the card's own words (#1566, #1605 W-R12)", async () => {
    const { ctl } = make();
    ws.previewPortableArchive.mockRejectedValueOnce(coded("archive_invalid"));
    await pick(ctl, aFile());
    ctl.passIn = "correct horse";
    await ctl.lookInside();
    expect(ctl.inProblem).toBe("this file is not an Orbit archive");
    ws.previewPortableArchive.mockRejectedValueOnce(Object.assign(new Error("x"), { name: "NotReadableError" }));
    await ctl.lookInside();
    expect(ctl.inProblem).toBe("the file changed after it was chosen — choose it again");
  });
});

describe("archive card: recent-authentication challenge (#1132)", () => {
  /** An export held by the challenge. */
  async function held(methods = { local: { set: true } }) {
    ws.readSignInMethods.mockResolvedValue(methods);
    ws.startPortableArchive.mockRejectedValueOnce(PROOF);
    const m = make();
    m.ctl.startExport();
    fillOut(m.ctl);
    m.ctl.writeArchive();
    await settle();
    return m;
  }

  it("opens the challenge once, back on the form, after asking how the reader proves it (pipeline 2382)", async () => {
    const { ctl } = await held();
    expect(ctl.challengeOpen).toBe(true);
    expect(ctl.hasPassword).toBe(true);
    expect(ctl.retryIntent).toBe("archive_export");
    expect(ctl.outPhase).toBe("form");
    expect(ws.readSignInMethods).toHaveBeenCalledTimes(1);
  });

  it("a reader with no local password is told so; an unreadable answer assumes a password", async () => {
    expect((await held({ local: { set: false } })).ctl.hasPassword).toBe(false);
    ws.readSignInMethods.mockRejectedValue(new Error("down"));
    ws.startPortableArchive.mockRejectedValueOnce(PROOF);
    const { ctl } = make();
    fillOut(ctl);
    ctl.writeArchive();
    await settle();
    expect(ctl.hasPassword).toBe(true);
  });

  it("the proof is asked only once: a second held act does not re-read sign-in methods", async () => {
    const { ctl } = await held();
    ctl.cancelChallenge();
    ws.startPortableArchive.mockRejectedValueOnce(PROOF);
    ctl.writeArchive();
    await settle();
    expect(ws.readSignInMethods).toHaveBeenCalledTimes(1);
    expect(ctl.challengeOpen).toBe(true);
  });

  it("proving runs the held act again carrying the typed password, then closes the challenge", async () => {
    const { ctl } = await held();
    ws.startPortableArchive.mockResolvedValue(JOB);
    ctl.currentPassword = "my password";
    await ctl.prove();
    expect(ws.startPortableArchive).toHaveBeenLastCalledWith("h1", { passphrase: "correct horse", currentPassword: "my password" });
    expect(ctl.challengeOpen).toBe(false);
    /* #1774: the proven start answers with the job; the card follows it from 'queued'. */
    expect(ctl.outPhase).toBe("queued");
    expect(ctl.sending).toBe(false);
    expect(ctl.proving).toBe(false);
  });

  it("a wrong password keeps the challenge open with 'try again'; another failure uses the server's words", async () => {
    const { ctl } = await held();
    ws.startPortableArchive.mockRejectedValueOnce(PROOF);
    await ctl.prove();
    expect(ctl.challengeProblem).toBe("that password did not match · try again");
    expect(ctl.challengeOpen).toBe(true);
    ws.startPortableArchive.mockRejectedValueOnce(new Error("too many tries"));
    await ctl.prove();
    expect(ctl.challengeProblem).toBe("too many tries");
    expect(ctl.proving).toBe(false);
  });

  it("prove does nothing with no held act", async () => {
    const { ctl } = make();
    await ctl.prove();
    expect(ws.startPortableArchive).not.toHaveBeenCalled();
  });

  it("a second prove while one is in flight is ignored", async () => {
    const { ctl } = await held();
    /** @type {(v: unknown) => void} */
    let release = () => {};
    ws.startPortableArchive.mockReturnValueOnce(new Promise((r) => { release = r; }));
    const first = ctl.prove();
    expect(ctl.proving).toBe(true);
    await ctl.prove();
    expect(ws.startPortableArchive).toHaveBeenCalledTimes(2);
    release(JOB);
    await first;
  });

  it("cancelling forgets the proof and the held act", async () => {
    const { ctl } = await held();
    ctl.currentPassword = "typed";
    ctl.cancelChallenge();
    expect([ctl.challengeOpen, ctl.currentPassword, ctl.challengeProblem]).toEqual([false, "", null]);
    await ctl.prove();
    expect(ws.startPortableArchive).toHaveBeenCalledTimes(1);
  });

  it("the phone's sheet drops the held act without touching the proof field", async () => {
    const { ctl } = await held();
    ctl.dropRetry();
    await ctl.prove();
    expect(ws.startPortableArchive).toHaveBeenCalledTimes(1);
  });

  /* #1990 (W-S2): the way back is named in the address, not on a shelf in the tab (the pattern of administration/screen.svelte.js and
     settings/helm.js): `returnTo` carries `?stepup=<intent>`, the notice shows only for a known intent in the address the page opens
     with, and the parameter is taken off the address once read (history.replaceState, no navigation). Nothing is written to sessionStorage. */
  const PLAIN = "https://orbit.test";
  /** A page address the controller can read and rewrite, as the browser's location and history would. @param {string} path @param {string} [search] */
  function openPage(path, search = "") {
    const address = {
      pathname: path, search, hash: "",
      get href() { return `${PLAIN}${this.pathname}${this.search}${this.hash}`; },
      origin: PLAIN,
    };
    const history = {
      state: null,
      replaceState: vi.fn((/** @type {unknown} */ _state, /** @type {string} */ _title, /** @type {string | URL} */ url) => {
        const next = new URL(String(url), PLAIN);
        address.pathname = next.pathname;
        address.search = next.search;
        address.hash = next.hash;
      }),
      pushState: vi.fn(),
    };
    vi.stubGlobal("location", address);
    vi.stubGlobal("history", history);
    vi.stubGlobal("window", globalThis);
    return { address, history };
  }
  /** The query a returnTo carries. @param {string} returnTo */
  const searchOf = (returnTo) => new URL(returnTo, PLAIN).search;
  /** An import held by the challenge, on the preview screen's way. */
  async function heldImport() {
    ws.readSignInMethods.mockResolvedValue({ local: { set: true } });
    ws.previewPortableArchive.mockRejectedValueOnce(PROOF);
    const m = make();
    await pick(m.ctl, aFile());
    m.ctl.passIn = "correct horse";
    await m.ctl.lookInside();
    return m;
  }

  it("sends the reader to their provider with the intent of the held act, naming the way back in returnTo (#1151 W2-R1, #1990 W-S2)", async () => {
    const { ctl } = await held();
    ws.startStepUp.mockResolvedValue(undefined);
    openPage("/household/h1");
    await ctl.toProvider();
    expect(ws.startStepUp).toHaveBeenCalledWith({ intent: "archive_export", returnTo: "/household/h1?stepup=archive_export" });
    expect(store.size).toBe(0);
  });

  it("a held import goes to the provider and comes back with its own intent", async () => {
    const { ctl } = await heldImport();
    ws.startStepUp.mockResolvedValue(undefined);
    openPage("/household/h1");
    await ctl.toProvider();
    expect(ws.startStepUp).toHaveBeenCalledWith({ intent: "archive_import", returnTo: "/household/h1?stepup=archive_import" });
    expect(store.size).toBe(0);
  });

  it("a provider that cannot be reached says why, and nothing is left on a shelf", async () => {
    const { ctl } = await held();
    ws.startStepUp.mockRejectedValue(new Error("provider down"));
    openPage("/household/h1");
    await ctl.toProvider();
    expect(ctl.challengeProblem).toBe("provider down");
    expect(store.size).toBe(0);
  });

  it.each(["archive_export", "archive_import"])("coming back with ?stepup=%s shows the notice on both cards, and the parameter is taken off the address (#1151, #1990 W-S2)", async (intent) => {
    const { address, history } = openPage("/household/h1", `?stepup=${intent}`);
    const a = make();
    const b = make();
    for (const fn of mounts.fns) fn();
    expect(a.ctl.stepUpNotice).toMatch(/back from signing in again/);
    expect(b.ctl.stepUpNotice).toMatch(/back from signing in again/);
    await settle();
    expect(address.search).not.toContain("stepup");
    expect(address.pathname).toBe("/household/h1");
    expect(history.replaceState).toHaveBeenCalled();
    expect(history.pushState).not.toHaveBeenCalled();
    expect(a.ctl.stepUpNotice).toMatch(/back from signing in again/);
  });

  it("only the stepup parameter is taken off: other parts of the address stay", async () => {
    const { address } = openPage("/household/h1", "?tab=archive&stepup=archive_export");
    make();
    for (const fn of mounts.fns) fn();
    await settle();
    expect(address.search).toBe("?tab=archive");
  });

  it("a step-up that was started and abandoned leaves no notice on a later plain visit", async () => {
    const { ctl } = await held();
    ws.startStepUp.mockResolvedValue(undefined);
    openPage("/household/h1");
    await ctl.toProvider();
    mounts.fns.length = 0;
    openPage("/household/h1");
    const next = make();
    for (const fn of mounts.fns) fn();
    await settle();
    expect(next.ctl.stepUpNotice).toBeNull();
  });

  it("a return flag left on the shelf by an earlier version does not bring the notice back", async () => {
    sessionStorage.setItem("orbit-archive-stepup-return", "1");
    openPage("/household/h1");
    const { ctl } = make();
    for (const fn of mounts.fns) fn();
    await settle();
    expect(ctl.stepUpNotice).toBeNull();
  });

  it.each(["archive_other", "", "1", "ARCHIVE_EXPORT"])("an unknown stepup value (%j) shows no notice", async (value) => {
    openPage("/household/h1", `?stepup=${value}`);
    const { ctl } = make();
    for (const fn of mounts.fns) fn();
    await settle();
    expect(ctl.stepUpNotice).toBeNull();
  });

  it("the completed step-up returns to the card it left and shows the notice", async () => {
    const { ctl } = await held();
    ws.startStepUp.mockResolvedValue(undefined);
    openPage("/household/h1");
    await ctl.toProvider();
    const returnTo = ws.startStepUp.mock.calls.at(-1)?.[0].returnTo;
    mounts.fns.length = 0;
    openPage("/household/h1", searchOf(returnTo));
    const back = make();
    for (const fn of mounts.fns) fn();
    expect(back.ctl.stepUpNotice).toMatch(/back from signing in again/);
  });

  it("with no return in the address there is no notice", () => {
    openPage("/household/h1");
    const { ctl } = make();
    for (const fn of mounts.fns) fn();
    expect(ctl.stepUpNotice).toBeNull();
  });

  /* #1990 (W-F7): proving closes the challenge; the export is then read again, so the card shows the live job and goes on
     polling, and never rests in "queued" with no job. */
  describe("the export's state after a proof (#1990 W-F7)", () => {
    const RUNNING = { ...JOB, status: "processing", bytesDone: 5, bytesTotal: 10 };
    const FAILED = { ...JOB, status: "failed", failureCode: "worker_failed", failureMessage: "disk full", canRetry: true };
    /* setTimeout is faked, so the card's poll is counted, not waited for; the fakes are answered in microtasks, so a turn is a run of them. */
    const settle = async () => { for (let i = 0; i < 50; i += 1) await Promise.resolve(); };
    beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }); });
    afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });
    const pollsScheduled = () => vi.getTimerCount();

    it("start: another export is live when the proven start is answered: after prove() the card shows that job and polls", async () => {
      ws.readSignInMethods.mockResolvedValue({ local: { set: true } });
      ws.startPortableArchive.mockRejectedValueOnce(PROOF);
      const { ctl } = make();
      for (const fn of mounts.fns) fn();
      await settle();
      ctl.startExport();
      fillOut(ctl);
      ctl.writeArchive();
      await settle();
      expect(ctl.challengeOpen).toBe(true);
      /* The proof is typed: the retry is answered "an export is already running", and the state endpoint has that job. */
      ws.startPortableArchive.mockRejectedValueOnce(coded("archive_export_in_progress"));
      ws.fetchPortableArchiveState.mockResolvedValue({ export: RUNNING, latest: null });
      const before = pollsScheduled();
      ctl.currentPassword = "pw";
      await ctl.prove();
      await settle();
      expect(ctl.challengeOpen).toBe(false);
      expect(ctl.outPhase).toBe("writing");
      expect(ctl.writingWords).not.toBe("");
      expect(pollsScheduled()).toBeGreaterThan(before);
    });

    it("retry: the job moved (conflict) when the proven retry is answered: after prove() the card shows the live job and polls", async () => {
      ws.readSignInMethods.mockResolvedValue({ local: { set: true } });
      ws.fetchPortableArchiveState.mockResolvedValue({ export: FAILED, latest: null });
      const { ctl } = make();
      for (const fn of mounts.fns) fn();
      await settle();
      expect(ctl.failure).not.toBeNull();
      ws.retryPortableArchive.mockRejectedValueOnce(PROOF);
      ctl.retryExport();
      await settle();
      expect(ctl.challengeOpen).toBe(true);
      ws.retryPortableArchive.mockRejectedValueOnce(coded("archive_export_conflict"));
      ws.fetchPortableArchiveState.mockResolvedValue({ export: RUNNING, latest: null });
      const before = pollsScheduled();
      ctl.currentPassword = "pw";
      await ctl.prove();
      await settle();
      expect(ctl.challengeOpen).toBe(false);
      expect(ctl.outPhase).toBe("writing");
      expect(ctl.failure).toBeNull();
      expect(ctl.writingWords).not.toBe("");
      expect(pollsScheduled()).toBeGreaterThan(before);
    });

    it("a proof that fails leaves the challenge open with its error, and reads nothing new into the card", async () => {
      ws.readSignInMethods.mockResolvedValue({ local: { set: true } });
      ws.startPortableArchive.mockRejectedValueOnce(PROOF);
      const { ctl } = make();
      for (const fn of mounts.fns) fn();
      await settle();
      ctl.startExport();
      fillOut(ctl);
      ctl.writeArchive();
      await settle();
      ws.startPortableArchive.mockRejectedValueOnce(PROOF);
      ws.fetchPortableArchiveState.mockClear();
      ctl.currentPassword = "wrong";
      await ctl.prove();
      await settle();
      expect(ctl.challengeOpen).toBe(true);
      expect(ctl.challengeProblem).toBe("that password did not match · try again");
      expect(ws.fetchPortableArchiveState).not.toHaveBeenCalled();
    });

    it("a proven start that makes a new job still shows it as queued (control)", async () => {
      ws.readSignInMethods.mockResolvedValue({ local: { set: true } });
      ws.startPortableArchive.mockRejectedValueOnce(PROOF);
      const { ctl } = make();
      ctl.startExport();
      fillOut(ctl);
      ctl.writeArchive();
      await settle();
      ws.startPortableArchive.mockResolvedValue(JOB);
      ctl.currentPassword = "pw";
      await ctl.prove();
      expect(ctl.outPhase).toBe("queued");
      expect(ctl.challengeOpen).toBe(false);
    });
  });
});

describe("archive card: bring one in (#1354)", () => {
  it("choosing a file empties the picker so the same file can be chosen again, and moves to 'chosen'", async () => {
    const { ctl } = make();
    const input = await pick(ctl, aFile());
    expect(input.value).toBe("");
    expect(ctl.inPhase).toBe("chosen");
    expect(ctl.file?.name).toBe("x.orbit");
  });

  it("cancelling the picker changes nothing", async () => {
    const { ctl } = make();
    await pick(ctl, undefined);
    expect(ctl.inPhase).toBe("rest");
    expect(ctl.file).toBeNull();
  });

  it("an empty file or one over the engine's ceiling is refused before anything is read", async () => {
    const { ctl } = make();
    await pick(ctl, aFile(""));
    expect(ctl.inProblem).toBe("this file is empty");
    expect(ctl.inPhase).toBe("rest");
    await pick(ctl, aFile("x".repeat(2000)));
    expect(ctl.inProblem).toMatch(/larger than/);
    expect(ctl.inPhase).toBe("rest");
  });

  it("choosing is ignored while a bring-in is under way", async () => {
    ws.previewPortableArchive.mockResolvedValue(PREVIEW);
    const { ctl } = make();
    await pick(ctl, aFile());
    ctl.passIn = "correct horse";
    await ctl.lookInside();
    /** @type {(v: unknown) => void} */
    let release = () => {};
    ws.importPortableArchive.mockReturnValue(new Promise((r) => { release = r; }));
    ctl.bringIn();
    expect(ctl.inPhase).toBe("bringing");
    await pick(ctl, aFile("{}", "other.orbit"));
    expect(ctl.file?.name).toBe("x.orbit");
    release({ importedItems: 1 });
    await settle();
  });

  it("passphrase gate (#1792 family): looking inside waits for the engine's floor and a chosen file", async () => {
    const { ctl } = make();
    ctl.passIn = "correct horse";
    await ctl.lookInside();
    expect(ctl.inPhase).toBe("rest");
    await pick(ctl, aFile());
    ctl.passIn = "short";
    await ctl.lookInside();
    expect(ws.previewPortableArchive).not.toHaveBeenCalled();
    expect(ctl.inPhase).toBe("chosen");
  });

  it("looking inside sends the file and passphrase, then shows the preview and what would be brought", async () => {
    ws.previewPortableArchive.mockResolvedValue(PREVIEW);
    const { ctl } = make();
    await pick(ctl, aFile());
    ctl.passIn = "correct horse";
    await ctl.lookInside();
    expect(ws.previewPortableArchive).toHaveBeenCalledWith("h1", expect.objectContaining({ passphrase: "correct horse", currentPassword: undefined }));
    expect(ctl.inPhase).toBe("preview");
    expect(ctl.preview).toEqual(PREVIEW);
    expect(ctl.bringCount).toBe(3);
  });

  it("a refused preview goes back to 'chosen' with the server's words", async () => {
    ws.previewPortableArchive.mockRejectedValue(new Error("wrong passphrase"));
    const { ctl } = make();
    await pick(ctl, aFile());
    ctl.passIn = "correct horse";
    await ctl.lookInside();
    expect(ctl.inPhase).toBe("chosen");
    expect(ctl.inProblem).toBe("wrong passphrase");
  });

  it("a held preview asks for proof with the import intent, then resumes at the preview", async () => {
    ws.readSignInMethods.mockResolvedValue({ local: { set: true } });
    ws.previewPortableArchive.mockRejectedValueOnce(PROOF);
    const { ctl } = make();
    await pick(ctl, aFile());
    ctl.passIn = "correct horse";
    await ctl.lookInside();
    expect(ctl.challengeOpen).toBe(true);
    expect(ctl.retryIntent).toBe("archive_import");
    expect(ctl.inPhase).toBe("chosen");
    ws.previewPortableArchive.mockResolvedValue(PREVIEW);
    ctl.currentPassword = "pw";
    await ctl.prove();
    expect(ws.previewPortableArchive).toHaveBeenLastCalledWith("h1", expect.objectContaining({ currentPassword: "pw" }));
    expect(ctl.inPhase).toBe("preview");
  });

  /** A card at the preview screen. */
  async function atPreview() {
    ws.previewPortableArchive.mockResolvedValue(PREVIEW);
    const m = make();
    await pick(m.ctl, aFile());
    m.ctl.passIn = "correct horse";
    await m.ctl.lookInside();
    return m;
  }

  it("bringing in skips the conflicting entries, reports the count, clears the passphrase and wakes", async () => {
    const { ctl, wake } = await atPreview();
    ws.importPortableArchive.mockResolvedValue({ importedItems: 3 });
    ctl.bringIn();
    expect(ctl.inPhase).toBe("bringing");
    await settle();
    expect(ws.importPortableArchive).toHaveBeenCalledWith("h1", expect.objectContaining({ passphrase: "correct horse", skip: ["c1", "c2"], currentPassword: undefined }));
    expect(ctl.inPhase).toBe("done");
    expect(ctl.brought).toBe(3);
    expect(ctl.passIn).toBe("");
    expect(wake).toHaveBeenCalledWith("brought in 3 entries");
  });

  it("a refused import returns to the preview with 'not brought in — ...' (#1797)", async () => {
    const { ctl } = await atPreview();
    ws.importPortableArchive.mockRejectedValue(new Error("household is full"));
    ctl.bringIn();
    await settle();
    expect(ctl.inPhase).toBe("preview");
    expect(ctl.inProblem).toBe("not brought in — household is full");
  });

  it("a file that changed after it was picked stops before the upload, in the card's words (#1605 W-R12)", async () => {
    const { ctl } = await atPreview();
    const err = Object.assign(new Error("x"), { name: "NotReadableError" });
    /** @type {any} */ (ctl.file).slice = () => ({ arrayBuffer: () => Promise.reject(err) });
    ctl.bringIn();
    await settle();
    expect(ws.importPortableArchive).not.toHaveBeenCalled();
    expect(ctl.inProblem).toBe("not brought in — the file changed after it was chosen — choose it again");
  });

  it("a held import opens the challenge once and proving carries the proof to the upload", async () => {
    const { ctl } = await atPreview();
    ws.readSignInMethods.mockResolvedValue({ local: { set: true } });
    ws.importPortableArchive.mockRejectedValueOnce(PROOF);
    ctl.bringIn();
    await settle();
    expect(ctl.challengeOpen).toBe(true);
    expect(ctl.retryIntent).toBe("archive_import");
    expect(ctl.inPhase).toBe("preview");
    ws.importPortableArchive.mockResolvedValue({ importedItems: 1 });
    ctl.currentPassword = "pw";
    await ctl.prove();
    expect(ws.importPortableArchive).toHaveBeenLastCalledWith("h1", expect.objectContaining({ currentPassword: "pw" }));
    expect(ctl.inPhase).toBe("done");
  });

  it("bringIn does nothing without a preview", () => {
    const { ctl } = make();
    ctl.bringIn();
    expect(ctl.inPhase).toBe("rest");
  });

  it("start over forgets the file, preview, passphrase and problem", async () => {
    const { ctl } = await atPreview();
    ctl.startOver();
    expect([ctl.file, ctl.preview, ctl.passIn, ctl.inProblem, ctl.inPhase]).toEqual([null, null, "", null, "rest"]);
  });
});

describe("archive card: tabs and accessors (#1354, section 22)", () => {
  it("arrow keys move between the two tabs and wrap, and other keys are left alone", () => {
    const { ctl } = make();
    const ev = (/** @type {string} */ key) => ({ key, preventDefault: vi.fn() });
    ctl.tabKey(ev("ArrowRight"));
    expect(ctl.tab).toBe("in");
    ctl.tabKey(ev("ArrowRight"));
    expect(ctl.tab).toBe("out");
    ctl.tabKey(ev("ArrowLeft"));
    expect(ctl.tab).toBe("in");
    const other = ev("a");
    ctl.tabKey(other);
    expect(other.preventDefault).not.toHaveBeenCalled();
    expect(ctl.tab).toBe("in");
  });

  it("the shared fields can be set from the card's inputs", () => {
    const { ctl } = make();
    ctl.tab = "in";
    ctl.challengeOpen = true;
    ctl.currentPassword = "p";
    const picker = /** @type {any} */ ({});
    ctl.picker = picker;
    expect([ctl.tab, ctl.challengeOpen, ctl.currentPassword, ctl.picker]).toEqual(["in", true, "p", picker]);
  });
});

/* #1990 (W-R3): the preview request is numbered like a read: raised by choosing a file and by looking inside; an older request's
   result, failure or hold is dropped; looking inside returns at once while a preview is already being looked at. */
describe("archive card: the import preview lands on the right state (#1990 W-R3)", () => {
  /** A preview call held until released. */
  function heldPreview() {
    /** @type {{ ok: (v: unknown) => void, fail: (e: unknown) => void }} */
    const gate = { ok: () => {}, fail: () => {} };
    ws.previewPortableArchive.mockReturnValueOnce(new Promise((resolve, reject) => { gate.ok = resolve; gate.fail = reject; }));
    return gate;
  }
  /** A card with a first file chosen and its preview in flight. */
  async function inFlight() {
    const gate = heldPreview();
    const m = make();
    await pick(m.ctl, aFile("{}", "first.orbit"));
    m.ctl.passIn = "correct horse";
    const looking = m.ctl.lookInside();
    expect(m.ctl.inPhase).toBe("looking");
    return { ...m, gate, looking };
  }

  it("choosing another file while a preview is in flight: the first preview's answer does not move the card off 'chosen'", async () => {
    const { ctl, gate, looking } = await inFlight();
    await pick(ctl, aFile("{}", "second.orbit"));
    expect(ctl.inPhase).toBe("chosen");
    gate.ok(PREVIEW);
    await looking;
    expect(ctl.inPhase).toBe("chosen");
    expect(ctl.file?.name).toBe("second.orbit");
    expect(ctl.preview).toBeNull();
  });

  it("a stale failure does not show an error against the file chosen since", async () => {
    const { ctl, gate, looking } = await inFlight();
    await pick(ctl, aFile("{}", "second.orbit"));
    gate.fail(new Error("wrong passphrase"));
    await looking;
    expect(ctl.inProblem).toBeNull();
    expect(ctl.inPhase).toBe("chosen");
    expect(ctl.file?.name).toBe("second.orbit");
  });

  it("a stale hold (proof asked for) does not open the challenge for the file chosen since", async () => {
    ws.readSignInMethods.mockResolvedValue({ local: { set: true } });
    const { ctl, gate, looking } = await inFlight();
    await pick(ctl, aFile("{}", "second.orbit"));
    gate.fail(PROOF);
    await looking;
    expect(ctl.challengeOpen).toBe(false);
    expect(ctl.inPhase).toBe("chosen");
  });

  it("looking inside twice (Enter twice) sends one request, and the card still reaches the preview", async () => {
    const gate = heldPreview();
    const { ctl } = make();
    await pick(ctl, aFile());
    ctl.passIn = "correct horse";
    const first = ctl.lookInside();
    const second = ctl.lookInside();
    await second;
    expect(ws.previewPortableArchive).toHaveBeenCalledTimes(1);
    gate.ok(PREVIEW);
    await first;
    expect(ctl.inPhase).toBe("preview");
    expect(ctl.preview).toEqual(PREVIEW);
  });

  it("the newest look wins: look, choose again, look again, then the first answers late", async () => {
    const first = heldPreview();
    const { ctl } = make();
    await pick(ctl, aFile("{}", "first.orbit"));
    ctl.passIn = "correct horse";
    const one = ctl.lookInside();
    await pick(ctl, aFile("{}", "second.orbit"));
    const second = heldPreview();
    const two = ctl.lookInside();
    first.ok({ ...PREVIEW, items: 99 });
    await one;
    expect(ctl.inPhase).toBe("looking");
    expect(ctl.preview).toBeNull();
    second.ok(PREVIEW);
    await two;
    expect(ctl.inPhase).toBe("preview");
    expect(ctl.preview).toEqual(PREVIEW);
  });
});

/* #1990 R1: a challenge opened for a file belongs to that file. Choosing another file, or starting over, closes it and drops
   what it held; a challenge for the export is not touched; a picker closed with no file changes nothing. */
describe("archive card: a challenge belongs to the file it was opened for (#1990 R1)", () => {
  /** A first file with its look held by the challenge. */
  async function lookHeld() {
    ws.readSignInMethods.mockResolvedValue({ local: { set: true } });
    ws.previewPortableArchive.mockRejectedValueOnce(PROOF);
    const m = make();
    await pick(m.ctl, aFile("{}", "first.orbit"));
    m.ctl.passIn = "correct horse";
    await m.ctl.lookInside();
    expect(m.ctl.challengeOpen).toBe(true);
    expect(m.ctl.retryIntent).toBe("archive_import");
    return m;
  }
  /** A first file previewed, its bringing in held by the challenge. */
  async function bringHeld() {
    ws.readSignInMethods.mockResolvedValue({ local: { set: true } });
    ws.previewPortableArchive.mockResolvedValueOnce(PREVIEW);
    ws.importPortableArchive.mockRejectedValueOnce(PROOF);
    const m = make();
    await pick(m.ctl, aFile("{}", "first.orbit"));
    m.ctl.passIn = "correct horse";
    await m.ctl.lookInside();
    expect(m.ctl.inPhase).toBe("preview");
    m.ctl.bringIn();
    await settle();
    expect(m.ctl.challengeOpen).toBe(true);
    return m;
  }

  it("choosing another file while the look is held closes the challenge, and confirming cannot preview the first file", async () => {
    const { ctl } = await lookHeld();
    ctl.currentPassword = "typed for the first file";
    await pick(ctl, aFile("{}", "second.orbit"));
    expect(ctl.challengeOpen).toBe(false);
    expect(ctl.currentPassword).toBe("");
    expect(ctl.inPhase).toBe("chosen");
    expect(ctl.file?.name).toBe("second.orbit");
    await ctl.prove();
    expect(ws.previewPortableArchive).toHaveBeenCalledTimes(1);
    expect(ws.importPortableArchive).not.toHaveBeenCalled();
    expect(ctl.inPhase).toBe("chosen");
  });

  it("choosing another file while the bringing in is held closes the challenge, and confirming cannot import the first file", async () => {
    const { ctl } = await bringHeld();
    await pick(ctl, aFile("{}", "second.orbit"));
    expect(ctl.challengeOpen).toBe(false);
    expect(ctl.inPhase).toBe("chosen");
    expect(ctl.preview).toBeNull();
    await ctl.prove();
    expect(ws.importPortableArchive).toHaveBeenCalledTimes(1);
    expect(ctl.inPhase).toBe("chosen");
  });

  it("starting over closes a held import challenge and drops the held act", async () => {
    const { ctl } = await bringHeld();
    ctl.startOver();
    expect(ctl.challengeOpen).toBe(false);
    expect(ctl.currentPassword).toBe("");
    expect(ctl.inPhase).toBe("rest");
    await ctl.prove();
    expect(ws.importPortableArchive).toHaveBeenCalledTimes(1);
    expect(ctl.inPhase).toBe("rest");
  });

  it("the new file starts at 'chosen' and can be looked into after the old challenge closed", async () => {
    const { ctl } = await lookHeld();
    await pick(ctl, aFile("{}", "second.orbit"));
    ws.previewPortableArchive.mockResolvedValueOnce(PREVIEW);
    await ctl.lookInside();
    expect(ws.previewPortableArchive).toHaveBeenCalledTimes(2);
    expect(ws.previewPortableArchive.mock.calls[1][1].passphrase).toBe("correct horse");
    expect(ctl.inPhase).toBe("preview");
    expect(ctl.challengeOpen).toBe(false);
  });

  it("a challenge opened for the export is not touched by choosing a file", async () => {
    ws.readSignInMethods.mockResolvedValue({ local: { set: true } });
    ws.startPortableArchive.mockRejectedValueOnce(PROOF);
    const { ctl } = make();
    ctl.startExport();
    fillOut(ctl);
    ctl.writeArchive();
    await settle();
    expect(ctl.challengeOpen).toBe(true);
    expect(ctl.retryIntent).toBe("archive_export");
    ctl.currentPassword = "my password";
    await pick(ctl, aFile("{}", "second.orbit"));
    expect(ctl.challengeOpen).toBe(true);
    expect(ctl.currentPassword).toBe("my password");
    ws.startPortableArchive.mockResolvedValue(JOB);
    await ctl.prove();
    expect(ws.startPortableArchive).toHaveBeenCalledTimes(2);
    expect(ctl.outPhase).toBe("queued");
  });

  it("a picker closed without a file leaves the held import challenge as it was", async () => {
    const { ctl } = await lookHeld();
    ctl.currentPassword = "half typed";
    await pick(ctl, undefined);
    expect(ctl.challengeOpen).toBe(true);
    expect(ctl.currentPassword).toBe("half typed");
    expect(ctl.file?.name).toBe("first.orbit");
    ws.previewPortableArchive.mockResolvedValueOnce(PREVIEW);
    await ctl.prove();
    expect(ctl.inPhase).toBe("preview");
  });
});

/* #1990 R3: back from signing in again for the export says only that; for the import it asks for the file once more. */
describe("archive card: the notice on return from signing in again (#1990 R3)", () => {
  /** @param {string} intent */
  function returnFor(intent) {
    const address = { pathname: "/household/h1", search: `?stepup=${intent}`, hash: "", origin: "https://orbit.test" };
    vi.stubGlobal("location", address);
    vi.stubGlobal("history", { state: null, replaceState: vi.fn(), pushState: vi.fn() });
    vi.stubGlobal("window", globalThis);
    const { ctl } = make();
    for (const fn of mounts.fns) fn();
    return ctl;
  }

  it("for the export: only 'back from signing in again'", () => {
    expect(returnFor("archive_export").stepUpNotice).toBe("back from signing in again");
  });

  it("for the import: keeps 'choose the file once more to carry on'", () => {
    expect(returnFor("archive_import").stepUpNotice).toBe("back from signing in again · choose the file once more to carry on");
  });
});
