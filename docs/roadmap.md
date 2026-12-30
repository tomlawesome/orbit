# Orbit roadmap: promises against delivery

> **Current.** Checked against the code on `dev` (3379d6cb), 2026-10-07; the rows v0.3.1's issues touched re-checked against v0.3.1 (77ffcabb), 2026-10-23; the rows v0.3.2's and v0.3.3's issues touched re-checked against v0.3.3 (77ddc612), 2026-11-01; the rows v0.3.9's issues touched re-checked against v0.3.9 (462ac880), 2026-11-16; the rows v0.3.4's, v0.3.5's, v0.3.6's and v0.3.7's issues touched re-checked against v0.3.7 (dc2ebcbf), 2026-11-20; the rows v0.3.15's issues touched re-checked against v0.3.15 (3ac239f13), 2026-12-30.

This page lists everything Orbit has promised and says whether it has been
kept. One row is one promise; a promise made in several places is one row that
names every place. The public website will read these tables, so the layout is
fixed: the columns, the status words and the row IDs do not change.

## Where promises come from

All three count, and a promise found anywhere new gets a row:

- **The v1 charter and the feature register**: [v1 charter](v1-charter.md)
  requirements (`charter V1-ID-01`) and register entries (`ORB-FUT-001`).
- **orbit-site's public claims**: written `site: "Section"`, the section
  heading on the home page of the website (a separate, read-only project).
- **Owner decisions**: `owner-decisions §n` for
  [design/owner-decisions.md](../design/owner-decisions.md), and
  `decision #n` for GitLab issues labelled `type: decision`.

## The rule

Every promise is either delivered or removed. A promise that will not be kept
is taken out of where it was made (the site, the register, the charter) and
marked `dropped` here. It is not left standing.

## Columns

- **ID**: `RM-nnn`, stable. Never reused or renumbered; new rows take the next
  number.
- **Promise**: what was promised, in plain English.
- **Promised in**: the sources above.
- **Target**: a GitLab milestone (`v0.3`, `M15`) or `unscheduled`. For a
  delivered row it is the milestone of the work that delivered it. The
  `v1.0` to `v1.2` milestones were retracted alphas; `v0.3` is the first
  supported release.
- **Status**: exactly one of the four listed after this.
- **Evidence**: GitLab issues (`#123`), merge requests (`!456`) or short commit
  shas. For `partial` it also says what is missing.

The four statuses:

- `delivered`: works in the current code and has a test. Known defects are named in Evidence.
- `partial`: some of it works, or it works untested, or it could not be confirmed. Evidence says which.
- `not started`: nothing in the code yet.
- `dropped`: removed from where it was promised.

Status comes from reading the code, not from whether an issue is open or
closed.

## Promises

### Identity and access

| ID | Promise | Promised in | Target | Status | Evidence |
| --- | --- | --- | --- | --- | --- |
| RM-001 | Sign in and out through standard OIDC, with revocable, rotated sessions and cross-site protection | charter V1-ID-01; site: "The system" | v1.0 | partial | #14, 81bbb0ac; real-provider sign-in not proven (#1242); #1444: the sign-out sentence about the provider shows only for provider sessions (138224f7); #1700: coming back from the provider no longer flashes the home or the dial before the sign-in or sign-out screen (9a069109; `tests/e2e/oidc-return-frames.spec.ts`) |
| RM-002 | Orbit's own accounts, no identity provider needed; optional OIDC linking; the first administrator claims a fresh install | site: "The system"; owner-decisions §17 | M7 | delivered | #259, #909, 19f042a8; #1450: the claim link is said to be in the logs and printed after start-up (250e1b0a); #1457: a provider sign-in refused for an existing account says to sign in and link from Settings (b396198b); #1676: an administrator can remove every member's link to a retired provider at once, and members left with no way in are refused or, if asked, mailed a setup link (`src/server/http/routes/admin/provider-links/remove.ts`; `tests/integration/provider-link-removal.test.ts`, `tests/integration/provider-link-removal-mail.test.ts`); #2172: a member who forgot their password can ask for a reset link by mail (`tests/integration/password-reset-end-to-end-2172.test.ts`); #2173: wrong passwords can be limited by the visitor's address, off until `ORBIT_TRUSTED_PROXIES` names the reverse proxy (`tests/integration/address-limits-sign-in-2173.test.ts`) |
| RM-003 | Ask for the password again (step-up) before sensitive actions | owner-decisions §17 (m7 plan) | M7 | partial | #910, 264453ed; not applied to household ownership transfer, member removal or hard delete; #1676: also asked before an administrator removes a provider's links (`src/server/http/routes/admin/provider-links/remove.ts`) |
| RM-004 | Signed-out visitors and non-members cannot find a household's records, members, documents or archives | charter V1-ID-02 | v1.0 | delivered | #14, #25 |
| RM-005 | An administrator can disable and re-enable an account; disabling ends its sessions; never an ownerless household or an administrator-less instance | charter V1-ID-03; ORB-FUT-005 | v1.0 | delivered | #26, 8e8086f2 |
| RM-006 | Handle people the identity provider removes or renames | ORB-FUT-005 | unscheduled | partial | identity is keyed on issuer and subject (src/lib/auth/provision.ts); no removal or rename handling; no issue |
| RM-007 | Decide whether Gauntlet becomes Orbit's authentication backend | decision #1194 | v0.4 | delivered | #1194: Orbit keeps its own sign-in code and builds to Gauntlet's rules (owner, 2026-12-24); authenticator apps and passkeys follow in #1675 |

### Households

