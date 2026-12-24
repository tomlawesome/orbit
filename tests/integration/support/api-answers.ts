/**
 * What the API answers over real HTTP, for a fixed list of probes (#1326,
 * the ruling's "golden answers"; back-to-back testing for a move that must
 * change no answer).
 *
 * This module holds the probe list, sends each probe, and removes only what
 * differs between two runs of the same code. The recorded answers are in
 * tests/fixtures/api-answers-1326.json; tests/integration/api-answers-1326.test.ts
 * replays the list and compares, and scripts/dev/record-api-answers.mjs makes
 * the file. Once handlers have started to move, a replay that fails is a
 * changed answer: fix the code, never record again to make it pass.
 */
import http from "node:http";
import { until } from "../../../scripts/test-wait.mjs";

/** Everything left out of a comparison, and why. Anything not named here is compared exactly. */
export const VARIES = {
  "header date": "the clock; removed from every answer",
  "a page's etag, link and content-length": "follow the hashed asset names, which change with any edit under web/; replaced, so the header must still be there",
  "a page's nonce and hash in content-security-policy": "the nonce is new for every answer, the hash follows app.html; replaced",
  "a page's body": "the markup carries asset names; kept as its title and its visible text",
  "the server's origin": "a free port is chosen for each run; replaced by <origin>",
  "/api/health timestamp": "the clock; replaced after a check that it is a time",
  "/api/system-status observedAt": "the clock; replaced after a check that it is a time",
  "/api/about node and sidecar versions": "follow the machine's Node and the test database's image, and a sidecar's is null until its first check ends; replaced after a check of the shape",
  "content-length of an /api/about answer": "follows the versions above; replaced after a check that it is the body's own length in bytes",
  "updatedAt of an administrator's settings answer": "/api/admin/archive-storage, /contact, /mail-limit, /upload-limit and /maintenance answer the time their row was seeded, which is the time the test database was made; replaced after a check that it is a time",
  "id of the maintenance state": "a new database makes a new row with a new id; replaced after a check that it is a uuid",
  "checkedAt of an /api/admin/health row": "the clock; replaced after a check that it is a time",
  "user ids in /api/admin/users and /api/admin/provider-links": "the test database makes new people for every run; replaced by <user id> after a check that each is a uuid. The names and the order stay",
  "the run's id in an /api/admin/users address": "every address holds the id of the run that made it (api-answers-<id>-<role>@example.invalid); replaced by <run id> after a check of the shape. The role stays",
  "ids of the fixture's people and household": "the test database makes them for every run; each is swapped for its name (<household>, <second household>, <owner id>, <member id>, <outsider id>, <administrator id>, <disabled person id>, <second owner id>) before it is sent and again where it comes back, in the headers and the body. Any other id that is not one of the three fixed ones makes the probe fail",
  "the names of the two households": "the fixture ends each with 8 random hex characters (Integration api-answers-<suffix>, Second api-answers-<suffix>); swapped for <household name> and <second household name> wherever they come out, like the ids",
  "section and item ids in GET /api/workspace": "the test database makes them for every run; replaced by <section id> and <item id> after a check that each is a uuid. The household ids are named, not varied (see the first entry)",
  "item titles and updatedAt in GET /api/workspace": "a title ends with the run's id (Integration item api-answers-<id>); replaced by <run id> after a check of the shape. updatedAt is the clock: replaced by <time> after a check that it is a time",
  "today of each household in GET /api/workspace": "the date the test runs; replaced by <date> after a check that it is one",
  "createdAt of a join request in GET /api/join-requests": "the clock; replaced by <time> after a check that it is a time. The order of the requests stays",
  "the id of a join request a probe made": "the database makes it; kept from the answer that created it, named <request of the outsider> or <request of the administrator>, and swapped back like the ids above",
  "ids of the fixture's items, documents and archive": "the test database makes them for every run; named <item>, <second item>, <document>, <second document> and <archive>, and swapped like the ids above (GET /api/workspace keeps its own <item id>)",
  "availableAt and deleteAfter of a document": "GET .../items/[itemId]/documents and DELETE /api/documents/[documentId]: the clock; replaced by <time> after a check that it is a time. A null stays null",
  "expiresAt of the latest archive in GET /api/households/[householdId]/portable-archives": "a day after the test began; replaced by <time> after a check that it is a time",
} as const;

const KIB = 1024;
const MIB = 1024 * KIB;
/** No such document or household: the answers must not depend on seeded rows. */
const NOBODY = "00000000-0000-4000-8000-000000000001";

export type ProbeBody = {
  /** The exact text, or a number of zero bytes. */
  text?: string;
  bytes?: number;
  /** `declared` sends a Content-Length, `chunked` does not, `declared-unsent` promises the bytes and sends none. */
  length: "declared" | "chunked" | "declared-unsent";
};

export type Probe = {
  name: string;
  method: string;
  path: string;
  /**
   * `member` is a signed-in household member; `member-write` adds the CSRF token and the Origin a write needs.
   * `admin` and `admin-write` are the same for the fixture's administrator (slice 2).
   */
  as?: "member" | "member-write" | "admin" | "admin-write" | "owner" | "owner-write" | "outsider" | "outsider-write";
  headers?: Record<string, string>;
  body?: ProbeBody;
  /** After the answer, keep the value at `from` (a dotted path into its JSON) under the placeholder `name`, for later probes. */
  keep?: { name: string; from: string };
  /** What the test writes straight into its own database before the request: who uploaded the fixture's document. It stays until another probe says otherwise. */
  given?: Given;
};
export type Given = "the owner uploaded the document" | "the member uploaded the document";

/** Kit refuses a write with no content type as a form post from elsewhere, before anything here is reached, unless it names this origin. */
const OURS = { origin: "<origin>" };
const JSON_BODY = { "content-type": "application/json" };
const BYTES = { "content-type": "application/octet-stream" };
const NAVIGATION = { accept: "text/html", "sec-fetch-dest": "document", "sec-fetch-mode": "navigate" };
const SCRIPT = { accept: "*/*", "sec-fetch-dest": "script" };
const FETCH = { accept: "*/*", "sec-fetch-dest": "empty" };
const text = (value: string): ProbeBody => ({ text: value, length: "declared" });

/** The six routes slice 1 moves, with the method each exports. */
const FIRST_ROUTES = [
  { path: "/api/about", method: "GET" },
  { path: "/api/health", method: "GET" },
  { path: "/api/system-status", method: "GET" },
  { path: "/api/whats-new", method: "GET" },
  { path: "/api/whats-new/dismiss", method: "POST" },
  { path: "/api/reviewed-intake/approve", method: "POST" },
];

/* ------------------------------------------------- slice 2: administration and settings */

/**
 * One row for each method that src/server/http/routes/admin/**\/*.ts (21 files)
 * and src/server/http/routes/settings/**\/*.ts (8 files) export, so a reader
 * can lay the table beside the files. `[userId]`, `[jobId]` and `[id]` are
 * answered with NOBODY. `good` is a body that passes the route's own schema, so
 * a refusal seen for it is the administrator check and not a complaint about
 * the body (it is only ever sent signed out, as a member of an administration
 * route, or with no CSRF token: never as an administrator, never to a settings
 * route that would act). `bad` is a body the route's schema refuses before it
 * does anything.
 */
type Row = {
  path: string;
  method: string;
  good?: string;
  bad?: string;
  /** A query string kept on the request. */
  query?: string;
  /** A value for the id of the path that the route refuses (settings DELETE). */
  badId?: string;
  /** Why no administrator probe is sent: the call acts, or reaches a mail server, with no body to refuse. */
  noAdministrator?: string;
  /** Why no malformed-JSON probe is sent: a body that is not JSON is read as "no body", and that acts. */
  noMalformed?: string;
};

const MAILBOX_SET = '{"action":"set","expectedVersion":null,"host":"mail.example.invalid","port":993,"accountUser":"orbit@example.invalid","mailbox":"INBOX","tlsServerName":"","providerProfile":"other","trustedRecipientHeader":"X-Original-To","pollSeconds":60,"password":"placeholder-not-a-secret"}';
const SENDING_SET = '{"action":"set","expectedVersion":null,"via":"mailbox","senderName":"Orbit","senderAddress":"orbit@example.invalid"}';
const NOT_AN_ACTION = '{"action":"nothing"}';
const NO_BODY_ACTS = "it takes no body and runs a live check of the configured mail server";

export const ADMIN_ROUTES: Row[] = [
  { path: "/api/admin/archive-storage", method: "GET" },
  { path: "/api/admin/archive-storage", method: "POST", good: '{"action":"default","expectedVersion":1}', bad: NOT_AN_ACTION },
  { path: "/api/admin/contact", method: "GET" },
  { path: "/api/admin/contact", method: "POST", good: '{"action":"clear","expectedVersion":1}', bad: NOT_AN_ACTION },
  { path: "/api/admin/documents/health", method: "GET" },
  { path: "/api/admin/documents/rotation", method: "GET" },
  { path: "/api/admin/health", method: "GET" },
  { path: "/api/admin/mail-limit", method: "GET" },
  { path: "/api/admin/mail-limit", method: "POST", good: '{"action":"default","expectedVersion":1}', bad: NOT_AN_ACTION },
  { path: "/api/admin/mailbox", method: "GET" },
  { path: "/api/admin/mailbox", method: "POST", good: MAILBOX_SET, bad: NOT_AN_ACTION },
  { path: "/api/admin/maintenance", method: "GET" },
  { path: "/api/admin/maintenance", method: "POST", good: '{"action":"end","expectedVersion":1}', bad: NOT_AN_ACTION },
  { path: "/api/admin/operations", method: "GET" },
  { path: "/api/admin/operations/document-jobs/[jobId]", method: "POST", good: '{"action":"retry","expectedStatus":"failed"}', bad: '{"action":"retry"}' },
  { path: "/api/admin/operations/imap-test", method: "POST", noAdministrator: NO_BODY_ACTS },
  { path: "/api/admin/operations/smtp-test", method: "POST", noAdministrator: NO_BODY_ACTS },
  { path: "/api/admin/provider-links", method: "GET" },
  { path: "/api/admin/provider-links/remove", method: "POST", good: '{"issuer":"https://issuer.example.invalid"}', bad: '{"issuer":1}' },
  { path: "/api/admin/recovery-bundle", method: "GET" },
  { path: "/api/admin/sending", method: "GET" },
  { path: "/api/admin/sending", method: "POST", good: SENDING_SET, bad: '{"action":"set","expectedVersion":null,"via":"carrier pigeon"}' },
  { path: "/api/admin/systems", method: "POST", good: `{"name":"A system","ownerId":"${NOBODY}"}`, bad: '{"name":"","ownerId":"x"}' },
  { path: "/api/admin/upload-limit", method: "GET" },
  { path: "/api/admin/upload-limit", method: "POST", good: '{"action":"default","expectedVersion":1}', bad: NOT_AN_ACTION },
  { path: "/api/admin/users", method: "GET" },
  { path: "/api/admin/users", method: "POST", good: '{"email":"nobody@example.invalid","displayName":"Nobody"}', bad: '{"email":1}' },
  { path: "/api/admin/users", method: "PUT", good: `{"userId":"${NOBODY}","administrator":false}`, bad: '{"userId":"x","administrator":"no"}' },
  { path: "/api/admin/users", method: "PATCH", good: `{"userId":"${NOBODY}","disabled":false}`, bad: '{"userId":"x"}' },
  { path: "/api/admin/users/[userId]/email", method: "PUT", good: '{"email":"nobody@example.invalid"}', bad: '{"email":1}' },
  { path: "/api/admin/users/[userId]/setup-link", method: "POST", good: "{}", bad: '{"expiresInDays":"x"}' },
];

