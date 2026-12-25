/*
 * The administration screen's state, held once for the desk and the phone
 * (#2131): what was read, where the reader is, the one form that is open and
 * what was said about the last act. Every section takes this object as `s`,
 * so turning a phone or narrowing a window changes the layout and nothing
 * else: a half-typed form crosses over with its reader.
 */
import { getContext, setContext, tick, untrack } from "svelte";
import { invalidateAll, pushState, replaceState } from "$app/navigation";
import { page } from "$app/state";
import { notSavedWords, readAdminScreen, readSignInMethods, startStepUp } from "$lib/data/workspace.js";
import { DONE_UNREAD } from "$lib/data/landed.js";
import { dismissRecoveryBundleWarning } from "$lib/pick.js";
import { watchPocket } from "$lib/pocket/media.js";
import { wake } from "$lib/pocket/wake.js";
import { SETUP_LINK_FIXTURES } from "$lib/data/fixtures/admin.js";
import { card, issueSetupLink } from "./acts.svelte.js";
import { SECTIONS, needsOf, spoken } from "./problems.js";
import { loadProviders, providerState } from "./providers.js";
import { SETUP_LINK_DAYS, bundleLineShown, dayLong, firstName, freshInvite, refusedWords, setupWords } from "./words.js";

/** @typedef {import("./words.js").AdminView} AdminView */
/** @typedef {import("./problems.js").Section} Section */
/** @typedef {{ id: string, displayName: string, email?: string | null }} Mailed */
/**
 * What came of an act, said where it was done. `again` is somebody whose
 * email was refused; `undo` puts the act back; `note` is a second line, for a
 * change that landed when the read after it did not.
 * @typedef {{ text: string, bad: boolean, undo?: (() => void) | null, again?: Mailed | null, why?: string, note?: string }} Said
 * @typedef {{ busy: any, out?: boolean, problem: string | null, outcome?: string | null, fetched?: any }} ActCard
 * @typedef {{ section: Section | null, person: string | null, depth: number }} Place
 */
/**
 * What an act does. `say` keeps its words where it was pressed; `quiet` is for
 * an act that says its own result, with `put`.
 * @typedef {(card: ActCard, say: import("./acts.svelte.js").Wake, quiet: import("./acts.svelte.js").Wake, put: (said: Said) => void) => Promise<unknown>} Work
 */

const DRAFT_KEY = "orbit-local-user-draft";
const HERE = "/administration";

const isSection = (/** @type {unknown} */ id) => SECTIONS.some((section) => section.id === id);

