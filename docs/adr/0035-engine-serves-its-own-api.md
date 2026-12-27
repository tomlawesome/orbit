# ADR-0035: The engine serves its own API; the web app is a client of it, sign-in included

**Status:** Accepted
**Date:** 2026-10-08
**Relates to:** [ADR-0018](0018-engine-library-and-adapter-node-packaging.md)
(whose one-process, one-origin position this keeps and whose folder table it
changes); [ADR-0034](0034-engine-owns-every-rule.md) (whose seam this
completes); issue #1326

## Context

ADR-0034 moved every rule into the engine, but the engine's front door is
still in the front end's package: the API's 78 handlers live under
`web/src/routes/api/**` (now `src/server/http/routes/**`), written against
SvelteKit's request event, with their middleware (`web/src/lib/server/`)
beside them. And the web shell learns who is
signed in by calling engine code directly — `hooks.server.js` resolves the
session cookie into `locals.session`, and the approve and invite pages import
the engine — rather than asking the API as any other client would.

So the engine cannot be used without the web package, and the seam that
ADR-0034 enforces at the rules has a hole at the transport. The owner's
position (2026-10-08): sign-ins work via the API, and the handlers move into
the engine's folder properly.

## Decision

The standard pattern: **the engine exposes its HTTP API as a request handler;
the web shell mounts it and is otherwise a client.**

1. **The engine owns its API.** `src/server/http/` holds a framework-neutral
   router (web-standard `Request` in, `Response` out; cookies read from the
   header) with the handlers under the same paths they have today, and the
   middleware that was `web/src/lib/server/` — session, CSRF, maintenance,
   body limit, error mapping. Handler tests move with them.
2. **The shell mounts it in-process.** `web/src/hooks.server.js` hands every
   `/api/*` request to the engine's handler. One process and one origin are
   unchanged, so the `__Host-` cookies and the same-origin write check hold
   exactly as ADR-0018 requires. This is the one import of `orbit/*` that
   `web/` keeps.
3. **Sign-in is read over the API.** Hooks and page loads learn the session
   by calling `/api/auth/session` through `event.fetch` — the same process,
   the cookie forwarded — and keep the answer in `locals`. The approve and
   invite pages call their API routes the same way.
4. **The seam is enforced.** ADR-0034's lint rule tightens to: nothing under
   `web/` imports `orbit/*` except the mount.
5. **Sequence.** After #1325's rule moves, which change what the handlers
   do; moving and changing at once doubles the review. Its own batch,
   `Cut: risk`.

## Consequences

- A second client — a CLI, a native app, or the web app moved to its own
  repository — needs the engine's handler and nothing from `web/`.
- The session lookup becomes an in-process self-request per page load:
  microseconds, and no network hop, since the handler is called directly.
- Handlers lose SvelteKit's `event` conveniences (`cookies`, `locals`,
  `json()`); a small web-standard shim replaces them once, in the router.
- ADR-0018's folder table is out of date: `src/routes/api/**` and
  `src/lib/server/` leave `web/` for `src/server/http/`.

## Alternatives rejected

- **Thin `+server.js` files delegating to engine modules.** Keeps 78 stubs
  and SvelteKit's request shape as the API's contract; the engine still
  cannot serve itself.
- **A separate API process behind a proxy.** Breaks the one-origin
  guarantees ADR-0018 rests on, for no gain while both halves ship in one
  image. Open to revisit if they ever ship separately.
- **Leave sign-in as direct calls.** The shell would stay a privileged
  client; the hole in the seam is exactly the part a second client needs.

## Amendment

*Amended 2026-12-23 (#1326): the six calls left open when this was accepted.*

**A. The mount.** The engine's front door is one module,
`src/server/http/mount.ts`. It exports `handle`, `start`, `stop`, `holdBody`,
`drainUnread` and `log`, and nothing else. `web/src/hooks.server.js` is the
only file under `web/` that may import it, and it imports nothing else from
the engine. The page gates have no function of their own: key state,
maintenance, the session and household membership are read over the API.
Types may cross from one types-only file, `src/lib/contract.ts`. An ESLint
rule and a text-scanning unit test hold both limits; the scan exists because
ESLint cannot see types written in JSDoc.

`holdBody` takes the same context `handle` does, optionally: with a fixture
interceptor in it, the upload ceiling applies and the database is not read.

**B. The session read has no side effects.** `GET /api/auth/session` never
sets a cookie. While the "you just joined" marker is present it reports
`justJoined`; the arrival clears the marker with
`POST /api/auth/session/landed` once it has started the welcome. If that call
fails the welcome can play again until the marker expires after two minutes;
it can no longer be lost. The answer also carries `hasHousehold` for a session
with no active household (null when the lookup failed, so no page takes a fault
for "no household"), so the front door decides from one read.

**C. Invitation and approval pages.** Three routes, each taking its token in
the body: `POST /api/invitations/begin` (signed out; looks the invitation up
and, when it is open, remembers it in the one-hour cookie),
`POST /api/invitations/redeem` (an ordinary write: maintenance, session, CSRF
token; clears the remembered invitation and sets the marker on joining), and
`POST /api/auth/approve/view` (signed out; reads the pending sign-in and
writes nothing). Each answers 200 with the outcome as data; an error status
means the call could not be heard. The invitation page still redeems when a
signed-in reader opens the link: its server load is the one place a page view
becomes an API write. That is kept as designed in #481.

**D. Fixtures.** The engine ships no fixture data. Under the test harness the
shell passes the mount an interceptor; the engine asks it after matching the
route and before the key gate, and runs the real handler when it has no
answer. The fixture table stays in `web/`.

**E. Language.** The handlers become TypeScript in the commit that moves them,
types only. They keep their shape, a function of one event holding `request`,
`url`, `params`, `cookies`, `route.id` and `getClientAddress`.

**F. The router.** A static table of the same route ids Kit used, each with a
handler module loaded on first use; no dependency. For every matched request,
in order: trailing-slash redirect (308), archive stall watchdog, body limit
(413), method (405 with `Allow`; HEAD runs GET and sends no body; OPTIONS is a
405), the handler, a drain of any unread body, then the cookies. SvelteKit's
page-data suffix (`/__data.json`, `.html__data.json`) is taken off the raw path
before matching; on a route it gets an empty 404 after the body limit, whatever
the method, and the handler does not run. Accepted difference: SvelteKit's
`x-sveltekit-version` header is missing from that 404. A path with
no route is not the engine's: `handle` returns nothing and the shell answers
its 404 as before. Every answer stays as Kit gave it: the 308 sends a relative
`location` and `x-sveltekit-normalize`, a body over the limit with no declared
length has its connection dropped rather than a 413, and cookies behave and are
written as Kit's were, a value of plain cookie characters left unencoded. Bodies are
never buffered. The shell calls the API in process with `event.fetch`, in the
hook and in page loads; the reader's address and cookies travel with the call
and no request leaves the process. Two public reads serve the gates:
`GET /api/instance/state` (key, maintenance, document reading) and
`GET /api/maintenance` (the public timeline or the locked-key notice); both
answer while the key is unusable, with sign-out the only other route that
does.

**What the mount relies on the shell for.** While the engine is mounted in
SvelteKit it inherits Kit's cross-site form check, its 304 for a matching
ETag and the start-up shim's headers. A caller that serves the engine on its
own must supply these.

**Sequence.** Slice 6 is two steps: first the API additions above, with their
own tests, then the shell's switch to them. Slice 7 removes the old route
folder and keeps the fall-through for unknown paths.