export const SETTINGS_ROUTES: Row[] = [
  { path: "/api/settings/mail-relay", method: "GET" },
  { path: "/api/settings/mail-relay", method: "PUT", good: '{"action":"pause"}', bad: NOT_AN_ACTION },
  { path: "/api/settings/mail-relay/senders", method: "POST", good: '{"address":"sender@example.invalid"}', bad: '{"address":1}' },
  { path: "/api/settings/mail-relay/senders/[id]", method: "DELETE", badId: "not-an-id" },
  /* Not JSON, or no `id`, is "no body": the check goes to the member's own sign-in address, which sends mail. */
  { path: "/api/settings/mail-relay/verification", method: "POST", good: `{"id":"${NOBODY}"}`, bad: '{"id":"not-an-id"}', noMalformed: "a body that is not JSON is read as no body, which seeds the member's sign-in address and sends the check mail" },
  { path: "/api/settings/mail-relay/verify", method: "GET", query: "?token=not-a-token" },
  { path: "/api/settings/reminders", method: "GET" },
  { path: "/api/settings/reminders", method: "PUT", good: '{"emailEnabled":true,"firstWarningDays":7,"finalWarningDays":1}', bad: '{"emailEnabled":"yes"}' },
  { path: "/api/settings/sent", method: "GET" },
  { path: "/api/settings/tour", method: "GET" },
  { path: "/api/settings/tour", method: "PUT", good: '{"tourSeenAt":null}', bad: '{"tourSeenAt":"yesterday"}' },
];

/** Probes a route has no safe form of, with the reason: the report of what was left out. */
export const LEFT_OUT: { route: string; probes: string; reason: string }[] = [...ADMIN_ROUTES, ...SETTINGS_ROUTES].flatMap((row) => [
  ...(row.noAdministrator ? [{ route: `${row.method} ${row.path}`, probes: "as an administrator (all)", reason: row.noAdministrator }] : []),
  ...(row.noMalformed ? [{ route: `${row.method} ${row.path}`, probes: "as a member, malformed JSON", reason: row.noMalformed }] : []),
]);

const concrete = (path: string): string => path.replace(/\[(?:userId|jobId|id)\]/gu, NOBODY);
const isWrite = (method: string): boolean => method !== "GET";

/** The probe that asks an administration route as a member: its answer must be `administrator_required`. */
export const memberProbeName = (row: Pick<Row, "path" | "method">): string => `${row.method} ${row.path}, as a member`;

function routeProbes(row: Row, administration: boolean): Probe[] {
  const { path, method } = row;
  const url = `${concrete(path)}${row.query ?? ""}`;
  const name = (what: string): string => `${method} ${path}, ${what}`;
  const body = (text_: string | undefined): Pick<Probe, "headers" | "body"> => (text_ === undefined ? { headers: OURS } : { headers: JSON_BODY, body: text(text_) });
  const probes: Probe[] = [];
  if (!isWrite(method)) {
    probes.push({ name: name("signed out"), method, path: url });
    probes.push({ name: name("as a member"), method, path: url, as: "member" });
    if (administration && !row.noAdministrator) probes.push({ name: name("as an administrator"), method, path: url, as: "admin" });
    return probes;
  }
  probes.push({ name: name("signed out"), method, path: url, ...body(row.good) });
  if (administration) {
    probes.push({ name: name("as a member"), method, path: url, as: "member-write", ...body(row.good) });
    probes.push({ name: name("no CSRF token"), method, path: url, as: "member", ...body(row.good) });
    if (!row.noAdministrator) {
      probes.push({ name: name("as an administrator, malformed JSON"), method, path: url, as: "admin-write", headers: JSON_BODY, body: text('{"action":') });
      probes.push({ name: name("as an administrator, a body it refuses"), method, path: url, as: "admin-write", headers: JSON_BODY, body: text(row.bad ?? "{}") });
    }
    return probes;
  }
  /* Settings: the member's own, so only what is refused is sent signed in. */
  if (row.good !== undefined || row.bad !== undefined) {
    if (!row.noMalformed) probes.push({ name: name("as a member, malformed JSON"), method, path: url, as: "member-write", headers: JSON_BODY, body: text('{"action":') });
    probes.push({ name: name("as a member, a body it refuses"), method, path: url, as: "member-write", headers: JSON_BODY, body: text(row.bad ?? "{}") });
    probes.push({ name: name("no CSRF token"), method, path: url, as: "member", headers: JSON_BODY, body: text(row.bad ?? "{}") });
  } else {
    probes.push({ name: name("as a member"), method, path: url, as: "member-write", headers: OURS });
    if (row.badId) probes.push({ name: name("as a member, an id that is not one"), method, path: url.replace(NOBODY, row.badId), as: "member-write", headers: OURS });
    probes.push({ name: name("no CSRF token"), method, path: url, as: "member", headers: OURS });
  }
  return probes;
}


/* ----------------------------------------------- slice 3: household data (14 routes) */

/** The five who ask each method of the 14 files, in the order of the table of refusals. */
export const CALLERS = [
  { key: "out", label: "signed out" },
  { key: "owner", label: "as the owner" },
  { key: "member", label: "as a member" },
  { key: "outsider", label: "as an outsider" },
  { key: "admin", label: "as an administrator" },
] as const;
export type CallerKey = (typeof CALLERS)[number]["key"];

/** The fixture's real values, and the name each goes by in a probe and in the recording. */
export const PLACEHOLDERS = {
  household: "<household>",
  owner: "<owner id>",
  member: "<member id>",
  outsider: "<outsider id>",
  admin: "<administrator id>",
  disabled: "<disabled person id>",
  secondOwner: "<second owner id>",
  secondHousehold: "<second household>",
  householdName: "<household name>",
  secondHouseholdName: "<second household name>",
  outsiderRequest: "<request of the outsider>",
  adminRequest: "<request of the administrator>",
  item: "<item>",
  secondItem: "<second item>",
  document: "<document>",
  secondDocument: "<second document>",
  archive: "<archive>",
} as const;

/** A body the route refuses after its access check, and what to call it in the probe's name. */
type Refused = { what: string; text: string };

/**
 * One row for each method of the routes under src/server/http/routes/{workspace,preferences,push,imap-inbox,join-requests}
 * and src/server/http/routes/households/[householdId]/{invitations,join-requests,lifecycle,members}.ts
 * (14 files), so a reader can lay the table beside them. `[householdId]` is
 * answered with <household>; `[receiptId]`, `[attachmentId]` and `[requestId]`
 * with NOBODY. Every row is asked by the five callers, with each body it
 * refuses, and then as the owner with malformed JSON and with no CSRF token.
 * A row whose body would let a caller act says in `sequenced` which callers are
 * asked later, in SEQUENCE, where the order is the point.
 */
type HouseholdRow = {
  file: string;
  route: string;
  method: string;
  query?: string;
  /** Bodies sent, each refused after the access check or changing nothing. None: the route reads no body. */
  bodies?: Refused[];
  /** Callers that this row leaves to SEQUENCE, with why. */
  sequenced?: Partial<Record<CallerKey, string>>;
};

const NO_SUCH_SECTION = '{"type":"sections.replace","householdId":"<household>","sections":[{"id":"s1","name":"Home","icon":"home","accent":"sage","visible":true}],"moveItemsTo":"nowhere"}';
const DRY_RUN = '{"type":"household.update","householdId":"<household>","name":"A system","timezone":"Europe/London","currency":"GBP","dryRun":true}';
const NOT_A_SUBSCRIPTION = '{"endpoint":"not a url"}';
const ABOUT_NOBODY = `{"userId":"${NOBODY}"}`;

