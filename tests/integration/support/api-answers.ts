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
import https from "node:https";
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
  "the value of an orbit- cookie an answer sets": "random (a session token) or sealed under a random key block (the transaction, the claim proof, the step-up proof); replaced after a check of its shape, by the name a later probe sends it under (<account session 1>) or by <session> or <sealed>. The cookie's name, every attribute, an empty value and the order of the lines stay",
  "state, nonce and code_challenge in the provider's address": "random for every start; each is replaced after a check that it is 43 base64url characters, the state by the name its return is sent under, the others by <nonce> and <code challenge>. Every other parameter, and the order, stays",
  "id_token_hint in the provider's end-session address": "the ID token of that sign-in, signed with a key the stand-in makes when it starts; replaced by <ID token> after a check that it is three base64url parts",
  "the stand-in provider's origin": "a free port is chosen for each run; replaced by <provider>",
  "the server's origin inside a query value": "the same free port, percent-encoded; replaced by <origin, encoded>",
  "csrfToken in GET /api/auth/session": "derived from the random session; replaced by the name later probes send it under, or <CSRF token>, after a check that it is 43 base64url characters",
  "expiresAt in GET /api/auth/session": "an hour after the session began; replaced by <time> after a check that it is a time",
  "ids and addresses of people in GET /api/auth/session": "the test database makes them for every run; an id is named (<account id>, <first administrator id>, <newcomer id>, or a fixture person's name above) and the run's id in a fixture person's address is replaced by <run id>",
  "id, createdAt and lastSeenAt in GET /api/auth/sessions": "the id is new for every session, the times are the clock; the id is replaced by the name later probes send it under, or <session id>, after a check that it is a uuid, the times by <time> after a check that each is one. The order stays",
  "ids and times in GET /api/auth/methods": "changedAt, linkedAt and lastLoginAt are the clock, an identity's id is new for every run; replaced by <time> and by the name later probes send it under, or <identity id>, after a check of the shape. A null stays null",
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
  /** Sent as they stand beside the session's own cookie, with names in place of values (`orbit-session=<account session 1>`). */
  cookies?: string;
  /** No Origin header at all, which a signed-in probe would otherwise get. */
  noOrigin?: true;
  /** `provider`: sent to the second server, the one a stand-in provider is set up for; <origin> is then that server's. */
  server?: "provider";
  /** After the answer, keep each value under its name for later probes: the value of a cookie it sets, or a dotted path into its JSON. */
  take?: Record<string, TakeFrom>;
  /** After the answer, follow the provider's address in it as this person of tests/oidc/server.mjs, and keep <code of the …> and <state of the …>. */
  signIn?: { of: string; user: string; stale?: true };
};
export type TakeFrom = `cookie ${string}` | `json ${string}`;
export type Given =
  | "the owner uploaded the document"
  | "the member uploaded the document"
  | "the account of the sign-in probes exists, with a setup link"
  | "the claim code is read from the server's log"
  | "the account is disabled"
  | "the account is not disabled"
  | "the account's session has the household active"
  | "a lock on the account, if there is one, lasts";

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
 * src/server/http/routes/{documents,portable-archives} and
 * src/server/http/routes/households/[householdId]/{documents,item-document-inspection,item-document-preview,items/[itemId]/documents,portable-archives}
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

/* ------------------------------------------------- slice 5: sign-in (23 routes) */

/**
 * The names slice 5's values go by, beside PLACEHOLDERS. Each stands for a
 * value the test database or the server made during this run; a probe that
 * `take`s one from its answer, or a `given`, gives it its value.
 */
export const SIGN_IN_PLACEHOLDERS = [
  "<session id of the owner>",
  "<claim code>", "<claim proof>", "<session of the first administrator>", "<first administrator id>",
  "<account id>", "<setup token>",
  ...[1, 2, 3, 4, 5, 6, 7, 8, 9].flatMap((n) => [`<account session ${n}>`, `<account CSRF ${n}>`, `<account session id ${n}>`]),
  ...["sign-in", "second sign-in", "third sign-in", "fourth sign-in", "taken address", "step-up", "stale step-up", "step-up of another person", "second step-up", "third step-up", "link", "second link", "link of another person"]
    .flatMap((what) => [`<transaction of the ${what}>`, `<code of the ${what}>`, `<state of the ${what}>`]),
  ...[1, 2, 3, 4].flatMap((n) => [`<newcomer session ${n}>`, `<newcomer CSRF ${n}>`, `<newcomer session id ${n}>`]),
  "<newcomer id>", "<step-up proof>", "<second step-up proof>", "<third step-up proof>", "<newcomer identity>", "<account identity>",
  "<provider>",
] as const;

/** The four who ask; no route of the 23 asks which household a person is in, so the outsider is not one of them. */
const SIGN_IN_CALLERS: readonly CallerKey[] = ["out", "owner", "member", "admin"];
const OUT: readonly CallerKey[] = ["out"];

type SignInAsk = {
  what?: string;
  /** Who asks; absent: all four. */
  to?: readonly CallerKey[];
  query?: string;
  headers?: Record<string, string>;
  body?: ProbeBody;
  cookies?: string;
  /** The session is sent without its CSRF token. */
  noToken?: true;
  noOrigin?: true;
};
type SignInRow = { file: string; route: string; method: string; asks: SignInAsk[] };

const ELSEWHERE = { origin: "https://elsewhere.example" };
const AS_JSON = { accept: "application/json" };
const AS_FORM = { accept: "text/html" };
const EMPTY = { what: "an empty body", headers: JSON_BODY, body: text("") };
const BROKEN = { what: "malformed JSON", headers: JSON_BODY, body: text('{"a":') };
const jsonAsk = (what: string, body: unknown): SignInAsk => ({ what, headers: JSON_BODY, body: text(JSON.stringify(body)) });

/** Accounts of these probes alone, in the test's own database; none of the values works anywhere else. */
const ACCOUNT = "member@example.test";
const PASSWORD_1 = "placeholder-not-a-secret-1";
const PASSWORD_2 = "placeholder-not-a-secret-2";
const WRONG_PASSWORD = "placeholder-that-is-wrong";
const SHORT_PASSWORD = "elevenchars";
const LONG_PASSWORD = "p".repeat(257);

/** A write a person with no session may send: where it came from first, then a body that is not one, then `fields`, each check in turn. */
const doorAsks = (good: string, ...fields: SignInAsk[]): SignInAsk[] => [
  { what: "another site's origin", headers: { ...JSON_BODY, ...ELSEWHERE }, body: text(good) },
  { what: "no origin", noOrigin: true as const, headers: JSON_BODY, body: text(good) },
  { what: "from another site by its fetch metadata", headers: { ...JSON_BODY, "sec-fetch-site": "cross-site" }, body: text(good) },
  BROKEN,
  EMPTY,
  ...fields,
].map((one) => ({ ...one, to: OUT }));

/** A write that needs a session: the four with `good`, then the owner with each half of the CSRF pair missing or wrong, then the bodies. */
const guardedAsks = (good: string, ...bodies: SignInAsk[]): SignInAsk[] => [
  { headers: JSON_BODY, body: text(good) },
  ...[
    { what: "no CSRF token", noToken: true as const, headers: JSON_BODY, body: text(good) },
    { what: "a wrong CSRF token", headers: { ...JSON_BODY, "x-csrf-token": "not-the-token" }, body: text(good) },
    { what: "another site's origin", headers: { ...JSON_BODY, ...ELSEWHERE }, body: text(good) },
    { what: "no origin", noOrigin: true as const, headers: JSON_BODY, body: text(good) },
    BROKEN,
    EMPTY,
    ...bodies,
  ].map((one) => ({ ...one, to: OWNER })),
];

