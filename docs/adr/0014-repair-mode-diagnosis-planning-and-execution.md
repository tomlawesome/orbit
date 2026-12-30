# ADR-0014: Repair mode — ratified architecture for diagnosis, planning and safe execution

**Status:** Accepted
**Date:** 2026-08-23
**Relates to:** issue #261 (safe diagnostic and repair mode);
[ADR-0004](0004-supported-upgrades-and-recoverable-restore.md) (recoverable
restore owns data-level rollback);
[ADR-0008](0008-installer-resolved-release-digests.md) (digest-pinned image
identity);
[ADR-0011](0011-operator-experience-as-product.md) (launcher owns
presentation; this repository owns the engine);
#383, #435, #436, #437 (shipped repair slices); #260 (superseded in-repo
command centre)

## Context

Issue #261 demands a repair mode that diagnoses a broken deployment read-only,
explains the bounded problem, and performs only explicitly approved recovery
with rollback protection. Its motivating failure is SQLSTATE `28P01`: a new
password file paired with a retained `orbit-db-data` volume. Repair must
recover that without deleting the volume, without printing the password, and
without resetting a password merely because authentication failed.

This is not a greenfield design. `scripts/repair.sh` and
`scripts/repair.test.mjs` are on `dev`, built in owner-decided slices
(2026-08-12/13, history through #383 and #435–#437) and catalogued in
`docs/installer-guarantees.md`. The script already implements: `--check`
(read-only diagnosis, 21 reason classes, enum-only deterministic output),
`--plan` (classified zero-mutation plan), `--execute --safe-only` (the fixed
safe set: fix-permissions, restore-transaction, restart-services, with
per-action self-restore), and `--execute --dangerous`
(rotate-database-credential behind a typed action word and a verified
passphrase-encrypted credential checkpoint). This ADR ratifies that
architecture, states the reasoning it embodies, and decides the remaining
delta: migration/identity diagnosis, configuration-migration recovery, the
`regenerate-secret` executor, support-diagnostics export, and live evidence.

Three surrounding facts shape the design. First, `install.sh` owns a
managed-file transaction whose on-disk evidence is a
`.orbit-install-staging.*` directory holding a `rollback/original/` mirror
tree and a zero-byte `committed` marker — evidence-based, no journal — with a
TypeScript mirror in `src/lib/install-transaction.ts` pinned by
awk-extraction parity tests. Second, ADR-0011 closed #260: the Go launcher
owns interactive presentation and "the launcher's Repair flow" is #261's
surface; the in-image TypeScript engine may never touch Docker (owner
constraint, #295). Third, `install.sh --repair` is today a stub that emits
`repair-unavailable` and returns 3.

## Decision

### 1. The shipped slices are the ratified architecture

The architecture already on `dev` is confirmed, not replaced. Every
acceptance criterion #261 lists for safe diagnosis, plan-before-mutation, the
credential-drift recovery path, the managed-file transaction, and privacy is
met by the shipped slices as catalogued. The criteria still open are:
failed-migration and image-identity diagnosis; configuration-migration
rollback recovery; execution of `regenerate-secret`; allowlisted diagnostics
export; and the live/exact-image test matrix. Those are scoped in the slices
at the end of this document. Implementation continues from the existing
script; nothing shipped is rewritten to match a cleaner-on-paper shape.

### 2. Entry point: standalone, source-less `scripts/repair.sh`

Repair is one script with three modes — `--check`, `--plan`,
`--execute --safe-only|--dangerous` — over one shared phase pipeline:
diagnose, plan, approve, execute, re-diagnose. Facts are collected once per
invocation and every later phase consumes the same findings, which is what
lets `--check` and the tests use identical facts with zero mutation.

`repair.sh` never sources `install.sh`, `configure.sh` or `installer-ui.sh`.
Its only cross-script interactions are subprocess calls:
`bash scripts/configure.sh --check` for configuration verdicts, and
disposable in-container one-offs of `recovery-crypto.mjs` for cryptography.
Reasoning: repair runs precisely when the deployment is broken; inheriting
another script's shell state, or its assumption of a healthy target, is the
failure mode. The cost is deliberate duplication of small recognition
primitives (`is_regular_non_symlink_file`, project-name derivation, the
managed-path allowlist), accepted and held in step by tests and the
guarantee catalogue.

`install.sh --repair` stays a non-executing signpost. Its message is updated
to name `bash scripts/repair.sh --check` instead of "unavailable"; it never
dispatches into repair, because the two scripts have colliding exit-code
vocabularies (install's 3 is "blocked", repair's 3 is "attention") and
because the launcher invokes the deployed `repair.sh` directly.

Presentation is decoupled by contract, not by styling code. Repair's stdout
is unconditionally plain, deterministic, ANSI-free, enum-only — `--plain` is
accepted and inert. The launcher renders the polished experience from that
stream plus the #297 machine-prompt grammar; a bare terminal gets the same
lines plus fixed stderr guidance. The repair line grammar (`finding`,
`diagnosis`, `plan`, `execute`, `execution`, `dangerous`, the prompt fields)
is a versioned machine interface documented in `docs/engine-events.md`;
vocabulary changes land in the same pull request. Named cost: the repository
carries two output grammars (installer-ui events and the repair stream)
until the engine convergence of ADR-0011 unifies them.

### 3. Diagnosis model and the automation contract

Diagnosis is a fixed, ordered probe sequence, read-only by construction: a
loose directory-recognition gate (any Orbit fingerprint; none at all forces
exit 5 with no further reasoning about a stranger's directory); managed-file
type/mode checks; secrets directory and secret files; configuration via the
`configure.sh --check` subprocess (`configuration-incomplete` vs
`configuration-invalid`, never reimplemented); leftover installer staging
evidence; one bounded Docker gate probe (`timeout 5s docker ps -a`, failure
degrades every Docker-backed check to `docker-unavailable`); Compose
interpolation; container and volume ownership; database reachability
(`pg_isready`) and authentication (a literal `SELECT 1`, password delivered
via `docker exec -e PGPASSWORD`, never argv); application container identity
and health, with an unhealthy container's own log classified into
`database-schema-mismatch` or `database-below-floor` (#437) because those are
not restartable and must not masquerade as `application-unhealthy`.
[Superseded: the code now pipes the password over stdin into `docker exec -i` on the database container, not `docker exec -e PGPASSWORD` (#610) — repair.sh:4080-4083.]

The reason classes cover every distinction #261 names: `secret-missing`,
`database-credential-mismatch`, `database-unreachable`,
`database-schema-mismatch`/`database-below-floor` (unsupported schema),
`application-unhealthy`, `stale-container`, `unrelated-resource-present` and
`container-foreign-owner`, `folder-moved` and `folder-elsewhere` (#1576:
containers created from a folder that is gone, or from another one that still
exists; `folder-moved` plans the safe action `recreate-services`,
`folder-elsewhere` is manual), plus `volume-retained-without-credentials` — the
28P01 precursor, detected from the retained volume name and the absent
password file alone, without opening a connection. The delta slice adds
`migration-failed` and `image-identity-mismatch`; the reserved name
`unsupported-schema` is retired as covered by the two #437 classes.
`migration-failed` reads the migrator's own published verdict rather than
re-deriving it (amended 2026-08-23, see Amendments): primarily the same
bounded app-log sentinel scan the #437 classes use, matching
`reason=migration_failed`, which works on a stopped or crash-looping
container; backed, for rotated logs or a removed container, by one
fixed-literal `SELECT` of the migrator's own outcome bookkeeping row
(`drizzle.orbit_migration_runs`, written by the startup wrapper) over the
already-authenticated probe path. `image-identity-mismatch` compares the
running container's content-addressable image ID against the locally-present
image for the digest-pinned `ORBIT_IMAGE` reference — local reads only,
never a registry call. `migration-failed` plans as `manual`: ADR-0004's
update recovery point owns that rollback boundary, and the migrator's
idempotent retry already happens on any restart — repair must not invent a
competing path.

Exit codes are stable per mode and reflect that run's own outcome, never the
target's post-hoc health: `--check` 0 healthy / 3 attention / 4 failed;
`--plan` 0 empty / 3 plan-available / 4 unplannable; `--execute` 0
empty-complete-unactionable / 1 declined / 4 failed / 6 dangerous-batch
refused; 2 usage and 5 not-an-orbit-installation everywhere. Findings print
in a fixed class order so identical state yields byte-identical output. No
path, configured value, SQL text, raw error or secret ever reaches stdout,
argv, environment or logs; hostile labels, filenames and database errors are
bounds-checked untrusted data.

### 4. Ownership proof

Three layers, and "cannot prove" always means "do not touch". Directories:
loose fingerprints admit diagnosis; the strict install.sh recognition
contract governs action. Containers: the Compose project label plus a known
Orbit service label (`orbit-app`, `orbit-db`, `orbit-clamav`, `orbit-tika`,
`orbit-ollama`); a project-labelled container without a service label is
`container-foreign-owner`, planned `manual`, never touched. Volumes: the
`${project}_orbit-db-data` name and label discipline mirrored from
`install.sh`'s `volume_belongs_to_deployment` and
`src/lib/database-volume-safety.ts`; a matching volume under another project
is `unrelated-resource-present`, informational only. Every executor re-proves
ownership immediately before mutating — diagnosis-time identity is never
trusted across the confirmation gap, closing the TOCTOU window the same way
`fix-permissions` re-validates file type before its single chmod.

### 5. Mutation classes and the two-batch approval protocol

Every planned action carries exactly one mutation class — `none`,
`reversible`, `credential-rotation`, `service-restart` — and `backup=` is
explicit per action. There is no destructive class, and none will be added:
deleting a database or document volume lives outside ordinary repair in a
separate exact-target workflow. An unplannable finding degrades to
`action=manual` with one fixed stderr guidance line (fields, never values),
never to a guess.

Execution is two independently planned, approved and reported batches. The
safe batch is an enumerated allowlist — `fix-permissions`,
`restore-transaction`, `restart-services` — authoritative over the
`mutation=reversible` tag by design: `regenerate-secret` is
filesystem-reversible but mints live credential material, a materially
different risk, so it is excluded. `restore-compose-file` (#1484) joined the
allowlist: it puts back a missing `docker-compose.yml` from the deployment's
own pinned image, which is that version's exact file and so a restore, not
fabrication; a Compose file that exists is only ever reported, never replaced.
`restore-secret-placeholder` (#2015, owner answer O1a) joined it too: it
creates the empty `oidc-client-secret` file single sign-on off needs only
when nothing is at that name, never replaces anything and restarts nothing;
it is never a secret, so the exclusion of `regenerate-secret` above is
unchanged. Safe-batch approval is machine-prompt,
then interactive `y`, then non-interactive automation. The dangerous batch
(`rotate-database-credential`, and `regenerate-secret` when its slice lands)
is never automatable: no flag combination runs it unattended; it requires a
typed action word (`rotate`; `regenerate` for the new executor) so
muscle-memory Enter can never fire it, bounded at three attempts, refusal
exiting 6 with zero mutation. Ctrl-C, EOF or decline anywhere precedes all
mutation code. `regenerate-secret` additionally keeps its retention guards:
`postgres-password` is never regenerated while a database volume is retained
(already enforced in planning), and `document-kek` is never regenerated while
a document volume is retained — regeneration is only planned where it cannot
invalidate retained encrypted, session or database state.

Note (#2053): the private push-notification key, `vapid-private-key`, is a
fourth generated file that Repair checks like the other secrets
(`secret-missing`, `secret-permissions`) and never regenerates. It is half of
a pair whose public half is worked out from it (`VAPID_PUBLIC_KEY` in
`.env-orbit` only records it, see the #2055 note below), and only the
engine behind `configure.sh` makes a pair, so a missing key is always planned
`manual`: put back a kept copy, or run `bash scripts/configure.sh`, then
update. Repair still never makes a key: a new key ends every subscription,
and the operator may hold a copy.

Note (2026-12-03, #2055): the private push key is the only stored half of
the pair. Orbit works the public key out from it every time it reads it (the
notification worker and `/api/push/config` share one reader,
`src/server/push-keys.ts`), so a restart between `configure.sh` and the
update loads the whole new pair instead of a new private key with the old
public key. `VAPID_PUBLIC_KEY` stays in `.env-orbit` as a record that
`configure.sh` keeps equal to the private key, correcting it when it differs;
nothing at run time trusts it (owner question O1, answered O1a). Pattern:
single source of truth, derive the dependent value rather than store it.
Staging both halves until the update was rejected: two files cannot be
switched in one step, and a lost-key deployment could not start until then.
The #2053 guidance, run `bash scripts/configure.sh` then update, is
unchanged.

### 6. The credential checkpoint and the 28P01 recovery path

The checkpoint for credential rotation is a credential checkpoint, not a data
dump. `ALTER ROLE` mutates only the role's password hash; the retained
volume's data is untouched; the one thing rotation can lose is the previous
credential, so preserving exactly that is the complete rollback point. A
`pg_dump` checkpoint here would cost time and space proportional to the
database while protecting nothing rotation can harm. Data-affecting repairs
(future migration recovery) must instead reuse `backup.sh`'s verified
`pg_dump` path under ADR-0004 — repair never grows a second data-backup
mechanism.

The checkpoint is created without the application credential: the current
`postgres-password` secret is read from the raw Compose secret mount inside a
disposable `--entrypoint node` one-off and encrypted by
`recovery-crypto.mjs` into the existing ORBKEK01 envelope (scrypt,
AES-256-GCM) under an operator passphrase collected twice, hidden, over stdin
only. The bundle is immediately decrypted back and compared byte-for-byte
before anything else runs; any failure refuses the whole batch
(`checkpoint-failed`, exit 4) with the database untouched. The bundle lives
in a mode-0700 `.orbit-repair-checkpoint.*` directory and its path appears
only as stderr guidance, never on stdout. It was originally never deleted by
the script; since the 2026-11-15 amendment below, an `--execute` run removes
it once that run's own full re-check is clean, and keeps and names it
otherwise.

The 28P01 journey then runs as an ordered step iterator: checkpoint →
generate a fresh 64-hex credential and stage it at a fixed mode-600 path →
`ALTER ROLE` over the local-socket connection inside the proven `orbit-db`
container (no prior knowledge of the lost password needed; SQL piped over
stdin with `ON_ERROR_STOP`, both interpolants restricted-charset, nothing
printed) → rename the staged file onto `postgres-password` → restart only
`orbit-app` → full re-diagnosis. The volume is never deleted, and rotation
never happens merely because authentication failed: it runs only behind the
typed word, and when the matching original password file is recoverable from
transaction evidence, the planned path is `restore-transaction` in the safe
batch instead.

### 7. Managed-file transaction: consume install's evidence, do not share its code

Repair's own mutations use a per-run private recovery directory
(`.orbit-repair-recovery.*`, mode 0700, path never printed, removed at end of
run): the current live state of every path an action will touch is copied in
first; writes are staged and renamed same-filesystem, mode-preserving; a
failing action self-restores every path it touched before reporting `failed`.

The interface to the install machinery is `install.sh`'s on-disk evidence,
not its functions: `restore-transaction` recognizes the
`.orbit-install-staging.*` layout, restores only paths on the mirrored
literal managed-path allowlist (never paths enumerated from the staging
directory, so tampered staging cannot smuggle targets), refuses symlinked
parents on both sides, refuses when the `committed` marker is present (except
for a staging folder that exactly matches the live files with no engine
transaction active, which is removed instead; see the 2026-11-15 amendment),
and removes the staging directory only on full success. The delta
slice extends the same discipline to `configuration.sh`'s
`.orbit-config.rollback` boundary: restore it only when the live `.env-orbit`
fails validation and the rollback copy passes — deterministic, no guessing.
This mirrors rather than shares code because of decision 2's source-less
rule; the parity cost is real and is paid with tests and same-PR catalogue
updates, the same bargain `install-transaction.ts` already made.

### 8. Failure handling

Automatic rollback covers exactly the reversible file changes of a failing
safe action (self-restore from the recovery directory) and the guarantee that
declines and refusals precede all mutation (exits 1 and 6 mean provably
unchanged). A dangerous-step failure stops the iterator at the first failed
step; nothing later runs; every affected plan entry reports `failed`; exit is
4 with a fixed `reason` enum (`checkpoint-failed`/`step-failed`); and stderr
names the manual rollback evidence — the checkpoint bundle path, and the
staged new-credential path when the database may already expect it. Every
`--execute` run ends with a full re-diagnosis in `--check`'s own grammar, so
success is re-proven (configuration, Compose, database authentication,
application health), never declared from the mutation's own exit status.

### 9. Bash now; the engine port later

Repair does not get a TypeScript mirror inside #261. Nearly all of its
diagnosis and all of its execution touch Docker, and the owner's permanent
constraint (#295, baked into `src/cli/orbit.ts`) is that the in-image engine
structurally refuses to spawn `docker` — a port now would either violate that
boundary or mirror only fragments. Its pure-logic dependencies already run in
the right place: configuration verdicts via `configure.sh --check` (itself
engine-delegable) and cryptography via the bundled `recovery-crypto.mjs`.
Behaviour is pinned instead by `scripts/repair.test.mjs` — which spawns the
real script against scratch fixtures and a fake `docker` shim, never a live
daemon — and by the guarantee catalogue's same-PR rule. Named cost: repair's
guarantees stay in the least-testable medium until the catalogued engine port
(ADR-0011, `docs/adr-notes/29x-*-port-plan.md` series) reaches repair; the
catalogue is the portability boundary when it does.

### 10. Support-diagnostics export

Exported diagnostics are the deterministic stream and nothing else: the exact
`--check`/`--plan` output plus one identity line of already-safe metadata
(configuration schema version, applied version, image digest — public values
under ADR-0008). The full content is printed to the terminal and explicitly
confirmed before any file is written. Allowlisting is inherited from the
enum-only output contract rather than implemented as a second redaction layer
that could drift.

## Consequences

- Operators and the launcher get one stable contract: reason classes, action
  classes, exit codes 0–6, and the machine-prompt grammar. Automation reads
  `$?` and the terminal `diagnosis`/`execution`/`dangerous` lines; nothing
  parses prose.
- The safe path is genuinely safe: diagnosis and planning cannot mutate,
  declines and refusals are provably inert, and the dangerous batch cannot
  run unattended. The price is that a fully hands-off "repair everything"
  automation does not exist, by design.
- Recognition primitives exist twice (install.sh and repair.sh) and the
  repair stream exists beside the installer-ui event grammar. Both
  duplications are deliberate isolation with a named maintenance cost, held
  honest by tests and the catalogue until engine convergence.
- Repair never deletes recovery material it created for the operator, with
  one exception: the credential checkpoint, removed after a clean full
  re-check in the same run (amendment 2026-11-15), one that could check
  Docker (addendum 2026-11-19). A checkpoint whose re-check is not clean is
  kept until a later clean run removes it.
- Schema-class diagnosis depends on the application's stable
  `reason=database_mismatch`/`database_below_floor` log vocabulary — a
  cross-layer contract that now must be kept like any other. (Note,
  2026-10-14: the floor was removed in #1403; `database_below_floor` and the
  `database-below-floor` finding no longer exist, and only
  `database_mismatch` remains.)
- Credential rotation depends on local-socket trust inside the `orbit-db`
  container; a change to the Postgres image's auth model revisits decision 6.
- `install.sh --repair` and `repair.sh` keep different exit vocabularies; the
  launcher treats exit codes per script, never as one shared table.

## Alternatives rejected

- **`install.sh --repair` as the real entry point.** Repair must run when
  install-time assumptions are already broken, install.sh's flow expects a
  fetch-and-stage lifecycle, and the exit-code vocabularies collide.
- **Sourcing `installer-ui.sh` for presentation.** Couples recovery logic to
  terminal styling; ADR-0011 already moved presentation to the launcher; the
  deterministic stream is the boundary.
- **Sharing bash functions with install.sh by sourcing.** Inherited shell
  state from a script written for a healthy target is exactly the hazard;
  source-less construction is itself a catalogued guarantee.
- **A TypeScript repair mirror now.** The engine may never touch Docker;
  repair is Docker-shaped; the port is already scheduled with the catalogue
  as its contract.
- **A `pg_dump` data checkpoint before credential rotation.**
  Disproportionate cost for a metadata-only change; the preserved credential
  is the complete rollback point; data checkpoints belong to ADR-0004's
  machinery.
- **Automatic password reset on authentication failure.** Forbidden by #261;
  rotation exists only behind explicit typed-word approval with a verified
  checkpoint.
- **A destructive action class for retained volumes.** Forbidden; data
  deletion lives in a separate exact-target workflow, never in repair's
  table.
- **A transaction journal for repair.** The install machinery is
  evidence-based (mirror tree plus `committed` marker) with no journal to
  replay; repair consumes that evidence rather than inventing a second
  transaction format.
- **One combined confirmation for both batches.** A single yes must never
  cover both a chmod and a credential rotation; each batch keeps its own
  approval and outcome.

## Implementation slices, in order

Slices 1–5 (diagnosis, database/application probes, planning, safe-set
execution, credential rotation) are shipped on `dev`. Remaining:

1. **Migration and identity diagnosis** — `migration-failed` (the migrator's
   published verdict: sentinel scan plus outcome-row backstop; amended
   2026-08-23) and `image-identity-mismatch`; retire the
   `unsupported-schema` reserved name; fixed manual guidance citing the
   ADR-0004 recovery point.
2. **Configuration-migration recovery** — recognize the
   `.orbit-config.rollback` boundary and restore it under the
   restore-transaction discipline, only when the live file fails validation
   and the rollback copy passes.
3. **`regenerate-secret` executor** — dangerous batch, typed word
   `regenerate`, retention guards for `postgres-password` and `document-kek`,
   same enum and exit contract.
4. **Support-diagnostics export** — preview-then-confirm write of the exact
   deterministic stream plus the safe identity metadata line.
5. **Live evidence** — credential-drift (password A retained data, Orbit-side
   B, diagnose, approve, rotate, verify auth and data), retained volume plus
   new target, interrupted configuration migration, cancelled repair,
   idempotent re-run, signal cleanup and hostile-value privacy negatives in
   the acceptance harness; exact-image repair of a disposable
   supported-prior-version deployment with backup/restore compatibility.
6. **Surface** — the launcher Repair flow consumes the documented stream and
   prompts; `install.sh --repair` signposts `repair.sh`; the repair line
   grammar is fully recorded in `docs/engine-events.md`; catalogue entries
   land in the same pull requests throughout.

## Amendments

**2026-08-23 — `migration-failed` mechanism (issue #528).** Decision 3
originally specified a read-only comparison of the applied migration journal
against the journal the pinned image ships. Drizzle wraps each migration in a
transaction and writes its journal row only on success, so a failed migration
rolls back leaving no row: a journal comparison can only ever report
"database behind image" and cannot distinguish "ran and failed" from "never
ran" — the class would misreport by design. Following the established
pattern (Flyway/Liquibase record per-migration outcomes; container platforms
read job status), the migrator now publishes its own verdict — the existing
`reason=migration_failed` log sentinel plus a durable outcome row in
`drizzle.orbit_migration_runs`, a bookkeeping table the startup wrapper
creates itself (deliberately not a journal migration) — and repair.sh reads
that verdict: sentinel scan first, outcome-row backstop when logs are gone.
Superseded en route: `docker exec` into orbit-app to read the shipped
journal (needs a running container — unavailable in exactly the
failed-migration state), and a build-time image label carrying the journal
hash (readable with the app down, but still only detects "behind"). Full
trail on issue #528.

**2026-11-09 — repair starts services that are not running (issue #1535;
owner decisions 7a and 8a, 2026-10-27, on ai/orbit-launcher#256).** A
deployment whose containers are absent or stopped (a failed update, a reboot,
a hand-run `compose down`, a full disk, an update stopped after the commit)
was previously reported as `database-unreachable` and planned `manual`.
Decisions 3 and 5 are amended: a new finding, `services-not-running`, reports
a required service's container (`orbit-db`, `orbit-app`) absent or not running,
and `database-unreachable` narrows to a running database container whose
`pg_isready` did not succeed. A new action, `start-services` (mutation
`service-start`, backup and rollback `not-required`, expect
`services-healthy`), joins the safe batch. It is reconcile to desired state:
Compose's own `up -d --no-build --no-recreate` with the deployment's own
project and files, which creates or starts containers and never touches a
running one, never removes orphans, and is bounded by a timeout as
`install.sh`'s Compose start is (#1518). Repair may start services only when
the deployment is complete on disk and only Docker is missing: any
managed-file, secret, configuration, Compose-interpolation, Docker
availability, ownership, unrelated-resource, unsupported-version,
image-identity, staging-evidence or retained-volume finding (8a) plans
`manual` instead, naming the first of them. Diagnosis remains read-only:
`--check` and `--plan` never start anything; the start runs only under
`--execute`. Full contract in `docs/engine-events.md`, Repair stream.

*Amended 2026-12-03 (#2054):* the command is now
`up -d --no-build --no-deps <the services not running>`, without
`--no-recreate`, so a start loads the settings on disk into every container it
starts: Compose makes a stopped container again when its settings changed. A
running service is never named, so a start still never touches a running one;
Repair names the services it left alone. Before starting, Repair also refuses
when the app container was not made from the image `ORBIT_IMAGE` names, so a
start never switches versions.

*Amended 2026-12-11 (#2102):* `recreate-services` makes the same image check
before it takes the lock, refusing with the same words, since its
`--force-recreate` would otherwise put the app on another version and run its
migrations with no update backup first. `retire-smtp-lines`, whose
`up -d --no-build` starts every service, makes it too, under the lock, after
its confirm-only return (which starts nothing) and before it rewrites
anything, a resumed run included; a refusal releases the lock and records
nothing. All three actions that start containers with Compose
(`start-services`, `recreate-services`, `retire-smtp-lines`) now hold it.

**2026-11-10 — repair does not start Orbit on an unfinished restore (issues
#1804 and #1798).** A restore that stops partway leaves its journal and keeps
Orbit stopped; starting Orbit then puts writes on data the rollback will throw
away. The journal is the restore's lease on Orbit: repair checks it when
planning and again just before acting, and fails closed when it cannot read it.
A new finding, `restore-unfinished` (`target=restore`, `warn`), is raised when
anything is at `<backups>/.orbit-restore/restore.journal` (a symlink too,
never followed, read or removed) or that folder cannot be searched;
`<backups>` is `${ORBIT_BACKUP_DIR:-<deployment folder>/backups}`, the rule
`backup.sh` and `restore.sh` use, so repair must run with the same
`ORBIT_BACKUP_DIR` as restore. It joins the `start-services` preconditions, and
`recreate-services` is now held to the same list, so `services-not-running`
and `folder-moved` are planned `manual` with restore's `--finish`/`--recover`
guidance; repair's other actions are planned as usual. At execution both
actions check the journal again and, when `flock` is available, refuse while
`backup.sh` or `restore.sh` holds `.orbit-backup-restore.lock` (result
`failed`, exit 4, nothing changed). Not covered: the seconds between
`backup.sh` stopping Orbit and its engine taking the lock. Two more
preconditions: `service-restarting` (`target=container`, `fail`, manual: read
the container's logs; not counted as not running) and
`database-volume-missing` (`target=database`, `fail`: no database container
and no database volume, so a start would make a new, empty database). An
undecided folder check (#1798) blocks `start-services` too, and
`do_start_services` re-reads the `working_dir` labels before it acts. A failed
`recreate-services` now gives Docker's words on stderr, and its Compose call is
bounded with `--kill-after` like `start-services`'. install.sh's folder facts
follow repair.sh's rule for a gone folder. Review fixes (#1804): a backups
folder repair cannot search counts as `restore-unfinished` and refuses at
execution; the lock is held by backup, restore and a recovery-bundle export,
and one that is not a regular readable file is refused unopened; a failed
restarting probe leaves the service unknown; a failed volume list keeps
`database-volume-missing` with guidance saying the list failed; and
`--execute` prints each manual entry's guidance, declined or skipped. Full
contract in `docs/engine-events.md`, Repair stream.

*Addendum 2026-11-13 (#1823):* the journal's folder follows `ORBIT_BACKUP_DIR`,
which repair may not have, so `restore.sh` also writes a write-ahead marker,
`<deployment folder>/.orbit-restore-pending`, holding the journal's absolute
path, before it stops Orbit, and removes it only with the journal. Repair
raises `restore-unfinished` for anything at that path (fail closed) and names
the journal from it. `start-services` and `recreate-services` hold the
backup/restore lock across their Compose call (acquire, act, release) instead
of only probing it. The manual guidance names the start command,
`docker compose up -d`.

*Addendum 2026-11-28 (#1988):* an update stopped part way leaves its
write-ahead record, which the next `install.sh --update` resumes, rolls back or
refuses on (rulings G-I). Repair must not act under it: a new finding,
`update-unfinished` (`target=deployment`, `fail`), is raised for a record in
`committed`, `started` or `rolling-back`, or in `backed-up` with its `files/`
copy or a marked staging folder, and for a record whose process is still
running. While it stands every planned action is `manual`; the guidance is the
update's own refusal line for that state. `.stopped` records and records the
next update simply sets aside raise nothing. Contract in
`docs/engine-events.md`, Repair stream.
Later the same day (#1988 notes 74774, 74775): a live record raises the
finding in any state; a stale record and a `pid=` that is not a process
number count as install.sh counts them; and under a dead `committed` or
`started` record with one unmarked staging folder, `restore-transaction` is
planned and may run, the one exception to "every action manual", because it
is the step that lets the update be carried on.

*Addendum 2026-11-12 (audit v0.3.9-b O-R1, #1820):* the lock probe tells
"held" from "cannot be taken". `flock -n` exits 1 silently only when another
process holds the lock; any other failure (for example NFSv4 refusing an
exclusive lock on a read-only descriptor) is reported as such, with flock's
words, and repair still refuses to act, since it cannot establish that
starting Orbit is safe. The lock stays opened read-only and is never created.
Not taken, left to the owner: probing with a write-opened descriptor, as the
engine does, which would make the check work on NFSv4 but would have repair
create or change a file in the backups folder.

**2026-11-15 — repair removes its credential checkpoint after a clean
re-check (issue #1834; owner decision 11b, 2026-11-14).** Decision 6 and its
"never deletes recovery material" consequence are amended for the credential
checkpoint only. An `--execute` run removes the
`.orbit-repair-checkpoint.*` directories that existed when it started, plus
the one it created (never one another run creates mid-run), once its full
re-diagnosis is clean (`diagnosis result=healthy`: no credential finding,
services ready) and no action in the run failed; "Orbit started" is never
enough. Why: the checkpoint holds the *old* database password, and after the
`ALTER ROLE` lands it opens nothing except a volume snapshot the operator
took themselves, so keeping it only leaves a stale credential on disk. If
the re-check is not clean, the checkpoint is kept, its path is named on
stderr, and the run says to re-run repair; a later `--execute` run removes
it after its own clean re-check. `--check` and `--plan` never remove it.
Only a real, readable directory holding nothing but the bundle is removed;
anything else under that name is named and left alone. When repair refuses
the deployment's version (exit 6), the kept line's next step is to fix the
version, since a re-run would refuse the same way. Every other piece of recovery
material keeps decision 6's rule, with one more exception (issue #1834, slice
4): an `.orbit-install-staging.*` folder from a killed run is removed, even
when marked committed, when no engine transaction is active (no
`.orbit-engine.lock`, or a regular file older than the engine's ten-minute
reclaim age) the lock file opens read-write and no other process holds it, at least one original was saved, and every saved file matches the live one exactly (no managed
path live without a saved original, no differing mode). Otherwise the
restore-transaction rules above apply unchanged.

*Addendum 2026-11-18 (#1890, amends the #1820 addendum's "opened read-only"):*
repair opens the backup/restore lock read-write only, never read-only,
whoever runs it, and refuses a lock it cannot open that way as `unwritable`
(exit 4 for the acquiring actions, as for `unreadable`). Why: a read-write
open of a FIFO swapped in after the lstat returns at once (POSIX), where a
read-only one waits for a writer, so the #1873 X3 lstat-open-fstat-compare
holds with no wait. The open writes, truncates and changes nothing. The cost
is a lock the user can read but not write, which the engine (mode 0600) and
repair (`umask 077`) never make; root already opened it read-write. Rejected:
(b) a timeout-bounded read-only open, which races the swap; (c) a helper
that opens with `O_NONBLOCK` (python3, perl or node), which repair.sh does
not depend on today.
The same holds for the engine's `.orbit-engine.lock` (#1897): repair opens
it read-write only before it removes a staging folder or restores from one, and a lock that
will not open that way, is not a regular file at the stat just before the
open, or opens as anything but that same file, is never taken as idle; restore-transaction refuses, saying the lock "could
not be opened for writing".
#1899 (note 64000): `<>` creates a lock that vanished between the stat and the open, and no shell open avoids that (the stat's identity is the device, inode and change time, so a lock recreated on a reused inode number is still told apart, #1906), so the file is kept (a lock file is never deleted, which would split holders across two inodes) and made the owner's: empty, mode 0600 and, as root, chowned to the deployment folder's owner; the action still refuses, and a failed chown is named in the refusal.

*Addendum 2026-11-19 (#1874 O-S2, amends the 2026-11-15 amendment's "clean"):*
a clean re-check also needs Docker checked. `docker-unavailable` is info
severity, so a re-check that never reached Docker can still read
`diagnosis result=healthy`, yet nothing in it confirmed the rotated password
works. Such a run keeps the checkpoint, says Docker could not be checked,
and gives the next step (make the docker CLI and daemon reachable, then run
repair again); the first later run whose re-check is clean removes it.

*Addendum 2026-11-29 (#2014, narrows the 2026-11-10 "repair never reads the
journal"):* one backup folder belongs to one install; two installs sharing a
folder is not supported (`docs/upgrades-and-backups.md` says so), and the code
still guards, because `--recover` run from another install would write this
install's checkpoint over it. The journal is a lease that records its owner.
Each install has a name, `<deployment folder>/.orbit-install-id`: one line of
32 lowercase hex characters from the system's random source, made only by the
engine when a fresh restore or the recovery import is about to write its first
journal, published whole or not at all, never over an existing file and never
rewritten; it is in no backup or bundle, and the installer and repair never
remove, move or list it. Every journal the engine writes carries
`install_id=<id>` (`format_version` stays 1). Recover and finish refuse a
journal that names another install, refuse one that names no install unless
the marker shows it is this one's or the person claims it
(`ORBIT_RESTORE_CLAIM=yes`), and refuse when the id file cannot be read.
Repair may now read the journal's `install_id` line, only that line and never
through a link: a journal shown to be another install's (a regular, readable
file of at most 65536 bytes with no NUL byte, with exactly one well-formed `install_id=` line that differs from this
folder's id, or this folder has none, and nothing at this folder's
`.orbit-restore-pending`) does not raise `restore-unfinished`, does not hold
the start guards, and is not a restore under way for `update-unfinished`.
Anything short of that counts as before (fail closed). No new finding and no
new repair line. Contract in `docs/engine-events.md`, Repair stream.
