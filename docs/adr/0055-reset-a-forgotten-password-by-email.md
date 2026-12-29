# ADR-0055: A member can reset a forgotten password by email

**Status:** Accepted (owner rulings of 2026-12-24, 2026-12-26 and 2026-12-29 on #2172)
**Date:** 2026-12-24
**Relates to:** #2172 (reset a forgotten password by email), #2173 (address
limits), #1675 (parity list);
[ADR-0022](0022-bootstrap-claim-and-lost-administrator-recovery.md),
[ADR-0023](0023-registration-linking-and-recent-authentication.md),
[ADR-0027](0027-email-second-factor.md),
[ADR-0041](0041-provider-removal-and-bulk-recovery.md),
[ADR-0054](0054-address-limits-behind-a-named-proxy.md)
**Reverses:** "Email-based password reset" under "Alternatives rejected" in
ADR-0023, and the matching line in ADR-0041.

## Context

Before this, only an administrator could send a link that sets a password. A
member who forgot theirs waited for that person; a one-person install has only the host
command line. Since 2026-12-24 a locked account answers exactly like a wrong
password, so a stranger typing wrong passwords can keep a member out with no
sign that this is happening, and nothing the member can do alone.

The owner ruled on 2026-12-24: build self-service reset in v0.3.15; leave no
long-lived token of any kind in the browser; keep the failed sign-in message as
it is. One requirement was implied and is made explicit here: **a reset link
must work while sign-in is being flooded, and it must get a member in whose
account is held locked by somebody else's wrong passwords.**

What already exists and is reused, as read in the code:

- `credential_setup_tokens`: 32 random bytes, only the SHA-256 kept, a
  `purpose`, `expires_at`, `consumed_at`.
- `mintSetupToken`, `persistSetupToken` (with `onlyIfNoLiveLink`),
  `setupTokenOwner`, `consumeSetupToken` in `src/server/local-credentials.ts`.
- `POST /api/auth/local/setup` and the page `/setup/<token>`: sets the
  password, ends the account's sessions, signs this browser in.
- `sendBoundedMail`, and `setupLink()` which builds the link from `APP_URL`,
  never from the request's Host header.

## Standard pattern

**OWASP Forgot Password Cheat Sheet, URL-token method**, with the limits of
**NIST SP 800-63B-4 §4.2** (account recovery by an issued recovery code).
Checked against the current web text on 2026-12-24. What each asks for, and
where this design stands:

| The standard says | Here |
| --- | --- |
| One message for existing and non-existing accounts (OWASP) | One answer, §2 |
| Answers take the same time (OWASP) | No account work before the answer, §2 |
| Random, single-use, short-lived token, stored hashed (OWASP) | Existing token code, §3 |
| A code mailed to an address is valid at most 24 hours (NIST §4.2.1, recovery codes) | 20 minutes; 4 hours under repeated requests, §4 |
| Limit requests per account (OWASP) | One live link at a time, §4 |
| No change to the account until a valid token is shown; never lock an account because a reset was asked for (OWASP) | The request changes nothing, §2 |
| Do not build the link from the Host header (OWASP) | `APP_URL`, already so |
| `Referrer-Policy: no-referrer` on the reset page (OWASP) | Added, §5 |
| End the account's sessions after the change (OWASP) | Already so, §5 |
| Tell the member by mail that the password changed (OWASP; NIST §4.2 "SHALL") | New mail, §8 |
| **Do not sign the user in automatically (OWASP)** | **Not followed, on purpose**, §5 |

The one departure: the link signs the browser in. The owner ruled on
2026-09-18 (ADR-0027) that a setup or recovery link counts as the mailed
factor, and #2172 says the reset follows the setup link's rules. It is also
what the flood and lock requirement needs: a member sent back to the sign-in
form would meet the very queue and lock they were escaping.

## Decision

### 1. What is reused and what differs