/** Signing a fixture person out would end a session other probes use, so signed in only what is refused is sent. */
const refusedOnly = (extra: Record<string, string> = {}): SignInAsk[] => [
  { what: "no CSRF token", to: ["owner", "member", "admin"], noToken: true, headers: extra },
  { what: "a wrong CSRF token", to: OWNER, headers: { ...extra, "x-csrf-token": "not-the-token" } },
  { what: "another site's origin", to: OWNER, headers: { ...extra, ...ELSEWHERE } },
];

/**
 * One row for each method of the 23 files under /api/auth, so a reader can lay
 * the table beside them. `[identityId]` and `[sessionId]` are answered with
 * NOBODY. None of it changes anything: the server these are sent to has no
 * provider and nobody has claimed it yet, and what a fixture person sends is
 * refused or only reads. The claim's wrong codes stay at five, below the
 * number that starts its pause, because the right one follows in SIGN_IN_SEQUENCE.
 */
export const SIGN_IN_ROUTES: SignInRow[] = [
  { file: "approve/+server.js", route: "/api/auth/approve", method: "POST", asks: doorAsks(
    '{"token":"not-a-token","decision":"approved"}',
    jsonAsk("no token", {}),
    jsonAsk("a token nobody was sent", { token: "not-a-token", decision: "approved" }),
    jsonAsk("a token nobody was sent, denied", { token: "not-a-token", decision: "denied" }),
    jsonAsk("a decision that is not one", { token: "not-a-token", decision: "nothing" }),
    jsonAsk("a token that is not text", { token: 1 }),
  ) },
  { file: "availability/+server.js", route: "/api/auth/availability", method: "GET", asks: [{ what: "unclaimed" }] },
  { file: "bootstrap/claim/+server.js", route: "/api/auth/bootstrap/claim", method: "POST", asks: doorAsks(
    '{"claim":"NOT-THE-CODE"}',
    jsonAsk("no code", {}),
    jsonAsk("a code that is not text", { claim: 1 }),
    jsonAsk("a wrong code", { claim: "NOT-THE-CODE" }),
  ) },
  { file: "bootstrap/local/+server.js", route: "/api/auth/bootstrap/local", method: "POST", asks: doorAsks(
    `{"email":"first@example.test","displayName":"First","password":"${PASSWORD_1}"}`,
    jsonAsk("good fields and no proof of the code", { email: "first@example.test", displayName: "First", password: PASSWORD_1 }),
    { ...jsonAsk("good fields and a proof that is not one", { email: "first@example.test", displayName: "First", password: PASSWORD_1 }), cookies: "orbit-claim=not-a-proof" },
  ) },
  { file: "callback/+server.js", route: "/api/auth/callback", method: "GET", asks: [
    { what: "no provider here" },
    { what: "no provider here, a code and a state", to: OUT, query: "?code=not-a-code&state=not-a-state", cookies: "orbit-oidc=not-a-transaction" },
    { what: "no provider here, a provider's error", to: OUT, query: "?error=access_denied" },
  ] },
  { file: "link/oidc/start/+server.js", route: "/api/auth/link/oidc/start", method: "POST", asks: guardedAsks("{}") },
  { file: "local/login/+server.js", route: "/api/auth/local/login", method: "POST", asks: doorAsks(
    '{"email":"nobody@example.test","password":"placeholder-that-is-wrong"}',
    jsonAsk("no address and no password", {}),
    jsonAsk("no password", { email: "nobody@example.test" }),
    jsonAsk("no address", { password: WRONG_PASSWORD }),
    jsonAsk("fields that are not text", { email: 1, password: 2 }),
    jsonAsk("an address longer than any", { email: `${"a".repeat(320)}@example.test`, password: WRONG_PASSWORD }),
    jsonAsk("an address nobody has", { email: "nobody@example.test", password: WRONG_PASSWORD }),
  ) },
  { file: "local/login/new-password/+server.js", route: "/api/auth/local/login/new-password", method: "POST", asks: doorAsks(
    `{"password":"${PASSWORD_1}","passwordAgain":"${PASSWORD_1}"}`,
    jsonAsk("good fields and no hold", { password: PASSWORD_1, passwordAgain: PASSWORD_1 }),
    { ...jsonAsk("good fields and a hold that is not one", { password: PASSWORD_1, passwordAgain: PASSWORD_1 }), cookies: "orbit-password-change=not-a-hold" },
  ) },
  { file: "local/login/pending/+server.js", route: "/api/auth/local/login/pending", method: "POST", asks: doorAsks("{}",
    { what: "no pending sign-in" },
    { what: "a pending sign-in nobody started", cookies: "orbit-pending=not-a-claim" },
  ) },
  { file: "local/login/resend/+server.js", route: "/api/auth/local/login/resend", method: "POST", asks: doorAsks("{}",
    { what: "no pending sign-in" },
    { what: "a pending sign-in nobody started", cookies: "orbit-pending=not-a-claim" },
  ) },
  { file: "local/password/+server.js", route: "/api/auth/local/password", method: "POST", asks: guardedAsks(
    `{"password":"${PASSWORD_1}"}`,
    jsonAsk("no password", {}),
    jsonAsk("a password that is not text", { password: 1 }),
    jsonAsk("a short password and no proof of who asks", { password: SHORT_PASSWORD }),
    { ...jsonAsk("a proof that is not one", { password: PASSWORD_1 }), cookies: "orbit-step-up=not-a-proof" },
  ) },
  { file: "local/setup/+server.js", route: "/api/auth/local/setup", method: "POST", asks: doorAsks(
    `{"token":"not-a-token","password":"${PASSWORD_1}"}`,
    jsonAsk("no token", { password: PASSWORD_1 }),
    jsonAsk("no password", { token: "not-a-token" }),
    jsonAsk("a short password", { token: "not-a-token", password: SHORT_PASSWORD }),
    jsonAsk("a long password", { token: "not-a-token", password: LONG_PASSWORD }),
    jsonAsk("a token nobody was sent", { token: "not-a-token", password: PASSWORD_1 }),
  ) },
  { file: "login/+server.js", route: "/api/auth/login", method: "GET", asks: [{ what: "no provider here" }, { what: "no provider here, somewhere to return to", to: OUT, query: "?returnTo=%2Fhome" }] },
  { file: "logout/+server.js", route: "/api/auth/logout", method: "POST", asks: [
    { what: "as JSON", to: OUT, headers: AS_JSON },
    { what: "as JSON, somewhere to return to", to: OUT, query: "?returnTo=%2Fhome", headers: AS_JSON },
    { what: "as a form", to: OUT, headers: AS_FORM },
    { what: "as a form, somewhere to return to", to: OUT, query: "?returnTo=%2Flogin%3Fa%3D1", headers: AS_FORM },
    { what: "as a form, another site to return to", to: OUT, query: "?returnTo=https%3A%2F%2Felsewhere.example%2F", headers: AS_FORM },
    { what: "as a form, another site to return to, by two slashes", to: OUT, query: "?returnTo=%2F%2Felsewhere.example", headers: AS_FORM },
    { what: "as a form, another site to return to, by a backslash", to: OUT, query: "?returnTo=%2F%5Celsewhere.example", headers: AS_FORM },
    { what: "a session that is not one", to: OUT, headers: AS_JSON, cookies: "orbit-session=not-a-session" },
    { what: "another site's origin", to: OUT, headers: { ...AS_JSON, ...JSON_BODY, ...ELSEWHERE }, body: text("{}") },
    { what: "no origin", to: OUT, noOrigin: true, headers: { ...AS_JSON, ...JSON_BODY }, body: text("{}") },
    ...refusedOnly(AS_JSON),
  ] },
  { file: "methods/+server.js", route: "/api/auth/methods", method: "GET", asks: [{}] },
  { file: "methods/local/+server.js", route: "/api/auth/methods/local", method: "DELETE", asks: guardedAsks("{}") },
  { file: "methods/oidc/[identityId]/+server.js", route: "/api/auth/methods/oidc/[identityId]", method: "DELETE", asks: guardedAsks("{}") },
  { file: "session/+server.js", route: "/api/auth/session", method: "GET", asks: [{}, { what: "a session that is not one", to: OUT, cookies: "orbit-session=not-a-session" }] },
  { file: "sessions/+server.js", route: "/api/auth/sessions", method: "GET", asks: [{}] },
  { file: "sessions/revoke/+server.js", route: "/api/auth/sessions/revoke", method: "POST", asks: [{ to: OUT }, ...refusedOnly()] },
  { file: "sessions/[sessionId]/revoke/+server.js", route: "/api/auth/sessions/[sessionId]/revoke", method: "POST", asks: [{ what: "a session that is not there" }, ...refusedOnly()] },
  { file: "sign-in-notice/+server.js", route: "/api/auth/sign-in-notice", method: "GET", asks: [{}] },
  { file: "step-up/start/+server.js", route: "/api/auth/step-up/start", method: "POST", asks: guardedAsks('{"intent":"password_set"}', jsonAsk("an action that is not one", { intent: "nothing" })) },
];

