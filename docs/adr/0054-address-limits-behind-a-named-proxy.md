# ADR-0054: Password attempts are limited by network address, behind a named proxy

**Status:** Proposed (for owner ratification)
**Date:** 2026-12-24
**Relates to:** #2173 (address limits and trusted proxy setting), #1194, #1675
(parity list), #2172 (reset by email);
[ADR-0022](0022-bootstrap-claim-and-lost-administrator-recovery.md),
[ADR-0023](0023-registration-linking-and-recent-authentication.md),
[ADR-0027](0027-email-second-factor.md)
**Reverses:** "Per-IP rate limiting" under "Alternatives rejected" in ADR-0023,
and "trusts no `X-Forwarded-*`" in ADR-0022, both for named proxies only.

## Context

Orbit limits wrong passwords per account (5 free, then a growing wait) and
caps password work at 2 at a time with 16 waiting. Nothing limits one visitor
trying many accounts, or filling the queue. ADR-0023 turned address limits
down for one reason: Orbit had no way to know which proxy to believe, and a
limit keyed on the proxy's own address refuses everybody at once.

Facts from the code and documents, as they stood before this decision:

- `APP_URL` must be HTTPS and Orbit itself serves plain HTTP, so every real
  install sits behind a reverse proxy (`docs/installing.md`). Comments saying
  Orbit "ships fronted by nothing" are out of date. A direct install exists
  only on loopback, for development.