| ID | Promise | Promised in | Target | Status | Evidence |
| --- | --- | --- | --- | --- | --- |
| RM-008 | A first-time user creates a household explicitly; reading creates nothing; anyone can start one and becomes its owner | charter V1-HH-01; owner-decisions §11 | v1.0 | delivered | #15 |
| RM-009 | Owners add registered members and transfer ownership atomically with an audit record, never leaving a household ownerless | charter V1-HH-02; ORB-FUT-005 | v1.0 | delivered | #94; adding a member writes no audit row |
| RM-010 | Members can leave a household they do not own | ORB-FUT-005 | v1.0 | delivered | #94 |
| RM-011 | Removing a household makes it private at once, keeps it recoverable for 30 days, and purges only by an administrator who types its name, audited; restore sits on the household's row in Systems | charter V1-HH-03; owner-decisions §19 | v1.0 | delivered | #66, 3852bf73 |
| RM-012 | Retention rules for documents, notification records, audit and backups after a deletion | ORB-FUT-005 | unscheduled | partial | documents purge on a clock (#42); no rules for the other records found in code |
| RM-013 | Cancel or reassign pending mail-in drafts and jobs when a user is disabled or removed; legal-hold exception | ORB-FUT-005 | unscheduled | not started | disabling only ends sessions; no issue |
| RM-014 | A user with no household sees the sky, can ask to join one, and owners approve | owner-decisions §11, §23 | v0.3 | delivered | #453, aeec79f7 |
| RM-015 | Instance administrators can add any user to any household | owner-decisions §11 | v0.3 | delivered | #453 |
| RM-016 | Add the people you live with by name, no invitations, no email addresses exposed | site: "Around your household" | unscheduled | partial | adding registered members works (#453); email invitations exist (#481) so "no invitations" is untrue; email exposure not checked |
| RM-017 | Several households per person, each a system in the sky you can fly to | site: "Around your household"; owner-decisions §11 | v0.3 | delivered | #473, #474 |

### Items and the sky

| ID | Promise | Promised in | Target | Status | Evidence |
| --- | --- | --- | --- | --- | --- |
| RM-018 | Create, edit, search and schedule household items | charter V1-ITEM-01; site: "The rhythm" | v1.0 | delivered | #16, #40, #455; #1467: the quick-add type buttons open Add with that type; #1472: one press on the north star opens the drawer when scrolled (b396198b); #1463: a new item must name an importance, with no default (`src/server/workspace-repository.ts:757`); #1468: Add's date, repeat and reminder choices are Orbit's own, with no browser pickers left (127de25f; `tests/unit/no-native-pickers-1468.test.mjs`) |
| RM-019 | Complete an item and its next date is worked out; one-offs simply end | site: "The rhythm" | v0.3 | delivered | #455; the rule is `nextDueDate` in `src/lib/next-due-date.ts` (ADR-0034, tested in `src/lib/next-due-date.test.ts`); #1347: the unused second copies of the date maths were deleted (012ad353) |
| RM-020 | Reschedule or snooze an item when life gets in the way | site: "The rhythm"; charter V1-ITEM-01 | v0.3 | delivered | #455 |
| RM-021 | Archive and restore items | charter V1-ITEM-01 | v0.3 | delivered | #455 |
| RM-022 | A history of what was done and when, for every item | charter V1-ITEM-01; site: "Around your household" | v1.0 | partial | history is stored and sent to the screens (#40) but no screen lists it |
| RM-023 | Each item keeps cost, how often it comes round (including 2 years or any 1-120 months) and its reminders (for example 4 weeks and 1 week before) | site: "The rhythm"; decision #1058 | M14 | delivered | #1058, #1069 |
| RM-024 | A section must be picked for every item, with no default. Item kinds (service, renewal, inspection, document, suggestion) were promised too and are gone: an item has no type | decision #1058 | M14 | delivered | #1069; kinds removed by the owner (owner-decisions §40, §41; ADR-0044; #1468, 127de25f): the schedule follows from the key date and the repeat (`src/lib/item-kind.ts`); the section is still refused when missing (`src/lib/refusals.ts:22`) |
| RM-025 | Sections stay an attribute printed on each row but leave navigation | charter V1-ITEM-02; owner-decisions §10 | v0.3 | delivered | #413 |
| RM-026 | Add, rename, reorder and recolour your own sections | site: "Around your household" | unscheduled | delivered | add, rename, hide and reorder exist; each section wears one colour from a fixed set of four, picked on the household page, and its planets wear it (#1466, 0e369784a; owner-decisions §41; `tests/integration/section-colour.test.ts`) |
| RM-027 | Display choices stay consistent across sessions: five colourways, light or dark, four text sizes | charter V1-ITEM-02; site: "Around your household" | v0.3.1 | delivered | five packs shipped (#486); #1180: text size chosen in Settings, applied before first paint, and pack and size stored on the account (a0f3b007); #1461, #1462, #1463: the planet name range, the date planets sit by and what size shows are stored on the account too (`src/lib/preferences.ts:101`; `tests/unit/preferences-label-days.test.mjs`, `tests/unit/preferences-importance.test.mjs`) |
| RM-028 | Assign an item to a household member | decision #1058 | unscheduled | not started | no assignee in the model; the owner-decided follow-up issue was never filed |
| RM-029 | Dial: nearer is sooner, bigger is costlier or more important as you choose, a belt shows documents; nothing on it is decoration | owner-decisions §1, §12; site: "The orbit" | v0.3 | delivered | #414, #458; size follows cost per year on a power curve, radius = clamp(rMin·(yearly£/50)^k, rMin, rMax), k = ln(rMax/rMin)/ln(1000), £50/yr smallest to £50,000/yr largest, desk 3.5-13, pocket 5-12 (#1460, f1312280); #1471: the overdue line is called the event horizon (068bfc6c); #1463: size shows cost or importance, one per-user switch, cost unless chosen (`src/lib/preferences.ts:105`, 99427564); importance draws three sizes and an unset one smaller and hollow (`importanceSize`, `web/src/lib/data/chart.js:285`); #1464: distance from the sun is a log curve, close-up 14 days, horizon 365, with an overdue mirror (a633fa1d, `radiusOf`, `web/src/lib/data/chart.js:189`; `tests/unit/v19-chart.test.mjs`); #1462: planets sit by the key date unless the member picks their warning date (5dbd08ad); #1461: a planet shows its name when due within N days, 30 by default (3f0d3b94); a planet wears its section's colour, not its importance (owner-decisions §41) |
| RM-030 | "The sky's weather = your workload" | site: "The orbit" | unscheduled | not started | the weather layer is decoration on one pack; nothing maps workload to it |
| RM-031 | One schedule surface: the manifest list is the accessible source of truth, and reduced-motion and no-JS readers get the plain list | owner-decisions §7, §14 | v0.3 | delivered | #469 |
| RM-032 | Search that unrolls the year on the desk and opens as a sheet on a phone | owner-decisions §31; decision #1058 | M14 | delivered | #1057, #1161; open bugs #1302, #1303; #1438: results show only the item's title and cost (a0898fe8) |
| RM-033 | One skippable first-login tour film, replayable from the account menu, with a phone cut | owner-decisions §23, §24, §32, §33 | M14 | delivered | #477, #1083, #1189, #1190; weak steps #1254; #1473: the page is inert while the tour plays, so the menu cannot open with dead links (264c3b26); #1730, #1757: the importance pill stays off while the tour runs and while What's new is open (fa39eae2, ac1d41d3; `web/tests/rig/v19-importance-tour-1730.spec.js`, `tests/unit/importance-offer.test.mjs`); #1254: switched off everywhere since v0.3.13, to come back later (dc3c6f29a; `web/src/lib/tour/switch.js`, `tests/unit/tour-off-1254.test.mjs`) |
| RM-034 | First run seeds demonstration data so the tour has something to show | decision #484 | M2 | partial | nothing is seeded into real data; the tour uses its own example body (#752) |
| RM-035 | A ratified goodbye screen when signing out | decision #483 | M2 | delivered | #483; #1637: on a phone, a back press landing after the 1.5 s wait no longer leaves the goodbye page at the Settings address (a5d33b72; `web/tests/rig/v19-screen-reader.spec.js`) |
| RM-036 | Keep structured provider contact details (phone, email, address, website) with an item | ORB-FUT-009 | unscheduled | not started | no such columns; no issue |
| RM-037 | An editable summary and notes on each item, with or without AI | ORB-FUT-010 | unscheduled | partial | notes exist (2000 characters, encrypted); no summary field |
| RM-038 | AI-proposed summaries and notes, shown as suggestions until accepted | ORB-FUT-010 | unscheduled | not started | no issue |

### Documents

| ID | Promise | Promised in | Target | Status | Evidence |
| --- | --- | --- | --- | --- | --- |
| RM-039 | Attach a document to an item: upload, scan, encrypt, download, delete and restore without exposing it to another household or public storage | charter V1-DOC-01; ORB-FUT-003; site: "Around your household" | v1.0 | delivered | #17, #42, 925ba6d6; #1567: an upload holds the file once and encrypts from the quarantine file in pieces (346459b0; `tests/integration/document-upload-stream.test.ts`); #1593: when the open check could not run, the member is told to try again, not to choose another file (92b39194) |
| RM-040 | Documents encrypted at rest with per-document keys wrapped by a key-encryption key, and a key rotation that loses nothing | ORB-FUT-003; site: "The system"; decision #954 | M8 | delivered | #932, #954, da892a9d; #1392: a rotation finishes past held mail attachments and scanner-recovery objects wrapped under an older key, skipping and reporting them (5aae65b4; `tests/integration/document-kek-rotation-old-keys.test.ts`); #1635: an installed Orbit runs the re-encryption step through `orbit rewrap-kek --next-key-file`, the same function as `pnpm rewrap-kek` (fa862b27; `src/cli/orbit.rewrap-kek.test.ts`, `scripts/bundle-orbit-cli-rewrap-kek.test.mjs`) |
| RM-041 | Downloads are authenticated, authorisation is rechecked, no public URLs, safe headers | ORB-FUT-003 | v1.0 | delivered | #42; #1571: a download is verified in one pass over the stored object, audited, then decrypted into the response in pieces, so no plaintext is released before the tag verifies and the file is no longer buffered (92106e44; `tests/integration/document-lifecycle.test.ts`, `src/server/documents/storage-unseal.test.ts`) |
| RM-042 | File type decided by inspecting the bytes; opaque storage keys | ORB-FUT-003 | v1.0 | delivered | #42, ADR-0033; #1397: a PDF may carry up to 256 cross-reference sections (8a07698a; `src/server/documents/validation.test.ts`); #1572: the image decoder runs in the sandbox child (ADR-0038; `src/server/documents/image-sandbox.test.ts`); #1590: the PDF end search is native, not a step per byte (35cc2381) |
| RM-043 | Documents wait in quarantine until scanned, and a scanner outage recovers without re-upload | ORB-FUT-003 | v1.1 | delivered | #123, #168; #1571: scanner recovery decrypts a staged object to a quarantine file and releases it only after the tag verifies; a staged object failing its check never reaches the scanner (92106e44; `src/server/document-worker-characterization.test.ts`); #1419: while the scanner cannot be reached a document is held, not rejected, and administrators are emailed at most once a day; #1802: a held mail attachment approved while it was down is retried or the member is told to remove it, not left stuck (`src/server/admin-alert.ts`, `src/server/mail-in/imap-inbox.test.ts`); #2080: the alert waits five minutes before it is sent, and an all-clear mail follows when the scanner answers again (`src/server/document-maintenance/scanner-health.ts`, `src/server/admin-alert.ts`); #2123: a scanner that stops starts again by itself, because clamd is the container's main process and Docker restarts the container (45d42d389; `scripts/test-scanner-container.sh`, `restart_after_signal`, run by hand) |
| RM-044 | Malware scanning is optional: on by default, a recommendation when off, never forced | ORB-FUT-003; site: "The system" | v0.3.8 | delivered | #1170: `scripts/configure.sh --set-scanner` writes DOCUMENT_SCAN_MODE together with the `docker-compose.scanner-off.yml` overlay; with the scanner off, install and update skip the orbit-clamav pull and wait and remove a still-running orbit-clamav (a86ea704, ad4ea655; `scripts/install.bootstrap.test.mjs`, acceptance scenario 5689554d) |
| RM-045 | Per-file and per-instance limits, with an upload limit the administrator can set | ORB-FUT-003 | v0.3 | delivered | #1285: administrator-set upload limit in Administration; #2131: it is now "Largest document", under Documents (a5c86cfa9; `web/src/routes/administration/Documents.svelte`, `web/tests/rig/v19-administration-systems-documents-orbit-2131.spec.js`) |
| RM-046 | Orphan cleanup and storage reconciliation | ORB-FUT-003 | v1.0 | delivered | #42 |
| RM-047 | Document events recorded in the household audit history | ORB-FUT-003 | unscheduled | partial | events reach the instance audit log; only administrators read it; download auditing unconfirmed |
| RM-048 | Optional Apache Tika parser, bounded, OCR off, on an internal network | ORB-FUT-003 | v1.1 | delivered | 1cb5917b; #1459: with TIKA_URL unset, reading is skipped and no longer promised (0293c6d8, 7a21455f) |
| RM-049 | Optional S3-compatible object storage | ORB-FUT-003 | unscheduled | dropped | owner 2026-10-07: no S3 storage; local storage only (the charter already lists it as a non-goal) |
| RM-050 | Upload from a phone's file picker or camera | ORB-FUT-003; ORB-FUT-007 | v1.0 | partial | picker accepts PDF and images; no capture setting |
| RM-051 | Mobile capture with preview, rotate, remove, retry and progress that survives bad connectivity | ORB-FUT-007 | unscheduled | not started | no issue |
| RM-052 | Open a document's preview and a reader with page turning over the belt | owner-decisions §18; decision #1059 | M14 | delivered | #1059; #1571: a preview decrypts into one memory buffer, never to disk (92106e44; `src/server/document-preview.test.ts`); #1559: a failed page turn shows the failure, not the new page number over the old picture (3cf5d77e; `tests/e2e/v19-document-preview.spec.ts`); #1803: a kept page that is missing or damaged is discarded and drawn again when viewed (`src/server/document-preview.test.ts`) |

### Reading documents

| ID | Promise | Promised in | Target | Status | Evidence |
| --- | --- | --- | --- | --- | --- |
| RM-053 | An uploaded document may suggest item fields; bounded, best effort, every field editable, nothing saved until the user submits | charter V1-DOC-02; site: "The relay" | v1.0 | delivered | #43; #1459: skipped when reading is off, and the Add page says the file is attached as it is; #1437: the file is stored when it is picked, to say whether the household already holds it, while the item still waits for Add, and a file let go is deleted at once |
| RM-054 | Extraction accuracy measured on real-world documents | decision #977 | M15 | partial | #319, #986, #962 open; corpus built in M8 |
| RM-055 | An optional local model (Ollama) that proposes and never writes | ORB-FUT-003; charter non-goals | M8 | partial | #935, #936, fa5f07b6: works on a deployment that already runs a model, which keeps it through every update; missing: no installer route turns one on, since the wizard offers Standard and Document processing only, Configure offers none and `configure --set-deployment-profile` refuses `ai` and `full` (#1999) |
| RM-056 | The model reads mailed-in items on CPU, live uploads only with a GPU, and live goes first | decision #974 | M15 | not started | #974, #1031; no GPU detection or queue |
| RM-057 | Extraction sieves every candidate, tags it, then chooses per field | decision #989 | M8 | partial | stages built (d3e607e9) but used only by evaluation tools; production still uses heuristics and the model (#990, #991) |
| RM-058 | Choose the extraction method per field by testing on unseen documents | decision #977 | M15 | not started | #977, #986 |
| RM-059 | Decide on a provider database: source one, build one, or learn it | decision #987 | M15 | not started | #987 |

### Mail

| ID | Promise | Promised in | Target | Status | Evidence |
| --- | --- | --- | --- | --- | --- |
| RM-060 | Forward a bill or policy to Orbit; it reads the attachment and asks before anything is added | charter V1-DOC-03; ORB-FUT-001; site: "The relay" | v1.0 | partial | #22, #57, #58, #59, #60; proof against a real mailbox open (#1255); #1459: with TIKA_URL unset, mail-in skips reading; #1396, #1568: an approval cut off part-way is retried with the same stored request, says it was interrupted, and a replay after the receipt is discarded is refused (da6c3d36, 36d2477b, 53ad72ea; `tests/integration/reviewed-intake-route-retry.test.ts`); #1398: the inbox card names a flagged attachment and offers Add without it or Discard everything, and a failed approval sends one plain notice by email and push, delayed not lost when the key is locked (`src/server/mail-in/approval-notice.test.ts`); #1820: a retried approval into an existing item binds the staged documents before the held copies go (072a733b); #1652: a forward that was matched to a member but had nothing to collect now shows in the inbox as not kept (5901536a; `tests/unit/inbox-terminal-outcomes-screen.test.mjs`) |
| RM-061 | Every user has their own relay address, which they can rotate and pause | decision #336; owner-decisions §7; site: "The relay" | M4 | delivered | #336, #744, #746; #1509: the relay is the Mail card's `your relay` tab in Settings, and the old page sends you there; #1650: a member may also list up to five sending addresses, each checked separately; #1632: an instance administrator has a relay address and an inbox like any member (fd3ac6cc; `tests/integration/mail-in-admin-relay.test.ts`); #1654, #1658: while the administrator has paused ingest the card says so and rotate is off, and on a desk the address copies on a click (`src/server/mail-in/relay-settings.ts:60`; `tests/unit/mail-admin-paused-and-copy.test.mjs`) |
| RM-062 | Mail-in pulls from one mailbox and never opens a port; container mail settings are for sending only | owner-decisions §7 | M4 | delivered | #742, #743, #747 |
| RM-063 | Support Mailcow and Gmail; Outlook and Hotmail are not supported | owner-decisions §7 | v0.4 | partial | password IMAP works; owner 2026-11-08 (on #1312): no OAuth2, Outlook dropped, #1780; the profiles are now `mailcow`, `gmail` and `other` and a stored `outlook` reads as `other` (`src/server/mail-in/mailbox-settings.ts`, `src/server/mail-in/sending-settings.test.ts`); Mailcow and Gmail still not proven against a real mailbox (#1255); #1631: the guide names Mailcow's tagged-mail setting, which would otherwise file every forward in a subfolder Orbit never reads (`docs/administrator-operations.md:681`) |
| RM-064 | Mail is tied to the member who listed and verified its sending address, and only when the sending domain's DKIM signature verifies and aligns; the alias only corroborates: a missing, expired or malformed alias changes nothing and only an alias naming a different member leaves the mail unattributed, and an unsigned or unaligned From line never attributes mail (ADR-0017 decision 3); unmatched mail is answered and deleted, and mail from a listed address not yet checked is held, envelope-only, until it is checked, lapsing after 14 days; an unknown sender is still not held (#1810) | charter V1-DOC-03; ORB-FUT-001; ADR-0017 | v1.0 | partial | #57, #1650, #1810; wording matched to ADR-0017 in #1865; #1681: Orbit verifies the DKIM signature itself and no sender-writable header is trusted; the trusted mail server name setting is gone (`src/server/mail-in/core/dkim.ts`, `src/server/mail-in/mailbox-settings.ts:136`; `tests/integration/mail-in-dkim-self-verification.test.ts`); #1655: RSA keys under 1024 bits are refused (`src/server/mail-in/core/dkim.ts:488`) |
| RM-065 | Receipts are idempotent and bad messages reach a visible failed state after bounded retries | ORB-FUT-001 | v1.0 | delivered | #57, #58 |
| RM-066 | Mailbox files are PDF only and bounded; unreviewed drafts expire after 45 days | ORB-FUT-001; site: "The relay" | v1.0 | delivered | #58, #964 |
| RM-067 | Your mail stays in your mailbox; Orbit only reads copies | ORB-FUT-001; site: "The relay" | v1.0 | delivered | the sender's originals stay in their own mailbox and Orbit reads copies; mail to an unknown relay address is deleted by design (owner 2026-10-07) |
| RM-068 | Possible duplicates raise a comparison with create-separate or attach-without-changing, and never merge on their own | ORB-FUT-001; charter non-goals | unscheduled | not started | no ranking, comparison screen or attach path; no issue |
| RM-069 | The administrator sets outbound SMTP: host, port, TLS, own credentials, sender name, From, reply-to, with a connection and delivery test | ORB-FUT-001 | v1.0 | partial | #60; an administrator can now set it in Orbit's Mail settings (`setSendingSettings`, `src/server/mail-in/sending-settings.ts`); #1817: the `SMTP_*` lines are imported once and `install.sh --update` retires them (`scripts/ci/upgrade-shapes.test.mjs`); sender name and From are stored; no reply-to; connection test only; #1627: the administration screens call it outgoing mail, not the relay (a22442d8) |
| RM-070 | Orbit emails ingestion receipts, review prompts, duplicate warnings and reminders | ORB-FUT-001 | v1.0 | partial | receipts, review prompts and reminders work; no duplicate warning; #1398: a notice that an approved mail could not be added; #1419, #1421: administrators are emailed, at most once a day, about a scanner outage and a failed archive-import undo (`src/server/admin-alert.ts`) |
| RM-071 | An inbox in three lanes (Filed, For your review, Failed) with a Still reading lane | owner-decisions §14; site: "The relay" | v0.3 | delivered | #463 |
| RM-072 | A suggestion opens as a drawer on home and rides the item belt, accepted in two taps | owner-decisions §27, §29 | M14 | delivered | #1145; #1396: the review sheet sends the server's reported request back verbatim on a retry (`tests/unit/review-sheet-pending-approval.test.mjs`) |

### Reminders and notifications

| ID | Promise | Promised in | Target | Status | Evidence |
| --- | --- | --- | --- | --- | --- |
| RM-073 | Due dates and reminder preferences are deterministic across calendar and daylight-saving changes | charter V1-REM-01 | v1.0 | delivered | #41; scheduling across DST is tested in `src/server/notification-worker.test.ts`; #1347: unused date helpers with no caller were deleted from `src/lib/domain.ts` (012ad353) |
| RM-074 | Delivery is scheduled once, retried a bounded number of times, diagnosable without private content, and optional | charter V1-REM-02 | v1.0 | delivered | #41 |
| RM-075 | Per-user email reminders with switches and per-item warning days | site: "The system"; charter foundations | v0.3 | delivered | #479, #763 |
| RM-076 | Browser push notifications to your phone | site: "Around your household"; charter foundations | M16 | delivered | #763 |
| RM-077 | Orbit installs like an app | site: "Around your household"; ORB-FUT-002 | v1.0 | delivered | manifest and service worker in web/; no installability test |
| RM-078 | Members see the last five reminders sent to them | owner-decisions §20 | M14 | delivered | #1003 |
| RM-079 | Your data stays on your server: no offline copy of private data on the phone | site: "Around your household"; charter V1-UX-02 | v1.0 | delivered | #88 |

### Install and operations

| ID | Promise | Promised in | Target | Status | Evidence |
| --- | --- | --- | --- | --- | --- |
| RM-080 | One pasteable command installs a prebuilt image by digest, without Git or prompts, and fails closed | ORB-FUT-012; charter V1-REL-01; site: "Get into Orbit" | v1.1 | delivered | #117, 4cd22c34; #1455, #1485: a failed start shows Docker's own error, bounded; #1456: a failed fresh install rolls back all-or-nothing so a retry works; #1504: a fresh install run without a terminal installs the `standard` or `processing` profile the launcher asks for through `ORBIT_INSTALL_PROFILE`, forwarded by name only (9f3e28d5; `scripts/install.bootstrap.test.mjs`); #1519: the launcher's guided configuration is written through the install transaction, so a refused or rolled-back install leaves none of it behind (3725d041; `src/lib/launcher-config-tree.test.ts`); #1481: a stale `install.sh` citation in `docs/installer-guarantees.md` now fails the fast suite (6b124143) |
| RM-081 | Update by running the installer again with settings carried over; migrations applied safely; fresh install and upgrade both proven | charter V1-OPS-03; site: "The system" | v0.4 | partial | migration tests exist; #1518: an update stopped after its files are written rolls forward, is never cut part-way through `compose up`, and ends as a failure of that step (34acfe0a; `scripts/install.update-interrupts.test.mjs`); #1570: the refusal to start over a database volume it cannot prove says which proof failed and what to do (7829671d; `src/lib/database-volume-safety.test.ts`); CI updates from the last three releases across five configuration shapes on the promotion merge request, each seeding one item and one document and reading them back (#1647, `scripts/ci/upgrade-cell.sh`, `scripts/ci/upgrade-seed.sh`); the installer refuses an update from further back and names the release to go to first, except on a preview (#1667, #1678; `scripts/install.update-path.test.mjs`); #1643: a `COMPOSE_FILE` line in `.env-orbit` is accepted (d2b256c7; `src/lib/env-orbit-file.test.ts`); #725: update-and-start.sh refuses a diverged checkout before building, and on a fast-forward builds exactly once (`scripts/update-and-start.test.mjs`); deploy-container.sh is run by `scripts/deploy-container.test.mjs` (#1316); an update takes and checks its own backup first, keeps the previous files and puts the old version back if the new one does not become healthy, and one stopped part way is carried on by the next run, which asks before it restores the older backup (#1573, #1985, #1987, #1988, #2034; ADR-0049); an install on v0.3.8 is refused a direct update and told to go to v0.3.10 first (#2113; `scripts/ci/upgrade-versions.mjs`); measuring for the backup stops after 10 minutes without progress, with nothing changed (#2033; `scripts/install.update-measure-stall-2033.test.mjs`); #680: the newest published release, installed by its own installer and pinned to the digest its tag resolves to, is diagnosed clean, has real credential drift repaired and is backed up and restored by this checkout's `repair.sh`, `backup.sh` and `restore.sh` (`scripts/test-repair-journeys.sh`, `exact-image-prior-version`); updates on Fedora are not tested before a release (#2184); #1803: every update stops the optional services outside the selected profile, so an interrupted profile change is finished (`scripts/install.update-profile.test.mjs`); #1817: the update retires the `SMTP_*` lines once imported; an unfinished update that can be neither carried on nor undone has a way out: `ORBIT_UPDATE_FORWARD=yes ./update.sh` installs the current release over it and keeps the data (#2028; `scripts/install.update-forward-2028-steps.test.mjs`), and Repair can set aside one that no longer matches its record (#2021; `scripts/repair-set-update-aside-2021.test.mjs`); an undone update whose old version does not start points to Repair (#2050; `scripts/install.update-rollback-not-ready-2050.test.mjs`) |
| RM-082 | Install without secrets in Git, environment output, logs or process arguments | charter V1-OPS-01 | v1.0 | delivered | #180 |
| RM-083 | Health and administrator views separate configuration, dependency, provider, queue and storage failures without leaking secrets | charter V1-OPS-02 | v1.0 | delivered | #95; #1443: a failed read on every administration card says so and offers try again (cbcbb9de); #1626: a failed outgoing or incoming mail check is logged with a fixed reason and the screen says which half failed (7fe7aa5c) |
| RM-084 | Backup and restore keep the database and encrypted documents, detect corruption and a wrong key, and say the recovery key is separate | charter V1-OPS-04 | v1.0 | partial | #28, b8859295; #1420: a recovery bundle imports even when the live document key file is gone, and a rollback removes the key it wrote (b2de0af1; `test_import_with_missing_key` in `scripts/test-backup-restore.sh`); #1512: restore refuses a wrong key by the manifest's key fingerprint and HMAC before decrypting; the archive itself is unauthenticated CBC, so the parity test (bbd55e9e) requires only that openssl and TypeScript agree; the drill runs on a throwaway stack (#1273) but never shows a real document decrypting after a restore or import (#1199); #1838: a backup or restore carries the kept page previews under `previews/` (d1768876; `src/lib/recovery-bundle.backup.test.ts`); #1965: a backup from a newer Orbit is refused at the start of a restore, with the reason; #2024: a restore stopped while removing its checkpoint is finished by the next restore command (`src/lib/restore-engine.removing-2024.test.ts`); #2134: a restore that fails on a full backups disk ends with the old data back, Orbit started and nothing left to recover, and `restore.sh --recover` now also succeeds on a full disk (e4903d092; `src/lib/restore-engine.full-disk-2134.test.ts`) |
| RM-085 | Backups run on a schedule | charter quality attributes | unscheduled | dropped | owner 2026-10-07: operators run their own backups; the docs tell them to schedule backup.sh |
| RM-086 | Real restore exercises | charter quality attributes | M16 | partial | #1273: local --own-stack drill, and the CI drill; no drill an operator runs against their own deployment |
| RM-087 | Deterministic update and rollback guidance | charter quality attributes | unscheduled | partial | orbit check --rollback exists; an update that does not become healthy puts the old version back by itself (#1987), though a resumed one whose new version had been started asks first (#2034); #1518: "If an update stops" in `docs/installing.md` says to run the update again; no standalone rollback guide |
| RM-088 | Three containers on PostgreSQL 18, optional parser, scanner and model | charter supported deployment; site: "The system" | M5 | delivered | #686; the site still says PostgreSQL 17 |
| RM-089 | Orbit never needs the Docker socket | feature-register conventions | v1.0 | delivered | compose files hold none |
| RM-090 | Maintenance mode shows a rolling timeline of timed updates | decision #580 | M0 | delivered | #585, #526 |
| RM-091 | A signed launcher installs Orbit from a terminal app | site: "Yours all the way down" | M12 | partial | #1107; the signed-launcher proof (#1154) is closed; the update through the launcher on Ubuntu runs in CI as `upgrade_cell_launcher` (#1666); on Fedora it is not tested before a release (#2184); launcher pinned at v0.4.8 (from v0.4.5, #1666; `launcher_install_compat` runs it as an unprivileged user, as v0.4.3 refuses root); previews carry the previous signed manifest for the update check (#1480, 7782060e) |
| RM-092 | Open source under AGPL-3.0-or-later, no paywall, no account with us | site: "Yours all the way down" | v0.3 | delivered | 30a23545 |
| RM-114 | Published minimum and recommended hardware, found by load-testing the full stack under resource caps | owner decision on #802 (2026-09-04); release proofs on #1309 (owner 2026-10-27) | v0.4 | not started | no figures are published; the only measure is a first run of the core (app and database) under 1 CPU and 1 GB, in #801; `docker-compose.yml` sets the caps by hand: app 2 GB by default (`ORBIT_MEMORY_LIMIT`, line 35), scanner 1 CPU and 4 GB, parser 1 CPU and 1 GB, model 2 CPUs and 6 GB, none load-tested; #802 is open and moved to v0.4 (owner 2026-10-07) |

### Administration

| ID | Promise | Promised in | Target | Status | Evidence |
| --- | --- | --- | --- | --- | --- |
| RM-093 | Last-success state for reminders, SMTP, push, parsing, extraction, scanning and IMAP | ORB-FUT-004 | v1.0 | partial | #95, 32e0e85b; no separate push or extraction state |
| RM-094 | Failed, retried and cancelled job counts with retry or discard | ORB-FUT-004 | M14 | delivered | #1055 |
| RM-095 | Test actions for SMTP, push, parser, storage and extraction | ORB-FUT-004 | unscheduled | partial | SMTP and IMAP tests only; no issue |
| RM-096 | Storage and queue usage, retention cleanup state and version | ORB-FUT-004 | v1.0 | partial | usage, counts and version shown; no retention-cleanup view |
| RM-097 | A filterable audit history | ORB-FUT-004 | unscheduled | partial | listed 25 at a time, no filter; no issue |
| RM-098 | Settings and administration are desktop pages with their own layout; admin entries are absent for others; an account control holds sign out | ORB-FUT-011 | v1.2 | delivered | #116, #162; #2131: Administration is five sections (People, Systems, Mail, Documents, This Orbit), a list beside the page on the desk and a page of its own for each on a phone (a5c86cfa9; `web/tests/rig/v19-administration-sections-2131.spec.js`) |

### Security and privacy

| ID | Promise | Promised in | Target | Status | Evidence |
| --- | --- | --- | --- | --- | --- |
| RM-099 | Mail and documents are treated as hostile: no tools, no secrets, no automatic writes | ORB-FUT-001; charter non-goals | v1.0 | delivered | #68 |
| RM-100 | Verified TLS for IMAP and SMTP, no downgrade | ORB-FUT-001 | v1.0 | delivered | #60 |
| RM-101 | Logs and errors never carry bodies, subjects or extracted text | ORB-FUT-001; charter V1-OPS-02 | v1.1 | partial | #118; free text is redacted but no test asserts it |
| RM-102 | Parser, scanner and model run with no database, secrets or socket, on an internal network, non-root and read-only | ORB-FUT-003 | v1.1 | partial | Tika meets all; Ollama and ClamAV are not read-only |

### Mobile and accessibility

| ID | Promise | Promised in | Target | Status | Evidence |
| --- | --- | --- | --- | --- | --- |
| RM-103 | A compact phone home with the first item visible and safe-area and text scaling respected, checked on iOS and Android | ORB-FUT-002 | M14 | partial | #430, #1120; no first-item test; text size now applies and extra-large is measured on the phone (#1180, 13155cdb); #1621: the date chooser's today button meets the 44 px tap floor (9a0f0af2; `tests/unit/pocket-tap-floor.test.mjs`); #1639: the arrival's phone labels clear the text floor (e965133d) |
| RM-104 | Core journeys keyboard accessible with no automated WCAG A/AA violations at phone and desktop widths | charter V1-UX-01 | M3 | partial | #20, #87; whole-package check open (#496), defects #1182; #1761: the Add form's date, repeat and reminder buttons show the focus ring by keyboard (2e0f2d51); #1682, #1684, #1685, #1686: the rig's axe check now judges text over the backdrop and its list of known contrast faults is empty (`web/tests/rig/a11y-support.js`); orange text uses `--warm-text` (`tests/unit/warm-text.test.mjs`); quiet ink and the household save buttons clear 4.5:1 in every pack (`tests/unit/v19-pack-text-contrast.test.mjs`) |
| RM-105 | Accessibility means real access, tested on a real iPhone, Android phone and desktop | owner-decisions §25 | v0.4 | partial | #496 |
| RM-106 | Feedback is readable, non-blocking and short-lived | charter V1-UX-03 | v1.0 | delivered | #20 |

### Data portability

| ID | Promise | Promised in | Target | Status | Evidence |
| --- | --- | --- | --- | --- | --- |
| RM-107 | Export and import a household with its documents: export for owners and administrators, import for owners only (2026-10-14, #1316), checked before import, atomic and audited; while an import runs the household is closed to everyone but the importer (#1316, owner 2026-10-14) | ORB-FUT-006; owner-decisions §21 | M14 | delivered | #1002, #1049, a0f4308d; #1290 (body limit sized to the archive cap); #1506, #1521: export, check and import stream through a scratch file instead of holding the archive whole (73c7d52e, a0389ed5; `src/server/portable-archive-import-stream.test.ts`); #1524: a tag shorter than 16 bytes is refused before anything decrypted is used (a0389ed5); #1566, #1594: the browser's archive upload is no longer refused 403 (d581c3bf; `scripts/container-entrypoint.test.mjs`); measured peaks are in `docs/administrator-operations.md`; #1799: an archive over the install's ceiling is refused as a size answer (`src/server/portable-archive-container.test.ts`) and a household backup is never refused for its documents' size; #1797, #1820: an upload is refused once its manifest arrives, and reserves disk as bytes arrive (`src/server/http/archive-upload.ts`); #1823: a refusal for the storage limit says to ask for it to be raised; #1774: the household export runs in the background and the member who started it is emailed when it is ready (ADR-0047); #2151: a household's administrators can download its archive as well as its owners, and members cannot (`tests/integration/portable-archive.test.ts`) |
| RM-108 | A human-readable export and a per-document hash manifest | ORB-FUT-006 | unscheduled | not started | only the machine archive exists; no issue |

### Delivery and release

| ID | Promise | Promised in | Target | Status | Evidence |
| --- | --- | --- | --- | --- | --- |
| RM-109 | CI tests the exact image that may be published, by digest, and promotion never rebuilds | charter V1-REL-01 | v1.0 | delivered | #21, #34, #61; #1482: `promote_stable` reads the digest main's commit was published as and refuses unless `:preview` is the same (6c8146a5; `scripts/promote-stable.test.mjs`); #1564: it exists only on main (6e8be026); #1763: the rig and film browser jobs run nightly only and nothing that publishes waits on them (1a99ba77; `.gitlab-ci.yml` `rig_chromium`); the push to `preview` runs the smoke jobs and `screens_chromium`, and `release-readiness` reads the newest `dev` pipeline for the rig result (`scripts/release-readiness.test.mjs`); #1636: a hotfix push runs fast, policy, integration, image and local smoke only (0b6876935); #2126: `promote_stable` reads the manifest's `image.digest`; #2128: `fast`, `fast_docker` and `integration` are replaced by named chunk jobs, `test:node:*` and `test:integration:*` (ADR-0052; `ci/chunks-jobs.yml`); #2122: a release landing runs `smoke` and `screens_chromium` for the promotion that follows (ADR-0051) |
| RM-110 | Validation evidence is signed and bound to the digest, separate from publication | decision #573 | M5 | delivered | #661; #1824: the signature now travels with the image and covers its SBOM (`scripts/countersign-workflow.test.mjs`) |
| RM-111 | Validation runs on the self-hosted GitLab; releases mirror to GitHub and GHCR | ORB-FUT-008 | M5 | delivered | #801; #1824: GitLab hands each tested build to GitHub through the public `orbit-handoff` repository, and GitHub never connects to GitLab (`.github/workflows/publish-from-gitlab.yml`) |
| RM-112 | Orbit's base image is controlled and upstream fixes reach releases | decision #650 | M5 | delivered | #650, #1081; #1478: the repin reads the publish artifact from main (9ff54d17); #1483: repin and check accept a single-manifest tag (6f679c54); #1101: CI builds pull the base image by digest from the GitLab registry (9378f964) |
| RM-113 | A stable release is accepted by digest on a test bed: update, backup, restore, restart; sign-in, records and documents by the `preview` browser jobs on the same image | charter release acceptance | v0.3 | partial | #1152, #1153, #885, #1638, #1645 closed; update: proven in CI on the promotion merge request from the last three releases (`upgrade_cell`, #1647) and through the launcher on Ubuntu (`upgrade_cell_launcher`, #1666); on Fedora not tested before a release (#2184); backup and restore: the CI drill only, nightly on `dev` and not on the preview image (#1273, #1927), and the repository holds no record of them run on a test bed against the preview digest, nor of a restart; sign-in, records and documents: the smoke jobs on the `preview` push, the rig jobs nightly only (#1763); #1599: the hand sign-in check dropped |

## Mismatches

### Promised but not scheduled in any milestone

- RM-006 identity provider removes or renames a person: no handling, no issue.
- RM-012 retention rules after a deletion: only documents have one, no issue.
- RM-013 mail-in drafts when a user is disabled, and legal hold: no issue.
- RM-028 item assignee: owner decided it (decision #1058), the follow-up issue was never filed.
- RM-036 provider contact details (ORB-FUT-009): deferred, no issue.
- RM-037 and RM-038 summary and AI-proposed notes (ORB-FUT-010): deferred, no issue.
- RM-047 document events visible in the household's own history: no issue.
- RM-051 enhanced mobile capture (ORB-FUT-007): post-v1, no issue.
- RM-068 duplicate comparison (ORB-FUT-001): the register calls mail-in required for v1, yet this part has no issue.
- RM-087 rollback guide: no issue.
- RM-095 provider test actions, RM-097 audit filter (ORB-FUT-004): no issue.
- RM-108 human-readable export and per-document hash manifest (ORB-FUT-006): no issue.

### Site claims the code does not support

- "Every household has its own relay address" (and the tour film): the relay is per user (RM-061).
- "PostgreSQL 17": Orbit runs 18 (RM-088).
- "No invitations": email invitations exist for people without an account (RM-016).
- "The sky's weather = your workload": nothing maps workload to the weather (RM-030).
- "A history for everything": no screen lists an item's history (RM-022).

### Delivered but nobody promised, which the site might claim

- Emailed approval of a sign-in from a new device (`src/server/sign-in-approvals.ts`).
- Email invitations for people with no account (#481).
- Repair mode for failed installs and upgrades (#261).
- Recovery bundle and document-key rotation (#968, #932).
- Household export for owners and administrators, and import for owners (#1002).
- Requests to join a household, seen from the empty sky (#453).
- Sent-reminder history in settings (#1003).
- Maintenance notices with a public status page (#526).
- Mail sent to an unknown relay address is deleted, not kept (owner 2026-10-07: a feature).

### Promises that still stand but are out of date

- ORB-FUT-008 calls GitLab validation a contingency; it has been the primary path since #801. Needs removing from the register.
- The charter's release acceptance cites GitHub issues; the work lives on GitLab.