export function signInProbes(row: SignInRow): Probe[] {
  const { route, method } = row;
  const path = route.replace(/\[(?:identityId|sessionId)\]/gu, NOBODY);
  const write = isWrite(method);
  return row.asks.flatMap((question) => CALLERS.filter(({ key }) => (question.to ?? SIGN_IN_CALLERS).includes(key)).map((caller): Probe => ({
    name: `${method} ${route}, ${caller.label}${question.what ? `, ${question.what}` : ""}`,
    method,
    path: `${path}${question.query ?? ""}`,
    ...(caller.key === "out" ? {} : { as: write && !question.noToken ? (`${caller.key}-write` as Probe["as"]) : (caller.key as Probe["as"]) }),
    ...(write ? { headers: { ...(question.noOrigin ? {} : OURS), ...question.headers } } : {}),
    ...(question.body ? { body: question.body } : {}),
    ...(question.cookies ? { cookies: question.cookies } : {}),
    ...(question.noOrigin ? { noOrigin: true as const } : {}),
  })));
}

/** One probe of a sequence: `body` is sent as JSON; `cookies` and the token are the names earlier answers left. */
type Step = { cookies?: string; csrf?: string; headers?: Record<string, string>; body?: unknown } & Pick<Probe, "take" | "signIn" | "given">;
const step = (server: Probe["server"]) => (name: string, method: string, path: string, { cookies, csrf, headers, body, ...rest }: Step = {}): Probe => ({
  name,
  method,
  path,
  ...(server ? { server } : {}),
  ...(isWrite(method) || headers ? { headers: { ...(isWrite(method) ? OURS : {}), ...(body === undefined ? {} : JSON_BODY), ...(csrf ? { "x-csrf-token": csrf } : {}), ...headers } } : {}),
  ...(body === undefined ? {} : { body: text(JSON.stringify(body)) }),
  ...(cookies ? { cookies } : {}),
  ...rest,
});
const here = step(undefined);

const account = (n: number): { cookies: string; csrf: string } => ({ cookies: `orbit-session=<account session ${n}>`, csrf: `<account CSRF ${n}>` });
/** The session a cookie gives, and the token its writes need. */
const lookAt = (ask: typeof here, who: string, n: number, take: Record<string, TakeFrom> = {}): Probe =>
  ask(`GET /api/auth/session, the ${who}, session ${n}`, "GET", "/api/auth/session", { cookies: `orbit-session=<${who} session ${n}>`, take: { [`<${who} CSRF ${n}>`]: "json csrfToken", ...take } });
const LOGIN = "/api/auth/local/login";
const SIGN_IN_1 = { email: ACCOUNT, password: PASSWORD_1 };
const SIGN_IN_2 = { email: ACCOUNT, password: PASSWORD_2 };
const FIREFOX = { "user-agent": "Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0" };
const FIRST = { email: "first@example.test", displayName: "First Administrator", password: PASSWORD_1 };
const CLAIMING = { cookies: "orbit-claim=<claim proof>" };
const CLAIM = "/api/auth/bootstrap/claim";
const FIRST_ACCOUNT = "/api/auth/bootstrap/local";
const SETUP = "/api/auth/local/setup";
const PASSWORD = "/api/auth/local/password";

/** The claim, with the code this server printed when it started: the instance is claimed from here on. */
export const CLAIM_SEQUENCE: Probe[] = [
  here("sign-in with a password, an account that has none", "POST", LOGIN, { given: "the account of the sign-in probes exists, with a setup link", body: SIGN_IN_1 }),
  here("claim, the right code", "POST", CLAIM, { given: "the claim code is read from the server's log", body: { claim: "<claim code>" }, take: { "<claim proof>": "cookie orbit-claim" } }),
  here("first administrator, a proof and no fields", "POST", FIRST_ACCOUNT, { ...CLAIMING, body: {} }),
  { ...here("first administrator, a proof and malformed JSON", "POST", FIRST_ACCOUNT, CLAIMING), headers: { ...OURS, ...JSON_BODY }, body: text('{"a":') },
  here("first administrator, no name", "POST", FIRST_ACCOUNT, { ...CLAIMING, body: { ...FIRST, displayName: " " } }),
  here("first administrator, no address", "POST", FIRST_ACCOUNT, { ...CLAIMING, body: { ...FIRST, email: "" } }),
  here("first administrator, a short password", "POST", FIRST_ACCOUNT, { ...CLAIMING, body: { ...FIRST, password: SHORT_PASSWORD } }),
  here("first administrator, a long password", "POST", FIRST_ACCOUNT, { ...CLAIMING, body: { ...FIRST, password: LONG_PASSWORD } }),
  here("first administrator, an address that is not one", "POST", FIRST_ACCOUNT, { ...CLAIMING, body: { ...FIRST, email: "not an address" } }),
  here("first administrator, a name that is too long", "POST", FIRST_ACCOUNT, { ...CLAIMING, body: { ...FIRST, displayName: "n".repeat(129) } }),
  here("first administrator, an address another account has", "POST", FIRST_ACCOUNT, { ...CLAIMING, body: { ...FIRST, email: ACCOUNT } }),
  here("first administrator, all of it right", "POST", FIRST_ACCOUNT, { ...CLAIMING, body: FIRST, take: { "<session of the first administrator>": "cookie orbit-session" } }),
  here("first administrator, a second time", "POST", FIRST_ACCOUNT, { ...CLAIMING, body: { ...FIRST, email: "second@example.test" } }),
  here("claim, the right code, once claimed", "POST", CLAIM, { body: { claim: "<claim code>" } }),
  here("GET /api/auth/availability, once claimed", "GET", "/api/auth/availability"),
  here("GET /api/auth/session, the first administrator", "GET", "/api/auth/session", { cookies: "orbit-session=<session of the first administrator>", take: { "<first administrator id>": "json user.id" } }),
];