Reused unchanged: the token table, minting, hashing at rest, the per-user
lock, the consume route, the `/setup/<token>` page, the mail transport.

Different for a reset:

- A new purpose, `reset`. One migration widens the CHECK on
  `credential_setup_tokens.purpose` to `('setup','recovery','reset')`.
- `created_by_user_id` is null: nobody signed in asked for it.
- Its own lifetime (§4) and its own mail wording, below. The administrator's
  mail says "An administrator has sent you..." and "ask your administrator
  for another"; a reset mail does not.
- It is asked for by anybody, without a session.

#### The reset mail's words

Same voice as the other mails: no contractions, plain ASCII in the text part.

- Subject: `Reset your Orbit password`.
- Preheader: `Here is your link to choose a new password.`
- Greeting: `Hello ${given},`.
- Body, three paragraphs:
  1. `Somebody asked to reset your Orbit password, most likely you. Choose a
     new one and you are back in.`
  2. `The link works once, and for ${lifetime} only.`
  3. `Not you? There is nothing to do - your password stays as it is.`
- Button: `choose a new password`. In the text part the link
  follows paragraph 1 on its own line.
- Then the existing "Sent to ..." line and `householdLine`, unchanged.

### 2. Asking: one answer, in the same time, for every address

`POST /api/auth/local/reset`, body `{ "email": string }`.

The route does three things and no more: the same-origin check every sign-in
route has, offer the typed text to the intake (below), answer
**`202 { "accepted": true }`** with `cache-control: no-store`.

That answer is given for every address: a known one, an unknown one, a
malformed one, a disabled account, a provider-only account, an instance with no
mail, an intake that is full. The other answers depend on the caller or the
instance and never on the address: 403 from the same-origin check, 413 for a
body over 1 MiB, and the 503 every sign-in route gives everybody while the
encryption key cannot be used.

**How the time is made equal:** nothing that depends on whose address it is
happens before the answer. No database read, no password work, no mail. The
route may read the caller's network address (it is not the typed address) and
may trim and lower-case the typed text. There is no padding, no sleep and no
request held open on the mail server.

#### The standard pattern

A **staged pipeline** (the bulkhead pattern: slow mail is walled off from the
lookups), with a **bounded intake that sheds load**, a **fair share of the
intake per source** (a per-client quota on waiting places), and **coalescing
by key** in the send stage (one job per account, as "single flight" does).
All in memory, in the one process: a restart loses what is waiting and the
member asks again.

#### Stage 1: whose address is it

- **Intake:** at most 64 typed texts waiting. A text longer than
  254 characters or empty is discarded. A text already waiting (compared
  trimmed and lower-cased) adds nothing. This comparison is an economy only;
  no promise rests on it.
- **Fair share:** at most **8** of the 64 places may be held by one
  source. The source is the client address #2173 works out
  (`resolveClientAddress`): the whole IPv4 address, or the /64 of an IPv6
  one. **The share applies only when that function returns an address.** A
  caller for whom it returns none has no share and is held to the 64 alone:
  with nobody to be fair to, a share would only shrink the intake. A request
  over the share, or arriving when all 64 are taken, is dropped, answered
  202 like any other, and logged `queue_full`.