export const HOUSEHOLD_ROUTES: HouseholdRow[] = [
  { file: "workspace/+server.js", route: "/api/workspace", method: "GET" },
  { file: "workspace/commands/+server.js", route: "/api/workspace/commands", method: "POST", bodies: [
    { what: "a command it refuses", text: NO_SUCH_SECTION },
    { what: "a dry run", text: DRY_RUN },
  ] },
  { file: "preferences/+server.js", route: "/api/preferences", method: "PUT", bodies: [{ what: "a body it refuses", text: '{"theme":"nonsense"}' }] },
  { file: "push/config/+server.js", route: "/api/push/config", method: "GET" },
  { file: "push/subscriptions/+server.js", route: "/api/push/subscriptions", method: "POST", bodies: [{ what: "a body it refuses", text: NOT_A_SUBSCRIPTION }] },
  { file: "push/subscriptions/+server.js", route: "/api/push/subscriptions", method: "DELETE", bodies: [{ what: "a body it refuses", text: NOT_A_SUBSCRIPTION }] },
  { file: "imap-inbox/+server.js", route: "/api/imap-inbox", method: "GET" },
  { file: "imap-inbox/[receiptId]/+server.js", route: "/api/imap-inbox/[receiptId]", method: "GET", query: "?householdId=<household>" },
  { file: "imap-inbox/[receiptId]/+server.js", route: "/api/imap-inbox/[receiptId]", method: "PUT", bodies: [{ what: "a receipt that is not there", text: '{"householdId":"<household>"}' }] },
  { file: "imap-inbox/[receiptId]/+server.js", route: "/api/imap-inbox/[receiptId]", method: "DELETE" },
  { file: "imap-inbox/[receiptId]/attachments/[attachmentId]/preview/+server.js", route: "/api/imap-inbox/[receiptId]/attachments/[attachmentId]/preview", method: "GET" },
  { file: "join-requests/+server.js", route: "/api/join-requests", method: "GET" },
  { file: "join-requests/[requestId]/+server.js", route: "/api/join-requests/[requestId]", method: "POST", bodies: [{ what: "a request that is not there", text: '{"action":"decline"}' }] },
  { file: "households/[householdId]/join-requests/+server.js", route: "/api/households/[householdId]/join-requests", method: "POST", sequenced: {
    outsider: "asking makes a join request",
    admin: "asking makes a join request",
  } },
  { file: "households/[householdId]/invitations/+server.js", route: "/api/households/[householdId]/invitations", method: "GET" },
  { file: "households/[householdId]/invitations/+server.js", route: "/api/households/[householdId]/invitations", method: "POST", bodies: [{ what: "an address it refuses", text: '{"email":"not an address"}' }] },
  { file: "households/[householdId]/invitations/+server.js", route: "/api/households/[householdId]/invitations", method: "DELETE", bodies: [{ what: "an invitation that is not there", text: `{"invitationId":"${NOBODY}"}` }] },
  { file: "households/[householdId]/members/+server.js", route: "/api/households/[householdId]/members", method: "GET" },
  { file: "households/[householdId]/members/+server.js", route: "/api/households/[householdId]/members", method: "POST", bodies: [{ what: "a person who is not there", text: ABOUT_NOBODY }] },
  { file: "households/[householdId]/members/+server.js", route: "/api/households/[householdId]/members", method: "DELETE", bodies: [{ what: "the owner", text: '{"userId":"<owner id>"}' }] },
  { file: "households/[householdId]/members/+server.js", route: "/api/households/[householdId]/members", method: "PATCH", bodies: [{ what: "a person who is not a member", text: ABOUT_NOBODY }] },
  { file: "households/[householdId]/lifecycle/+server.js", route: "/api/households/[householdId]/lifecycle", method: "POST", bodies: [
    { what: "delete, a name that is wrong", text: '{"action":"delete","confirmation":"not the name"}' },
    { what: "restore, nothing is deleted", text: '{"action":"restore"}' },
    { what: "hard_delete, a name that is wrong", text: '{"action":"hard_delete","confirmation":"not the name"}' },
  ] },
];

/** What the table has no safe probe of, with the reason: the report of what was left out. */
export const HOUSEHOLD_LEFT_OUT = [
  { route: "POST /api/workspace/commands", probes: "as the owner and as an administrator, a command that would go through", reason: "it changes the household every later probe reads; the dry run asks the same access question and writes nothing" },
  { route: "POST /api/households/[householdId]/invitations", probes: "as the owner and as an administrator, an address it accepts", reason: "it sends an invitation mail" },
  { route: "DELETE /api/households/[householdId]/invitations", probes: "as the owner and as an administrator, an open invitation", reason: "there is none, and making one sends mail" },
  { route: "POST /api/households/[householdId]/members", probes: "as the owner and as an administrator, a person who exists", reason: "it adds a member to the household" },
  { route: "DELETE /api/households/[householdId]/members", probes: "a member who is not the owner, and a person leaving", reason: "it removes a member; the fixture has no second member to remove, and a person leaving is the member every later probe uses" },
  { route: "PATCH /api/households/[householdId]/members", probes: "as the owner and as an administrator, a member who is not the owner", reason: "it moves the ownership every later probe relies on" },
  { route: "POST /api/households/[householdId]/lifecycle", probes: "as the owner and as an administrator, the household's real name; restore of a deleted one", reason: "it schedules or carries out the household's deletion. The real name also varies with the run, and the refusals it would give a member and an outsider are the ones the wrong-name probes already show" },
  { route: "PUT /api/imap-inbox/[receiptId]", probes: "a receipt that exists", reason: "the fixture holds none, and one needs a mail server" },
  { route: "DELETE /api/imap-inbox/[receiptId], GET /api/imap-inbox/[receiptId], GET .../preview", probes: "a receipt that exists", reason: "the fixture holds none" },
  { route: "POST /api/join-requests/[requestId]", probes: "approve", reason: "it adds a member to the household; decline is used, which closes the request and adds nobody" },
  { route: "POST /api/push/subscriptions", probes: "a good subscription as the member, the outsider and the administrator, apart from the one conflict probe", reason: "it stores a subscription; SEQUENCE has the owner's, then the others refused, then it is revoked" },
];

LEFT_OUT.push(...HOUSEHOLD_LEFT_OUT);

const householdPath = (route: string): string => route.replace("[householdId]", PLACEHOLDERS.household).replace(/\[(?:receiptId|attachmentId|requestId)\]/gu, NOBODY);

export function householdProbes(row: HouseholdRow): Probe[] {
  const { route, method } = row;
  const url = `${householdPath(route)}${row.query ?? ""}`;
  const probes: Probe[] = [];
  const asking = (who: CallerKey, write: boolean): Pick<Probe, "as"> => (who === "out" ? {} : { as: write ? (`${who}-write` as Probe["as"]) : (who as Probe["as"]) });
  if (method === "GET") {
    for (const caller of CALLERS) probes.push({ name: `${method} ${route}${row.query ?? ""}, ${caller.label}`, method, path: url, ...asking(caller.key, false) });
    return probes;
  }
  const bodies: (Refused | undefined)[] = row.bodies ?? [undefined];
  const send = (body: Refused | undefined): Pick<Probe, "headers" | "body"> => (body === undefined ? { headers: OURS } : { headers: JSON_BODY, body: text(body.text) });
  for (const body of bodies) {
    for (const caller of CALLERS) {
      if (row.sequenced?.[caller.key]) continue;
      probes.push({ name: `${method} ${route}, ${caller.label}${body ? `, ${body.what}` : ""}`, method, path: url, ...asking(caller.key, true), ...send(body) });
    }
  }
  probes.push({ name: `${method} ${route}, as the owner, malformed JSON`, method, path: url, as: "owner-write", headers: JSON_BODY, body: text('{"action":') });
  probes.push({ name: `${method} ${route}, as the owner, no CSRF token`, method, path: url, as: "owner", ...send(bodies[0]) });
  return probes;
}

/**
 * The probes of slice 3 that change what a later one sees, in the order they
 * run, after its table. No probe of slice 4, which follows, reads what they
 * leave. Each is the last to touch what it touches, or the order is what it shows.
 */
const asJson = (as: Probe["as"], name: string, method: string, path: string, body?: string, keep?: Probe["keep"]): Probe => ({
  name,
  method,
  path,
  ...(as ? { as } : {}),
  ...(body === undefined ? { headers: OURS } : { headers: JSON_BODY, body: text(body) }),
  ...(keep ? { keep } : {}),
});
const REQUESTS = "/api/households/<household>/join-requests";
const DECIDE_A = `/api/join-requests/${PLACEHOLDERS.outsiderRequest}`;
const DECIDE_B = `/api/join-requests/${PLACEHOLDERS.adminRequest}`;
const DECLINE = '{"action":"decline"}';
const SUBSCRIPTION = '{"endpoint":"https://push.example.invalid/endpoint-1","keys":{"p256dh":"placeholder-not-a-key","auth":"placeholder-not-an-auth"}}';
const UNSUBSCRIBE = '{"endpoint":"https://push.example.invalid/endpoint-1"}';
const SOME_THEME = '{"theme":"dawn"}';

export const SEQUENCE: Probe[] = [
  /* Join requests: the outsider and the administrator each ask to join; the outsider asks twice (the second is the same request). */
  asJson("outsider-write", "POST /api/households/[householdId]/join-requests, as an outsider", "POST", REQUESTS, undefined, { name: PLACEHOLDERS.outsiderRequest, from: "request.id" }),
  asJson("outsider-write", "POST /api/households/[householdId]/join-requests, as an outsider, again", "POST", REQUESTS),
  asJson("admin-write", "POST /api/households/[householdId]/join-requests, as an administrator", "POST", REQUESTS, undefined, { name: PLACEHOLDERS.adminRequest, from: "request.id" }),
  /* Who can see them. */
  asJson("owner", "GET /api/join-requests, as the owner, two requests open", "GET", "/api/join-requests"),
  asJson("member", "GET /api/join-requests, as a member, two requests open", "GET", "/api/join-requests"),
  asJson("outsider", "GET /api/join-requests, as an outsider, two requests open", "GET", "/api/join-requests"),
  asJson("admin", "GET /api/join-requests, as an administrator, two requests open", "GET", "/api/join-requests"),
  /* Who can decide one: only refusals first. */
  asJson(undefined, "POST /api/join-requests/[requestId], signed out, the outsider's request", "POST", DECIDE_A, DECLINE),
  asJson("member-write", "POST /api/join-requests/[requestId], as a member, the outsider's request", "POST", DECIDE_A, DECLINE),
  asJson("outsider-write", "POST /api/join-requests/[requestId], as an outsider, their own request", "POST", DECIDE_A, DECLINE),
  asJson("outsider-write", "POST /api/join-requests/[requestId], as an outsider, the administrator's request", "POST", DECIDE_B, DECLINE),
  asJson("owner", "POST /api/join-requests/[requestId], as the owner, no CSRF token, the outsider's request", "POST", DECIDE_A, DECLINE),
  asJson("owner-write", "POST /api/join-requests/[requestId], as the owner, a body it refuses", "POST", DECIDE_A, '{"action":"nothing"}'),
  /* Then the two who may decide do: the owner declines the administrator's, the administrator the outsider's. */
  asJson("owner-write", "POST /api/join-requests/[requestId], as the owner, declines the administrator's request", "POST", DECIDE_B, DECLINE),
  asJson("admin-write", "POST /api/join-requests/[requestId], as an administrator, declines the outsider's request", "POST", DECIDE_A, DECLINE),
  /* A request that is closed is told as closed to anyone signed in, before they are told whether they could have decided it. */
  asJson("member-write", "POST /api/join-requests/[requestId], as a member, a request already decided", "POST", DECIDE_A, DECLINE),
  asJson("owner", "GET /api/join-requests, as the owner, both decided", "GET", "/api/join-requests"),

  /* Push: an endpoint belongs to the first account that registered it. */
  asJson("owner-write", "POST /api/push/subscriptions, as the owner, a good subscription", "POST", "/api/push/subscriptions", SUBSCRIPTION),
  asJson("member-write", "POST /api/push/subscriptions, as a member, the owner's endpoint", "POST", "/api/push/subscriptions", SUBSCRIPTION),
  asJson("outsider-write", "POST /api/push/subscriptions, as an outsider, the owner's endpoint", "POST", "/api/push/subscriptions", SUBSCRIPTION),
  asJson("admin-write", "POST /api/push/subscriptions, as an administrator, the owner's endpoint", "POST", "/api/push/subscriptions", SUBSCRIPTION),
  asJson("outsider-write", "DELETE /api/push/subscriptions, as an outsider, the owner's endpoint", "DELETE", "/api/push/subscriptions", UNSUBSCRIBE),
  asJson("member-write", "POST /api/push/subscriptions, as a member, the owner's endpoint, after an outsider's DELETE", "POST", "/api/push/subscriptions", SUBSCRIPTION),
  asJson("owner-write", "DELETE /api/push/subscriptions, as the owner, their own endpoint", "DELETE", "/api/push/subscriptions", UNSUBSCRIBE),

  /* Preferences: each signed-in caller saves their own, last of all. */
  asJson("owner-write", "PUT /api/preferences, as the owner, a theme", "PUT", "/api/preferences", SOME_THEME),
  asJson("member-write", "PUT /api/preferences, as a member, a theme", "PUT", "/api/preferences", SOME_THEME),
  asJson("outsider-write", "PUT /api/preferences, as an outsider, a theme", "PUT", "/api/preferences", SOME_THEME),
  asJson("admin-write", "PUT /api/preferences, as an administrator, a theme", "PUT", "/api/preferences", SOME_THEME),
];