/** The account made for these probes signs in with a password, from its setup link to signing out. No other probe uses it or its sessions. */
export const PASSWORD_SEQUENCE: Probe[] = [
  here("setup link, a short password", "POST", SETUP, { body: { token: "<setup token>", password: SHORT_PASSWORD } }),
  here("setup link, a good password", "POST", SETUP, { body: { token: "<setup token>", password: PASSWORD_1 }, take: { "<account session 1>": "cookie orbit-session" } }),
  here("setup link, a second time", "POST", SETUP, { body: { token: "<setup token>", password: PASSWORD_2 } }),
  lookAt(here, "account", 1),
  here("sign-in with a password, a wrong one", "POST", LOGIN, { body: { email: ACCOUNT, password: WRONG_PASSWORD } }),
  here("sign-in with a password, another site's origin", "POST", LOGIN, { headers: ELSEWHERE, body: SIGN_IN_1 }),
  here("sign-in with a password, the account disabled", "POST", LOGIN, { given: "the account is disabled", body: SIGN_IN_1 }),
  here("sign-in with a password, the right one", "POST", LOGIN, { given: "the account is not disabled", headers: FIREFOX, body: SIGN_IN_1, take: { "<account session 2>": "cookie orbit-session" } }),
  lookAt(here, "account", 2),
  here("the invited landing, read once and cleared", "GET", "/api/auth/session", { given: "the account's session has the household active", cookies: `${account(2).cookies}; orbit-invited=1` }),
  here("the list of sessions, two", "GET", "/api/auth/sessions", { ...account(2), csrf: undefined, take: { "<account session id 2>": "json sessions.0.id", "<account session id 1>": "json sessions.1.id" } }),
  here("GET /api/auth/sign-in-notice, the account", "GET", "/api/auth/sign-in-notice", { cookies: account(2).cookies }),

  /* One session of the account's own, and one that is somebody else's. */
  here("revoke a session, the owner's", "POST", "/api/auth/sessions/<session id of the owner>/revoke", account(2)),
  here("revoke a session, an id that is not one", "POST", "/api/auth/sessions/not-an-id/revoke", account(2)),
  here("revoke a session, no CSRF token", "POST", "/api/auth/sessions/<account session id 1>/revoke", { cookies: account(2).cookies }),
  here("revoke a session, the account's other one", "POST", "/api/auth/sessions/<account session id 1>/revoke", account(2)),
  here("revoke a session, a second time", "POST", "/api/auth/sessions/<account session id 1>/revoke", account(2)),
  here("a session that was revoked", "GET", "/api/auth/session", { cookies: account(1).cookies }),

  /* Changing the password asks for the one in use, and replaces the session. */
  here("change the password, not saying the one in use", "POST", PASSWORD, { ...account(2), body: { password: PASSWORD_2 } }),
  here("change the password, a wrong one in use", "POST", PASSWORD, { ...account(2), body: { password: PASSWORD_2, currentPassword: WRONG_PASSWORD } }),
  here("change the password, a short one", "POST", PASSWORD, { ...account(2), body: { password: SHORT_PASSWORD, currentPassword: PASSWORD_1 } }),
  here("change the password, a long one", "POST", PASSWORD, { ...account(2), body: { password: LONG_PASSWORD, currentPassword: PASSWORD_1 } }),
  here("change the password, a good one", "POST", PASSWORD, { ...account(2), body: { password: PASSWORD_2, currentPassword: PASSWORD_1 }, take: { "<account session 3>": "cookie orbit-session" } }),
  here("a session from before the password changed", "GET", "/api/auth/sessions", { cookies: account(2).cookies }),
  here("sign-in with a password, the one from before", "POST", LOGIN, { body: SIGN_IN_1 }),
  lookAt(here, "account", 3),

  /* The ways in, on an instance with no provider. */
  here("the ways to sign in, a password only", "GET", "/api/auth/methods", { cookies: account(3).cookies }),
  here("remove the password, a wrong one", "DELETE", "/api/auth/methods/local", { ...account(3), body: { currentPassword: WRONG_PASSWORD } }),
  here("remove the password, the only way in", "DELETE", "/api/auth/methods/local", { ...account(3), body: { currentPassword: PASSWORD_2 } }),
  here("remove a provider, one that is not there", "DELETE", `/api/auth/methods/oidc/${NOBODY}`, { ...account(3), body: { currentPassword: PASSWORD_2 } }),
  here("remove a provider, an id that is not one", "DELETE", "/api/auth/methods/oidc/not-an-id", { ...account(3), body: { currentPassword: PASSWORD_2 } }),

  /* Signing in again in the same browser ends the session it held; revoking its own clears the cookie. */
  here("sign-in with a password, a browser already signed in", "POST", LOGIN, { cookies: account(3).cookies, body: SIGN_IN_2, take: { "<account session 4>": "cookie orbit-session" } }),
  here("the session that browser held before", "GET", "/api/auth/session", { cookies: account(3).cookies }),
  lookAt(here, "account", 4),
  here("the list of sessions, one", "GET", "/api/auth/sessions", { cookies: account(4).cookies, take: { "<account session id 4>": "json sessions.0.id" } }),
  here("revoke a session, its own", "POST", "/api/auth/sessions/<account session id 4>/revoke", account(4)),

  /* Signing out, as JSON and as a form. */
  here("sign-in with a password, to sign out as JSON", "POST", LOGIN, { body: SIGN_IN_2, take: { "<account session 5>": "cookie orbit-session" } }),
  lookAt(here, "account", 5),
  here("sign-out as JSON, another site's origin", "POST", "/api/auth/logout", { ...account(5), headers: { ...AS_JSON, ...ELSEWHERE }, body: {} }),
  here("sign-out as JSON", "POST", "/api/auth/logout", { ...account(5), headers: AS_JSON }),
  here("sign-out as JSON, a second time", "POST", "/api/auth/logout", { ...account(5), headers: AS_JSON }),
  here("a session that signed out", "GET", "/api/auth/session", { cookies: account(5).cookies }),
  here("sign-in with a password, to sign out as a form", "POST", LOGIN, { body: SIGN_IN_2, take: { "<account session 6>": "cookie orbit-session" } }),
  lookAt(here, "account", 6),
  here("sign-out as a form", "POST", "/api/auth/logout?returnTo=%2Flogin", { ...account(6), headers: AS_FORM }),

  /* Every session at once. */
  here("sign-in with a password, one of two", "POST", LOGIN, { body: SIGN_IN_2, take: { "<account session 7>": "cookie orbit-session" } }),
  here("sign-in with a password, two of two", "POST", LOGIN, { body: SIGN_IN_2, take: { "<account session 8>": "cookie orbit-session" } }),
  lookAt(here, "account", 8),
  here("revoke every session, two", "POST", "/api/auth/sessions/revoke", account(8)),
  here("the other session, after every one was revoked", "GET", "/api/auth/session", { cookies: account(7).cookies }),
];

/* ---- the provider: a second server on the same database, with tests/oidc/server.mjs as its provider */

const there = step("provider");
const START = "/api/auth/login";
const CALLBACK = "/api/auth/callback";
const newcomer = (n: number): { cookies: string; csrf: string } => ({ cookies: `orbit-session=<newcomer session ${n}>`, csrf: `<newcomer CSRF ${n}>` });
const leaving = (what: string, user: string, stale?: true): Pick<Step, "take" | "signIn"> => ({ take: { [`<transaction of the ${what}>`]: "cookie orbit-oidc" }, signIn: { of: what, user, ...(stale ? { stale } : {}) } });
const returned = (what: string): string => `${CALLBACK}?code=<code of the ${what}>&state=<state of the ${what}>`;
const transaction = (what: string): string => `orbit-oidc=<transaction of the ${what}>`;
const STEP_UP = "/api/auth/step-up/start";
const LINK = "/api/auth/link/oidc/start";

