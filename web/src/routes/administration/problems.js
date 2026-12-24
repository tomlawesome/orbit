/*
 * What the administration screen says about itself (#2131): the rows of
 * "Needs you", the status line that counts them, and each section's one line
 * and mark. Worked out from the screen's one read, so the desk, the phone and
 * the block can never disagree.
 */
import { agoLong, clockOf, dayMonthLong, elapsed, isoDayOf, localZone, plural } from "$lib/format.js";
import { JOB_KINDS, JOB_REASONS, bundleLineShown, jobsOf, megabytes, plainly, testVerdict } from "./words.js";

/** @typedef {import("./words.js").AdminView} AdminView */
/** @typedef {import("./words.js").DocumentJob} DocumentJob */
/** @typedef {import("./words.js").Retried} Retried */
/** @typedef {"people" | "systems" | "mail" | "documents" | "orbit"} Section */
/**
 * One row. `go` opens a section, `href` the guide, `reread` asks again,
 * `repair` opens the repairs in place; `on` names the sections that already
 * show it, where the row is not repeated.
 * @typedef {{ id: string, severity: "bad" | "warn", title: string, why: string, words: string,
 *   go?: Section, href?: string, reread?: boolean, repair?: boolean, hide?: boolean, on?: Section[] }} Need
 */

/** The five sections, in the order they stand. @type {{ id: Section, title: string }[]} */
export const SECTIONS = [
  { id: "people", title: "People" },
  { id: "systems", title: "Systems" },
  { id: "mail", title: "Mail" },
  { id: "documents", title: "Documents" },
  { id: "orbit", title: "This Orbit" },
];

const GUIDE = "https://github.com/tomlawesome/orbit/blob/main/docs/administrator-operations.md";
const BUNDLE_HREF = `${GUIDE}#exporting-a-recovery-bundle`;
const RESTORE_KEY_HREF = `${GUIDE}#restoring-the-document-key-encryption-key`;
const ROTATE_KEY_HREF = `${GUIDE}#rotating-the-document-key-encryption-key`;

/**
 * The parts of the screen that are read on their own: its name, what was
 * asked for, and the section that says so itself. Listed in the order the
 * sections stand.
 * @type {{ key: keyof AdminView["failed"], name: string, what: string, on: Section }[]}
 */
const PARTS = [
  { key: "users", name: "People", what: "the list of people", on: "people" },
  { key: "session", name: "Your own row", what: "who is signed in", on: "people" },
  { key: "owners", name: "Systems", what: "who is in each system", on: "systems" },
  { key: "relay", name: "Mailbox", what: "the mailbox settings", on: "mail" },
  { key: "sending", name: "Sending", what: "the sending settings", on: "mail" },
  { key: "mailLimit", name: "Largest message", what: "the largest message", on: "mail" },
  { key: "operations", name: "Document jobs", what: "the document jobs", on: "documents" },
  { key: "uploadLimit", name: "Largest document", what: "the largest document", on: "documents" },
  { key: "archiveStorage", name: "Exports kept", what: "the export settings", on: "documents" },
  { key: "services", name: "Services", what: "the services", on: "orbit" },
  { key: "instance", name: "Version", what: "the version", on: "orbit" },
  { key: "contact", name: "Public contact", what: "the public contact", on: "orbit" },
];
/** The parts no section holds: they say so among what needs you. @type {{ key: keyof AdminView["failed"], name: string, what: string }[]} */
const BLOCK_PARTS = [
  { key: "rotation", name: "Key change", what: "whether a change of encryption key is open" },
  { key: "metadata", name: "Encrypted details", what: "the state of the encrypted details" },
  { key: "recoveryBundle", name: "Recovery bundle", what: "whether a recovery bundle is saved" },
];

