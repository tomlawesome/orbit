# Orbit administrator operations

This document is for the person who runs an Orbit instance. It says what the
administration screen and the operations APIs show you, what they hide, and
what you can do from them. It is also the contract those surfaces are held
to: the operations interface is for diagnosing and correcting, not a general
database editor or log viewer.

A few words used throughout:

- **Bounded** means a value comes from a fixed list of words that Orbit
  chose in advance. A bounded reason can name a kind of failure, but it can
  never carry a password, an address, a filename or an error message.
- The **document key** (`DOCUMENT_KEK`) is the one master key that protects
  every encrypted document and detail. "KEK" stands for key-encryption key.
- **CSRF proof** is a check that a request came from Orbit's own pages, not
  from another website you happened to have open.

## Information boundary

Only signed-in instance administrators can use the operations APIs. Every
response is marked not to be cached. A response may contain:

- worker state and the time of the last successful cycle;
- whether each provider is configured or not;
- counts by bounded status and safe failure category;
- job identifiers, kind, attempts, lifecycle state and timestamps;
- actor, household and action labels from the audit history.

A response never contains credentials, provider URLs, recipient addresses,
push endpoints or keys, raw exception text, raw audit `changes`, document
names, content, hashes or storage keys, request headers, sessions, or message
bodies.

Before a worker records a failure it turns the error into one of a fixed set
of categories:

- notifications: `smtp_unconfigured`, `smtp_unavailable`, `smtp_rejected`,
  `push_unconfigured`, `push_unsubscribed`, `push_unavailable`,
  `recipient_preferences_disabled`, or `unknown`;
- documents: the existing controlled codes such as `key_unavailable` and
  `purge_failed`, plus `scanner_unavailable`, `scanner_timeout`,
  `scanner_protocol`, `scanner_failed`, `staging_object_invalid`,
  `scan_recovery_expired`, `stage_purge_failed`, and
  `structure_check_unavailable` (the open check's sandbox reached no verdict;
  the staged copy is kept and the job retried).

Raw notification errors recorded in the past stay internal and are never
returned.

## Readiness and classified diagnostics

`GET /api/health` is public. It checks the
database, which Orbit cannot run without, and answers HTTP `200` with `ready`
or HTTP `503` with `degraded`. Neither answer names the dependency or its
error, and neither may be cached. The optional services (SMTP, push, IMAP, the
virus scanner and the document processor) do not affect this answer: when one
of them fails, core records stay readable.

As an administrator you use four surfaces together, each answering one kind
of question:

| Failure class | Where to look | What it can show |
| --- | --- | --- |
| Required dependency | `/api/health` | `ready` or `degraded` only |
| Configuration and provider | `/api/admin/operations` | configured state and an allowlisted provider category |
| Queue | `/api/admin/operations` | bounded status counts, safe failure category, attempts and timestamps |
| Storage and document dependencies | `/api/admin/documents/health` | allowlisted encryption, storage, scanner, model extraction, quota and worker state |

### Model extraction (ADR-0025 section 5)

`/api/admin/documents/health` includes a `modelExtraction` entry with one of
three states. It exists so that an instance where every upload is quietly
getting the built-in (heuristic) suggestions alone does not look healthy:

- `not_configured` — the optional AI add-on is not running. That add-on is the
  `ai` Compose profile, and the profile is the only switch: there is no
  in-app toggle. This is a normal state, not a warning. Most instances stay
  here for good, and it never makes overall health degraded.
- `ready` — the model is answering, and recent attempts are mostly succeeding.
- `unavailable` — the add-on is running but the model is not answering
  (`unreachable`), or more than half of the recent attempts came back with
  nothing (`failing`). This makes overall health degraded.

The entry also gives three counts for the recent window: attempts, failures,
and how many of the failures were timeouts. A handful of timeouts with the
status still `ready` means a host that is occasionally slow; `unreachable`
means a model that is down. The entry never names a document, its content or
the selected model. It is counts and a fixed list of reasons.

The person uploading never sees a model failure: no error, no blocked step,
just the built-in suggestions instead.

The administrator routes stay session- and administrator-protected and are
never cached. A degraded optional category can be acted on by itself, and does
not reveal configuration values, provider identity, private content or raw
dependency errors.

## Operational log contract

Two settings control the logs. `ORBIT_LOG_LEVEL` takes `error`, `warn`,
`info` or `debug` and defaults to `info`. `ORBIT_LOG_FORMAT` is optional and
takes `text` (the default) or `json`. An invalid value falls back to the safe
default. Both formats show the same events with the same fields; neither has
anything the other lacks.

Every record has a timestamp, level, component, event, lifecycle `state`, and
bounded `reason`, `action`, `impact` and `duration_ms` values. Records about a
configuration problem also carry fixed `setting`, `problem_code` and
`fallback` values. A record may end with a `detail`: a short quoted phrase for
what the fixed words cannot say on their own, such as which migration
disagreed. The wording of a detail comes from Orbit's own source. Only
identifiers such as migration tags and counts are filled in, so a detail never
carries SQL, configuration values or credentials. Text output is one line per
record with stable columns; JSON has the same fields with the same meanings.
Colour is used only on a real terminal. It is off for `NO_COLOR`, for output
that is piped or redirected, and for JSON, and it is never added to collected
logs.

The lifecycle states are `starting`, `ready`, `degraded`, `retrying`,
`recovered`, `exhausted`, `stopping`, `disabled`, `invalid`, `blocked` and
`completed`. Components cover application, configuration, authentication,
database and migrations, notification and delivery, document, scanner and
parser, mail receipt and ingestion, backup and recovery, and shutdown. A
steady state that has not changed, such as `ready`, is logged once for the
life of the process. A failure or retry state that persists is logged again
after a fixed 60-second cooldown. Going from unhealthy back to healthy is
logged as `recovered`; the first `starting` to `ready` is just `ready`.

Ordinary logs never contain raw exceptions, stack traces, provider responses,
SQL, filenames, paths, hosts, URLs, recipients, tokens, user, household or
document identifiers, message or document content, or configuration values.
When a worker catches an error it classifies the failure and carries on
polling. An unexpected failure at process startup still stops the process and
is never silently swallowed. Database notices and launcher errors are reduced
to fixed classifications.

The event groups you will see:

| Component | Starting and healthy path | Failure, and what you do |
| --- | --- | --- |
| Application and configuration | `application.startup` and `configuration.problem` | an invalid or optional setting is blocked or degraded with a safe fallback and a fixed remediation |
| Encryption key | `encryption.key` (`state=ready`, naming the key id held) | `state=blocked reason=key_unavailable`: no usable key, the instance is locked (see "Restoring the document key-encryption key"); also each refused sign-in, at most ten a minute, and what happened to the operator alert |
| Authentication | `auth.configuration`, `auth.provider` | discovery, token and callback failures block sign-in without provider detail |
| Sign-in limits by address | none | `auth.address_limit` with `state=degraded`, and one word as the detail. `ban_started`: a visitor's address has failed 100 password sign-ins in 24 hours and is refused for the next 24 hours. Several bans that start within a minute write one line, so an attack cannot fill the log; the health answer counts them all. `store_full`: Orbit holds as many addresses as it can, and 100 that still had a count or a ban were pushed out to make room, all within 60 minutes of each other (any hour, not only a clock hour). It is written at most once an hour. Neither line holds an address. A restart clears the limits. See "Putting Orbit behind a proxy" |
| Forgotten password | `auth.reset` (`state=completed`): a request was dealt with. The detail is one word: `sent`, `link_live` (the account already has a link that works, so no new mail) or `not_eligible` (no account that may be mailed; it does not say why, and administrators are never mailed a reset link). Repeats are not logged. `state=stopping` with `dropped_at_shutdown`: Orbit stopped while requests were waiting, and they can be made again | `state=degraded`: a member may not have got a link that works. `mail_not_configured`: outgoing mail is not set up, or its stored password cannot be read. `send_failed`: the mail did not go. `send_unconfirmed`: the mail server did not say whether it took the mail; the link works if it arrives, and the account gets no other for up to 20 minutes. `send_paused`: Orbit leaves that account alone for a minute after `send_failed`. `database_slow`: the database did not answer within five seconds, or an address could not be looked up, so that request was given up. `queue_full`: a request was dropped because too many were waiting, in all or from one network address; it can be made again. Check the outgoing mail settings for the first four, the database for `database_slow` |
| Password change notice | none; a notice that went is not logged | `auth.local` with `setting=mail` and `password_notice_failed`: somebody's password was changed through a link, and the mail telling them did not go, or the server did not say whether it took it. The new password works and the notice is not tried again. Check the outgoing mail settings |
| Database and migrations | `database.connection`, `database.migration` | notices, unavailable connections and migration integrity failures stay bounded |
| Document, scanner and parser | `document.lifecycle`, `document.scan`, `document.parse`, `document.worker` | required scanning fails closed; retries, recovery and exhaustion name the safe action |
| Notifications and delivery | `notification.worker`, `delivery.smtp`, `delivery.push` | provider failures are categorised and retried or exhausted, without recipients |
| Mail receipt and ingestion | `imap.receipt`, `imap.ingestion` | preflight and worker failures show a bounded retry or degraded state |
| Backup, recovery and shutdown | `backup.operation`, `recovery.operation`, `shutdown.signal` | scripts and runtime operators use fixed recovery and stopping classifications |

Backup and restore are things you run deliberately. Their command-line output
is static and content-free. The application reserves the same bounded backup
and recovery states for integrations, and never logs an archive path or
private data.

## Logs, audit, health, and administrator diagnostics

Each surface answers one question:

- Logs answer "what operational transition just happened?" and are not kept.
- The audit trail answers "what security or data action was accepted?" and is
  kept, using the existing safe action labels.
- Public health answers only "is the required database there?" and is
  unchanged.
- The administrator-only operations surface answers "what is the current
  bounded state, and what safe action can I take?" It includes the in-memory
  registry of configuration problems: a fixed code, severity, setting
  category, safe fallback and remediation, and nothing else. It is served by
  the existing administrator-protected operations route. Anyone signed out, or
  signed in but not an administrator, gets the same authorisation failure and
  cannot read diagnostics.

Roll out with the default text format and your existing level. Turn on JSON
only for a controlled log collector that keeps to the same privacy contract.
To go back, unset `ORBIT_LOG_FORMAT` or set it to `text`; no database
migration or outside telemetry service is involved. If a new classification
is ever needed, it is added to the bounded model and its tests before use,
rather than logging arbitrary values.

## Corrective actions

Every change you make through the operations surface needs CSRF proof,
administrator authorisation, and the item to be in exactly the state the
action expects. An accepted change writes an audit event. If the item is
missing, has moved on, was already acted on, is being processed, or the update
touches no row for any other reason, you get the bounded conflict result and
no misleading success is written to the audit trail.

- A failed scanner recovery job can be retried from attempt zero. Retrying
  does not change its recovery expiry; the expiry only counts down while the
  scanner answers (see "When the scanner is down"). A failed final stage purge can be retried as a
  deletion only; it never goes back into scanning.
- A staged upload wrapped under a key this instance does not hold is never
  deleted for that reason: its job retries as `key_unavailable` until you put
  the key back, or until its recovery expiry rejects it.
- A restore keeps a scanner job's attempt count and its failed or manual
  state; only live pending, retry or processing leases are put back in the
  queue.
- A failed document job can be discarded; it becomes cancelled. Discarding or
  expiring a scanner recovery rejects the metadata and schedules a secure
  purge of the staged file that is safe to run more than once. If that
  deletion fails, it stays visible to you as a `purge_pending` backlog, never
  a claimed success.
- Work that is being processed is never changed by an administrator. The API
  gives the same conflict response for an ID that does not exist and one that
  cannot be acted on, so it cannot be used to discover IDs.

Notification delivery is at-least-once: SMTP cannot guarantee that a provider
accepted a message and that Orbit's database update afterwards also succeeded.
The retry action tells you this: retrying can send a duplicate.