export const PROVIDER_SEQUENCE: Probe[] = [
  there("provider: GET /api/auth/availability", "GET", "/api/auth/availability"),
  /* Starting a sign-in, and every return that is refused before the provider is asked. */
  there("provider: start a sign-in", "GET", `${START}?returnTo=%2Fhome`, leaving("sign-in", "newcomer")),
  there("provider: return with the provider's error", "GET", `${CALLBACK}?error=access_denied&error_description=placeholder&state=<state of the sign-in>`, { cookies: transaction("sign-in") }),
  there("provider: return with nothing", "GET", CALLBACK, { cookies: transaction("sign-in") }),
  there("provider: return with no code", "GET", `${CALLBACK}?state=<state of the sign-in>`, { cookies: transaction("sign-in") }),
  there("provider: return with no state", "GET", `${CALLBACK}?code=<code of the sign-in>`, { cookies: transaction("sign-in") }),
  there("provider: return with a wrong state", "GET", `${CALLBACK}?code=<code of the sign-in>&state=not-the-state`, { cookies: transaction("sign-in") }),
  there("provider: return with no transaction cookie", "GET", returned("sign-in")),
  there("provider: return with a transaction cookie that is not one", "GET", returned("sign-in"), { cookies: "orbit-oidc=not-a-transaction" }),
  there("provider: return with a code that is not one", "GET", `${CALLBACK}?code=not-a-code&state=<state of the sign-in>`, { cookies: transaction("sign-in") }),
  there("provider: return, a person who is new here", "GET", returned("sign-in"), { cookies: transaction("sign-in"), take: { "<newcomer session 1>": "cookie orbit-session" } }),
  there("provider: return, the same one a second time", "GET", returned("sign-in"), { cookies: transaction("sign-in") }),
  lookAt(there, "newcomer", 1, { "<newcomer id>": "json user.id" }),
  there("provider: the list of sessions", "GET", "/api/auth/sessions", { cookies: newcomer(1).cookies }),
  there("provider: the ways to sign in, a provider only", "GET", "/api/auth/methods", { cookies: newcomer(1).cookies, take: { "<newcomer identity>": "json oidc.0.id" } }),
  /* Another site to return to is dropped, and the session the browser held ends. */
  there("provider: start a sign-in, another site to return to", "GET", `${START}?returnTo=%2F%2Felsewhere.example`, leaving("second sign-in", "newcomer")),
  there("provider: return, a browser already signed in", "GET", returned("second sign-in"), { cookies: `${transaction("second sign-in")}; ${newcomer(1).cookies}`, take: { "<newcomer session 2>": "cookie orbit-session" } }),
  there("provider: the session that browser held before", "GET", "/api/auth/session", { cookies: newcomer(1).cookies }),
  lookAt(there, "newcomer", 2),
  /* The account made for the password probes has this address, and no provider yet. */
  there("provider: start a sign-in, an address another account has", "GET", START, leaving("taken address", "member")),
  there("provider: return, an address another account has", "GET", returned("taken address"), { cookies: transaction("taken address") }),

  /* A step-up: who, for what, and once. */
  there("provider: step-up, no CSRF token", "POST", STEP_UP, { cookies: newcomer(2).cookies, body: { intent: "password_set" } }),
  there("provider: step-up, no action", "POST", STEP_UP, { ...newcomer(2), body: {} }),
  there("provider: step-up, an action that is not one", "POST", STEP_UP, { ...newcomer(2), body: { intent: "nothing" } }),
  { ...there("provider: step-up, malformed JSON", "POST", STEP_UP, newcomer(2)), headers: { ...OURS, ...JSON_BODY, "x-csrf-token": newcomer(2).csrf }, body: text('{"a":') },
  there("provider: start a step-up, as JSON", "POST", STEP_UP, { ...newcomer(2), headers: AS_JSON, body: { intent: "password_set", returnTo: "/settings" }, ...leaving("step-up", "newcomer") }),
  there("provider: return from a step-up", "GET", returned("step-up"), { cookies: `${transaction("step-up")}; ${newcomer(2).cookies}`, take: { "<step-up proof>": "cookie orbit-step-up" } }),
  there("provider: start a step-up, as a form", "POST", STEP_UP, { ...newcomer(2), headers: AS_FORM, body: { intent: "password_set" }, ...leaving("stale step-up", "newcomer", true) }),
  there("provider: return from a step-up, the person was not asked again", "GET", returned("stale step-up"), { cookies: `${transaction("stale step-up")}; ${newcomer(2).cookies}` }),
  there("provider: start a step-up, for another person to answer", "POST", STEP_UP, { ...newcomer(2), headers: AS_JSON, body: { intent: "password_set" }, ...leaving("step-up of another person", "outsider") }),
  there("provider: return from a step-up, another person answered", "GET", returned("step-up of another person"), { cookies: `${transaction("step-up of another person")}; ${newcomer(2).cookies}` }),
  there("provider: a proof used for another action", "POST", LINK, { ...newcomer(2), cookies: `${newcomer(2).cookies}; orbit-step-up=<step-up proof>`, body: {} }),
  there("provider: the same proof, for its own action", "POST", PASSWORD, { ...newcomer(2), cookies: `${newcomer(2).cookies}; orbit-step-up=<step-up proof>`, body: { password: PASSWORD_1 } }),
  there("provider: start a second step-up", "POST", STEP_UP, { ...newcomer(2), headers: AS_JSON, body: { intent: "password_set" }, ...leaving("second step-up", "newcomer") }),
  there("provider: return from a second step-up", "GET", returned("second step-up"), { cookies: `${transaction("second step-up")}; ${newcomer(2).cookies}`, take: { "<second step-up proof>": "cookie orbit-step-up" } }),
  there("provider: a first password, with a proof", "POST", PASSWORD, { ...newcomer(2), cookies: `${newcomer(2).cookies}; orbit-step-up=<second step-up proof>`, body: { password: PASSWORD_1 } }),
  there("provider: the ways to sign in, both", "GET", "/api/auth/methods", { cookies: newcomer(2).cookies }),
  there("provider: remove the password", "DELETE", "/api/auth/methods/local", { ...newcomer(2), body: { currentPassword: PASSWORD_1 } }),
  there("provider: start a third step-up", "POST", STEP_UP, { ...newcomer(2), headers: AS_JSON, body: { intent: "unlink_method" }, ...leaving("third step-up", "newcomer") }),
  there("provider: return from a third step-up", "GET", returned("third step-up"), { cookies: `${transaction("third step-up")}; ${newcomer(2).cookies}`, take: { "<third step-up proof>": "cookie orbit-step-up" } }),
  there("provider: remove the provider, the only way in", "DELETE", "/api/auth/methods/oidc/<newcomer identity>", { ...newcomer(2), cookies: `${newcomer(2).cookies}; orbit-step-up=<third step-up proof>`, body: {} }),

  /* Signing out of a session the provider gave, each of the four ways. */
  there("provider: sign-out as JSON", "POST", "/api/auth/logout", { ...newcomer(2), headers: AS_JSON }),
  there("provider: start a sign-in, to sign out as a form", "GET", START, leaving("third sign-in", "newcomer")),
  there("provider: return, to sign out as a form", "GET", returned("third sign-in"), { cookies: transaction("third sign-in"), take: { "<newcomer session 3>": "cookie orbit-session" } }),
  lookAt(there, "newcomer", 3),
  there("provider: sign-out as a form", "POST", "/api/auth/logout?returnTo=%2Flogout", { ...newcomer(3), headers: AS_FORM }),
  there("provider: start a sign-in, to revoke it", "GET", START, leaving("fourth sign-in", "newcomer")),
  there("provider: return, to revoke it", "GET", returned("fourth sign-in"), { cookies: transaction("fourth sign-in"), take: { "<newcomer session 4>": "cookie orbit-session" } }),
  lookAt(there, "newcomer", 4),
  there("provider: revoke every session", "POST", "/api/auth/sessions/revoke", newcomer(4)),

  /* Linking a provider to the account that has a password. */
  there("provider: sign-in with a password", "POST", LOGIN, { body: SIGN_IN_2, take: { "<account session 9>": "cookie orbit-session" } }),
  lookAt(there, "account", 9),
  there("provider: link, not saying the password", "POST", LINK, { ...account(9), body: {} }),
  there("provider: start a link, as JSON", "POST", LINK, { ...account(9), headers: AS_JSON, body: { currentPassword: PASSWORD_2, returnTo: "/settings" }, ...leaving("link", "member") }),
  there("provider: return from a link", "GET", returned("link"), { cookies: `${transaction("link")}; ${account(9).cookies}` }),
  there("provider: the ways to sign in, the account linked", "GET", "/api/auth/methods", { cookies: account(9).cookies, take: { "<account identity>": "json oidc.0.id" } }),
  there("provider: start a link, as a form", "POST", LINK, { ...account(9), headers: AS_FORM, body: { currentPassword: PASSWORD_2 }, ...leaving("second link", "member") }),
  there("provider: return from a link, already linked", "GET", returned("second link"), { cookies: `${transaction("second link")}; ${account(9).cookies}` }),
  there("provider: start a link, for another person's to come back", "POST", LINK, { ...account(9), headers: AS_JSON, body: { currentPassword: PASSWORD_2 }, ...leaving("link of another person", "newcomer") }),
  there("provider: return from a link, another account's", "GET", returned("link of another person"), { cookies: `${transaction("link of another person")}; ${account(9).cookies}` }),
  there("provider: remove a provider, another account's", "DELETE", "/api/auth/methods/oidc/<newcomer identity>", { ...account(9), body: { currentPassword: PASSWORD_2 } }),
  there("provider: remove a provider, the account's own", "DELETE", "/api/auth/methods/oidc/<account identity>", { ...account(9), body: { currentPassword: PASSWORD_2 } }),
];