- **Behind a proxy that is not on the trusted list,** every caller shows the
  proxy's own address. Orbit cannot recognise that case, so there all
  callers together hold at most 8 places and nobody is protected. Lookups
  take about a millisecond, so a household does not reach 8 waiting without
  a flood; naming the proxy (#2173) is the fix.
- **One lookup worker,** one text at a time, oldest first. Per text: if mail
  is not configured, stop. Otherwise look the account up by the blind index,
  with the sign-in form's own function (`findAccountByEmail`), so the
  normalising is done once, in one place. Not found: stop. Found: hand the
  **account id** to stage 2. The place is given back when the lookup ends.
- **The lookup never waits for mail,** and never for stage 2.
- **Time limit:** the worker waits at most **5 seconds** for a lookup,
  then gives that text up, logs `database_slow` and goes on.

#### Stage 2: send, one place per account

- A set of account ids, oldest first. **An account has one place,** waiting
  or being worked on; a second hand-over for it adds nothing. So the set
  never holds more places than there are accounts, and it has no other
  limit. However an address is typed (case, width, spacing), it is one
  account and one place.
- **Two accounts are worked on at once.** Per account:
  1. Eligible means all of: the account is not disabled; it has a local
     credential (a password has been set before); its address can be read;
     **it is not an administrator (§7)**. Otherwise stop.
  2. In the 60-second pause after a provably failed send: stop.
  3. If the account has any live link, of any purpose: stop. The member
     already has one in their mailbox.
  4. Mint. **Write the row first, marked unconfirmed, expiring 20 minutes
     after it is made whatever the mail will say** (under the per-user lock,
     only if no live link). If the write is refused or fails: stop, and no
     mail is sent. Then send. Then one of three:
     - **The mail server accepted it:** mark the row confirmed and set its
       expiry to the lifetime the mail states (§4). Logged `sent`.
       **Only if the row is still live**, checked in the same statement: not
       consumed, not expired, under the per-user lock. Changing an address
       and sending an administrator's link both retire live rows, and a send
       ending later must never bring one back. When it matches no row, the
       outcome is `not_eligible` if the address changed, else `link_live`,
       and nothing is written, audit row included.
     - **It provably did not go** (`sendBoundedMail` answers with
       `maybeDelivered` false, as today): delete the
       row, and send nothing more for that account for 60 seconds. Logged
       `send_failed`.
     - **Neither is known** (a timeout Orbit cannot place, the 60-second
       cut-off below, or the process ending): the row stays as written.
       Logged `send_unconfirmed`.
- **Why write first.** `issueAndSend` sends first and writes second,
  and this path did too. That leaves a moment when a mail is on its way and
  no row exists, so a stop, a kill or a failed write ends with a mailed link
  that never works. Writing first closes that for every way the process can
  end, and needs no help from shutdown. This is the usual "record the
  intent, act, then mark it done" order. The old order's reason, a live row
  for a mail nobody got, is met by the unconfirmed rule in §4: such a row
  lasts at most 20 minutes. The administrator's path keeps its order.
- **Time limits:** at most 5 seconds for each database step, and at
  most **60 seconds** for a send from start to finish. `sendBoundedMail`
  by itself limits only silence, so a server that trickles could hold a send
  without end; this adds an overall limit and shortens none. **The cut-off
  closes that send's connection,** not only the wait: the worker hands the
  mailer a signal and the mailer closes its socket when it fires. So at most
  2 connections to the mail server are open for resets at any time. A send
  cut off is "neither is known" above. A database step cut off ends the
  account's turn; the row is then whatever was last written.

#### Shutdown

Nothing promised here depends on shutdown running. The server's `stop()` is
called only when every open request has ended, which can be after the
container is killed (10 seconds by default), and a crash calls nothing. So:
when `stop()` does run it takes no more texts and empties the intake and the
waiting send places, logged once as `dropped_at_shutdown` (never as
`mail_not_configured`). It does not wait for, or touch, a send in progress:
that send's row was written before the mail left, so a mail that arrives
after a restart carries a link that works, for up to 20 minutes from when it
was made. If the mail never arrived, the account cannot get another link for
that same time at most.

#### What is promised

P1. **Mail cannot hold up lookups.** A text that gets an intake place is
    looked up after at most the texts ahead of it, each at most one lookup.
P2. **Sends are bounded by accounts, not by requests.** A member's account
    waits behind at most one turn per other account, two at a time. A turn is
    at most 80 seconds: four database steps of 5 seconds (two reads, the
    write, the mark or delete) and a send of 60. With N other accounts the
    wait is at most (N / 2, rounded up, + 1) × 80 seconds, and that only
    when the stranger knows every other member's address **and** the mail
    server takes its full limit each time. With mail working, each other
    account costs one send per link lifetime (§4).
P3. **A flood from fewer than 8 sources cannot fill the intake.** Where
    Orbit can tell visitors apart, a member asking from an address the flood
    does not share always gets a place, however fast the flood is.
P4. **Repeats and made-up addresses never reach the mail server.**

#### What is not promised

- **A flood from 8 or more sources,** each keeping its 8 places full, fills
  the intake while it arrives faster than lookups finish (a guess, not
  measured: several hundred to a thousand a second). A member's request is
  then dropped with a chance that grows with the flood, still answered 202.
  The member asks again; each try has a fresh chance. At that rate the web
  server itself is the thing under attack, which no queue mends.
- **One machine can be many sources over IPv6.** A home or server line often
  has a /56 or a /48, which is 256 or 65,536 blocks of /64, so one such
  machine can be the 8 sources above. The share holds back one IPv4 address
  or one /64, not one determined person.
- **Where Orbit cannot tell visitors apart,** a single machine's flood has
  the same effect. With no client address at all, callers are held to the
  64 alone. Behind a proxy that is not on the trusted list, every caller
  shows the proxy's address and all share 8 places; naming the proxy
  (#2173) mends that. **Under rootless Docker with no proxy,** every caller
  can show the same gateway address and there is nothing to name: all
  callers share 8 places and nobody is protected from a flood, though a
  household without one does not reach 8 waiting.
- **A mail outage Orbit cannot place** (the server never greets, or goes
  silent): each send leaves an unconfirmed row (§4). Whoever asks, the
  account is then held for at most 20 minutes after mail recovers, never
  longer.
- **A database that does not answer:** lookups go one per 5 seconds and the
  intake fills. Nothing works then; nothing is promised.
- **A mail server that is down:** no link can be mailed. The member sees the
  same screen and is told whom to ask.

### 3. Token storage

As the setup link: 32 random bytes in the link, SHA-256 at rest, single use
(`consumed_at`), compared inside the per-user lock.

One new column, in migration 0026 (not released, so it can still change):
`send_confirmed boolean not null default true`. Orbit has no other way to
tell a link whose mail the server accepted from one it only may have. Only
the reset path writes `false`; every existing row and every administrator's
link is `true`. Using a link does not read it.

### 4. Lifetime and limits

**Per account: one live link at a time, and a new one only when it has
expired.** A reset request never replaces a live link. This is the opposite of
"a newer link replaces the older", which #2172 lists, and it is deliberate: if
a newer request killed the older link, a stranger could kill the member's link
by asking again just after them. The single-live-link rule gives the same
safety (never two usable links) without that hole. An administrator sending a
link still replaces whatever is live, as today.

Lifetime, which is also the spacing:

- The first 3 **confirmed** reset links for an account in any rolling 24
  hours last **20 minutes** each.
- Further confirmed ones in that window last **4 hours** each.
- **An unconfirmed link** (the mail server did not say it took the mail, §2)
  lasts **20 minutes at most**, whatever its mail says, and is **never
  counted** towards the 3. While it lasts it is a live link like any other:
  it works if the mail did arrive, and it is not replaced. So there are
  never two usable links, and nobody can retire the member's link.

So an account gets at most 3 + 6 = 9 mails a day that the mail server
accepted, however often the form is used. Mails it did not confirm are at
most 3 an hour, since each holds the account for 20 minutes; those reach the
member only from a server that delivers what it never acknowledges.

**No rule in this section can be spent by a stranger.** At every moment the
account is in one of three states: it has a live link whose mail the server
accepted; or it has an unconfirmed one, for at most 20 minutes; or the next
request sends one (after at most the 60-second pause). A mail outage, with
anybody asking through it, cannot move an account to the 4-hour lifetime and
cannot hold it longer than 20 minutes after mail recovers. Whether the
member's request is taken up is a separate matter, promised only as far as §2
says. A plain hourly or daily cap was rejected for exactly that reason: the
stranger would spend it. Both lifetimes are inside NIST's 24 hours.

The count is the account's `reset` rows with `send_confirmed` true, created
in the last 24 hours. One thing deletes a row: an unconfirmed reset row whose
send provably failed (§2). Nothing deletes a confirmed row, so spent and
expired ones are there to count. If a reset mail states 4 hours and its send
ends unconfirmed, the link still ends at 20 minutes; the member asks again.

**Per network address: no refusal, and a share of the waiting places.** A
refusal by address would be the one answer that differs. Instead one source
may hold at most 8 of the 64 intake places, where the caller's address is
known (§2); a caller of unknown address is held to the 64 alone; a request over the share is
dropped and answered 202 like every other. The address ban and brake of #2173
do not cover this route or the consume route, and a request here never counts
towards them.

**Per instance: none.** The derived ceiling is 9 mails per account per day,
sent two at a time. A separate instance-wide cap would let a stranger starve
one member by asking for everybody else.

### 5. Using the link

The existing route, `POST /api/auth/local/setup` with `{ token, password }`,
and the existing page. For a `reset` link it does what a recovery link does:

- Sets the password after the length and refused-password checks.
- **Ends every session of the account** and expires its pending sign-in
  approvals (`applyPasswordChange`, already so).
- Clears the failed-attempt count and `locked_until` (`writePasswordHash`,
  already so).
- **Signs this browser in directly. No approval mail is sent.** The link
  arrived in the same mailbox the approval would go to; asking twice proves
  nothing more (ADR-0027, ruling 2026-09-18).
- Leaves only the ordinary session cookie. No remembered-browser token.

Three additions:

- **Disabled accounts.** `consumeSetupToken` used to set a password on a
  disabled account (no session followed, but the password changed). It now
  refuses with `setup_token_invalid` for every purpose when the account is
  disabled.
- A `reset` link is refused the same way if the account no longer has a local
  credential.
- **A `reset` link is refused the same way if the account is an
  administrator when the link is used (§7).** This covers a member made an
  administrator after the mail went. The check is inside `consumeSetupToken`,
  under the account lifecycle lock, and `setupTokenOwner` (the read-only check when
  the page opens, §11) gives the same answer, so the page shows the dead-link
  state at once. A `setup` or `recovery` link, which only an administrator
  can send, works for an administrator as today.
- `/setup/[token]` answers with `Referrer-Policy: no-referrer`.

- **A new address retires every live link and unspent approval, whoever
  changed it.** Changing it in Orbit already did; a provider sign-in
  that brings another address now does the same, in the same transaction.
- **A new password retires every other live link.** Whoever sets it and
  however (in Settings, at a required change, or through a link), every
  unspent link of the account, of any purpose, ends in the same transaction,
  under the account's lock. That holds for a first password too: a link sent
  before it could otherwise replace it. A link is expired, never marked used;
  the one that set the password stays the only one marked used. Other
  accounts' links are untouched. (OWASP Forgot Password Cheat Sheet: a reset
  token must stop working once it is no longer needed.)
- **A link still on its way does not escape that.** An administrator's link is
  stored after its mail, so it is stored only if the account's password is
  still the one read before the send; otherwise the administrator is told
  (409 `password_changed`) and the mailed link never works. The address has had
  the same check since #1869.
- **A sign-in cannot bring an old password back.** When it stores a stronger
  hash of the password it checked, it does so only over the hash it checked.
- **What an old password started does not outlive a new one.** A sign-in, a
  sign-in approval, a reset link or a password change that is already under
  way carries the time the checked password was set, and it is compared again
  under the account's lock in the transaction that writes it (optimistic
  concurrency: a version check at commit). A late sign-in gets the answer of a
  wrong password, and counts as one. That time strictly increases with every
  save, so two saves are never taken for one.