/* ------------------------------------------- slice 4: uploads and archives (13 routes) */

/**
 * One question asked of one route. `to` is who asks (absent: all five);
 * `ids` puts something else than the fixture's own in a part of the path.
 */
type Ask = {
  what?: string;
  to?: readonly CallerKey[];
  ids?: Partial<Record<(typeof PATH_PARTS)[number], string>>;
  query?: string;
  headers?: Record<string, string>;
  body?: ProbeBody;
  /** The session is sent without its CSRF token. */
  noToken?: true;
};
type UploadRow = { file: string; route: string; method: string; asks: Ask[] };

const PATH_PARTS = ["[householdId]", "[itemId]", "[documentId]", "[archiveId]", "[jobId]"] as const;
const OWN_PATH: Record<(typeof PATH_PARTS)[number], string> = {
  "[householdId]": PLACEHOLDERS.household,
  "[itemId]": PLACEHOLDERS.item,
  "[documentId]": PLACEHOLDERS.document,
  "[archiveId]": PLACEHOLDERS.archive,
  "[jobId]": NOBODY,
};

const OWNER: readonly CallerKey[] = ["owner"];
/** For what a route refuses before it looks at who asks: the outsider hears the same as the owner, which holds the order of the checks. */
const OWNER_AND_OUTSIDER: readonly CallerKey[] = ["owner", "outsider"];
const OWNER_AND_NOBODY: readonly CallerKey[] = ["owner", "out"];

const OTHER_HOUSEHOLD = { "[householdId]": PLACEHOLDERS.secondHousehold };
const NOT_A_HOUSEHOLD: Ask = { what: "a household id that is not one", to: OWNER, ids: { "[householdId]": "not-an-id" } };
const NO_TOKEN: Ask = { what: "no CSRF token", to: OWNER, noToken: true };
const overLimit = (bytes: number, headers: Record<string, string>): Ask => ({ what: "a body over its limit, never sent", to: OWNER_AND_NOBODY, headers, body: { bytes, length: "declared-unsent" } });

/** The upload limit of a database nobody has touched (DOCUMENT_MAX_BYTES's default). */
const UPLOAD_LIMIT = 50 * MIB;
/** The largest archive under the default household quota of 5 GiB: that, a 64 MiB manifest, a 64-byte header and 16 bytes for each MiB; and 1 MiB for the fields before it. */
const ARCHIVE_LIMIT = 5184 * MIB + 64 + 5184 * 16 + MIB;

/* ----- a document as the raw body, with what is said about it in headers */

/** Neither PDF, JPEG nor PNG: refused once it has been received and before a row, a scan or a parser, so nothing is stored. */
const NOT_A_DOCUMENT = text("not a document");
const FILE_NAME = { "x-orbit-filename": "probe.pdf" };
const without = (headers: Record<string, string>, name: string): Record<string, string> => Object.fromEntries(Object.entries(headers).filter(([key]) => key !== name));

/** What every route that takes a document is asked. `sent` is what a good request says about the file. */
const documentAsks = (sent: Record<string, string>): Ask[] => {
  const headers = { ...BYTES, ...sent };
  const send = { headers, body: NOT_A_DOCUMENT };
  return [
    { what: "a file of a kind it refuses", ...send },
    { what: "no file", headers },
    { what: "a file of a kind it refuses, the other household", ids: { ...OTHER_HOUSEHOLD, "[itemId]": PLACEHOLDERS.secondItem }, ...send },
    { what: "no file name", to: OWNER_AND_OUTSIDER, headers: without(headers, "x-orbit-filename"), body: NOT_A_DOCUMENT },
    { what: "a file name that cannot be decoded", to: OWNER_AND_OUTSIDER, headers: { ...headers, "x-orbit-filename": "%E0%A4%A" }, body: NOT_A_DOCUMENT },
    { ...NOT_A_HOUSEHOLD, ...send },
    { ...NO_TOKEN, ...send },
    overLimit(UPLOAD_LIMIT + 1, headers),
  ];
};
const headerAsk = (what: string, sent: Record<string, string>, header: string, value: string | undefined, to = OWNER_AND_OUTSIDER): Ask => ({
  what,
  to,
  headers: { ...without({ ...BYTES, ...sent }, header), ...(value === undefined ? {} : { [header]: value }) },
  body: NOT_A_DOCUMENT,
});
const declaredAsks: Ask[] = ([
  ["declared bytes below zero", "-1"],
  ["declared bytes that are not whole", "1.5"],
  ["declared bytes that are not a number", "many"],
  ["declared bytes that are not what it sends", "15"],
  ["declared bytes over the upload limit", String(UPLOAD_LIMIT + 1)],
] as const).map(([what, value]) => headerAsk(what, FILE_NAME, "x-orbit-declared-bytes", value));

const STAGED = { ...FILE_NAME, "x-orbit-document-id": NOBODY, "x-orbit-item-id": NOBODY };
/** The id is looked up once the file has been received; another size is another file, and nothing is stored. */
const heldAsks = (sent: Record<string, string>): Ask[] => [
  headerAsk("the id of a document already held", sent, "x-orbit-document-id", PLACEHOLDERS.document, OWNER),
  headerAsk("the id of the other household's document", sent, "x-orbit-document-id", PLACEHOLDERS.secondDocument, OWNER),
];

/* ----- an archive as a multipart upload: the fields, then the file */

const BOUNDARY = "orbit-probe-boundary";
const MULTIPART = { "content-type": `multipart/form-data; boundary=${BOUNDARY}` };
const ARCHIVE_FILE = 'name="archive"; filename="probe.orbit"';
const multipart = (fields: Record<string, string>, file?: string, ending = `\r\n--${BOUNDARY}--\r\n`): ProbeBody => text([
  ...Object.entries(fields).map(([name, value]) => `--${BOUNDARY}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}`),
  ...(file === undefined ? [] : [`--${BOUNDARY}\r\nContent-Disposition: form-data; ${file}\r\nContent-Type: application/octet-stream\r\n\r\nnot an archive`]),
].join("\r\n") + ending);
const PASSPHRASE = "placeholder-not-a-secret";
const TOO_SHORT = "short";

/**
 * An archive file with no end: the preview refuses it once it has let the
 * caller in and while it takes the file in, before it would ask for the
 * archive slot. So who is let in is seen with nothing opened, and the temporary
 * file is removed. The import never reaches the file: it asks its caller to
 * prove who they are first, and nobody here can.
 */
const archiveAsks = (extra: Record<string, string>): Ask[] => {
  const fields = { householdId: PLACEHOLDERS.household, passphrase: PASSPHRASE, ...extra };
  const send = (body: ProbeBody): Pick<Ask, "headers" | "body"> => ({ headers: MULTIPART, body });
  const refused = (what: string, sent: Record<string, string>, file: string | undefined = ARCHIVE_FILE): Ask => ({ what, to: OWNER_AND_OUTSIDER, ...send(multipart(sent, file)) });
  return [
    { what: "an archive file that is cut off", ...send(multipart(fields, ARCHIVE_FILE, "")) },
    { what: "an archive file that is cut off, the other household", ...send(multipart({ ...fields, householdId: PLACEHOLDERS.secondHousehold }, ARCHIVE_FILE, "")) },
    { what: "not multipart", to: OWNER_AND_OUTSIDER, headers: JSON_BODY, body: text("{}") },
    { what: "multipart with no boundary", to: OWNER_AND_OUTSIDER, headers: { "content-type": "multipart/form-data" }, body: multipart(fields, ARCHIVE_FILE) },
    { what: "no file part", to: OWNER_AND_OUTSIDER, ...send(multipart(fields)) },
    refused("a file part with another name", fields, 'name="file"; filename="probe.orbit"'),
    refused("no household", without(fields, "householdId")),
    refused("a household id that is not one", { ...fields, householdId: "not-an-id" }),
    refused("a short passphrase", { ...fields, passphrase: TOO_SHORT }),
    ...("conflictItemIds" in extra ? [refused("conflicts that are not JSON", { ...fields, conflictItemIds: "not json" })] : []),
    { ...NO_TOKEN, ...send(multipart(fields, ARCHIVE_FILE, "")) },
    overLimit(ARCHIVE_LIMIT + 1, MULTIPART),
  ];
};

/** The two routes that read JSON. A good body goes no further than the proof of who asks, which nobody here can give. */
const jsonAsks = (good: string, bad: { what: string; text: string }): Ask[] => {
  const send = { headers: JSON_BODY, body: text(good) };
  return [
    { what: "a good body", ...send },
    { what: "a good body, the other household", ids: OTHER_HOUSEHOLD, ...send },
    { what: bad.what, to: OWNER_AND_OUTSIDER, headers: JSON_BODY, body: text(bad.text) },
    { what: "malformed JSON", to: OWNER, headers: JSON_BODY, body: text('{"action":') },
    { ...NOT_A_HOUSEHOLD, ...send },
    { ...NO_TOKEN, ...send },
    overLimit(MIB + 1, JSON_BODY),
  ];
};