/**
 * Last of all, the lock: the account's wrong passwords are counted until the
 * answer is 429. The sixth starts a pause of one second, so the seventh would
 * have to arrive within it; `given` makes a lock that is already there last,
 * and starts none, so the count is still the server's own and no clock is
 * raced. The same seven from an address nobody has stand beside them.
 */
const TRIES = [1, 2, 3, 4, 5, 6, 7];
export const LOCKOUT_SEQUENCE: Probe[] = [
  ...TRIES.map((n) => here(`lock: a wrong password, ${n} of 7, an address nobody has`, "POST", LOGIN, { body: { email: "nobody@example.test", password: WRONG_PASSWORD } })),
  ...TRIES.map((n) => here(`lock: a wrong password, ${n} of 7, the account`, "POST", LOGIN, { ...(n === 7 ? { given: "a lock on the account, if there is one, lasts" as const } : {}), body: { email: ACCOUNT, password: WRONG_PASSWORD } })),
  here("lock: the right password, the account locked", "POST", LOGIN, { body: SIGN_IN_2 }),
  here("lock: a session from before, the account locked", "GET", "/api/auth/session", { cookies: account(9).cookies }),
  here("lock: the right password in use, the account locked", "POST", PASSWORD, { ...account(9), body: { password: PASSWORD_1, currentPassword: PASSWORD_2 } }),
];

/** What runs before the provider's server is needed, and after. */
export const SIGN_IN_SEQUENCE: Probe[] = [...CLAIM_SEQUENCE, ...PASSWORD_SEQUENCE, ...PROVIDER_SEQUENCE, ...LOCKOUT_SEQUENCE];

export const SIGN_IN_LEFT_OUT = [
  { route: "POST /api/auth/local/login, .../pending, .../resend, POST /api/auth/approve", probes: "the second factor: a sign-in that waits, its approval, its refusal, a second mail", reason: "it is on only where mail can be sent, and it sends mail; tests/integration's sign-in approval tests hold it" },
  { route: "POST /api/auth/local/login/new-password, and the change-password hold of the other sign-in routes", probes: "anything with a hold", reason: "a hold follows a refused sign-in approval, which needs the second factor; forced-reset-after-refusal-1881 and sign-in-hold-1901 hold it" },
  { route: "GET /api/auth/sign-in-notice", probes: "a notice", reason: "it tells of a refused approval, which needs the second factor" },
  { route: "GET /api/auth/login, GET /api/auth/callback", probes: "a claim through the provider, and a sign-in before the claim", reason: "one database is claimed once, and these probes claim it with a password; tests/integration/bootstrap.test.ts holds the other" },
  { route: "POST /api/auth/bootstrap/claim", probes: "no code at all (503), and the pause after six wrong codes", reason: "a server that is not claimed always holds a code, and the pause answers exactly as a wrong code does" },
  { route: "POST /api/auth/logout, POST /api/auth/sessions/revoke", probes: "as the owner, a member and an administrator, with their CSRF token", reason: "it ends a session other probes use; the account and the newcomer of these probes send them" },
  { route: "GET /api/auth/callback", probes: "an account that is disabled, a provider that does not answer", reason: "the first would disable the newcomer, whose sessions the later probes use; the second waits" },
  { route: "every route that sets a cookie", probes: "over HTTPS: the __Host- and __Secure- names, Secure, and the transaction cookie's own path", reason: "the servers here listen on plain HTTP; tests/unit and src/lib/auth hold the HTTPS form" },
  { route: "every write", probes: "over the attempts the server checks at once (429)", reason: "it depends on how busy the host is" },
];
LEFT_OUT.push(...SIGN_IN_LEFT_OUT);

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

  /* Slice 5: every method of the 23 sign-in files; then the claim, an account's password sign-in, the provider's on a second server, and the lock, last. */
  ...SIGN_IN_ROUTES.flatMap(signInProbes),
  ...SIGN_IN_SEQUENCE,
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

/**
 * The answers slice 6a changes on purpose, by the probe that shows each. The
 * recording is not taken again: the replay takes the listed difference out of
 * the new answer, which fails if it is not there, and then holds the rest to
 * the recording byte for byte.
 *
 * - `hasHousehold`: every signed-in answer of GET /api/auth/session gains this
 *   one field, so that a page can ask what the engine's `hasOnwardHousehold`
 *   answers today. True for the owner and the member (their membership), for
 *   the administrators (the instance has a household) and where a household is
 *   active; false for the account and the newcomer, who are nobody's members.
 * - `keepsLandingCookie`: the read used to clear the invited-landing cookie,
 *   so a second tab lost the welcome. Now only POST /api/auth/session/landed
 *   clears it.
 *
 * - `passwordReset` (#2172): every 200 answer of GET /api/auth/availability
 *   gains `methods.passwordReset`, the page's "forgot your password?" switch.
 *   False in all six recorded answers: no mail is set up in them. The replay
 *   takes out that one field and the 22 bytes it adds.
 *
 * - `addressLimits` (#2173): the 200 answer of GET /api/admin/health gains
 *   `health.addressLimits`, its last key, after `services`. Off, not named, none
 *   banned in the recording: ORBIT_TRUSTED_PROXIES is not set in it. The replay
 *   takes out that one field and the bytes it adds.
 *
 * GET /api/settings/mail-relay/senders changes too (it was a 405, and `Allow`
 * gains GET and HEAD), but the recording has no probe that shows it: it asked
 * that path by POST only. tests/unit/engine-http-arrival-routes-1326.test.mjs
 * holds that change, and the replay's test holds that there is no such probe.
 */