- No code read a forwarded header. The address came from SvelteKit's
  `event.getClientAddress()` (the socket's peer), passed through
  `web/src/hooks.server.js` and `src/server/http/router.ts` to
  `ApiEvent.getClientAddress()`. Its reader is the sign-in approval,
  which therefore showed the proxy's address.
- Settings reach the process through `.env-orbit` (`env_file` in compose), and
  `src/lib/config-contract.ts` refuses any key not in `ALLOWED_KEYS`.

The owner ruled: build this in v0.3.15, to Gauntlet's numbers, in Orbit's own
code; no long-lived browser token of any kind.

## Standard pattern

- **Address from a forwarded header: the "rightmost address that is not a
  trusted proxy" rule**, as MDN's `X-Forwarded-For` page describes for
  security uses: treat all such headers as one list, search from the right,
  skip trusted proxies, take the first other address; never use the leftmost.
  It is what nginx does with `set_real_ip_from` and `real_ip_recursive on`
  ("the last non-trusted address"), Express with a `trust proxy` subnet list
  ("checked from right to left until the first non-trusted address") and Caddy
  with `trusted_proxies_strict`. All three share its one limit, stated in §2:
  whatever is on the list is believed, so the list must hold proxies only.
  nginx's words are "trusted addresses that are known to send correct
  replacement addresses". (Documentation read 2026-12-25.)
- **Limits: a sliding log of failures per address, with a short brake and a
  long ban**, kept in a bounded in-memory table. Numbers from Gauntlet
  **v0.4.12** (`docs/design.md`, limits table and "address ban"), as #1194
  ruled. NIST SP 800-63B-4 §3.2.2 names address signals as an added technique
  beside per-account limits; this is that.

## Decision

### 1. The setting

`ORBIT_TRUSTED_PROXIES`: a comma-separated list of IPv4 or IPv6 addresses or
CIDR ranges, for example `192.0.2.10` (one proxy) or the range of the Docker
network the proxy container is on, whose own address may change. No
host names and no keywords such as "private". At most 32 entries. Unset or
empty means no proxy is trusted: no forwarded header is read, as today, and
the address limits are off.

**A range may be no wider than /16 for IPv4 and /64 for IPv6.** A range as
wide as a whole private block (the whole of the 10 block, or the IPv6
unique-local block) and `0.0.0.0/0` are refused. A /16 is the size of a default Docker
network; anything wider is almost surely a network with visitors' devices on
it, and every address on the list is believed (§2). An IPv6 range that holds
IPv4-mapped addresses is a range of IPv4 addresses too, so the IPv4 width
applies to that part. The width rule stops the
gross mistake only. The documentation carries the real rule: **name the
proxy, or the container network that holds only the proxy and Orbit; never
name a network that people's devices are on.**

Strictness: an empty entry (`a,,b`, a trailing comma) or
an address with a zone makes the whole setting invalid, because a list read
in part would be trusted in part. A range written with host bits set
(`198.51.100.1/16`, as `ip addr` prints it) is taken as its whole range.

A value that does not parse is treated as unset and reported; it never stops
Orbit starting.

How it travels:

- `.env-orbit`, read through `env_file`. No compose change.
- `src/lib/config-contract.ts`: added to `ALLOWED_KEYS` and the field schema;
  when the value is present but invalid, `evaluateReadiness` adds one
  `warning` line and **leaves `ok` true**: "warning ORBIT_TRUSTED_PROXIES is
  not a list Orbit can read; no proxy is trusted and the address limits are
  off". The value itself is never printed. This is the form the small
  `ORBIT_MEMORY_LIMIT` warning already uses, not the `session-ttl` form.
  The reason: a `missing` line clears `ok`, and `install-orchestrator.ts`
  refuses an install or re-run on that (each `if (!readiness.ok)`). That is right
  for `session-ttl` and `memory-limit`, where a bad value stops Orbit or
  compose from starting. Here a bad value starts safely with the feature off,
  so stopping an update, which may carry security fixes, over a mistyped
  optional setting would do more harm than the mistake. The file's own rules
  still come first, for this key as for every other: a value in quotes, with a
  trailing space, a `$` or a comment on the same line is a syntax error and
  stops an install or update, so the example says how to write it.
  `trusted-proxies` is
  therefore not a `missing` field and is not in `CONFIGURATION_FIELDS`
  (`src/lib/guided-configuration.ts`).
- `src/lib/startup-config.ts`: an invalid value is a `configuration_optional`
  issue, logged at start by the check that logs every such issue (which needs
  a usable document key), and always in the administrator's operations answer.
- The administrator's screen says so too (§7): Off, with "the setting has a
  value Orbit cannot read".
- `.env-orbit.example` only: present, commented, empty. It is **not** added
  to `MINIMAL_ENVIRONMENT_SECTIONS`: the minimal file written by `--init`
  stays byte for byte as it is, by the standing rule that reference-only
  settings live in the example alone (`SESSION_TTL_SECONDS` is the same). The
  setting is found through the documentation the Off state links to.
- Update path: the key is absent on existing installs and absence changes
  nothing; preflight accepts the key because it is allowed. No schema version
  bump unless the migration tests show the example parity needs one.
- Installer: asks nothing new. The right value is hard to know up front and a
  wrong guess is worse than none; new installs start with the limits off and
  the documentation says how to turn them on.
- `ADDRESS_HEADER` and `XFF_DEPTH` (the adapter's own settings) stay refused.

Matching uses Node's `net.BlockList`; no new dependency.

### 2. Working out the client address

One new module, `src/server/http/client-address.ts`, one pure function:
`resolveClientAddress(peer, forwardedHeader, trusted)`. It is called in
`router.ts` where `getClientAddress` is built, so every reader gets the same
answer. `peer` is the socket address; `forwardedHeader` is
`request.headers.get("x-forwarded-for")`, which joins repeated headers.

1. Normalise `peer`: strip an IPv6 zone, unwrap `::ffff:a.b.c.d`. A peer that
   is not an address (an empty string, say) is **unknown**: the function
   returns `null`, never the text it was given.
2. No proxy trusted, or `peer` not in the list: the client is `peer`. The
   header is ignored whatever it says.
3. `peer` is in the list: walk the header's entries **from the right**,
   trimming each. Skip each entry that is in the list. The first entry that
   is not is the client.
4. An entry may carry a port, which some proxies add: `203.0.113.9:4711`,
   `[2001:db8::1]:4711` and `[2001:db8::1]` are read as the address alone.
   IPv6 with a port and no brackets cannot be told from a longer address, so
   it is read as one; the documentation says to have the proxy send IPv6 in
   brackets or without a port.
5. **At most 32 named proxies are skipped**, the same number the list may hold.
   After them the next entry is the client only if it is the header's first;
   with more to its left, the client is unknown. The walk scans back from the end of the
   header, so its cost depends on the entries walked and not on the header's
   length.
6. If the header is missing or empty, an entry met on the way is not an
   address, or every entry walked is trusted: the client is **unknown**.

Only `X-Forwarded-For` is read.

**What this guarantees, and what it does not.** A request whose peer is not
on the list can never make Orbit believe a forwarded address. That is the
whole guarantee. Everything on the list is believed, both as a peer and as an
entry to skip. So a device that sits inside a named range is believed too:
behind the proxy it can put a forged entry on the left and have its own
address skipped as "a proxy", and connecting straight to Orbit it can send
any header it likes. No header rule can tell such a device from a proxy; a
hop count cannot either when the device connects directly. With that power
it can dodge the address limits (which is today's state), get another address
braked or banned, and put a false address on the sign-in approval screen. It
cannot sign in by it. The defence is what goes on the list (§1), plus the
warning in §7.

The approval screen gains the true address as a side effect.

### 3. When Orbit can tell visitors apart

A request has a usable address when all hold: a proxy list is set; the
address resolved; and it is a public address. For IPv4 that leaves out loopback, RFC 1918,
carrier-grade NAT, link-local, everything starting with 0, and multicast and
reserved space (224 and up). For IPv6 only global unicast space, `2000::/3`,
counts as public.

Otherwise that request is **neither counted nor refused by address**. So with
no proxy named, or a proxy that sends nothing, the limits are off and nobody
is refused because of somebody else. A visitor on the home network (a private
address behind a correctly named proxy) is not counted either: many devices
can share one such address.

The limit key is the whole IPv4 address, or the /64 of an IPv6 address.

### 4. The numbers (Gauntlet v0.4.12)

- **Brake:** 5 failed password sign-ins from one key within a rolling
  5 minutes. Further attempts are refused until the oldest of the 5 is more
  than 5 minutes old.
- **Ban:** the 100th failure from one key within a rolling 24 hours starts a
  ban of 24 hours, flat, not extended by attempts made during it.
- A right password does not count and clears nothing.
- **Store:** memory only, at most 99 failure times per key, at most 4096 keys.
  When full, drop entries with nothing live first, then the least recently
  active counts, and bans last. If every key is banned, the ban ending
  soonest is dropped. If every key has an attempt in progress, the new
  attempt goes ahead uncounted (it cannot happen in practice: attempts in
  progress are bounded by open requests). A restart clears everything.
- **How long an address is held.** A failure time is dropped once it is 24
  hours old. When a ban starts, the key's failure times are dropped and only
  the time the ban ends is kept; the key goes when the ban ends. Both are
  enforced by a sweep of the whole store every 10 minutes, not only when a
  key is next touched, so a quiet install forgets on time too. The store has
  a `sweep()` method; the server calls it from one timer that does not keep
  the process alive (`unref`). So: no failure time older than 24 hours 10
  minutes, and no key more than 10 minutes past the end of its ban.
- **What the store reports.** `createAddressAttempts({ now, onEvent })`:
  `onEvent("ban_started")` when a ban begins and `onEvent("entry_evicted")`
  when a key with a live count or ban is pushed out for room. The event
  carries no key. `bannedCount` gives the number for §7.
  The listener runs inside the attempt, so the one the server passes must
  never throw.

Gauntlet's own documents disagree on the brake window (the design table says
5 minutes, a usage example says 1 minute). The design table is followed.
Gauntlet lets a known browser pass the ban; Orbit has no such token by the
owner's ruling, so the ban has no exception. A banned member gets in through a
provider or a reset link.

### 5. Where the check sits

In `POST /api/auth/local/login`, before `verifyCredential`:

1. Same-origin check and body parsing, as today.
2. **Address check, which also takes a place.** Banned: refuse now.
   Otherwise count the key's failures in the last 5 minutes **plus its
   attempts still in progress**; at 5 or more, refuse now. If allowed, the
   attempt is marked in progress against the key before anything else runs.
   A refusal costs no account lookup, no decoy, no place in the password
   gate, and changes no account's count.
3. `verifyCredential` as today: gate, per-account wait, decoy.
4. When the attempt ends, its place is settled, in a `finally` so that an
   error cannot leak it: a rejected attempt (wrong password, unknown address,
   locked account) becomes a recorded failure; a right password, a refusal by
   the gate itself, or an error simply gives the place back.

So one address has at most 5 attempts in the gate at any moment, however many
it sends at once, and can never fill the 18 places alone. Attempts in progress
are a plain number per key in the same store entry; an entry with any in
progress is not evicted.

The per-account waits are unchanged and count on their own. The two limits do
different jobs: the account wait slows guessing at one account from many
addresses; the address limit slows one address guessing at many accounts and
keeps it from filling the gate.

Covered: password sign-in only. Not covered: asking for or using a setup or
reset link (ADR-0055 depends on this), the claim code, re-entering a password
while signed in, provider routes, approval routes.

### 6. What a refused caller sees

The existing `429 too_many_attempts`, "Too many sign-in attempts; try again
shortly": the same status, code, message and headers as a refusal by the gate.
No `Retry-After`, no word about a ban, nothing that depends on the account
typed.

### 7. What the administrator sees

On the administrator's health screen (the answer of `GET /api/admin/health`
gains `addressLimits`):

- **Off:** no proxy is named. Says what naming one turns on.
- **On:** a proxy is named and forwarded addresses are arriving. Shows how
  many address groups are banned now. No addresses are listed.
- **Check the proxy setting,** shown only when a proxy **is** named and
  something it sent could not be used: requests from it with no forwarded
  address, or with one that is not an address. It says the named proxy is not
  passing visitors' addresses on and points at the proxy's own configuration.
- **Check the proxy setting, second form:** a proxy is named and no request
  has come from it since Orbit started, the request for this screen included.
  This is how a wrongly named proxy shows (below).

**The answer.** Three fields, always all present, and nothing else:

```
addressLimits: {
  state:  "off" | "ok" | "warn",
  reason: "not_named" | "unreadable" | "not_seen" | "not_forwarded" | null,
  banned: 0
}
```

| state  | reason          | when                                                        |
| ------ | --------------- | ----------------------------------------------------------- |
| `off`  | `not_named`     | the setting is unset or empty                               |
| `off`  | `unreadable`    | the setting has a value that does not parse (§1)            |
| `warn` | `not_seen`      | a proxy is named; no request from a named peer since start  |
| `warn` | `not_forwarded` | the last request from a named peer gave no usable address   |
| `ok`   | `null`          | the last request from a named peer gave an address          |

- `state` uses the words the service rows of the same answer already use
  (`AdministratorServiceState`, without `down`), so the screen's existing
  dot colours and "off is not a fault" rule apply unchanged. "On" and "Check"
  are the screen's words for `ok` and `warn`.
- `reason` is a closed list, one word per sentence on the screen. It is
  `null` only with `ok`.
- `banned` is the store's `bannedCount` (§4), a whole number, `0` when off.
  It counts keys, so one banned IPv6 /64 is 1.
- It is its own key and not a sixth row of `services`: a row carries
  `checkedAt` and probe times that mean nothing here, and has no place for a
  reason or a count.
- No address, no range, no part of one and no count of requests is in it,
  ever. The setting's value is not in it either.

**What decides the state.** Each request that Orbit works the address out
for falls into one of three kinds, by §2's own result:

- **direct:** the peer is unknown or not on the list (or no list is set).
  It changes nothing, whatever headers it carries.
- **forwarded:** the peer is on the list and an address was resolved. A
  private address counts: a visitor on the home network is not limited (§3),
  but the proxy has shown that it passes addresses on.
- **unusable:** the peer is on the list and the result is unknown.

**The last request from a named peer decides.** Orbit keeps one value for
this, in memory: nothing yet, forwarded, or unusable. No counter, no time, no
address. A restart clears it, and the setting cannot change while Orbit
runs, so the two can never disagree.

The request for the health answer is itself looked at first, before the
answer is built. So an administrator who reaches the screen through the
proxy, as every real one does, is told about the path that request just
took: the answer does not depend on what some other device sent a moment
before, and it turns to On as soon as a repaired proxy is reloaded, with no
restart of Orbit. The state is read there and then, before the slower checks of the
other services, so a request that arrives while they run cannot change it. Only an administrator who comes in around the proxy gets
the older value. "Sticky until restart" was turned down because a fixed
proxy would go on showing the warning; "any unusable request in the last
hour" because one container on a named network that calls Orbit without the
header would hold the warning up for good.

**The wrongly named proxy.** If the setting names an address the proxy does
not connect from, every request is direct, the limits count nobody (§3) and
nothing fails. The kept value then stays at "nothing yet", and because the
administrator's own request has just been looked at, "nothing yet" can only
mean one of two things: the named address is wrong, or this administrator
did not come through the proxy. The screen says exactly that. It needs no
peer address and reads no header from an unnamed peer, so the rule below
holds. There is no separate "just restarted" state: by the time anyone can
read the screen, a request has been seen.

Nextcloud's setup check works the same way, from the administrator's own
request: it warns when that request's peer is a trusted proxy and no other
address came out, and its message carries the same either-or ("or you are
accessing Nextcloud from a trusted proxy"). Home Assistant instead logs "A
request from a reverse proxy was received from" followed by the peer's
address, which invites the operator to paste that address into the list;
that is what the next paragraph forbids. (Search results read 2026-12-28.)

**Where the looking happens.** `requestAddress` (§2) also returns the kind,
and stays pure. The router's lazy `from()` hands the kind to one small
module that keeps the value; a direct request is not handed on. So the
looking happens only for requests whose route asks for the address: sign-in,
the approval screen, and the health route, which asks for its own before it
builds the answer. No other request pays for it. Looking twice at one
request is harmless, since only the last kind is kept. If the shell cannot
give a peer, the request is direct.

**The words on the screen.** One row, titled "Sign-in limits by address".
The screen is built later; these are its sentences.

- `off`, `not_named`: "Off. Orbit has not been told which proxy is in front
  of it (the web server that handles HTTPS for it), so it cannot tell one
  visitor from another. Name the proxy and Orbit will slow down, then block,
  a visitor who keeps getting passwords wrong." Link: "How to name your
  proxy".
- `off`, `unreadable`: "Off. The proxy setting, ORBIT_TRUSTED_PROXIES, has a
  value Orbit cannot read, so no proxy is named." Link: "How to write it".
- `ok`: "On. Orbit can tell visitors apart." Then one of: "No address is
  blocked right now." / "1 address is blocked right now for too many wrong
  passwords." / "12 addresses are blocked right now for too many wrong
  passwords."
- `warn`, `not_seen`: "Check the proxy setting. Nothing has reached Orbit
  through the proxy you named since Orbit last started, not even this page.
  The address in the setting is probably not the one your proxy connects
  from, and until it is, the limits do nothing. If you opened this page
  without going through your proxy, open it the usual way and look again."
  Link: "How to find the right address".
- `warn`, `not_forwarded`: "Check your proxy. The proxy you named is not
  telling Orbit where visitors come from, so the limits do nothing. Set the
  proxy to send the X-Forwarded-For header." Link: "How to set up the
  proxy". When `banned` is above 0 the blocked line of `ok` follows.

"Address" on the screen stands for a key (§3); the screen does not explain
/64. Every link goes to the proxy section of
`docs/administrator-operations.md`.

The screen never shows a peer's address and never suggests one to name. Orbit
cannot tell a proxy from any other device that connects and sends a forwarded
header: on an install whose port can be reached from the home network, such a
peer may be an ordinary device with a forged header, and under rootless Docker
every peer can look like the same gateway. So in the Off state the screen says
only that no proxy is named, and links to the documentation, which tells the
operator to take the address from the proxy's side (what it connects from)
and never from what Orbit observes. Requests that carry a forwarded header
from an unnamed peer change nothing on the screen.

`configure.sh --check` warns about an invalid value without failing (§1), and
the Off state then says the setting has a value Orbit cannot read. The sign-in
wiring turns the
store's two events (§4) into log lines, event `auth.address_limit`, state
`degraded`, with `ban_started` or `store_full` in the detail; `store_full` is
written at most once an hour.
Neither holds an address. The two never silence each other: the logger drops
a repeat of the same line within a minute, so they differ in a field it
compares, the setting they name, not in the detail alone. That same minute applies to bans: several
that start within it write one line, which keeps an attack from filling the
log, and the health answer's count has them all. "100 within an hour" means
any hour: the 100 latest drops lie within 60 minutes of each other.

`docs/administrator-operations.md` carries two warnings. First, name only the
proxy or a container network that holds only it and Orbit, never a network with
people's devices on it (§1, §2). Second, name a proxy only if Orbit's port can
be reached through that proxy alone (bind it to loopback with
`ORBIT_BIND_ADDRESS`): if visitors can reach the port directly and appear to
come from a named address, they can forge the header. In both cases the worst
result is that somebody dodges these limits, gets an address refused for a
day, or shows a false address on the approval screen; they cannot sign in by
it. A third line: if a CDN or another proxy you do not run sits in front of
yours, leave the setting unset, because its addresses would be counted as if
they were visitors.

## Consequences

- One visitor can no longer try many accounts at speed or hold the queue (5
  places at most, §5), where the install names its proxy. Elsewhere nothing
  changes. Many addresses acting together can still fill it; the gate's own
  bound and the reset link's `proven` lane are the answer to that.
- A household behind one public address shares one key: 5 mistakes between
  them inside 5 minutes brake them all for a few minutes. Accepted; Gauntlet
  behaves the same.
- A forged header from a request that does not come through a named proxy is
  ignored. A device inside a named range is believed (§2); the list must hold
  proxies only.
- Addresses live in memory only and are never written down. A failure time is
  held at most 24 hours, and a banned key until its ban ends, which is at
  most 48 hours after its first counted failure; the sweep adds at most 10
  minutes to either (§4).
- #2173 asks for the "threat model" to describe this; the only one in the
  repository is about documents. The text goes in `docs/authentication.md` and
  the sign-in sections of `docs/architecture.md`.
- The parity list (#1675) records Gauntlet v0.4.12 for these numbers.

## Alternatives rejected

- **Trust the leftmost forwarded address, or any private peer.** Forgeable.
- **Count the peer when no proxy is named.** On every real install the peer is
  the proxy, so one visitor would get everybody refused.
- **A hop count instead of, or beside, the list.** It would stop a device
  behind the proxy from having its own address skipped, but not the same
  device connecting directly, so the list would still have to hold proxies
  only. It is wrong, silently, the day a proxy is added or a second path
  exists (Express's own warning: a client "less than the configured number of
  hops away" can "provide any value"). A second setting for half a defence.
- **Single addresses only.** Safest, but the common install is a proxy
  container whose address on its Docker network can change at any restart;
  the limits would switch themselves off without a word.
- **Change the examples and documents only.** Leaves `0.0.0.0/0` accepted.
  The width rule costs one line and stops the gross mistake.
- **Keep the counts in the database.** Stores visitors' addresses; a restart
  clearing the table is acceptable.
- **A remembered-browser token that passes the ban.** Ruled out by the owner.

## Left out, on purpose

`Forwarded`, `X-Real-IP`, PROXY protocol and CDN headers; a CDN or other
outside proxy in front of the operator's own (its ranges are wider than the
width rule allows and change; such installs leave the setting unset); host
names in the list; a list of banned addresses or an "unban" button (restart clears it);
limits on other routes; a warning that compares the list with the bind
address; sharing the table across processes (Orbit is one process).