const ABSENT_DOCUMENT: Ask = { what: "a document that is not there", ids: { "[documentId]": NOBODY } };
const OTHER_DOCUMENT: Ask = { what: "the other household's document", ids: { "[documentId]": PLACEHOLDERS.secondDocument } };
const NOT_A_DOCUMENT_ID: Ask = { what: "an id that is not one", to: OWNER, ids: { "[documentId]": "not-an-id" } };
const NOT_AN_ITEM: Ask = { what: "an item id that is not one", to: OWNER, ids: { "[itemId]": "not-an-id" } };
const OTHER_ITEM_HERE: Ask = { what: "the other household's item in this one", ids: { "[itemId]": PLACEHOLDERS.secondItem } };

/**
 * One row for each method of the routes under
 * web/src/routes/api/{documents,portable-archives} and
 * web/src/routes/api/households/[householdId]/{documents,item-document-inspection,item-document-preview,items/[itemId]/documents,portable-archives}
 * (13 files), so a reader can lay the table beside them. The fixture's
 * document and archive are rows in the database with no bytes on disk, so a
 * caller who is let in to one hears that it cannot be opened (503 for the
 * document, 500 for the archive), and one who is not hears 404.
 */
export const UPLOAD_ROUTES: UploadRow[] = [
  { file: "documents/[documentId]/+server.js", route: "/api/documents/[documentId]", method: "DELETE", asks: [
    ABSENT_DOCUMENT,
    /* The document belongs to an item, so whoever may delete it is told it is no staged upload, and nothing changes. */
    { what: "as a staged upload, which it is not", query: "?staged=1" },
    { ...OTHER_DOCUMENT, what: "as a staged upload, the other household's document", query: "?staged=1" },
    { ...OTHER_DOCUMENT, to: ["owner", "member", "outsider"] },
    NOT_A_DOCUMENT_ID,
    { ...NO_TOKEN, ids: { "[documentId]": NOBODY } },
  ] },
  { file: "documents/[documentId]/restore/+server.js", route: "/api/documents/[documentId]/restore", method: "POST", asks: [
    ABSENT_DOCUMENT, { what: "a document that is not deleted" }, OTHER_DOCUMENT, NOT_A_DOCUMENT_ID, NO_TOKEN,
  ] },
  { file: "documents/[documentId]/download/+server.js", route: "/api/documents/[documentId]/download", method: "GET", asks: [{}, OTHER_DOCUMENT, ABSENT_DOCUMENT, NOT_A_DOCUMENT_ID] },
  { file: "documents/[documentId]/preview/+server.js", route: "/api/documents/[documentId]/preview", method: "GET", asks: [
    {}, OTHER_DOCUMENT, ABSENT_DOCUMENT, NOT_A_DOCUMENT_ID,
    { what: "page 0", query: "?page=0" },
    { what: "page 1001", to: OWNER, query: "?page=1001" },
    { what: "two pages at once", to: OWNER, query: "?page=1&page=2" },
    { what: "a page that is not a number", to: OWNER, query: "?page=one" },
    { what: "page 1000", to: OWNER, query: "?page=1000" },
  ] },
  { file: "portable-archives/[archiveId]/download/+server.js", route: "/api/portable-archives/[archiveId]/download", method: "GET", asks: [
    {},
    { what: "an archive that is not there", ids: { "[archiveId]": NOBODY } },
    { what: "an id that is not one", to: OWNER_AND_OUTSIDER, ids: { "[archiveId]": "not-an-id" } },
  ] },
  { file: "portable-archives/import/+server.js", route: "/api/portable-archives/import", method: "POST", asks: archiveAsks({ conflictItemIds: "[]" }) },
  { file: "portable-archives/preview/+server.js", route: "/api/portable-archives/preview", method: "POST", asks: archiveAsks({}) },
  { file: "households/[householdId]/documents/+server.js", route: "/api/households/[householdId]/documents", method: "POST", asks: [
    ...documentAsks(STAGED),
    headerAsk("no document id", STAGED, "x-orbit-document-id", undefined),
    headerAsk("a document id that is not one", STAGED, "x-orbit-document-id", "not-an-id"),
    headerAsk("no item id", STAGED, "x-orbit-item-id", undefined),
    headerAsk("an item id that is not one", STAGED, "x-orbit-item-id", "not-an-id"),
    ...heldAsks(STAGED),
  ] },
  { file: "households/[householdId]/item-document-inspection/+server.js", route: "/api/households/[householdId]/item-document-inspection", method: "POST", asks: [...documentAsks(FILE_NAME), ...declaredAsks] },
  { file: "households/[householdId]/item-document-preview/+server.js", route: "/api/households/[householdId]/item-document-preview", method: "POST", asks: [
    ...documentAsks(FILE_NAME),
    ...declaredAsks,
    { what: "page 0", to: OWNER_AND_OUTSIDER, query: "?page=0", headers: { ...BYTES, ...FILE_NAME }, body: NOT_A_DOCUMENT },
  ] },
  { file: "households/[householdId]/items/[itemId]/documents/+server.js", route: "/api/households/[householdId]/items/[itemId]/documents", method: "GET", asks: [
    {},
    OTHER_ITEM_HERE,
    { what: "the other household", ids: { ...OTHER_HOUSEHOLD, "[itemId]": PLACEHOLDERS.secondItem } },
    { what: "an item that is not there", ids: { "[itemId]": NOBODY } },
    NOT_AN_ITEM,
    NOT_A_HOUSEHOLD,
  ] },
  { file: "households/[householdId]/items/[itemId]/documents/+server.js", route: "/api/households/[householdId]/items/[itemId]/documents", method: "POST", asks: [
    ...documentAsks(FILE_NAME),
    { ...OTHER_ITEM_HERE, what: "a file of a kind it refuses, the other household's item in this one", headers: { ...BYTES, ...FILE_NAME }, body: NOT_A_DOCUMENT },
    { ...NOT_AN_ITEM, headers: { ...BYTES, ...FILE_NAME }, body: NOT_A_DOCUMENT },
    headerAsk("a document id that is not one", FILE_NAME, "x-orbit-document-id", "not-an-id"),
    headerAsk("a review operation that is not one", FILE_NAME, "x-orbit-review-operation", "not-an-id"),
    headerAsk("a review operation that is not there", FILE_NAME, "x-orbit-review-operation", NOBODY),
    ...heldAsks(FILE_NAME),
  ] },
  { file: "households/[householdId]/portable-archives/+server.js", route: "/api/households/[householdId]/portable-archives", method: "GET", asks: [{}, { what: "the other household", ids: OTHER_HOUSEHOLD }, NOT_A_HOUSEHOLD] },
  { file: "households/[householdId]/portable-archives/+server.js", route: "/api/households/[householdId]/portable-archives", method: "POST", asks: jsonAsks(`{"passphrase":"${PASSPHRASE}"}`, { what: "a short passphrase", text: `{"passphrase":"${TOO_SHORT}"}` }) },
  { file: "households/[householdId]/portable-archives/[jobId]/retry/+server.js", route: "/api/households/[householdId]/portable-archives/[jobId]/retry", method: "POST", asks: jsonAsks('{"expectedStatus":"failed"}', { what: "a status that is not one", text: '{"expectedStatus":"nothing"}' }) },
];

export const UPLOAD_LEFT_OUT = [
  { route: "DELETE /api/documents/[documentId]", probes: "as an administrator, the other household's document", reason: "it would be deleted; the same request as a staged upload shows that they are let in" },
  { route: "DELETE /api/documents/[documentId]", probes: "as the owner and as an administrator, a document that goes", reason: "the fixture has one document for each household and the member's deletion takes it; that both may is seen in the staged request and in the restore" },
  { route: "DELETE /api/documents/[documentId]?staged=1", probes: "a staged upload", reason: "there is none, and making one stores a document" },
  { route: "POST /api/documents/[documentId]/restore", probes: "a document that comes back", reason: "the fixture's document has no bytes on disk, so it cannot; those who may restore it are told so (503)" },
  { route: "GET /api/documents/[documentId]/download, GET .../preview, GET /api/portable-archives/[archiveId]/download", probes: "the bytes, with their headers", reason: "the fixture's rows have no bytes on disk, and a probe may store none; the streams are the integration tests' to hold" },
  { route: "POST /api/portable-archives/import", probes: "anything after the proof of who asks: a proof, a good file, a second upload at once (429)", reason: "it would take the upload lane and the archive slot and import" },
  { route: "POST /api/portable-archives/preview", probes: "as the owner and as an administrator, a file that ends; a second upload at once (429)", reason: "it takes the archive slot; the file with no end shows that they are let in" },
  { route: "POST /api/portable-archives/import, POST .../preview, POST /api/households/[householdId]/portable-archives", probes: "a body that stops (408)", reason: "it waits for the stall time-out" },
  { route: "POST /api/households/[householdId]/documents, POST .../items/[itemId]/documents", probes: "a file it accepts", reason: "it stores a document" },
  { route: "POST /api/households/[householdId]/documents, POST .../items/[itemId]/documents", probes: "a declared size that is not a size", reason: "they read content-length, and a request with a bad one is refused by Node before any of this code runs" },
  { route: "POST /api/households/[householdId]/item-document-inspection, POST .../item-document-preview", probes: "a file it can open, or a broken one", reason: "a child process opens it, and on a busy host its answer is another one (503)" },
  { route: "POST /api/households/[householdId]/items/[itemId]/documents", probes: "a review operation that is there", reason: "the fixture has none, and completing one stores a document" },
  { route: "POST /api/households/[householdId]/portable-archives, POST .../[jobId]/retry", probes: "with a proof of who asks", reason: "it starts an export" },
  { route: "every route that takes a body", probes: "a body over its limit with no declared length", reason: "it would have to be sent" },
];

LEFT_OUT.push(...UPLOAD_LEFT_OUT);

export function uploadProbes(row: UploadRow): Probe[] {
  const { route, method } = row;
  return row.asks.flatMap((question) => CALLERS.filter(({ key }) => !question.to || question.to.includes(key)).map((caller): Probe => {
    const path = PATH_PARTS.reduce((out, part) => out.replace(part, question.ids?.[part] ?? OWN_PATH[part]), route);
    const write = isWrite(method);
    return {
      name: `${method} ${route}, ${caller.label}${question.what ? `, ${question.what}` : ""}`,
      method,
      path: `${path}${question.query ?? ""}`,
      ...(caller.key === "out" ? {} : { as: write && !question.noToken ? (`${caller.key}-write` as Probe["as"]) : (caller.key as Probe["as"]) }),
      ...(write ? { headers: { ...OURS, ...question.headers } } : {}),
      ...(question.body ? { body: question.body } : {}),
    };
  }));
}