When a document worker finishes a job it presents a one-time claim that
cannot be guessed. A worker that has been overtaken by a newer one cannot
overwrite the newer worker's job.

## Maintenance mode and the way back in

Maintenance closes Orbit to users while administrators keep full access
(ADR-0013). Administrators pass the request guard on every route, so the
maintenance control needs no special exemption. Someone who is not an
administrator and tries the control during maintenance gets the same bounded
`503` as on any other path; from outside, the control cannot be found or
used.

Sign-in stays open during maintenance: the sign-in page, the emailed
sign-in approval page, setup and recovery links, and the OIDC login,
callback, session and logout routes are exempt. So the ordinary way back in
is to sign in and end maintenance from the control.

While the instance is closed but healthy, `/api/health` answers `200` with
`status: maintenance`. Orchestrators keep routing traffic to it and do not
restart it. Only a real dependency failure answers `503 degraded`.

### Starting and ending maintenance from the host

You can also close the instance from the host, with no one signed in:

```sh
bash scripts/start-maintenance.sh [--notice "Back at noon"] [--until 2026-12-01T12:00:00Z]
```

`--notice` is the text users see (1 to 500 characters; the default says Orbit
is closed for maintenance and will be back soon). `--until` is the expected
end, as an RFC 3339 time with an offset or `Z`, and must be in the future.
Running it while maintenance is already on changes nothing and succeeds. It is
audited like the ending script below, with no actor and `origin: operator_shell`.
Both scripts end by printing one `maintenance action=...` line that programs
read; see `docs/engine-events.md`.

### The emergency path, when OIDC itself is down

If no administrator can sign in, reopen the instance from the host:

```sh
bash scripts/end-maintenance.sh
```

The script runs the application's own "end maintenance" function inside the
already published image, as a throwaway one-off container (ADR-0015). It never
edits the database directly. The write is versioned and audited exactly as an
administrator's would be, with no actor and `origin: operator_shell` in the
audit row, so you can see the recovery in the audit history afterwards.

It also cancels any scheduled maintenance notice that has already come due.
Orbit counts itself as in maintenance if either the maintenance flag is set
*or* such a notice exists, so clearing one without the other would leave the
instance closed and you still locked out.

The script is safe to run twice: against an instance that is already open it
changes nothing, writes no audit row, and still succeeds. It needs the
database to be reachable, which is always so when maintenance is what stands
between users and a running instance.

## Adding a local user

Local sign-in is always available, whether or not OIDC is also on. Open
**Administration → People** and press **invite someone**. A form opens above
the list. Enter their email, their name, and how long their setup link should
stay valid ("Link works for, in days", 1 to 14, default 7). If you sign in with
a password, type it into "Your password". Then press **send the invite**. If you
sign in through an identity provider, Orbit first asks you to confirm it is
you there. Orbit **emails the setup link to that address**. The link is never
shown on screen, never appears in the list of people, never returned by the
API, and cannot be recovered afterwards. The new user opens it, sets their own
password, and is signed in.

The form and its buttons are the same on a phone.

![The invite form under People: their email, their name, "Link works for, in days" and your password, with "send the invite" and "cancel" buttons](images/admin-add-local-user.png)

