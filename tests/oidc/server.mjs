import { createHash, generateKeyPairSync, randomBytes, sign, timingSafeEqual, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:https";

const issuer = process.env.TEST_OIDC_ISSUER ?? "https://orbit-oidc:4443/";
const clientId = "orbit-browser-tests";
const clientSecret = "orbit-browser-tests-only-secret";
const [keyPath, certificatePath] = process.argv.slice(2);
if (!keyPath || !certificatePath) throw new Error("Expected TLS key and certificate paths");

const signing = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = signing.publicKey.export({ format: "jwk" });
jwk.kid = "orbit-browser-test-key";
jwk.use = "sig";
jwk.alg = "RS256";

const fixedUsers = new Map([
  ["administrator", { sub: "oidc-test-administrator", email: "administrator@example.test", name: "Orbit Administrator" }],
  ["member", { sub: "oidc-test-member", email: "member@example.test", name: "Orbit Member" }],
  ["outsider", { sub: "oidc-test-outsider", email: "outsider@example.test", name: "Orbit Outsider" }],
  /*
   * THE ARRIVAL'S OWN READER (#410, §15). The three identities above all end up
   * owning or joining something during an acceptance run — the administrator
   * creates proving grounds, the member owns a household, the outsider is
   * approved into one — and the arrival journeys need a reader who belongs to
   * NOTHING, which is the whole precondition of the surface they exercise. A
   * fourth identity that no other spec signs in as is the only way to have one
   * on a database that is not reset between specs.
   */
  ["newcomer", { sub: "oidc-test-newcomer", email: "newcomer@example.test", name: "Orbit Newcomer" }],
  /*
   * THE FIRST-RUN DOOR'S OWN READER (#840). The arrival journeys above all
   * cover a reader who signs in AT `/` -- this identity is signed in nowhere
   * but a `returnTo=/home` login, the road a first user actually walks when
   * every "start your own system" pointer on /home used to send them to the
   * item form instead of the arrival. A fifth identity, for the same reason
   * "newcomer" needed a fourth: the database is not reset between specs, so a
   * reader who belongs to nothing has to be one nothing else has touched.
   */
  ["doorstep", { sub: "oidc-test-doorstep", email: "doorstep@example.test", name: "Orbit Doorstep" }],
]);

/*
 * PER-WORKER IDENTITY SETS (#1080). The suite runs Playwright workers in
 * parallel, one administrator per worker (owner ruling, 2026-09-21), and the
 * same reasoning that gave "newcomer" and "doorstep" identities of their own
 * extends to every role: two workers sharing any identity share its sky, its
 * mailbox and its sessions. So each worker slot k gets a full set — signed in
 * by tests/e2e/support/worker-identity.ts, keyed on TEST_PARALLEL_INDEX, and
 * promoted to administrator through the real administration API (never here;
 * this provider only says who somebody is).
 *
 * WORKER_IDENTITY_SETS in tests/e2e/support/worker-identity.ts must match
 * the count below: it refuses a parallel index this map has no set for.
 *
 * Two constraints shape the names:
 *  - No name may be a substring of another (legacy names included):
 *    getByRole's `name` option matches substrings by default, and the
 *    chooser page below lists everything at once.
 *  - The administrators are listed FIRST. That order dates from when
 *    v19-keyboard.spec.ts reached its identity by pressing Tab under tabTo's
 *    60-press cap. The spec now runs on the rig
 *    (web/tests/rig/v19-keyboard.spec.js), which does not sign in through this
 *    provider, and worker-identity.ts clicks the identity's link by name, so
 *    no spec depends on the order any more; it is kept as it was.
 */
const WORKER_IDENTITY_SETS = 8;
const workerIdentity = (slot, role, title) => [
  `w${slot}-${role}`,
  { sub: `oidc-test-w${slot}-${role}`, email: `w${slot}-${role}@example.test`, name: `Orbit W${slot} ${title}` },
];
const slots = Array.from({ length: WORKER_IDENTITY_SETS }, (_, slot) => slot);
/*
 * SECOND-FACTOR READERS, ONE PER REPEAT (#2075). ADR-0027 §8 allows five
 * approval mails per reader per hour, and tests/e2e/second-factor.spec.ts
 * sends three per run, so a second repeat in one stack on the same reader hits
 * the limit. Each repeat (Playwright's repeatEachIndex) signs in as its own
 * reader instead, up to this many repeats -- the issue's `--repeat-each=5`.
 * Single-digit, so no name here is a substring of another.
 * SECOND_FACTOR_REPEATS in tests/e2e/support/worker-identity.ts must match.
 */
const SECOND_FACTOR_REPEATS = 5;
const repeats = Array.from({ length: SECOND_FACTOR_REPEATS }, (_, repeat) => repeat);
const users = new Map([
  ...slots.map((slot) => workerIdentity(slot, "administrator", "Administrator")),
  ...fixedUsers,
  ...slots.flatMap((slot) => [
    workerIdentity(slot, "member", "Member"),
    workerIdentity(slot, "outsider", "Outsider"),
    workerIdentity(slot, "newcomer", "Newcomer"),
    workerIdentity(slot, "doorstep", "Doorstep"),
    ...repeats.map((repeat) => workerIdentity(slot, `second-factor-${repeat}`, `Second-factor ${repeat}`)),
  ]),
]);
const codes = new Map();

/*
 * RP-INITIATED LOGOUT (OpenID Connect RP-Initiated Logout 1.0, #1316). A
 * provider like Authentik refuses an end-session request that names no ID
 * token and sends nobody back to an address it was not given a token for, so
 * this one does the same: 400 without an `id_token_hint` it signed itself
 * (an expired one is fine, as the specification asks), 400 for a return
 * address that is not a `/logout` page, otherwise 302 to the address given.
 * Every request is recorded, verdict included, and the list is served at
 * /test/end-sessions so a spec can see what the browser was actually sent
 * with, without a back door into Orbit.
 */
const endSessions = [];

function inspectIdTokenHint(hint) {
  const parts = (hint ?? "").split(".");
  if (parts.length !== 3) return { valid: false, sub: null };
  const valid = verify("RSA-SHA256", Buffer.from(`${parts[0]}.${parts[1]}`), signing.publicKey, Buffer.from(parts[2], "base64url"));
  if (!valid) return { valid: false, sub: null };
  try {
    const claims = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    return { valid: claims.iss === issuer, sub: typeof claims.sub === "string" ? claims.sub : null };
  } catch {
    return { valid: false, sub: null };
  }
}

function base64url(value) {
  return Buffer.from(value).toString("base64url");
}

function query(request) {
  return new URL(request.url, issuer).searchParams;
}

function responseJson(response, status, value) {
  response.writeHead(status, { "Cache-Control": "no-store", "Content-Type": "application/json" });
  response.end(JSON.stringify(value));
}

function html(response, value) {
  response.writeHead(200, { "Cache-Control": "no-store", "Content-Type": "text/html; charset=utf-8" });
  response.end(`<!doctype html><html><body><main><h1>Orbit test identity</h1><p>Select the disposable identity used for this browser test.</p>${value}</main></body></html>`);
}

function redirect(response, location) {
  response.writeHead(302, { Location: location, "Cache-Control": "no-store" });
  response.end();
}

function signIdToken({ user, nonce, authTime }) {
  const now = Math.floor(Date.now() / 1000);
  const header = base64url(JSON.stringify({ alg: "RS256", kid: jwk.kid, typ: "JWT" }));
  const payload = base64url(JSON.stringify({
    iss: issuer,
    sub: user.sub,
    aud: clientId,
    exp: now + 300,
    iat: now,
    /* Always emitted, as a provider that supports `max_age` must (ADR-0023 §5).
       This provider authenticates the person at the moment they pick an
       identity, so `auth_time` is that moment — which is what makes `max_age=0`
       honest here rather than merely accepted. */
    auth_time: authTime ?? now,
    nonce,
    email: user.email,
    email_verified: true,
    name: user.name,
  }));
  const signature = sign("RSA-SHA256", Buffer.from(`${header}.${payload}`), signing.privateKey).toString("base64url");
  return `${header}.${payload}.${signature}`;
}

function parseBody(request) {
  return new Promise((resolve, reject) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => { body += chunk; if (body.length > 10_000) request.destroy(); });
    request.on("end", () => resolve(new URLSearchParams(body)));
    request.on("error", reject);
  });
}