/**
 * The fixture's document is deleted, and who may bring it back; last of all.
 * The member uploaded it, and only its uploader, the owner of the household
 * and an administrator may do either. So `given` makes the owner its uploader
 * for the probes that show the member refused.
 */
const DOCUMENT = `/api/documents/${PLACEHOLDERS.document}`;
const OWNERS: Pick<Probe, "given"> = { given: "the owner uploaded the document" };
const MEMBERS: Pick<Probe, "given"> = { given: "the member uploaded the document" };
export const UPLOAD_SEQUENCE: Probe[] = [
  { ...asJson("member-write", "DELETE /api/documents/[documentId], as a member, a document the owner uploaded", "DELETE", DOCUMENT), ...OWNERS },
  asJson("member-write", "DELETE /api/documents/[documentId], as a member, as a staged upload, a document the owner uploaded", "DELETE", `${DOCUMENT}?staged=1`),
  asJson("member-write", "POST /api/documents/[documentId]/restore, as a member, a document the owner uploaded", "POST", `${DOCUMENT}/restore`),
  asJson(undefined, "DELETE /api/documents/[documentId], signed out, the document", "DELETE", DOCUMENT),
  asJson("outsider-write", "DELETE /api/documents/[documentId], as an outsider, the document", "DELETE", DOCUMENT),
  asJson("owner", "DELETE /api/documents/[documentId], as the owner, no CSRF token, the document", "DELETE", DOCUMENT),
  { ...asJson("member-write", "DELETE /api/documents/[documentId], as a member, the document they uploaded", "DELETE", DOCUMENT), ...MEMBERS },
  asJson("owner", "GET /api/households/[householdId]/items/[itemId]/documents, as the owner, the document deleted", "GET", `/api/households/${PLACEHOLDERS.household}/items/${PLACEHOLDERS.item}/documents`),
  asJson("owner", "GET /api/documents/[documentId]/download, as the owner, the document deleted", "GET", `${DOCUMENT}/download`),
  asJson("owner", "GET /api/documents/[documentId]/preview, as the owner, the document deleted", "GET", `${DOCUMENT}/preview`),
  asJson("owner-write", "DELETE /api/documents/[documentId], as the owner, the document deleted", "DELETE", DOCUMENT),
  asJson("admin-write", "DELETE /api/documents/[documentId], as an administrator, the document deleted", "DELETE", DOCUMENT),
  asJson(undefined, "POST /api/documents/[documentId]/restore, signed out, the document deleted", "POST", `${DOCUMENT}/restore`),
  asJson("outsider-write", "POST /api/documents/[documentId]/restore, as an outsider, the document deleted", "POST", `${DOCUMENT}/restore`),
  { ...asJson("member-write", "POST /api/documents/[documentId]/restore, as a member, the document deleted, which the owner uploaded", "POST", `${DOCUMENT}/restore`), ...OWNERS },
  asJson("owner-write", "POST /api/documents/[documentId]/restore, as the owner, the document deleted", "POST", `${DOCUMENT}/restore`),
  asJson("admin-write", "POST /api/documents/[documentId]/restore, as an administrator, the document deleted", "POST", `${DOCUMENT}/restore`),
  { ...asJson("member-write", "POST /api/documents/[documentId]/restore, as a member, the document deleted, which they uploaded", "POST", `${DOCUMENT}/restore`), ...MEMBERS },
];

export const PROBES: Probe[] = [
  /* Each route of the first slice, signed out and signed in. */
  ...FIRST_ROUTES.map(({ path, method }): Probe => ({ name: `${method} ${path}, signed out`, method, path, ...(method === "POST" ? { headers: JSON_BODY, body: text("{}") } : {}) })),
  ...FIRST_ROUTES.filter(({ method }) => method === "GET").map(({ path }): Probe => ({ name: `GET ${path}, signed in`, method: "GET", path, as: "member" })),
  { name: "dismiss, signed in", method: "POST", path: "/api/whats-new/dismiss", as: "member-write", headers: JSON_BODY, body: text('{"version":"v0.0.1"}') },
  { name: "dismiss, no CSRF token", method: "POST", path: "/api/whats-new/dismiss", as: "member", headers: JSON_BODY, body: text('{"version":"v0.0.1"}') },
  { name: "dismiss, version is not text", method: "POST", path: "/api/whats-new/dismiss", as: "member-write", headers: JSON_BODY, body: text('{"version":1}') },
  { name: "approve, signed in, an empty object", method: "POST", path: "/api/reviewed-intake/approve", as: "member-write", headers: JSON_BODY, body: text("{}") },

  /* Malformed JSON, and no body at all. */
  { name: "dismiss, malformed JSON", method: "POST", path: "/api/whats-new/dismiss", as: "member-write", headers: JSON_BODY, body: text('{"version":') },
  { name: "dismiss, no body", method: "POST", path: "/api/whats-new/dismiss", as: "member-write", headers: JSON_BODY },
  { name: "approve, malformed JSON", method: "POST", path: "/api/reviewed-intake/approve", as: "member-write", headers: JSON_BODY, body: text("not json") },

  /* HEAD, a method the route does not have, OPTIONS, a trailing slash. */
  ...FIRST_ROUTES.map(({ path }): Probe => ({ name: `HEAD ${path}, signed out`, method: "HEAD", path })),
  ...FIRST_ROUTES.filter(({ method }) => method === "GET").map(({ path }): Probe => ({ name: `HEAD ${path}, signed in`, method: "HEAD", path, as: "member" })),
  ...FIRST_ROUTES.map(({ path, method }): Probe => ({ name: `wrong method on ${path}`, method: method === "GET" ? "POST" : "GET", path, headers: OURS })),
  { name: "PUT /api/about", method: "PUT", path: "/api/about", headers: JSON_BODY, body: text("{}") },
  { name: "DELETE /api/about", method: "DELETE", path: "/api/about", headers: OURS },
  { name: "a write naming no origin and no content type", method: "DELETE", path: "/api/about" },
  ...FIRST_ROUTES.map(({ path }): Probe => ({ name: `OPTIONS ${path}`, method: "OPTIONS", path })),
  { name: "OPTIONS as a cross-origin preflight", method: "OPTIONS", path: "/api/whats-new/dismiss", headers: { origin: "https://elsewhere.example", "access-control-request-method": "POST" } },
  { name: "a route with four methods, the one it lacks", method: "PUT", path: `/api/households/${NOBODY}/members`, headers: OURS },
  { name: "another route with four methods, the one it lacks", method: "DELETE", path: "/api/admin/users", headers: OURS },
  ...FIRST_ROUTES.map(({ path, method }): Probe => ({ name: `trailing slash on ${path}`, method, path: `${path}/`, headers: { ...FETCH, ...OURS } })),
  { name: "trailing slash, as a navigation", method: "GET", path: "/api/about/", headers: NAVIGATION },
  { name: "trailing slash, query kept", method: "GET", path: "/api/about/?a=1&b=%2F%20x" },
  { name: "two trailing slashes", method: "GET", path: "/api/about//", headers: FETCH },
  { name: "trailing slash and an unknown path", method: "GET", path: "/api/nothing-here/", headers: FETCH },
  { name: "trailing slash and a method the route lacks", method: "DELETE", path: "/api/about/", headers: OURS },

  /* Encoded paths. */
  { name: "%2F inside a value, signed in", method: "GET", path: "/api/documents/a%2Fb/download", as: "member" },
  { name: "%2F inside a value, signed out", method: "GET", path: "/api/documents/a%2Fb/download" },
  { name: "a real slash in the same place", method: "GET", path: "/api/documents/a/b/download", as: "member", headers: SCRIPT },
  { name: "%2F where a slash belongs", method: "GET", path: "/api%2Fabout", headers: SCRIPT },
  { name: "%2F at the end", method: "GET", path: "/api/about%2F", headers: SCRIPT },
  { name: "an encoded letter in fixed text", method: "GET", path: "/api/%61bout" },
  { name: "%25 in a value", method: "GET", path: "/api/documents/100%25/download", as: "member" },
  { name: "another case", method: "GET", path: "/api/About", headers: SCRIPT },
  { name: "an undecodable path, as a navigation", method: "GET", path: "/api/%E0%A4%A", headers: NAVIGATION },
  { name: "an undecodable path, as a script", method: "GET", path: "/api/%E0%A4%A", headers: SCRIPT },
  { name: "an undecodable value", method: "GET", path: "/api/documents/%E0%A4%A/download", as: "member", headers: FETCH },

  /* No such path. */
  { name: "unknown path, as a navigation", method: "GET", path: "/api/nothing-here", headers: NAVIGATION },
  { name: "unknown path, as a script", method: "GET", path: "/api/nothing-here", headers: SCRIPT },
  { name: "unknown path, as an image", method: "GET", path: "/api/nothing-here", headers: { accept: "image/*", "sec-fetch-dest": "image" } },
  { name: "unknown path, from fetch()", method: "GET", path: "/api/nothing-here", headers: FETCH },
  { name: "unknown path, HEAD", method: "HEAD", path: "/api/nothing-here", headers: SCRIPT },
  { name: "unknown path, OPTIONS", method: "OPTIONS", path: "/api/nothing-here", headers: SCRIPT },
  { name: "unknown path, POST with a body", method: "POST", path: "/api/nothing-here", headers: { ...SCRIPT, ...JSON_BODY }, body: text("{}") },
  { name: "/api itself", method: "GET", path: "/api", headers: SCRIPT },
  { name: "/api/ itself", method: "GET", path: "/api/", headers: SCRIPT },
  { name: "below a route that has nothing below it", method: "GET", path: "/api/about/more", headers: SCRIPT },

  /* Bodies over a limit. */
  { name: "over the small limit, declared", method: "POST", path: "/api/whats-new/dismiss", as: "member-write", headers: JSON_BODY, body: { bytes: MIB + 1, length: "declared" } },
  { name: "over the small limit, declared, signed out", method: "POST", path: "/api/whats-new/dismiss", headers: JSON_BODY, body: { bytes: MIB + 1, length: "declared" } },
  { name: "over the small limit, declared and never sent", method: "POST", path: "/api/whats-new/dismiss", headers: JSON_BODY, body: { bytes: 64 * MIB, length: "declared-unsent" } },
  { name: "at the small limit exactly, declared", method: "POST", path: "/api/whats-new/dismiss", as: "member-write", headers: JSON_BODY, body: { bytes: MIB, length: "declared" } },
  { name: "over the small limit, no declared length", method: "POST", path: "/api/whats-new/dismiss", as: "member-write", headers: JSON_BODY, body: { bytes: MIB + 1, length: "chunked" } },
  { name: "over the small limit, no declared length, approve", method: "POST", path: "/api/reviewed-intake/approve", as: "member-write", headers: JSON_BODY, body: { bytes: MIB + 1, length: "chunked" } },
  { name: "over the small limit, no declared length, signed out", method: "POST", path: "/api/whats-new/dismiss", headers: JSON_BODY, body: { bytes: MIB + 1, length: "chunked" } },
  { name: "over the limit on a method the route lacks", method: "PUT", path: "/api/about", headers: BYTES, body: { bytes: MIB + 1, length: "declared" } },
  { name: "over the limit behind a trailing slash", method: "POST", path: "/api/whats-new/dismiss/", headers: BYTES, body: { bytes: MIB + 1, length: "declared" } },
  { name: "over the limit on an unknown path", method: "POST", path: "/api/nothing-here", headers: { ...SCRIPT, ...BYTES }, body: { bytes: MIB + 1, length: "declared" } },
  { name: "over the upload limit, declared", method: "POST", path: `/api/households/${NOBODY}/item-document-preview`, headers: BYTES, body: { bytes: 101 * MIB, length: "declared-unsent" } },

  /* Uploads the route refuses without reading, under their own larger limit. */
  { name: "an upload refused unread, signed out, declared", method: "POST", path: `/api/households/${NOBODY}/item-document-preview`, headers: BYTES, body: { bytes: 2 * MIB, length: "declared" } },
  { name: "an upload refused unread, signed out, no declared length", method: "POST", path: `/api/households/${NOBODY}/item-document-preview`, headers: BYTES, body: { bytes: 2 * MIB, length: "chunked" } },
  { name: "an upload refused unread, no CSRF token", method: "POST", path: `/api/households/${NOBODY}/documents`, as: "member", headers: BYTES, body: { bytes: 2 * MIB, length: "declared" } },
  { name: "a body on a method the route lacks", method: "POST", path: "/api/about", headers: BYTES, body: { bytes: 512 * KIB, length: "declared" } },

  /* What the engine inherits from Kit while it is mounted, and a cookie on the wire. */
  { name: "a form post from another origin", method: "POST", path: "/api/whats-new/dismiss", headers: { "content-type": "text/plain", origin: "https://elsewhere.example" }, body: text("{}") },
  { name: "sign-out with no session, as JSON", method: "POST", path: "/api/auth/logout", headers: { accept: "application/json", ...OURS } },
  { name: "sign-out with no session, as a form", method: "POST", path: "/api/auth/logout", headers: { accept: "text/html", ...OURS } },

  /* Kit's page-data suffix on a route the engine has: Kit strips it, finds no page and answers an empty 404 before the hook (slice 1 correction). */
  { name: "page data of a route, signed out", method: "GET", path: "/api/about/__data.json", headers: FETCH },
  { name: "page data of a route, signed in", method: "GET", path: "/api/about/__data.json", as: "member", headers: FETCH },
  { name: "page data of a route, invalidated, signed out", method: "GET", path: "/api/about/__data.json?x-sveltekit-invalidated=1", headers: FETCH },
  { name: "page data of a route, invalidated, signed in", method: "GET", path: "/api/about/__data.json?x-sveltekit-invalidated=1", as: "member", headers: FETCH },
  { name: "page data of a route, HEAD", method: "HEAD", path: "/api/about/__data.json", headers: FETCH },
  { name: "page data of a route, POST", method: "POST", path: "/api/about/__data.json", headers: { ...FETCH, ...OURS, ...JSON_BODY }, body: text("{}") },
  { name: "page data of a route, OPTIONS", method: "OPTIONS", path: "/api/about/__data.json", headers: FETCH },
  /* No route has the path /api/about.html, so this is the ordinary 404 page, before and after. */
  { name: "page data of a route, the .html spelling", method: "GET", path: "/api/about.html__data.json", headers: FETCH },
  { name: "route data of a route", method: "GET", path: "/api/about/__route.js", headers: SCRIPT },

  /* Slice 2: every method of the administration and settings routes. */
  ...ADMIN_ROUTES.flatMap((row) => routeProbes(row, true)),
  ...SETTINGS_ROUTES.flatMap((row) => routeProbes(row, false)),

  /* Slice 3: every method of 14 household-data routes, asked by five callers; then what changes state. */
  ...HOUSEHOLD_ROUTES.flatMap(householdProbes),
  ...SEQUENCE,

  /* Slice 4: every method of the 13 upload and archive routes, asked by the same five; then the fixture's document is deleted, last. */
  ...UPLOAD_ROUTES.flatMap(uploadProbes),
  ...UPLOAD_SEQUENCE,
];