export class AdminScreen {
  /* ── what was read ─────────────────────────────────────────────────── */
  /** @type {AdminView | null} */
  view = $state.raw(null);
  /** The account last confirmed: a re-read whose session read failed keeps it in the header. @type {import("$lib/data/workspace.js").SessionUser | null} */
  confirmedUser = $state.raw(null);
  /** The account is no longer an administrator's, so asking again can never work. */
  refused = $state(false);
  /** The first read never came back. */
  unread = $state(false);
  /** Nothing at all can be shown, whatever the reason. */
  nothing = $derived(this.refused || (this.view ? Object.values(this.view.failed).every(Boolean) : this.unread));
  retrying = $state(false);
  /** The view a try again came back with still missing something, so its missing parts say they were asked for twice. @type {AdminView | true | null} */
  #emptyAnswer = $state.raw(null);
  /** The last try again changed nothing: just what was missing before is missing still. */
  #stuck = $state(false);
  again = $derived(this.#emptyAnswer !== null && (this.#emptyAnswer === true || this.#emptyAnswer === this.view));

  /* ── where the reader is ───────────────────────────────────────────── */
  /** Which layout is drawn; null until the page is in a browser that can say. @type {boolean | null} */
  pocket = $state(null);
  /** @type {Place} */
  at = $state({ section: null, person: null, depth: 0 });
  /** The section on show: the desk always has one open. @type {Section | null} */
  section = $derived(this.at.section ?? (this.pocket ? null : "people"));

  /* ── the open form, and what was said ──────────────────────────────── */
  /** The one form or question that is open, by its act's name. @type {string | null} */
  form = $state(null);
  /** What is typed in it. @type {Record<string, any>} */
  draft = $state({});
  /** @type {Record<string, ActCard>} */
  cards = $state({});
  /** @type {Record<string, Said>} */
  said = $state({});
  /** Folds that are open. @type {Record<string, boolean>} */
  folds = $state({});
  /** The people search. */
  q = $state("");
  /** Jobs tried again here, until the server has moved them. @type {import("./words.js").Retried} */
  retried = $state({});
  /** Systems deleted for good here: their rows are gone whatever the next read says. @type {Record<string, string>} */
  gone = $state({});

  /* ── who is asking ─────────────────────────────────────────────────── */
  actorHasPassword = $state(true);
  /** The errand a one-use proof from the sign-in provider is good for. @type {string | null} */
  provenIntent = $state(null);
  providers = $state(providerState());

  /** When the recovery bundle's row was hidden here: it holds whether or not the account could be read. @type {string | null} */
  #bundleHiddenAt = $state(null);
  #bundleHidden = $derived(this.#bundleHiddenAt !== null && !bundleLineShown({ recoveryBundle: this.view?.recoveryBundle, user: { recoveryBundleWarningDismissedAt: this.#bundleHiddenAt } }));
  /** Everything that needs the administrator. */
  needs = $derived(this.view ? needsOf(this.view, { retried: this.retried, again: this.again, stuck: this.again && this.#stuck })
    .filter((row) => !(row.id === "bundle" && this.#bundleHidden)) : []);
  /** Deleted systems that can still come back. */
  recoverable = $derived((this.view?.recoverable ?? []).filter((row) => !this.gone[row.id]));

  /** What is out at the moment: a second press on any of them sends nothing. @type {Set<string>} */
  #out = new Set();
  /** The card of the newest run of each act: an older one still reading again has nothing left to say. @type {Map<string, ActCard>} */
  #newest = new Map();
  /** The reads asked for so far, and which of them is on the screen: they can answer in any order. */
  #asked = 0;
  #shown = 0;
  #disposed = false;
  /** Called with the first screen that is read, for the sky behind it. @type {(view: AdminView) => void} */
  #onFirst = () => {};
  /** The row or button that opened the place now on show, by id, to go back to. @type {string[]} */
  #openers = [];
  /** The place the browser last named, so only its own moves are followed. @type {Place | null} */
  #seen = null;

  /* ── reading ───────────────────────────────────────────────────────── */

  /** An answer that shuts this account out clears the screen, and has the shell read who it is again. @param {AdminView} screen @returns {AdminView | null} */
  #admitted(screen) {
    if (!screen.forbidden) {
      this.refused = false;
      return screen;
    }
    this.refused = true;
    this.view = null;
    invalidateAll();
    return null;
  }

  /** @param {AdminView} screen */
  #show(screen) {
    const first = this.view === null;
    this.view = screen;
    this.unread = false;
    if (screen.user) this.confirmedUser = screen.user;
    if (first) this.#onFirst(screen);
  }

  /** Reads the screen. Null when there is nothing to show: shut out, gone, or a newer answer came first. @returns {Promise<AdminView | null>} */
  async #read() {
    const mine = ++this.#asked;
    const late = () => this.#disposed || mine < this.#shown;
    try {
      const screen = await readAdminScreen();
      if (late()) return null;
      this.#shown = mine;
      return this.#admitted(screen);
    } catch (error) {
      if (late()) return null;
      throw error;
    }
  }

  /** The first read. */
  async #load() {
    try {
      const screen = await this.#read();
      if (screen) this.#show(screen);
    } catch {
      if (!this.#disposed) this.unread = true;
    }
  }

  /** "try again": a second press while the first is out asks nothing more. */
  retry = async () => {
    if (this.retrying) return;
    this.retrying = true;
    try {
      const screen = await this.#read();
      if (!screen) return;
      const missing = (/** @type {AdminView | null} */ view) => Object.entries(view?.failed ?? {}).filter(([, failed]) => failed).map(([part]) => part).join();
      this.#stuck = missing(screen) === missing(this.view);
      this.#show(screen);
      this.#emptyAnswer = Object.values(screen.failed).some(Boolean) ? screen : null;
    } catch {
      if (this.#disposed) return;
      this.#emptyAnswer = this.view ?? true;
      this.#stuck = true;
      if (!this.view) this.unread = true;
    } finally {
      this.retrying = false;
    }
    await tick();
    this.keepFocus();
  };

  /** The read after an act: a failure is the act's to say (landed.js). */
  reread = async () => {
    const screen = await this.#read();
    if (screen) this.#show(screen);
  };

  /**
   * Puts what a save answered on the screen at once (#2012). The re-read still
   * follows and replaces the whole screen, so it wins wherever it differs; a
   * read asked for before the save is older than this and is dropped. The act
   * that saved it is free from here (#2140): the screen now holds the version
   * the next change needs, and the re-read can take as long as the slowest part.
   * @template {"uploadLimit" | "mailLimit" | "archiveStorage" | "contact" | "sending"} K
   * @param {K} key @param {AdminView[K]} value @param {string} id  the act that saved it
   */
  show = (key, value, id) => {
    this.#shown = ++this.#asked;
    this.#free(id);
    if (this.view) this.view = { ...this.view, [key]: value };
  };

  /* ── starting ──────────────────────────────────────────────────────── */

  /**
   * Once in the browser. `first` is called with the first screen read.
   * @param {{ fixtures: boolean, first: (view: AdminView) => void }} options @returns {() => void}
   */
  start({ fixtures, first }) {
    this.#onFirst = first;
    this.at = this.#seen = this.#placeNow();
    const unwatch = watchPocket((pocket) => {
      /* The desk shows People without being asked; a phone that takes over
         from it stays there if something is half done. */
      if (pocket && this.pocket === false && this.form && !this.at.section) this.at = { ...this.at, section: "people" };
      this.pocket = pocket;
    });
    this.pocket ??= false;
    const parameters = new URLSearchParams(window.location.search);
    if (fixtures) {
      /* No challenged route can be reached under fixtures, so `?localuser=`
         names which answer to an invitation is drawn (#915). */
      const wanted = parameters.get("localuser");
      if (wanted) {
        const sent = /** @type {Record<string, any>} */ (SETUP_LINK_FIXTURES)[wanted] ?? SETUP_LINK_FIXTURES.sent;
        this.at = { ...this.at, section: "people" };
        this.said.invite = this.deliveryOf({ id: "u-fixture-invited", displayName: sent.sentTo.split("@")[0], email: sent.sentTo }, sent);
      }
    } else {
      readSignInMethods()
        .then((own) => { if (!this.#disposed) this.actorHasPassword = own.local.set; })
        .catch(() => { /* additive: the password field stays the assumption */ });
      const resumed = parameters.get("stepup");
      if (resumed) {
        this.actorHasPassword = false;
        this.provenIntent = resumed;
        this.#restore(resumed);
      } else {
        /* #1604: a plain visit means the errand came back without its proof
           and is over; what was typed must not sit in storage. */
        this.#dropStash();
      }
    }
    loadProviders(this.providers, () => this.#disposed);
    this.#load();
    window.addEventListener("pageshow", this.#backFromProvider);
    return () => {
      this.#disposed = true;
      window.removeEventListener("pageshow", this.#backFromProvider);
      unwatch();
    };
  }

  /**
   * The browser's back button on the provider's page brings this page back as
   * it was left, with the trip still out: it is over, and can be made again.
   * @param {PageTransitionEvent} event
   */
  #backFromProvider = (event) => {
    if (!event.persisted) return;
    for (const id of [...this.#out].filter((out) => out.startsWith("prove-"))) {
      this.#out.delete(id);
      delete this.cards[id];
    }
    this.#dropStash();
  };

  /* ── moving about ──────────────────────────────────────────────────── */

  /** The place this history entry is for: what was put on it, else the section its address names. @returns {Place} */
  #placeNow() {
    const kept = /** @type {{ admin?: Place }} */ (page.state).admin;
    if (kept) return kept;
    const named = page.url.hash.slice(1);
    return { section: isSection(named) ? /** @type {Section} */ (named) : null, person: null, depth: 0 };
  }

  /** Follows the browser's own back and forward. Call from an effect. */
  follow() {
    const next = this.#placeNow();
    untrack(() => {
      const from = this.at, seen = this.#seen;
      this.#seen = next;
      if (!seen || (next.section === seen.section && next.person === seen.person)) return;
      if (next.section === from.section && next.person === from.person) return;
      this.#arrive(next);
      this.#focusAfter(next, from);
    });
  }

  /** @param {Place} next */
  #arrive(next) {
    this.at = next;
    /* Nothing typed or said about one place follows the reader to the next. */
    this.form = null;
    this.draft = {};
    this.said = {};
    /* What is still out keeps its card, for a reader who comes back to it. */
    this.cards = Object.fromEntries(Object.entries(this.cards).filter(([id]) => this.#out.has(id)));
    this.folds = {};
  }

  /**
   * Opens a section, or a person in People. A phone's page is a step the
   * browser's back button undoes; the desk only keeps its place.
   * @param {Section} section @param {string | null} [person]
   */
  go(section, person = null) {
    const from = this.at;
    if (section === this.section && person === from.person) return;
    const opener = document.activeElement?.id;
    const next = { section, person, depth: this.pocket ? from.depth + 1 : 0 };
    if (this.pocket) this.#openers.push(opener ?? "");
    else this.#openers = [opener ?? ""];
    this.#arrive(next);
    const kept = /** @type {any} */ ({ ...page.state, admin: next });
    (this.pocket ? pushState : replaceState)(`#${section}`, kept);
    this.#focusAfter(next, from);
  }

  /** The page's own way back: the person, then the section, then the list. */
  back = () => {
    const from = this.at;
    const next = { section: from.person ? from.section : null, person: null, depth: 0 };
    /* Where this page put the step in the history, the browser takes it out
       again; otherwise (a reload, an address that named a section) the entry
       itself becomes the place before. */
    if (this.pocket && from.depth > 0 && history.state !== null) {
      history.back();
      return;
    }
    this.#arrive(next);
    replaceState(next.section ? `#${next.section}` : HERE, /** @type {any} */ ({ ...page.state, admin: next }));
    this.#focusAfter(next, from);
  };

  /** Puts the keyboard where the reader now is: what opened, or what opened it. @param {Place} next @param {Place} from */
  async #focusAfter(next, from) {
    const opened = Boolean(next.person) || (next.section !== null && !from.person && next.section !== from.section);
    await tick();
    if (opened) {
      document.getElementById(next.person ? "ad-person" : "ad-section")?.focus({ preventScroll: !this.pocket });
      if (this.pocket) window.scrollTo?.(0, 0);
      return;
    }
    this.#openers.pop();
    const id = from.person ? `ad-row-${from.person}` : `ad-nav-${from.section}`;
    (document.getElementById(id) ?? document.getElementById("ad-section") ?? document.getElementById("ad-title"))?.focus();
  }

  /** Gives the keyboard a place when the thing that held it has gone. @param {string} [id] */
  keepFocus(id = this.at.person ? "ad-person" : "ad-section") {
    const at = document.activeElement;
    if (at && at !== document.body && at.isConnected) return;
    (document.getElementById(id) ?? document.getElementById("ad-title"))?.focus({ preventScroll: true });
  }

  /* ── forms ─────────────────────────────────────────────────────────── */

  /** The card an act reports on. @param {string} id @returns {ActCard} */
  card(id) {
    this.cards[id] ??= { ...card(), outcome: null, fetched: null };
    return this.cards[id];
  }

  /**
   * Opens a form or a question and puts the keyboard in it. `place` is where
   * the act's result is said; an older one there is cleared.
   * @param {string} id @param {Record<string, any>} [draft] @param {string} [place]
   */
  async open(id, draft = {}, place) {
    if (this.form === id) return;
    this.form = id;
    this.draft = { password: "", ...draft };
    if (!this.#out.has(id)) delete this.cards[id];
    if (place) delete this.said[place];
    await tick();
    const form = document.getElementById(`ad-form-${id}`);
    /** @type {HTMLElement | null | undefined} */ (form?.querySelector("input:not([disabled]), button[aria-pressed='true'], button"))?.focus();
  }

  /** Closes the open form, forgets what was typed and gives the keyboard back to its button. @param {string} [id] */
  close = async (id = this.form ?? "") => {
    if (!id || this.form !== id) return;
    const inside = document.getElementById(`ad-form-${id}`)?.contains(document.activeElement) || document.activeElement === document.body;
    this.form = null;
    this.draft = {};
    await tick();
    if (!inside) return;
    const opener = document.getElementById(`ad-act-${id}`);
    if (opener) opener.focus();
    else this.keepFocus();
  };

  /** Whether an act is out. @param {string} id */
  busy = (id) => Boolean(this.cards[id]?.out);

  /** Lets an act be pressed again; the next one gets a card of its own. @param {string} id */
  #free(id) {
    const on = this.cards[id];
    if (on) on.out = false;
    this.#out.delete(id);
    delete this.cards[id];
  }

  /**
   * Runs one act, once however often it is pressed. What it says goes to
   * `place`, and to the phone's line at the foot of the screen. A reader who
   * has moved on by the time it lands hears that line alone: `place` is by
   * then about somebody or something else.
   * @param {string} id  the act and whom it is for: two people's acts are never one
   * @param {string} place @param {Work} work
   */
  run(id, place, work) {
    return this.#run(id, place, work, { from: { section: this.section, person: this.at.person }, heard: "" });
  }

  /**
   * @param {string} id @param {string} place @param {Work} work
   * @param {{ from: { section: Section | null, person: string | null }, heard: string }} trail  where it was pressed, and the last line the phone gave it
   */
  async #run(id, place, work, trail) {
    if (this.#out.has(id)) return;
    const here = () => this.section === trail.from.section && this.at.person === trail.from.person;
    this.#out.add(id);
    if (here()) delete this.said[place];
    const on = this.card(id);
    on.out = true;
    this.#newest.set(id, on);
    const newest = () => this.#newest.get(id) === on;
    /** What the act said for itself, to a reader who was gone. @type {Said | null} */
    let missed = null;
    /** @param {Said} said */
    const put = (said) => {
      if (here()) this.said[place] = said;
      else missed = said;
    };
    /** @param {boolean} keeps @returns {import("./acts.svelte.js").Wake} */
    const teller = (keeps) => (message, { failure = false, undo } = {}) => {
      if (!newest()) return;
      /* An undo reports on the card of the act it takes back. */
      const once = undo && (() => this.#run(`undo-${id}`, place, async (mine) => {
        await undo();
        mine.problem = on.problem;
        on.problem = null;
      }, trail));
      if (this.pocket) {
        wake(message, { failure, undo: once });
        trail.heard = message;
      }
      if (!here()) return;
      if (message === DONE_UNREAD) this.#note(place, message);
      else if (keeps && message !== on.problem) this.said[place] = { text: spoken(message), bad: failure, undo: once };
    };
    trail.heard = "";
    try {
      await work(on, teller(true), teller(false), put);
    } finally {
      /* Freed already when its answer was shown: the card there now, if any, is a newer one's. */
      const freed = !on.out;
      if (!freed) {
        this.#out.delete(id);
        on.out = false;
      }
      if (!newest()) {
        /* A newer change to the same setting says how it went. */
      } else if (!here()) {
        /* Not said twice, and never over a line that did say how it went. */
        const words = missed ? /** @type {Said} */ (missed).text : on.problem;
        if (this.pocket && words && (!trail.heard || (missed && trail.heard === DONE_UNREAD))) wake(words, { failure: missed ? /** @type {Said} */ (missed).bad : words !== DONE_UNREAD });
        if (!freed) delete this.cards[id];
      } else if (on.problem && (freed || this.form !== id)) {
        /* A problem is said in the form it is about; once that has closed, here. */
        if (on.problem === DONE_UNREAD) this.#note(place, DONE_UNREAD);
        else this.said[place] ??= { text: spoken(on.problem), bad: true };
        on.problem = null;
      }
    }
    await tick();
    this.keepFocus();
  }

  /** A line under what was said, or on its own. @param {string} place @param {string} words */
  #note(place, words) {
    if (this.said[place]?.text === spoken(words)) return;
    if (this.said[place]) this.said[place].note = spoken(words);
    else this.said[place] = { text: spoken(words), bad: false };
  }

  /* ── proving who is asking ─────────────────────────────────────────── */

  /** Whether a form asks for a password. */
  get asksPassword() { return this.actorHasPassword; }

  /**
   * Opens a form that needs the administrator to prove who they are. With a
   * password the form asks for it; without one they go to their sign-in
   * provider and come back to the same form, `held` carrying what it was for.
   * @param {string} intent @param {string} id @param {Record<string, any>} draft @param {string} place @param {Record<string, any>} held
   */
  async openProven(intent, id, draft, place, held) {
    if (this.actorHasPassword || this.provenIntent === intent) return this.open(id, draft, place);
    return this.prove(intent, place, held);
  }

  /** Goes to the sign-in provider, keeping `held` for the way back. @param {string} intent @param {string} place @param {Record<string, any>} held */
  prove(intent, place, held) {
    const form = this.form;
    return this.run(`prove-${intent}`, place, async (on) => {
      try {
        try {
          sessionStorage.setItem(DRAFT_KEY, JSON.stringify({ intent, at: Date.now(), ...held }));
        } catch { /* storage refused: they come back to an empty form */ }
        await startStepUp({ intent, returnTo: `${HERE}?stepup=${encodeURIComponent(intent)}` });
      } catch (error) {
        /* The handover never left, so nothing will come back for the draft. */
        this.#dropStash();
        on.problem = setupWords(error, this.actorHasPassword);
        if (form && this.form === form && this.cards[form]) {
          this.cards[form].problem = on.problem;
          on.problem = null;
        }
      }
    });
  }

  /**
   * Sends a form that needed the proof. A proof is spent by the request
   * whatever the answer (#1959), so with none left a press proves again
   * instead of sending.
   * @param {string} intent @param {string} id @param {string} place @param {Record<string, any>} held @param {Work} work
   */
  send(intent, id, place, held, work) {
    if (this.#out.has(id)) return undefined;
    if (!this.actorHasPassword && this.provenIntent !== intent) return this.prove(intent, place, held);
    return this.run(id, place, async (...on) => {
      try {
        await work(...on);
      } finally {
        if (!this.actorHasPassword) this.provenIntent = null;
      }
    });
  }

  #dropStash() {
    try { sessionStorage.removeItem(DRAFT_KEY); } catch { /* storage refused: nothing was kept */ }
  }

  /** Picks an errand up where the way to the provider left it. @param {string} intent */
  #restore(intent) {
    try {
      const held = sessionStorage.getItem(DRAFT_KEY);
      sessionStorage.removeItem(DRAFT_KEY);
      if (!held) return;
      const kept = JSON.parse(held);
      if (kept.intent !== intent) return;
      /* #1604: the proof has to come back within 15 minutes; an older draft
         is an errand somebody gave up on, dropped unread. */
      if (typeof kept.at !== "number" || Date.now() - kept.at > 15 * 60 * 1000) return;
      /** @type {(section: Section, person: string | null, form: string, draft: Record<string, any>) => void} */
      const resume = (section, person, form, draft) => {
        this.at = { section, person, depth: 0 };
        this.form = form;
        this.draft = { password: "", ...draft };
      };
      if (intent === "local_user_create" && kept.local) resume("people", null, "invite", { ...freshInvite(), ...kept.local });
      if (intent === "system_create") resume("systems", null, "newsys", { name: kept.systemName ?? "", owner: kept.systemOwner ?? "" });
      if (intent === "setup_link_issue" && kept.resend?.personId) {
        resume("people", kept.resend.personId, `link-${kept.resend.personId}`, { days: kept.resend.days ?? SETUP_LINK_DAYS.fallback });
      }
      if (intent === "email_address_set" && kept.address?.personId) resume("people", kept.address.personId, `addr-${kept.address.personId}`, { email: kept.address.email ?? "", checked: false });
      if (intent === "administrator_set" && kept.admin?.personId) resume("people", kept.admin.personId, `adm-${kept.admin.personId}`, {});
    } catch { /* nothing held, or unreadable: the form starts empty */ }
  }

  /* ── what a setup link's email came to ─────────────────────────────── */

  /** @param {Mailed} person @param {{ sentTo: string, expiresAt: string, sendError?: string | null }} answer @returns {Said} */
  deliveryOf(person, answer) {
    return answer.sendError
      ? { text: `${firstName(person.displayName)} wasn’t emailed`, bad: true, why: refusedWords(answer.sendError), again: person }
      : { text: `Setup link sent to ${answer.sentTo}, valid until ${dayLong(answer.expiresAt)}`, bad: false };
  }

  /**
   * Sends a person's setup link from the form `id`.
   * @param {string} id @param {string} place @param {Mailed} person
   */
  sendLink(id, place, person) {
    const { days, password } = this.draft;
    return this.send("setup_link_issue", id, place, { resend: { personId: person.id, days } }, (on, _say, quiet, put) =>
      issueSetupLink(person.id, days, password, {
        card: on, actorHasPassword: this.actorHasPassword, reread: this.reread, wake: quiet,
        landed: (answer) => { this.close(id); put(this.deliveryOf(person, answer)); },
      }));
  }

  /** Opens the form that sends a person's setup link, in place of what was said there. @param {string} id @param {string} place @param {Mailed} person */
  openLink(id, place, person) {
    const days = SETUP_LINK_DAYS.fallback;
    return this.openProven("setup_link_issue", id, { days, person }, place, { resend: { personId: person.id, days } });
  }

  /** Hides the recovery bundle's row until the next key change, once that is kept for this administrator. */
  hideBundle() {
    return this.run("hide", "needs", async (on) => {
      /* #1990 R2a: the row is judged by the time the server stored, not the browser's clock. */
      let at = new Date().toISOString();
      try {
        const answer = /** @type {any} */ (await dismissRecoveryBundleWarning());
        at = answer?.preference?.recoveryBundleWarningDismissedAt ?? at;
      } catch (error) {
        on.problem = notSavedWords(error);
        return;
      }
      this.#bundleHiddenAt = at;
      /* Another form opened since is the reader's own, and stays. */
      if (this.form === "hide") this.form = null;
    });
  }
}

/**
 * Says a value is saved without repeating it: the value itself is in the row
 * just above. Anything else the act says goes through as it is.
 * @param {string} words @param {import("./acts.svelte.js").Wake} say @returns {import("./acts.svelte.js").Wake}
 */
export const valueSaved = (words, say) => (message, options) => say(options?.failure || message === DONE_UNREAD ? message : words, options);

const KEY = Symbol("administration");
/** Holds the screen for every part of the page under this one. */
export const provideScreen = () => setContext(KEY, new AdminScreen());
/** The screen this part belongs to. @returns {AdminScreen} */
export const useScreen = () => getContext(KEY);