function clientAuthenticated(request) {
  const header = request.headers.authorization;
  if (!header?.startsWith("Basic ")) return false;
  const supplied = Buffer.from(header.slice(6), "base64").toString("utf8");
  const expected = `${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`;
  return supplied.length === expected.length && timingSafeEqual(Buffer.from(supplied), Buffer.from(expected));
}

const server = createServer({ key: readFileSync(keyPath), cert: readFileSync(certificatePath) }, async (request, response) => {
  const url = new URL(request.url, issuer);
  if (request.method === "GET" && url.pathname === "/.well-known/openid-configuration") {
    return responseJson(response, 200, {
      issuer,
      authorization_endpoint: `${issuer}authorize`,
      token_endpoint: `${issuer}token`,
      jwks_uri: `${issuer}jwks`,
      end_session_endpoint: `${issuer}end-session`,
      code_challenge_methods_supported: ["S256"],
      id_token_signing_alg_values_supported: ["RS256"],
    });
  }
  if (request.method === "GET" && url.pathname === "/end-session") {
    const parameters = query(request);
    const hint = inspectIdTokenHint(parameters.get("id_token_hint"));
    const returnTo = parameters.get("post_logout_redirect_uri");
    endSessions.push({
      clientId: parameters.get("client_id"),
      hintPresent: Boolean(parameters.get("id_token_hint")),
      hintValid: hint.valid,
      sub: hint.sub,
      postLogoutRedirectUri: returnTo,
    });
    if (!hint.valid) return responseJson(response, 400, { error: "invalid_request", error_description: "id_token_hint is required" });
    if (parameters.get("client_id") !== clientId) return responseJson(response, 400, { error: "invalid_request" });
    let target = null;
    try {
      target = returnTo ? new URL(returnTo) : null;
    } catch {
      target = null;
    }
    if (!target || target.pathname !== "/logout") return responseJson(response, 400, { error: "invalid_request", error_description: "post_logout_redirect_uri is not registered" });
    return redirect(response, target.href);
  }
  if (request.method === "GET" && url.pathname === "/test/end-sessions") {
    response.writeHead(200, { "Cache-Control": "no-store", "Content-Type": "text/html; charset=utf-8" });
    return response.end(`<!doctype html><html><body><pre id="records">${JSON.stringify(endSessions).replaceAll("<", "\\u003c")}</pre></body></html>`);
  }
  if (request.method === "GET" && url.pathname === "/jwks") return responseJson(response, 200, { keys: [jwk] });
  if (request.method === "GET" && url.pathname === "/authorize") {
    /* `max_age` needs no branch to be honoured: this provider keeps no session
       of its own, so every authorize request makes the person pick an identity
       again, and `auth_time` below is that moment. `max_age=0` therefore means
       what it says here. */
    const parameters = query(request);
    const redirectUri = parameters.get("redirect_uri");
    if (parameters.get("client_id") !== clientId || parameters.get("response_type") !== "code" || !redirectUri || !parameters.get("state") || !parameters.get("nonce") || !parameters.get("code_challenge")) {
      return responseJson(response, 400, { error: "invalid_request" });
    }
    const selectedUser = parameters.get("user");
    if (!selectedUser) {
      const controls = [...users.entries()].map(([id, user]) => {
        const next = new URL(url);
        next.searchParams.set("user", id);
        return `<p><a href="${next.pathname}${next.search}">${user.name}</a></p>`;
      }).join("");
      return html(response, controls);
    }
    const user = users.get(selectedUser);
    if (!user) return responseJson(response, 400, { error: "invalid_user" });
    /* `stale=1` is the switch a step-up test flips: the identity picker's own
       links carry every parameter the authorize request arrived with, so a
       spec that navigates to `.../authorize?...&stale=1` gets an ID token whose
       `auth_time` is a quarter of an hour old — a provider that answered a
       `max_age=0` request without actually re-authenticating anybody. Orbit
       must refuse it with `step_up_failed`. */
    const now = Math.floor(Date.now() / 1000);
    const authTime = parameters.get("stale") === "1" ? now - 900 : now;
    const code = randomBytes(32).toString("base64url");
    codes.set(code, {
      user,
      nonce: parameters.get("nonce"),
      redirectUri,
      challenge: parameters.get("code_challenge"),
      authTime,
    });
    const callback = new URL(redirectUri);
    callback.searchParams.set("code", code);
    callback.searchParams.set("state", parameters.get("state"));
    return redirect(response, callback);
  }
  if (request.method === "POST" && url.pathname === "/token") {
    if (!clientAuthenticated(request)) return responseJson(response, 401, { error: "invalid_client" });
    const body = await parseBody(request);
    const entry = codes.get(body.get("code"));
    if (!entry || body.get("grant_type") !== "authorization_code" || body.get("redirect_uri") !== entry.redirectUri) return responseJson(response, 400, { error: "invalid_grant" });
    const expectedChallenge = createHash("sha256").update(body.get("code_verifier") ?? "", "utf8").digest("base64url");
    if (expectedChallenge !== entry.challenge) return responseJson(response, 400, { error: "invalid_grant" });
    codes.delete(body.get("code"));
    return responseJson(response, 200, { token_type: "Bearer", expires_in: 300, id_token: signIdToken(entry) });
  }
  return responseJson(response, 404, { error: "not_found" });
});

/* The browser tests run this in a container of its own and keep the defaults; an integration test runs it on a free loopback port. */
server.listen(Number(process.env.TEST_OIDC_PORT ?? 4443), process.env.TEST_OIDC_HOST ?? "0.0.0.0", () => console.log(`Orbit disposable OIDC provider listening on ${issuer}`));