/**
 * The page-data probes whose replay allows one difference: the answer of the
 * stack before slice 1 (the recording) came from Kit and carries
 * `x-sveltekit-version`; the engine's 404 does not (ADR-0035, accepted
 * difference). The recording keeps the header. Every other header, the status
 * and the body must still be equal, and only these probes, only this header.
 */
export const LOST_VERSION_HEADER = {
  header: "x-sveltekit-version",
  probes: new Set([
    "page data of a route, signed out",
    "page data of a route, signed in",
    "page data of a route, invalidated, signed out",
    "page data of a route, invalidated, signed in",
    "page data of a route, HEAD",
    "page data of a route, POST",
    "page data of a route, OPTIONS",
  ]),
};

/* ------------------------------------------------------------------ sending */

export type Session = { headers: Record<string, string> };
type Raw = { status: number; headers: http.IncomingHttpHeaders; body: string; next?: string };

/** One request on one connection of its own; the second request shows what is left of that connection. */
function send(origin: string, agent: http.Agent, probe: { method: string; path: string; headers: Record<string, string>; body?: ProbeBody }): Promise<Raw & { reused: boolean }> {
  const { hostname, port } = new URL(origin);
  const { body } = probe;
  const bytes = body === undefined ? undefined : body.text === undefined ? undefined : Buffer.from(body.text, "utf8");
  const size = body === undefined ? 0 : (bytes?.length ?? body.bytes ?? 0);
  const headers = { ...probe.headers };
  if (body?.length === "chunked") headers["transfer-encoding"] = "chunked";
  else if (body) headers["content-length"] = String(size);
  return new Promise((resolve, reject) => {
    const request = http.request({ host: hostname, port, method: probe.method, path: probe.path, headers, agent }, (response) => {
      const parts: Buffer[] = [];
      response.on("data", (part: Buffer) => parts.push(part));
      response.on("error", reject);
      response.on("end", () => {
        resolve({ status: response.statusCode ?? 0, headers: response.headers, body: Buffer.concat(parts).toString("utf8"), reused: request.reusedSocket });
        if (body?.length === "declared-unsent") request.destroy();
      });
    });
    request.on("error", reject);
    if (body?.length === "declared-unsent") {
      request.flushHeaders();
      return;
    }
    if (bytes) request.write(bytes);
    else for (let left = size; left > 0; left -= 64 * KIB) request.write(Buffer.alloc(Math.min(left, 64 * KIB)));
    request.end();
  });
}

/**
 * The fixture's signed-in people. `names` maps each placeholder of PLACEHOLDERS
 * to the real value it stands for; a probe that `keep`s a value adds its own.
 */
export type Sessions = { member: Session; admin?: Session; owner?: Session; outsider?: Session; names?: Record<string, string>; /** How the test makes a probe's `given` true. */ given?: (what: Given) => Promise<void> };

type Who = "member" | "admin" | "owner" | "outsider";

/** The real value goes in where a probe holds a placeholder; one with no value yet is a mistake in the order. */
function named(value: string, names: Record<string, string>, where: string): string {
  let out = value;
  for (const [placeholder, real] of Object.entries(names)) out = out.replaceAll(placeholder, real);
  const left = Object.values(PLACEHOLDERS).find((placeholder) => out.includes(placeholder));
  if (left) throw new Error(`${where} holds ${left}, which no value stands for yet`);
  return out;
}

/** The placeholder goes back in wherever the real value came out, whatever its case. */
function unnamed(value: string, names: Record<string, string>): string {
  let out = value;
  for (const [placeholder, real] of Object.entries(names)) out = out.replace(new RegExp(real, "giu"), placeholder);
  return out;
}

function headersFor(probe: Probe, origin: string, sessions: Sessions): Record<string, string> {
  const names = sessions.names ?? {};
  const own = Object.fromEntries(Object.entries(probe.headers ?? {}).map(([name, value]) => [name, named(value.replace("<origin>", origin), names, `probe "${probe.name}"`)]));
  if (!probe.as) return own;
  const kind = probe.as.replace(/-write$/u, "") as Who;
  const who = sessions[kind];
  if (!who) throw new Error(`probe "${probe.name}" needs the ${probe.as} session`);
  const signedIn = Object.fromEntries(Object.entries(who.headers).map(([name, value]) => [name.toLowerCase(), value]));
  if (!probe.as.endsWith("-write")) return { cookie: signedIn.cookie, origin, ...own };
  return { ...signedIn, origin, ...own };
}

/* ------------------------------------------------ taking out what must vary */

const TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u;
const VERSION = /^v?[0-9][0-9A-Za-z.+_-]{0,39}$/u;