export type ChangedOnPurpose = { hasHousehold: boolean; keepsLandingCookie?: true } | { passwordReset: boolean } | { addressLimits: AddressLimits };
export type AddressLimits = { state: "off"; reason: "not_named"; banned: 0 };
export const CHANGED_ON_PURPOSE: ReadonlyMap<string, ChangedOnPurpose> = new Map<string, ChangedOnPurpose>([
  ["GET /api/auth/session, as the owner", { hasHousehold: true }],
  ["GET /api/auth/session, as a member", { hasHousehold: true }],
  ["GET /api/auth/session, as an administrator", { hasHousehold: true }],
  ["GET /api/auth/session, the first administrator", { hasHousehold: true }],
  ["the invited landing, read once and cleared", { hasHousehold: true, keepsLandingCookie: true }],
  ["GET /api/auth/session, the account, session 1", { hasHousehold: false }],
  ["GET /api/auth/session, the account, session 2", { hasHousehold: false }],
  ["GET /api/auth/session, the account, session 3", { hasHousehold: false }],
  ["GET /api/auth/session, the account, session 4", { hasHousehold: false }],
  ["GET /api/auth/session, the account, session 5", { hasHousehold: false }],
  ["GET /api/auth/session, the account, session 6", { hasHousehold: false }],
  ["GET /api/auth/session, the account, session 8", { hasHousehold: false }],
  ["GET /api/auth/session, the account, session 9", { hasHousehold: false }],
  ["GET /api/auth/session, the newcomer, session 1", { hasHousehold: false }],
  ["GET /api/auth/session, the newcomer, session 2", { hasHousehold: false }],
  ["GET /api/auth/session, the newcomer, session 3", { hasHousehold: false }],
  ["GET /api/auth/session, the newcomer, session 4", { hasHousehold: false }],
  ["lock: a session from before, the account locked", { hasHousehold: false }],
  /* #2172: every 200 availability answer gains methods.passwordReset, false in each since no mail is set up. */
  ["GET /api/auth/availability, signed out, unclaimed", { passwordReset: false }],
  ["GET /api/auth/availability, as the owner, unclaimed", { passwordReset: false }],
  ["GET /api/auth/availability, as a member, unclaimed", { passwordReset: false }],
  ["GET /api/auth/availability, as an administrator, unclaimed", { passwordReset: false }],
  ["GET /api/auth/availability, once claimed", { passwordReset: false }],
  ["provider: GET /api/auth/availability", { passwordReset: false }],
  /* #2173: the administrator's health answer gains health.addressLimits, off since no trusted proxy is named. */
  ["GET /api/admin/health, as an administrator", { addressLimits: { state: "off", reason: "not_named", banned: 0 } }],
]);
/** The line the old read sent, as recorded. */
export const LANDING_CLEARED = "orbit-invited=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax";

/** The answer without its listed change: what the recording must equal. Throws when the change is not there, so a listed answer that did not change fails. */
export function withoutTheChange(change: ChangedOnPurpose, answer: Answer): Answer {
  const headers = { ...answer.headers };
  if ("addressLimits" in change) {
    const body = JSON.parse(answer.body) as { health?: Record<string, unknown> };
    const got = body.health?.addressLimits;
    if (JSON.stringify(got) !== JSON.stringify(change.addressLimits)) throw new Error(`addressLimits is ${JSON.stringify(got)}, not ${JSON.stringify(change.addressLimits)}`);
    delete body.health?.addressLimits;
    /* The field and the comma before it, which is all the body may have grown by. */
    headers["content-length"] = String(Number(headers["content-length"]) - Buffer.byteLength(`,"addressLimits":${JSON.stringify(change.addressLimits)}`));
    return { ...answer, headers, body: JSON.stringify(body) };
  }
  if ("passwordReset" in change) {
    const body = JSON.parse(answer.body) as { methods?: Record<string, unknown> };
    const got = body.methods?.passwordReset;
    if (got !== change.passwordReset) throw new Error(`passwordReset is ${JSON.stringify(got)}, not ${change.passwordReset}`);
    delete body.methods?.passwordReset;
    /* The field and the comma before it, which is all the body may have grown by. */
    headers["content-length"] = String(Number(headers["content-length"]) - Buffer.byteLength(`,"passwordReset":${change.passwordReset}`));
    return { ...answer, headers, body: JSON.stringify(body) };
  }
  const { hasHousehold, ...rest } = JSON.parse(answer.body) as Record<string, unknown>;
  if (hasHousehold !== change.hasHousehold) throw new Error(`hasHousehold is ${JSON.stringify(hasHousehold)}, not ${change.hasHousehold}`);
  if (change.keepsLandingCookie) {
    if (headers["set-cookie"] !== undefined) throw new Error(`the read still sets a cookie: ${JSON.stringify(headers["set-cookie"])}`);
    headers["set-cookie"] = [LANDING_CLEARED];
  }
  /* The field and its comma, which is all the body may have grown by. */
  headers["content-length"] = String(Number(headers["content-length"]) - Buffer.byteLength(`"hasHousehold":${change.hasHousehold},`));
  return { ...answer, headers, body: JSON.stringify(rest) };
}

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
export type Sessions = { member: Session; admin?: Session; owner?: Session; outsider?: Session; names?: Record<string, string>; /** How the test makes a probe's `given` true. */ given?: (what: Given) => Promise<void>; /** The second server, and the certificate of the stand-in it signs people in with. */ provider?: { origin: string; certificate: string } };

type Who = "member" | "admin" | "owner" | "outsider";

/** The real value goes in where a probe holds a placeholder; one with no value yet is a mistake in the order. */
function named(value: string, names: Record<string, string>, where: string): string {
  let out = value;
  for (const [placeholder, real] of Object.entries(names)) out = out.replaceAll(placeholder, real);
  const left = [...Object.values(PLACEHOLDERS), ...SIGN_IN_PLACEHOLDERS].find((placeholder) => out.includes(placeholder));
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
  const headers = sessionHeadersFor(probe, origin, sessions);
  if (probe.cookies) headers.cookie = [headers.cookie, named(probe.cookies, sessions.names ?? {}, `probe "${probe.name}"`)].filter(Boolean).join("; ");
  if (probe.noOrigin) delete headers.origin;
  return headers;
}