- **Any saved password ends the account's sign-in approvals**, a first one
  included, and so does removing the password.
- **Linking a provider belongs to the session that began it.** It is written
  only while that session is live, so a new password, a sign-out or an
  administrator's revocation stops a link already on its way.

### 6. How the flood and lock requirement is met

- **Asking** touches neither the password gate, nor the credential row, nor
  the address limits. A flood of sign-ins cannot delay or refuse it.
- **Using the link** finds the token's owner first (a plain read, refused
  before any hashing if the token is bad), then hashes the new password in the
  gate's `proven` lane, which runs ahead of every sign-in and displaces a
  waiting sign-in when the gate is full.
- It never reads `locked_until`, and clears it.
- It mints the session itself, so the member never passes the sign-in form,
  its queue, its lock or the address ban.
- A stranger cannot use up or kill the member's link (§4).

One test proves all of it together
(`tests/integration/password-reset-end-to-end-2172.test.ts`).

### 7. Who can and cannot

- **Provider-only accounts, and accounts that never set a password:** no mail,
  same answer. Nobody is given a first password this way. The "sent" screen
  says "if you sign in with <provider>, use that button" whenever a provider
  is configured, for every address alike.
- **Disabled accounts:** no mail, same answer; a link issued before disabling
  no longer works (§5).