function replaced(value: unknown, shape: RegExp, by: string, where: string): string {
  if (typeof value !== "string" || !shape.test(value)) throw new Error(`${where} is not ${by}: ${JSON.stringify(value)}`);
  return by;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const RUN_ADDRESS = /^api-answers-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-([a-z-]+@example\.invalid)$/u;

const ITEM_TITLE = /^((?:Second integration|Integration) item api-answers-)[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const DATE = /^\d{4}-\d\d-\d\d$/u;

type WorkspaceBody = {
  households: { today: string; sections: { id: string }[]; items: { id: string; sectionId: string; title: string; updatedAt: string }[] }[];
};

/** What GET /api/workspace holds that the test database makes new for every run. The household ids are named by the caller, not here. */
function settledWorkspace(workspace: WorkspaceBody): void {
  for (const household of workspace.households) {
    household.today = replaced(household.today, DATE, "<date>", "a household's today");
    for (const section of household.sections) section.id = replaced(section.id, UUID, "<section id>", "a section id");
    for (const item of household.items) {
      item.id = replaced(item.id, UUID, "<item id>", "an item id");
      item.sectionId = replaced(item.sectionId, UUID, "<section id>", "an item's section id");
      const prefix = ITEM_TITLE.exec(item.title)?.[1];
      if (prefix === undefined) throw new Error(`an item title is not one the fixture made: ${JSON.stringify(item.title)}`);
      item.title = `${prefix}<run id>`;
      item.updatedAt = replaced(item.updatedAt, TIME, "<time>", "an item's updatedAt");
    }
  }
}

/** The row's time of an administrator's settings answer, when it is not null. */
function settledUpdatedAt(row: { updatedAt?: unknown }, where: string): void {
  if (row.updatedAt !== null && row.updatedAt !== undefined) row.updatedAt = replaced(row.updatedAt, TIME, "<time>", `${where} updatedAt`);
}

/** The two times of a document's summary; a null one says something, and stays. */
function settledDocument(document: { availableAt: unknown; deleteAfter: unknown }): void {
  if (document.availableAt !== null) document.availableAt = replaced(document.availableAt, TIME, "<time>", "a document's availableAt");
  if (document.deleteAfter !== null) document.deleteAfter = replaced(document.deleteAfter, TIME, "<time>", "a document's deleteAfter");
}

/** The body with its varying values replaced; the same text when nothing in it varies. */
function settledJson(path: string, body: string): string {
  if (!body.startsWith("{")) return body;
  const value = JSON.parse(body);
  if (path === "/api/admin/archive-storage" && value.archiveStorage) settledUpdatedAt(value.archiveStorage, path);
  else if (path === "/api/admin/contact" && value.contact) settledUpdatedAt(value.contact, path);
  else if (path === "/api/admin/mail-limit" && value.mailLimit) settledUpdatedAt(value.mailLimit, path);
  else if (path === "/api/admin/upload-limit" && value.uploadLimit) settledUpdatedAt(value.uploadLimit, path);
  else if (path === "/api/admin/maintenance" && value.maintenance) {
    settledUpdatedAt(value.maintenance, path);
    value.maintenance.id = replaced(value.maintenance.id, UUID, "<id>", "the maintenance id");
  } else if (path === "/api/admin/health" && value.health) {
    for (const row of value.health.services) row.checkedAt = replaced(row.checkedAt, TIME, "<time>", `${row.id} checkedAt`);
  } else if (path === "/api/admin/provider-links" && value.providers) {
    for (const provider of value.providers) {
      for (const member of [...provider.members, ...provider.stranded]) member.userId = replaced(member.userId, UUID, "<user id>", "a provider link's user id");
    }
  } else if (path === "/api/admin/users" && value.users) {
    for (const user of value.users) {
      user.id = replaced(user.id, UUID, "<user id>", "a user's id");
      const role = RUN_ADDRESS.exec(String(user.email))?.[1];
      if (role === undefined) throw new Error(`a user's address is not one the test made: ${JSON.stringify(user.email)}`);
      user.email = `api-answers-<run id>-${role}`;
    }
  } else if (path === "/api/join-requests" && Array.isArray(value.requests)) {
    for (const request of value.requests) request.createdAt = replaced(request.createdAt, TIME, "<time>", "a join request's createdAt");
  } else if (/^\/api\/households\/[^/]+\/items\/[^/]+\/documents$/u.test(path) && Array.isArray(value.documents)) {
    for (const document of value.documents) settledDocument(document);
  } else if (/^\/api\/documents\/[^/?]+$/u.test(path) && value.document) {
    settledDocument(value.document);
  } else if (/^\/api\/households\/[^/]+\/portable-archives$/u.test(path) && value.latest) {
    value.latest.expiresAt = replaced(value.latest.expiresAt, TIME, "<time>", "the latest archive's expiresAt");
  } else if (path === "/api/workspace" && value.workspace) {
    settledWorkspace(value.workspace);
  } else if (path === "/api/health" && "timestamp" in value) value.timestamp = replaced(value.timestamp, TIME, "<time>", "health timestamp");
  else if (path === "/api/system-status" && value.status) {
    for (const row of value.status.services) if ("observedAt" in row) row.observedAt = replaced(row.observedAt, TIME, "<time>", `${row.service} observedAt`);
  } else if (/^\/api\/(?:%61|a)bout$/u.test(path) && value.about) {
    value.about.node = replaced(value.about.node, VERSION, "<version>", "the Node version");
    for (const sidecar of value.about.sidecars) {
      if (sidecar.version !== null) replaced(sidecar.version, VERSION, "<version>", `${sidecar.id} version`);
      if (sidecar.state === "running") sidecar.version = "<version or null>";
    }
  } else return body;
  return JSON.stringify(value);
}

/** A page's title and visible text: the markup around it carries asset names. */
function pageText(html: string): string {
  const title = /<title>([^<]*)<\/title>/u.exec(html)?.[1] ?? "";
  const visible = html
    .replace(/^[\s\S]*<body[^>]*>/u, "")
    .replace(/<(script|style|svg)\b[\s\S]*?<\/\1>/gu, " ")
    .replace(/<!--[\s\S]*?-->/gu, "")
    .replace(/<[^>]+>/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  return `<page> ${title.trim()} | ${visible}`;
}

export type Answer = { status: number; headers: Record<string, string | string[]>; body: string; next?: string };

function settle(probe: Probe, raw: Raw, origin: string, names: Record<string, string>): Answer {
  const headers: Record<string, string | string[]> = {};
  const isPage = String(raw.headers["content-type"] ?? "").startsWith("text/html");
  const about = /^\/api\/(?:%61|a)bout$/u.test(probe.path) && raw.status === 200;
  for (const name of Object.keys(raw.headers).sort()) {
    if (name === "date") continue;
    let value = raw.headers[name] as string | string[];
    if (name === "content-length" && probe.method !== "HEAD" && Number(value) !== Buffer.byteLength(raw.body)) {
      throw new Error(`${probe.name}: content-length ${value} is not the body's ${Buffer.byteLength(raw.body)}`);
    }
    if (isPage && name === "etag") value = "<hash>";
    if (isPage && name === "link") value = "<preloads>";
    if (isPage && name === "content-length") value = "<length>";
    if (about && name === "content-length") value = replaced(value, /^\d+$/u, "<length>", "about content-length");
    if (name === "content-security-policy") value = String(value).replace(/'nonce-[^']+'/gu, "'nonce-<nonce>'").replace(/'sha256-[^']+'/gu, "'sha256-<hash>'");
    const swap = (one: string): string => unnamed(one.replaceAll(origin, "<origin>"), names);
    headers[name] = typeof value === "string" ? swap(value) : value.map(swap);
  }
  const body = isPage ? pageText(raw.body) : unnamed(settledJson(probe.path, raw.body), names);
  const answer: Answer = { status: raw.status, headers, body: body.replaceAll(origin, "<origin>"), ...(raw.next === undefined ? {} : { next: raw.next }) };
  assertNoStrayId(probe, answer);
  return answer;
}

/** The only ids that may stay in a recording: the three that are the same in every run. Any other is a real one that was not named. */
const FIXED_IDS = new Set(["00000000-0000-0000-0000-000000000000", "00000000-0000-4000-8000-000000000001", "ffffffff-ffff-ffff-ffff-ffffffffffff"]);
export function strayIds(answer: Answer): string[] {
  return (JSON.stringify(answer).match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/giu) ?? []).filter((id) => !FIXED_IDS.has(id.toLowerCase()));
}
function assertNoStrayId(probe: Probe, answer: Answer): void {
  const stray = strayIds(answer);
  if (stray.length) throw new Error(`probe "${probe.name}": the answer holds an id nothing names: ${stray.join(", ")}`);
}

/* --------------------------------------------------------------------- runs */

/**
 * No answer at all: the server closed the connection. That is what a body with
 * no declared length gets today once it passes the limit while a handler reads
 * it, because the counting stream's failure cancels the request body and
 * adapter-node then destroys the socket, before the 413 can be written.
 */
const DROPPED: Answer = { status: 0, headers: {}, body: "<no answer: the server dropped the connection>" };

/**
 * Sends one probe. One that sent a body also asks for /api/health on the same
 * connection, which only answers there if the server read the body away.
 */
export async function ask(origin: string, probe: Probe, sessions: Sessions): Promise<Answer> {
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  try {
    const names = sessions.names ?? {};
    if (probe.given) {
      if (!sessions.given) throw new Error(`nothing here can make "${probe.given}" true`);
      await sessions.given(probe.given);
    }
    const body = probe.body?.text === undefined ? probe.body : { ...probe.body, text: named(probe.body.text, names, `probe "${probe.name}"`) };
    const raw: Raw | undefined = await send(origin, agent, { method: probe.method, path: named(probe.path, names, `probe "${probe.name}"`), headers: headersFor(probe, origin, sessions), body }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ECONNRESET" || error.code === "EPIPE") return undefined;
      throw error;
    });
    if (!raw) return DROPPED;
    if (probe.body && probe.body.length !== "declared-unsent") {
      const next = await send(origin, agent, { method: "GET", path: "/api/health", headers: {} });
      raw.next = `${next.reused ? "the same" : "a new"} connection answers ${next.status}`;
    }
    if (probe.keep) {
      const kept = probe.keep.from.split(".").reduce<unknown>((value, key) => (typeof value === "object" && value !== null ? (value as Record<string, unknown>)[key] : undefined), JSON.parse(raw.body));
      if (typeof kept !== "string" || !UUID.test(kept) || !sessions.names) throw new Error(`nothing to keep as ${probe.keep.name}: ${raw.body.slice(0, 200)}`);
      sessions.names[probe.keep.name] = kept;
    }
    return settle(probe, raw, origin, names);
  } catch (error) {
    throw new Error(`probe "${probe.name}": ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  } finally {
    agent.destroy();
  }
}

/**
 * The server listens before its boot has finished. The status answer says when
 * it has; a recording taken earlier would hold a state no later run is in. The
 * background workers are off (WORKER_ENABLED), so the scheduler's row stays
 * where it is.
 */
export async function untilBooted(origin: string, session: Session, unless: Promise<unknown>): Promise<void> {
  await until("/api/system-status to say the application is healthy", async () => {
    const answer = await ask(origin, { name: "booted", method: "GET", path: "/api/system-status", as: "member" }, { member: session });
    return answer.status === 200 && answer.body.includes('{"service":"orbit-app","state":"healthy"');
  }, { unless });
}

export type Recording = { about: string; varies: typeof VARIES; answers: { probe: Probe; answer: Answer }[] };