const COUNTS = ["No", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten"];
/** @param {number} n */
const count = (n) => COUNTS[n] ?? String(n);
/** @param {string} words */
export const sentence = (words) => words.charAt(0).toUpperCase() + words.slice(1);
/** An act's words, joined with dots in the middle, as sentences. @param {string} words */
export const spoken = (words) => words.split(" · ").map(sentence).join(". ");
/** "a, b and c". @param {string[]} words */
const listed = (words) => (words.length < 2 ? words.join("") : `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`);
/**
 * When something stopped, in the reader's own zone: "09:40" today, and with
 * its day before that ("21 December, 09:40"). `on` is a sentence's way of it.
 * @typedef {{ since: string, on: string }} When
 * @param {string} iso @param {string} now @returns {When}
 */
function whenOf(iso, now) {
  const zone = localZone(), clock = clockOf(iso, zone), day = dayMonthLong(iso, zone);
  const today = isoDayOf(iso, zone) === isoDayOf(now, zone);
  return { since: today ? clock : `${day}, ${clock}`, on: today ? `at ${clock}` : `on ${day} at ${clock}` };
}

/** The services by their plain names, in the order they are drawn. */
const SERVICES = /** @type {const} */ ([
  ["database", "Database", "healthy"], ["virus-scanner", "Virus scanner", "healthy"],
  ["document-parser", "Document reader", "running"], ["notification-worker", "Scheduler", "running"],
  ["mailbox-ingestion", "Mail collection", "running"],
]);

/**
 * The services as rows: the name, one word, and, for one that isn't healthy,
 * what is the matter. Collecting mail is Mail's to say, so it has a row here
 * only when it isn't well.
 * @param {AdminView} view
 */
export function servicesOf(view) {
  const known = view.health?.services ?? [];
  if (!known.length) {
    return (view.services ?? []).map(([tone, name, detail]) => ({
      id: name, name: sentence(name), severity: tone === "overdue" ? "bad" : tone === "warm" ? "warn" : null, off: tone === "ink-quiet",
      word: detail.split(" · ")[0], detail: tone === "ok" ? "" : detail,
    }));
  }
  return SERVICES.flatMap(([id, name, well]) => {
    const at = known.findIndex((service) => service.id === id);
    if (at < 0) return [];
    const { state } = known[at];
    if (id === "mailbox-ingestion" && (state === "ok" || state === "off")) return [];
    const word = { ok: well, warn: "needs a look", down: "not working", off: "off" }[state];
    return [{
      id, name, severity: state === "down" ? "bad" : state === "warn" ? "warn" : null, off: state === "off",
      word, detail: state === "ok" ? "" : (view.services?.[at]?.[2] ?? ""),
    }];
  });
}

/** Orbit's version alone, as "1.3.0". @param {AdminView} view */
const versionOf = (view) => view.health?.build?.version ?? /v?(\d+\.\d+\.\d+\S*)/.exec(view.instance ?? "")?.[1] ?? null;

const MAIL_WHY = /** @type {Record<string, string>} */ ({
  smtp_rejected: "The mail server refused the password.",
  smtp_unavailable: "The mail server couldn’t be reached.",
  provider_unavailable: "The mail server couldn’t be reached.",
});
/** Why a test failed. @param {string} result */
const whyFailed = (result) => MAIL_WHY[result] ?? `${sentence((testVerdict(result).reason || plainly(result)).replaceAll(" · ", ", "))}.`;

/** The last mail test, unless it was made while the mailbox was paused: that one tells nothing. @param {AdminView} view @param {"mailbox" | "relay"} which */
function probeOf(view, which) {
  const probe = view.operations?.mailProbes?.[which];
  return probe && probe.result !== "disabled" ? probe : null;
}
/**
 * A mail test that failed and still stands, or null: anything in `since` that
 * is newer shows it has been put right.
 * @param {AdminView} view @param {"mailbox" | "relay"} which @param {(string | null | undefined | false)[]} since
 * @returns {{ at: When | null, why: string } | null}
 */
function failedProbe(view, which, since) {
  const probe = probeOf(view, which);
  if (!probe || testVerdict(probe.result).tone !== "over") return null;
  if (since.some((at) => at && Date.parse(at) > Date.parse(probe.at))) return null;
  return { at: whenOf(probe.at, view.now), why: whyFailed(probe.result) };
}
/** Sending that has stopped, and why; null while it works or isn't set up. @param {AdminView} view */
export const sendingStopped = (view) => (view.sending?.configured ? failedProbe(view, "relay", [view.sending.setAt, view.sending.lastSent?.at]) : null);
/** Collecting that has stopped, and why; null while it works, is paused or isn't set up. @param {AdminView} view */
export function collectingStopped(view) {
  const { mailbox } = view;
  if (!mailbox?.configured || !mailbox.enabled) return null;
  /* Its settings keep no time of their own (a save verifies them, which has one). */
  const failed = failedProbe(view, "mailbox", [
    mailbox.credentialSetAt, mailbox.verificationState === "verified" && mailbox.verifiedAt, mailbox.health?.status === "available" && mailbox.health.checkedAt,
  ]);
  if (failed) return failed;
  return !probeOf(view, "mailbox") && mailbox.verificationState === "failed" ? { at: null, why: "The last check failed." } : null;
}

/** What one job is doing, for its row's name. @param {string} kind */
export const jobKind = (kind) => (kind === "scan" ? "Reading text" : JOB_KINDS[kind] ?? sentence(plainly(kind)));
/** Why a job failed, as a sentence without its stop. @param {DocumentJob} job */
export const jobReason = (job) => (job.lastErrorCode === "scanner_unavailable" ? "The virus scanner didn’t answer"
  : sentence(JOB_REASONS[job.lastErrorCode ?? "unknown"] ?? JOB_REASONS.unknown));

/**
 * The document jobs in the numbers the screen says. The server's counts cover
 * every job and its list only the newest, so the counts lead; one retried
 * here has already left the failures.
 * @param {AdminView} view @param {Retried} retried
 */
export function documentsOf(view, retried) {
  const jobs = jobsOf(view.operations?.documentJobs ?? [], retried);
  const failed = jobs.filter((job) => job.status === "failed");
  const counts = /** @type {Record<string, number>} */ (view.operations?.documentJobCounts ?? {});
  const total = (/** @type {string} */ status) => counts[status] ?? jobs.filter((job) => job.status === status).length;
  const eased = jobs.filter((job) => job.status !== "failed" && retried[job.id]?.at === job.updatedAt).length;
  const failures = Math.max(failed.length, total("failed") - eased);
  return {
    jobs, failed, failures,
    waiting: total("pending") + total("processing") + total("retry"),
    done: total("completed"),
    /* Only when every one of them is known: a failure the list leaves out can be any kind of job. */
    reading: failures === failed.length && failed.every((job) => job.kind === "scan"),
  };
}

/** What the failed jobs are called, on the page and among what needs you. @param {ReturnType<typeof documentsOf>} documents */
export const failedJobs = ({ failures, reading }) => {
  const many = failures > 1;
  if (reading) return many ? `${failures} documents couldn’t be read` : "A document couldn’t be read";
  return many ? `${failures} document jobs failed` : "A document job failed";
};

/** The parts of the page that did not answer. @param {AdminView} view */
const unread = (view) => PARTS.filter((part) => view.failed[part.key]);

/** @param {{ again: boolean }} state */
const triedAgain = ({ again }) => (again ? " Tried again, still no answer." : "");
/** A reason something is missing, and that nothing came of it. @param {string} why @param {boolean} again */
export const missingWords = (why, again) => `${why}${triedAgain({ again })} Nothing has changed.`;
/** Why a part isn't shown, in the page's one sentence for it. @param {string} what @param {boolean} again */
export const notReadWords = (what, again) => missingWords(`Orbit couldn’t read ${what}.`, again);

/** @param {AdminView} view @returns {Need[]} */
function encryptedNeeds(view) {
  const state = view.metadata;
  /** @type {Need[]} */
  const rows = [];
  if (state?.locked) {
    const held = [
      ...(state.lockedItems ? [plural(state.lockedItems, "item")] : []),
      ...(state.lockedReceipts ? [plural(state.lockedReceipts, "mail message")] : []),
    ];
    rows.push({
      id: "locked", severity: "bad", title: "Encrypted details are locked",
      why: `Orbit can’t find its encryption key. Nothing is lost, but notes and references${held.length ? ` on ${listed(held)}` : ""} can’t be read, and items can’t be edited until the key is back`,
      words: "how to restore the key ↗", href: RESTORE_KEY_HREF,
    });
  }
  if (state?.damagedValues) {
    const on = [
      ...(state.damagedItems ? [plural(state.damagedItems, "item")] : []),
      ...(state.damagedReceipts ? [plural(state.damagedReceipts, "mail message")] : []),
      ...(state.damagedDocuments ? [plural(state.damagedDocuments, "document")] : []),
    ];
    rows.push({
      id: "damaged", severity: "bad", title: "Some encrypted details are damaged",
      why: `${plural(state.damagedValues, "value")} can’t be recovered${on.length ? `, on ${listed(on)}` : ""}`,
      words: "how to repair them", repair: true,
    });
  }
  return rows;
}

/** @param {AdminView} view @returns {Need[]} */
function keyChangeNeeds(view) {
  const change = view.rotation;
  if (!change?.inProgress) return [];
  const started = change.startedAt ? `Started ${elapsed(change.startedAt, view.now)} ago` : "It has started";
  return [change.secondKeyLoaded
    ? {
      id: "key", severity: "warn", title: "A change of encryption key isn’t finished",
      why: `${started}. Everything still opens. Finish it so the old key can be removed`, words: "how to finish it ↗", href: ROTATE_KEY_HREF,
    }
    : {
      id: "key", severity: "bad", title: "A change of encryption key was never finished",
      why: `${started}, and Orbit no longer has the second key. Check how far it got before changing anything`, words: "how to check ↗", href: ROTATE_KEY_HREF,
    }];
}

/**
 * Everything that needs the administrator, in the ratified order: red before
 * amber, and a service that isn't well after the others of its colour.
 * @param {AdminView} view @param {{ retried: Retried, again: boolean, stuck: boolean }} state
 * @returns {Need[]}
 */
export function needsOf(view, { retried, again, stuck }) {
  /** @type {Need[]} */
  const rows = [];
  const stopped = sendingStopped(view);
  if (stopped) {
    rows.push({
      id: "sending", severity: "bad", title: "Orbit can’t send mail",
      why: `Since ${stopped.at?.since}. Invites, reminders and sign-in codes aren’t going out`, words: "see mail", go: "mail",
    });
  }
  const uncollected = collectingStopped(view);
  if (uncollected) {
    rows.push({
      id: "mailbox", severity: "bad", title: "Orbit can’t collect forwarded mail",
      why: `${uncollected.at ? `Since ${uncollected.at.since}. ` : ""}${uncollected.why.slice(0, -1)}`, words: "see mail", go: "mail",
    });
  }
  const documents = documentsOf(view, retried);
  if (documents.failures) {
    const [first] = documents.failed;
    rows.push({
      id: "documents", severity: "bad", title: failedJobs(documents),
      why: first ? `${first.kind === "scan" ? "" : `${jobKind(first.kind)}. `}${jobReason(first)}` : "The newest jobs don’t include it",
      words: "see documents", go: "documents",
    });
  }
  rows.push(...encryptedNeeds(view));
  const change = keyChangeNeeds(view);
  rows.push(...change);

  const missing = unread(view);
  if (missing.length) {
    rows.push({
      id: "unread", severity: "warn", title: `${count(missing.length)} part${missing.length === 1 ? "" : "s"} of this page couldn’t be read`,
      why: `${sentence(listed(missing.map((part) => part.what)))}${stuck ? ". Tried again, still no answer" : ""}`,
      words: "try again", reread: true, on: missing.map((part) => part.on),
    });
  }
  for (const part of BLOCK_PARTS) {
    if (!view.failed[part.key]) continue;
    rows.push({ id: part.key, severity: "warn", title: `${part.name} can’t be shown`, why: notReadWords(part.what, again), words: "try again", reread: true });
  }
  if (view.sending && !view.sending.configured) {
    const neither = view.mailbox !== null && !view.mailbox?.configured && !view.failed.relay;
    rows.push({
      id: "setup", severity: "warn", title: neither ? "Mail isn’t set up" : "Sending isn’t set up",
      why: `Orbit can’t send invites, reminders or address checks${neither ? ", or take in forwarded mail" : ""}`, words: "set up mail", go: "mail", on: ["mail"],
    });
  }
  if (bundleLineShown(view)) {
    rows.push({
      id: "bundle", severity: "warn", title: "No recovery bundle saved", why: "Without it, encrypted details can’t be recovered if this machine fails",
      words: "how to save one ↗", href: BUNDLE_HREF, hide: true,
    });
  }
  for (const service of servicesOf(view)) {
    if (!service.severity) continue;
    /* The mailbox's own row already says it, and says more. */
    if (service.id === "mailbox-ingestion" && uncollected) continue;
    rows.push({
      id: `service-${service.id}`, severity: /** @type {"bad" | "warn"} */ (service.severity),
      title: `${service.name} ${service.severity === "bad" ? "isn’t working" : "needs a look"}`,
      why: sentence(service.detail.replaceAll(" · ", ", ")), words: "see services", go: "orbit",
    });
  }
  return [...rows.filter((row) => row.severity === "bad"), ...rows.filter((row) => row.severity === "warn")];
}

/** The rows drawn beside a section: not the ones it says itself. @param {Need[]} needs @param {Section | null} section */
export const shownNeeds = (needs, section) => needs.filter((row) => !(section && row.on?.includes(section)));

/** The one line under the title. @param {Need[]} needs */
export const statusLine = (needs) => (needs.length ? `${count(needs.length)} thing${needs.length === 1 ? " needs" : "s need"} you` : "Everything is working");

/** The colour of a set of rows: the worst of them. @param {Need[]} needs @returns {"bad" | "warn" | null} */
export const worstOf = (needs) => (needs.some((row) => row.severity === "bad") ? "bad" : needs.length ? "warn" : null);

/** The mark beside a section that something needs, or null. @param {Need[]} needs @param {Section} section */
export const markOf = (needs, section) => worstOf(needs.filter((row) => row.go === section || row.on?.includes(section)));

/** @param {AdminView} view */
function mailSummary(view) {
  if (view.failed.sending) return "Sending can’t be shown";
  if (view.failed.relay) return "Mailbox can’t be shown";
  const stopped = sendingStopped(view), uncollected = collectingStopped(view);
  for (const [half, what] of /** @type {const} */ ([[stopped, "Not sending"], [uncollected, "Not collecting"]])) {
    if (half) return half.at ? `${what} since ${half.at.since}` : what;
  }
  if (!view.sending?.configured) return "Not set up";
  if (!view.mailbox?.configured) return "Sending works. No mailbox set up";
  if (!view.mailbox.enabled) return "Collecting is paused";
  const checked = view.mailbox.health?.checkedAt;
  return checked ? `Working. Last checked ${agoLong(checked, view.now)}` : "Working";
}

/**
 * A section's own line in the phone's list.
 * @param {AdminView} view @param {Section} section @param {{ retried: Retried, recoverable: { id: string }[] }} state
 */
export function summaryOf(view, section, { retried, recoverable }) {
  if (section === "people") {
    if (view.failed.users) return "Can’t be shown";
    const people = view.users ?? [];
    return `${people.length === 1 ? "1 person" : `${people.length} people`}, ${plural(people.filter((one) => one.isInstanceAdmin).length, "admin")}`;
  }
  if (section === "systems") return `${plural(view.households.length, "system")}${recoverable.length ? `, ${recoverable.length} deleted` : ""}`;
  if (section === "mail") return mailSummary(view);
  if (section === "documents") {
    if (view.failed.operations) return "Document jobs can’t be shown";
    const { failures, waiting, reading } = documentsOf(view, retried);
    if (failures) return reading ? `${count(failures)} couldn’t be read` : `${count(failures)} job${failures === 1 ? "" : "s"} failed`;
    const size = view.uploadLimit ? `. Files up to ${megabytes(view.uploadLimit.maxBytes)}` : "";
    return `${waiting ? `${waiting} waiting` : "Nothing waiting"}${size}`;
  }
  if (view.failed.services) return "Services can’t be shown";
  const unwell = servicesOf(view).filter((service) => service.severity);
  const version = versionOf(view);
  return `${unwell.length === 0 ? "All services running" : unwell.length === 1 ? `${unwell[0].name} ${unwell[0].severity === "bad" ? "isn’t working" : "needs a look"}` : `${unwell.length} services need a look`}${version ? `. Version ${version}` : ""}`;
}