Because the link only ever leaves by email, **an instance with no outgoing
mail cannot add a local user.** Set up sending first (see
[Outgoing mail](#outgoing-mail) below). The form says so, with a "Set up mail
first" link, while sending is not set up. If sending fails when the account is
created, the account still exists. A red line under the button names the
person ("Ned wasn't emailed"), says why, and has a **send again** button, so
nothing needs recreating.

A local user who has forgotten their password can reset it from the sign-in
page while outgoing mail is set up (see [Resetting a forgotten
password](authentication.md#resetting-a-forgotten-password)). Administrators
cannot, and you can always send a link yourself. Open
their row in **People** and press **Send a new setup link**. The form says
where it goes ("Goes to … Any older link stops working."). Set the days, type
your password if asked, and press **send the link**. It asks for the same
proof as any other sensitive action. Sending a new link cancels any earlier one
for that user. A disabled account must be enabled first. Nobody but the primary administrator can send one for the
primary administrator's own account (see [Recovering the primary
administrator](#recovering-the-primary-administrator)). A setup link also signs the person
in without waiting for an approval email, so it is the way in for someone
whose approval mail is not arriving (see [Every password sign-in is approved
by email](authentication.md#every-password-sign-in-is-approved-by-email)).

A person who has never signed in shows "hasn't joined yet" at the end of their
row. Their card says when the setup link ends, or that it has run out.

## Recovering the primary administrator

If the primary administrator has forgotten their local password, or only ever
used OIDC and has lost the provider, recover from the deployment host:

```sh
docker compose --env-file .env-orbit exec orbit-app node /opt/orbit/cli/orbit.js auth recovery-link
```

The command looks up the current primary administrator in
`instance_authority`, creates a one-time setup link for them, signs them out
everywhere, records the `recovery_link_issued` audit entry, and prints that
one URL to the terminal and nothing else. It writes nothing to the container
log. Opening the link sets (or replaces)
the primary administrator's local password and signs them in. The link
expires **5 minutes** after it is printed: use it straight away. A stale link
gets the same `setup_token_invalid` answer as any other expired or already
used setup link. The command never touches `is_instance_admin` and never
moves primary authority, so it cannot get round the last-administrator or
primary-administrator rules.

Anyone who can run `docker compose exec` on the host can recover the primary
administrator at any time (ADR-0022 §6). That is not a gap the command opens:
host access to the running deployment already means full control of it.

## When the encryption key and the recovery bundle are both lost

Nothing in Orbit can recover an instance whose encryption key and recovery
bundle are both gone. Orbit encrypts every document and every personal detail,
including every account's email address, under that key; without it they are
unreadable, permanently, and nobody can sign in.

There are two ways forward:

- restore the most recent recovery bundle you have, with the backup it goes
  with — see [Restoring the document key-encryption key](#restoring-the-document-key-encryption-key),
  [Exporting a recovery bundle](#exporting-a-recovery-bundle) and
  [Upgrades and backups](upgrades-and-backups.md#restore);
- or reinstall and start again.

There is deliberately no command that clears what cannot be read. The result
would be an instance that looks alive and holds nothing, and sign-in would
still be refused while the key is away. `orbit auth recovery-link` needs a
working key too.

## Provider tests

The outgoing mail test checks connection and sign-in only. It sends no message and
returns a bounded result category. It has a short timeout and never returns
configuration or the provider's response text. Push tests, when added, go
only to the requesting administrator's own current subscription; they cannot
pick another recipient.

## Deployment configuration readiness

Run guided setup once from the persistent deployment directory, then check the
configuration before every first start and before any material provider
change:

```sh
bash scripts/configure.sh
bash scripts/configure.sh --init
bash scripts/configure.sh --set-oidc-secret
bash scripts/configure.sh --check
```

The first command is the non-interactive bootstrap and upgrade path. It
creates any missing generated secrets and keeps your existing settings.

Guided setup first asks whether people sign in with local accounts only, or
also with an identity provider (`ORBIT_AUTH_OIDC`, default local-only). If you
answer "also", it records the public HTTPS Orbit origin, the complete OIDC
issuer, the client ID and the callback URL it works out from those, writing
them all in one go so a failure part-way leaves nothing half-written. It does
not ask for provider credentials.

The separate secret step reads the OIDC client secret without echoing it,
stores it in one go at `.orbit-secrets/oidc-client-secret` with mode `0600`,
and records only the path `/run/orbit-secrets/orbit-oidc-client-secret` in
`.env-orbit`. Never give the secret on the command line or through a shell
pipeline that contains it as text.

Setting `ORBIT_AUTH_OIDC` back to `false` later turns provider sign-in off
without deleting its configuration, so you can turn it back on without
re-entering anything; see
[authentication.md](authentication.md#adding-oidc-later).

With provider sign-in off, `.orbit-secrets/oidc-client-secret` is an empty
file: Docker needs it to exist before it can start Orbit, and Orbit ignores
it. If it goes missing, `bash scripts/repair.sh --check` reports
`secret-placeholder-missing` and `--plan` lists `restore-secret-placeholder`,
which puts back the empty file and never makes a secret;
`bash scripts/repair.sh --execute --safe-only` runs it. If `.env-orbit` names `OIDC_CLIENT_SECRET_FILE`, a missing or empty
file is a lost secret instead, reported as `secret-missing`; set it again with
`bash scripts/configure.sh --set-oidc-secret`.

The readiness check looks for required settings that are missing, secrets
given both directly and as a file, and optional groups that are only partly
configured. Its output has only field names and readiness categories, never
values. A failed check is yours to resolve before deploying. Keep the
persistent `.env-orbit` file at mode `0600`. A secret is given either
directly or as a file, never both; prefer the file form, which keeps the
value out of the environment and process listings. Ordinary configuration runs and recognised
upgrades keep the OIDC secret file. Never put credentials in command
arguments, terminal history, issue text, chat or logs.

## Configuration

Every supported setting is listed, with comments, in
[`.env-orbit.example`](../.env-orbit.example). A sensitive setting can be given
either directly (for example `SESSION_SECRET`) or as the path to a file
holding it (`SESSION_SECRET_FILE`). Set one form or the other, never both;
the file form is the recommended one.

The generated `.env-orbit` is short and grouped into Core, Authentication,
Generated secrets and keys, Deployment, Optional services and Observability.
Defaults and tuning examples stay in `.env-orbit.example` for reference. Fill
in an optional group completely or not at all, then run
`bash scripts/configure.sh --check` before starting or updating Orbit. The
check prints setting names and their state, never values.

Every install and update also writes `.orbit-files`, the list of the files
Orbit installed in the deployment folder, which the launcher's Remove reads to
delete exactly those files; do not edit it.

The examples below show the expected shape only. Generate real secrets; never
copy a placeholder into a real deployment.

The installer creates the database password, session secret, document key
and private push key files in `.orbit-secrets/`, and Compose hands each one to
Orbit under `/run/orbit-secrets/`. Compose sets those four `_FILE` paths
itself, so a different path for them in `.env-orbit` is not used. For any
other `_FILE` setting, create the file yourself and add a matching read-only
secret mount to the Compose service.

If the private push key file (`.orbit-secrets/vapid-private-key`) is lost or
empty, Orbit cannot be started or recreated (a running app keeps its own copy until then), and Repair reports it but never makes a new one:
the key is half of a pair whose other half is worked out from this file, and
`VAPID_PUBLIC_KEY` in `.env-orbit` only records it. If you kept a copy of the secrets folder, put the file back with
mode 600 and nothing else changes. With no copy, run
`bash scripts/configure.sh`, which makes a new pair and records both halves,
then update. Orbit works out the public key from the private key file each
time it starts, so a restart before the update loads the whole new pair. No
stored data is lost, but every browser's push subscription stops working
until that browser subscribes again.

In the table, "Orbit" means the Orbit container, which also runs the
notification scheduler; there is no separate worker. A "digest" is a build's
fingerprint: it identifies one exact build and nothing else. The "document
key-encryption key" is the master key that protects each document's own key.

| Variable | Used by | Purpose | Example value |
| --- | --- | --- | --- |
| `APP_URL` | Orbit | The address people use in the browser; also used for cookies and request checks. Use HTTPS except on loopback. | `https://orbit.example.com` |
| `ORBIT_AUTH_OIDC` | Orbit | `true` turns on sign-in through an identity provider and makes the `OIDC_*` settings required. While `false`, those settings may stay filled in and are ignored. | `false` |
| `ORBIT_IMAGE` | Compose | Exact `registry/repository@sha256:...` identity for pulled deployments. Repository build scripts supply a revision-specific local tag instead. | `ghcr.io/tomlawesome/orbit@sha256:<64 lowercase hexadecimal characters>` |
| `ORBIT_PREVIOUS_IMAGE` | Installer | The build the containers were running when the installer last updated this file; lets an update that stopped part-way be run again. Written by the installer; never edit it. | `ghcr.io/tomlawesome/orbit@sha256:<64 lowercase hexadecimal characters>` |
| `COMPOSE_PROJECT_NAME` | Compose | The Compose project name the installer recorded. Written by the installer; do not edit it after installation. | `orbit` |
| `ORBIT_CONFIG_APPLIED_VERSION` / `ORBIT_CONFIG_APPLIED_DIGEST` | Installer | The version and build fingerprint that last checked this file. Written by the installer; never edit them. | `v0.3.0` / `sha256:<64 lowercase hexadecimal characters>` |
| `ORBIT_CONFIG_SCHEMA_VERSION` | Installer | The layout version of `.env-orbit` itself. Written by the installer. | `1` |
| `ORBIT_LOG_LEVEL` | Orbit | How much the log says: `error`, `warn`, `info` or `debug`. Document content, file names and recipients are never logged. | `info` |
| `ORBIT_LOG_FORMAT` | Orbit | `text` or `json`, for a log collector. Both carry the same fields. | `text` |
| `COMPOSE_PROFILES` | Compose | Optional services to run: `processing` for the document text reader, `ai` for the private model server, or both. Empty runs the standard stack. | `processing,ai` |
| `ORBIT_BIND_ADDRESS` | Compose | Host interface that publishes Orbit. Use loopback when a reverse proxy is on the same host. | `0.0.0.0` |
| `ORBIT_PORT` | Compose | Host TCP port mapped to container port 3000. | `3000` |
| `ORBIT_TRUSTED_PROXIES` | Orbit | The reverse proxy in front of Orbit, named so that Orbit can tell visitors apart. Comma-separated IP addresses or ranges, at most 32; no range wider than `/16` (IPv4) or `/64` (IPv6); no host names. Unset or empty means no proxy is named, and wrong passwords are not limited by address. A value Orbit cannot read is reported and ignored. It is not in the generated `.env-orbit`; add it only after reading [Putting Orbit behind a proxy](#putting-orbit-behind-a-proxy). | `192.0.2.10` |
| `ORBIT_MEMORY_LIMIT` | Compose | Memory limit for the Orbit application container. It must cover the memory that cannot be reclaimed while checking or importing a maximum-size archive: the app's own memory plus the archive scratch file, the 256 MiB quarantine space (about 350 MB for the import check and 700 MB to import, measured on 2026-10-31 with four 50 MB documents; #1566), and Node's own overhead; 2 GB is the default, which fits that with room to spare, so raise it (for example to `3g`) only on a large household. Exporting one peaks near 0.25 GB. Node's heap is set to 70% of the limit automatically, unless `NODE_OPTIONS` sets `--max-old-space-size`. | `2g` |
| `SESSION_SECRET` | Orbit | Direct session-signing secret. Leave empty when `SESSION_SECRET_FILE` is set. | `<64-character-random-hex>` |
| `SESSION_SECRET_FILE` | Orbit | File containing the session-signing secret. The Compose stack sets this to `/run/orbit-secrets/orbit-session-secret`. | `.orbit-secrets/session-secret` |
| `SESSION_TTL_SECONDS` | Orbit | How long a sign-in lasts, in seconds. | `604800` |
| `DOCUMENTS_ROOT` | Orbit | Where encrypted documents are kept inside the container. | `/var/lib/orbit/documents` |
| `DOCUMENTS_QUARANTINE_ROOT` | Orbit | Temporary holding area for an upload while it is scanned; Compose supplies a private 256 MiB in-memory folder that disappears on restart; it must hold two uploads at the 100 MiB size-limit ceiling, and a member who finds it full is told to try again shortly. | `/tmp/orbit-document-quarantine` |
| `ORBIT_ARCHIVE_SCRATCH_DIR` | Orbit | Where an archive being checked before import, or imported, is decrypted. Compose sets this to `/tmp/orbit-archive-scratch`, a private 320 MiB in-memory folder, so decrypted data never reaches the host disk; without it Orbit uses the system temporary folder. | `/tmp/orbit-archive-scratch` |
| `ORBIT_ARCHIVE_SLOT_WAIT_MS` | Orbit | How long, in milliseconds, an archive check or import whose upload is already stored waits for another household's archive to finish before it is answered "busy, try again" (#1792). A positive whole number. | `600000` |
| `DOCUMENT_KEK` | Orbit | Direct 32-byte hexadecimal document key-encryption key. Leave empty when the file form is used. | `<64-character-random-hex>` |
| `DOCUMENT_KEK_FILE` | Orbit | File containing the document key-encryption key. Compose mounts the generated file at `/run/orbit-secrets/orbit-document-kek`. | `.orbit-secrets/document-kek` |
| `DOCUMENT_KEK_NEXT` / `DOCUMENT_KEK_NEXT_FILE` | Orbit | Second document key-encryption key, held alongside the first only while a key rotation is in progress (#954). Set only via the `docker-compose.kek-rotation.yml` overlay — see "Rotating the document key-encryption key" in `docs/administrator-operations.md`. | `<64-character-random-hex>` |
| `DOCUMENT_MAX_BYTES` | Orbit | Largest upload accepted, in bytes, until an administrator sets their own limit under Administration → Documents → Limits, "Largest document" (1 to 100 MiB, no restart). "use the default" there goes back to this value. Allowed: 1048576 to 104857600. | `52428800` |
| `DOCUMENT_HOUSEHOLD_QUOTA_BYTES` | Orbit | Most document storage one household may keep. | `5368709120` |
| `DOCUMENT_INSTANCE_QUOTA_BYTES` | Orbit | Most document storage the whole instance may keep. | `21474836480` |
| `DOCUMENT_RETENTION_DAYS` | Orbit | Days a deleted document can still be restored before it is purged for good. | `30` |
| `DOCUMENT_SCAN_RECOVERY_RETENTION_HOURS` | Orbit | Hours a held upload is kept, encrypted, once the malware scanner answers again, before it is discarded unscanned. It never runs out while the scanner cannot be reached. | `24` |
| `DOCUMENT_SCAN_MODE` | Orbit | `required` holds new uploads, unscanned and unavailable, while ClamAV cannot be reached and scans them when it is back; `disabled` skips scanning and shows a permanent warning. Set it with `scripts/configure.sh --set-scanner on` or `off`, which also keeps `docker-compose.scanner-off.yml` in `COMPOSE_FILE` in step; see "The private virus scanner". | `required` |
| `CLAMAV_HOST` | Orbit | Private Compose hostname of the ClamAV daemon. | `orbit-clamav` |
| `CLAMAV_PORT` | Orbit | Private ClamAV daemon port; do not publish it on the host. | `3310` |
| `CLAMAV_TIMEOUT_MS` | Orbit | Longest a malware scan may take per upload. | `30000` |
| `CLAMAV_MEMORY_LIMIT` | Compose | Memory limit for the scanner container. | `4g` |
| `TIKA_URL` | Orbit | Private address of the document text reader, when the `processing` profile is on. | `http://orbit-tika:9998` |
| `TIKA_TIMEOUT_MS` | Orbit | Longest the text reader may take per document. | `45000` |
| `TIKA_MEMORY_LIMIT` | Compose | Memory limit for the text reader container. | `1g` |
| `OLLAMA_MODEL` | Orbit and Compose | The local model the private model server uses and the pull helper fetches. | `<a-local-model-name>` |
| `OLLAMA_MEMORY_LIMIT` / `OLLAMA_CPUS` | Compose | Memory and CPU limits for the model server. | `6g` / `2.0` |
| `OLLAMA_MAX_QUEUE` / `OLLAMA_KEEP_ALIVE` | Compose | Most requests the model server queues, and how long it keeps a model loaded after use. | `8` / `0` |
| `KEEP_ALIVE_TIMEOUT` | Orbit | Seconds Orbit keeps an idle connection open. It must stay longer than your reverse proxy's idle timeout for upstream connections (Caddy 120 s, Traefik 90 s, nginx `keepalive_timeout` 60 s), so the proxy closes idle connections and never reuses one Orbit is closing, which shows as an occasional 502. | `125` |
| `HEADERS_TIMEOUT` | Orbit | Seconds Orbit waits for a request's headers. Keep it longer than `KEEP_ALIVE_TIMEOUT`, which must exceed the reverse proxy's idle timeout. | `130` |
| `DATABASE_URL` | Orbit | Complete PostgreSQL connection URL. Leave empty when using the individual PostgreSQL settings. Backup, restore and recovery export cover only the bundled `orbit-db` database and refuse to run while this or `DATABASE_URL_FILE` is set. | `postgres://orbit:example-password@postgres:5432/orbit` |
| `DATABASE_URL_FILE` | Orbit | File containing a complete database URL instead of `DATABASE_URL`. | `/run/secrets/orbit-database-url` |
| `POSTGRES_HOST` | Orbit | PostgreSQL hostname. Compose overrides the host-local default with the database service name. | `localhost` |
| `POSTGRES_PORT` | Orbit | PostgreSQL TCP port. | `5432` |
| `POSTGRES_DB` | Orbit and PostgreSQL | Database created and used by Orbit. | `orbit` |
| `POSTGRES_USER` | Orbit and PostgreSQL | PostgreSQL role created and used by Orbit. | `orbit` |
| `POSTGRES_PASSWORD` | Orbit and PostgreSQL | Direct database password. Leave empty when the password file is used. | `<generated-random-password>` |
| `POSTGRES_PASSWORD_FILE` | Orbit and PostgreSQL | File containing the generated PostgreSQL password. | `.orbit-secrets/postgres-password` |
| `OIDC_ISSUER` | Orbit | The identity provider's HTTPS address, which Orbit also uses to discover its settings. | `https://auth.example.com/application/o/orbit/` |
| `OIDC_CLIENT_ID` | Orbit | The client ID the identity provider gave Orbit. | `orbit` |
| `OIDC_CLIENT_SECRET` | Orbit | Direct OIDC client secret. Leave empty when the file form is used. | `<provider-generated-secret>` |
| `OIDC_CLIENT_SECRET_FILE` | Orbit | File containing the OIDC client secret. | `/run/orbit-secrets/orbit-oidc-client-secret` |
| `OIDC_CALLBACK_URL` | Orbit | The exact return address registered with the identity provider. | `https://orbit.example.com/api/auth/callback` |
| `OIDC_SCOPES` | Orbit | Space-separated scopes requested during sign-in; must contain `openid`. | `openid profile email` |
| `OIDC_EMAIL_CLAIM` | Orbit | Which field of the provider's ID token holds the email address. | `email` |
| `OIDC_EMAIL_VERIFIED_CLAIM` | Orbit | Which field says whether the email is verified. | `email_verified` |
| `OIDC_NAME_CLAIM` | Orbit | Which field becomes the person's display name. | `name` |
| `OIDC_AVATAR_CLAIM` | Orbit | Optional field holding the avatar URL. | `picture` |
| `SMTP_HOST` / `SMTP_PORT` / `SMTP_SECURITY` / `SMTP_USER` / `SMTP_PASSWORD_FILE` / `SMTP_FROM` | Orbit | **Deprecated, still accepted.** Outgoing mail is set under Administration → Mail now (see [Outgoing mail](#outgoing-mail)). A complete set is copied into it once, on the first start that can read the encryption key, and ignored from then on; Update or Repair then removes them (see [Moving off the SMTP lines](#moving-off-the-smtp-lines)). | none |
| `OPERATOR_ALERT_ADDRESS` | Orbit | Where Orbit writes about its encryption key. Not a secret. While the key is missing Orbit cannot mail at all (see "Restoring the document key-encryption key"), so this address hears once the key is back. Needs sending set up; unset, Orbit only logs. Set it at install time. | `you@example.com` |
| `MAIL_IN_DKIM_DNS_SERVERS` | Orbit | Optional DNS server(s) asked only for the DKIM keys that prove who sent inbound mail, comma-separated `host[:port]` or `ip[:port]`. Unset, Orbit uses the system resolver. Set it when that resolver cannot answer TXT queries faithfully (split-horizon, filtering). The server named here is trusted for attribution: whoever answers its TXT lookups decides whose forwards are accepted, so point it only at a resolver you control. A malformed value stops mail collection (mail waits in the mailbox, nothing is deleted) and is logged as `configuration_invalid` until fixed. | `192.0.2.53:53` |
| `VAPID_SUBJECT` | Orbit | Contact address sent with browser push notifications. VAPID is the standard for browser and PWA push; it is not Pushover. | `mailto:admin@example.com` |
| `VAPID_PUBLIC_KEY` | `configure.sh` | A record of the public push key, kept by `configure.sh`; Orbit works the key out from the private key and does not read this line. | `<base64url-public-key>` |
| `VAPID_PRIVATE_KEY` | Orbit | Direct private push key. Leave empty when the file form is used. | `<base64url-private-key>` |
| `VAPID_PRIVATE_KEY_FILE` | Orbit | File containing the private push key. | `/run/orbit-secrets/orbit-vapid-private-key` |
| `WORKER_POLL_SECONDS` | Orbit | Seconds between checks of the notification queue. | `60` |
| `MAINTENANCE_TICK_SECONDS` | Orbit | Seconds between checks for a scheduled maintenance notice that is due. Maintenance begins at its scheduled time regardless; this only records the change. | `30` |
| `NOTIFICATION_MAX_ATTEMPTS` | Orbit | Delivery attempts before a notification is marked failed. | `5` |
| `MIGRATE_ON_START` | Orbit | Applies pending database migrations at startup. Compose always sets this to `true`, so a value in `.env-orbit` has no effect. | `true` |
| `WORKER_ENABLED` | Orbit | Runs the notification scheduler inside the application container. Compose always sets this to `true`, so a value in `.env-orbit` has no effect. | `true` |
| `DRIZZLE_MIGRATIONS_PATH` | Orbit | Directory containing versioned SQL migrations. | `drizzle` |

Inbound mail (the mailbox Orbit polls for incoming statements and documents)
is not set here any more. An instance administrator sets it on the
administration screen, and Orbit stores the credential encrypted in the
database (ADR-0017). No `IMAP_*` setting is accepted.

Outgoing mail is not set here any more either: it is the Sending part of the
same Mail section ([Outgoing mail](#outgoing-mail)). The `docker-compose.mail.yml`
overlay and the `.orbit-secrets/smtp-password` file are retired. Inbound mail
is covered in [Mailbox provider operation](#mailbox-provider-operation).

For production, use HTTPS, file-backed secrets, a private PostgreSQL
connection, working identity-provider and push credentials, and sending set
up under Administration → Mail. Keep
recovery bundles somewhere other than the Docker host before storing real
household data.

Once sending works, set `OPERATOR_ALERT_ADDRESS` to an inbox you read. It is
where Orbit tells you about its encryption key (see "Restoring the document
key-encryption key"): administrators' own addresses are encrypted under that
key, so Orbit cannot read them then. The sending password is encrypted under
it too, so while the key is missing nothing can be mailed: the fault shows on
Administration and in the launcher's health check, and this address is told
once the key is back.

### Putting Orbit behind a proxy

Orbit serves plain HTTP, so every real install has a reverse proxy in front of
it. Seen from Orbit, every visitor then comes from the proxy. Orbit limits
wrong passwords by the visitor's address ([Authentication](authentication.md#limits-on-wrong-passwords)),
and it can only do that if you tell it which proxy to believe. Until you do,
wrong passwords are not limited by address, and nobody is refused because of
somebody else's.

Set `ORBIT_TRUSTED_PROXIES` in `.env-orbit` to the proxy's address, for
example `192.0.2.10`, or to a list: `192.0.2.10,192.0.2.11`. Write it without
quotes and with no comment on the same line. A proxy in a container may change
its address each time it starts. Give it a fixed address if you can. Otherwise
put the proxy and Orbit on a Docker network that holds nothing else, and name
that network's range, which `docker network inspect` shows under `Subnet`. Do
not use the network Orbit shares with its database and other services. A range may be no wider than `/16` for IPv4 or `/64` for IPv6, and
host names are not accepted. An empty entry, such as a trailing comma, makes
the whole setting unreadable. A range written with extra bits, as `ip addr`
prints it (`198.51.100.1/16`), means its whole range.

Name the address your proxy connects from. Take it from the proxy's side, never
from what Orbit seems to see: under rootless Docker, for example, every
visitor can look like the same gateway.

Your proxy must send the visitor's address in the `X-Forwarded-For` header.
Caddy and Traefik send it by themselves; nginx needs the line
`proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;`.
Orbit reads that header only for a request that comes from a named proxy. It
reads the list from the right, skips every address you named, and takes the
first one left. If the proxy adds a port, Orbit ignores it. For IPv6, have the
proxy send the address in square brackets or without a port.

Orbit reads the setting when it starts, so a change needs the same step as any
other change to `.env-orbit`. If you name a value it cannot read, Orbit still
starts and trusts no proxy. It then shows an optional configuration problem on
the administrator's operations answer, and `bash scripts/configure.sh --check`
prints a `warning ORBIT_TRUSTED_PROXIES` line without stopping an install or an
update. The line never holds the value.

Read these warnings before you set it. Orbit believes every address you name,
so a wrong entry gives a device the power to say it is somebody else.

- **Name only the proxy, or a container network that holds only it and Orbit.** Never
  name a network with people's devices on it, such as your home network. A
  device inside a named range can put any address in the header.
- **Name a proxy only if Orbit's port can be reached through that proxy alone.**
  Set `ORBIT_BIND_ADDRESS` to loopback when the proxy is on the same host. If
  visitors can reach the port directly and appear to come from a named
  address, they can forge the header. A Docker network's range includes its
  gateway, and requests to a published port can arrive from there.
- **If a CDN or another proxy you do not run sits in front of yours, leave the
  setting unset.** Its addresses would be counted as if they were visitors.

In every case the worst that a forged address can do is let somebody avoid
these limits, get another address refused for a day, or show a false address on
the sign-in approval page. It cannot sign anybody in.

What Orbit keeps is small. It holds the failures in memory only, never on
disk. A failure stops counting after 24 hours and a ban ends after 24 hours.
A sweep every 10 minutes clears what has ended from memory. A restart clears everything. There is no list of banned
addresses, and the only way to lift a ban is to restart Orbit.

#### Checking that it works

The administrator's health answer, `GET /api/admin/health`, has an
`addressLimits` entry with three fields: `state`, `reason` and `banned`.
`banned` is how many address groups are banned right now (an IPv6 `/64` counts
as one). The answer never holds an address, a range or the setting's text. The
Administration screen does not show it yet.

Orbit looks at the request for the answer first, so open the answer the usual
way, through your proxy. A request that comes around the proxy gets the state
the last request through it left.

| `state` | `reason` | What it means and what to do |
| --- | --- | --- |
| `off` | `not_named` | The setting is unset or empty. No proxy is named, so wrong passwords are not limited by address. Name your proxy to turn the limits on. |
| `off` | `unreadable` | The setting has a value Orbit cannot read, so no proxy is named. Write it as described above and run `bash scripts/configure.sh --check`. |
| `warn` | `not_seen` | A proxy is named, but nothing has reached Orbit from it since Orbit started, this request included. Either the address in the setting is not the one your proxy connects from, or you did not come through the proxy. Open the answer through your proxy and look again; if it stays, correct the address. Until then the limits do nothing. |
| `warn` | `not_forwarded` | The last request from the named proxy gave no usable address: the `X-Forwarded-For` header was missing or was not an address. Set the proxy to send it. Until then the limits do nothing. |
| `ok` | `null` | The last request from the named proxy gave an address. Orbit can tell visitors apart. |

`reason` is `null` only when `state` is `ok`. A visitor on your home network
reaches Orbit with a private address. That counts as `ok`, because the proxy
passes addresses on, but such a visitor is never counted or refused, since many
devices share one such address.

## Outgoing mail

Orbit sends invitations, setup links, sign-in approvals, reminders and address
checks. How it sends is set in one place: **Administration → Mail**, the
**Sending** part under the Mailbox part. Until it is set that part says
"Not set up. Orbit can’t send invites, reminders or address checks yet.",
reminders wait in the queue without using up their attempts, and
they go out on the first cycle after sending is set.

Outlook.com, Hotmail and Microsoft 365 mailboxes are not supported for the
relay: Microsoft refuses password sign-in for IMAP and SMTP, and Orbit does not
offer the OAuth2 app registration that would replace it.

Choose **set up sending** (later **change sending…**) and pick what Orbit
sends through:

- **the mailbox account**: the same account and password as the mailbox
  above, so there is no second password. Orbit submits on port 587 with
  STARTTLS: to the mailbox's own host, or to `smtp.gmail.com` for the Gmail
  profile. Set up the mailbox first.
- **another account**: a separate provider. Enter its mail server, port,
  security (STARTTLS, usually port 587, or TLS, usually port 465; plain text
  is not supported), user name and password.

Both need a sender name and sender address: the `From` Orbit writes, as
`Name <address>`. **check and save** signs in to the server **before**
anything is stored. If the server refuses the sign-in or cannot be reached,
nothing is saved and what was there before keeps working. The password of
another account is stored encrypted under the document key, in the same
table as the mailbox password, and is never shown again; a planned key
rotation rewraps it with everything else.

The Sending part says how it is in one line, including when mail was last
sent. Under **Connection details** it shows **Sends as**, **Through** (which
account), **Server** (host and port), **User name**, **Password** (the
mailbox's, or who set it and when) and **Last test**. **test outgoing mail**
signs in without sending anything.

### Moving off the SMTP lines

Before this version outgoing mail was the `SMTP_*` lines in `.env-orbit`, with
the password in `.orbit-secrets/smtp-password` mounted by the
`docker-compose.mail.yml` overlay. On the first start of this version that can
read the encryption key, Orbit copies a complete set of those lines into the
Sending part, password encrypted, once. It never copies over sending set on
the screen, and from then on it does not read the lines at all. Sending then
says "These settings were copied from .env-orbit on <date>. The SMTP lines in
that file can go now."

Update or Repair does this. Check that the Sending part shows the account you
expect and run **test outgoing mail**; then the next `./update.sh` retires
them, or `bash scripts/repair.sh --execute --safe-only` does when you choose
its safe batch (the plan lists it as `retire-smtp-lines`, for the finding
`smtp-lines-retirable`). Either one first asks Orbit, inside its container,
whether outgoing mail is in its own Mail settings, and acts only when it is:

1. It copies the lines it is about to remove or change from `.env-orbit`
   into an undo copy in a dated folder only you can read (Update:
   `orbit-install-backups/<date>/`; Repair:
   `orbit-install-backups/<date>-repair/`, with the overlay, named when it
   runs). The copy holds only the `SMTP_*` lines, never `SMTP_PASSWORD=`,
   and a `COMPOSE_FILE` line naming `docker-compose.mail.yml`; no other line
   of `.env-orbit` is copied. It then rewrites `.env-orbit` without the
   `SMTP_*` lines and without `docker-compose.mail.yml` in `COMPOSE_FILE`.
   Commented lines and every other line stay as they were.
2. It restarts Orbit on the rewritten file (`up -d --no-build`) and waits until
   it is ready.
3. It deletes `docker-compose.mail.yml` and `.orbit-secrets/smtp-password`. The
   password file is deleted, never copied, so it cannot be restored from any
   backup: Orbit keeps the password, encrypted, in its Mail settings.

Update then prints: "Outgoing mail: SMTP credentials were migrated to Orbit's
mail settings. They were removed from .env-orbit and deleted from the secrets
folder." It then asks Orbit once more; when Orbit still confirms outgoing
mail, the undo copy, its folder when nothing else is in it, and
`.orbit-smtp-retirement` are removed in the same run. When it cannot confirm,
they are kept, one line names the copy and says why, and the next run asks
again and removes them. If a step is interrupted, the next run picks up where it stopped (the
file `.orbit-smtp-retirement` records how far it got), and the password file
stays until Orbit has restarted without it. When Orbit holds no outgoing mail
settings yet, runs an older image, or cannot be asked, nothing is changed and
nothing is printed. A later update lays `docker-compose.mail.yml` again with
the other deployment files; with nothing naming it, it is unused.

Any set the old version could send with is copied as it was, `SMTP_FROM`
included (with no `SMTP_FROM`, Orbit sends as `Orbit <orbit@localhost>`, as
before). A set it could not send with either (a host with no user, a missing
password file, a port out of range) is not copied: the start logs one line
saying the lines are incomplete and ignored, nothing else stops, and Sending
says the SMTP lines in .env-orbit could not be copied, so set sending up there.
If the key cannot be read at that start, Sending and the log say so, and the
copy waits for the first start that can.

### Old undo copies

Earlier releases left their undo copies behind: dated folders in
`orbit-install-backups/` (`<date>/`, `<date>-repair/`, with `-2` to `-9`
when a name was taken), some holding a full copy of `.env-orbit`, secrets
included. An update never removes them silently. It lists each one on
stderr with its path, date and size, and removes them only when you ask.

A folder is offered only when it holds nothing but the installer's and
`repair.sh`'s undo-copy files (`.env-orbit`, `docker-compose.mail.yml`,
`.orbit-smtp-undo`, `.env-orbit.smtp-copy.tmp`, and the temporary files a
stopped `repair.sh` or install run can leave, `.env-orbit.smtp-copy.XXXXXX` and
`docker-compose.mail.yml.smtp-copy.XXXXXX`), all plain files. A dated
folder holding anything else, a sub-folder or a link is listed as "not
removed" and left alone, even when nothing else is listed: it may hold an old
copy of `.env-orbit`. With only such folders there is no question and no
hint. The update's own folder is never offered, and
neither is a copy the SMTP retirement still needs (one named by
`.orbit-smtp-retirement`, or a marked copy while the retirement is still
due). `moved/`, `engine/` and `originals/`, recovery bundles, `backup.sh`
archives and anything outside `orbit-install-backups/` are never touched.
While an update is unfinished, its dated folder holds `update-record`, the
record of how far it got, and `files/`, its copy of the files it replaced
(`.env-orbit` and `.orbit-secrets/` among them), which a rollback puts back;
both go once the update is healthy or rolled back, and a folder with an
`update-record` in it is never offered. When a later update sets a stopped
update's record aside as `update-record.stopped`, that folder, with its
`files/` and `update-added/` (no link anywhere inside), is offered with the
other undo copies.

- **On a terminal** (the terminal can be opened and the update's messages
  go to it), after the list the update says plainly that removing them is
  permanent and CANNOT be undone, then asks `[yes/N]`. Only `yes`, typed
  exactly, removes them, one line per folder. Enter, end of input or any
  other answer keeps them.
- **Unattended** (no terminal, messages sent to a file, or the launcher's
  prompts), the update lists them, removes nothing, and prints one line on
  how to remove them.
- **`ORBIT_REMOVE_OLD_UNDO_COPIES=yes ./update.sh`** removes them without
  asking. Only the exact value `yes` counts. It still lists them and still
  says it CANNOT be undone.

A folder that cannot be deleted completely is named as "could not be fully
removed"; the update still succeeds.

When there are no dated folders, nothing is printed. Either way the
update's result and exit code are the same. Removal is an ordinary delete:
on an SSD or a journaled file system that is at best NIST SP 800-88 "clear",
not sanitisation of the disk.

## Mailbox provider operation

Mailbox ingestion is optional. An installation that does not use mail runs the
base `docker-compose.yml` without mail secret files.

**The mailbox is not container configuration.** Since ADR-0017 an instance
administrator sets it under Administration → Mail, and Orbit stores the
password encrypted in its own database under the document key. No `IMAP_*`
environment variable is accepted any more; one left in `.env-orbit` fails the
configuration check as a setting Orbit does not know ("`.env-orbit` has
`IMAP_HOST`, which is not an Orbit setting"): delete the line and rerun the
update. Outgoing mail is set in the same section; see
[Outgoing mail](#outgoing-mail).

To configure inbound mail:

1. Sign in as an instance administrator, open **Administration → Mail**, and
   under **Mailbox** press **set up the mailbox**. Enter the mail provider
   (Mailcow, Gmail or Something else), the mailbox's address and password, and
   the mail server. Under "More settings, already filled in" are the port, folder,
   name on its certificate, how often to check (in seconds) and the header
   naming the first recipient. Press **check and save**.

   ![The mailbox form under Mail: provider choice, the mailbox's address and password, the mail server and a closed "More settings, already filled in" line, with "check and save" and "cancel" buttons](images/admin-mailbox-settings-form.png)

2. Orbit connects to the provider and signs in **before** it stores anything.
   If the provider refuses, whatever was there before is untouched and no part
   of the password is stored; only a successful check commits it.

3. On Mailcow, open the relay mailbox's own page: in the Mailcow admin
   page's list of mailboxes, use the relay mailbox's login button (or sign in
   to Mailcow as that mailbox). From the **Mailbox** menu choose **Settings**,
   and set the top setting, **Set handling for tagged mail**, to **Do
   nothing**. Then open **More for
   the mailbox** and choose **Run the setup check**. Mailcow's default files plus-addressed mail into a
   subfolder that Orbit never reads (see below), and the probe reports
   `not_delivered` until this is changed.

Two things are worked out from the account address rather than entered: the
collection domain, and the base local part every member's relay address is
built on. Relay addresses are plus-addresses of that account
(`account+<code>@domain`), so it must be an address the provider delivers
sub-addressed mail to.

Mailcow files sub-addressed mail into a subfolder named after the tag, by
default, through the mailbox's **Set handling for tagged mail** setting. Orbit reads only the
folder set in the mailbox form (`INBOX` by default), so on Mailcow
forwarded mail can arrive where Orbit never looks, and nothing says so. Set
that setting to **Do nothing** under the relay mailbox's **Mailbox ›
Settings** (step 3 above). With the Mailcow
profile, a setup probe that finds its test message not delivered names this
setting first.

The alias key, which Orbit uses to make each member's relay address, is
generated at first setup, stored encrypted alongside the password, and never
shown to anyone, members included. Changing the account address generates a
new alias key, which changes every member's relay address; correcting a host,
port or folder does not.

**Forward, do not redirect.** The only supported way to use a relay address is
for a member to forward mail to it from their own mailbox. A redirect keeps the
original sender's address, so the message looks to Orbit as though somebody
else sent it, matches nobody, and is deleted. Handing a relay address to a
supplier, a bank or a web form is unsupported for the same reason. Tell members
this when you tell them the relay exists.

Orbit matches a forwarded message to a member by the address it was sent from,
and only when the message carries a DKIM signature from the sender's own domain
(or a parent of it) that Orbit verifies itself, against the key that domain
publishes in DNS. That signature is the only evidence. Your provider's
`Authentication-Results` header is not read: on a self-hosted server another
account on the same host can write one claiming anything, and nothing strips
it. There is nothing to enter, for any provider; the trusted authserv-id
setting older versions asked for is gone, and a value saved by one is ignored.
A forward without a valid signature is never attributed to anyone: guessing
would be the guess an attacker gets to use. When its From is a member's
verified sending address, it is filed in that member's inbox as "not kept",
with nothing of its content, the message is deleted, and the member is told
through the ordinary inbox notification, at most once a day (anyone can forge
an address). While they have paused collection they are told nothing and no
inbox entry appears; the message is still deleted. Either way the **your relay** tab
of their Settings shows that their last forward was unsigned. Any other unsigned message is
matched to nobody.

A member may list up to five sending addresses. A signed forward from an extra
address they have not checked yet is held in their inbox: it can be read but
not added ("Please verify sending address"), and the check email goes to that
address again unless one sent in the last 24 hours is still good. Checking the
address makes the mail addable; removing the address, or the 14-day sweep of
an address never checked, lets the held mail expire. The sweep removes an
unchecked address once 14 days have passed and no check link is still good (a
link sent in the last day defers removal until it lapses, at most 24 hours; it
never restarts the 14 days). No check can be sent once the 14 days have passed,
so an unchecked address is gone at the latest 15 days after it was added. An
address another member has already checked can be listed like any other; its
check is counted but never sent, so nobody learns which addresses are in use.
An unchecked address
listed by two or more members holds mail for nobody. A member gets at most one
check email a minute and five a day, however they add, remove or re-add
addresses.

Gmail, Outlook and every mainstream mail server DKIM-sign their users' mail by
default, including a member's forward from the same server that hosts the
relay mailbox. A self-hosted server that does not sign its own users' mail must
start doing so, or those forwards go unmatched. A member whose sending domain
publishes no DKIM key at all cannot be matched.

Checking a signature needs a DNS lookup from the Orbit host. When that lookup
cannot be answered (the resolver is down, not "no key published"), the message
is held and tried again with a back-off for about three and a half hours.
If it still cannot be checked, Orbit deletes it, keeps nothing of it, and
sends nothing to the address it claims to be from; the member that address
belongs to is told in their inbox, the usual way, that a forward could not be
checked, was not kept, and should be sent again. A DNS fault at the Orbit host
therefore delays all forwarded mail, and a long one loses it to a resend.

A message Orbit cannot match to a member is deleted from the mailbox, and
nothing is kept for you or anyone else to look at. The sender is told once, and
only when a signature from their own domain verified: never a mailing list, never an
autoresponder, never twice in a day, and never quoting what they sent.

Each member can pause their own collection from the same page. While they are
paused, mail addressed to them is recorded as having arrived and nothing else
happens to it: no attachment is fetched, nothing is stored, and they are not
told. Turning it back on prepares everything that was waiting, once. A held
message expires on the same schedule as any other, after which it lives only in
the provider mailbox. One member pausing changes nothing for anybody else.

What you see of any of this is a count. The operations view reports how many
receipts sit in each state, including held and unattributed, and never whose
they are or what address they came to.

Members rotate their own relay address from the **your relay** tab in
Settings, and one member
rotating changes nothing for anybody else. The one exception is an emergency:
you can replace the alias key for the whole instance, which changes every
member's address at once. Choose how long the old addresses keep collecting,
anything from none at all up to 90 days, and mail already on its way arrives
at the old address until that runs out. Everything else about rotation belongs
to the member, not to you: you can see that a rotation happened and who did
it, never the address itself.

**Largest mail message.** Mail has its own size limit, set apart from the
upload limit, under **Administration → Mail**, in the Mailbox part's
**Connection details** ("Largest message", then **change…**):
from 1 MB to 50 MB, 25 MB by default. It bounds the whole message as the
provider stores it, the set of its attachments and each attachment. A message
larger than this is refused and not read: its sender's inbox shows it as too
large to collect, and a stranger's is deleted. A change applies from the next
poll, with no restart. An attachment the mail limit accepted is filed when its
member approves it, even if it is larger than the upload limit, which never
applies to mail; an export carries such a document, and importing it does
not re-check the upload limit or the page cap either. Set the mail limit no higher than the
upload limit if one number should bound both. Each collected message takes about six times the limit
in memory while it is read, so 50 MB costs about 300 MB at that moment. An
upload limit set below 25 MB before this version carries over as the mail
limit; a `DOCUMENT_MAX_BYTES` below 25 MB set only in `.env-orbit` does not,
and mail goes back to 25 MB until you set it here.

**Exports kept.** How long, how many and how much of the households' archive
exports Orbit keeps is set under **Administration → Documents → Limits**, on
the "Exports kept" row (#1792), with no restart. **Keep for, in hours** is how long each export stays ready to
download: 1 to 720 hours, 6 by default. A shorter time applies to exports
already written, counted from when each was written, so some may become
unavailable at once and are removed within a minute; a longer one brings back
nothing already removed. **Kept per system** is how many live exports one
household keeps: 1 to 10, 2 by default; writing one more replaces that
household's oldest. **Space for all of them, in GB** bounds every household's
exports together: 1 to 102 400 GB, by default twice the household document
quota rounded up to whole GiB (10 GB at the default 5 GiB quota), never less
than 1 GB, and it follows the quota until you set your own. When a new export takes the total past it,
Orbit removes exports until it fits: those already downloaded first, oldest
first, then those not yet downloaded, oldest first, never the new one. An
export larger than the whole space on its own is refused. **use the
default** goes back to all three defaults. The history shows "Archive
replaced by a newer one" (`portable_archive_replaced`) for an export a
household's own newer one replaced, and "Archive removed to make room"
(`portable_archive_evicted`) for one the space limit removed.

When the container starts it copies the mounted Compose secrets into a
private in-memory folder that disappears when the container stops, gives them
to Orbit's unprivileged runtime user, sets mode `0400`, then drops root. The
application reads only the `/run/orbit-secrets/...` copies. A secret that is
missing, partial, empty, a symbolic link, oversized, or given both directly
and as a file stops startup.

SMTP and IMAP are checked separately, each with certificate and hostname
validation. SMTP supports required STARTTLS or implicit TLS; plain text and
opportunistic downgrade are not supported. IMAP uses implicit verified TLS on
the port you configured; it does not assume a provider uses only the default
port. Polling cannot begin until both current configurations pass their
checks. If a provider is down at startup, mailbox ingestion is degraded and
retryable while core records, the durable cursor (Orbit's record of how far
through the mailbox it has read), existing private drafts and cleanup
obligations stay available.

The administrator operations view shows only these mailbox states:

| State | What it means for you |
| --- | --- |
| `not_configured` | Required provider or alias configuration is absent. |
| `disabled` | Polling is intentionally off; existing state is kept. |
| `verification_pending` | The current configuration has not yet passed both provider checks. |
| `available` | Both provider checks passed and polling may run. |
| `provider_unavailable` | A bounded provider connection or sign-in check failed. |
| `unsafe_input` | The configuration is malformed or contradicts itself. |
| `credential_locked` | The stored password could not be decrypted under the current key (ADR-0017); polling is stopped until an administrator re-enters it. |
| `retrying` | A content-free notification is waiting for a bounded retry. |
| `exhausted` | A content-free notification reached its attempt limit. |
| `retention_backlog` | Private staging cleanup needs your attention. |

#### Provider unavailable

`provider_unavailable` is two checks in one word. The screen says which half
failed, under **Run the setup check**: **Outgoing mail failed** (the SMTP
server that sends notifications) or **Incoming mail failed** (the IMAP
mailbox), then "The server log says why." The Orbit log has one warning per
failed check: `mail.smtp.verify` for outgoing mail, `imap.verify` for incoming
mail, with a `reason` from the list below. It never holds a host name, a
password or the provider's own message.

| `reason` | What to check |
| --- | --- |
| `dns_failed` | The host name does not resolve from the Orbit container. Check the spelling, then DNS from the host. |
| `connection_refused` | Nothing is listening on that host and port, or a firewall refuses it. Check the port and that the mail service is running. |
| `timeout` | The host did not answer in time. Check the route and the firewall between Orbit and the mail server. |
| `tls_certificate` | The server's certificate is not trusted: self-signed, expired or an incomplete chain. Install a certificate from a recognised authority. |
| `tls_hostname` | The certificate is for a different name. Set the TLS server name to the name on the certificate. |
| `auth_rejected` | The server refused the sign-in. Check the account and password; some providers need an app password. |
| `starttls_unavailable` | The server did not offer STARTTLS on that port. Check the port and the connection security setting. |
| `other` | The failure did not fit the classes above. Run the mailbox test again and check the mail server's own log. |

Verification and retry actions need a signed-in instance administrator,
same-origin CSRF proof, and responses that are never cached. They never return
recipients, aliases, filenames, message or document content, hashes, storage
identifiers, credentials or raw provider errors. Being an administrator does
not give you access to a user's private receipt, draft, staged attachment or
their review page.

What the mailbox settings show, and only this: host, port, account
address, folder, TLS server name, provider profile, envelope-recipient header,
poll seconds, verification state and time, who set the credential and when,
the *shape* relay addresses take ("Addresses look like"), and the bounded health words above. It never
shows the mailbox password, the alias key or any member's relay address. None
of those can be read back at all.

Mailbox notifications are durable, claimed by one worker at a time, safe to
create more than once, and bounded on failure. Their generic body contains no
source content and links only to `/?open=inbox` on the configured HTTP(S)
application origin. The link still needs sign-in and cannot approve, attach or
write anything. SMTP is at-least-once: if a provider accepts a message just
before Orbit loses its completion update, the next attempt can send the
generic notification twice.

### Disable, restart, and credential rotation

All of these are actions under **Administration → Mail**. **test this
mailbox** and, while paused, **resume** are buttons on the Mailbox card itself;
the other mailbox actions listed here are in **More for the mailbox**. None
needs a redeploy, and none is a container setting.

- **Pause collecting** stops new polling and keeps everything: the mailbox
  cursor, receipts, private drafts and staging are untouched, exactly as the
  old `IMAP_ENABLED=false` kept them. While paused, Mailbox says "Paused. Mail
  is waiting in the mailbox." and shows a **resume** button, which picks up from the durable cursor.
- **test this mailbox** re-runs the bounded TLS and sign-in check against the
  stored password and records the outcome as a bounded word.
- **Run the setup check** sends one message from the instance to a plus-address
  of the mailbox and watches for it to come back. It answers `delivered` when
  the message arrived with its envelope recipient intact, the only state in
  which mail can be matched to a member. It tells the two failures apart:
  `delivered_without_recipient_header` means the provider delivers
  sub-addressed mail but strips the envelope recipient, and `not_delivered`
  means it does not deliver it at all. Orbit removes its own probe message
  from the mailbox.
- **Change the mailbox password** takes the new password, proves it against the provider
  first, and only then swaps it in. The new encrypted row becomes active and
  the old one is deleted in the same transaction, so a rotation never leaves a
  spent password behind, and a refused one leaves the previous password
  working.
- **Remove the mailbox password** deletes the stored password and switches ingest off.
  The host, account and folder stay, and so do the cursor, receipts, drafts
  and staging. It is refused (409 `sending_uses_mailbox`) while outgoing mail
  is sent through the mailbox account, because reminders and the sign-in
  second factor depend on that credential; choose another sending account under
  Sending first, then remove it. A refused removal changes nothing.
- A routine restart re-checks the current provider settings before polling
  and resumes through the durable cursor and leases. Re-enabling after a
  restart or provider outage uses the kept cursor and receipt identities; it
  must not create a second draft or delivery for mail already recorded.
- Change the sending password with **change sending…** under Sending; it is
  signed in with before it replaces the old one. Never put a credential in a
  command, screenshot, issue, log or acceptance record.

If the document key is replaced **without** rewrapping (a recovery-bundle
import, or repair regenerating `document-kek` when no document volume is
kept) the stored mailbox password can no longer be decrypted. Mail-in reports
`credential_locked`, polling stops, and you re-enter the password on the same
screen. That is acceptable for those two paths because a mailbox password can
be fetched again from the provider; documents and encrypted metadata cannot.
Both paths are a wholesale key *replacement*, not a rotation, and neither
keeps the old key for a rewrap to use. An ordinary planned rotation is
different (see "Rotating the document key-encryption key" below) and leaves
every credential, document and encrypted field readable throughout.

## Exporting a recovery bundle

Orbit does not export a recovery bundle for you. If `DOCUMENT_KEK` is ever
lost with no bundle to recover it from, every document, all encrypted
metadata and, once account addresses are encrypted, every stored address are
gone for good, by design (see "Restoring the document key-encryption key"
below). Making a bundle is a deliberate step, and one every deployment should
take before it holds real data:

```sh
bash scripts/backup.sh
bash scripts/export-recovery-bundle.sh backups/orbit-<timestamp>.tar
```

Run them from the deployment directory. Each runs the Orbit engine's own
command (`orbit backup`, then `orbit export-recovery-bundle <backup.tar>`)
inside the deployment, as a one-off container on the app service, so the host
needs Docker with Compose v2 and nothing else.

`export-recovery-bundle.sh` asks for a passphrase of your choice twice, then
locks the live `DOCUMENT_KEK` under it (the passphrase is stretched with scrypt
and the key encrypted with AES-256-GCM) and packages it with the backup you
just made into one file, `orbit-recovery-<timestamp>.tar`.

Keep its two parts apart: the bundle file on storage separate from this
instance, and its passphrase in a password manager or on paper — never both
together. That separation is what stops anyone who gets hold of the file alone
from being able to use it.

The administration screen shows a "No recovery bundle saved" row, in amber
in the "Needs you" box at the top, until a bundle has been recorded, and again
after every `DOCUMENT_KEK` rotation, because a bundle wrapped under the
previous key can no longer recover the current one. Its **how to save one**
button opens this section. The row is a reminder, not a gate: it never blocks
use of the instance, and it clears the moment `export-recovery-bundle.sh`
completes. Any administrator can hide it for themselves (press **hide**, then
**hide it** to confirm, or **keep it**); it stays away until the next
completed key change brings it back, unless a bundle has been recorded by then.

![The amber "No recovery bundle saved" row in the "Needs you" box, with its "how to save one" button and "hide" link](images/admin-no-recovery-bundle.png)

To use a recovery bundle, run `bash scripts/import-recovery-bundle.sh
<recovery.tar>` (it asks for the passphrase, then for `IMPORT RECOVERY`, then
for `RESTORE`) and see "Restoring
the document key-encryption key" below. The import also works when the
deployment's key file in `.orbit-secrets/document-kek` is gone: the bundle
brings its own key.

## Restoring the document key-encryption key

An instance that starts with no usable key is **locked**, not damaged
(#1405, ADR-0024 amendment). That covers a `DOCUMENT_KEK` that is missing,
unreadable, malformed or set both directly and as a file, and a key that is
not the one this database was written under: Orbit opens its own instance key
with the key it holds once at startup, and a key that will not open it is the
wrong key. Nothing is lost and nothing is overwritten. While locked:

- every dynamic screen answers 503 with one page: "locked — back once the key is
  restored", that nothing is lost, that an administrator has to fix it on the
  server, the instance's public contact address when one is set, and that the
  details are in the container log. The static pages
  `/login`, `/logout` and `/auth/error` are plain files and still load with a
  200; the sign-in page then moves the reader to the locked page;
- every API answers `503 {"error":"encryption_key_unavailable"}`, and nobody
  signs in by any method, administrators included; signing out still works.
  The exceptions are `/api/health` (below) and `/api/auth/availability`, which
  the sign-in page reads to learn that the instance is locked;
- `/api/health` answers 200 `maintenance`, so the container stays healthy and
  is not restarted: a restart cannot fix the key;
- only the scheduled-maintenance worker runs; reminders, documents and mail
  wait for the restart;
- the container log has one line, `encryption.key state=blocked
  reason=key_unavailable`, naming the fault (for a wrong key, the key id
  Orbit holds and the key id the database was written under), and a line for
  each refused sign-in;
- nothing is mailed: the sending password is encrypted under the same key.
  The fault shows on Administration and in the launcher's health check, and
  when `OPERATOR_ALERT_ADDRESS` and sending are set, that address gets one
  mail when the key is back, saying what was wrong. Unset, the log is the
  only record.

`bash scripts/repair.sh --check` already names a missing host key file; the
container log line and the locked page are how you recognise the state from
the outside.

A household's own key wrapped under a key the instance does not hold is the
narrower case: members see "locked — safe, but unreadable right now" at the
field and a paused edit panel, and the administration screen shows one
"Encrypted details are locked" row in the "Needs you" box, with how many items
and mail messages are waiting and a **how to restore the key** button that
opens this section. No count and no detail of the key reaches a member, and Orbit
never says the data is gone, because it is not.

![The red "Encrypted details are locked" row in the "Needs you" box, naming the items and mail messages that can't be read, with its "how to restore the key" button](images/admin-encrypted-details-locked.png)

To restore it, put the same key back where the deployment expects it and
restart the exact deployed image:

1. Confirm which key this database was written under. Every encrypted row
   records its own `key_id`, and the startup log names the key id Orbit is
   holding. A key that is not the one that wrote them leaves everything locked
   exactly as it was. A wrong key can never damage a value, because
   decryption refuses rather than guesses.
2. Restore the key file from your copy of the secrets directory, with
   owner-only permissions:
   ```sh
   install -m 0600 /path/to/your/copy/document-kek .orbit-secrets/document-kek
   ```
3. Restart the deployment:
   ```sh
   docker compose --env-file .env-orbit up -d
   ```
   If `COMPOSE_FILE` still lists the retired mail overlay, remove it first
   ([Outgoing mail](#outgoing-mail)).
4. Confirm the container log says `encryption.key state=ready` with the key
   id you expected, that the locked page has gone, and on the administration
   screen that no "Encrypted details are locked" row remains. Nothing needs
   re-encrypting and no backfill runs, because the values were never changed.

If you have no copy of the key file but do have a recovery bundle, import the
bundle into this deployment, missing key file and all:

```sh
bash scripts/import-recovery-bundle.sh <recovery.tar>
```

It installs the bundle's key and restores the backup inside it. If the import
fails and rolls back, it removes the key it wrote, so the deployment is left
as it was, with no key file; `bash scripts/restore.sh --recover` does the same.

If the key is really gone and no recovery bundle holds it, this is not a
restore. Encrypted documents and Tier 1 and Tier 2 metadata, every account
address included, are unrecoverable by design when both the key and the bundle
are lost; that is the whole point of the
encryption. The way back is to restore both the database and the key from a
backup that has them together (ADR-0004).

## Rotating the document key-encryption key

`DOCUMENT_KEK` protects three kinds of stored secret: the key for each
document (`document_crypto`), each household's metadata keys covering Tier 1
and Tier 2 fields (`metadata_keys`, ADR-0024), and the mail-in mailbox
password and alias key (`mail_in_secrets`, ADR-0017). Rotating it is always
your decision (#932). Nothing in Orbit rotates it automatically or on a
schedule.

Nothing is ever locked during a rotation. For as long as it runs, the
application holds **both** the current key and the next one
(`DOCUMENT_KEK_NEXT`, #954, ADR-0024 decision 4). Every row records which key
protects it, so every row stays readable whether or not the rewrap worker has
reached it yet. No maintenance window is needed at any step below.

Take a backup (`bash scripts/backup.sh`) just before step 1, and another
straight after step 4. In between, backups and recovery-bundle exports are
refused, including the scheduled nightly one: rows written during the
rotation are under the next key, which a backup does not carry, so it could
not bring them back. They work again as soon as step 4 is done (or the
rotation is undone).

1. Generate a fresh key and put it where the rotation overlay expects it,
   with owner-only permissions:
   ```sh
   openssl rand -hex 32 > .orbit-secrets/document-kek-next
   chmod 0600 .orbit-secrets/document-kek-next
   ```
2. Give the running application the next key *before* rewrapping anything,
   using the `docker-compose.kek-rotation.yml` overlay:
   ```sh
   docker compose --env-file .env-orbit \
     -f docker-compose.yml -f docker-compose.kek-rotation.yml config --quiet
   docker compose --env-file .env-orbit \
     -f docker-compose.yml -f docker-compose.kek-rotation.yml up -d
   ```
   If `COMPOSE_FILE` in `.env-orbit` still lists another overlay (the
   retired `docker-compose.mail.yml`, say), add it with its own `-f` to both
   commands: `-f` replaces the `COMPOSE_FILE` list in `.env-orbit`.
   A plain `docker compose up -d` starts without the overlay, so run
   that `up -d` command again after each one until the rotation is finished.
   An Orbit update is refused while a rotation is open.
   After this restart Orbit holds both keys. Every existing row is still on
   the current key and reads exactly as before; a row the worker moves to the
   next key reads too. From this restart anything newly written (an uploaded
   document, a new household's metadata key, a mailbox password) goes under
   the **next** key straight away (#955), so the rewrap in step 3 is working
   through a fixed set of rows rather than a growing one.

   From this restart you can also see that a rotation is open, until step 4
   removes the second key (#956):

   - the administration screen shows an amber "A change of encryption key
     isn’t finished" row in the "Needs you" box, with how long it has been
     open and a **how to finish it** button that opens this section;
   - every startup logs a `document.kek_rotation` line saying a rotation is in
     progress and for how long;
   - the audit history has one instance-level `document_kek_rotation_started`
     entry naming both key ids, one per rotation however many restarts happen
     inside it.

   Orbit never refuses to start because a rotation has been open a long time;
   that would turn a slow rotation into an outage. So this visibility is the
   whole guard: if the row or the log line is still there tomorrow, the
   rotation was left unfinished.

   ![The amber "A change of encryption key isn’t finished" row in the "Needs you" box, saying how long ago the change started, with its "how to finish it" button](images/admin-key-rotation-in-progress.png)

3. Run the rewrap worker inside the running application container:
   ```sh
   docker compose --env-file .env-orbit \
     -f docker-compose.yml -f docker-compose.kek-rotation.yml \
     exec orbit-app node /opt/orbit/cli/orbit.js rewrap-kek \
     --next-key-file /run/orbit-secrets/orbit-document-kek-next
   ```
   Add any extra overlay with its own `-f`, as in step 2.
   The worker reads the current key exactly as the running
   application does, and takes the next key only from a file you give it. It
   reports progress and keeps going until every row in all six places
   that hold a wrapped key is under the next key: `document_crypto` (stored
   documents), `metadata_keys`, `mail_in_secrets`,
   `imap_ingestion_attachments` (mailed attachments waiting for a household),
   `document_staging_objects` (uploads held while the scanner was down) and
   `document_previews` (the kept page pictures, one key per page, #1433). A
   page preview on a key older than the current one stops the worker, as a
   document would.
   You can
   stop it (Ctrl-C, a crash, a host reboot) and run it again; it carries on
   from where it was. Every row it has not reached is still readable under
   the current key, and every row it has moved is readable under the next
   one. Each batch is one transaction, so a row is never left half-moved. It
   records one `document_kek_rotation_completed` audit entry when it finishes.

   Builds before #1316 did not move held mail attachments or scanner-recovery
   objects, so an earlier rotation may have left some on a key older than the
   current one. Neither key you hold can read those, so the worker skips them
   rather than stalling (#1392): it says how many at the start and the end,
   and logs a `document.kek_rotation` warning. They are left exactly as they
   were, and do not stop the rotation completing. A held object whose key
   cannot be identified at all still stops the worker with an error.
4. **The point of no return.** Only once the worker reports completion, make
   the next key the current one and drop the overlay:
   ```sh
   mv .orbit-secrets/document-kek-next .orbit-secrets/document-kek
   docker compose --env-file .env-orbit up -d
   ```
   Treat this step as a confirmation. Everything before it can be undone.
   This move overwrites the outgoing key, and after it that key is gone: no
   row is under it any more, nothing needs it, and it cannot be used to read
   anything ever again. That is deliberate. A rotation you are running because
   a key may have leaked has not achieved much if the leaked key is still
   sitting in `.orbit-secrets/` beside its replacement.

   Orbit works out `DOCUMENT_KEK`'s id from the key bytes themselves, so this
   restart always finds every row already on the key it just loaded as
   current; nothing needs to know the id in advance. Dropping the overlay (by
   deploying with just `docker-compose.yml` again) removes
   `DOCUMENT_KEK_NEXT`; with the rewrap complete, no row depended on it.

   Now take the backup (`bash scripts/backup.sh`): it is the first one since
   step 1 that holds everything written during the rotation.

### If you are rotating because a key may have leaked

The exposed key stays live, and stays able to read everything, until step 4.
The exposure ends there, not at step 1. So run the steps together rather than
leaving a rotation part-done overnight.

Rotation also does not un-read anything already copied. It stops the exposed
key being useful against this instance from step 4 onward; it does not undo a
copy someone took before you started.

### Undoing a rotation, before step 4 only

Going back is not a rollback, because there is nothing to roll back. It is a
rotation in the other direction, from the new key to the original one, and it
is only possible while both keys are still loaded. After step 4 the original
key no longer exists, so there is no way back and you should not plan for one.

To undo, swap which key is which and run the same steps again:

```sh
mv .orbit-secrets/document-kek       .orbit-secrets/document-kek-abandoning
mv .orbit-secrets/document-kek-next  .orbit-secrets/document-kek
mv .orbit-secrets/document-kek-abandoning .orbit-secrets/document-kek-next
```

Then repeat steps 2, 3 and 4. Nothing is unreadable at any point: the instance
holds the same two keys throughout, and every row reads under whichever of
them protects it. Step 4 finishes by overwriting the abandoned key, which is
what you want. A spare key left lying in `.orbit-secrets/` is one a later
rotation can pick up by mistake, and this instance has already written rows
under it.

If you copied that key anywhere else (a password manager, a note, a backup of
the secrets directory) delete it there too. Removing the file on this host is
not the same as the key being gone.

Recovery-bundle import and repair's `document-kek` regeneration are still
wholesale key *replacements*, not rotations. Neither keeps the old key for a
rewrap, so they leave existing documents, encrypted metadata and the mailbox
password unreadable under the new key (see the end of "Disable, restart, and
credential rotation" above).

## Recovering from a failed database credential rotation

`bash scripts/repair.sh --execute --dangerous` rotates the `postgres-password`
credential when diagnosis finds it broken (a mismatch, or missing alongside a
retained database volume). Before touching the database it writes a
**checkpoint**: the current password, encrypted with a passphrase you choose,
to a file named on stderr (`Orbit repair: pre-rotation checkpoint created and
verified at <path>/postgres-password.orbkek`). repair.sh decrypts it straight
back and compares it byte-for-byte against the live password before going any
further — the same "locked, not damaged" guarantee as `document-kek`: nothing
is touched until there is a proven-good way back.

If one of the rotation's own later steps then fails — writing the new
credential to the database, landing the new secret file, or restarting the
containers to pick it up — repair.sh stops and names which checkpoint file
holds the password the database still actually has. Three different situations
reach this message, and the recovery is not the same for each; the stderr text
tells you which one you are in:

- **The database already has the new password, but the secret file was not
  updated** (the rotation step succeeded and the next step, landing the new
  secret file, failed). stderr also says `a newly rotated credential is
  already staged at <path>` and names the file. Do not restore the checkpoint:
  the database no longer accepts the old password. Move the staged file into
  place as `.orbit-secrets/postgres-password`, restart the containers, and run
  the diagnosis again. Only if the database refuses the staged value too does
  the checkpoint path below apply.

- **The database was never changed** (the rotation step itself failed,
  before anything new was written). Decrypt the checkpoint and put the
  original password back where it was:
  ```sh
  printf '%s' 'your checkpoint passphrase' |
    docker compose --project-name <your-project> --env-file .env-orbit \
      run --rm --no-deps -T \
      --volume "$PWD/<checkpoint-dir>/postgres-password.orbkek:/recovery/postgres-password.enc:ro" \
      --entrypoint node orbit-app \
      /opt/orbit/scripts/recovery-crypto.mjs decrypt /recovery/postgres-password.enc
  ```
  This prints the original password on stdout (nothing is written for you —
  the passphrase and the printed value are both sensitive). Confirm it still
  matches `.orbit-secrets/postgres-password`, then re-run diagnosis.

- **Only the final restart failed, after the rotation fully landed** — the
  database already has the new password and `.orbit-secrets/postgres-password`
  already holds it; only the containers haven't restarted to pick it up. Do
  **not** decrypt and restore the checkpoint here: it holds the OLD password,
  which no longer matches the database and would reintroduce the exact
  mismatch the rotation was fixing. Instead restart the deployment yourself:
  ```sh
  docker compose --env-file .env-orbit up -d
  ```
  then re-run diagnosis to confirm it is healthy. repair.sh's own stderr
  output says which of these two states you are in; it never leaves you to
  guess.

The checkpoint holds the old password, which opens nothing once the rotation
has landed. repair.sh removes it in the same run, after that run's full
re-check comes back clean (`diagnosis result=healthy`, no step failed, and
the re-check could check Docker), and says so in one stderr line (`... checkpoint <path> ... was removed`). If the
re-check is not clean it keeps the checkpoint, names it (`... checkpoint
<path> was kept ...`) and tells you to re-run `repair.sh --execute` once the
re-check's findings are fixed; the first later run whose own re-check is
clean removes it. If the re-check is healthy but could not check Docker
(`docker-unavailable`), the checkpoint is kept too, since nothing confirmed
the rotated password works; it tells you to make the docker CLI and daemon
reachable and run repair again. If the run stopped because repair refuses the deployment's
version (exit 6, version unsupported), the checkpoint is kept and the next
step it prints is to fix the version first (reinstall, or set `.env-orbit` to
an Orbit release; see [ADR-0016](adr/0016-release-identity-and-installer-era-boundary.md));
re-running `--execute` would refuse the same way, and the first later run
whose re-check is clean removes it. `--check` and `--plan` never remove it.
Keep the passphrase only until the checkpoint is gone; Orbit never stores it.

## Repair and the Compose file

`bash scripts/repair.sh` treats `docker-compose.yml` according to what the
deployment's own image says it should be. The image named by `ORBIT_IMAGE` in
`.env-orbit` carries the exact Compose file for that version, so Repair reads
it from there; it never downloads anything for this, and it needs that image
to be on this host already.

- **Missing:** if `docker-compose.yml` is gone, Repair restores it from the
  image, byte for byte, with the permissions the installer gives it and the
  same owner as the deployment folder. This is one of the safe actions that
  `--execute --safe-only` runs after you confirm it, and `--plan` lists it as
  `restore-compose-file`. `.env-orbit` is never touched.
- **Different from the image's copy:** if the file exists but differs, Repair
  reports it as `compose-file-drift` and names the lines that differ (`<` is
  your file, `>` is the image's); a value is shown only for the image and a
  few structural keys, every other value is hidden. It never overwrites or
  replaces the file, because the difference may be a deliberate edit. The report is
  information only; it does not make the deployment count as unhealthy. If you
  want the image's version back, copy it out of the image yourself.
- **Identical:** nothing is reported and nothing is written.
- **Image cannot be read** (not pulled, or an older image without the
  deployment files): a missing file is still reported as `managed-file-missing`
  with the manual step to recreate it from your install source, and an existing
  file is not compared.

## The private virus scanner

Orbit scans every uploaded and mailed document with a private ClamAV
scanner (`orbit-clamav`) before keeping it. It is on by default and on is
the recommended setting. It is optional: on a small machine you can turn it
off, and Orbit then keeps documents without scanning them.

To turn it off:

1. `bash scripts/configure.sh --set-scanner off`. This writes
   `DOCUMENT_SCAN_MODE=disabled` to `.env-orbit` and adds
   `docker-compose.scanner-off.yml` to `COMPOSE_FILE` (after your other
   Compose files), in one write. It does not touch Docker.
2. Update the deployment (the launcher's Update, or `scripts/install.sh`).
   The update leaves ClamAV out: it does not pull its image or wait for it,
   and it stops and removes an `orbit-clamav` container left running from
   before. The `orbit-clamav-data` volume (the signature database) is kept,
   so turning the scanner back on later needs no fresh download; remove it
   by name if you want the space back.

To turn it back on: `bash scripts/configure.sh --set-scanner on`, then
update. The update starts `orbit-clamav` again and waits for it.

While it is off, **Administration → This Orbit → Services** shows the scanner
as "off", with "off by choice" and the command to turn it back on, the application logs one
warning at start-up (`event=document.scanner state=disabled
action=enable_scanner`), and the installer's completion screen says so.

If you run Compose by hand instead of updating, adding the overlay to
`COMPOSE_FILE` does not stop a scanner that is already running: neither
`docker compose up -d --remove-orphans` nor `docker compose down` removes
it. Stop it yourself with:

```sh
docker compose --env-file .env-orbit rm -s -f orbit-clamav
```

Change the scanner only with `--set-scanner`. If `DOCUMENT_SCAN_MODE` and
`COMPOSE_FILE` disagree, `bash scripts/repair.sh` reports
`scanner-configuration-mismatch`: a failure when the overlay is listed but
scanning is still required (no scanner runs, so every upload is held), and
information only when scanning is disabled but the overlay is missing (the
idle scanner still runs). Run `--set-scanner on` or `off` to match what you
meant, then update.

### When the scanner is down

With scanning required, an upload that arrives while ClamAV cannot be
reached is held: kept encrypted, unavailable, and scanned once ClamAV
answers again. Nothing held is ever made available without a clean scan. A
held upload is not discarded while the scanner stays unreachable: its
recovery window (`DOCUMENT_SCAN_RECOVERY_RETENTION_HOURS`) counts only while
the scanner answers. A retry that finds the scanner not answering does not use
up one of the five automatic attempts; retries back off to one every 15
minutes. A malware verdict, or a scan the scanner reports as failed, still
rejects the upload. A scan that times out or gets a broken reply while the
scanner answers is retried, and that retry uses up one of the five attempts.

Every five minutes Orbit checks the scanner. If it does not answer, or an
upload is held because it cannot be reached, every administrator is mailed
"Orbit needs you: the virus scanner is down", with the time it stopped
answering and how many new documents are held. Orbit sends it at most once
in 24 hours for the same outage, and a repeat gives the time the outage began.
A mail follows when it answers again, and the outage ends there: if the scanner
stops answering again later, that is a new outage and is mailed again, at
most once an hour. Held documents are scanned by the next retries.

If the scanner program stops, its container stops with it and Docker starts it
again. It needs a minute or more to load its signatures before it answers. If
it stays down, read its log (`docker compose --env-file .env-orbit logs
orbit-clamav`), or turn scanning off as above if you mean to run without it.
If only the signature updater stops, the scanner keeps running and the updater
is started again a day later.

## Hostile document processor operation

The default stack leaves `TIKA_URL` empty and does not start the `processing`
profile. Documents can still be uploaded and reviewed; you just get no
suggestions read out of the file.

To turn on the pinned processor, set `TIKA_URL=http://orbit-tika:9998`, check
the resolved Compose configuration, and start the profile:

```sh
docker compose --env-file .env-orbit --profile processing config --quiet
docker compose --env-file .env-orbit --profile processing up -d orbit-tika orbit-app
```

Do not add host ports, application secrets, document volumes, membership of
the default network, arbitrary Tika headers or caller-chosen endpoints. The
supplied configuration runs Tika as a non-root user with a read-only
filesystem, turns off OCR (reading text out of images) and the unpacking of
files embedded in other files, and keeps it on the processing network, which
has no route to the internet. ClamAV uses that network for bounded scan
streams and a separate network only for signature updates; it does not share
PostgreSQL's default network.

To turn extraction off safely, clear `TIKA_URL`, recreate `orbit-app`, and
stop the optional processor. Originals already scanned clean stay available
and the review flow falls back to filling the fields by hand:

```sh
docker compose --env-file .env-orbit up -d orbit-app
docker compose --env-file .env-orbit --profile processing stop orbit-tika
```

## Private model server and its model pull

The default stack does not start the `ai` profile. If you leave it off you
get no model server, no pull helper, and no change of any kind.

With the profile on, the model server runs on the same no-internet network as
the document parser, and its port is not published to the host. This is
deliberate and built in: the container that would hold document text has no
route to the internet, so it cannot become a way out for household documents,
whatever image or model is loaded into it. The address Orbit uses for it is
fixed in the application code, so there is no base URL, proxy setting or API
key to configure, and so no setting that could point extraction at a hosted
service. Do not give this service the default network, a second network or a
published port; the Compose validation refuses the configuration if you do.

### Pulling a model

Because the server has no route out, it cannot download a model. Getting one
in is a separate step that you run by name; it never happens as a side effect
of starting the stack. Set the model reference in `.env-orbit` first. A
reference pinned by digest is recommended, so that a later pull fetches the
model that was actually evaluated rather than whatever the name points at
that day:

```sh
# .env-orbit
OLLAMA_MODEL=<model>@sha256:<digest>
```

Then check the resolved configuration and run the pull. It downloads into the
`orbit-ollama-data` volume and exits:

```sh
docker compose --env-file .env-orbit --profile ai-model-pull config --quiet
docker compose --env-file .env-orbit --profile ai-model-pull \
  run --rm orbit-ollama-model-pull
```

Start the server once the pull has reported success:

```sh
docker compose --env-file .env-orbit --profile ai up -d orbit-ollama
```

Run the pull again whenever the model reference changes. The pull helper is
the only part of this stack that reaches the internet for model data. It runs
only for as long as your command runs, and it never receives document text.

### Hosts with no direct internet access

The pull helper needs outbound access to the model registry, so on an isolated
host it cannot fetch anything. Two options, in order of preference:

1. Allow the host outbound access, or point the Docker daemon at an HTTP proxy,
   for the length of the pull only, then take it away again. The model server
   is unaffected either way: the access belongs to the host and to the one-off
   pull container, never to the service Orbit talks to.
2. Carry the model in from a machine that does have access. Run the pull there
   against the same compose file, export the model volume, and import it on
   the isolated host. Only model data moves; no household data is involved.

```sh
# on the connected machine, after the pull above has succeeded
docker compose --env-file .env-orbit --profile ai-model-pull \
  run --rm --entrypoint /bin/sh -v "$PWD:/export" orbit-ollama-model-pull \
  -c 'tar -C /root/.ollama -czf /export/orbit-model.tar.gz .'

# on the isolated host, with the ai profile stopped
docker compose --env-file .env-orbit --profile ai-model-pull \
  run --rm --entrypoint /bin/sh -v "$PWD:/import" orbit-ollama-model-pull \
  -c 'tar -C /root/.ollama -xzf /import/orbit-model.tar.gz'
```

Move the archive between the two machines by whatever means your site already
trusts. Then confirm the server can see the model:

```sh
docker compose --env-file .env-orbit --profile ai up -d orbit-ollama
docker compose --env-file .env-orbit --profile ai exec orbit-ollama ollama list
```

To stop using the model server, stop the profile. Nothing else changes:

```sh
docker compose --env-file .env-orbit --profile ai stop orbit-ollama
```

## Audit history

Instance-wide actions may have no household, so `audit_log.household_id` may
be empty. The administrator history is read a page at a time, from newest to
oldest, and selects only safe columns. Each page continues from the exact
`(created_at, id)` position of the last entry on the previous one, so events
with the same timestamp are neither shown twice nor skipped, and the
administrator screen adds older entries to what is already shown rather than
replacing the page. Raw `changes` are available only to trusted internal
code. After a household is purged, its retained events keep only the safe
actor, household and action labels; deleted private names and raw changes
are never shown. An action code Orbit does not yet know gets a generic label
rather than exposing the raw payload.

Archive exports have two actions of their own (#1792):
`portable_archive_replaced` ("Archive replaced by a newer one") when a household's newer export replaced it under **Kept per
system**, and `portable_archive_evicted` ("Archive removed to make room")
when the **Space for all exports** limit removed it. A change to the export
settings is recorded as `instance_archive_retention_set` or
`instance_archive_retention_reset`, with the values before and after and how
many kept exports a changed time retimed.