- **Administrators: no reset by mail. Decided by the owner, 2026-12-26.**
  Until authenticator apps arrive in v0.4.0, a mailbox alone must not be
  enough to take over an instance. Administrators keep today's ways back in:
  a link from another administrator, or the host command of ADR-0022.
  - **Who:** every account with `users.is_instance_admin` true, and the
    account named by `instance_authority.primary_user_id`, whichever says
    so. Being the owner of a household (`membership_role`) is not
    administration and is not covered. One function,
    `mayResetByMail(userId, executor)`, holds the rule; both checks call it.
    It reads the two columns directly, not `isInstanceAdministrator`, which
    also asks whether the account is disabled.
  - **Checked twice.** Before the mail, in stage 2's eligibility (§2): no
    row, no mail, no audit row. Again when the link is used (§5), so a member
    made an administrator after the mail went cannot use it. Taking
    administration away makes the account eligible again from the next
    request; a link refused earlier is not revived, it was never consumed and
    simply lapses.
  - **The caller sees no difference.** The route has answered 202 before
    stage 2 runs, and the Sent screen is the same. Its words ("if we can
    reset the password for ... by email") are true for an administrator too.
    A used link answers `400 setup_token_invalid`, the one answer for every
    dead link.
  - **Logged** as `not_eligible` before the mail, the word already shared by
    unknown, disabled and provider-only, so the log cannot be used to find
    the administrators. At use, nothing beyond what any dead link logs. No
    new word, no audit row.
  - `methods.passwordReset` does not change: it describes the instance, not
    the caller. A one-person install therefore shows "forgot your password?"
    to its only user, who is the primary administrator and gets no mail;
    `docs/authentication.md` says so and points to the host command.
  - To be looked at again with #1675 (second factor) in v0.4.0.
- **No outgoing mail:** the form is not offered. `GET /api/auth/availability`
  gains `methods.passwordReset` (true when mail is configured and local
  accounts are on, meaning `methods.localAccounts` is true: some account has a
  password. Orbit has no switch that turns local accounts off, and a reset
  needs a password to replace. If either read fails, it is false). When mail is sent through the mail-in
  mailbox and its stored password cannot be read, asking this route records
  that fault, once per process in the audit log and at most once a minute in
  the server log. Accepted: it is true, it is bounded, and the visitor never
  sees it. It is a separate field from `secondFactor` because #1675
  will let those two differ. When false, the door shows "ask your
  administrator to reset it", or "ask <contactAddress> to reset it" when one
  is set (§11). The route still answers 202.

### 8. Mail after a change

New mail, "Your Orbit password was changed", sent when the setup route
replaces an existing password (purpose `recovery` or `reset`). It is sent
after the answer, best effort; a failure is logged and changes nothing. Not
sent for a first password, nor for a change made while signed in (left out).

Its words:

- Subject: `Your Orbit password was changed`.
- Preheader: `If that was you, there is nothing to do.`
- Greeting: `Hello ${given},`
- Body:
  1. `Your Orbit password${where} has just been changed.`
  2. `The device that changed it is still signed in. Every other one has
     been signed out.`
  3. One of three, by the account as it is when the mail is made:
     - may reset by mail (§7): `Was that not you? Reset your password from
       the sign-in page now, then tell your administrator.`
     - an administrator: `Was that not you? Ask another administrator for a
       new link now.`
     - the primary administrator, to whom no other administrator can send a
       link: `Was that not you? Make a recovery link on the server now.`
       ("Recovery link" is the name ADR-0022 and the operator guide use.)
- No button and no link that sets a password. Then `householdLine`.

The mail goes to an account already known, so the endings give nothing
away.

### 9. What is logged

Operational log, event `auth.reset`, with one bounded word and nothing else.
No address, no user id, no network address, no count.

- Stage 1: `queue_full` (all 64 taken, or the source's 8), `database_slow`,
  `mail_not_configured`. A text with no account logs `not_eligible`.
- Stage 2: `sent`, `link_live`, `not_eligible` (one word for unknown,
  disabled, provider-only, unreadable and administrator, so the log cannot
  be used to tell them apart), `send_failed`, `send_unconfirmed`, `send_paused`,
  `database_slow`.
- Shutdown: `dropped_at_shutdown`, once.

The logger drops a repeat of the same state. `sent`, `link_live` and
`not_eligible` share one state, so asking over and over cannot fill the log.
`queue_full` is a source of its own to the logger, and so is
`database_slow`, so a flood says each once per cooldown and cannot hide the
line about failing mail. `send_unconfirmed` names the `mail` setting, as
`send_failed` does. An address changed while the mail was on its way counts
as `not_eligible`.

Audit log: the existing `setup_link_issued` with purpose `reset` and no
actor, written once, when a send ends accepted or unconfirmed (not when the row is first written) (a link that may work
exists), not when it provably failed; then the existing `password_changed`.
A request that sends nothing writes no audit row. So the form can add at
most 3 audit rows an hour for an account, and only for ones it knows.

### 10. Routes, bodies, answers

| Route | Body | Answers |
| --- | --- | --- |
| `POST /api/auth/local/reset` (new) | `{email}` | `202 {accepted:true}` for every address, dropped or not; `403` cross-origin; `413` body over 1 MiB; `503` while the encryption key cannot be used. None of the four depends on the address |
| `POST /api/auth/local/setup/view` (new) | `{token}` | `200 {live:true}` or `{live:false}`, one answer for every dead link; `403` cross-origin; writes nothing |
| `POST /api/auth/local/setup` (existing) | `{token,password}` | `200 {authenticated:true}`; `200 {state:"password_change_required"}`; `400 setup_token_invalid`; existing password errors; `429 too_many_attempts` |
| `GET /setup/<token>` (existing page) | | its load now checks the link, read only (§11) |
| `GET /api/auth/availability` (existing) | | adds `methods.passwordReset` |

### 11. What the screens must show

The owner approved these screens and words on 2026-12-29. Quiet lines are
lower case, as on the rest of the door. A slash marks a new line.

Sign-in door:
- Quiet line `forgot your password?`, only when `passwordReset` is true.
- Mail off, local accounts on: instead, plain text, nothing to press:
  `forgot your password?` / `ask your administrator to reset it`; with a
  contact address, `forgot your password?` / `ask <address> to reset it`.
- **Ask** state: heading `Forgot your password?`; note `Type your email and
  we’ll send you a link to choose a new one.`; one address field, filled
  from what was typed at sign-in; button `Send me a link`; quiet line `back
  to sign in`.
- **Sent** state, identical for every address: heading `Check your email`;
  `If we can reset the password for <address> by email, a link is on its
  way. Open it soon, it doesn’t last long.`; `Nothing yet? Have a look in
  spam first.`; the existing provider line when a provider is on; with a
  contact address, `still nothing?` / `ask <address>`, and without one,
  `still nothing?` / `ask your administrator`; quiet line `back to sign in`.
  It never says whether the address is known or may use this, it gives no
  figure, and it is true for an administrator, who gets no mail (§7).
- The request did not reach Orbit: today's `That didn’t work. Try again.`

`/setup/<token>` (existing page):
- Form with the length rule.
- Link no longer valid (used, expired, account changed): heading `This link
  doesn’t work any more`, no fields, quiet lines `send me a new one` (to the
  Ask state) and `sign in`. Mail off: `Ask your administrator for a new
  one.` in place of the first quiet line. One state for all three.
- Password refused (too short or long, same as the old one, on the refused
  list); too many attempts, try again shortly; the existing
  `password_change_required` hold.

Why they are so:

- **One heading, "Choose a password", for every link.** The page cannot tell
  a reset link from an invitation or an administrator's link without saying
  something about the account, and it never says whose link it is. No reset
  wording on this page.
- **A dead link is shown on opening.** The page's server load asks
  `POST /api/auth/local/setup/view`, which checks the token with
  `setupTokenOwner`, a read that changes nothing: no row is
  written, nothing is consumed, no attempt is counted. A dead link shows the
  "link no longer valid" state at once, with no fields. The answer says only
  live or not, the same for used, expired, unknown and account changed.
  Pressing Continue still checks again, under the lock.
- **"It doesn’t last long", not a figure, on the Sent screen.** The screen cannot
  know whether this account's link lasts 20 minutes or 4 hours without
  reading the account. The mail states the figure.

- **No "saved" screen (owner, 2026-12-29).** Saving goes straight into Orbit,
  as after an invitation. The "password changed" mail (§8) says the other
  devices were signed out, and it reaches the account's owner even when
  somebody else did the reset.

## Consequences

- A member gets back in alone, including when locked by a stranger.
- An administrator does not. A one-person install, whose only user is the
  primary administrator, has only the host command until v0.4.0; the owner
  chose this on 2026-12-26 over letting one mailbox take a whole instance.
- Control of the mailbox is now enough to take an account with a password.
  That was already nearly true (the approval link goes there too); the
  notification mail and the ended sessions make a takeover visible.
- ADR-0023 and ADR-0041 gain a pointer; `docs/authentication.md` and the
  sign-in sections of `docs/architecture.md` describe the feature. #2172 asks
  for "the threat model" to describe it; the only threat model in the
  repository is about documents, so the sign-in text goes in those two files.
- The recorded availability answers change on purpose (one new field).

## Alternatives rejected

- **Pad every answer to a fixed time.** Fragile, and holds a request open.
- **Send the mail before answering.** Timing then shows which addresses exist.
- **Newer link replaces older.** Lets a stranger kill the member's link.
- **Hourly or daily cap per account or per instance.** Lets a stranger spend
  it.
- **Send the member to the sign-in form after the reset (OWASP's default).**
  Fails the flood and lock requirement, and adds a second mail to the same
  mailbox.
- **A remembered-browser token.** Ruled out by the owner.

## Left out, on purpose

A durable queue or outbox; an instance-wide mail cap; a refusal by network
address on the form (a share of waiting places is in, §2); more than one
lookup worker; a fair share by source in the send stage (one place per
account already bounds it); measuring the lookup rate before release; a
"somebody asked but you sign in with a provider" mail; a
mail to unknown addresses; CAPTCHA; security questions; a notification when the
password is changed while signed in; a list of past resets for the member. A
household install with a handful of accounts does not need them.