function sessionHeadersFor(probe: Probe, origin: string, sessions: Sessions): Record<string, string> {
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

/* What the sign-in routes answer that is new for every run (slice 5). A value a probe took already carries its name here. */

/** 32 random bytes, or a SHA-256, in base64url: a session, a CSRF token, a state, a nonce, a challenge, a code. */
const TOKEN = /^[A-Za-z0-9_-]{43}$/u;
/** A sealed value: a compact JWE under a direct key, so its second part is empty. */
const SEALED = /^[A-Za-z0-9_-]+\.\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u;
const ID_TOKEN = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u;
const COOKIE_SHAPES: Record<string, { shape: RegExp; by: string }> = {
  "orbit-session": { shape: TOKEN, by: "<session>" },
  "orbit-oidc": { shape: SEALED, by: "<sealed>" },
  "orbit-claim": { shape: SEALED, by: "<sealed>" },
  "orbit-step-up": { shape: SEALED, by: "<sealed>" },
};
const isNamed = (value: unknown): boolean => typeof value === "string" && /^<[^<>]+>$/u.test(value);
const nameUnless = (value: unknown, shape: RegExp, by: string, where: string): string => (isNamed(value) ? (value as string) : replaced(value, shape, by, where));

/** One Set-Cookie line: the value goes by its name, all the rest stays. */
function settledCookie(line: string): string {
  const [, name, value, attributes] = /^([^=;]+)=([^;]*)(.*)$/su.exec(line) ?? [];
  if (name === undefined || value === "") return line;
  const known = COOKIE_SHAPES[name];
  if (!known) {
    if (/^(?:__Host-)?orbit-/u.test(name)) throw new Error(`an answer sets ${name} to a value nothing here checks`);
    return line;
  }
  return `${name}=${nameUnless(value, known.shape, known.by, `the value of ${name}`)}${attributes}`;
}

/** The provider's address with its random parameters named; its other parameters and their order stay. Any other address is left alone. */
function settledAddress(address: string): string {
  if (!address.startsWith("<provider>")) return address;
  const parameter = (name: string, shape: RegExp, by: string) => (match: string, before: string, value: string): string => (value ? `${before}${nameUnless(value, shape, by, `${name} in the provider's address`)}` : match);
  return address
    .replace(/([?&]state=)([^&]*)/u, parameter("state", TOKEN, "<state>"))
    .replace(/([?&]nonce=)([^&]*)/u, parameter("nonce", TOKEN, "<nonce>"))
    .replace(/([?&]code_challenge=)([^&]*)/u, parameter("code_challenge", TOKEN, "<code challenge>"))
    .replace(/([?&]id_token_hint=)([^&]*)/u, parameter("id_token_hint", ID_TOKEN, "<ID token>"));
}

const timeOrNull = (value: unknown, where: string): string | null => (value === null ? null : replaced(value, TIME, "<time>", where));

/** The same for the JSON of the sign-in routes, after the names are in. */
function settledSignIn(path: string, body: string): string {
  const route = path.split("?")[0];
  if (!route.startsWith("/api/auth/") || !body.startsWith("{")) return body;
  const value = JSON.parse(body);
  if (route === "/api/auth/session" && value.authenticated === true) {
    value.csrfToken = nameUnless(value.csrfToken, TOKEN, "<CSRF token>", "a session's csrfToken");
    value.expiresAt = replaced(value.expiresAt, TIME, "<time>", "a session's expiresAt");
    const role = RUN_ADDRESS.exec(String(value.user.email))?.[1];
    if (role !== undefined) value.user.email = `api-answers-<run id>-${role}`;
  } else if (route === "/api/auth/sessions" && Array.isArray(value.sessions)) {
    for (const one of value.sessions) {
      one.id = nameUnless(one.id, UUID, "<session id>", "a session's id");
      one.createdAt = replaced(one.createdAt, TIME, "<time>", "a session's createdAt");
      one.lastSeenAt = replaced(one.lastSeenAt, TIME, "<time>", "a session's lastSeenAt");
    }
  } else if (route === "/api/auth/methods" && value.oidc) {
    value.local.changedAt = timeOrNull(value.local.changedAt, "a password's changedAt");
    for (const one of value.oidc) {
      one.id = nameUnless(one.id, UUID, "<identity id>", "an identity's id");
      one.linkedAt = timeOrNull(one.linkedAt, "an identity's linkedAt");
      one.lastLoginAt = timeOrNull(one.lastLoginAt, "an identity's lastLoginAt");
    }
  } else if (typeof value.location === "string") value.location = settledAddress(value.location);
  else if (typeof value.redirectTo === "string") value.redirectTo = settledAddress(value.redirectTo);
  else return body;
  return JSON.stringify(value);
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
    const swap = (one: string): string => {
      const swapped = unnamed(one.replaceAll(origin, "<origin>").replaceAll(encodeURIComponent(origin), "<origin, encoded>"), names);
      return name === "set-cookie" ? settledCookie(swapped) : name === "location" ? settledAddress(swapped) : swapped;
    };
    headers[name] = typeof value === "string" ? swap(value) : value.map(swap);
  }
  const body = isPage ? pageText(raw.body) : settledSignIn(probe.path, unnamed(settledJson(probe.path, raw.body).replaceAll(encodeURIComponent(origin), "<origin, encoded>"), names));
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

const at = (body: string, path: string): unknown => path.split(".").reduce<unknown>((value, key) => (typeof value === "object" && value !== null ? (value as Record<string, unknown>)[key] : undefined), JSON.parse(body));

/** The value a `take` names, as the answer holds it: one of the shapes above, or nothing is kept. */
function taken(raw: Raw, from: TakeFrom): string {
  const cookie = /^cookie (.+)$/u.exec(from)?.[1];
  const value = cookie === undefined
    ? at(raw.body, from.slice("json ".length))
    : (raw.headers["set-cookie"] ?? []).map((line) => /^([^=;]+)=([^;]+)/u.exec(line)).find((line) => line?.[1] === cookie)?.[2];
  const shape = cookie === undefined ? null : COOKIE_SHAPES[cookie]?.shape;
  if (typeof value !== "string" || !(shape ? shape.test(value) : UUID.test(value) || TOKEN.test(value))) throw new Error(`nothing to take from "${from}": ${raw.status} ${raw.body.slice(0, 200)}`);
  return value;
}

/** Follows the provider's address in an answer, as the person named, and reads the code and state it sends back. Nothing leaves this host. */
async function signedInAt(raw: Raw, signIn: NonNullable<Probe["signIn"]>, sessions: Sessions): Promise<{ code: string; state: string }> {
  const provider = sessions.names?.["<provider>"];
  if (!provider || !sessions.provider) throw new Error("no stand-in provider is running");
  const address = String(raw.headers.location ?? at(raw.body, "location"));
  if (!address.startsWith(`${provider}/authorize?`)) throw new Error(`the answer does not lead to the provider: ${raw.status} ${address.slice(0, 200)}`);
  const { certificate } = sessions.provider;
  const back = await new Promise<string>((resolve, reject) => {
    https.get(`${address}&user=${signIn.user}${signIn.stale ? "&stale=1" : ""}`, { ca: certificate, agent: false }, (response) => {
      response.resume();
      resolve(String(response.headers.location));
    }).on("error", reject);
  });
  const returned = new URL(back).searchParams;
  const [code, state] = [returned.get("code"), returned.get("state")];
  replaced(code, TOKEN, "<code>", "the provider's code");
  replaced(state, TOKEN, "<state>", "the state");
  return { code: String(code), state: String(state) };
}

/**
 * Sends one probe. One that sent a body also asks for /api/health on the same
 * connection, which only answers there if the server read the body away.
 */
export async function ask(mainOrigin: string, probe: Probe, sessions: Sessions): Promise<Answer> {
  const origin = probe.server === "provider" ? sessions.provider?.origin : mainOrigin;
  if (!origin) throw new Error(`probe "${probe.name}" needs the second server, which is not running`);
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
    for (const [name, from] of Object.entries(probe.take ?? {})) names[name] = taken(raw, from);
    if (probe.signIn) {
      const { code, state } = await signedInAt(raw, probe.signIn, sessions);
      names[`<code of the ${probe.signIn.of}>`] = code;
      names[`<state of the ${probe.signIn.of}>`] = state;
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
