#!/usr/bin/env bash
set -Eeuo pipefail

# Orbit repair mode — safe diagnostic + planning + STAGE-ONE/STAGE-TWO
# executor (issue #261, slice 4/5).
#
# Supported invocations:
#   bash scripts/repair.sh --check [--plain]              (slices 1+2: read-only
#                                                           diagnosis)
#   bash scripts/repair.sh --plan  [--plain]               (slice 3: read-only
#                                                           diagnosis, then a
#                                                           proposed, classified
#                                                           repair plan — still
#                                                           zero mutation)
#   bash scripts/repair.sh --execute --safe-only [--plain] (slice 4 stage one:
#                                                           diagnosis + planning,
#                                                           then execution of
#                                                           ONLY the safe/
#                                                           reversible action
#                                                           set)
#   bash scripts/repair.sh --execute --dangerous [--plain] (slice 5 stage two:
#                                                           diagnosis + planning,
#                                                           then — subject to
#                                                           interactive/
#                                                           machine-prompt
#                                                           approval only, see
#                                                           "EXECUTE MODE
#                                                           (--execute
#                                                           --dangerous)" below
#                                                           — execution of the
#                                                           rotate-database-
#                                                           credential action)
#   bash scripts/repair.sh --export-diagnostics [--plain]  (issue #531, ADR-0014
#                                                           decision 10: preview
#                                                           then confirm then
#                                                           write the exact
#                                                           --check/--plan
#                                                           deterministic stream
#                                                           plus one identity
#                                                           line — see "EXPORT
#                                                           MODE
#                                                           (--export-
#                                                           diagnostics)" below)
# `--safe-only` and `--dangerous` may be combined in one `--execute`
# invocation (each batch keeps its own independent approval and outcome); at
# least one of the two is REQUIRED alongside `--execute`, so a bare
# `--execute` is refused with a usage error rather than silently running only
# part of a repair. `--plain` is tolerated anywhere in the argument list;
# output is unconditionally plain regardless of it. Exactly one of
# `--check`/`--plan`/`--execute`/`--export-diagnostics` is required.
# `--safe-only`/`--dangerous` are accepted only alongside `--execute`. Any
# other combination, flag, or positional argument is a usage error.
#
# This script is deliberately standalone and source-less: it never sources
# install.sh, configure.sh or installer-ui.sh, and it copies only the
# minimal filesystem-recognition CONCEPTS it needs from install.sh
# (is_regular_non_symlink_file / is_real_non_symlink_directory / has_mode /
# managed-file and secrets-directory recognition, Compose project-name
# derivation, and — new this slice — the staged-transaction rollback shape
# `prepare_rollback_area`/`rollback_transaction` establish). Configuration
# syntax/schema/secret readiness is NOT reimplemented here: it is delegated
# to `bash scripts/configure.sh --check` and its output/exit status is
# mapped onto this script's reason classes.
#
# READ-ONLY BY CONSTRUCTION (--check / --plan only)
# --------------------------------------------------
# Under `--check` and `--plan` this script never writes, creates, chmods,
# starts, stops, or deletes anything in the deployment. It never uses mktemp
# inside the installation directory (its two scratch files, the
# configure.sh --check stderr capture and the image's Compose copy, live in
# $TMPDIR and are removed before the run ends). What it asks Docker for:
#   - two throwaway containers, each `docker run --rm --network none` of an
#     image already present locally, removed on exit and visible in
#     `docker events`, each with its own mounts:
#       the configuration check, `bash scripts/configure.sh --check`
#       (Step 5), which runs the engine inside the image configure.sh
#       resolves (a `.orbit-image` pin at the deployment root, else
#       `.env-orbit`; an exported ORBIT_IMAGE is dropped at the start,
#       #2106) with the deployment directory bind-mounted read-only at
#       /orbit-deploy — `.env-orbit` and `.orbit-secrets` included,
#       readable, not writable. configure.sh
#       pulls a digest it cannot find locally, so this script first checks
#       the image it will resolve, read from the same places in the same
#       order (engine_image_present), and skips the check as
#       docker-unavailable when it is absent;
#       the Compose-file read, `docker run --rm --pull never --network none
#       --entrypoint cat <pinned image> /opt/orbit/deploy/docker-compose.yml`
#       (Step 4b), which mounts nothing;
#   - reads: `docker inspect`, `docker image inspect`, `docker info` (from
#     configure.sh, to tell rootless from rootful), `docker ps`,
#     `docker volume ls`/`inspect`, `docker logs`, `docker compose config`,
#     and the `docker exec` probes of this deployment's own containers
#     described below, `orbit mail-sending-status` in orbit-app among them
#     (#1817, part of Step 12: a read of the database's done-marker, asked only when
#     SMTP artefacts remain).
# Nothing else: never create/cp/rm, start, stop, kill, pull, compose up or
# down. A Docker endpoint that refuses `run` (a verb-restricted socket proxy)
# loses only those two (start-services' Compose start, #1535, runs only under
# --execute, never here): the configuration check is reported as a
# configuration finding (configuration-invalid, since Docker's refusal
# reaches stderr), and the Compose-file read adds nothing, so a missing
# docker-compose.yml stays managed-file-missing (a manual step) and drift
# is not reported.
# Each docker read is optional: if the `docker` CLI is unavailable or the
# daemon cannot be reached, the affected checks are reported as
# `class=docker-unavailable` and diagnosis continues with everything else
# that can still be checked read-only. `--execute` is the one and only
# invocation that ever mutates the deployment, and even then only the fixed
# safe action set documented below — see "EXECUTE MODE" further down.
#
# This slice adds exactly two more read-only primitives, both narrowly
# scoped: `docker exec <this deployment's orbit-db container> pg_isready`
# and `docker exec <same container> psql -c 'SELECT 1'`. Neither mutates
# anything server-side (`pg_isready` opens and immediately closes a
# connection; `SELECT 1` reads no table and touches no data) and both only
# ever target the orbit-db container whose Compose project/service labels
# were already proved to belong to this deployment (the same label proof
# Step 10 uses). This is still within the read-only contract: it is a
# client-side probe of reachability and authentication, not a database
# mutation, a schema inspection, or an application-data query. The
# PostgreSQL password never appears in argv or output — see "Database
# credential handling" below.
#
# Database credential handling
# ------------------------------
# No database password is observable via `ps`, this script's stdout/stderr,
# or docker/shell logging. Probe path: a reader in the app container (or, for
# the migration-failed backstop only, the database container) prints the
# `postgres-password` file, piped into `docker exec -i` on the database
# container, where the probe reads it from stdin; no host process holds it
# (not argv, an environment variable or a shell variable; #610). Rotation
# path: do_rotate_credential_step holds the new password in a `local` shell
# variable, `new_password`, emptied after use; it is written to the staged
# secret file and piped in with the `printf` builtin, never in argv or any
# output. `set -x` is never enabled. Captured `psql` output is inspected only
# in-process to classify the result; it is never printed, logged or reported.
#
# OUTPUT CONTRACT (--check)
# ---------------------------
# One finding per line:
#   finding class=<reason-class> target=<target-class> severity=<info|warn|fail>
# Enums only — stdout never contains a path, a configured value, or a
# secret. A final line always follows:
#   diagnosis result=<healthy|attention|failed> checked=<n> skipped=<n>
# Output is always plain deterministic text: no ANSI, no cursor control,
# regardless of terminal or the (accepted but inert) --plain flag. Findings
# are grouped in a fixed class order (see `class_order` below) so that the
# same on-disk/daemon state always produces byte-identical output.
#
# EXIT CODES (--check)
# ----------------------
#   0  healthy    — no findings at all
#   3  attention  — only warn-severity findings (no fail-severity finding)
#   4  failed     — at least one fail-severity finding
#   2  usage error
#   5  not-an-orbit-installation — the target directory carries no
#      recognizable Orbit installation evidence at all; every other check
#      is skipped because there is nothing safe to reason about.
#
# REASON CLASSES (this slice)
# -----------------------------
#   not-orbit-directory          — no Orbit installation evidence found at all.
#   update-unfinished            — (#1988) an update's record,
#                                   orbit-install-backups/<stamp>/update-record,
#                                   in committed, started or rolling-back, or
#                                   in backed-up with its files/ copy or a
#                                   staging folder with the committed marker
#                                   (a .stopped record never). Severity fail,
#                                   target deployment, planned manual with the
#                                   update's own line for that state; while
#                                   it stands every other action is planned
#                                   manual, so nothing is changed, but for
#                                   restore-transaction beside a committed
#                                   record and, for a record that cannot be
#                                   carried on, set-update-aside.
#   restore-unfinished           — (#1804) a restore left its journal:
#                                   anything at
#                                   <backups>/.orbit-restore/restore.journal
#                                   (a symlink too, dangling or not; never
#                                   followed, read or removed), or that
#                                   folder or the backups folder exists
#                                   but cannot be searched.
#                                   <backups> is ${ORBIT_BACKUP_DIR:-./backups},
#                                   as backup.sh and restore.sh read it, so
#                                   repair must run with restore's
#                                   ORBIT_BACKUP_DIR; or (#1823 O-S1) anything
#                                   at <deployment folder>/.orbit-restore-pending,
#                                   restore.sh's write-ahead marker holding the
#                                   journal's absolute path, found whatever
#                                   ORBIT_BACKUP_DIR says (a symlink, an
#                                   unreadable or wrong-type marker counts: fail
#                                   closed). warn. Not a counted
#                                   check. Manual; a start-services
#                                   precondition, so services-not-running and
#                                   folder-moved are planned manual too.
#   managed-file-missing         — .env-orbit or docker-compose.yml absent
#                                   (or present as the wrong type).
#   managed-file-symlink         — .env-orbit or docker-compose.yml is a symlink.
#   compose-file-restorable      — docker-compose.yml is absent AND the
#                                   deployment's own pinned image (the
#                                   ORBIT_IMAGE digest in .env-orbit, already
#                                   present locally) carries its deployment
#                                   assets (label io.orbit.deployment-assets)
#                                   including that file (#1484). Replaces
#                                   managed-file-missing for the Compose file
#                                   only; severity fail. When the image cannot
#                                   be read (not pulled, label or file absent,
#                                   Docker unavailable) the finding stays
#                                   managed-file-missing and the manual step
#                                   is unchanged.
#   compose-file-drift           — docker-compose.yml exists but differs from
#                                   the image's copy (#1484). Always info
#                                   severity: a deliberate edit is not an
#                                   unhealthy deployment, and nothing here
#                                   ever replaces the file. The differing
#                                   lines go to stderr, never to stdout or an
#                                   export.
#   scanner-configuration-mismatch — DOCUMENT_SCAN_MODE (the operator's
#                                   choice) and the scanner-off overlay in
#                                   COMPOSE_FILE disagree (#1170). fail when
#                                   the overlay is listed but the mode is
#                                   required or unset (no scanner runs, so
#                                   every upload is held); info when the mode
#                                   is disabled and the overlay is missing
#                                   (an idle scanner still runs). Scanner off
#                                   with both in step is healthy, not a
#                                   finding. The fail case plans as manual
#                                   (configure.sh --set-scanner writes both);
#                                   the info case is reported, never planned.
#   managed-file-permissions     — .env-orbit exists but is not mode 600.
#   secrets-directory-invalid    — .orbit-secrets missing, symlinked, the
#                                   wrong type, or not mode 700 (any one
#                                   reason collapses to this single class).
#   secret-missing                — a required secret file is absent or empty:
#                                   session-secret, postgres-password,
#                                   document-kek, vapid-private-key (#2053), or
#                                   oidc-client-secret. An empty
#                                   oidc-client-secret is no finding when
#                                   placeholder_ok holds (#2015).
#   secret-placeholder-missing    — oidc-client-secret is absent while
#                                   placeholder_ok holds: single sign-on off in
#                                   a trusted .env-orbit and no
#                                   OIDC_CLIENT_SECRET_FILE (#2015). Raised in
#                                   place of secret-missing; severity warn. The
#                                   empty file is what Docker needs to start;
#                                   no secret is missing.
#   secret-permissions            — a managed secret file is a symlink, the
#                                   wrong type, or not mode 600.
#   configuration-incomplete      — `configure.sh --check` exited non-zero
#                                   with only readiness output on stdout
#                                   (required fields not yet ready).
#   configuration-invalid          — `configure.sh --check` exited non-zero
#                                   and also wrote to stderr (a structural
#                                   problem: unreadable/unsafe .env-orbit or
#                                   a missing .env-orbit.example template).
#   configuration-migration-interrupted — replaces configuration-invalid/
#                                   configuration-incomplete for this run
#                                   (ADR-0014 decision 7): fires only when
#                                   the live .env-orbit fails validation AND
#                                   configuration.sh's own
#                                   `.env-orbit.orbit-config.rollback` copy
#                                   exists, is a regular non-symlink file
#                                   mode 600, and itself passes the same
#                                   configure.sh --check semantics — a
#                                   deterministically recoverable interrupted
#                                   `configuration.sh --migrate` run.
#   deployment-version-unsupported — .env-orbit is readable but its
#                                   ORBIT_CONFIG_APPLIED_VERSION is absent
#                                   or not a well-formed vX.Y.Z (ADR-0016).
#                                   Absence fails closed: every install
#                                   writes the key, so a readable file
#                                   without it is the signature of a
#                                   hand-assembled deployment.
#                                   The check is skipped (never
#                                   failed) while a configuration finding
#                                   is present this run — a half-written
#                                   .env-orbit legitimately lacks the key,
#                                   and the restore that repairs it must
#                                   not be refused by it. While this
#                                   finding is present, --execute refuses
#                                   the entire batch — see EXIT CODES
#                                   (--execute).
#   staging-evidence-present       — a leftover `.orbit-install-staging.*`
#                                   directory from an interrupted installer
#                                   transaction (see issue #291 comment on #261).
#   compose-interpolation-failed   — `docker compose config --quiet` failed
#                                   against the managed files.
#   docker-unavailable              — the `docker` CLI/daemon could not be
#                                   used for the affected check(s).
#   container-foreign-owner         — a container carries this deployment's
#                                   Compose project label but not a known
#                                   Orbit service label.
#   folder-moved                    — (#1576) a container of this project
#                                   was created from a folder that no
#                                   longer exists (its Compose
#                                   working_dir label). fail. Plans
#                                   recreate-services. The old folder's path
#                                   goes on stderr only, never stdout.
#   folder-elsewhere                — (#1576) a container of this project was
#                                   created from another folder that still
#                                   exists. fail. Manual only; wins over
#                                   folder-moved. A label that is not
#                                   absolute, is over 4096 bytes or holds a
#                                   control character gives neither finding,
#                                   leaves the check undecided (skipped) and
#                                   is never printed.
#   volume-retained-without-credentials — the #261 fixed-project collision:
#                                   the retained `orbit-db-data` volume for
#                                   this project exists while the database
#                                   password secret file is missing — the
#                                   SQLSTATE 28P01 precursor, detected
#                                   without ever touching the database.
#   document-volume-retained-without-key — ADR-0014 decision 5's second
#                                   retention guard: the retained
#                                   `orbit-documents-data` volume for this
#                                   project exists while document-kek is
#                                   missing. Mirrors
#                                   volume-retained-without-credentials
#                                   exactly (volume-name match plus the local
#                                   absence of the secret file); unlike that
#                                   class there is no rotate equivalent, so
#                                   it plans as manual, never a guessed fix.
#   unrelated-resource-present      — a database or document volume matching
#                                   Orbit's naming pattern exists under a
#                                   different Compose project than this
#                                   deployment's.
#   service-restarting              — (#1804) a required service's container
#                                   keeps restarting (Docker status
#                                   `restarting`). fail. Manual: read its
#                                   logs. Not counted for
#                                   services-not-running, and a start-services
#                                   precondition, so no start is planned
#                                   beside it; the database checks still run
#                                   against a restarting orbit-db.
#   database-volume-missing         — (#1804) beside services-not-running:
#                                   there is no orbit-db container at all
#                                   (not merely a stopped one) and this
#                                   project's database volume does not exist
#                                   (or could not be listed), so a start
#                                   would make a new, empty database. fail.
#                                   Manual; a start-services precondition.
#   services-not-running            — a required service's container
#                                   (orbit-db, orbit-app) is absent or not
#                                   running (#1535). Read with `docker ps`
#                                   under this deployment's own project and
#                                   service labels; a failed probe or more
#                                   than one running container proves
#                                   nothing and adds no finding.
#   database-unreachable            — this deployment's orbit-db container is
#                                   running, but `pg_isready` did not succeed
#                                   within the bounded probe (narrowed by
#                                   #1535: an absent or stopped container is
#                                   services-not-running instead).
#   database-credential-mismatch    — `pg_isready` succeeded (the server is
#                                   accepting connections) but authenticating
#                                   with the managed `postgres-password`
#                                   secret failed with a password/SQLSTATE
#                                   28P01-style error — the motivating
#                                   failure of issue #261.
#   database-credential-unverifiable — a distinct outcome from either of the
#                                   two above (issue #1026): the application
#                                   container exists but never held still
#                                   long enough, within a generous bounded
#                                   wait, to read its own copy of the
#                                   credential and prove it either way. Never
#                                   guessed as a match or a mismatch — this
#                                   check cannot tell a wrong credential
#                                   apart from an application crash-looping
#                                   for an unrelated reason — and never
#                                   planned as an automatic action (falls to
#                                   `action_for_class`'s `manual` default),
#                                   so it can never reach the dangerous
#                                   batch's rotate path on a guess.
#   stale-container                 — this deployment's orbit-app container
#                                   is running an image identity that does
#                                   not match `ORBIT_IMAGE` in `.env-orbit`
#                                   (the configuration was updated but the
#                                   container was never recreated).
#   application-unhealthy           — this deployment's orbit-app container
#                                   exists but Docker reports its health
#                                   status as `unhealthy`.
#   database-schema-mismatch        — the application refused to start because
#                                   the database was migrated by a different
#                                   build. Reported instead of, not as well
#                                   as, application-unhealthy: restarting
#                                   cannot change either side (#437).
#   migration-failed                 — the migrator (drizzle) threw applying a
#                                   migration and rolled it back, leaving no
#                                   applied journal row: detected primarily by
#                                   extending the existing #437 app-log
#                                   sentinel scan to also match
#                                   `reason=migration_failed` (works on a
#                                   stopped/crash-looping container), with a
#                                   backstop single fixed-literal `SELECT` of
#                                   the migrator's own outcome bookkeeping row
#                                   over the already-authenticated probe path
#                                   for when logs have rotated or the
#                                   container is gone (issue #528).
#   image-identity-mismatch          — this deployment's orbit-app container's
#                                   actual running image ID does not match the
#                                   locally-present image for the
#                                   digest-pinned `ORBIT_IMAGE` reference —
#                                   distinct from stale-container, which only
#                                   compares the `Config.Image` string (issue
#                                   #528).
#
# PLAN MODE (--plan) — issue #261 third slice, STILL ZERO MUTATION
# --------------------------------------------------------------------------
# `--plan` runs exactly the same read-only diagnosis as `--check` above
# (every reason class in `class_order`, the same optional docker probes,
# the same read-only-by-construction guarantees) and then, instead of printing
# `finding`/`diagnosis` lines, prints a PROPOSED, CLASSIFIED plan derived
# from the findings and exits. It performs no filesystem write, no chmod, no
# docker mutation, and no confirmation prompt — approval and execution are
# slice 4, layered on top of this same read-only diagnosis contract (see
# "EXECUTE MODE" below).
#
# Severity gate — applied BEFORE the action-class mapping below:
#   Only warn- and fail-severity findings are ever planned. An
#   info-severity finding (today: `docker-unavailable`,
#   `unrelated-resource-present`; also any future info-severity class)
#   produces NO plan line at all and is not counted toward `actions` or
#   `manual`. This exists because `--check` itself never lets an
#   info-severity finding make the deployment anything other than
#   `healthy` (see `print_check_lines`'s severity-to-`worst` mapping above)
#   — `--plan` must not contradict that verdict for the identical
#   on-disk/daemon state by treating a purely informational finding as a
#   problem requiring manual intervention. Concretely: a diagnosis
#   containing only info-severity findings (e.g. Docker unavailable,
#   nothing else wrong) yields `plan result=empty actions=0 manual=0` and
#   exit 0 under `--plan`, matching `--check`'s `result=healthy` exit 0 for
#   that same state.
#
# Output contract (--plan):
#   One line per warn/fail-severity finding (see the severity gate above),
#   in the same fixed `class_order`:
#     plan action=<action-class> resolves=<reason-class> mutation=<none|reversible|credential-rotation|service-restart|service-start|containers|secret-deletion> backup=<required|not-required> target=<finding-target> rollback=<recovery-directory|backup-folder-except-secret|credential-checkpoint|prior-mode|not-required> expect=<enum>
#   The trailing three fields are criterion 6's preview contract (#681):
#   the affected target (the finding's own enum-only target field), the
#   named rollback point (rollback_for_action), and the expected result if
#   the action succeeds (expected_for_action). All enum-only, never a path
#   or a value.
#   A finding with no safe automatic action instead emits:
#     plan action=manual resolves=<reason-class> mutation=none backup=not-required target=<finding-target> rollback=not-required expect=operator-action
#   paired with one human-readable line on STDERR naming the exact safe
#   manual step or evidence to collect for that reason class — field names
#   only (e.g. "the target managed file", "the flagged container's
#   labels"), never a path, a configured value, or a secret. A terminal line
#   always follows on stdout:
#     plan result=<empty|ready|manual-required> actions=<n> manual=<n>
#   where `actions` counts emitted automatic-action lines and `manual`
#   counts emitted `action=manual` lines (actions + manual == total
#   PLANNED, i.e. warn/fail-severity, findings — info-severity findings are
#   excluded from this count entirely, not merely uncounted extras).
#   Output is plain deterministic text (no ANSI/cursor control) regardless
#   of `--plain`, and is byte-identical for byte-identical findings, exactly
#   like `--check`.
#
# Exit codes (--plan):
#   0  empty           — no warn/fail-severity findings at all (nothing to
#      plan; matches --check's own `healthy` verdict for the same state,
#      even if info-severity findings such as docker-unavailable exist).
#   3  plan-available   — at least one automatic (non-manual) action was
#      planned, regardless of whether manual-only findings also exist
#      alongside it.
#   4  unplannable-failures-present — one or more warn/fail-severity
#      findings exist but NONE of them has a safe automatic action (every
#      plan line is `action=manual`).
#   2  usage error.
#   5  not-an-orbit-installation — identical trigger/meaning to `--check`;
#      the single `not-orbit-directory` finding is fail-severity, so it
#      still passes the severity gate and is planned as `action=manual`
#      (and its manual-step line still printed) before the forced exit 5,
#      so the same evidence is visible under either mode.
#
# Destructive actions are NEVER planned, in this slice or any later one.
# Deleting a database/document volume or any other data-destroying recovery
# lives outside ordinary repair in a separate exact-target workflow (see
# issue #261's acceptance criteria) — this action-class table below has no
# destructive entry and none will be added to it; an unplannable finding
# always degrades to `action=manual`, never to a guessed destructive fix.
#
# Action-class mapping table (reason class -> action class), and the
# mutation/backup rationale for each action class:
#
#   restore-transaction        <- staging-evidence-present,
#                                   configuration-migration-interrupted
#     mutation=reversible backup=required. Restoring a recognized prior
#     managed-file transaction overwrites the *current* (possibly still
#     valid) live managed files with the staged prior-good copies, so a
#     fresh backup of the current live state is required before slice 4
#     may perform this overwrite, even though the staging evidence itself
#     already holds the content being restored. ADR-0014 decision 7 extends
#     this same action class to a second, unrelated boundary —
#     configuration.sh's own `.orbit-config.rollback` copy of .env-orbit —
#     with the identical mutation/backup rationale; see
#     do_restore_configuration_rollback for the implementation.
#
#   fix-permissions             <- managed-file-permissions,
#                                   secret-permissions,
#                                   secrets-directory-invalid
#     mutation=reversible backup=not-required. A mode-only change
#     (chmod back to 600/700) never rewrites file content, so there is
#     nothing to lose and nothing to back up; the change is trivially its
#     own inverse.
#
#   restore-compose-file        <- compose-file-restorable
#     mutation=reversible backup=not-required. Puts back a MISSING
#     docker-compose.yml from the deployment's own pinned image: the image is
#     the exact file for that version (the installer extracts the same file
#     from the same assets), so this is a restore, not fabricated content.
#     Written byte for byte (the image's file streamed to a temporary file
#     beside the target, then an atomic no-clobber rename), mode 0644 as the installer leaves it,
#     owned like the folder. Nothing existed, so there is nothing to back up;
#     the undo is removing the file. A present file is never touched, whether
#     or not it matches the image (compose-file-drift only reports).
#
#   restore-secret-placeholder  <- secret-placeholder-missing (#2015)
#     mutation=reversible backup=not-required rollback=not-required
#     expect=placeholder-restored. Puts back the EMPTY oidc-client-secret
#     file the installer writes when single sign-on is off: create-if-absent
#     (an exclusive temporary file, then an atomic no-clobber rename), never
#     replacing anything. It is never a secret (EXCEPTION 3 below). Nothing
#     existed, so there is nothing to back up; the undo is deleting an empty
#     file. In the stage-one safe batch (#2015, owner answer O1a, note
#     84196); `--execute --dangerous` alone reports it skipped.
#
#   regenerate-secret           <- secret-missing, ONLY for a generated
#                                   non-user secret whose regeneration
#                                   cannot invalidate retained encrypted
#                                   state (session-secret; also
#                                   postgres-password when no retained
#                                   database volume is present, and
#                                   document-kek when no retained document
#                                   volume is present — see the two
#                                   exceptions immediately below). Never
#                                   oidc-client-secret (SF2-F10, third
#                                   exception below): that credential is
#                                   issued by the identity provider, not
#                                   generated by Orbit, so there is nothing
#                                   safe to mint. Never vapid-private-key
#                                   (#2053, fourth exception below): it is
#                                   half of a pair.
#     mutation=reversible backup=not-required. The finding fires only when
#     the secret file is absent/empty, so there is no valid prior secret
#     content to lose or back up.
#
#     EXCEPTION 1 — postgres-password is explicitly EXCLUDED from
#     regenerate-secret whenever a `volume-retained-without-credentials`
#     finding is also present in the same diagnosis (the #261 fixed-project
#     collision: a retained `orbit-db-data` volume still holds the OLD
#     role's password hash). Minting an unrelated new password there would
#     not fix authentication — it would just create a second, still-broken
#     credential. That specific secret-missing finding is instead planned
#     as rotate-database-credential, below, so a retained-volume postgres
#     password is NEVER auto-regenerated.
#
#     EXCEPTION 2 — document-kek is explicitly EXCLUDED from
#     regenerate-secret whenever a `document-volume-retained-without-key`
#     finding is also present (ADR-0014 decision 5's second retention guard):
#     a retained `orbit-documents-data` volume holds documents encrypted
#     under the OLD key, and minting a new one would leave them permanently
#     unreadable. Unlike EXCEPTION 1, there is no rotate equivalent to route
#     to — that specific secret-missing finding is instead planned as
#     `manual`, below the action-class table, so a retained-volume
#     document-kek is NEVER auto-regenerated either.
#
#     EXCEPTION 3 (SF2-F10) — oidc-client-secret is UNCONDITIONALLY
#     EXCLUDED from regenerate-secret, with no retained-volume precondition:
#     unlike the other three generated secrets, it is issued by the
#     identity provider, not minted by Orbit, so a random replacement would
#     not match what the provider has on file — it would just be a
#     different wrong value. Always planned as `manual`, pointing at
#     `bash scripts/configure.sh --set-oidc-secret`. The empty placeholder
#     single sign-on off needs is a different action
#     (restore-secret-placeholder, above) and is never a secret.
#
#     EXCEPTION 4 (#2053) — vapid-private-key is UNCONDITIONALLY EXCLUDED
#     from regenerate-secret: it is the private half of the push-notification
#     key pair; Orbit works the public half out from it (VAPID_PUBLIC_KEY in
#     .env-orbit only records it, #2055). Repair cannot make a P-256 key (only
#     the engine can, through configure.sh), regenerate-secret would write the
#     wrong shape, and a new key ends every subscription. Always planned
#     as `manual`: put back a kept copy of the file, or run
#     bash scripts/configure.sh, which makes a new pair, then update.
#
#     NOTE (stage two, since this slice): despite being classified
#     mutation=reversible above, regenerate-secret is NOT in stage one's
#     executable safe set — see "EXECUTE MODE (--execute --safe-only)" below.
#     The stage-one safe set is named explicitly by action class: the three
#     the owner ratified on 2026-08-13 (fix-permissions, restore-transaction,
#     restart-services) plus restore-compose-file (#1484, owner confirmed
#     2026-10-31), start-services (#1535, owner decision 7a),
#     recreate-services (#1576, owner answer 43a), retire-smtp-lines
#     (#1817, owner decision 1) and restore-secret-placeholder (#2015,
#     owner answer O1a); that enumerated list,
#     not this table's own
#     mutation=reversible tag, is authoritative for what
#     `--execute --safe-only` may act on. A newly minted secret is live
#     credential material other processes may already be holding open, which
#     is a materially different risk than a mode-only chmod or a container
#     restart, so it stays out of stage one even though it is
#     filesystem-reversible in principle. It IS executed in stage two, behind
#     the same typed-word/never-automatable approval model as
#     rotate-database-credential — see "EXECUTE MODE (--execute
#     --dangerous)" below.
#
#   rotate-database-credential  <- database-credential-mismatch,
#                                   volume-retained-without-credentials,
#                                   and (per the exception above)
#                                   secret-missing when target is
#                                   postgres-password AND a retained volume
#                                   is present.
#     mutation=credential-rotation backup=required. This is the #261
#     motivating recovery path: preserve the original password (in a
#     checkpoint) and then rotate the database role to a freshly generated
#     credential through a verified local connection. A database password is
#     NEVER reset merely because authentication failed WITHOUT first
#     checkpointing whatever credential is currently live. This is issue
#     #261's stage-two action class (per the owner's 2026-08-13 decisions):
#     its checkpoint-and-typed-word approval model is implemented in this
#     slice (5) and only ever runs under `--execute --dangerous`, subject to
#     interactive/machine-prompt approval — see "EXECUTE MODE (--execute
#     --dangerous)" below. `--execute --safe-only` alone (without
#     `--dangerous`) still always reports it as `skipped`, never executes it.
#
#   restart-services             <- application-unhealthy, stale-container
#     mutation=service-restart backup=not-required. Revalidating and
#     restarting/recreating the minimum required Orbit service(s) touches
#     running containers, not managed files or secrets, so there is no
#     file-level backup to take.
#
#   start-services               <- services-not-running (#1535, owner
#                                   decisions 7a and 8a, ADR-0014 amendment)
#     mutation=service-start backup=not-required rollback=not-required
#     expect=services-healthy. Compose's own reconcile against the
#     deployment's own project and files, scoped to the services not running
#     (#2054, `up -d --no-build --no-deps <those services>`): it creates a
#     missing container, starts an unchanged stopped one as it is, makes a
#     stopped one again on the settings on disk when they changed, and never
#     touches a running one, so no managed file, secret or volume changes and
#     there is nothing to back up. Planned ONLY when the deployment is complete on disk and only
#     Docker is missing: any finding in start_services_preconditions (the
#     managed-file, secret, configuration, Compose, Docker, ownership,
#     version, image-identity, staging, retained-volume and folder-elsewhere
#     classes, and since #1804 restore-unfinished, service-restarting and
#     database-volume-missing) plans services-not-running as `manual`
#     instead, with a guidance line naming the first of them in class_order
#     (restore-unfinished gets restore.sh's own --finish/--recover guidance and, on a second line, the compose start command, #1823).
#     An undecided folder check (#1798: a working_dir label that could not be
#     read or trusted) blocks it too. At execution do_start_services reads
#     again the restore journal and the backups folder, the backup/restore
#     lock (when flock is on PATH: refused while backup.sh, restore.sh or a
#     recovery-bundle export holds it, when it is not a regular readable
#     file, which is never opened, or when flock cannot test it, with
#     flock's words; #1823: past those checks it takes the lock itself and
#     holds it across the Compose call, a run starting meanwhile finds it
#     held), the working_dir
#     labels (refused on any label naming another folder, gone or not, or one
#     it cannot trust), .env-orbit, the Compose file and the secrets (the
#     checks recreate-services makes, #2054), the app container's image
#     against ORBIT_IMAGE (#2054: a start must not switch versions) and the
#     database container/volume, and, under the lock, the services and their
#     containers' states (#2054), and refuses, changing nothing, with the
#     reason on stderr (result=failed, exit 4).
#
#   recreate-services            <- folder-moved (#1576)
#     mutation=containers backup=not-required. Runs `docker compose
#     --project-name <project> --env-file .env-orbit up -d --no-build
#     --force-recreate` (the project the diagnosis resolved) from this
#     folder, so the containers are rebuilt against it. It REPLACES
#     restart-services and start-services in a run that plans it (a
#     recreate creates and starts every service). Rollback: run it again. Never removes a volume, runs `down`,
#     or moves a folder; Orbit never prints a `mv` command. folder-elsewhere
#     plans manual instead. Planned only when every start-services
#     precondition holds (#1804); otherwise folder-moved is planned manual,
#     naming the first blocker. At execution it checks the restore journal and
#     the backup/restore lock again, as do_start_services does, refuses as
#     it does when the app container's image is not the one ORBIT_IMAGE
#     names (#2102: --force-recreate would switch versions), and a failed
#     recreate prints one bounded `Docker said:` line on stderr.
#
#   retire-smtp-lines            <- smtp-lines-retirable (#1817)
#     mutation=secret-deletion backup=required
#     rollback=backup-folder-except-secret expect=smtp-lines-retired.
#     A warn finding (owner decision 7a: --check says attention, exit 3)
#     that runs only in the safe batch (owner decision 1): only --execute
#     --safe-only (alone or with --dangerous) runs it. --plan and
#     --export-diagnostics list it, with the no-rollback stderr line, as
#     what --execute --safe-only would do; --execute --dangerous without
#     --safe-only does not run it and says so on stderr (#1848 O-F10).
#     Raised when `orbit mail-sending-status`
#     (one bounded `compose exec -T orbit-app`, a read of the database) says
#     source=imported or ui and the SMTP_* lines, the mail overlay's
#     COMPOSE_FILE entry or .orbit-secrets/smtp-password remain (the shipped
#     overlay file alone does not count). It copies the lines it removes
#     from .env-orbit (never SMTP_PASSWORD= or any other line) and the
#     overlay into an undo copy, orbit-install-backups/<stamp>-repair (mode
#     700, named on stderr), rewrites .env-orbit without the lines and the
#     entry (a temporary file renamed over it), runs `up -d --no-build`,
#     waits until Orbit answers the same again, then deletes the overlay and
#     the secret. It then asks again (#1834): a usable answer removes the
#     undo copy, its folder when empty, and the step record; otherwise they
#     stay, one stderr line names the copy, and the next run removes them.
#     The secret is never copied, so it cannot be rolled back (owner
#     decision 2, 2026-11-13); the plan line is followed by a stderr line
#     saying so. A crash between steps leaves the step record
#     .orbit-smtp-retirement and the next run resumes; the secret stays
#     until the stack has restarted without it. At execution it checks the
#     restore journal, the lock and the app image (guarantee 58) first, as
#     do_start_services does, refuses with nothing changed if any says no,
#     and holds the lock until the undo copy is dealt with (#1848 O-F1).
#
#   rerun-configuration           <- configuration-incomplete,
#                                    configuration-invalid
#     mutation=none backup=not-required. repair.sh never re-implements or
#     drives `configure.sh`; this action class only tells the operator to
#     run `bash scripts/configure.sh` themselves, so no mutation happens as
#     part of repair at all.
#
#   manual                        <- everything else: not-orbit-directory,
#                                    managed-file-missing,
#                                    managed-file-symlink,
#                                    compose-interpolation-failed,
#                                    container-foreign-owner,
#                                    unrelated-resource-present,
#                                    docker-unavailable,
#                                    database-unreachable,
#                                    restore-unfinished,
#                                    update-unfinished,
#                                    service-restarting,
#                                    database-volume-missing.
#     mutation=none backup=not-required. Each of these findings lacks a
#     safe automatic action — proving what to fix would require guessing
#     (was a missing managed file ever created? is a foreign-labelled
#     container really unrelated? is a database that refuses connections
#     down for a fixable reason?) — so "cannot safely determine" wins over
#     a guess, per issue #261's design constraints. Every manual-class plan
#     line is paired with one stderr line naming the exact safe manual step
#     or evidence to collect (fields, never values).
#
#     Two entries in this bucket — `unrelated-resource-present` and
#     `docker-unavailable` — are today ALWAYS emitted at info severity by
#     `--check` (see Steps 7-12 above), so the severity gate above removes
#     them before this mapping is ever consulted: they are listed here for
#     classification completeness (what they WOULD map to if a future
#     change ever raised either to warn/fail), not because either produces
#     a `plan action=manual` line under the current diagnosis.
#
# Stage-two dangerous-step iterator (recorded owner intention, 2026-08-13
# comment on issue #261) — RESERVED SHAPE
# --------------------------------------------------------------------------
# Stage two has exactly one dangerous action class today
# (rotate-database-credential, see the action-class table above and
# "EXECUTE MODE (--execute --dangerous)" below), decomposed into an ordered
# sequence of independently callable steps (`rotate_database_credential_steps`
# / `run_dangerous_step`): checkpoint, rotate-credential, update-config,
# restart-services. This is deliberately a STEP ITERATOR, not one monolithic
# function, so that if stage two ever grows a second dangerous action class,
# the operator can be offered either of two execution cadences without this
# shape being restructured: run the approved sequence straight through (the
# only cadence actually wired up in this slice, via
# `run_rotate_database_credential_steps`), or cycle one step at a time with
# an operator pause between each (a future slice would call
# `run_dangerous_step` directly per element with a pause in between, instead
# of the current unconditional loop — no UI for that cadence exists yet, and
# none is built in this slice). Nothing here bakes in the single-action,
# straight-through assumption as the only possible shape.
#
# EXECUTE MODE (--execute --safe-only) — issue #261 SLICE 4, STAGE ONE
# --------------------------------------------------------------------------
# `--execute --safe-only` runs the identical diagnosis and planning above
# and then EXECUTES only the actions in the fixed stage-one safe set: the
# three named by the owner's 2026-08-13 slice 4 decision plus
# restore-compose-file (#1484, owner confirmed 2026-10-31), which only puts
# back a MISSING docker-compose.yml from the pinned image and never replaces
# one that exists, start-services (#1535, owner decision 7a), which only
# creates or starts this deployment's containers and never touches a running
# one, and recreate-services (#1576, owner answer 43a), which recreates this
# deployment's containers against this folder after it moved and never
# removes a volume, retire-smtp-lines (#1817, owner decision 1), which
# retires the SMTP lines once Orbit holds outgoing mail in its own settings,
# and restore-secret-placeholder (#2015, owner answer O1a), which only puts
# back the EMPTY oidc-client-secret file single sign-on off needs and never
# replaces anything that exists:
#
#   fix-permissions       restore-transaction         restart-services
#   restore-compose-file  start-services              recreate-services
#   retire-smtp-lines     restore-secret-placeholder
#
# Every other action class the plan can produce (`regenerate-secret`,
# `rerun-configuration`, `manual`) is always reported and never executed —
# see "Safe set is a fixed allowlist" below. `rotate-database-credential`
# (stage two, gated on a passphrase-encrypted ORBKEK01 checkpoint and a
# typed-word confirmation) is likewise never executed by `--safe-only` alone
# — see "EXECUTE MODE (--execute --dangerous)" below, which is the ONLY way
# it is ever executed. `--execute` with neither `--safe-only` nor
# `--dangerous` is refused with a usage error rather than silently running
# no repair at all.
#
# Safe set is a fixed allowlist, not derived from the plan's own
# mutation=reversible tag
# --------------------------------------------------------------------------
# `regenerate-secret` is classified mutation=reversible in the table above,
# but it is deliberately NOT in stage one's safe set (see the NOTE inside
# that table entry). The eight action classes actually executed here, and
# no others, are the three the owner named on 2026-08-13 plus
# restore-compose-file (#1484, confirmed 2026-10-31), start-services
# (#1535, decision 7a), recreate-services (#1576, owner answer 43a),
# retire-smtp-lines (#1817, owner decision 1) and
# restore-secret-placeholder (#2015, owner answer O1a);
# nothing is inferred from the plan's own backup=/mutation= columns.
#
# Action implementations
# --------------------------------------------------------------------------
#   fix-permissions      Re-validates the target's current type immediately
#                         before acting (defends against a TOCTOU change
#                         between diagnosis and execution): the managed
#                         environment file and each secret file must still
#                         be a regular, non-symlink file; the secrets
#                         directory must still be a real, non-symlink
#                         directory. If the re-check fails — the target is a
#                         symlink, missing, or the wrong type — this is a
#                         structural problem a chmod cannot safely fix, so
#                         the action is reported `failed` (nothing is
#                         mutated; "cannot safely determine" wins over
#                         guessing, exactly as elsewhere in this script).
#                         Otherwise a single `chmod 600`/`chmod 700` is
#                         applied. No backup is taken (mode-only changes are
#                         their own inverse, matching the plan's own
#                         backup=not-required for this class).
#
#   restore-transaction   Mirrors install.sh's own `prepare_rollback_area`/
#                         `rollback_transaction` shape against the single
#                         leftover `.orbit-install-staging.*` directory
#                         (Step 4's staging-evidence-present finding). The
#                         staging directory and its `rollback` and
#                         `rollback/original` subdirectories must each
#                         re-verify as real, non-symlink, mode-700
#                         directories before anything is touched; a
#                         symlinked parent directory anywhere in a managed
#                         path also refuses the whole action, exactly like
#                         install.sh's own rollback_transaction. Only a
#                         fixed allowlist of managed paths is ever
#                         considered (the same set install.sh's own
#                         `managed_paths` covers: the deployment assets,
#                         `.env-orbit`, and `.orbit-secrets`) — this script
#                         never enumerates the staging directory's own
#                         contents to decide what to touch, so a hostile or
#                         tampered staging directory cannot smuggle in an
#                         unexpected path. For each allowlisted path: if a
#                         backup exists under `rollback/original/<path>`,
#                         the CURRENT live path (if any) is first copied
#                         into this run's private recovery directory (see
#                         below), then replaced with a copy of the staged
#                         backup (content and mode, via `cp -a`, preserving
#                         the staged directory intact in case a later path
#                         in the same action fails). If no backup exists for
#                         that path, it means install.sh's own bookkeeping
#                         recorded that path as absent before the
#                         interrupted transaction began; if it exists live
#                         now, it must have been created by that
#                         interrupted transaction and is removed (after
#                         being backed up into the recovery directory, same
#                         as above). If ANY step fails partway, every path
#                         already touched by this action instance is
#                         restored from the recovery-directory backup taken
#                         moments before it was touched, the whole action is
#                         reported `failed`, and the staging directory is
#                         left in place for a future retry. If every path
#                         succeeds, the staging directory is removed
#                         entirely (mirroring install.sh's own `cleanup`
#                         trap, which always removes its staging directory
#                         once a transaction concludes) and the action is
#                         reported `done`.
#
#                         For the resolves=configuration-migration-interrupted
#                         boundary (ADR-0014 decision 7,
#                         do_restore_configuration_rollback), the shape is
#                         narrower because there is no staging tree to walk:
#                         only the single fixed literal path .env-orbit is
#                         ever touched. The `.orbit-config.rollback` copy and
#                         .env-orbit's own parent are re-verified (regular,
#                         non-symlink, mode 600, no symlinked parent) before
#                         anything is touched; the current live .env-orbit
#                         (if any) is copied into this run's private recovery
#                         directory first, then the rollback content is
#                         written to a same-directory temporary file and
#                         `mv`d onto .env-orbit — an atomic same-filesystem
#                         rename, matching configuration.sh's own
#                         migrate_file() write pattern, rather than
#                         remove-then-copy. Any failure self-restores
#                         .env-orbit from the recovery-directory backup and
#                         reports `failed`, leaving the rollback copy in
#                         place for a future retry. On success the rollback
#                         copy is removed and the action is reported `done`.
#
#   restart-services      Re-resolves the target container immediately
#                         before acting, using the identical Compose
#                         project-label + service-label ownership proof
#                         diagnosis Step 10/12 already use (never trusting
#                         the container identity captured at diagnosis
#                         time), and refuses if zero or more than one
#                         container matches. Both finding classes this
#                         action resolves (`stale-container`,
#                         `application-unhealthy`) only ever fire for this
#                         deployment's orbit-app container (see Step 12), so
#                         both restart the same target; if both findings are
#                         present in one diagnosis, the container is
#                         restarted exactly once and the second `execute`
#                         line reports the same outcome as the first rather
#                         than restarting twice. `docker restart <id>` is
#                         run under a bounded timeout
#                         ($docker_restart_timeout); a nonzero exit or
#                         timeout is reported `failed`. No file backup is
#                         taken or needed: if the restart command itself
#                         never succeeds, nothing has changed to restore; if
#                         it succeeds, that is the intended end state, not a
#                         failure requiring rollback.
#
#   start-services        Runs Compose's own reconcile for this deployment
#                         (do_start_services): the same --project-name and
#                         --env-file every other compose call here uses,
#                         `up -d --no-build --no-deps <the services not
#                         running>` (#2054), so a missing container is
#                         created, a stopped one is started, made again on
#                         the settings on disk when they changed, and a
#                         running one is never named and left exactly as it
#                         is (named on stderr); with nothing to start there
#                         is no Compose call. A paused orbit-db or orbit-app
#                         refuses the start, naming it (#1990).
#                         Orphan removal is never asked for. Bounded at
#                         $docker_compose_up_timeout_seconds seconds and shielded
#                         from INT/TERM/HUP the way install.sh's own start is
#                         (#1518). A nonzero exit or timeout is reported
#                         `failed`, with Docker's words on stderr as one
#                         bounded `Docker said:` line, control characters
#                         removed. No file is touched, so there is nothing to
#                         back up or roll back; re-diagnosis shows whether
#                         the services came up.
#   recreate-services     Reads this project's working_dir labels again at
#                         execution time (never the diagnosis) and refuses,
#                         doing nothing, with a stderr reason naming
#                         recreate-services when: the old folder exists
#                         again, another folder holds the containers, any
#                         secret is missing or has wrong permissions, or
#                         .env-orbit or the Compose file is missing.
#                         Otherwise it prints one stderr line naming the old
#                         folder (also when unattended) and runs
#                         `timeout $docker_recreate_timeout docker compose
#                         --project-name <project> --env-file .env-orbit
#                         up -d --no-build
#                         --force-recreate` from this folder; a nonzero exit
#                         is `failed` (exit 4). No volume is removed, no
#                         `down`, no folder moved. Consent is the existing
#                         safe-batch confirmation, unchanged.
#   restore-secret-placeholder
#                         (#2015) Reads everything fresh and stops at the
#                         first failure with nothing changed: the owner
#                         check (refuse_unless_owner_writes), a real mode-700
#                         secrets folder, placeholder_ok still true, nothing
#                         at the name. The folder's owner then creates an
#                         exclusive zero-byte mode-600 temporary file in the
#                         secrets folder and renames it with `mv -nT` (never
#                         `mv -f`). Success is the end state only: the
#                         temporary name gone and the target a regular,
#                         zero-byte, mode-600 file; otherwise the temporary
#                         file is removed and a stderr line says the name
#                         appeared, or, for a move stopped by its time limit,
#                         that it timed out. No backup, no restart.
#
#   Ordering note: plan lines (and so `execute` lines) are emitted in the
#   fixed `class_order`, not action-class order. `staging-evidence-present`
#   sorts after `managed-file-permissions`/`secret-permissions` in that
#   order, so if both a permissions problem and leftover staging evidence
#   are present in the same diagnosis (an unusual but possible combination),
#   fix-permissions on a managed file can run moments before
#   restore-transaction overwrites that same file's content and mode from
#   the staged backup. This is harmless — restore-transaction's outcome is
#   authoritative for that file's final state either way — but it is a
#   deliberate, documented choice rather than an oversight: this slice does
#   not reorder execution to avoid the redundant intermediate chmod.
#
# Private recovery directory
# --------------------------------------------------------------------------
# `restore-transaction` is the only action class in this slice that needs a
# content-level backup (`backup=required` in the plan). Before it touches
# any path, this script lazily creates one private, mode-0700 recovery
# directory for the whole `--execute` run (`.orbit-repair-recovery.*`,
# a sibling naming convention to install.sh's own
# `.orbit-install-staging.XXXXXX`, but with a distinct prefix so it can
# never be mistaken for leftover installer staging evidence by a later
# diagnosis). Every path that action is about to touch is copied into this
# directory first. The directory is removed at the end of the `--execute`
# run regardless of outcome: any failed action has already consumed its own
# backup to self-restore before the action is reported, so nothing is left
# that a later run could need. Its path is never printed on stdout — see
# "Privacy" below; stderr names it only when its removal fails (#1915 O-S1).
#
# Confirmation model — hybrid approval (owner decision, 2026-08-13)
# --------------------------------------------------------------------------
# This section covers the SAFE-BATCH confirmation only (`--safe-only`,
# stage one). The dangerous batch (`--dangerous`, stage two) has its own,
# stricter, never-automatable approval model — see "EXECUTE MODE (--execute
# --dangerous)" below; the two batches are independent (each is offered and
# confirmed on its own, regardless of the other's outcome, when both flags
# are given together).
#
# When at least one safe-set action is planned AND `--safe-only` was given,
# this script decides how to gain approval in this fixed priority order:
#
#   1. ORBIT_REPAIR_PROMPTS=machine — regardless of TTY-ness. Emits the
#      #297 machine-prompt line grammar (docs/engine-events.md "Machine
#      prompts (v0)"), extended here with a repair-specific field/kind pair
#      (see "Machine prompts" below), so a launcher driving repair.sh
#      programmatically never needs a second protocol.
#   2. An interactive controlling terminal (`[[ -t 0 ]]`, or the test-only
#      `ORBIT_REPAIR_TTY_INPUT=1` override described below): the proposed
#      safe batch is shown (the same `plan action=... resolves=...
#      mutation=... backup=...` line grammar --plan uses, printed to
#      stdout — these remain enum-only lines, consistent with the rest of
#      this script's stdout discipline) followed by ONE summary
#      confirmation covering the whole safe batch, printed to stderr (it is
#      not an enum) as `Orbit repair: N safe action(s) proposed above.
#      Proceed? [y/N] `, reading exactly one answer line from stdin.
#      Anything other than a bare `y`/`Y` — including a blank Enter, any
#      other text, Ctrl-C (bash's default SIGINT handling terminates the
#      process before any mutation code runs, since confirmation always
#      precedes it), or EOF (Ctrl-D) — declines. A decline leaves the
#      deployment completely unmutated: every planned SAFE-BATCH action is
#      reported `skipped` (a dangerous-class entry present in the same plan
#      is never reported by this safe-batch logic at all — see below).
#   3. Neither of the above, i.e. genuinely non-interactive: this is the
#      automation contract for the safe batch specifically. `--safe-only`
#      being set is what opts into this unattended path; no confirmation is
#      shown or required, and execution proceeds straight to the `execute`
#      lines below. This bypass applies ONLY to the safe batch — it never
#      applies to the dangerous batch (see "EXECUTE MODE (--execute
#      --dangerous)" below), which is refused outright when genuinely
#      non-interactive, regardless of `--dangerous` being set.
#
# `ORBIT_REPAIR_TTY_INPUT=1` is a test-only escape hatch, mirroring
# install.sh/configure.sh's own `ORBIT_CONFIGURE_TTY_INPUT` precedent: it
# forces the interactive confirmation path even though the test harness's
# stdin is a pipe rather than a real terminal, so the decline/EOF/accept
# behavior of the human-facing prompt can be exercised without a pty. It
# applies identically to the dangerous batch's own interactive prompts below.
#
# A plan entry whose action class is `rotate-database-credential` is NEVER
# handled by the safe-batch logic in this section: when `--dangerous` is
# set, it is deferred entirely to the dangerous batch below (never printed
# as `skipped` here, even on an empty plan/safe_count or a decline); when
# `--dangerous` is NOT set, it is printed `skipped` by the safe-batch logic
# exactly as before this slice (unchanged, existing behavior).
#
# Machine prompts (repair --execute)
# --------------------------------------------------------------------------
# Setting `ORBIT_REPAIR_PROMPTS=machine` switches the confirmation above to
# the same line grammar docs/engine-events.md documents for
# `scripts/configure.sh` ("Machine prompts (v0)"): `prompt`, `prompt-accept`,
# `prompt-reject`, `prompt-abort`, `key=value` tokens only. repair.sh adds
# exactly one field/kind pair to that vocabulary, used only by this script:
#
#   prompt field=safe-batch kind=confirm required=true attempt=1
#
# The engine then blocks reading exactly one answer line from stdin. The
# literal single-byte answer `y` accepts (`prompt-accept field=safe-batch`,
# then execution proceeds exactly like an interactively-confirmed batch);
# anything else, including empty input or EOF, aborts
# (`prompt-abort field=safe-batch`) with zero mutation. Unlike
# configure.sh's field-validation prompts, this is a single yes/no decision,
# not a value needing re-collection on a bad answer, so there is no
# `prompt-reject`/retry loop here — `attempt` is always `1`. The plan
# preview (the same `plan ...` lines the interactive human path shows) is
# printed to stdout before the `prompt` line in this mode too.
#
# Output contract (--execute)
# --------------------------------------------------------------------------
# When no confirmation preview is shown (the non-interactive automation
# path — the common case for an unattended caller), stdout is restricted to:
#   execute action=<action-class> resolves=<reason-class> result=<done|failed|skipped>
# one line per planned finding (in the same fixed `class_order` the plan
# uses), followed by a terminal line:
#   execution result=<empty|complete|unactionable|declined|failed|refused> done=<n> failed=<n> [reason=<deployment-version-unsupported|repair-running>]
# and then the full post-execution re-diagnosis, in exactly `--check`'s own
# format (`finding class=... target=... severity=...` lines followed by
# `diagnosis result=... checked=... skipped=...`). `done`/`failed` count
# only actions actually attempted (the safe set); `skipped` actions are not
# counted in either. The pre-execution ("before") picture is not printed a
# second time as its own diagnosis block — it is already fully represented
# by the `resolves=<reason-class>` field on every `execute` line, so
# printing it again would be redundant; the explicit "after" picture is the
# full re-diagnosis at the end. When a confirmation preview IS shown
# (interactive or machine-prompt path), the `plan ...` / `prompt ...` lines
# described above are printed first, ahead of this same contract. No path,
# configured value, or secret ever appears in any line, exactly like
# `--check`/`--plan`.
#
# Terminal result values:
#   empty          — the plan itself was empty (nothing to do at all;
#                     matches --plan's own `result=empty`).
#   complete        — at least one safe-set action was attempted and every
#                     attempted safe-set action succeeded (other, non-safe
#                     findings may still exist and were reported `skipped`
#                     alongside).
#   unactionable    — the plan was non-empty but contained zero safe-set
#                     actions (every planned line was `skipped`) — there is
#                     something to fix, but none of it is in stage one's
#                     safe set; re-run `--plan` for the manual guidance, or
#                     wait for the stage-two executor.
#   declined        — a confirmation was shown and declined (or EOF/timed
#                     out via Ctrl-C never reaching the mutation code); zero
#                     mutation occurred.
#   failed          — at least one safe-set action failed (and was
#                     self-restored where applicable).
#
# EXIT CODES (--execute)
# ------------------------
#   0  execution succeeded with nothing left undone in the safe set —
#      terminal result is `empty`, `complete`, or `unactionable` (the
#      latter is not a failure of this tool: it faithfully reports that
#      nothing here was in stage one's scope).
#   1  declined — the confirmation was declined, hit EOF, or was
#      interrupted before any mutation; the deployment is guaranteed
#      unmutated.
#   2  usage error, including `--execute` without `--safe-only`.
#   4  failed — at least one safe-set action failed.
#   5  not-an-orbit-installation — identical trigger/meaning to `--check`/
#      `--plan`: the sole `not-orbit-directory` finding is always reported
#      `execute action=manual resolves=not-orbit-directory result=skipped`
#      (it can never be in the safe set), the terminal line is always
#      `execution result=empty done=0 failed=0`, the (unchanged) state is
#      re-diagnosed, and this exit code is then forced regardless of that
#      terminal line's own result — exactly like `--check`/`--plan`'s own
#      forced-5 precedent.
#   6  refused — a deployment-version-unsupported finding is present
#      (ADR-0016, #681), so the ENTIRE execution is refused before any
#      batch runs: nothing is executed, nothing is mutated, and the run
#      prints `execution result=refused done=0 failed=0
#      reason=deployment-version-unsupported` (plus the matching
#      `dangerous result=refused ...` line when --dangerous was requested)
#      followed by the unchanged diagnosis. This is the same exit code the
#      dangerous batch's own refusal uses — 6 uniformly means "refused,
#      unmutated" whichever gate refused.
#      6 also covers `reason=repair-running` (#1849): another `--execute`
#      run holds the folder's run lock, so this run refuses first of all —
#      before it lists checkpoints or diagnoses — printing the same refused
#      line(s) with that reason, one stderr line, and no diagnosis.
#
# The exit code always reflects THIS RUN's execution outcome, never the
# post-execution re-diagnosis's own severity (analogous to how `--plan`'s
# exit code reflects planning outcome, not target health): a caller that
# also cares about post-repair health reads the printed re-diagnosis
# `diagnosis result=...` line, the same as it would after running `--check`
# separately.
#
# Privacy
# --------------------------------------------------------------------------
# The private recovery directory's path, the staging directory's path, and
# every path this script touches during execution are never printed, on
# STDOUT, in any line, under any mode — the enum-only stdout discipline that
# governs `--check`/`--plan` holds identically under `--execute`. Human
# guidance on STDERR does name paths: the dangerous batch's checkpoint
# bundle path (see "EXECUTE MODE (--execute --dangerous)" below), and a
# recovery folder whose removal failed (#1915 O-S1), among others.

# ============================================================================
# EXECUTE MODE (--execute --dangerous) — issue #261 SLICE 5, STAGE TWO
# ============================================================================
#
# `--execute --dangerous` runs the identical diagnosis and planning
# `--execute --safe-only` does, and additionally makes the two stage-two
# action classes — `rotate-database-credential` and (#530 slice, ADR-0014
# decision 5) `regenerate-secret` — executable, subject to the approval
# model below. It may be combined with `--safe-only` in the same invocation
# (each batch is independently planned, approved and executed; see
# "Confirmation model" above for how the two batches coexist) or used on its
# own. `rotate-database-credential` resolves database-credential-mismatch,
# volume-retained-without-credentials, and (per the exception in the
# action-class table above) a postgres-password secret-missing finding
# paired with a retained database volume. `regenerate-secret` resolves every
# OTHER secret-missing finding except oidc-client-secret (SF2-F10, always
# manual) and vapid-private-key (#2053, always manual) — session-secret,
# and postgres-password/document-kek when their
# own retained-volume guard is NOT present — see that table for the full
# rationale of both. Every plan entry
# resolving to `rotate-database-credential` is coalesced into ONE execution
# instance (mirroring `restart-services`'s own once-per-run
# `service_restart_result` dedup above): the credential is rotated at most
# once per `--execute` run, and every matching plan entry reports the same
# shared outcome. `regenerate-secret` runs once PER DISTINCT missing-secret
# target (a broken deployment can have more than one secret missing at
# once); see "Step iterator" below for how the two classes are sequenced
# together when a single run's dangerous batch contains both.
#
# Never automatable — this is the entire point of stage two
# --------------------------------------------------------------------------
# There is NO flag, environment variable, or flag combination that lets the
# dangerous batch run unattended. Approval requires either a real
# interactive controlling terminal (or the test-only
# `ORBIT_REPAIR_TTY_INPUT=1` escape hatch) or `ORBIT_REPAIR_PROMPTS=machine`
# (a programmatic caller that answers prompts one line at a time — still an
# explicit, synchronous approval exchange, not a bypass). Under any other
# invocation — no controlling terminal, `ORBIT_REPAIR_PROMPTS` unset/not
# `machine`, including under `--safe-only`'s own non-interactive automation
# bypass described above — the dangerous batch is refused outright with
# `dangerous result=refused ... reason=non-interactive` and exit code 6,
# before any prompt is shown, before the checkpoint step, before anything is
# touched. This is a structural refusal, not a declined confirmation: no
# prompt is ever printed in this path (there is nothing to answer).
#
# Approval model — typed action word (owner decision, 2026-08-13; extended
# to regenerate-secret in the #530 slice, ADR-0014 decision 5)
# --------------------------------------------------------------------------
# Unlike the safe batch's `y`/`Y` confirmation, the dangerous batch requires
# the operator to TYPE THE LITERAL ACTION WORD for the class being confirmed
# — `rotate` for rotate-database-credential, `regenerate` for
# regenerate-secret — a non-standard input specifically so muscle-memory
# Enter, a blank line, or any other text can never fire either. The plan
# preview for the dangerous batch (the same
# `plan action=... resolves=... mutation=... backup=...` line grammar
# --plan uses, on stdout, enum-only, covering every deferred entry
# regardless of class) is printed first. Then, for EACH distinct dangerous
# action class actually present in this run's dangerous batch, in turn
# (rotate-database-credential before regenerate-secret when a single run
# happens to contain both — see confirm_dangerous_action/execute_dangerous_
# batch): the operator confirms that class's own word before this script
# moves to the next one; refusing any one of them refuses the WHOLE
# dangerous batch (nothing has mutated yet either way).
#
#   - Interactively: `Orbit repair: type '<word>' to proceed (anything else
#     cancels): ` is printed to stderr (not an enum) and one answer line is
#     read from stdin. An exact match proceeds; a blank Enter, any other
#     text, or EOF re-prompts, up to 3 attempts total; the 3rd rejected
#     attempt (or an EOF at any attempt) refuses with
#     `dangerous result=refused ... reason=refused-by-operator` and exit 6.
#   - Under `ORBIT_REPAIR_PROMPTS=machine`: the repair-specific
#     `field=action-word kind=typed-word` prompt (see "Machine prompts"
#     below) is emitted instead, with the same exact-word acceptance rule
#     and the same 3-attempt bound (re-emitted, attempt reset to 1, for a
#     second class's own word when a run's dangerous batch spans both).
#
# Passphrase — the checkpoint, in the existing ORBKEK01 format (owner
# decision, 2026-08-13; no new formats)
# --------------------------------------------------------------------------
# Once the typed action word is accepted, and BEFORE any database-touching
# step, this script checkpoints the current `postgres-password` secret (if
# one currently exists as a regular, mode-600 file whose content is a valid
# 64-hex-character secret — the exact format `openssl rand -hex 32`
# generates and `configure.sh`'s own `ensure_secret_file` enforces, matching
# the `document-kek` format the existing ORBKEK01 machinery already targets;
# when no such secret currently exists there is nothing to preserve, and the
# checkpoint step is a documented no-op — see `do_checkpoint_step` — that
# does not itself prompt for a passphrase). The checkpoint is a
# passphrase-encrypted ORBKEK01 envelope (scrypt + AES-256-GCM,
# `scripts/recovery-crypto.mjs`/`src/lib/recovery-bundle.ts`'s `encrypt`,
# issue #296 slice 1) — the exact same format and code path
# `export-recovery-bundle.sh` already uses for the document KEK, reused
# HERE unmodified rather than reimplemented in shell: this script (bash) has
# no crypto primitives of its own and never adds any. Because
# `--entrypoint` overrides the container's normal entrypoint (which would
# otherwise copy secrets into `/run/orbit-secrets`), the source is read from
# the raw Compose secret mount `/run/secrets/orbit-postgres-password` —
# exactly the path `export-recovery-bundle.sh` reads `orbit-document-kek`
# from — via:
#
#   printf '%s' "$checkpoint_passphrase" |
#     docker compose --project-name "$project" --env-file "$environment_file" \
#       run --rm --no-deps -T --entrypoint node orbit-app \
#       /opt/orbit/scripts/recovery-crypto.mjs encrypt \
#       /run/secrets/orbit-postgres-password > "$bundle_path"
#
# The passphrase travels ONLY over that child process's stdin — never its
# argv, never its environment — so it is not observable via `ps` or
# `/proc/<pid>/cmdline`/`/proc/<pid>/environ` for that process or this
# script's own. The passphrase is read into a `local`/script-scoped shell
# variable, is never `export`ed, is erased (reassigned to an empty string)
# immediately after the encrypt-and-verify exchange, and is never written to
# any file, printed, or logged. It is subject to the existing ≥12-character
# rule (`MIN_RECOVERY_PASSPHRASE_LENGTH` in recovery-bundle.ts /
# recovery-crypto.mjs) and is prompted for TWICE (entry + confirmation, both
# with input hidden via bash's `read -s`), matching
# `export-recovery-bundle.sh`'s own passphrase collection exactly.
#
# Checkpoint verification (BEFORE rotation touches anything)
# --------------------------------------------------------------------------
# Immediately after the encrypted bundle is written, this script decrypts it
# straight back (mirroring `import-recovery-bundle.sh`'s own
# bind-mount-and-decrypt pattern: `--volume
# "$repo_dir/$bundle_path:/recovery/postgres-password.enc:ro" --entrypoint
# node orbit-app .../recovery-crypto.mjs decrypt
# /recovery/postgres-password.enc`; as root, the mount's source is a
# private copy outside the folder instead, #1875 W4) using the same
# passphrase, and compares
# the recovered value byte-for-byte against the original secret content
# (never printed either side of the comparison). Only if that round-trip
# succeeds is the checkpoint considered established. If the bundle cannot be
# created, or verification fails for any reason (wrong passphrase captured
# by a transcription slip, a `docker`/`node` failure, a truncated write),
# the WHOLE dangerous batch is refused — `dangerous result=failed ...
# reason=checkpoint-failed`, exit 4 — and the database is never touched: no
# `ALTER ROLE`, no secret-file write, no restart. This is what "checkpoint
# created and verified BEFORE rotation touches anything" means concretely:
# the ordering is enforced by the step iterator below, where `checkpoint` is
# always the FIRST step and every later step is skipped entirely on its
# failure.
#
# Checkpoint storage — local-only, owner-only, removed after a clean re-check
# --------------------------------------------------------------------------
# The bundle is written into a freshly created, mode-0700 directory
# (`.orbit-repair-checkpoint.XXXXXX`, six random characters, made by the deployment
# folder's owner as root, #1872 V3; a sibling naming convention to the
# existing `.orbit-repair-recovery.*`/`.orbit-install-staging.XXXXXX`
# prefixes, distinct so it is never mistaken for either by a later
# diagnosis) as a mode-0600 file. Unlike the stage-one private recovery
# directory (`cleanup_recovery_dir`, always removed at the end of every
# `--execute` run), the checkpoint directory outlives the run until a full
# re-diagnosis comes back clean and that re-diagnosis could check Docker
# (#1874 O-S2: docker-unavailable is info severity, so without Docker a
# re-check can read healthy yet never confirm the rotated password works):
# `settle_credential_checkpoints` removes it then, in the same run, and
# otherwise keeps and names it so a later clean `--execute` run removes it
# (#1834, owner decision 11b; ADR-0014 amendment 2026-11-15). It holds the OLD password, which after the ALTER ROLE opens
# nothing but a volume snapshot the operator took themselves. It stays
# local-only, per the owner's explicit "no ad-hoc download hosting from a
# broken box" decision (the recovered app's normal export/download flow is
# the intended way to get a copy off the machine, not this checkpoint). Its
# path is never printed on stdout (the enum-only contract holds); it IS
# printed as human guidance on stderr, right after a successful checkpoint,
# at settle time, and again (if
# applicable) inside any later step-failure guidance — see "Any step
# failure" below.
#
# Step iterator: checkpoint -> rotate-credential -> update-config ->
# restart-services -> full re-diagnosis
# --------------------------------------------------------------------------
# See the "Stage-two dangerous-step iterator" note near RESERVED CLASSES
# above for why this is a table of independently callable steps rather than
# one function. The four steps, run straight through in this slice
# (`run_rotate_database_credential_steps`):
#
#   1. checkpoint         See above. The ONLY step that may legitimately be
#                          a no-op (no prior secret to preserve).
#   2. rotate-credential   Generates a fresh 64-hex-character credential
#                          (the same `openssl rand -hex 32` primitive
#                          `configure.sh`'s `generate_hex_secret` uses),
#                          stages it to a FIXED, predictable path
#                          (`$secrets_directory/.repair-staged-postgres-
#                          password`, mode 600) BEFORE touching the
#                          database — so if a later step fails, the new
#                          value is durably recoverable from a known path
#                          rather than lost with a discarded shell
#                          variable — then re-resolves this deployment's
#                          orbit-db container (the same Compose
#                          project/service-label ownership proof Step 10/11
#                          use, never trusting diagnosis-time state) and
#                          issues `ALTER ROLE "<user>" WITH PASSWORD
#                          '<new>'` over a LOCAL-SOCKET connection (no `-h`,
#                          exactly the trust-auth precondition the
#                          "Database credential handling" note above already
#                          documents) — so this step needs no prior
#                          knowledge of whichever password the database
#                          currently expects, which is exactly why it can
#                          repair a credential-mismatch OR a missing-secret
#                          deployment identically. The SQL text — including
#                          the fresh credential — is piped to `psql -f -`
#                          over stdin (`docker exec -i`, never `-c`/argv), so
#                          it is never observable via `ps` or
#                          `/proc/<pid>/cmdline` for either the `docker` or
#                          `psql` process, exactly like the checkpoint
#                          passphrase above; `-v ON_ERROR_STOP=1` is required
#                          alongside `-f` (unlike `-c`, script-mode psql does
#                          not fail its own exit code on a SQL error unless
#                          this is set). Neither the new value nor the ALTER
#                          ROLE statement is ever printed. Both interpolated
#                          values are restricted-charset by prior validation
#                          — `$rotate_pg_user` matches `^[A-Za-z0-9_]+$`
#                          (resolve_rotate_db_identity) and the credential is
#                          hex-only (charset `[0-9a-f]`, generate_hex_secret)
#                          — so building this literal SQL text is
#                          injection-safe regardless of the stdin delivery.
#   3. update-config       Re-verifies the secrets directory is still a
#                          real, non-symlink, mode-700 directory (the same
#                          TOCTOU re-check `fix-permissions` performs), then
#                          `mv`s the staged file from step 2 onto
#                          `$secrets_directory/postgres-password` — a
#                          same-directory rename, essentially always
#                          reliable once step 2 has already succeeded.
#   4. restart-services    Reuses the existing `do_restart_services` action
#                          implementation verbatim (restarts this
#                          deployment's orbit-app container so it picks up
#                          the rotated credential on its next connection).
#   5. full re-diagnosis   Not a "step" in the failure-stops-here sense
#                          above — this is the standard post-execution
#                          `--check`-format re-diagnosis (see "Output
#                          contract" below), which always runs at the very
#                          end of the `--execute` invocation regardless of
#                          how either batch concluded.
#
# regenerate-secret's own step model (#530 slice, ADR-0014 decision 5)
# --------------------------------------------------------------------------
# Simpler than the four-step rotate-database-credential iterator above:
# once approved, `do_regenerate_secret_step` runs once per distinct
# deferred missing-secret target (`run_regenerate_secret_steps`, straight
# through in Step 3's own scan order, stopping at the first failure). No
# checkpoint step exists or is needed — the finding only ever fires when
# the secret file is absent/empty (see backup=not-required's comment on
# backup_for_action), so there is no prior content to preserve. Each
# target's own step re-proves the secrets directory is still real,
# non-symlink, mode 700, and that the target itself is still genuinely
# missing (the same TOCTOU re-check `fix-permissions` performs), then
# writes the new secret with the discipline of `configure.sh`'s own
# `ensure_secret_file` (scripts/configure.sh:777-802): a name repair
# chooses under the secrets directory, created exclusively by the
# deployment folder's owner (`dd conv=excl` under umask 077, so mode 600
# from creation, before any content lands in it; #1873 X1), content
# written, mode 600 set again defensively, then an atomic same-directory
# `mv` onto the live secret path — never a different discipline invented
# here. When this run's dangerous batch ALSO contains
# rotate-database-credential, regenerate-secret's targets run AFTER the
# rotate sequence completes successfully (see execute_dangerous_batch),
# never before and never if rotation itself failed.
#
# Any step failure: stop, guidance, stable non-zero exit
# --------------------------------------------------------------------------
# If ANY step in this run's combined ordered sequence fails — any of
# rotate-database-credential's own steps 1-4, or any regenerate-secret
# target's step — every later step, of either class, is never attempted:
# the iterator stops at the first failure. `dangerous_failure_reason` is set
# to `checkpoint-failed` (rotate step 1 only) or `step-failed` (every other
# failure, rotate or regenerate), and recovery guidance is printed to
# stderr: for a post-checkpoint rotate failure, the checkpoint bundle's path
# (decrypt with `docker compose ... run --rm --no-deps -T --entrypoint node
# orbit-app /opt/orbit/scripts/recovery-crypto.mjs decrypt
# <path-inside-container>` after bind-mounting it, exactly as this script
# itself does to verify it) is named so the pre-rotation credential can be
# recovered by hand; if the failure is at or after rotate step 3 (i.e. step
# 2 already staged a new credential), the staged file's fixed path is ALSO
# named, since the database may already be expecting that value. A
# regenerate-secret step failure needs no such guidance — exclusive create +
# `mv` is all-or-nothing, so a failed target has written nothing recoverable or
# stale to point at. EVERY dangerous-class plan entry deferred to this run
# — including a regenerate-secret target never reached because rotation
# failed first, or vice versa — is then reported
# `execute action=<class> resolves=<reason-class> result=failed`, and the
# run's exit code is 4 — the identical exit code stage one's own `failed`
# terminal result uses, deliberately: `execution`'s exit-code vocabulary
# already means "at least one attempted mutation failed" and stage two does
# not need a second failure exit code, only its own `reason` enum (see
# "Output contract" below) to distinguish which kind of failure it was.
#
# Machine prompts (repair --execute --dangerous)
# --------------------------------------------------------------------------
# `ORBIT_REPAIR_PROMPTS=machine` extends the same #297 line grammar
# (docs/engine-events.md "Machine prompts (v0)") the safe batch already uses,
# adding three more repair-specific field/kind pairs, used only here:
#
#   prompt field=action-word kind=typed-word required=true attempt=<1..3>
#   prompt field=checkpoint-passphrase kind=secret required=true attempt=<1..3>
#   prompt field=checkpoint-passphrase-confirm kind=secret required=true attempt=<1..3>
#
# `action-word` accepts only the exact single-line answer for the class
# currently being confirmed (`rotate` or `regenerate` — see "Approval
# model" above); `reason=mismatch` on any other non-empty answer,
# `reason=empty` on a blank line. `checkpoint-passphrase` accepts any answer
# of at least
# `MIN_RECOVERY_PASSPHRASE_LENGTH` (12) characters; `reason=empty` for a
# blank line, `reason=too-short` otherwise. `checkpoint-passphrase-confirm`
# accepts only an answer identical to the just-accepted
# `checkpoint-passphrase` answer; `reason=mismatch` otherwise. Every field is
# bounded at 3 attempts, exactly like the existing `machine_prompt_collect`
# convention in `configure.sh`: a 3rd rejected answer (or EOF at any
# attempt) emits `prompt-abort field=<field>` instead of a 4th `prompt`, and
# refuses the dangerous batch (`reason=refused-by-operator`, exit 6) rather
# than a 4th prompt. No prompt line for any of these three fields ever
# carries the answer itself — only the fixed `field`/`kind`/`reason`/
# `attempt` vocabulary, exactly like the existing `safe-batch` field.
#
# Output contract (--execute --dangerous)
# --------------------------------------------------------------------------
# The dangerous batch adds exactly one new terminal line, printed once,
# after every `execute action=<rotate-database-credential|regenerate-secret>
# ...` line the dangerous batch itself produced (if any, covering both
# classes when a single run's dangerous batch contains both), and always
# after the safe batch's own `execution result=...` line when both batches
# ran:
#
#   dangerous result=<empty|complete|refused|failed> done=<n> failed=<n> reason=<none|non-interactive|refused-by-operator|checkpoint-failed|step-failed|repair-running>
#
# `result=empty` (reason=none) — `--dangerous` was given but the plan
# contained no dangerous-class entry of either kind; no prompt is shown.
# `result=complete` (reason=none) — every approved dangerous-class entry's
# own mutation succeeded (the credential rotated, every deferred secret
# regenerated). `result=refused` — the approval gate itself was never fully
# passed for every class present (`reason=non-interactive` or
# `reason=refused-by-operator`); zero mutation occurred. `result=failed` —
# approval was granted but a step failed, of either class (`reason=
# checkpoint-failed` or `reason=step-failed`); see "Any step failure" above.
# Like every other line in this script, no path, configured value, or
# secret ever appears in this line or in any `execute action=... ...` line
# — enums only, exactly like `--check`/`--plan`/`--execute --safe-only`.
#
# EXIT CODES (--execute --dangerous)
# --------------------------------------------------------------------------
#   0  dangerous result is `empty` or `complete` (and, when `--safe-only` was
#      also given, the safe batch's own result is `empty`/`complete`/
#      `unactionable` too — see the existing EXIT CODES (--execute) table
#      above for that batch's own semantics).
#   1  the safe batch (only) was declined — identical meaning to the
#      existing `--safe-only` exit 1, unchanged; only reachable when
#      `--dangerous`'s own result is not itself `failed`. This beats a
#      merely-REFUSED (not failed) dangerous result (exit 6 below): an
#      explicit decline the operator made is reported over a structural
#      refusal of the OTHER, independent batch (O2-F2, #1151).
#   4  a FAILURE occurred in either batch: the safe batch's own `failed`
#      result, OR the dangerous batch's `result=failed` (`reason=
#      checkpoint-failed`/`step-failed`) — a real failure always wins over a
#      mere refusal or decline in the exit code.
#   5  not-an-orbit-installation — identical trigger/meaning to every other
#      mode; forced before either batch is even attempted.
#   6  NEW — the dangerous batch's `result=refused`
#      (`reason=non-interactive`/`refused-by-operator`): the approval gate
#      was never passed, so nothing was mutated, but this is distinct from
#      exit 1 (an explicit, single y/N decline) because the dangerous
#      approval model has no single-shot decline — every refusal here is
#      either a structural non-interactive refusal or an exhausted bounded
#      retry. Reported only when the safe batch's own result is not itself
#      a decline (exit 1 above takes precedence over this one).

# ============================================================================
# EXPORT MODE (--export-diagnostics) — issue #531, ADR-0014 decision 10
# ============================================================================
# Exports diagnostics for support: the exact `--check` line grammar (finding
# lines + the terminal `diagnosis` line) immediately followed by the exact
# `--plan` line grammar (plan lines + the terminal `plan` line) — byte-for-
# byte the same output those two modes would themselves print, produced by
# the same `print_check_lines`/`print_plan_lines` functions rather than a
# third reimplementation of either — plus exactly one further line:
#
#   identity schema_version=<value|unknown> applied_version=<value|unknown> image=<value|unknown>
#
# `schema_version`/`applied_version`/`image` are read directly from the live
# `.env-orbit` (never via `configure.sh`, per decision 2's source-less rule)
# and are ADR-0008 public, already-safe values: the configuration schema
# version, the applied configuration version, and the digest-pinned
# `ORBIT_IMAGE` reference. This is a bounded, deliberate exception to "no
# configured value ever reaches stdout" — exactly these three fields, and
# nothing else, ever. Each value is independently format-validated before
# being trusted (the same bounded patterns `check_application_container`
# already uses for `ORBIT_IMAGE`, mirrored rather than shared per decision 2);
# a missing or malformed value is rendered as the fixed placeholder `unknown`
# — the same convention docs/engine-events.md already uses for an
# unrecognised enum value — never the raw value, and never a shorter line.
# Allowlisting is inherited entirely from `--check`/`--plan`'s own enum-only
# output contract: this mode adds no second redaction layer that could drift
# from it.
#
# Preview, then confirm, then write — in that order, and only in that order.
# The full content above (identical for the terminal preview and the written
# file — assembled once, printed twice) is always printed to stdout first,
# regardless of confirmation channel. Confirmation then follows the same
# machine-prompt/interactive priority `confirm_safe_batch` already uses
# (`field=export-diagnostics kind=confirm`), with one deliberate difference:
# there is no non-interactive automation path. Decision 10 requires the
# content to be "explicitly confirmed before any file is written", so a run
# with no controlling terminal and no `ORBIT_REPAIR_PROMPTS=machine` opt-in
# declines — fail-closed — rather than guessing at consent. Declining (by
# either channel, or by reaching this fail-closed default) writes nothing at
# all: no file is created before confirmation succeeds, so a decline
# leaves no temporary file behind either.
#
# The write mirrors the discipline already in this script (see the checkpoint
# bundle and the config-rollback restore above): a name repair chooses under
# the installation directory (`.orbit-repair-diagnostics.` and six random
# characters), created exclusively by the deployment folder's owner (mode 600
# from creation; #1873 X1), the full content written, mode 600 set again
# defensively, then an atomic same-directory rename onto that name plus
# `.txt`, as unpredictable as the first — so a reader can never
# observe a partially-written file at the path this run ultimately reports.
# That path is reported on stderr only, exactly like the checkpoint bundle
# path above — never on stdout. No encryption: these are public values under
# ADR-0008, and `recovery-crypto.mjs`/the recovery-bundle envelope are
# deliberately not reused here for a file that never carries a secret.
#
# EXIT CODES (--export-diagnostics)
# --------------------------------------------------------------------------
#   0  the file was written.
#   1  declined — an explicit interactive/machine-prompt "no", or no
#      confirmation channel was available at all (see above); zero mutation
#      either way.
#   2  usage error.
#   4  failed — the file could not be created/written (e.g. the exclusive
#      create or `mv` failed); zero mutation.
#   5  not-an-orbit-installation — identical trigger/meaning to every other
#      mode; the check/plan content is still printed (matching `--check`/
#      `--plan`'s own early-exit behavior), but no identity line, preview,
#      confirmation, or write is ever attempted.

usage() {
  printf 'Usage: %s (--check|--plan|--execute (--safe-only|--dangerous|--safe-only --dangerous)|--export-diagnostics) [--plain]\n' "$0" >&2
  printf 'Orbit repair: --execute requires --safe-only and/or --dangerous.\n' >&2
  printf 'Orbit repair: --safe-only executes the stage-one safe/reversible action set\n' >&2
  printf 'Orbit repair: (fix-permissions, restore-transaction, restart-services, restore-compose-file,\n' >&2
  printf 'Orbit repair: start-services, recreate-services, retire-smtp-lines,\n' >&2
  printf 'Orbit repair: restore-secret-placeholder).\n' >&2
  printf 'Orbit repair: --dangerous executes the stage-two rotate-database-credential and\n' >&2
  printf 'Orbit repair: regenerate-secret actions, which always require interactive or\n' >&2
  printf 'Orbit repair: machine-prompt approval — there is no flag that runs either unattended.\n' >&2
  printf 'Orbit repair: --export-diagnostics previews, then requires explicit confirmation for,\n' >&2
  printf 'Orbit repair: writing the exact --check/--plan stream plus one identity line to a file.\n' >&2
}

# #1893: set only by the lock holder (hold_lock_and_run_worker), to its own
# pid, on the --execute worker it starts, which already runs under the
# holder's folder lock. The worker honours it only when it names its parent
# (execute_repair); any other value is ignored and the lock taken as usual.
# Unset at once, so nothing the worker starts sees it.
repair_run_lock_held="${ORBIT_REPAIR_RUN_LOCK_HELD:-}"
unset ORBIT_REPAIR_RUN_LOCK_HELD

# #2106: Compose takes a name exported in the shell over the same name in
# .env-orbit, so a shell's ORBIT_IMAGE could start an image the app image proof
# never saw. Every name the shipped docker-compose*.yml files interpolate goes
# here, once, before the folder is read or Docker is called; what Repair starts
# inherits the same. COMPOSE_PROJECT_NAME stays: Repair reads it on purpose.
unset CLAMAV_MEMORY_LIMIT DOCUMENTS_ROOT OLLAMA_CPUS OLLAMA_KEEP_ALIVE \
  OLLAMA_MAX_QUEUE OLLAMA_MEMORY_LIMIT OLLAMA_MODEL ORBIT_BIND_ADDRESS \
  ORBIT_IMAGE ORBIT_MEMORY_LIMIT ORBIT_PORT POSTGRES_DB POSTGRES_USER \
  TIKA_MEMORY_LIMIT

plain_mode=0
safe_only=0
dangerous=0
mode=""
for arg in "$@"; do
  case "$arg" in
    --check|--plan|--execute|--export-diagnostics)
      # Exactly one of --check/--plan/--execute/--export-diagnostics is
      # accepted; a second (of any of the four) is a usage error rather
      # than a silent last-flag-wins override.
      [[ -z "$mode" ]] || {
        usage
        exit 2
      }
      mode="${arg#--}"
      ;;
    --plain) plain_mode=1 ;;
    --safe-only) safe_only=1 ;;
    --dangerous) dangerous=1 ;;
    *)
      usage
      exit 2
      ;;
  esac
done
[[ -n "$mode" ]] || {
  usage
  exit 2
}
if [[ "$mode" == execute ]]; then
  [[ "$safe_only" == 1 || "$dangerous" == 1 ]] || {
    usage
    exit 2
  }
elif [[ "$safe_only" == 1 || "$dangerous" == 1 ]]; then
  # --safe-only/--dangerous are only meaningful alongside --execute.
  usage
  exit 2
fi
# plain_mode is accepted for command-line compatibility with install.sh and
# installer-simulation.sh; output is unconditionally plain regardless of it.
: "$plain_mode"

# #1858 T1: the one wall-clock limit on every step run as the deployment
# folder's owner (as_folder_owner) and on root's reads of what that owner
# controls: 60 s, or ORBIT_REPAIR_OWNER_STEP_TIMEOUT in whole seconds from 1
# to 600. At the limit the step gets TERM, and KILL $owner_step_grace s
# later. Any other value refuses here, before anything runs.
owner_step_timeout="${ORBIT_REPAIR_OWNER_STEP_TIMEOUT:-60}"
if ! [[ "$owner_step_timeout" =~ ^[1-9][0-9]{0,2}$ ]] || ((owner_step_timeout > 600)); then
  printf 'Orbit repair: ORBIT_REPAIR_OWNER_STEP_TIMEOUT must be a whole number of seconds from 1 to 600; nothing was done.\n' >&2
  exit 2
fi
readonly owner_step_timeout
readonly owner_step_grace=5

# docs/engine-events.md "Machine prompts (v0)", extended with a
# repair-specific field/kind — see "Machine prompts (repair --execute)"
# above. Opt-in only, checked ahead of TTY-ness, exactly like
# configure.sh's own ORBIT_CONFIGURE_PROMPTS=machine.
machine_prompts=0
if [[ "${ORBIT_REPAIR_PROMPTS:-}" == machine ]]; then
  machine_prompts=1
fi

# Interactive confirmation gate: a real controlling terminal on stdin, or
# the test-only ORBIT_REPAIR_TTY_INPUT=1 escape hatch (mirrors
# ORBIT_CONFIGURE_TTY_INPUT) that lets the test harness exercise the
# human-facing y/N prompt over a plain pipe.
interactive=0
if [[ -t 0 ]] || [[ "${ORBIT_REPAIR_TTY_INPUT:-}" == 1 ]]; then
  interactive=1
fi

# Force cwd to this script's own containing installation directory, exactly
# like configure.sh, so `bash scripts/repair.sh --check`/`--plan`/`--execute`
# is safe regardless of the caller's working directory.
# #1893: this script's absolute path, saved before the cd for the lock
# holder's re-exec of the run as its worker (hold_lock_and_run_worker).
repair_script_path="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)/$(basename -- "${BASH_SOURCE[0]}")"
repo_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$repo_dir"

# EXIT trap (Ctrl-C, SIGTERM, or any other abrupt termination during
# --execute). Unlike install.sh/restore.sh/backup.sh/configure.sh, whose
# trapped `cleanup` performs an actual rollback, this one performs cleanup
# ONLY, never a blind rollback: restore-transaction's authoritative backup
# (staging_root/rollback/original) is left untouched by every one of its own
# failure paths and is never routed through the private recovery directory
# alone (see "Private recovery directory" above), so a rerun of `--execute
# --safe-only`/`--dangerous` — not an automatic action taken here, with no
# visibility into which of several possibly-interrupted commands got how far
# — is always the correct next step. What this trap does:
#   - removes this run's own private recovery directory if one was opened,
#     so an interrupted run never leaves an orphaned mode-700 copy of live
#     secrets behind forever (the same removal cleanup_recovery_dir already
#     performs at the end of every normal run); its path is never printed
#     on stdout ("Privacy" above), only on stderr if the removal fails;
#   - if rotate-database-credential's steps were in flight, prints the same
#     step-failure recovery guidance (checkpoint bundle location, and the
#     staged new-credential path once step 2 has run) the synchronous
#     failure path already prints, so an interrupted run is never silent.
# Defensive `${var:-...}` reads throughout: this trap can fire before any of
# these variables are assigned (e.g. a failure on the very next line), and
# must never itself fail under `set -u`.
cleanup() {
  local exit_status=$?
  # #1919: a further INT/TERM/HUP (a group kill also forwarded by the lock
  # holder) must not kill the shell mid-cleanup; children inherit the ignore.
  trap '' INT TERM HUP

  [[ -z "${compose_image_tmp:-}" ]] || rm -f -- "$compose_image_tmp" 2>/dev/null || true
  [[ -z "${compose_live_tmp:-}" ]] || rm -f -- "$compose_live_tmp" 2>/dev/null || true
  [[ -z "${checkpoint_bundle_copy:-}" ]] || rm -f -- "$checkpoint_bundle_copy" 2>/dev/null || true
  # #1848 FR-S1b: the owner's temporary names (#1873 X1: root chose them),
  # held while they exist,
  # removed as the folder's owner (#1848 FIX-S1).
  [[ -z "${smtp_rewrite_tmp:-}" ]] || as_folder_owner rm -f -- "$smtp_rewrite_tmp" 2>/dev/null || true
  [[ -z "${smtp_step_tmp:-}" ]] || as_folder_owner rm -f -- "$smtp_step_tmp" 2>/dev/null || true
  # #2021 C3: the deploy lock set-update-aside took, while it holds our line.
  [[ "${repair_engine_lock_held:-0}" != 1 ]] || repair_engine_lock_release 2>/dev/null || true

  if [[ -n "${recovery_dir:-}" || -n "${owner_recovery_dir:-}" ]]; then
    printf 'Orbit repair: interrupted before completion; this run left a private recovery copy in place, now removed. Re-run "repair.sh --plan" to see current state, then "--execute" again if repairs are still needed.\n' >&2
    cleanup_recovery_dir
  fi

  if [[ "${dangerous_batch_in_progress:-0}" == 1 ]]; then
    printf 'Orbit repair: interrupted during the dangerous batch'"'"'s credential rotation.\n' >&2
    if [[ -n "${checkpoint_bundle_path:-}" ]]; then
      printf 'Orbit repair: the pre-rotation credential remains recoverable from the checkpoint at %s\n' \
        "$checkpoint_bundle_path" >&2
      printf 'Orbit repair: (decrypt it with your checkpoint passphrase — see "EXECUTE MODE (--execute --dangerous)" in scripts/repair.sh for the exact command).\n' >&2
    fi
    if [[ -e "${staged_postgres_password_path:-/nonexistent}" ]]; then
      printf 'Orbit repair: a newly rotated credential is already staged at %s;\n' \
        "$staged_postgres_password_path" >&2
      printf 'Orbit repair: move it into place as %s/postgres-password if the database still accepts it.\n' \
        "${secrets_directory:-.orbit-secrets}" >&2
    fi
  fi

  exit "$exit_status"
}

# #1919 (note 65893): a trapped signal is never fatal mid-command, so a
# second one cannot kill the shell while the EXIT trap runs. The handler
# ignores further ones and exits 128+signo, which runs `cleanup` once.
on_terminating_signal() {
  trap '' INT TERM HUP
  exit $((128 + $1))
}

trap cleanup EXIT
trap 'on_terminating_signal 15' TERM
trap 'on_terminating_signal 1' HUP
trap 'on_terminating_signal 2' INT

readonly environment_file=".env-orbit"
readonly compose_file="docker-compose.yml"
readonly secrets_directory=".orbit-secrets"
# configuration.sh's own rollback_suffix constant (scripts/configuration.sh
# line 9), duplicated here rather than sourced — see the top-of-file
# source-less rule. Only configuration.sh ever creates a file at this
# suffix (migrate_file(), non-transaction path), and only when the
# migration was NOT already running inside install's own transaction.
readonly configuration_rollback_suffix=".orbit-config.rollback"

readonly database_volume_key="orbit-db-data"
# ADR-0014 decision 5's second retention guard (document-kek): mirrors
# database_volume_key exactly, matched the same way against
# `${project}_orbit-documents-data` (see docker-compose.yml's own
# `orbit-documents-data` volume declaration).
readonly document_volume_key="orbit-documents-data"
readonly -a secret_names=(session-secret postgres-password document-kek oidc-client-secret vapid-private-key)
readonly -a known_orbit_services=(orbit-app orbit-db orbit-clamav orbit-tika orbit-ollama)
readonly total_checks=21
readonly docker_probe_timeout=5s
# Reading one file out of the pinned image (#1484) runs a throwaway container,
# which is slower than a probe.
readonly docker_image_read_timeout=30s
# Where an image keeps the deployment assets it was built from; the image's
# io.orbit.deployment-assets label must name exactly this (scripts/install.sh
# reads the same label and refuses anything else).
readonly deployment_assets_root="/opt/orbit/deploy"
readonly docker_restart_timeout=30s
# recreate-services (#1576) recreates every service, so it gets longer than a
# single restart.
readonly docker_recreate_timeout=300s
# A working_dir label longer than this is never trusted or printed (#1576).
readonly max_folder_label_bytes=4096
readonly docker_rotate_timeout=30s
readonly docker_checkpoint_timeout=30s
# start-services (#1535): the bound on its one `compose up`, the same default
# install.sh puts on its own (#1518, compose_up_timeout_default). Pulling is
# never part of it (--no-build, images already local or pulled by Compose
# within the same bound), and Docker's words are reduced to one bounded,
# control-free line exactly as install.sh's docker_output_excerpt does.
readonly docker_compose_up_timeout_seconds=300
readonly docker_output_bound=500 docker_capture_bytes=16384
readonly min_recovery_passphrase_length=12
# Fixed path a newly rotated postgres-password is staged to BEFORE the
# database is touched, and rename()d onto the live secret from — see
# "Step iterator" in the header's "EXECUTE MODE (--execute --dangerous)"
# section for why a fixed, predictable path (rather than a random mktemp
# name) is deliberate: it is nameable in step-failure recovery guidance.
readonly staged_postgres_password_path="$secrets_directory/.repair-staged-postgres-password"
# #1804: the restore journal and the backup/restore lock, in the backups folder
# worked out exactly as backup.sh and restore.sh work it out. Repair must run
# with the same ORBIT_BACKUP_DIR as restore.sh for this to find the journal.
backup_directory="${ORBIT_BACKUP_DIR:-$repo_dir/backups}"
[[ "$backup_directory" == /* ]] || backup_directory="$repo_dir/$backup_directory"
readonly backup_directory
readonly restore_journal_directory="$backup_directory/.orbit-restore"
readonly restore_journal_path="$restore_journal_directory/restore.journal"
# #1823 O-S1: restore.sh's write-ahead marker, always in the deployment folder.
readonly restore_marker_path="$repo_dir/.orbit-restore-pending"
readonly backup_restore_lock_path="$backup_directory/.orbit-backup-restore.lock"

# Stage-one safe set (issue #261, owner decision 2026-08-13; joined by
# restore-compose-file under #1484, owner confirmed 2026-10-31, start-services
# under #1535, owner decision 7a, recreate-services under #1576, owner
# answer 43a, retire-smtp-lines under #1817, owner decision 1, and
# restore-secret-placeholder under #2015, owner answer O1a). See "Safe set
# is a fixed allowlist" above for why this is not derived from the plan's
# own mutation= classification.
readonly -a safe_action_classes=(fix-permissions restore-transaction restart-services restore-compose-file start-services recreate-services retire-smtp-lines restore-secret-placeholder)

# Stage-two dangerous set (issue #261, owner decision 2026-08-13; joined by
# regenerate-secret in the #530 slice, ADR-0014 decision 5) — only ever
# executed under `--execute --dangerous`, subject to the typed-word/
# never-automatable approval model. See "EXECUTE MODE (--execute
# --dangerous)" above. Order here is the order confirm_dangerous_batch below
# asks for each class's own typed word (rotate before regenerate) when a
# single run's dangerous batch happens to contain both.
readonly -a dangerous_action_classes=(rotate-database-credential regenerate-secret set-update-aside)

# The step ITERATOR for rotate-database-credential — see the "Stage-two
# dangerous-step iterator" note near RESERVED CLASSES above and "Step
# iterator" in "EXECUTE MODE (--execute --dangerous)" for the full
# rationale. Each name is dispatched through dangerous_step_fn below by
# run_dangerous_step, which is independently callable per step.
readonly -a rotate_database_credential_steps=(checkpoint rotate-credential update-config restart-services)

# Fixed allowlist of paths restore-transaction may ever touch, mirroring
# the install engine's managed paths (src/lib/deployment-assets.ts's
# DEPLOYMENT_ASSETS plus .env-orbit and .orbit-secrets, #1212, and the
# generated .orbit-files list, #1496). Restoring never enumerates
# the staging directory's own contents — only these fixed, literal paths
# are ever considered.
readonly -a restore_transaction_paths=(
  docker-compose.yml
  docker-compose.mail.yml
  docker-compose.kek-rotation.yml
  docker-compose.no-document-key.yml
  docker-compose.scanner-off.yml
  .env-orbit.example
  config/tika-config.json
  scripts/configure.sh
  scripts/installer-ui.sh
  scripts/backup.sh
  scripts/restore.sh
  scripts/repair.sh
  scripts/export-recovery-bundle.sh
  scripts/import-recovery-bundle.sh
  scripts/end-maintenance.sh
  scripts/start-maintenance.sh
  update.sh
  .env-orbit
  .orbit-secrets
  .orbit-files
)

readonly -a class_order=(
  not-orbit-directory
  update-unfinished
  restore-unfinished
  managed-file-missing
  compose-file-restorable
  managed-file-symlink
  managed-file-permissions
  secrets-directory-invalid
  secret-missing
  secret-placeholder-missing
  secret-permissions
  configuration-incomplete
  configuration-invalid
  configuration-migration-interrupted
  deployment-version-unsupported
  staging-evidence-present
  compose-interpolation-failed
  compose-file-drift
  scanner-configuration-mismatch
  docker-unavailable
  container-foreign-owner
  folder-moved
  folder-elsewhere
  volume-retained-without-credentials
  document-volume-retained-without-key
  unrelated-resource-present
  service-restarting
  database-volume-missing
  services-not-running
  database-unreachable
  database-credential-mismatch
  database-credential-unverifiable
  stale-container
  image-identity-mismatch
  application-unhealthy
  database-schema-mismatch
  migration-failed
  smtp-lines-retirable
)

# Reason class -> action class for --plan (see the "Action-class mapping
# table" in the header comment above for the full rationale). secret-missing
# is deliberately absent here: its action class depends on which secret is
# missing and, for postgres-password, on whether a retained-volume finding
# is also present — see resolve_secret_missing_action below.
readonly -A action_for_class=(
  [managed-file-permissions]=fix-permissions
  # #1484: a missing Compose file the pinned image can supply. Restoring the
  # image's own copy is not fabrication; the finding only exists when that
  # copy was actually read (see compose-file-restorable in the header).
  [compose-file-restorable]=restore-compose-file
  # #2015: the empty oidc-client-secret file that single sign-on off needs;
  # never a secret (placeholder_ok; SF2-F10 exception 3 in the header).
  [secret-placeholder-missing]=restore-secret-placeholder
  [secrets-directory-invalid]=fix-permissions
  [secret-permissions]=fix-permissions
  [configuration-incomplete]=rerun-configuration
  [configuration-invalid]=rerun-configuration
  # ADR-0014 decision 7: a deterministically recoverable interrupted
  # configuration.sh migration — the live file fails validation AND its
  # `.orbit-config.rollback` copy exists, is a regular non-symlink file, and
  # itself passes validation — reuses the same restore-transaction action as
  # the install-transaction boundary, rather than only telling the operator
  # to re-run configure.sh (rerun-configuration, above).
  [configuration-migration-interrupted]=restore-transaction
  [staging-evidence-present]=restore-transaction
  [volume-retained-without-credentials]=rotate-database-credential
  # ADR-0014 decision 5's second retention guard. Unlike the database case
  # immediately above, there is no rotate equivalent for document-kek — a
  # retained document volume was encrypted under whatever key it already
  # holds, and there is no local-socket-trust operation analogous to
  # `ALTER ROLE` that can re-derive access to it. The honest outcome is
  # manual: an operator decision (restore the original key, or knowingly
  # accept the retained documents are unreadable), never a guess.
  [document-volume-retained-without-key]=manual
  [database-credential-mismatch]=rotate-database-credential
  # #1576: containers created from a folder that no longer exists. Recreating
  # them here is the repair; it replaces restart-services in the same run.
  [folder-moved]=recreate-services
  # Another folder that still exists owns the containers; only the operator
  # can say which folder is the real one. Never executed.
  [folder-elsewhere]=manual
  [stale-container]=restart-services
  [application-unhealthy]=restart-services
  # Both sides of a schema disagreement survive a restart, so restart-services
  # would loop forever (#437). This needs an operator decision: attach the
  # matching database.
  [database-schema-mismatch]=manual
  # A failed, rolled-back migration leaves no applied row and no safe
  # automatic remedy: the migrator's own idempotent retry already happens on
  # any restart (issue #528 decision), so repair must not invent a competing
  # path. ADR-0004's recovery point is the operator's actual rollback
  # boundary.
  [migration-failed]=manual
  # A mismatched running image is not restart-services (that would leave the
  # same wrong image running); recreating a container from a different image
  # is outside repair's safe, reversible action set.
  [image-identity-mismatch]=manual
  # ADR-0016: a deployment with no well-formed applied version is not a
  # supported repair target. Nothing here is executable — and
  # execute_repair additionally refuses the ENTIRE batch when this finding
  # is present, because running even the safe executors against an
  # unidentified layout would mutate files this script was never proven against.
  [deployment-version-unsupported]=manual
  [not-orbit-directory]=manual
  [managed-file-missing]=manual
  [managed-file-symlink]=manual
  [compose-interpolation-failed]=manual
  [compose-file-drift]=manual
  # #1170: repair reports which of the two settings disagrees, never guesses
  # the operator's intent; configure.sh --set-scanner writes both.
  [scanner-configuration-mismatch]=manual
  [container-foreign-owner]=manual
  [docker-unavailable]=manual
  [unrelated-resource-present]=manual
  # #1535: planned as start-services only when every precondition holds;
  # otherwise manual. See resolve_services_not_running_action.
  [services-not-running]=start-services
  [database-unreachable]=manual
  # #1804: an unfinished restore owns Orbit until restore.sh --finish or
  # --recover; a container that keeps restarting needs its logs read; a
  # missing database volume would be a new, empty database if started.
  [restore-unfinished]=manual
  # #1988: an unfinished update is carried on or rolled back by the update
  # itself; while it stands nothing else is planned to run either.
  [update-unfinished]=manual
  [service-restarting]=manual
  [database-volume-missing]=manual
  # #1817 (warn, owner decision 7a): Orbit holds outgoing mail in its own
  # settings, so the SMTP lines can go; planned only in the safe batch.
  [smtp-lines-retirable]=retire-smtp-lines
)

# Action class -> mutation classification for --plan.
readonly -A mutation_for_action=(
  [restore-transaction]=reversible
  [fix-permissions]=reversible
  [restore-compose-file]=reversible
  [restore-secret-placeholder]=reversible
  [regenerate-secret]=reversible
  [rotate-database-credential]=credential-rotation
  [restart-services]=service-restart
  [start-services]=service-start
  [recreate-services]=containers
  [retire-smtp-lines]=secret-deletion
  [set-update-aside]=reversible
  [rerun-configuration]=none
  [manual]=none
)

# Action class -> backup requirement for --plan. regenerate-secret's
# backup=not-required is only defensible because it is never planned where
# it could invalidate retained state: the postgres-password/database-volume
# guard (resolve_secret_missing_action) and the document-kek/document-volume
# guard (also resolve_secret_missing_action, ADR-0014 decision 5) are what
# make "no valid prior content exists to lose" true for every finding that
# ever reaches this action. If either guard were ever weakened or removed,
# this field would become wrong at the same moment.
readonly -A backup_for_action=(
  [restore-transaction]=required
  [fix-permissions]=not-required
  [restore-compose-file]=not-required
  [restore-secret-placeholder]=not-required
  [regenerate-secret]=not-required
  [rotate-database-credential]=required
  [restart-services]=not-required
  [start-services]=not-required
  [recreate-services]=not-required
  [retire-smtp-lines]=required
  [set-update-aside]=not-required
  [rerun-configuration]=not-required
  [manual]=not-required
)

# Action class -> named rollback point for the plan line (criterion 6, #681).
# Enum-only like every other plan field: the name says where the undo lives,
# never a path.
#   recovery-directory     the private mode-700 recovery copy taken before
#                          the action mutates anything (ensure_recovery_dir)
#   credential-checkpoint  the verified checkpoint bundle stage two creates
#                          before rotating (see EXECUTE MODE, stage two)
#   prior-mode             the action is a mode change; the undo is the mode
#                          the file had before
#   backup-folder-except-secret
#                          (#1817) the lines removed from .env-orbit (never
#                          SMTP_PASSWORD=) and the mail overlay are copied
#                          first into an undo copy,
#                          orbit-install-backups/<stamp>-repair (mode 700,
#                          named on stderr), removed once mail sending is
#                          confirmed (#1834); the SMTP password file is
#                          deleted and never copied, so it cannot be rolled
#                          back (owner decision, 2026-11-13)
#   not-required           the action leaves nothing to roll back —
#                          regenerate-secret belongs here for the same
#                          reason its backup is not-required (see
#                          backup_for_action's comment above)
readonly -A rollback_for_action=(
  [restore-transaction]=recovery-directory
  [fix-permissions]=prior-mode
  [restore-compose-file]=not-required
  [restore-secret-placeholder]=not-required
  [regenerate-secret]=not-required
  [rotate-database-credential]=credential-checkpoint
  [restart-services]=not-required
  [start-services]=not-required
  [recreate-services]=not-required
  [retire-smtp-lines]=backup-folder-except-secret
  [set-update-aside]=not-required
  [rerun-configuration]=not-required
  [manual]=not-required
)

# Action class -> expected result for the plan line (criterion 6, #681):
# what the deployment looks like if the action succeeds, as an enum.
readonly -A expected_for_action=(
  [restore-transaction]=files-restored
  [fix-permissions]=permissions-safe
  [restore-compose-file]=compose-file-restored
  [restore-secret-placeholder]=placeholder-restored
  [regenerate-secret]=secret-recreated
  [rotate-database-credential]=authentication-restored
  [restart-services]=services-healthy
  [start-services]=services-healthy
  [recreate-services]=services-healthy
  [retire-smtp-lines]=smtp-lines-retired
  [set-update-aside]=update-set-aside
  [rerun-configuration]=configuration-valid
  [manual]=operator-action
)

# One human-readable, value-free manual-step line per manual-class reason
# class, printed to stderr alongside its `plan action=manual ...` line.
readonly -A manual_guidance=(
  [not-orbit-directory]="confirm this is really the intended Orbit installation directory before doing anything else here"
  [managed-file-missing]="recreate the missing managed file from your install source; repair never fabricates a managed file's content"
  [managed-file-symlink]="replace the symlinked managed file with a real regular file; repair never follows an unproven symlink"
  [compose-file-drift]="docker-compose.yml differs from the copy in your pinned image; if the edit is deliberate nothing is needed, otherwise copy the image's file back yourself; repair never replaces a Compose file that exists"
  [scanner-configuration-mismatch]="COMPOSE_FILE and DOCUMENT_SCAN_MODE disagree about ClamAV; run bash scripts/configure.sh --set-scanner on or --set-scanner off to match your intent, then update"
  [compose-interpolation-failed]="run docker compose config yourself to see the interpolation error, then correct the referenced managed-file field"
  [container-foreign-owner]="inspect the flagged container's labels and confirm its Orbit ownership before anything touches this project"
  [docker-unavailable]="ensure the docker CLI is installed and the daemon is reachable, then re-run diagnosis"
  [unrelated-resource-present]="confirm whether the reported resource under a different Compose project is still needed; it is out of scope for this deployment's repair"
  [restore-unfinished]="a restore has not been finished and keeps Orbit stopped; run bash scripts/restore.sh --finish and follow what it says (it says when Orbit may be started), or bash scripts/restore.sh --recover to roll it back, then re-run repair"
  [database-volume-missing]="this deployment's database data is missing: there is no database container and no database volume, so starting Orbit would make a new, empty database; restore from a backup with bash scripts/restore.sh, or run the installer to set up a new deployment, then re-run repair"
  [database-unreachable]="the database container is running but not accepting connections; read the orbit-db container's logs and resolve what they report, then re-run diagnosis; repair never restarts the database to investigate"
  # #1026: the application container exists but never held still long enough
  # to read its own copy of the credential, so repair cannot tell a wrong
  # password apart from a crash loop with an unrelated cause, and it never
  # guesses either way. Stopping the container does not help -- the probe
  # needs `docker exec`, which a stopped container refuses just as a
  # restarting one does -- so the operator settles it off the mounts. The
  # two sides mount the same secret at different paths (docker-compose.yml),
  # which is the divergence #629/#632 exist for.
  [database-credential-unverifiable]="the application restarts too fast for repair to read the credential it presents, and repair never rotates on a guess; compare the application container's \$POSTGRES_PASSWORD_FILE (/run/orbit-secrets/orbit-postgres-password) against the database container's (/run/secrets/orbit-postgres-password) yourself, and rotate by hand if they differ"
  # Neither side of a schema disagreement moves on its own (#437): point this
  # build at the database it expects, or point this database at a build that
  # still recognises its migration history. repair never merges or migrates
  # a database on the operator's behalf.
  [database-schema-mismatch]="attach the database this build's migrations expect, or restore this deployment to the build that matches the current database, before starting either again"
  # ADR-0004's recovery point is the actual rollback boundary here; repair
  # itself never applies, retries, or reverses a migration.
  [migration-failed]="restore this deployment from the pre-update recovery point captured before the migration ran, per the supported-upgrade recovery contract"
  [image-identity-mismatch]="recreate the flagged container from the locally pinned image so its running image identity matches; repair never changes which image a container runs"
  [deployment-version-unsupported]="this deployment's .env-orbit has no well-formed ORBIT_CONFIG_APPLIED_VERSION (docs/adr/0016); reinstall or update it with an Orbit release before running repair here"
  [document-volume-retained-without-key]="a document volume is retained for this deployment while document-kek is missing; restore the original key from backup, or knowingly accept the retained documents are unreadable, before creating a new key"
  # Keyed by the reason class (secret-missing), not by target, like every
  # other entry here — but this one only ever fires for one specific target:
  # resolve_secret_missing_action resolves secret-missing to `manual` ONLY
  # for document-kek when document-volume-retained-without-key is also
  # present (mirroring the postgres-password/rotate-database-credential
  # exception, which never reaches `manual` at all). Every other secret-
  # missing finding resolves to regenerate-secret or rotate-database-
  # credential, never manual for this target — see the
  # secret-missing:oidc-client-secret entry below for the other, target-
  # keyed exception.
  [secret-missing]="the missing document-kek cannot be safely regenerated while a document volume is retained; restore the original key from backup, or knowingly accept the retained documents are unreadable, before creating a new key"
  # SF2-F10: target-keyed (unlike the generic [secret-missing] entry above),
  # because resolve_secret_missing_action now resolves secret-missing to
  # `manual` for several targets for different reasons, and this
  # one needs its own guidance text. print_plan_lines checks for this exact
  # key before falling back to the generic one.
  [secret-missing:oidc-client-secret]="oidc-client-secret is issued by your identity provider, not generated by Orbit; a random replacement would not match what the provider has on file. Obtain the client secret from the provider and set it with: bash scripts/configure.sh --set-oidc-secret"
  # #2053: target-keyed, like the entry above. The key is half of a pair;
  # restoring a kept copy loses nothing, configure.sh makes a new pair.
  [secret-missing:vapid-private-key]="vapid-private-key is the push-notification key, and repair never makes one: a new key is half of a pair, and its other half is VAPID_PUBLIC_KEY in .env-orbit. If you kept a copy of the secrets folder, put the file back and every push subscription keeps working: install -m 0600 /path/to/your/copy/vapid-private-key .orbit-secrets/vapid-private-key. If you have no copy, run bash scripts/configure.sh, which makes a new pair and records both halves, then update; browsers that had notifications on must subscribe again."
)

declare -a findings=()
declare -A secret_status=()
# #1576: working_dir labels. The old (missing) and the other (existing)
# folder a container was created from; stderr only, never stdout.
folder_old_path=""
folder_elsewhere_path=""
# #1798: 1 when the working_dir labels could not be read or trusted (the
# folder check was skipped); a start-services precondition.
folder_check_undecided=0
# #1804: the required services whose container keeps restarting, as a
# comma-separated list of service names (stderr guidance only).
restarting_services=""
checked=0
diagnosis_early=0

# issue #528: true once a migration-failed finding has been added by either
# detection channel (the primary app-log sentinel scan, or the SQL backstop
# sequenced after it), so the second channel never adds one for the same run.
# $migration_backstop_* carry the database coordinates from Step 11
# (check_database_reachability) to the backstop, which runs after Step 12's
# sentinel scan; they are set only once the authenticated SELECT 1 probe has
# succeeded, so empty means "no authenticated path — the backstop must skip".
# $app_identity_* are set by check_application_container so Step 13
# (check_image_identity) can tell "no eligible container" from "not yet run".
migration_failed_reported=0
migration_backstop_db_id=""
# The container the authenticated probe drew its credential from, and the
# program it used, so the backstop reuses that identical path (#632).
migration_backstop_reader_id=""
migration_backstop_reader_script=""
migration_backstop_pg_user=""
migration_backstop_pg_db=""
app_identity_container_id=""
app_identity_pinned_image=""

# execute-mode state (unused under --check/--plan).
declare -a plan_entries=()
# #1990: the `<class>|<target>` entries of $plan_entries that are manual only
# because an update is unfinished.
declare -A plan_held=()
plan_actions_count=0
plan_manual_count=0
retire_smtp_withheld=0
recovery_dir=""
declare -A service_restart_result=()

# dangerous-batch state (--execute --dangerous only; unused otherwise).
# $dangerous_batch_in_progress is read by the EXIT trap (see "cleanup" above
# the argument-parsing block) to know whether an abrupt termination happened
# while rotate-database-credential's steps were in flight.
dangerous_batch_in_progress=0
safe_batch_exit_code=0
dangerous_exit_code=0
dangerous_failure_reason=none
checkpoint_bundle_path=""
checkpoint_passphrase=""
run_checkpoint_dirs=()
rotate_pg_user=""
rotate_pg_db=""
rotate_db_id=""

add_finding() {
  findings+=("$1|$2|$3")
}

is_regular_non_symlink_file() {
  [[ -f "$1" && ! -L "$1" ]]
}

is_real_non_symlink_directory() {
  [[ -d "$1" && ! -L "$1" ]]
}

has_mode() {
  [[ "$(stat -c '%a' -- "$1" 2>/dev/null)" == "$2" ]]
}

# read_environment_value <key> [<file>]: from .env-orbit, or from <file>.
read_environment_value() {
  local requested_key="$1" line value="" found=0 head tail quote
  while IFS= read -r line || [[ -n "$line" ]]; do
    if [[ "$line" == "${requested_key}="* ]]; then
      # A CRLF .env-orbit is valid; drop the CR.
      value="${line#*=}"
      value="${value%$'\r'}"
      # Compose drops blanks between the "=" and the value; so do we.
      value="${value#"${value%%[![:blank:]]*}"}"
      # Read the value the way Compose's env-file parser does: a trailing
      # comment (spaces or tabs, then "#", to the end) comes off, then
      # trailing spaces and tabs, then one pair of matching quotes. Otherwise
      # a quoted or commented COMPOSE_FILE keeps its quote marks or padding
      # and the overlay appended to it names a file that does not exist.
      # A "#" inside the quotes is part of the value, so for a quoted value
      # the comment is looked for only after the closing quote. That is the
      # first same quote after the opening one, not the last on the line: a
      # comment may hold an apostrophe or quote marks of its own.
      head="" tail="$value" quote="${value:0:1}"
      if [[ ( "$quote" == \" || "$quote" == \' ) && "${value:1}" == *"$quote"* ]]; then
        tail="${value:1}"
        head="$quote${tail%%"$quote"*}$quote"
        tail="${tail#*"$quote"}"
      fi
      tail="${tail%%[[:blank:]]#*}"
      while [[ "$tail" == *[[:blank:]] ]]; do tail="${tail%[[:blank:]]}"; done
      value="$head$tail"
      case "$value" in
        \"*\" | \'*\') value="${value:1:${#value}-2}" ;;
      esac
      found=1
    fi
  done < "${2:-$environment_file}"
  [[ "$found" == 1 ]] || return 1
  printf '%s' "$value"
}

# read_compose_project_name <compose-manifest>
#
# Prints <compose-manifest>'s own top-level `name:` value and returns 0, or
# returns 1 with nothing printed when the file has no such line -- the
# caller's directory-basename fallback then runs exactly as before (#921:
# docker-compose.yml:1 declares `name: orbit`, but this derivation used to
# fall from an explicit COMPOSE_PROJECT_NAME straight to a guess from the
# current directory's basename, never reading the compose file's own name,
# so a worktree or an operator directory not literally called "orbit"
# addressed a Compose project that was never created). Deliberately a
# top-level-key line read, not a YAML parse -- `name:` is Compose's own
# top-level scalar key, so a line anchored at column 0 is enough, and this
# must stay dependency-free (no docker, no node) since it runs inside the
# same standalone, source-less scripts as read_environment_value above.
# Identical text in end-maintenance.sh and install.sh --
# scripts/compose-project-name-resolution.test.mjs proves that.
read_compose_project_name() {
  local compose_manifest="$1" line value
  [[ -f "$compose_manifest" ]] || return 1
  while IFS= read -r line || [[ -n "$line" ]]; do
    if [[ "$line" =~ ^name:[[:space:]]*(.*)$ ]]; then
      value="${BASH_REMATCH[1]%%#*}"
      value="$(printf '%s' "$value" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')"
      value="${value%\"}"
      value="${value#\"}"
      value="${value%\'}"
      value="${value#\'}"
      [[ -n "$value" ]] || return 1
      printf '%s' "$value"
      return 0
    fi
  done < "$compose_manifest"
  return 1
}

# engine_image_present <env-file>...
#
# Succeeds when configure.sh's engine can run without pulling: Docker
# answered the availability probe and the image configure.sh will resolve is
# already present locally. The image is read from the same places in the
# same order as configure.sh's resolve_engine_image, because configure.sh
# pulls an absent digest and a read-only diagnosis never pulls: a
# .orbit-image pin at the deployment root (a launcher config tree; a normal
# deployment has none) beats everything; else the ORBIT_IMAGE line of the
# first <env-file> that names one (configure.sh takes an exported ORBIT_IMAGE
# before the files, but Repair has dropped it, #2106). Naming no
# image, a linked or invalid pin, and a malformed image all succeed too:
# configure.sh refuses each before it touches Docker, and that refusal is a
# configuration finding, not a Docker one.
engine_image_present() {
  local image="" file
  [[ "$docker_available" == 1 ]] || return 1
  if [[ -e .orbit-image || -L .orbit-image ]]; then
    is_regular_non_symlink_file .orbit-image || return 0
    image="$(head -n 1 .orbit-image)"
  else
    for file in "$@"; do
      [[ -z "$image" ]] || break
      is_regular_non_symlink_file "$file" || continue
      image="$(sed -n 's/^ORBIT_IMAGE=//p' "$file" 2>/dev/null | tail -n 1)"
      image="${image%$'\r'}"
    done
  fi
  [[ -n "$image" ]] || return 0
  # Same shape as configure.sh's is_valid_orbit_image.
  [[ "$image" =~ ^orbit-local:[0-9a-f]{12}$ || "$image" =~ ^[A-Za-z0-9._:/-]+@sha256:[0-9a-f]{64}$ ]] || return 0
  timeout "$docker_probe_timeout" docker image inspect "$image" >/dev/null 2>&1
}

# --- docker-compose.yml from the pinned image (#1484) ------------------------
#
# The deployment's own image carries the deployment assets it was built from
# (label io.orbit.deployment-assets, /opt/orbit/deploy), docker-compose.yml
# among them: the exact file for this version, which is what install.sh
# extracts. So a missing Compose file is put back from there (a restore, not
# a made-up file), and a present one is compared with it and only ever
# reported. Everything here reads the image already pinned in .env-orbit and
# present locally; nothing pulls.

# Prints the digest-pinned (or locally built) ORBIT_IMAGE from .env-orbit and
# returns 0, or returns 1 when .env-orbit cannot be trusted or names no valid
# image. Same shape as configure.sh's is_valid_orbit_image.
pinned_orbit_image() {
  local image
  is_regular_non_symlink_file "$environment_file" || return 1
  image="$(read_environment_value ORBIT_IMAGE 2>/dev/null)" || return 1
  [[ "$image" =~ ^orbit-local:[0-9a-f]{12}$ || "$image" =~ ^[A-Za-z0-9._:/-]+@sha256:[0-9a-f]{64}$ ]] || return 1
  printf '%s' "$image"
}

# read_image_deployment_asset <image> <asset-name> <destination-file>
#
# Copies one file out of <image>'s deployment assets into <destination-file>
# (an existing file) byte for byte: a throwaway `docker run --rm` of the
# image with `cat` as its entrypoint, no network, stdout straight into the
# file (never through a shell variable, which would change trailing newlines).
# Returns 1 when the image is not present locally, lacks the label or the
# file, or the copy is empty. The image is never pulled: the label read needs
# it local, and `--pull never` refuses to fetch it.
read_image_deployment_asset() {
  local destination="$3"
  image_deployment_asset_bytes "$1" "$2" >"$destination" || return 1
  [[ -f "$destination" && ! -L "$destination" && -s "$destination" ]]
}

# image_deployment_asset_bytes <image> <asset-name>: the same read, to stdout
# (restore-compose-file streams it to the folder's owner, #1857 S3).
image_deployment_asset_bytes() {
  local image="$1" asset="$2" assets_root
  assets_root="$(timeout -k "$owner_step_grace" "$docker_probe_timeout" docker image inspect \
    --format '{{index .Config.Labels "io.orbit.deployment-assets"}}' "$image" 2>/dev/null)" || return 1
  [[ "$assets_root" == "$deployment_assets_root" ]] || return 1
  timeout -k "$owner_step_grace" "$docker_image_read_timeout" docker run --rm --pull never --network none --entrypoint cat \
    "$image" "${deployment_assets_root}/${asset}" 2>/dev/null
}

# compose_image_tmp is the one temporary file this feature owns at a time;
# the EXIT trap removes it if the run is interrupted.
compose_image_tmp=""
compose_drift_detail=""

# Reads the pinned image's docker-compose.yml into a temporary file named by
# $compose_image_tmp. Returns 1 (and leaves no temporary file) when it cannot.
fetch_image_compose() {
  local image
  image="$(pinned_orbit_image)" || return 1
  compose_image_tmp="$(mktemp "${TMPDIR:-/tmp}/orbit-repair-compose-image.XXXXXX")" || { compose_image_tmp=""; return 1; }
  if ! read_image_deployment_asset "$image" "$compose_file" "$compose_image_tmp"; then
    rm -f -- "$compose_image_tmp"
    compose_image_tmp=""
    return 1
  fi
}

discard_image_compose() {
  [[ -z "$compose_image_tmp" ]] || rm -f -- "$compose_image_tmp"
  compose_image_tmp=""
  [[ -z "$compose_live_tmp" ]] || rm -f -- "$compose_live_tmp"
  compose_live_tmp=""
}

# #1875 W3: what the compare and the drift detail read for the folder's
# docker-compose.yml ($compose_compared). As root, a copy in a temporary
# file root owns ($compose_live_tmp), made through the bounded read; returns
# 1 (and leaves no temporary file) when that read fails. Otherwise the file
# itself, as before.
compose_live_tmp=""
compose_compared=""
fetch_live_compose() {
  compose_compared="$compose_file"
  [[ "$(id -u)" == 0 ]] || return 0
  compose_live_tmp="$(mktemp "${TMPDIR:-/tmp}/orbit-repair-compose-live.XXXXXX")" || { compose_live_tmp=""; return 1; }
  compose_compared="$compose_live_tmp"
  if ! smtp_read_file "$compose_file" > "$compose_live_tmp"; then
    rm -f -- "$compose_live_tmp"
    compose_live_tmp=""
    return 1
  fi
}

# Removes the managed-file-missing finding for the Compose file; the caller
# adds compose-file-restorable in its place.
drop_compose_missing_finding() {
  local entry
  local -a kept=()
  for entry in "${findings[@]:-}"; do
    [[ -n "$entry" && "$entry" != "managed-file-missing|compose-file|fail" ]] && kept+=("$entry")
  done
  findings=()
  [[ ${#kept[@]} -eq 0 ]] || findings=("${kept[@]}")
}

# Sets $compose_drift_detail to the differing lines between the folder's
# docker-compose.yml ($compose_compared, fetch_live_compose) and the image's copy in $compose_image_tmp: at most 20,
# each cut to 200 bytes, '<' for the folder's file and '>' for the image's.
# Deny by default (#1607): this text reaches a terminal or log, and an
# operator may have put a credential inline under any name, so a keyword list
# cannot be complete. Each line becomes the first of these that fits:
#   1. a comment: '# (comment hidden)';
#   2. an allow-listed structural key (image, restart, ...) or a bare
#      block-opening key: shown in full, its value is never a secret;
#   3. 'KEY: v' or 'KEY=v' (optionally '- ' and quotes): the key, then
#      '(value hidden)'. 'KEY=' needs a non-'=' character after it so a bare
#      base64 item ('- c2Vj==') is not mistaken for a key;
#   4. anything else: '(line hidden)'.
# Accepted residual: a bare secret shaped exactly word=rest cannot be told
# from an environment assignment and shows its first word.
describe_compose_drift() {
  local all
  # Control characters (#1679 O-SEC1) are deleted before anything is kept:
  # an allow-listed line such as 'restart:' could otherwise carry escape
  # sequences or a carriage return to the operator's terminal. tr's octal
  # set is every C0 control except tab (\011) and newline (\012), plus DEL.
  all="$(diff -- "$compose_compared" "$compose_image_tmp" 2>/dev/null | LC_ALL=C tr -d '\000-\010\013-\037\177' |
    grep -E '^[<>] ' | cut -c1-200 |
    sed -E -e 's/^([<>] [[:space:]]*)#.*/\1# (comment hidden)/' -e t \
      -e '/^[<>] [[:space:]]*(image|restart|mem_limit|container_name|pull_policy|read_only|init|user|cpus|name|profiles|stop_grace_period):/ b' \
      -e '/^[<>] [[:space:]]*[A-Za-z_][A-Za-z0-9_.-]*:[[:space:]]*$/ b' \
      -e 's/^([<>] [[:space:]]*(- )?"?[A-Za-z_][A-Za-z0-9_.-]*"?:)([[:space:]]|$).*/\1 (value hidden)/' -e t \
      -e 's/^([<>] [[:space:]]*(- )?"?[A-Za-z_][A-Za-z0-9_]*=)[^=].*/\1 (value hidden)/' -e t \
      -e 's/^(.).*/\1 (line hidden)/' || true)"
  compose_drift_detail="$(printf '%s\n' "$all" | head -n 20)"
  if [[ "$(printf '%s\n' "$all" | wc -l)" -gt 20 ]]; then
    compose_drift_detail+=$'\n(more differences not shown)'
  fi
}

# --- configuration-migration-interrupted (ADR-0014 decision 7) -------------
#
# repair.sh validates the live .env-orbit by running `bash scripts/
# configure.sh --check` as a subprocess (Step 5 below) rather than
# reimplementing configure.sh's readiness rules. `configure.sh --check-
# rollback` is the identical subprocess pattern pointed at configuration.sh's
# own `.orbit-config.rollback` copy instead: no path is ever passed on the
# command line (configure.sh derives the checked filename itself from its
# own hardcoded `.env-orbit` + rollback-suffix constants, at its own
# conventional cwd — see configure.sh's own top-of-file comment), so this
# never introduces untrusted path input, and every other input
# (.orbit-secrets included) still resolves to the real installation
# directory exactly like plain --check. An earlier revision of this function
# ran a hand-staged copy of configure.sh under $TMPDIR instead; that staging
# area deliberately omitted .orbit-secrets to avoid duplicating secret
# material, which made the isolated check silently unable to pass for the
# file-backed OIDC_CLIENT_SECRET_FILE shape install.sh always produces — the
# class could never fire on a normally-installed deployment. --check-
# rollback avoids the entire problem: there is no second directory, so
# nothing needs to be reproduced in it.
configuration_migration_rollback_recoverable() {
  local rollback_path="${environment_file}${configuration_rollback_suffix}"
  is_regular_non_symlink_file "$rollback_path" || return 1
  has_mode "$rollback_path" 600 || return 1
  is_regular_non_symlink_file scripts/configure.sh || return 1
  # --check-rollback runs the same engine; never let it pull either.
  engine_image_present "$environment_file" "$rollback_path" || return 1
  local status=0
  bash scripts/configure.sh --check-rollback >/dev/null 2>/dev/null || status=$?
  [[ "$status" == 0 ]]
}

# $1: "early" forces exit 5 (not-an-orbit-installation) regardless of
# finding severity/plan result; anything else derives the exit code from
# --check's worst finding severity or --plan's plan result, per mode.
print_output_and_exit() {
  if [[ "$mode" == plan ]]; then
    print_plan_output_and_exit "$1"
  else
    print_check_output_and_exit "$1"
  fi
}

# Prints the --check line grammar (finding lines + the terminal diagnosis
# line) without exiting, and records the worst severity into $check_worst.
# Used both by --check itself and by --execute's post-execution
# re-diagnosis, which must NOT let this printing decide --execute's own
# exit code (see "EXIT CODES (--execute)" above).
print_check_lines() {
  local class entry fclass ftarget fseverity worst=healthy

  for class in "${class_order[@]}"; do
    for entry in "${findings[@]:-}"; do
      [[ -n "$entry" ]] || continue
      IFS='|' read -r fclass ftarget fseverity <<< "$entry"
      [[ "$fclass" == "$class" ]] || continue
      printf 'finding class=%s target=%s severity=%s\n' "$fclass" "$ftarget" "$fseverity"
      if [[ "$fclass" == compose-file-drift && -n "$compose_drift_detail" ]]; then
        # stderr only: file content never goes on the stdout contract or into
        # an export. '<' is the folder's file, '>' the image's.
        printf 'Orbit repair: docker-compose.yml differs from the copy in the pinned image (< this folder, > the image); repair never replaces it:\n%s\n' \
          "$compose_drift_detail" >&2
      fi
      if [[ "$fclass" == folder-moved ]]; then
        # stderr only (#1576): a folder path never goes on the stdout contract.
        printf 'Orbit repair: this deployment'"'"'s containers were created in %s, which no longer exists; recreate-services can recreate them from this folder.\n' \
          "$folder_old_path" >&2
      elif [[ "$fclass" == folder-elsewhere ]]; then
        printf 'Orbit repair: this deployment'"'"'s containers were created in %s, which still exists.\n' \
          "$folder_elsewhere_path" >&2
      fi
      if [[ "$fseverity" == fail ]]; then
        worst=failed
      elif [[ "$fseverity" == warn && "$worst" != failed ]]; then
        worst=attention
      fi
    done
  done

  local skipped=$((total_checks - checked))
  printf 'diagnosis result=%s checked=%s skipped=%s\n' "$worst" "$checked" "$skipped"
  check_worst="$worst"
}

print_check_output_and_exit() {
  local forced_exit="$1"
  print_check_lines

  if [[ "$forced_exit" == early ]]; then
    exit 5
  fi
  case "$check_worst" in
    healthy) exit 0 ;;
    attention) exit 3 ;;
    failed) exit 4 ;;
  esac
}

# secret-missing's action class depends on which secret is missing: every
# generated non-user secret regenerates safely, EXCEPT
#   - postgres-password when a volume-retained-without-credentials finding
#     is also present in this same diagnosis (the #261 fixed-project
#     collision) — that specific finding must route to
#     rotate-database-credential instead, so a retained-volume postgres
#     password is never auto-regenerated.
#   - document-kek when a document-volume-retained-without-key finding is
#     also present (ADR-0014 decision 5's second retention guard) — there is
#     no rotate equivalent for a document volume, so the honest outcome is
#     `manual` rather than a guessed fix.
# See the "regenerate-secret" / "rotate-database-credential" entries in the
# header's action-class mapping table for the full rationale. Relies on
# bash's dynamic scoping: every caller declares its own local
# `volume_retained_without_credentials` and `document_volume_retained`
# before calling this.
resolve_secret_missing_action() {
  local target="$1"
  if [[ "$target" == postgres-password && "$volume_retained_without_credentials" == 1 ]]; then
    printf 'rotate-database-credential'
  elif [[ "$target" == document-kek && "$document_volume_retained" == 1 ]]; then
    printf 'manual'
  elif [[ "$target" == oidc-client-secret ]]; then
    # SF2-F10: unlike the other three generated secrets, oidc-client-secret
    # is issued BY the identity provider, not minted by Orbit — a random
    # replacement would not match what the provider has on file and would
    # just break login with a different, equally wrong value. Always
    # manual, unconditionally (contrast the two guards above, which only
    # apply when a specific retained-volume finding is also present).
    printf 'manual'
  elif [[ "$target" == vapid-private-key ]]; then
    # #2053: the push key is half of a P-256 pair whose public half Orbit
    # works out from it (VAPID_PUBLIC_KEY only records it, #2055).
    # regenerate-secret would write 64 hex characters, not a P-256 key, and a
    # new key ends every subscription. Repair never makes one; always manual.
    printf 'manual'
  else
    printf 'regenerate-secret'
  fi
}

# stderr line naming the old folder (#1576). Never stdout: a path is not part of
# the stdout vocabulary.
print_recreate_notice() {
  printf 'Orbit repair: recreate-services will recreate this deployment'"'"'s containers from this folder; they were created in %s, which no longer exists.\n' \
    "$folder_old_path" >&2
}

# #2010: after the plan line of restore-transaction, when the one staging
# folder holds a copy with no completion sign (an older release's, or one a
# run stopped just before the sign left).
print_unverified_copy_notice() {
  local -a staging=()
  local saved_options
  saved_options="$(shopt -p nullglob dotglob)" || true
  shopt -s nullglob dotglob
  staging=(.orbit-install-staging.*)
  eval "$saved_options"
  ((${#staging[@]} == 1)) && staging_copy_unverified "${staging[0]}" || return 0
  printf 'Orbit repair: %s holds a copy of the previous files that is not marked as whole (an older release never marked one, and a run stopped just before the mark leaves one unmarked). Repair does not restore from it: with --execute it removes the folder if every file in that copy matches the one in this folder, and otherwise changes nothing.\n' "$(clean_name "${staging[0]}")" >&2
}

# stderr line for restore-secret-placeholder (#2015): says the file is empty
# and that no secret is made. Never stdout: a path is not stdout vocabulary.
print_placeholder_notice() {
  printf 'Orbit repair: restore-secret-placeholder will put back the empty file %s/oidc-client-secret, which Docker needs before it can start Orbit; single sign-on is off, so no secret is made or changed.\n' \
    "$PWD/$secrets_directory" >&2
}

# stderr line for retire-smtp-lines (#1817): the one part of it with no undo.
print_retire_smtp_notice() {
  # shellcheck disable=SC2016  # literal backticks: a command name, not an expansion
  printf 'Orbit repair: retire-smtp-lines deletes the SMTP password file from the secrets folder without keeping a copy; that secret cannot be rolled back; it runs only with `--execute --safe-only`. Orbit keeps the password in its own Mail settings.\n' >&2
}

# #1848 O-F10: an --execute without --safe-only says on stderr, once, that it
# did not run the retire-smtp-lines that --plan listed. Stdout is unchanged.
print_retire_smtp_withheld() {
  [[ "${retire_smtp_withheld:-0}" == 1 ]] || return 0
  printf 'Orbit repair: retire-smtp-lines was planned but runs only in the safe batch; this run did not run it. Run repair.sh --execute --safe-only to retire the SMTP lines.\n' >&2
}


# start-services preconditions (#1535, ADR-0014 amendment). Repair starts a
# deployment's services only when the deployment is complete on disk and only
# Docker is missing: any one of these findings, at any severity, means a start
# would run against files or Docker state repair has not proven, so
# services-not-running is planned manual instead. Owner decision 8a: the two
# retained-volume findings block too. #1804: so do an unfinished restore (it
# owns Orbit until restore.sh --finish or --recover), a container that keeps
# restarting (starting the others would hide which one fails), and a missing
# database volume with no database container (a start would make a new, empty
# database). The same list gates recreate-services (#1804 point 3).
readonly -a start_services_preconditions=(
  restore-unfinished
  managed-file-missing
  compose-file-restorable
  managed-file-symlink
  managed-file-permissions
  secrets-directory-invalid
  secret-missing
  secret-placeholder-missing
  secret-permissions
  configuration-incomplete
  configuration-invalid
  configuration-migration-interrupted
  deployment-version-unsupported
  staging-evidence-present
  compose-interpolation-failed
  docker-unavailable
  container-foreign-owner
  folder-elsewhere
  volume-retained-without-credentials
  document-volume-retained-without-key
  unrelated-resource-present
  service-restarting
  database-volume-missing
  image-identity-mismatch
)

# Prints the first unmet start-services precondition, walking class_order, or
# nothing when every precondition holds. A secret-missing finding that a
# retained-volume guard routes elsewhere (postgres-password beside a retained
# database volume, document-kek beside a retained document volume; see
# resolve_secret_missing_action) is named by that guard's own finding: the
# retained volume is what the operator has to settle, and it is what 8a
# blocks on. After every finding, an undecided folder check (#1798: a
# working_dir label that could not be read or trusted) blocks too, named
# folder-check-undecided: without it repair cannot tell whether the stopped
# containers belong to a folder that is gone or to someone else's.
start_services_blocker() {
  local class entry fclass ftarget fseverity candidate
  local volume_retained=0 document_volume_retained=0
  for entry in "${findings[@]:-}"; do
    [[ -n "$entry" ]] || continue
    IFS='|' read -r fclass ftarget fseverity <<< "$entry"
    [[ "$fclass" == volume-retained-without-credentials ]] && volume_retained=1
    [[ "$fclass" == document-volume-retained-without-key ]] && document_volume_retained=1
  done
  for class in "${class_order[@]}"; do
    for candidate in "${start_services_preconditions[@]}"; do
      [[ "$candidate" == "$class" ]] || continue
      for entry in "${findings[@]:-}"; do
        [[ -n "$entry" ]] || continue
        IFS='|' read -r fclass ftarget fseverity <<< "$entry"
        [[ "$fclass" == "$class" ]] || continue
        if [[ "$fclass" == secret-missing && "$ftarget" == postgres-password && "$volume_retained" == 1 ]]; then
          printf 'volume-retained-without-credentials'
        elif [[ "$fclass" == secret-missing && "$ftarget" == document-kek && "$document_volume_retained" == 1 ]]; then
          printf 'document-volume-retained-without-key'
        else
          printf '%s' "$fclass"
        fi
        return 0
      done
    done
  done
  [[ "$folder_check_undecided" == 1 ]] && printf 'folder-check-undecided'
  return 0
}

resolve_services_not_running_action() {
  if [[ -n "$(start_services_blocker)" ]]; then
    printf 'manual'
  else
    printf 'start-services'
  fi
}

# #1804 point 3: recreate-services starts every service too, so it is held to
# every start-services precondition; otherwise folder-moved is planned manual,
# naming the first blocker the same way.
resolve_folder_moved_action() {
  if [[ -n "$(start_services_blocker)" ]]; then
    printf 'manual'
  else
    printf 'recreate-services'
  fi
}

# stderr guidance for services-not-running or folder-moved planned manual
# because a start-services precondition is unmet (#1535, #1798, #1804). Enum
# and service names only, plus the old folder for folder-moved (stderr only).
print_start_blocked_guidance() {
  local fclass="$1" blocker
  blocker="$(start_services_blocker)"
  if [[ "$blocker" == restore-unfinished ]]; then
    printf 'manual step: %s (resolves=%s)\n' "$(restore_unfinished_guidance)" "$fclass" >&2
    print_restore_start_hint "$fclass"
  elif [[ "$fclass" == folder-moved ]]; then
    printf 'manual step: this deployment'"'"'s containers were created in %s, which no longer exists, and repair recreates them only when the deployment is complete on disk and only Docker is missing; resolve %s first, then re-run repair (resolves=%s)\n' \
      "$folder_old_path" "$blocker" "$fclass" >&2
  elif [[ "$blocker" == folder-check-undecided ]]; then
    printf 'manual step: services are not running, and repair can'"'"'t tell which folder this deployment'"'"'s containers were made in; check them with docker ps -a, then re-run repair (resolves=%s)\n' \
      "$fclass" >&2
  else
    # #1535: names the first unmet start-services precondition, so the
    # operator knows which finding to settle before repair may start
    # anything. Enum only, like every other guidance line.
    printf 'manual step: services are not running, and repair starts them only when the deployment is complete on disk and only Docker is missing; resolve %s first, then re-run repair (resolves=%s)\n' \
      "$blocker" "$fclass" >&2
  fi
}

# #1990: true when a finding ($1, its own action $2) is manual only because an
# update is unfinished: it has an action of its own, or the one thing it
# waits for is the staging folder that update left, which this same run's
# restore-transaction clears.
held_by_update_only() {
  [[ "$2" == manual ]] || return 0
  [[ "$1" == services-not-running || "$1" == folder-moved ]] &&
    [[ "$update_unfinished_restore_ok" == 1 && "$(start_services_blocker)" == staging-evidence-present ]]
}

# One manual-step line on stderr for a finding planned manual: printed by
# --plan beside its plan line, and by --execute when it reports that entry
# skipped (#1804), so the operator is told what to do in either mode. $3 is 1
# for a finding that is manual only because an update is unfinished (#1990):
# one line, the same for every class, since its own fix is planned later.
print_manual_guidance() {
  local fclass="$1" ftarget="$2" held="${3:-0}"
  if [[ "$held" == 1 ]]; then
    printf 'manual step: an update in this folder has not finished; finish it first (see the update-unfinished line), then re-run repair, which plans this after it (resolves=%s)\n' "$fclass" >&2
    return 0
  fi
  # SF2-F10: secret-missing resolves to manual for several targets
  # (document-kek, oidc-client-secret, vapid-private-key #2053), each needing
  # its own guidance — try the target-keyed entry first, fall back to the
  # generic one.
  if [[ "$fclass" == folder-elsewhere ]]; then
    # #1576: names the other folder (stderr only); never a command that
    # moves anything.
    printf 'manual step: the containers of this deployment were created in %s, which still exists; run Repair or Update from that folder, not from this one (resolves=%s)\n' \
      "$folder_elsewhere_path" "$fclass" >&2
  elif [[ "$fclass" == services-not-running || "$fclass" == folder-moved ]]; then
    print_start_blocked_guidance "$fclass"
  elif [[ "$fclass" == restore-unfinished ]]; then
    printf 'manual step: %s (resolves=%s)\n' "$(restore_unfinished_guidance)" "$fclass" >&2
    print_restore_start_hint "$fclass"
  elif [[ "$fclass" == update-unfinished ]]; then
    print_update_unfinished_guidance "$fclass"
  elif [[ "$fclass" == database-volume-missing && "$database_volume_list_failed" == 1 ]]; then
    # #1804 review 4: the list failed, so the data may well be there.
    printf "manual step: repair could not list Docker's volumes, so it can't tell whether the database's data is there; check with docker volume ls, then re-run repair (resolves=%s)\n" \
      "$fclass" >&2
  elif [[ "$fclass" == service-restarting ]]; then
    # #1804 point 2: names the service(s), never a container id or path.
    printf 'manual step: the %s container keeps restarting; read its logs (docker logs) and resolve what they report, then re-run repair; repair never starts or restarts a container that is restarting (resolves=%s)\n' \
      "$restarting_services" "$fclass" >&2
  elif [[ -n "${manual_guidance[$fclass:$ftarget]:-}" ]]; then
    printf 'manual step: %s (resolves=%s)\n' "${manual_guidance[$fclass:$ftarget]}" "$fclass" >&2
  elif [[ -n "${manual_guidance[$fclass]:-}" ]]; then
    printf 'manual step: %s (resolves=%s)\n' "${manual_guidance[$fclass]}" "$fclass" >&2
  fi
}

# Prints the --plan line grammar (plan lines + the terminal plan line)
# without exiting, and records the plan result into $plan_result. Used both
# by --plan itself and by --export-diagnostics, which must include this
# exact byte-for-byte stream (same function, not a third reimplementation)
# in its exported content — see "EXPORT MODE (--export-diagnostics)" above.
print_plan_lines() {
  local class entry fclass ftarget fseverity action held=0
  local actions=0 manual=0
  local volume_retained_without_credentials=0
  local document_volume_retained=0
  local recreate_planned=0
  local update_unfinished_found=0

  for entry in "${findings[@]:-}"; do
    [[ -n "$entry" ]] || continue
    IFS='|' read -r fclass ftarget fseverity <<< "$entry"
    [[ "$fclass" == update-unfinished ]] && update_unfinished_found=1
    [[ "$fclass" == volume-retained-without-credentials ]] && volume_retained_without_credentials=1
    [[ "$fclass" == document-volume-retained-without-key ]] && document_volume_retained=1
    [[ "$fclass" == folder-moved && "$(resolve_folder_moved_action)" == recreate-services ]] && recreate_planned=1
  done

  for class in "${class_order[@]}"; do
    for entry in "${findings[@]:-}"; do
      [[ -n "$entry" ]] || continue
      IFS='|' read -r fclass ftarget fseverity <<< "$entry"
      [[ "$fclass" == "$class" ]] || continue
      # Severity gate: an info-severity finding is never planned. --check
      # itself never lets an info-severity finding make the deployment
      # unhealthy, so --plan must not contradict that by treating it as a
      # problem needing manual intervention either; it produces no plan
      # line and is not counted toward actions or manual. See the "Severity
      # gate" paragraph in the PLAN MODE header comment.
      [[ "$fseverity" == info ]] && continue

      held=0
      if [[ "$fclass" == secret-missing ]]; then
        action="$(resolve_secret_missing_action "$ftarget")"
      elif [[ "$fclass" == services-not-running ]]; then
        action="$(resolve_services_not_running_action)"
      elif [[ "$fclass" == folder-moved ]]; then
        action="$(resolve_folder_moved_action)"
      else
        action="${action_for_class[$fclass]:-manual}"
      fi
      # #1988: nothing that changes the folder or the stack is planned while
      # an update is unfinished; the update carries it on or rolls it back.
      if [[ "$update_unfinished_found" == 1 ]] &&
        ! [[ "$update_unfinished_restore_ok" == 1 && "$fclass" == staging-evidence-present && "$action" == restore-transaction ]]; then
        ! held_by_update_only "$fclass" "$action" || held=1
        action=manual
      fi
      # #2021 B6: the one action offered while a marked record stands.
      [[ "$fclass" == update-unfinished && "$update_aside_offer" == 1 ]] && action=set-update-aside
      # #1576: a recreate creates and starts every service, so neither
      # restart-services nor start-services is also planned in a run that
      # recreates.
      [[ ( "$action" == restart-services || "$action" == start-services ) && "$recreate_planned" == 1 ]] && continue

      printf 'plan action=%s resolves=%s mutation=%s backup=%s target=%s rollback=%s expect=%s\n' \
        "$action" "$fclass" "${mutation_for_action[$action]}" "${backup_for_action[$action]}" \
        "$ftarget" "${rollback_for_action[$action]}" "${expected_for_action[$action]}"

      if [[ "$action" == manual ]]; then
        manual=$((manual + 1))
        print_manual_guidance "$fclass" "$ftarget" "$held"
      else
        actions=$((actions + 1))
        if [[ "$action" == recreate-services ]]; then
          print_recreate_notice
        fi
        [[ "$action" == restore-secret-placeholder ]] && print_placeholder_notice
        [[ "$action" == retire-smtp-lines ]] && print_retire_smtp_notice
        [[ "$action" == set-update-aside ]] && print_update_unfinished_guidance "$fclass"
        [[ "$action" == restore-transaction && "$fclass" == staging-evidence-present ]] && print_unverified_copy_notice
      fi
    done
  done

  if [[ "$actions" -gt 0 ]]; then
    plan_result=ready
  elif [[ "$manual" -gt 0 ]]; then
    plan_result="manual-required"
  else
    plan_result=empty
  fi
  printf 'plan result=%s actions=%s manual=%s\n' "$plan_result" "$actions" "$manual"
}

print_plan_output_and_exit() {
  local forced_exit="$1"
  print_plan_lines

  if [[ "$forced_exit" == early ]]; then
    exit 5
  fi
  case "$plan_result" in
    empty) exit 0 ;;
    ready) exit 3 ;;
    manual-required) exit 4 ;;
  esac
}

# Populates $plan_entries with one "action|resolves|target" string per
# warn/fail-severity finding, in the same fixed class_order and using the
# same severity gate / action-class mapping / secret-missing special case
# as print_plan_output_and_exit above (kept as a separate, independent
# implementation rather than refactored to share code, so a change here can
# never alter --plan's own tested output). Only used by --execute, which
# needs each finding's target (never printed by --plan itself) to know
# exactly which file/secret/service an action instance applies to.
compute_plan_entries() {
  local class entry fclass ftarget fseverity action held=0
  local volume_retained_without_credentials=0
  local document_volume_retained=0
  local recreate_planned=0
  local update_unfinished_found=0
  plan_entries=()
  plan_actions_count=0
  plan_manual_count=0
  plan_held=()
  retire_smtp_withheld=0

  for entry in "${findings[@]:-}"; do
    [[ -n "$entry" ]] || continue
    IFS='|' read -r fclass ftarget fseverity <<< "$entry"
    [[ "$fclass" == update-unfinished ]] && update_unfinished_found=1
    [[ "$fclass" == volume-retained-without-credentials ]] && volume_retained_without_credentials=1
    [[ "$fclass" == document-volume-retained-without-key ]] && document_volume_retained=1
    [[ "$fclass" == folder-moved && "$(resolve_folder_moved_action)" == recreate-services ]] && recreate_planned=1
  done

  for class in "${class_order[@]}"; do
    for entry in "${findings[@]:-}"; do
      [[ -n "$entry" ]] || continue
      IFS='|' read -r fclass ftarget fseverity <<< "$entry"
      [[ "$fclass" == "$class" ]] || continue
      [[ "$fseverity" == info ]] && continue
      # #1817 owner decision 1: retire-smtp-lines runs only in the safe batch
      # the person chooses; a run without --safe-only does not run it and
      # says so on stderr (#1848 O-F10).
      if [[ "$fclass" == smtp-lines-retirable && "$safe_only" != 1 ]]; then
        retire_smtp_withheld=1
        continue
      fi

      held=0
      if [[ "$fclass" == secret-missing ]]; then
        action="$(resolve_secret_missing_action "$ftarget")"
      elif [[ "$fclass" == services-not-running ]]; then
        action="$(resolve_services_not_running_action)"
      elif [[ "$fclass" == folder-moved ]]; then
        action="$(resolve_folder_moved_action)"
      else
        action="${action_for_class[$fclass]:-manual}"
      fi
      # #1988: nothing that changes the folder or the stack is planned while
      # an update is unfinished; the update carries it on or rolls it back.
      if [[ "$update_unfinished_found" == 1 ]] &&
        ! [[ "$update_unfinished_restore_ok" == 1 && "$fclass" == staging-evidence-present && "$action" == restore-transaction ]]; then
        ! held_by_update_only "$fclass" "$action" || held=1
        action=manual
      fi
      # #2021 B6, as print_plan_lines.
      [[ "$fclass" == update-unfinished && "$update_aside_offer" == 1 ]] && action=set-update-aside
      [[ ( "$action" == restart-services || "$action" == start-services ) && "$recreate_planned" == 1 ]] && continue

      plan_entries+=("$action|$fclass|$ftarget")
      [[ "$held" != 1 || "$action" != manual ]] || plan_held["$fclass|$ftarget"]=1
      if [[ "$action" == manual ]]; then
        plan_manual_count=$((plan_manual_count + 1))
      else
        plan_actions_count=$((plan_actions_count + 1))
      fi
    done
  done
}

is_safe_action() {
  local candidate="$1" known
  for known in "${safe_action_classes[@]}"; do
    [[ "$known" == "$candidate" ]] && return 0
  done
  return 1
}

is_dangerous_action() {
  local candidate="$1" known
  for known in "${dangerous_action_classes[@]}"; do
    [[ "$known" == "$candidate" ]] && return 0
  done
  return 1
}

# True only when this plan entry's action is dangerous-class AND
# `--dangerous` was requested — i.e. the safe-batch logic must defer it
# entirely to the dangerous batch rather than reporting it `skipped` itself.
# See "Confirmation model" above for the full rationale.
is_dangerous_deferred() {
  [[ "$dangerous" == 1 ]] && is_dangerous_action "$1"
}

# The confirmation preview for the SAFE batch only: the same `plan ...`
# line grammar --plan itself prints, derived from the already-computed
# $plan_entries, filtered to the entries confirm_safe_batch is actually
# about to run. O2-F1 (#1151): this used to print every entry in
# $plan_entries — manual and dangerous lines included — even though
# confirm_safe_batch's own prompt says "N safe action(s) proposed above",
# so an operator confirming "the safe batch" was shown things that batch
# will not run. Mirrors print_entries_preview's own already-correct
# filtering for the dangerous batch, which never shows the safe batch's
# entries either. Enum-only, printed to stdout ahead of the confirmation
# exchange.
print_plan_preview() {
  local entry action fclass ftarget
  for entry in "${plan_entries[@]:-}"; do
    [[ -n "$entry" ]] || continue
    IFS='|' read -r action fclass ftarget <<< "$entry"
    is_safe_action "$action" || continue
    printf 'plan action=%s resolves=%s mutation=%s backup=%s target=%s rollback=%s expect=%s\n' \
      "$action" "$fclass" "${mutation_for_action[$action]}" "${backup_for_action[$action]}" \
      "$ftarget" "${rollback_for_action[$action]}" "${expected_for_action[$action]}"
    [[ "$action" == recreate-services ]] && print_recreate_notice
    [[ "$action" == restore-secret-placeholder ]] && print_placeholder_notice
    [[ "$action" == retire-smtp-lines ]] && print_retire_smtp_notice
  done
}

# Same line grammar as print_plan_preview above, but over an explicit list
# of "action|resolves|target" entries rather than the whole of
# $plan_entries — used by the dangerous batch to preview only its own
# (deferred) entries, never the safe batch's.
print_entries_preview() {
  local entry action fclass ftarget
  for entry in "$@"; do
    IFS='|' read -r action fclass ftarget <<< "$entry"
    printf 'plan action=%s resolves=%s mutation=%s backup=%s target=%s rollback=%s expect=%s\n' \
      "$action" "$fclass" "${mutation_for_action[$action]}" "${backup_for_action[$action]}" \
      "$ftarget" "${rollback_for_action[$action]}" "${expected_for_action[$action]}"
  done
}

ensure_recovery_dir() {
  [[ -n "$recovery_dir" ]] && return 0
  # On failure a name is left only for a folder still there (#1872 V10),
  # which cleanup_recovery_dir removes.
  owner_private_dir recovery_dir ./.orbit-repair-recovery.
}

# owner_private_dir <variable> <prefix>: a new mode-700 folder named
# <prefix> and six unpredictable characters (owner_temp_suffix, as for
# root-chosen temporary names, #1873 X1; never the guessable pid and
# $RANDOM), made by the deployment folder's owner
# (as_folder_owner; #1857 S4, #1872 V2/V3), its name left in <variable>.
# The name is assigned BEFORE the folder exists, never after. The old
# shape — recovery_dir="$(mktemp -d ...)" — had a window #655 caught on CI:
# a fatal signal landing while the command substitution is in flight kills
# this shell after mktemp has created the directory but before the
# assignment completes, so the EXIT trap finds the name empty and the
# mode-700 copy of live secrets is orphaned. With the name assigned first,
# every interruption point leaves the trap knowing exactly what to remove:
# before mkdir there is nothing to remove and `rm -rf` of a missing path is
# a no-op; from mkdir onwards the directory is removable by name. mkdir
# itself refuses an existing path (symlinks included), so a predictable
# name cannot be redirected the way a reused one could; a collision just
# burns one attempt, and any other failure (nothing at the name) stops.
# As root the owner step's own "Orbit repair:" line (a time-out, what the
# child said) is shown; otherwise mkdir's words are not, as before.
# #1872 V10: an owner step that timed out may still have made the folder,
# so it is never retried under a new name: the folder is removed as the
# owner, and if it is still there its name is kept in <variable> (the
# caller's cleanup removes or names it). Returns 1 either way.
owner_private_dir() {
  local attempt suffix
  for attempt in 1 2 3; do
    suffix="$(owner_temp_suffix)" || break
    printf -v "$1" '%s%s' "$2" "$suffix"
    if [[ "$(id -u)" == 0 ]]; then
      as_folder_owner mkdir -m 700 -- "${!1}" && return 0
      if [[ "$owner_step_problem" == "timed out" ]]; then
        [[ ! -e "${!1}" && ! -L "${!1}" ]] || as_folder_owner rm -rf -- "${!1}" || true
        [[ -e "${!1}" || -L "${!1}" ]] || printf -v "$1" '%s' ""
        return 1
      fi
    else
      mkdir -m 700 -- "${!1}" 2>/dev/null && return 0
    fi
    [[ -e "${!1}" || -L "${!1}" ]] || break
  done
  printf -v "$1" '%s' ""
  return 1
}

# #1857 S4: the .env-orbit configuration-rollback restore's own recovery
# folder, made (and removed by cleanup_recovery_dir) the same way, as the
# deployment folder's owner. Separate from restore-transaction's, so neither
# action ever writes in the other's.
owner_recovery_dir=""
ensure_owner_recovery_dir() {
  [[ -n "$owner_recovery_dir" ]] && return 0
  owner_private_dir owner_recovery_dir ./.orbit-repair-recovery.
}

# #1915 O-S1: a recovery folder that is still there after the removal is
# named, so the operator can delete it (it may hold a copy of secrets).
remove_recovery_folder() {
  as_folder_owner rm -rf -- "$1" || true
  if [[ -e "$1" || -L "$1" ]]; then
    printf 'Orbit repair: the recovery folder %s could not be removed; it may hold copies of the deployment'"'"'s secrets, so delete it yourself.\n' "$(clean_name "$1")" >&2
  fi
}

cleanup_recovery_dir() {
  if [[ -n "${owner_recovery_dir:-}" ]]; then
    remove_recovery_folder "$owner_recovery_dir"
    owner_recovery_dir=""
  fi
  [[ -n "$recovery_dir" ]] || return 0
  remove_recovery_folder "$recovery_dir"
  recovery_dir=""
}

# Removes a target path regardless of type, mirroring install.sh's own
# remove_target_path; as the deployment folder's owner (#1872 V2).
remove_repair_path() {
  local path="$1"
  if [[ -L "$path" || -f "$path" ]]; then
    as_folder_owner rm -f -- "$path"
  elif [[ -d "$path" ]]; then
    as_folder_owner rm -rf -- "$path"
  elif [[ -e "$path" ]]; then
    as_folder_owner rm -f -- "$path"
  fi
}

# --- Step 0: directory recognition -----------------------------------------
#
# Loosely-typed on purpose: unlike install.sh's binary validate_target, this
# looks for ANY fingerprint that this directory is (or was) an Orbit
# installation, so a broken/partial deployment can still be diagnosed in
# detail rather than being refused outright.
#
# Runs the full read-only diagnosis (Steps 0-12), resetting every
# accumulator it owns first so it is safe to call more than once in the
# same process — --execute calls this twice (before and after mutation).
run_diagnosis() {
  diagnosis_early=0
  findings=()
  checked=0
  secret_status=()
  folder_old_path=""
  folder_elsewhere_path=""
  folder_check_undecided=0
  restarting_services=""

  has_signal=0
  [[ -e "$environment_file" || -L "$environment_file" ]] && has_signal=1
  [[ -e "$compose_file" || -L "$compose_file" ]] && has_signal=1
  [[ -e "$secrets_directory" || -L "$secrets_directory" ]] && has_signal=1
  shopt -s nullglob dotglob
  staging_entries=(.orbit-install-staging.*)
  shopt -u nullglob dotglob
  [[ ${#staging_entries[@]} -gt 0 ]] && has_signal=1

  checked=$((checked + 1))
  if [[ "$has_signal" == 0 ]]; then
    add_finding not-orbit-directory directory fail
    diagnosis_early=1
    return 0
  fi

  # --- An unfinished restore (#1804) -----------------------------------------
  #
  # Not a counted step: it reads one path, never Docker, and it gates the
  # start/recreate actions rather than describing the deployment's files.
  restore_journal_present && add_finding restore-unfinished restore warn

  # --- An unfinished update (#1988) ------------------------------------------
  #
  # Not a counted step either: it reads the update records, the staging
  # folder and /proc, never Docker. The same reading as install.sh's.
  check_update_unfinished

  # --- Step 1: managed files (.env-orbit, docker-compose.yml) ----------------

  managed_file_result=""
  check_managed_file "$environment_file" environment-file 600
  env_status="$managed_file_result"
  check_managed_file "$compose_file" compose-file
  compose_status="$managed_file_result"

  # --- Step 2: secrets directory ----------------------------------------------

  checked=$((checked + 1))
  secrets_status=ok
  if ! is_real_non_symlink_directory "$secrets_directory"; then
    secrets_status=invalid
  elif ! has_mode "$secrets_directory" 700; then
    secrets_status=invalid
  fi
  [[ "$secrets_status" == ok ]] || add_finding secrets-directory-invalid secrets-directory fail

  # --- Step 3: individual managed secret files --------------------------------

  for name in "${secret_names[@]}"; do
    if [[ "$secrets_status" != ok ]]; then
      secret_status["$name"]=unknown
      continue
    fi
    checked=$((checked + 1))
    path="$secrets_directory/$name"
    if [[ -L "$path" ]]; then
      add_finding secret-permissions "$name" fail
      secret_status["$name"]=bad
    elif [[ ! -e "$path" ]]; then
      # #2015: with single sign-on off the absent file is the empty
      # placeholder Docker needs, not a lost secret.
      if placeholder_ok "$name"; then
        add_finding secret-placeholder-missing "$name" warn
      else
        add_finding secret-missing "$name" warn
      fi
      secret_status["$name"]=missing
    elif [[ ! -f "$path" ]]; then
      add_finding secret-permissions "$name" fail
      secret_status["$name"]=bad
    elif [[ ! -s "$path" ]]; then
      # #2015: the empty placeholder itself is healthy; anywhere else an
      # empty file is a missing secret.
      placeholder_ok "$name" || add_finding secret-missing "$name" warn
      secret_status["$name"]=missing
    elif ! has_mode "$path" 600; then
      add_finding secret-permissions "$name" fail
      secret_status["$name"]=bad
    else
      secret_status["$name"]=ok
    fi
  done

  # --- Step 4: leftover installer staging evidence (issue #291 comment) ------

  checked=$((checked + 1))
  shopt -s nullglob dotglob
  staging_entries=(.orbit-install-staging.*)
  shopt -u nullglob dotglob
  [[ ${#staging_entries[@]} -gt 0 ]] && add_finding staging-evidence-present staging warn

  # --- Docker availability gate (used by Step 5 and Steps 8 onward) ----------
  #
  # One cheap, allowed, read-only probe (`docker ps -a`) decides whether every
  # docker-backed check can run at all. Any failure — missing binary,
  # missing `timeout`, unreachable daemon — is treated identically as
  # docker-unavailable for every affected check; this script cannot and does
  # not distinguish the cause.
  docker_available=0
  if command -v docker >/dev/null 2>&1 && command -v timeout >/dev/null 2>&1 &&
    timeout "$docker_probe_timeout" docker ps -a >/dev/null 2>&1; then
    docker_available=1
  fi

  # --- Step 4b: docker-compose.yml against the pinned image (#1484) ----------
  #
  # Missing: when the pinned image can supply it, the finding becomes
  # compose-file-restorable (a safe restore) instead of managed-file-missing
  # (a manual step). Present: compared with the image's copy; a difference is
  # an info finding with the differing lines, never an action. If the image
  # cannot be read (not pulled, no label, no file, Docker down) this adds
  # nothing and a missing file stays managed-file-missing. Not counted in
  # $checked: it refines the Step 1 check rather than being one of its own.
  compose_drift_detail=""
  if [[ "$env_status" == ok && "$docker_available" == 1 ]]; then
    if [[ "$compose_status" == missing && ! -e "$compose_file" && ! -L "$compose_file" ]]; then
      if fetch_image_compose; then
        drop_compose_missing_finding
        add_finding compose-file-restorable compose-file fail
      fi
    elif [[ "$compose_status" == ok ]]; then
      # #1875 W3: the folder's file is compared through the bounded read
      # (a copy root owns); one that can't be read is not checked, and the
      # read says why on an "Orbit repair:" line.
      if fetch_image_compose && fetch_live_compose; then
        if ! cmp -s -- "$compose_compared" "$compose_image_tmp"; then
          describe_compose_drift
          add_finding compose-file-drift compose-file info
        fi
      fi
    fi
    discard_image_compose
  fi

  # --- Step 5: configuration syntax/schema/secret readiness (delegated) ------
  #
  # configure.sh --check is the single source of truth for configuration
  # readiness (src/lib/config-contract.ts keeps it in parity). This script
  # never re-implements that logic; it only classifies the outcome:
  #   - exit 0                          -> no finding, configuration is ready.
  #   - exit non-zero, nothing on stderr -> configuration-incomplete (required
  #     fields not yet ready; configure.sh's own `fail()` path always writes
  #     to stderr, so a silent non-zero exit means only the readiness report
  #     on stdout was involved).
  #   - exit non-zero with stderr output -> configuration-invalid (a
  #     structural problem such as an unreadable/unsafe .env-orbit or a
  #     missing .env-orbit.example template) — UNLESS a recoverable
  #     `.orbit-config.rollback` copy is present (see
  #     configuration_migration_rollback_recoverable above), in which case
  #     configuration-migration-interrupted (ADR-0014 decision 7) replaces
  #     it: exactly one configuration finding is ever recorded per run.
  #
  # configure.sh --check runs its engine inside the pinned image, so it needs
  # Docker, and pulls the image when it is missing. Without Docker, or with
  # the image absent locally, the check cannot answer: that is
  # docker-unavailable, not a broken configuration, and a read-only
  # diagnosis must never pull.
  configuration_finding=0
  if is_regular_non_symlink_file scripts/configure.sh && ! engine_image_present "$environment_file"; then
    add_finding docker-unavailable configuration info
  elif is_regular_non_symlink_file scripts/configure.sh; then
    checked=$((checked + 1))
    configure_check_stderr="$(mktemp "${TMPDIR:-/tmp}/orbit-repair-configure-check.XXXXXX")"
    configure_check_status=0
    bash scripts/configure.sh --check >/dev/null 2>"$configure_check_stderr" || configure_check_status=$?
    configure_check_had_stderr=0
    [[ -s "$configure_check_stderr" ]] && configure_check_had_stderr=1
    rm -f -- "$configure_check_stderr"
    if [[ "$configure_check_status" != 0 ]]; then
      configuration_finding=1
      if configuration_migration_rollback_recoverable; then
        add_finding configuration-migration-interrupted configuration fail
      elif [[ "$configure_check_had_stderr" == 1 ]]; then
        add_finding configuration-invalid configuration fail
      else
        add_finding configuration-incomplete configuration fail
      fi
    fi
  fi

  # --- Step 5b: deployment version present and well-formed (ADR-0016) -------
  #
  # ORBIT_CONFIG_APPLIED_VERSION is written by every install, so its absence
  # from a readable .env-orbit is not a gap to shrug at: it is the signature
  # of a hand-assembled file this script has no business mutating. Absent or
  # malformed refuses — fail closed. Any well-formed vX.Y.Z is accepted.
  # When .env-orbit itself is untrustworthy (missing, symlink, wrong mode)
  # this check is skipped rather than failed: those states are findings of
  # their own, fixing them is exactly what repair is for, and the version
  # re-evaluates on the next run once the file can be believed. The same
  # skip applies while a configuration finding is present this run: an
  # interrupted or invalid configuration means the live file's content is
  # not believable either — a half-written .env-orbit legitimately lacks
  # the version key, and refusing here would block the very restore
  # (ADR-0014 decision 7) that makes the file believable again.
  if [[ "$env_status" == ok && "$configuration_finding" == 0 ]]; then
    checked=$((checked + 1))
    applied_version="$(read_environment_value ORBIT_CONFIG_APPLIED_VERSION 2>/dev/null || true)"
    [[ "$applied_version" =~ ^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]] ||
      add_finding deployment-version-unsupported deployment fail
  fi

  # --- Step 5c: scanner choice and its Compose overlay agree (#1170) ---------
  #
  # DOCUMENT_SCAN_MODE=disabled is a choice, and healthy; the installer keeps
  # docker-compose.scanner-off.yml in COMPOSE_FILE in step with it. Repair
  # only reports a disagreement (it never writes, and never guesses which of
  # the two the operator meant): overlay listed but scanning required is a
  # fail (no scanner runs, so every upload is held); scanning disabled with no
  # overlay is info (the idle scanner still runs). Same believability gate as
  # Step 5b.
  if [[ "$env_status" == ok && "$configuration_finding" == 0 ]]; then
    checked=$((checked + 1))
    local scan_mode compose_files separator overlay_listed=0 entry
    local -a compose_entries=()
    scan_mode="$(read_environment_value DOCUMENT_SCAN_MODE 2>/dev/null || true)"
    compose_files="$(read_environment_value COMPOSE_FILE 2>/dev/null || true)"
    separator="$(read_environment_value COMPOSE_PATH_SEPARATOR 2>/dev/null || true)"
    IFS="${separator:-:}" read -r -a compose_entries <<< "$compose_files"
    for entry in "${compose_entries[@]}"; do
      [[ "$entry" == docker-compose.scanner-off.yml || "$entry" == ./docker-compose.scanner-off.yml ]] && overlay_listed=1
    done
    if [[ "$overlay_listed" == 1 && "$scan_mode" != disabled ]]; then
      add_finding scanner-configuration-mismatch configuration fail
    elif [[ "$overlay_listed" == 0 && "$scan_mode" == disabled ]]; then
      add_finding scanner-configuration-mismatch configuration info
    fi
  fi

  # --- Step 6: Compose project name derivation (read-only) -------------------
  #
  # Mirrors install.sh's derive_compose_project_name precedence, with
  # docker-compose.yml's own `name:` (#921) inserted ahead of the directory-
  # basename guess -- see read_compose_project_name above. Never fails the
  # run: an unresolvable project name just means the docker-backed checks
  # below are skipped rather than reported as findings.
  project=""
  if [[ "$env_status" == ok ]]; then
    candidate="$(read_environment_value COMPOSE_PROJECT_NAME 2>/dev/null || true)"
    [[ "$candidate" =~ ^[a-z0-9][a-z0-9_-]*$ ]] && project="$candidate"
  fi
  if [[ -z "$project" && -n "${COMPOSE_PROJECT_NAME:-}" ]]; then
    [[ "$COMPOSE_PROJECT_NAME" =~ ^[a-z0-9][a-z0-9_-]*$ ]] && project="$COMPOSE_PROJECT_NAME"
  fi
  if [[ -z "$project" ]]; then
    candidate="$(read_compose_project_name "$compose_file" 2>/dev/null || true)"
    [[ "$candidate" =~ ^[a-z0-9][a-z0-9_-]*$ ]] && project="$candidate"
  fi
  if [[ -z "$project" ]]; then
    candidate="$(basename -- "$(pwd -P)" 2>/dev/null || true)"
    candidate="$(printf '%s' "$candidate" | tr '[:upper:]' '[:lower:]' | tr -c 'a-z0-9_-' '-' 2>/dev/null || true)"
    while [[ "$candidate" == [-_]* ]]; do candidate="${candidate:1}"; done
    [[ -n "$candidate" && "$candidate" =~ ^[a-z0-9][a-z0-9_-]*$ ]] && project="$candidate"
  fi

  # --- Step 7: docker-backed check eligibility --------------------------------
  #
  # docker_available itself is probed ahead of Step 5, which needs it too.
  compose_check_eligible=0
  [[ "$env_status" == ok && "$compose_status" == ok && -n "$project" ]] && compose_check_eligible=1
  resource_check_eligible=0
  [[ -n "$project" ]] && resource_check_eligible=1

  # --- Step 8: Compose interpolation ------------------------------------------

  if [[ "$compose_check_eligible" == 1 ]]; then
    if [[ "$docker_available" == 1 ]]; then
      checked=$((checked + 1))
      if ! timeout "$docker_probe_timeout" docker compose --project-name "$project" \
        --env-file "$environment_file" config --quiet >/dev/null 2>&1; then
        add_finding compose-interpolation-failed compose fail
      fi
    else
      add_finding docker-unavailable compose info
    fi
  fi

  # --- Step 9: retained database volume vs. credentials ----------------------

  if [[ "$resource_check_eligible" == 1 ]]; then
    if [[ "$docker_available" == 1 ]]; then
      checked=$((checked + 1))
      volume_list="$(timeout "$docker_probe_timeout" docker volume ls \
        --filter "name=$database_volume_key" --format '{{.Name}}' 2>/dev/null || true)"
      our_volume="${project}_${database_volume_key}"
      found_ours=0
      found_other=0
      while IFS= read -r volume || [[ -n "$volume" ]]; do
        [[ -z "$volume" ]] && continue
        [[ "$volume" =~ ^[A-Za-z0-9][A-Za-z0-9_.-]*$ && "$volume" =~ (^|_)orbit-db-data$ ]] || continue
        if [[ "$volume" == "$our_volume" ]]; then
          found_ours=1
        else
          found_other=1
        fi
      done <<< "$volume_list"
      [[ "$found_other" == 1 ]] && add_finding unrelated-resource-present database-volume info
      if [[ "$found_ours" == 1 ]]; then
        if [[ "$secrets_status" != ok || "${secret_status[postgres-password]:-missing}" == missing ]]; then
          add_finding volume-retained-without-credentials database-volume fail
        fi
      fi
    else
      add_finding docker-unavailable database-volume info
    fi
  fi

  # --- Step 9b: retained document volume vs. document-kek (ADR-0014 decision
  # 5's second retention guard) ------------------------------------------------
  #
  # Identical shape to Step 9 immediately above, against
  # $document_volume_key/document-kek instead of
  # $database_volume_key/postgres-password: a volume-name match plus the
  # local absence of the document-kek secret file. Never opens a database
  # connection, never execs into a container, never reads a document or a
  # secret's contents — this is exactly as read-only as Step 9, and exists
  # so a `document-kek` regeneration can never be planned while a document
  # volume encrypted under the OLD (possibly now-unrecoverable) key is still
  # retained — see resolve_secret_missing_action.

  if [[ "$resource_check_eligible" == 1 ]]; then
    if [[ "$docker_available" == 1 ]]; then
      checked=$((checked + 1))
      if volume_list="$(timeout "$docker_probe_timeout" docker volume ls \
        --filter "name=$document_volume_key" --format '{{.Name}}' 2>/dev/null)"; then
        our_volume="${project}_${document_volume_key}"
        found_ours=0
        found_other=0
        while IFS= read -r volume || [[ -n "$volume" ]]; do
          [[ -z "$volume" ]] && continue
          [[ "$volume" =~ ^[A-Za-z0-9][A-Za-z0-9_.-]*$ && "$volume" =~ (^|_)orbit-documents-data$ ]] || continue
          if [[ "$volume" == "$our_volume" ]]; then
            found_ours=1
          else
            found_other=1
          fi
        done <<< "$volume_list"
        [[ "$found_other" == 1 ]] && add_finding unrelated-resource-present document-volume info
        if [[ "$found_ours" == 1 ]]; then
          if [[ "$secrets_status" != ok || "${secret_status[document-kek]:-missing}" == missing ]]; then
            add_finding document-volume-retained-without-key document-volume fail
          fi
        fi
      else
        # SS1-S4: the initial docker_available probe passed, but THIS probe
        # failed (daemon hiccup, timeout, ...) — unlike an empty result, a
        # failed command proves nothing about retention either way. Treating
        # that as "no volume found" would let a document-kek regeneration be
        # planned on an unproven "safe" read, silently destroying any
        # documents actually retained under the old key. Only a positively
        # proven safe state may ever let that regeneration proceed, so a
        # failed probe is treated exactly like a retained volume: the honest
        # outcome is manual, never a guess.
        if [[ "$secrets_status" != ok || "${secret_status[document-kek]:-missing}" == missing ]]; then
          add_finding document-volume-retained-without-key document-volume fail
        fi
      fi
    else
      add_finding docker-unavailable document-volume info
    fi
  fi

  # --- Step 10: container project-label ownership -----------------------------

  if [[ "$resource_check_eligible" == 1 ]]; then
    if [[ "$docker_available" == 1 ]]; then
      checked=$((checked + 1))
      container_list="$(timeout "$docker_probe_timeout" docker ps -a \
        --filter "label=com.docker.compose.project=$project" \
        --format '{{.ID}}|{{.Label "com.docker.compose.service"}}' 2>/dev/null || true)"
      foreign=0
      while IFS='|' read -r container_id service extra || [[ -n "$container_id" || -n "$service" || -n "$extra" ]]; do
        [[ -z "$container_id" && -z "$service" && -z "$extra" ]] && continue
        [[ -n "$extra" ]] && { foreign=1; continue; }
        [[ "$container_id" =~ ^[0-9a-f]{12,64}$ ]] || { foreign=1; continue; }
        known=0
        for known_service in "${known_orbit_services[@]}"; do
          [[ "$service" == "$known_service" ]] && { known=1; break; }
        done
        [[ "$known" == 1 ]] || foreign=1
      done <<< "$container_list"
      [[ "$foreign" == 1 ]] && add_finding container-foreign-owner container fail
    else
      add_finding docker-unavailable container info
    fi
  fi

  # --- Step 11: database reachability and credential match --------------------
  #
  # See the "READ-ONLY BY CONSTRUCTION" / "Database credential handling" notes
  # at the top of this file: only `pg_isready` and `psql -c 'SELECT 1'` are
  # ever exec'd, only inside this deployment's own orbit-db container (proved
  # by the same Compose project/service label discipline as Step 10), and the
  # password is never placed in argv, output, or a finding.
  #
  # services-not-running (#1535) is read first, as part of this step: a
  # required service whose container is absent or not running is that
  # finding, and the database probes below only run against a database
  # container that is running (database-unreachable is narrowed to "running,
  # but pg_isready did not succeed").
  if [[ "$resource_check_eligible" == 1 ]]; then
    if [[ "$docker_available" == 1 ]]; then
      checked=$((checked + 1))
      check_services_running
      check_database_reachability
    else
      add_finding docker-unavailable database info
    fi
  fi

  # --- Step 12: application container image identity and health --------------
  #
  # Compares this deployment's running orbit-app container against the
  # locally pinned ORBIT_IMAGE (stale-container) and reads Docker's own
  # computed health status (application-unhealthy, from the HEALTHCHECK baked
  # into the published image). Both reads are `docker inspect` only; neither
  # execs into the container nor touches the registry.
  if [[ "$resource_check_eligible" == 1 ]]; then
    if [[ "$docker_available" == 1 ]]; then
      checked=$((checked + 1))
      check_application_container
    else
      add_finding docker-unavailable application info
    fi
  fi

  # --- migration-failed SQL backstop (issue #528) ----------------------------
  #
  # Deliberately sequenced AFTER Step 12: the bounded app-log sentinel scan
  # inside check_application_container is the PRIMARY migration-failed
  # channel, and this backstop's one fixed-literal SELECT runs only when that
  # scan reported nothing — because the logs rotated the sentinel away, or
  # because the container is gone entirely (check_application_container
  # returns early with no scan at all in that case). Internally guarded to a
  # no-op unless Step 11's authenticated SELECT 1 probe already succeeded
  # ($migration_backstop_* empty otherwise), so it widens nothing on the
  # common path and never runs unauthenticated. Part of Step 11's database
  # check rather than a counted step of its own.
  check_migration_failed_backstop

  # --- Step 13: application container image IDENTITY (issue #528) -----------
  #
  # Distinct from Step 12's stale-container comparison, which only compares
  # the `Config.Image` reference string. This compares content-addressable
  # image IDs: the running container's actual `docker inspect .Image` against
  # `docker image inspect <pinned ORBIT_IMAGE>`'s `.Id` for the
  # already-digest-validated pinned reference — entirely local reads, no
  # registry call. Set by check_application_container above
  # ($app_identity_container_id / $app_identity_pinned_image); only
  # meaningful once that check has run, so this step is always sequenced
  # after it.
  if [[ "$resource_check_eligible" == 1 ]]; then
    if [[ "$docker_available" == 1 ]]; then
      checked=$((checked + 1))
      check_image_identity
    else
      add_finding docker-unavailable image info
    fi
  fi

  # --- Step 14: containers created from another folder (#1576) ---------------
  #
  # Counted only when the labels could be read and trusted; a malformed label
  # leaves the check undecided (skipped), never a finding.
  if [[ "$resource_check_eligible" == 1 && "$docker_available" == 1 ]]; then
    if scan_working_dir_labels; then
      checked=$((checked + 1))
      if [[ -n "$folder_elsewhere_path" ]]; then
        add_finding folder-elsewhere deployment fail
      elif [[ -n "$folder_old_path" ]]; then
        add_finding folder-moved deployment fail
      fi
    else
      folder_check_undecided=1
    fi
  fi

  # --- Step 12, continued: SMTP lines Orbit no longer needs (#1817) ----------
  #
  # Asked only when something is left to retire and orbit-app is running: one
  # bounded `compose exec -T orbit-app node /opt/orbit/cli/orbit.js
  # mail-sending-status`, a read of the database's done-marker. Warn severity
  # (#1817 owner decision 7a): the deployment needs attention until
  # retire-smtp-lines finishes the move. Part of Step 12's application
  # container check rather than a counted step of its own, like the
  # migration-failed backstop, so total_checks and the checked/skipped sum do
  # not depend on whether anything was left to retire.
  if [[ "$compose_check_eligible" == 1 && "$docker_available" == 1 &&
        "${service_running[orbit-app]:-}" == running ]] && smtp_retirement_due; then
    if mail_sending_gate_holds; then
      add_finding smtp-lines-retirable env-file warn
    fi
  fi
}

# Sets the global $managed_file_result rather than returning via command
# substitution, which would run the finding/checked mutations in a subshell
# and silently discard them.
check_managed_file() {
  local path="$1" target="$2" require_mode="${3:-}"
  checked=$((checked + 1))
  if [[ -L "$path" ]]; then
    add_finding managed-file-symlink "$target" fail
    managed_file_result=symlink
    return 0
  fi
  if [[ ! -e "$path" || ! -f "$path" ]]; then
    add_finding managed-file-missing "$target" fail
    managed_file_result=missing
    return 0
  fi
  if [[ -n "$require_mode" ]] && ! has_mode "$path" "$require_mode"; then
    add_finding managed-file-permissions "$target" fail
    managed_file_result=permissions
    return 0
  fi
  managed_file_result=ok
}

# Required services (#1535): every Orbit deployment runs these two, whatever
# its profile; the optional ones (scanner, Tika, Ollama) are not judged here.
readonly -a required_services=(orbit-db orbit-app)

# Sets $service_running[<service>] to running | restarting | not-running |
# unknown for each required service, and adds one services-not-running finding
# when any is not-running and one service-restarting finding when any is
# restarting (#1804: Docker's `running` status leaves out a container that
# keeps restarting, so a second probe, status=restarting, tells the two apart;
# if that probe fails the service is unknown). Read-only: `docker ps` with this deployment's own Compose
# project and service labels (the Step 10 ownership proof), filtered to
# running containers. A probe that fails, or more than one running container
# for a service, proves nothing either way: unknown, never a finding.
declare -A service_running=()
check_services_running() {
  local service ids status any_down=0 any_restarting=0
  service_running=()
  restarting_services=""
  for service in "${required_services[@]}"; do
    status=0
    ids="$(timeout "$docker_probe_timeout" docker ps \
      --filter "label=com.docker.compose.project=$project" \
      --filter "label=com.docker.compose.service=$service" \
      --filter "status=running" \
      --format '{{.ID}}' 2>/dev/null)" || status=$?
    if [[ "$status" != 0 ]]; then
      service_running[$service]=unknown
    elif [[ -z "$ids" ]]; then
      # #1804 point 2: Docker's `running` status leaves out a container that
      # keeps restarting; that one is service-restarting, not
      # services-not-running, and a start would change nothing.
      status=0
      service_is_restarting "$service" || status=$?
      if [[ "$status" == 0 ]]; then
        service_running[$service]=restarting
        restarting_services="${restarting_services:+$restarting_services, }$service"
        any_restarting=1
      elif [[ "$status" == 1 ]]; then
        service_running[$service]=not-running
        any_down=1
      else
        service_running[$service]=unknown
      fi
    elif [[ "$ids" != *$'\n'* && "$ids" =~ ^[0-9a-f]{12,64}$ ]]; then
      service_running[$service]=running
    else
      service_running[$service]=unknown
    fi
  done
  [[ "$any_restarting" == 1 ]] && add_finding service-restarting container fail
  if [[ "$any_down" == 1 ]]; then
    add_finding services-not-running container fail
    # #1804 point 5: no database container at all and no database volume
    # means a start would make a new, empty database.
    if [[ "${service_running[$db_service_host]}" == not-running ]] && database_data_missing_now; then
      add_finding database-volume-missing database fail
    fi
  fi
  return 0
}

# Returns 0 when this deployment's container for service $1 is restarting, 1
# when it is not, and 2 when the probe failed or its output was not container
# ids (#1804 review 2: the service is then unknown). Read-only `docker ps`,
# same labels as above.
service_is_restarting() {
  local ids="" id
  ids="$(timeout "$docker_probe_timeout" docker ps \
    --filter "label=com.docker.compose.project=$project" \
    --filter "label=com.docker.compose.service=$1" \
    --filter "status=restarting" \
    --format '{{.ID}}' 2>/dev/null)" || return 2
  [[ -n "$ids" ]] || return 1
  # One or more valid container ids (#1804 review 3); anything else proves
  # nothing either way.
  while IFS= read -r id || [[ -n "$id" ]]; do
    [[ "$id" =~ ^[0-9a-f]{12,64}$ ]] || return 2
  done <<< "$ids"
  return 0
}

# True when this deployment has no database container (not merely a stopped
# one) and its database volume does not exist (#1804 point 5). Read at
# diagnosis and again by do_start_services. A probe that fails proves nothing
# either way: the container probe failing is "not missing" (the container
# may exist), the volume probe failing is "missing" (fail closed: never start
# a database whose data repair could not find), and sets
# $database_volume_list_failed so the guidance says which (#1804 review 4).
database_volume_list_failed=0
database_data_missing_now() {
  local db_ids="" volumes="" volume
  database_volume_list_failed=0
  db_ids="$(timeout "$docker_probe_timeout" docker ps -a \
    --filter "label=com.docker.compose.project=$project" \
    --filter "label=com.docker.compose.service=$db_service_host" \
    --format '{{.ID}}' 2>/dev/null)" || return 1
  [[ -z "$db_ids" ]] || return 1
  volumes="$(timeout "$docker_probe_timeout" docker volume ls \
    --filter "name=$database_volume_key" --format '{{.Name}}' 2>/dev/null)" || {
    database_volume_list_failed=1
    return 0
  }
  while IFS= read -r volume || [[ -n "$volume" ]]; do
    [[ "$volume" == "${project}_${database_volume_key}" ]] && return 1
  done <<< "$volumes"
  return 0
}

# True when the backups folder cannot be searched, so neither the journal nor
# the lock can be seen (#1804 review 1): it exists but is not a searchable
# folder, or it does not exist and the nearest existing folder above it cannot
# be searched (that hides it, EACCES rather than ENOENT).
backup_directory_unsearchable() {
  local ancestor
  if [[ -e "$backup_directory" || -L "$backup_directory" ]]; then
    [[ -d "$backup_directory" && -x "$backup_directory" ]] && return 1
    return 0
  fi
  ancestor="$backup_directory"
  while [[ "$ancestor" == */ && "$ancestor" != / ]]; do ancestor="${ancestor%/}"; done
  ancestor="${ancestor%/*}"
  while [[ -n "$ancestor" && ! -e "$ancestor" ]]; do ancestor="${ancestor%/*}"; done
  [[ -n "$ancestor" ]] || ancestor=/
  [[ -d "$ancestor" && -x "$ancestor" ]] && return 1
  return 0
}

# read_small_file <file> <max>: at most <max> bytes of the regular file <file> into
# small_file_text, reading no more than <max>+1; false when it is longer, holds a NUL,
# or cannot be read (#2014 review: the engine tests differently; guarantee 74).
read_small_file() {
  local LC_ALL=C chunk="" nul=0
  small_file_text=""
  while IFS= read -r -d '' chunk; do
    nul=1
    small_file_text+="$chunk"
  done < <(head -c "$(($2 + 1))" -- "$1" 2>/dev/null)
  small_file_text+="$chunk"
  ((nul == 0 && ${#small_file_text} <= $2)) && [[ -f "$1" && -r "$1" ]]
}

# #2014: true only when the restore journal at $1 is shown to be another
# install's: a regular file (not a link) repair can read, with exactly one
# well-formed install_id= line, whose id differs from this folder's
# .orbit-install-id or this folder has none, and nothing at this folder's
# .orbit-restore-pending. Anything short of that is false (fail closed). Only
# the install_id line is used, never through a link (ADR-0014, narrowed).
restore_journal_is_another_installs() {
  local journal="$1" line theirs="" count=0 id_file="$repo_dir/.orbit-install-id" LC_ALL=C
  [[ ! -e "$restore_marker_path" && ! -L "$restore_marker_path" ]] || return 1
  [[ -f "$journal" && ! -L "$journal" && -r "$journal" ]] || return 1
  # Over 65536 bytes, or a NUL anywhere, and it is not shown to be anyone's.
  read_small_file "$journal" 65536 || return 1
  while IFS= read -r line || [[ -n "$line" ]]; do
    [[ "$line" == install_id=* ]] || continue
    count=$((count + 1))
    theirs="${line#install_id=}"
  done <<<"${small_file_text%$'\n'}"
  ((count == 1)) && [[ "$theirs" =~ ^[0123456789abcdef]{32}$ ]] || return 1
  [[ -e "$id_file" || -L "$id_file" ]] || return 0
  [[ -f "$id_file" && ! -L "$id_file" && -r "$id_file" ]] || return 1
  read_small_file "$id_file" 4096 || return 1
  # Exactly 32 lowercase hex and a newline; anything else cannot be compared.
  [[ ${#small_file_text} == 33 && "${small_file_text:32}" == $'\n' && "${small_file_text:0:32}" =~ ^[0123456789abcdef]{32}$ ]] || return 1
  [[ "${small_file_text:0:32}" != "$theirs" ]]
}

# #1804 point 1: true when the restore journal is present: anything at its
# path, a symlink too (dangling or not), or a journal folder that exists but
# cannot be searched, or a backups folder that cannot be searched (fail
# closed). Never follows or removes it. #2014: a journal shown to be another
# install's does not count (restore_journal_is_another_installs).
restore_journal_present() {
  # #1823 O-S1: the marker restore.sh writes before it stops Orbit. Anything
  # there counts, whatever it is and wherever ORBIT_BACKUP_DIR points.
  [[ -e "$restore_marker_path" || -L "$restore_marker_path" ]] && return 0
  backup_directory_unsearchable && return 0
  if [[ -e "$restore_journal_path" || -L "$restore_journal_path" ]]; then
    restore_journal_is_another_installs "$restore_journal_path" || return 0
  fi
  if [[ -e "$restore_journal_directory" || -L "$restore_journal_directory" ]]; then
    [[ -d "$restore_journal_directory" && -x "$restore_journal_directory" ]] || return 0
  fi
  return 1
}

# The journal path to name: the one the marker holds when it is a readable
# regular file with an absolute path on its first line, else the journal path
# repair derives from ORBIT_BACKUP_DIR.
restore_journal_named() {
  local named=""
  if [[ -f "$restore_marker_path" && ! -L "$restore_marker_path" && -r "$restore_marker_path" ]]; then
    IFS= read -r named <"$restore_marker_path" 2>/dev/null || true
    [[ "$named" == /* && "$named" != *[[:cntrl:]]* ]] || named=""
  fi
  printf '%s' "${named:-$restore_journal_path}"
}

# #1823 O-R2: acquire, act, release. With `keep`, a taken lock is kept on
# $held_lock_fd (no subshell, so the descriptor survives) until
# release_backup_restore_lock; the caller holds it across its compose call.
# The outcome is left in $lock_probe_state (empty when taken or not checked).
# With $lock_made_as_owner set to 1 (acquire_backup_restore_lock_as_owner:
# retire-smtp-lines, #1848 FIX-S1 addendum; start-services and
# recreate-services, #1857 S2), root makes a missing backups folder or lock file as the
# deployment folder's owner (as_folder_owner), never itself; root then only
# opens the lock (read-write only, #1873 X3, #1890).
held_lock_fd=""
lock_probe_state=""
lock_made_as_owner=0
# shellcheck disable=SC2016 # expanded by the child bash
readonly lock_make_script='umask 077 && mkdir -p -- "$1" && : >>"$2"'
# #1899 (note 64000): bash's `<>` creates a lock that vanished between the
# stat and the open. That file is kept (a lock file is never deleted: that
# would split later holders across two inodes) and made the owner's lock:
# when the descriptor is a regular empty file with one link that is still at
# <path>, it is made 0600 and, as root, chowned to the deployment folder's
# owner, as lock_make_script makes one. The caller still refuses. A failed
# chmod or chown, or a chown with no group (no user-database entry), leaves
# its words in $lock_own_problem for the refusal line.
lock_own_problem=""
own_created_lock() {
  local fd="$1" path="$2" got now owner
  lock_own_problem=""
  got="$(stat -L -c '%d:%i %F %h' -- "/dev/fd/$fd" 2>/dev/null)" || return 0
  now="$(stat -c '%d:%i' -- "$path" 2>/dev/null)" || return 0
  [[ "$got" == "$now regular empty file 1" ]] || return 0
  chmod 600 -- "/dev/fd/$fd" 2>/dev/null || lock_own_problem="; repair's open created that lock and could not make it mode 0600"
  [[ "$(id -u)" == 0 ]] || return 0
  [[ -n "$smtp_folder_uid" ]] || smtp_owner_init || true
  owner="${smtp_folder_uid:-}"
  [[ "$owner" != 0 ]] || return 0
  if [[ -z "$owner" ]] || ! chown -- "$owner${smtp_owner_gid:+:$smtp_owner_gid}" "/dev/fd/$fd" 2>/dev/null; then
    lock_own_problem="; repair's open created that lock as root and could not chown it to the deployment folder's owner ${smtp_owner_name:-uid ${owner:-unknown}}, so remove it or chown it to that user"
  elif [[ -z "$smtp_owner_gid" ]]; then
    # No user-database entry (getent passwd): the uid only, never the
    # folder's group (#1848 addendum 2 item 3), and said.
    lock_own_problem="; repair's open created that lock as root and gave it to uid $owner, but could not look up that user's group (getent passwd), so its group is still root's; chgrp it to that user's group"
  fi
}
# #1804 point 1, execution only: the backup/restore lock, held by backup.sh,
# restore.sh and a recovery-bundle export (their engine). Leaves `held`,
# `unreadable`, `unwritable`, `untestable <flock's words>` or nothing in
# $lock_probe_state (an
# acquire can also leave `uncreatable`: the backups folder or lock file
# could not be made). A lock that is anything but a regular, non-symlink,
# readable file is `unreadable` and never opened (review 5). A regular file
# is opened read-write only, never read-only, whoever runs repair (#1890):
# a read-write open of a FIFO swapped in meanwhile returns at once (POSIX),
# where a read-only one would wait for a writer. The descriptor must still
# be the file checked (#1873 X3), else it is `unreadable`; a lock that will
# not open read-write is `unwritable` (never reopened read-only). The open
# writes and truncates nothing; one that created the lock (removed after the
# check) makes it 0600 and, as root, the deployment folder's owner's, and
# changes nothing else (#1899, own_created_lock). A non-blocking lock has three
# outcomes (audit v0.3.9-b O-R1): taken (prints nothing); held by another
# process, which flock reports only as a silent exit 1 (`held`); or not
# takeable at all, e.g. a filesystem refusing an exclusive lock, which
# flock reports with a sysexits code and its words (`untestable`, never
# `held`). Without flock on PATH the lock is not checked (the journal still
# is).
probe_backup_restore_lock() {
  local fd="" status=0 words before opened
  lock_probe_state=""
  lock_own_problem=""
  command -v flock >/dev/null 2>&1 || return 0
  if [[ ! -e "$backup_restore_lock_path" && ! -L "$backup_restore_lock_path" ]]; then
    # A probe needs no file: nobody holds a lock that does not exist. An
    # acquire creates it, as backup.sh and the engine do (owner-only, never
    # truncated), or a backup started during the compose call would create
    # its own and run alongside (#1823 O-R2).
    [[ "${1:-}" == keep ]] || return 0
    if [[ "$lock_made_as_owner" == 1 && "$(id -u)" == 0 ]]; then
      as_folder_owner bash -c "$lock_make_script" make-lock "$backup_directory" "$backup_restore_lock_path" 2>/dev/null || status=1
    else
      ( umask 077 && mkdir -p "$backup_directory" && : >>"$backup_restore_lock_path" ) 2>/dev/null || status=1
    fi
    if [[ "$status" != 0 ]]; then
      # #1848 O-F5: the folder or its lock file can't be made; say so.
      lock_probe_state=uncreatable
      return 0
    fi
  fi
  if [[ -L "$backup_restore_lock_path" || ! -f "$backup_restore_lock_path" || ! -r "$backup_restore_lock_path" ]]; then
    lock_probe_state=unreadable
    return 0
  fi
  # #1873 X3, lstat-open-fstat-compare: the open must never block and never
  # take a swapped-in file. The lock is opened read-write only (#1890),
  # which on a FIFO swapped in after the checks above returns at once
  # instead of waiting for a writer; then the descriptor must be the very
  # regular file lstat saw (same device, inode and change time), so a link
  # or a FIFO swapped in is closed and refused as `unreadable`, with no wait.
  before="$(stat -c '%d:%i %F %.9Z' -- "$backup_restore_lock_path" 2>/dev/null)" || before=""
  case "${before#* }" in
    "regular file "* | "regular empty file "*) ;;
    *)
      lock_probe_state=unreadable
      return 0
      ;;
  esac
  # No read-only open or fallback, whoever runs repair: a refused
  # read-write open (a lock the user may only read, NFS root_squash, a mode
  # changed meanwhile) fails closed and is named as such (`unwritable`).
  { exec {fd}<>"$backup_restore_lock_path"; } 2>/dev/null || fd=""
  if [[ -z "$fd" ]]; then
    lock_probe_state=unwritable
    return 0
  fi
  opened="$(stat -L -c '%d:%i %F %.9Z' -- "/dev/fd/$fd" 2>/dev/null)" || opened=""
  if [[ "$opened" != "$before" ]]; then
    own_created_lock "$fd" "$backup_restore_lock_path"
    exec {fd}<&-
    lock_probe_state=unreadable
    return 0
  fi
  words="$(flock -n "$fd" 2>&1 >/dev/null)" || status=$?
  if [[ "$status" == 0 && "${1:-}" == keep ]]; then
    held_lock_fd="$fd"
    return 0
  fi
  exec {fd}<&-
  [[ "$status" == 0 ]] && return 0
  if [[ "$status" == 1 && -z "$words" ]]; then
    lock_probe_state=held
    return 0
  fi
  words="$(printf '%s' "$words" | lock_words_excerpt)"
  [[ -n "$words" ]] || words="exit status $status"
  lock_probe_state="untestable $words"
  return 0
}

release_backup_restore_lock() {
  [[ -z "$held_lock_fd" ]] || exec {held_lock_fd}<&-
  held_lock_fd=""
}

# The refusal words for a lock state that is not "taken" (shared by the guard
# and the acquire), or nothing.
lock_state_refusal() {
  local lock_state="$1"
  if [[ "$lock_state" == unreadable ]]; then
    printf "repair can't check whether a backup, restore or export is running: the lock at %s can't be read%s" \
      "$backup_restore_lock_path" "$lock_own_problem"
  elif [[ "$lock_state" == unwritable ]]; then
    # #1873 X3, #1890: the read-write open (the only one) was refused.
    printf "repair can't check whether a backup, restore or export is running: the lock at %s could not be opened for writing by the user running repair (repair opens it read-write so that the open can never wait); run repair as root or as the owner of the backups folder (the deployment folder's owner, who owns a lock repair makes as root), or make the lock file writable for the user running repair" \
      "$backup_restore_lock_path"
  elif [[ "$lock_state" == uncreatable ]]; then
    if [[ "$lock_made_as_owner" == 1 && "$(id -u)" == 0 && "${smtp_folder_uid:-0}" != 0 ]]; then
      # #1848 FIX-S1 addendum 2 item 4: as root the lock is made as the
      # folder's owner, so that user, not root, must be able to create it.
      local owner="${smtp_owner_name:-uid ${smtp_folder_uid}}" pointed=""
      [[ -z "${ORBIT_BACKUP_DIR:-}" ]] || pointed=" (ORBIT_BACKUP_DIR points at it)"
      if [[ "$owner_step_problem" == "timed out" ]]; then
        # #1858 T5: the owner's step that makes them ran out of time.
        printf "the step make-lock, which creates the backups folder %s and its lock file as the deployment folder's owner %s, timed out after %s s and was stopped; re-run repair" \
          "$backup_directory" "$owner" "$owner_step_timeout"
        return 0
      fi
      printf "the deployment folder's owner %s can't create the backups folder %s%s or write its lock file there: run as root, repair makes the lock as the deployment folder's owner %s, so that user must be able to create it; run backup.sh once, or make the folder writable by %s, then re-run repair" \
        "$owner" "$backup_directory" "$pointed" "$owner" "$owner"
    elif [[ -n "${ORBIT_BACKUP_DIR:-}" ]]; then
      printf "the user running repair can't create the backups folder %s or write its lock file there; ORBIT_BACKUP_DIR points at it, so mount or create that folder and make it writable for the user running repair, or point ORBIT_BACKUP_DIR at the backups folder backup.sh uses, then re-run repair" \
        "$backup_directory"
    else
      printf "the user running repair can't create the backups folder %s or write its lock file there; create that folder (the default ./backups) and make it writable for the user running repair, or set ORBIT_BACKUP_DIR to the backups folder backup.sh uses, then re-run repair" \
        "$backup_directory"
    fi
  elif [[ "$lock_state" == untestable* ]]; then
    # The Compose words are an argument so the source names no compose
    # start outside do_start_services, do_recreate_services or
    # do_retire_smtp_lines (repair.test.mjs).
    printf "repair can't check whether a backup, restore or export is running: the lock at %s can't be tested on that filesystem (flock said: %s); make sure no backup, restore or export is running, then start Orbit by hand with %s up -d from this folder, or keep the backups folder (ORBIT_BACKUP_DIR) on a filesystem that supports flock" \
      "$backup_restore_lock_path" "${lock_state#untestable }" 'docker compose'
  elif [[ "$lock_state" == held ]]; then
    printf 'a backup, restore or export is running right now; wait for it to end, then re-run repair'
  fi
}

# Takes the lock for the caller's compose call. Not in a subshell, or the
# descriptor would close with it: the refusal (or nothing) is left in
# $lock_refusal, and the lock stays on $held_lock_fd when there is none.
lock_refusal=""
acquire_backup_restore_lock() {
  probe_backup_restore_lock keep
  lock_refusal="$(lock_state_refusal "$lock_probe_state")"
}

# The same, with a missing backups folder or lock file made as the
# deployment folder's owner (#1848 FIX-S1 addendum, #1857 S2): the actions
# that take the lock run check_folder_owner first.
acquire_backup_restore_lock_as_owner() {
  lock_made_as_owner=1
  acquire_backup_restore_lock
  lock_made_as_owner=0
}

# flock's words as one bounded, control-free line for a refusal: escape
# sequences removed, line breaks and tabs made spaces, other control bytes
# dropped, runs of spaces squeezed, and at most 200 bytes kept.
lock_words_excerpt() {
  local esc=$'\033'
  LC_ALL=C sed -E "s|${esc}\\[[0-9;?]*[ -/]*[@-~]||g" |
    LC_ALL=C tr '\r\n\t' '   ' |
    LC_ALL=C tr -d '\000-\037\177' |
    LC_ALL=C tr -s ' ' |
    LC_ALL=C sed -E 's/^ +| +$//g' |
    { head -c 200; cat >/dev/null; }
}

# Prints why start-services / recreate-services must not run right now
# because of a restore, backup or export (#1804), or nothing.
restore_guard_refusal() {
  if backup_directory_unsearchable; then
    printf "repair can't check whether a backup, restore or export is running: %s can't be searched" \
      "$backup_directory"
  elif restore_journal_present; then
    printf 'a restore has not been finished (journal at %s); run bash scripts/restore.sh --finish and follow what it says (it says when Orbit may be started), or --recover to roll it back' \
      "$(restore_journal_named)"
  else
    # #1899: in this shell, so $lock_own_problem reaches the refusal.
    probe_backup_restore_lock
    lock_state_refusal "$lock_probe_state"
  fi
}

# --- an unfinished update (#1988) ---------------------------------------------
#
# The update's write-ahead record, read as install.sh reads it (rulings G
# and I, note 74625): orbit-install-backups/<stamp>/update-record, never a
# .stopped one. update-unfinished stands for a record in committed, started
# or rolling-back, or in backed-up with its files/ copy or a staging folder
# with the committed marker; a record whose process is still running too.
# Read only: the records, the staging folder and /proc.
update_unfinished_text=""
update_unfinished_gone="" update_unfinished_gone_record=""
update_unfinished_live_pid=""
update_unfinished_restore_ok=0
update_unfinished_raised=()
update_unfinished_unreadable=""
update_unfinished_journal=0

# repair_process_start <pid>: field 22 of /proc/<pid>/stat into
# repair_proc_start; 2 when no process has that pid, 1 when that cannot be
# told or read, 0 when read. The same test as install.sh's.
repair_proc_start=""
repair_process_start() {
  local stat="" rest
  local -a fields=()
  repair_proc_start=""
  [[ "$1" =~ ^[1-9][0-9]{0,9}$ && -r /proc/self/stat ]] || return 1
  [[ -e "/proc/$1" ]] || return 2
  if ! { IFS= read -r stat || [[ -n "$stat" ]]; } <"/proc/$1/stat" 2>/dev/null; then
    [[ -e "/proc/$1" ]] || return 2
    return 1
  fi
  rest="${stat##*) }"
  read -ra fields <<<"$rest"
  repair_proc_start="${fields[19]:-}"
  [[ "$repair_proc_start" =~ ^[0-9]+$ ]] || { repair_proc_start=""; return 1; }
  return 0
}

# staging_unfinished_copy <staging>: #1988 ruling Q's shape "the copy was
# not finished", as install.sh reads it (update_staging_unfinished): a real
# folder with no committed marker, holding nothing or only a real rollback
# folder, which holds nothing or only a real folder original.partial. No file
# Orbit uses was changed by the run that left it; nothing reads that folder.
staging_unfinished_copy() {
  local ok=0
  local -a entries=()
  [[ -d "$1" && ! -L "$1" && -r "$1" && -x "$1" ]] || return 1
  shopt -s nullglob dotglob
  entries=("$1"/*)
  if ((${#entries[@]} == 0)); then
    ok=1
  elif ((${#entries[@]} == 1)) && [[ "${entries[0]}" == "$1/rollback" ]] && is_real_non_symlink_directory "$1/rollback" &&
    [[ -r "$1/rollback" && -x "$1/rollback" ]]; then
    entries=("$1/rollback"/*)
    if ((${#entries[@]} == 0)); then
      ok=1
    elif ((${#entries[@]} == 1)) && [[ "${entries[0]}" == "$1/rollback/original.partial" ]] &&
      is_real_non_symlink_directory "$1/rollback/original.partial"; then
      ok=1
    fi
  fi
  shopt -u nullglob dotglob
  ((ok == 1))
}

# #2010: the completion sign the engine writes beside rollback/original once
# the copy is whole, before the first file is changed. staging_copy_signed
# <staging>: the verified copy: the sign a regular file, not a link, in a
# real rollback folder beside a real folder rollback/original, with no
# original.partial. Its contents are not read.
staging_copy_signed() {
  is_real_non_symlink_directory "$1/rollback" &&
    is_real_non_symlink_directory "$1/rollback/original" &&
    [[ ! -e "$1/rollback/original.partial" && ! -L "$1/rollback/original.partial" ]] &&
    is_regular_non_symlink_file "$1/rollback/original.whole"
}

# staging_copy_unverified <staging> (#2010): the old layout: a real folder
# with no committed marker, a real rollback folder holding a real folder
# original, no original.partial and no sign. No release before #2010 writes
# the sign, so such a copy may have been stopped part way and is never
# restored from.
staging_copy_unverified() {
  is_real_non_symlink_directory "$1" &&
    [[ ! -e "$1/committed" && ! -L "$1/committed" ]] &&
    is_real_non_symlink_directory "$1/rollback" &&
    is_real_non_symlink_directory "$1/rollback/original" &&
    [[ ! -e "$1/rollback/original.partial" && ! -L "$1/rollback/original.partial" ]] &&
    [[ ! -e "$1/rollback/original.whole" && ! -L "$1/rollback/original.whole" ]]
}

# check_update_unfinished: today's reading of the records (#1988), then the
# refusal markers the update leaves (#2021 B), which may replace its lines
# and offer set-update-aside.
check_update_unfinished() {
  update_unfinished_today
  update_aside_judge
  update_unfinished_signs
  if [[ -n "$update_unfinished_held" ]]; then
    # #2028 case 6: every other action is held, restore-transaction and
    # set-update-aside included.
    update_unfinished_restore_ok=0
    # An offer's line would invite the set aside: the hold's line replaces
    # it. A marked record's other lines (R2 to R5) hold too and are kept.
    [[ "$update_aside_offer" != 1 ]] || update_aside_lines=()
    update_aside_offer=0
    update_aside_staging=""
  fi
  [[ -n "$update_unfinished_text" || -n "$update_unfinished_live_pid" || -n "$update_unfinished_unreadable" ||
    ${#update_aside_lines[@]} -gt 0 || -n "$update_unfinished_held" ]] || return 0
  add_finding update-unfinished deployment fail
}

# --- a rollback sign stands (#2028 case 6) ------------------------------------
#
# A record is never set aside, and a guard never removed, while a rollback
# sign stands; the update refuses such a folder, and Repair holds it.

# update_staged_copies (#1990 D1): the staged-copy search looks only where
# staged copies are made. The installer's rollback stages a copy,
# <entry>.orbit-rollback.<digits>, beside each entry it puts back: every
# entry of a dated folder's files/ copy (orbit-install-backups/<stamp>/files/,
# every file below it and .orbit-secrets as one), all under
# restore_transaction_paths (the installer's update path list) when the
# update wrote them. So it looks beside each entry of that list and of every
# files/ copy, and inside each listed entry that is a real folder, at any
# depth; install.sh keeps the same search, sharing no code. A folder that is
# missing, or a link, holds no staged copy the rollback made. Prints each
# staged copy found, one per line; fails closed: status 1 when a folder it
# reads, a files/ copy, orbit-install-backups/ or a real dated folder in
# it included, cannot be read in full. Reads only.
update_staged_copies() {
  local path parent copy out=""
  local -a parents=() folders=()
  local -A listed=() seen=()
  for path in "${restore_transaction_paths[@]}"; do
    listed["$path"]=1
    [[ ! -d "${repo_dir}/${path}" || -L "${repo_dir}/${path}" ]] || folders+=("${repo_dir}/${path}")
  done
  # orbit-install-backups/ and each real dated folder in it must be listed
  # in full, or a files/ copy could be missed (#1990 L1); links are not
  # followed, and a missing orbit-install-backups/ holds no copy.
  copy="${repo_dir}/orbit-install-backups"
  if [[ -d "$copy" && ! -L "$copy" ]]; then
    find "$copy" -mindepth 1 -maxdepth 2 -printf '' 2>/dev/null || return 1
  fi
  for copy in "${repo_dir}"/orbit-install-backups/*/files; do
    [[ -d "$copy" && ! -L "$copy" ]] || continue
    out="$(find "$copy" -mindepth 1 \( -path "${copy}/.orbit-secrets" -prune -printf '%P\n' \) \
      -o \( ! -type d -printf '%P\n' \) 2>/dev/null)" || return 1
    while IFS= read -r path; do
      [[ -z "$path" ]] || listed["$path"]=1
    done <<<"$out"
  done
  for path in "${!listed[@]}"; do
    parent="$repo_dir"
    [[ "$path" != */* ]] || parent="${repo_dir}/${path%/*}"
    [[ -z "${seen[$parent]:-}" ]] || continue
    seen["$parent"]=1
    [[ -d "$parent" && ! -L "$parent" ]] || continue
    parents+=("$parent")
  done
  if ((${#parents[@]} > 0)); then
    out="$(find "${parents[@]}" -mindepth 1 -maxdepth 1 -name '*.orbit-rollback.[0-9]*' -print 2>/dev/null)" || return 1
    while IFS= read -r path; do
      [[ "${path#"$repo_dir"/}" =~ ^(.+)\.orbit-rollback\.[0-9]+$ && "$path" == "$repo_dir"/* ]] || continue
      [[ -z "${listed[${BASH_REMATCH[1]}]:-}" ]] || printf '%s\n' "$path"
    done <<<"$out"
  fi
  if ((${#folders[@]} > 0)); then
    out="$(find "${folders[@]}" -mindepth 1 -name '*.orbit-rollback.[0-9]*' -print 2>/dev/null)" || return 1
    while IFS= read -r path; do
      [[ ! "$path" =~ \.orbit-rollback\.[0-9]+$ ]] || printf '%s\n' "$path"
    done <<<"$out"
  fi
  return 0
}

# update_rollback_signs <dated folder> [unusable|rolled-back]: true when a
# rollback sign stands for the record in <dated folder>, read from the
# folder, never from the record's words (beyond the state its caller
# passes). Reads only. The list, in this order (install.sh keeps
# the same list in the same order in its update_rollback_signs; the two
# share no code):
# 1. anything at the guard's name, .orbit-install-staging.rollback, in any form;
# 2. a staged copy, <entry>.orbit-rollback.<digits>, of the update path
#    list (update_staged_copies; #1990 D1);
# 3. update-added/ or update-added.list in <dated folder>, except beside a
#    `rolled-back` record, where they are a finished rollback's leftovers
#    (one stopped between its `rolled-back` write and the record's removal;
#    update-added/ always stays), not a sign (#1990);
# 4. for a record whose state cannot be used (`unusable`) only: files/ in
#    <dated folder>.
update_rollback_signs() {
  local dir="$1" found=""
  [[ ! -e .orbit-install-staging.rollback && ! -L .orbit-install-staging.rollback ]] || return 0
  # Fail closed: a listed folder that cannot be read in full may hide one.
  found="$(update_staged_copies)" && [[ -z "$found" ]] || return 0
  if [[ "${2:-}" != rolled-back ]]; then
    [[ ! -e "${dir}/update-added" && ! -L "${dir}/update-added" ]] || return 0
    [[ ! -e "${dir}/update-added.list" && ! -L "${dir}/update-added.list" ]] || return 0
  fi
  [[ "${2:-}" == unusable ]] || return 1
  [[ ! -e "${dir}/files" && ! -L "${dir}/files" ]] || return 0
  return 1
}

# --- no way back (#2028 forward) -------------------------------------------
#
# Where the update can neither carry an unfinished update on nor undo it, the
# way out is a fresh install of the current release over it, which the update
# runs with ORBIT_UPDATE_FORWARD=yes. Repair holds every other action and
# gives that command (line RF), the one install.sh prints
# (update_forward_command there).
readonly update_forward_command="ORBIT_UPDATE_FORWARD=yes ./update.sh"
readonly update_forward_rollback_phrase="putting the previous version back was interrupted and cannot be finished from its record"

# update_forward_line <phrase> [<what the record says>] [<sentence>]: line
# RF, with <sentence> (ending in a space) after the phrase when given.
update_forward_line() {
  local says=""
  [[ -z "${2:-}" ]] || says=" (${2})"
  printf "An update in this folder did not finish and can be neither carried on nor undone: %s%s. %sRepair's other actions stay held; keep Orbit stopped. The way out is to install the current release fresh over it: the previous version cannot be put back afterwards, your data is kept as it stands, and no backup is restored or removed. Run: %s" \
    "$1" "$says" "${3:-}" "$update_forward_command"
}

# update_record_says <record>: what the record says, as #2021's lines give
# it (record, state, to-version, backup); nothing when it cannot be read.
update_record_says() {
  local line key state="" version="" backup=""
  update_owner_read "$1" 65536 || return 0
  while IFS= read -r line || [[ -n "$line" ]]; do
    key="${line%%=*}"
    case "$key" in
      state) state="${line#*=}" ;;
      to-version) version="${line#*=}" ;;
      backup) backup="${line#*=}" ;;
    esac
  done <<<"${update_read_text%x}"
  printf 'record %s, state %s, to-version %s, backup %s' "$(update_aside_value "$1")" "$(update_aside_value "$state")" \
    "$(update_aside_value "$version")" "$(update_aside_value "$backup")"
}

# update_forward_staging_known <entry> <count>: with no record standing for
# it, the staging entries are in a shape with a step of their own: exactly
# one, not the guard, a real folder that is the old-layout copy, or holds a
# regular committed file and no rollback/original in any form, or has no
# committed entry and is an unfinished copy, a signed copy (restore-
# transaction puts it back) or holds no rollback entry. The same shapes, in
# the same order, as install.sh's update_staging_known_shape with no record;
# the two share no code.
update_forward_staging_known() {
  (($2 == 1)) && [[ "$1" != .orbit-install-staging.rollback ]] || return 1
  is_real_non_symlink_directory "$1" || return 1
  ! staging_copy_unverified "$1" || return 0
  if is_regular_non_symlink_file "$1/committed"; then
    ! update_aside_holds_original "$1"
    return $?
  fi
  [[ ! -e "$1/committed" && ! -L "$1/committed" ]] || return 1
  ! staging_unfinished_copy "$1" || return 0
  ! staging_copy_signed "$1" || return 0
  [[ ! -e "$1/rollback" && ! -L "$1/rollback" ]]
}

# update_no_record_signs: true when a sign of an unfinished update or
# rollback stands beside a committed staging folder with no record (#2028
# row 4 amended); without one the commit marker is proof of a whole folder
# and today's handling stays. Reads only. The list, in this order (install.sh
# keeps the same list in the same order in its update_no_record_signs; the
# two share no code):
# 1. a staged copy, <entry>.orbit-rollback.<digits>, of the update path
#    list (update_staged_copies; #1990 D1);
# 2. in any dated folder with no update-record: files/, update-added.list,
#    resume-files or update-refused, in any form. Not update-added/ alone: a
#    completed rollback always leaves it, and one that stopped has its list.
update_no_record_signs() {
  local found="" dir name
  # Fail closed: a listed folder that cannot be read in full may hide one.
  found="$(update_staged_copies)" && [[ -z "$found" ]] || return 0
  [[ -d "${repo_dir}/orbit-install-backups" && ! -L "${repo_dir}/orbit-install-backups" ]] || return 1
  for dir in "${repo_dir}"/orbit-install-backups/*/; do
    dir="${dir%/}"
    [[ -d "$dir" && ! -L "$dir" ]] || continue
    [[ ! -e "$dir/update-record" && ! -L "$dir/update-record" ]] || continue
    for name in files update-added.list resume-files update-refused; do
      [[ ! -e "$dir/$name" && ! -L "$dir/$name" ]] || return 0
    done
  done
  return 1
}

# update_forward_staging_phrase: with no record raised or marked, the
# staging entries as install.sh's update_staging_no_record reads them: one
# committed folder holding rollback/original is staging-committed-no-record
# while a sign stands (update_no_record_signs), and with none is left to
# restore-transaction as today; a shape no update leaves staging-unknown.
# Sets update_forward_phrase.
update_forward_staging_phrase() {
  local name list=""
  local -a staging=()
  shopt -s nullglob dotglob
  staging=(.orbit-install-staging*)
  shopt -u nullglob dotglob
  ((${#staging[@]} > 0)) || return 0
  for name in "${staging[@]}"; do
    list+="${list:+, }$(update_aside_value "${repo_dir}/${name}")"
  done
  if ((${#staging[@]} == 1)) && is_real_non_symlink_directory "${staging[0]}" &&
    is_regular_non_symlink_file "${staging[0]}/committed" && update_aside_holds_original "${staging[0]}"; then
    update_no_record_signs || return 0
    update_forward_phrase="${list} holds the previous version's files and no record says which update left it"
    return 0
  fi
  update_forward_staging_known "${staging[0]}" "${#staging[@]}" && return 0
  update_forward_phrase="${list} stand in a shape no update leaves"
}

# update_unfinished_signs: after today's reading and #2021's judging, with
# no finding added. Sets update_unfinished_held to line RF in a no-way-back
# state #2021's marker does not already name: a dead forward run's record; a
# rolling-back record with no restore under way whose files/ copy is gone
# while a rollback sign stands (rollback-stopped); a dead record today's
# reading did not raise (one the update would set aside) with a rollback sign
# standing (record-unusable); a guard entry with no rolling-back record
# (guard-alone); with no record raised or marked, staging entries in no shape
# with a step of its own. A running update, or a record that cannot be read,
# already holds everything.
update_unfinished_held=""
update_forward_phrase=""
update_unfinished_signs() {
  local path dir line key state raised rolling=0 phrase="" says="" usable="" known
  local -a records=()
  update_unfinished_held=""
  update_forward_phrase=""
  [[ -z "$update_unfinished_live_pid" && -z "$update_unfinished_unreadable" ]] || return 0
  if [[ -d orbit-install-backups && ! -L orbit-install-backups ]]; then
    shopt -s nullglob dotglob
    records=(orbit-install-backups/*/update-record)
    shopt -u nullglob dotglob
  fi
  for path in "${records[@]}"; do
    dir="${path%/update-record}"
    [[ -d "$dir" && ! -L "$dir" ]] || continue
    is_regular_non_symlink_file "$path" || continue
    state=""
    while IFS= read -r line || [[ -n "$line" ]]; do
      key="${line%%=*}"
      [[ "$key" != state ]] || state="${line#*=}"
    done 2>/dev/null <"$path" || true
    [[ "$state" != rolling-back ]] || rolling=1
    known=0
    case "$state" in
      committed | started | rolling-back | backed-up | healthy | rolled-back | backing-up | forward) known=1 ;;
    esac
    [[ "$known" == 0 || -n "$usable" ]] || usable="$path"
    [[ -z "$phrase" ]] || continue
    raised=0
    for line in "${update_unfinished_raised[@]:-}"; do
      [[ "$line" != "$path" ]] || raised=1
    done
    if ((raised == 1)); then
      if [[ "$state" == forward ]]; then
        phrase="a fresh install of the current release over it was stopped part way"
        says="$(update_record_says "$path")"
      elif [[ "$state" == rolling-back && "$update_unfinished_journal" != 1 ]] && ! is_real_non_symlink_directory "$dir/files" &&
        update_rollback_signs "$dir"; then
        phrase="$update_forward_rollback_phrase"
        says="$(update_record_says "$path")"
      fi
      continue
    fi
    case "$state" in
      committed | started | rolling-back | backed-up | healthy | backing-up) update_rollback_signs "$dir" || continue ;;
      # A finished rollback's leftovers are not a sign (#1990).
      rolled-back) update_rollback_signs "$dir" rolled-back || continue ;;
      *) update_rollback_signs "$dir" unusable || continue ;;
    esac
    phrase="its record cannot be used, and the folder shows the previous version may have been partly put back"
  done
  if [[ -z "$phrase" && "$rolling" == 0 ]] &&
    [[ -e .orbit-install-staging.rollback || -L .orbit-install-staging.rollback ]]; then
    phrase='a "do not start" guard stands with no record of the rollback that made it'
  fi
  # #2028 case 5: the backup a raised record needs is gone (backup-gone),
  # unless #2021's marker already names that record.
  for line in "${update_aside_records[@]:-}"; do
    [[ "$line" != "${update_unfinished_gone_record%/update-record}" ]] || update_unfinished_gone_record=""
  done
  if [[ -z "$phrase" && -n "$update_unfinished_gone_record" ]]; then
    printf -v phrase 'the backup its record names, %q, is not there' "$update_unfinished_gone"
    says="$(update_record_says "$update_unfinished_gone_record")"
    update_unfinished_held="$(update_forward_line "$phrase" "$says" "If that backup was only moved, or its disk is not attached, put it back and run the update again instead. ")"
    return 0
  fi
  if [[ -z "$phrase" ]] && ((${#update_unfinished_raised[@]} == 0 && ${#update_aside_records[@]} == 0)); then
    update_forward_staging_phrase
    phrase="$update_forward_phrase"
    [[ -z "$phrase" || -z "$usable" ]] || says="$(update_record_says "$usable")"
  fi
  [[ -n "$phrase" ]] || return 0
  update_unfinished_held="$(update_forward_line "$phrase" "$says")"
}

# update_unfinished_today: the records as #1988 reads them, with no finding
# added. Sets update_unfinished_text, update_unfinished_live_pid,
# update_unfinished_restore_ok and update_unfinished_raised (every record
# that raised, in glob order).
update_unfinished_today() {
  local path dir line key state backup from to_image pid pid_start has_pid status marked=0 raise live command quoted_dir quoted_backup reached step gone
  local live_image="" previous_image="" unmarked_one=0 copy_image="" copy_text="" record_backups="" journal_backups=""
  local -a records=() staging=()
  update_unfinished_text=""
  update_unfinished_live_pid=""
  update_unfinished_restore_ok=0
  update_unfinished_raised=()
  update_unfinished_unreadable=""
  update_unfinished_journal=0
  update_unfinished_gone="" update_unfinished_gone_record=""
  [[ -d orbit-install-backups && ! -L orbit-install-backups ]] || return 0
  # #1990 L1: an orbit-install-backups/ that cannot be listed in full may
  # hide a record, which cannot then be shown dead: held as a record that
  # cannot be read is.
  if ! find orbit-install-backups -mindepth 1 -maxdepth 1 -printf '' 2>/dev/null; then
    update_unfinished_unreadable="orbit-install-backups"
    return 0
  fi
  shopt -s nullglob dotglob
  records=(orbit-install-backups/*/update-record)
  # install.sh's glob (update_read_staging).
  staging=(.orbit-install-staging*)
  shopt -u nullglob dotglob
  for path in "${staging[@]}"; do
    [[ -d "$path" && ! -L "$path" ]] && is_regular_non_symlink_file "$path/committed" && marked=1
  done
  # M (b): exactly one staging folder, a real one, with no committed marker.
  if ((${#staging[@]} == 1)) && [[ -d "${staging[0]}" && ! -L "${staging[0]}" ]] &&
    [[ ! -e "${staging[0]}/committed" && ! -L "${staging[0]}/committed" ]]; then
    unmarked_one=1
  fi
  if is_regular_non_symlink_file "$environment_file"; then
    live_image="$(read_environment_value ORBIT_IMAGE 2>/dev/null)" || live_image=""
    previous_image="$(read_environment_value ORBIT_PREVIOUS_IMAGE 2>/dev/null)" || previous_image=""
  fi
  for path in "${records[@]}"; do
    dir="${path%/update-record}"
    [[ -d "$dir" && ! -L "$dir" ]] || continue
    is_regular_non_symlink_file "$path" || continue
    state="" backup="" from="" to_image="" pid="" pid_start="" has_pid=0 reached="" step=""
    # #2021 F.2: a record this account cannot read is no longer skipped: its
    # process cannot be shown dead, so it holds every action as a running
    # update does.
    if [[ ! -r "$path" ]] || ! while IFS= read -r line || [[ -n "$line" ]]; do
      key="${line%%=*}"
      case "$key" in
        state) state="${line#*=}" ;;
        backup) backup="${line#*=}" ;;
        from-image) from="${line#*=}" ;;
        to-image) to_image="${line#*=}" ;;
        pid) pid="${line#*=}" has_pid=1 ;;
        pid-start) pid_start="${line#*=}" ;;
        reached) reached="${line#*=}" ;;
        step) step="${line#*=}" ;;
      esac
    done 2>/dev/null <"$path"; then
      [[ -n "$update_unfinished_unreadable" ]] || update_unfinished_unreadable="$path"
      continue
    fi
    # Ruling I, with O: dead when that can be shown; a pid= that is not a
    # process number was never written by a running update, so it is dead.
    live=0
    if [[ "$has_pid" == 1 && "$pid" =~ ^[1-9][0-9]{0,9}$ ]]; then
      status=0
      repair_process_start "$pid" || status=$?
      if ((status == 1)); then
        live=1
      elif ((status == 0)) && [[ -z "$pid_start" || "$pid_start" == "$repair_proc_start" ]]; then
        live=1
      fi
    fi
    # A running update, whatever its state.
    if ((live == 1)); then
      update_unfinished_live_pid="$pid"
      continue
    fi
    raise=0
    case "$state" in
      # Stale, as install.sh reads it: from-image is neither image here.
      committed | started) [[ -z "$from" || ("$from" != "$live_image" && "$from" != "$previous_image") ]] || raise=1 ;;
      # #2028: a dead forward run's record.
      rolling-back | forward) raise=1 ;;
      backed-up) [[ ! -e "$dir/files" && ! -L "$dir/files" && "$marked" == 0 ]] || raise=1 ;;
    esac
    ((raise == 1)) || continue
    update_unfinished_raised+=("$path")
    [[ -z "$update_unfinished_text" ]] || continue
    # #2028 case 5, as install.sh reads it (update_backup_gone there): the
    # record's backup is not an absolute path to a regular file.
    gone=0
    [[ "$backup" == /* && "$backup" != *[[:cntrl:]]* ]] && is_regular_non_symlink_file "$backup" || gone=1
    if [[ "$state" == rolling-back ]]; then
      # #1988 ruling S: the next update finishes the rollback. Only a
      # restore under way has a command first: the update refuses until it
      # is recovered. Its journal is in the folder of the record's backup,
      # as install.sh reads it.
      record_backups="$backup_directory"
      if [[ "$backup" == /?*/* && "$backup" != *[[:cntrl:]]* ]]; then record_backups="${backup%/*}"; fi
      journal_backups=""
      for quoted_dir in "$record_backups" "$backup_directory"; do
        # #2014: a journal shown to be another install's is not a restore under way here.
        if [[ -e "${quoted_dir}/.orbit-restore/restore.journal" || -L "${quoted_dir}/.orbit-restore/restore.journal" ]] &&
          ! restore_journal_is_another_installs "${quoted_dir}/.orbit-restore/restore.journal"; then
          journal_backups="$quoted_dir"
          break
        fi
      done
      if [[ -n "$journal_backups" || -e .orbit-restore-pending || -L .orbit-restore-pending ]]; then
        [[ -n "$journal_backups" ]] || journal_backups="$record_backups"
        command="bash scripts/restore.sh --recover"
        printf -v quoted_dir '%q' "$journal_backups"
        [[ "$journal_backups" == "$PWD/backups" ]] || command="ORBIT_BACKUP_DIR=${quoted_dir} ${command}"
        update_unfinished_text="The last update's rollback was interrupted. Keep Orbit stopped and run ${command} (or ${command%--recover}--finish if Orbit is running the restored data), then run the update again."
        update_unfinished_journal=1
      else
        update_unfinished_text="The last update failed and putting the previous version back was interrupted. Keep Orbit stopped and run the update again from this folder: it finishes putting the previous version back before it does anything else."
        # #2028 case 5: only a rollback that still restores needs the backup.
        if ((gone == 1)) && [[ "$reached" == started && "$step" != health ]]; then
          update_unfinished_gone="$backup" update_unfinished_gone_record="$path"
        fi
      fi
    elif [[ "$state" != backed-up && "$unmarked_one" == 1 ]] && staging_unfinished_copy "${staging[0]}"; then
      # Q: a resumed apply run stopped inside its copy of the originals
      # changed no file; restore-transaction only removes that folder. The
      # guidance is the general one: the update removes it itself.
      update_unfinished_restore_ok=1
      printf -v quoted_backup '%q' "${backup//[[:cntrl:]]/}"
      update_unfinished_text="An update in this folder did not finish (its record, ${path}, says ${state//[^a-z-]/}). Run the update again from this folder: it carries that update on, or puts the previous version back; its backup ${quoted_backup} is the way back. If the update says a newer version has been released, run the command it prints."
      if ((gone == 1)) && [[ "$state" == committed ]]; then
        # #2028 case 5: the update removes the copy and puts the previous version back.
        update_unfinished_text="An update in this folder did not finish, and the backup its record names, ${quoted_backup}, is not there. The new version was never started. Run the update again from this folder: it puts the previous version back; then run it once more to update."
      elif ((gone == 1)); then
        update_unfinished_gone="$backup" update_unfinished_gone_record="$path"
      fi
    elif [[ "$state" != backed-up && "$unmarked_one" == 1 ]] &&
      [[ ! -e "${staging[0]}/rollback/original.partial" && ! -L "${staging[0]}/rollback/original.partial" ]] &&
      is_real_non_symlink_directory "${staging[0]}/rollback/original" &&
      staging_copy_signed "${staging[0]}" &&
      is_regular_non_symlink_file "${staging[0]}/rollback/original/.env-orbit" &&
      copy_text="$(LC_ALL=C timeout -k "$owner_step_grace" "$owner_step_timeout" bash -c "$owner_read_script" owner-read \
        "${staging[0]}/rollback/original/.env-orbit" "$owner_read_cap" "$owner_open_timeout" 2>/dev/null)" &&
      copy_image="$(read_environment_value ORBIT_IMAGE <(printf '%s' "$copy_text") 2>/dev/null)" &&
      [[ -n "$to_image" && "$copy_image" == "$to_image" ]]; then
      # M (b): a resumed apply run stopped while writing; restore-transaction
      # puts the files back as that update left them. Q: checked, not
      # assumed: the copy's .env-orbit names the record's to-image. #2010:
      # only a signed copy; without the sign every action is manual and the
      # guidance is the general one below (the update handles the folder).
      update_unfinished_restore_ok=1
      update_unfinished_text="An update in this folder was stopped while it was writing its files. Repair puts them back as that update left them; then run the update again from this folder, which carries that update on or puts the previous version back."
    else
      printf -v quoted_backup '%q' "${backup//[[:cntrl:]]/}"
      update_unfinished_text="An update in this folder did not finish (its record, ${path}, says ${state//[^a-z-]/}). Run the update again from this folder: it carries that update on, or puts the previous version back; its backup ${quoted_backup} is the way back. If the update says a newer version has been released, run the command it prints."
      if ((gone == 1)) && update_put_back_shape "$state" "$dir"; then
        # #2028 case 5: the update puts the previous version back itself.
        update_unfinished_text="An update in this folder did not finish, and the backup its record names, ${quoted_backup}, is not there. The new version was never started. Run the update again from this folder: it puts the previous version back; then run it once more to update."
      elif ((gone == 1)) && [[ "$state" != committed && "$state" != backed-up ]]; then
        update_unfinished_gone="$backup" update_unfinished_gone_record="$path"
      fi
    fi
  done
  # A running update, or a record that cannot be read, holds every action
  # back, restore-transaction too.
  [[ -z "$update_unfinished_live_pid" && -z "$update_unfinished_unreadable" ]] || update_unfinished_restore_ok=0
  return 0
}

# update_put_back_shape <state> <dated folder>: #2028 case 5, a dead record
# whose backup is gone in a shape the update puts back (the new version never
# started): `committed` or `backed-up`, and the staging entries as
# install.sh's resume accepts them before its backup check: none; one marked
# folder holding no rollback/original (`committed`, or `backed-up` with its
# files/), or a signed copy (`committed`: a copy of the new files;
# `backed-up` with no files/: the commit's last move); for `committed`, Q's
# unfinished copy or an old-layout copy matching the folder. Reads only; the
# same shapes as install.sh's (update_read_earlier_records, then
# update_put_back); the two share no code.
update_put_back_shape() {
  local entry
  local -a staging=()
  [[ "$1" == committed || "$1" == backed-up ]] || return 1
  shopt -s nullglob dotglob
  staging=(.orbit-install-staging*)
  shopt -u nullglob dotglob
  ((${#staging[@]} > 0)) || return 0
  ((${#staging[@]} == 1)) && is_real_non_symlink_directory "${staging[0]}" || return 1
  entry="${staging[0]}"
  if is_regular_non_symlink_file "$entry/committed"; then
    if ! update_aside_holds_original "$entry"; then
      [[ "$1" == committed || -e "$2/files" || -L "$2/files" ]]
      return $?
    fi
    staging_copy_signed "$entry" || return 1
    [[ "$1" == committed || ( ! -e "$2/files" && ! -L "$2/files" ) ]]
    return $?
  fi
  [[ "$1" == committed && ! -e "$entry/committed" && ! -L "$entry/committed" ]] || return 1
  ! staging_unfinished_copy "$entry" || return 0
  staging_copy_unverified "$entry" && restore_transaction_copy_matches_live "$entry"
}

# update_unfinished_step <line> <class>: a line as a manual step; line RF
# (#2028) on its own, ending with the command, as the running update's line
# is, then the manual step; case 5's put-back line on its own too.
update_unfinished_step() {
  if [[ "$1" == "An update in this folder did not finish and can be neither carried on nor undone: "* ]]; then
    printf '%s\n' "$1" >&2
    printf 'manual step: install the current release fresh over the unfinished update with the command above, then re-run repair (resolves=%s)\n' "$2" >&2
  elif [[ "$1" == "An update in this folder did not finish, and the backup its record names, "* ]]; then
    # #2028 case 5, the new version never started: the line on its own too.
    printf '%s\n' "$1" >&2
    printf 'manual step: run the update from this folder to put the previous version back, then re-run repair (resolves=%s)\n' "$2" >&2
  else
    printf 'manual step: %s (resolves=%s)\n' "$1" "$2" >&2
  fi
}

# The guidance for update-unfinished: a running update's line on its own
# (ruling I), else a restore under way, else a record that cannot be read
# (#2021 F.2, line RU), else the update's own line for the record's state.
print_update_unfinished_guidance() {
  local line quoted
  if [[ -n "$update_unfinished_live_pid" ]]; then
    printf 'An update is running in this folder (process %s); wait for it to finish.\n' "$update_unfinished_live_pid" >&2
    printf 'manual step: wait for the update running in this folder to finish, then re-run repair (resolves=%s)\n' "$1" >&2
  elif [[ -n "$update_unfinished_unreadable" && "$update_unfinished_journal" != 1 ]]; then
    printf -v quoted '%q' "${update_unfinished_unreadable//[[:cntrl:]]/}"
    if [[ "$update_unfinished_unreadable" == orbit-install-backups ]]; then
      # #1990: the backups folder itself, not a record in it.
      printf "manual step: An update in this folder may not have finished: its backups folder, %s, cannot be listed by this account, so Repair cannot tell whether one is still running. Run the update as the account that made the folder, or make that folder readable and searchable by the account that runs the update; then run the update again. Repair's other actions stay held. (resolves=%s)\n" "$quoted" "$1" >&2
      return 0
    fi
    printf "manual step: An update in this folder did not finish, and its record, %s, cannot be read by this account, so Repair cannot tell whether that update is still running. Run the update as the account that made the record, or make that file readable by the account that runs the update; then run the update again. Repair's other actions stay held. (resolves=%s)\n" "$quoted" "$1" >&2
  elif ((${#update_aside_lines[@]} > 0)); then
    # #2021 B5: one line for each marked record.
    for line in "${update_aside_lines[@]}"; do
      update_unfinished_step "$line" "$1"
    done
  elif [[ -n "$update_unfinished_held" ]]; then
    # #2028 case 6 and the forward run.
    update_unfinished_step "$update_unfinished_held" "$1"
  else
    update_unfinished_step "$update_unfinished_text" "$1"
  fi
}

# --- an update that did not finish and cannot be carried on (#2021) ------------
#
# When the update refuses an unfinished update because what it left does not
# match its record, it writes orbit-install-backups/<stamp>/update-refused
# beside that record: the record's SHA-256, a reason code and the time (#2021
# A). Repair reads it (B): a marked record raises update-unfinished whatever
# its state says, and where the folder shows it is safe Repair offers the
# dangerous action set-update-aside (C), which renames the record and what it
# left into <stamp>/set-aside/ under the deploy lock and deletes nothing.
# Repair shares no code with the installer and does not re-derive its checks:
# the marker's reason is only reported, and the proof that set aside is safe
# comes from the folder.
update_aside_offer=0
update_aside_lines=()
update_aside_records=()
update_aside_staging=""
update_aside_states=()
update_aside_versions=()
update_aside_backups=()
update_aside_to_images=()
update_read_text=""
update_marker_reason=""
# B1: exactly the three lines, a known reason (the bounded read appends x).
readonly update_marker_pattern=$'^record-sha256=([0-9a-f]{64})\nreason=(records-several|record-fields|files-copy|live-image|staging-folder)\nat=[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z\nx$'

# update_marker_phrase <code>: the phrase the update's refusal printed.
update_marker_phrase() {
  case "$1" in
    records-several) printf '%s' "more than one unfinished update's record stands" ;;
    record-fields) printf '%s' "its record's fields cannot be used" ;;
    files-copy) printf '%s' "its copy of the previous files is missing or is not the previous version's" ;;
    live-image) printf '%s' "the image this folder runs is not the one its record names" ;;
    staging-folder) printf '%s' "a staging folder stands in a shape no update leaves" ;;
  esac
}

# update_owner_read <path> <cap>: the file's bytes followed by an x (so a
# trailing newline survives), into update_read_text, through the bounded
# reader (owner_read_script: no link followed, regular files only, at most
# <cap> bytes, time limit). Non-zero when it cannot be read.
update_owner_read() {
  update_read_text=""
  {
    update_read_text="$(LC_ALL=C timeout -k "$owner_step_grace" "$owner_step_timeout" bash -c "$owner_read_script" owner-read "$1" "$2" "$owner_open_timeout" 2>/dev/null && printf x)"
  } 2>/dev/null
}

# update_marker_for <dated folder> <record>: B1. A marker applies when it is
# at <dated>/update-refused, or at <dated>/set-aside/update-refused inside a
# real set-aside folder (a set aside that was begun), is a regular file, not
# a link, holds exactly the three lines with a known reason, and names the
# SHA-256 of the record's bytes now. Sets update_marker_reason; anything else is no marker, and the file is left
# alone.
update_marker_for() {
  local where sum wanted reason
  update_marker_reason=""
  for where in "$1/update-refused" "$1/set-aside/update-refused"; do
    if [[ "$where" == "$1/set-aside/update-refused" ]]; then
      is_real_non_symlink_directory "$1/set-aside" || continue
    fi
    is_regular_non_symlink_file "$where" || continue
    update_owner_read "$where" 4096 || continue
    [[ "$update_read_text" =~ $update_marker_pattern ]] || continue
    wanted="${BASH_REMATCH[1]}"
    reason="${BASH_REMATCH[2]}"
    sum="$(folder_file_checksum "$2" 2>/dev/null)" || return 1
    [[ "$sum" == "$wanted" ]] || continue
    update_marker_reason="$reason"
    return 0
  done
  return 1
}

# update_aside_value <text>: a record's value for a line, control characters
# removed and quoted as the shell would; `not given` when empty.
update_aside_value() {
  local value="${1//[[:cntrl:]]/}"
  if [[ -z "$value" ]]; then
    printf 'not given'
  else
    printf '%q' "$value"
  fi
}

update_aside_reset() {
  update_aside_offer=0
  update_aside_lines=()
  update_aside_records=()
  update_aside_staging=""
  update_aside_states=()
  update_aside_versions=()
  update_aside_backups=()
  update_aside_to_images=()
}

# update_aside_copy_accepted <staging>: B4's state 1, where Repair's
# restore-transaction accepts the unmarked folder today: the test today's
# reading applies (a signed whole copy whose .env-orbit names the record's
# to-image), against the first marked record. install.sh sends the copies
# this accepts to Repair (its stopped-again line) and every other signed copy
# under one record to the forward run (update_staging_known_shape), but for a
# `backed-up` record with no files/ (its stopped-while-writing line).
update_aside_copy_accepted() {
  local copy_text copy_image
  [[ "${update_aside_states[0]}" != backed-up ]] || return 1
  [[ ! -e "$1/rollback/original.partial" && ! -L "$1/rollback/original.partial" ]] || return 1
  is_real_non_symlink_directory "$1/rollback/original" && staging_copy_signed "$1" &&
    is_regular_non_symlink_file "$1/rollback/original/.env-orbit" || return 1
  copy_text="$(LC_ALL=C timeout -k "$owner_step_grace" "$owner_step_timeout" bash -c "$owner_read_script" owner-read \
    "$1/rollback/original/.env-orbit" "$owner_read_cap" "$owner_open_timeout" 2>/dev/null)" || return 1
  copy_image="$(read_environment_value ORBIT_IMAGE <(printf '%s' "$copy_text") 2>/dev/null)" || return 1
  [[ -n "${update_aside_to_images[0]}" && "$copy_image" == "${update_aside_to_images[0]}" ]]
}

# update_aside_holds_original <staging>: the folder holds rollback/original
# in any form the installer writes: original, original.whole or
# original.partial, whatever its type (review round 1, L1).
update_aside_holds_original() {
  local form
  for form in original original.whole original.partial; do
    [[ ! -e "$1/rollback/$form" && ! -L "$1/rollback/$form" ]] || return 0
  done
  return 1
}

# update_aside_offered_shape <staging>: B4's offered shapes for the one
# staging entry: an unfinished copy; a real folder with no committed entry
# and no rollback entry of any kind; a real folder holding a regular file
# committed and no rollback/original in any form, with every marked record's
# files a real folder. The rollback guard is never one of them.
update_aside_offered_shape() {
  local dir
  [[ "$1" != .orbit-install-staging.rollback ]] || return 1
  is_real_non_symlink_directory "$1" || return 1
  staging_unfinished_copy "$1" && return 0
  if [[ ! -e "$1/committed" && ! -L "$1/committed" && ! -e "$1/rollback" && ! -L "$1/rollback" ]]; then
    return 0
  fi
  is_regular_non_symlink_file "$1/committed" || return 1
  ! update_aside_holds_original "$1" || return 1
  for dir in "${update_aside_records[@]}"; do
    is_real_non_symlink_directory "$dir/files" || return 1
  done
  return 0
}

# update_aside_judge: B2 to B5, after update_unfinished_today. Leaves
# today's reading as it is (no line, no offer) while a record's process is
# alive, a restore journal stands, a record cannot be read, a record that
# raised today has no marker, the one staging entry is the old-layout copy,
# or restore-transaction accepts the one unmarked copy. Otherwise sets one
# line for each marked record (R1 to R5) in update_aside_lines, holds
# restore-transaction, and sets update_aside_offer when the folder is in an
# offered shape.
update_aside_judge() {
  local path dir line key state backup to_image to_version i entry="" shape="" unreadable=0 found head phrase says journal staging_list=""
  local -a records=() staging=() reasons=()
  update_aside_reset
  [[ -d orbit-install-backups && ! -L orbit-install-backups ]] || return 0
  # B3: a running update's line wins. F.3: so does a record that cannot be
  # read, and nothing is offered while it stands.
  [[ -z "$update_unfinished_live_pid" && -z "$update_unfinished_unreadable" ]] || return 0
  shopt -s nullglob dotglob
  records=(orbit-install-backups/*/update-record)
  staging=(.orbit-install-staging*)
  shopt -u nullglob dotglob
  for path in "${records[@]}"; do
    dir="${path%/update-record}"
    [[ -d "$dir" && ! -L "$dir" ]] || continue
    is_regular_non_symlink_file "$path" || continue
    if ! update_owner_read "$path" 65536; then
      unreadable=1
      continue
    fi
    state="" backup="" to_image="" to_version=""
    while IFS= read -r line || [[ -n "$line" ]]; do
      key="${line%%=*}"
      case "$key" in
        state) state="${line#*=}" ;;
        backup) backup="${line#*=}" ;;
        to-image) to_image="${line#*=}" ;;
        to-version) to_version="${line#*=}" ;;
      esac
    done <<<"${update_read_text%x}"
    update_marker_for "$dir" "$path" || continue
    update_aside_records+=("$dir")
    reasons+=("$update_marker_reason")
    update_aside_states+=("$state")
    update_aside_backups+=("$backup")
    update_aside_to_images+=("$to_image")
    update_aside_versions+=("$to_version")
  done
  ((${#update_aside_records[@]} > 0)) || return 0
  # A record this account cannot read may be a running update's (#2021 F.3):
  # nothing is offered, for it or for any other record.
  if ((unreadable == 1)); then
    update_aside_reset
    return 0
  fi
  # A record that raised today with no marker keeps today's reading.
  for path in "${update_unfinished_raised[@]:-}"; do
    [[ -n "$path" ]] || continue
    found=0
    for dir in "${update_aside_records[@]}"; do
      [[ "$path" != "$dir/update-record" ]] || found=1
    done
    if ((found == 0)); then
      update_aside_reset
      return 0
    fi
  done
  # B3: a restore journal stands (here, or in a marked record's backups folder).
  if restore_journal_present; then
    update_aside_reset
    return 0
  fi
  for backup in "${update_aside_backups[@]}"; do
    [[ "$backup" == /?*/* && "$backup" != *[[:cntrl:]]* ]] || continue
    journal="${backup%/*}/.orbit-restore/restore.journal"
    if [[ -e "$journal" || -L "$journal" ]] && ! restore_journal_is_another_installs "$journal"; then
      update_aside_reset
      return 0
    fi
  done

  # B4, in order.
  for i in "${!update_aside_records[@]}"; do
    [[ "${update_aside_states[$i]}" != rolling-back ]] || shape=R4
  done
  if [[ -z "$shape" ]] && ((${#staging[@]} == 1)); then
    entry="${staging[0]}"
    if staging_copy_unverified "$entry"; then
      update_aside_reset
      return 0
    fi
    if [[ "$entry" != .orbit-install-staging.rollback ]] && is_real_non_symlink_directory "$entry" &&
      is_regular_non_symlink_file "$entry/committed" && update_aside_holds_original "$entry"; then
      # State 2 (review round 1): rollback/original in any form.
      shape=R5
    elif [[ "$entry" != .orbit-install-staging.rollback ]] && is_real_non_symlink_directory "$entry" &&
      [[ -e "$entry/rollback/original" || -L "$entry/rollback/original" ]]; then
      if [[ ! -e "$entry/committed" && ! -L "$entry/committed" ]]; then
        if update_aside_copy_accepted "$entry"; then
          update_aside_reset
          return 0
        fi
        shape=R2
      fi
    fi
    if [[ -z "$shape" ]]; then
      shape=R3
      update_aside_offered_shape "$entry" && shape=R1
    fi
  elif [[ -z "$shape" ]] && ((${#staging[@]} == 0)); then
    shape=R1
  elif [[ -z "$shape" ]]; then
    # More than one staging entry: name the first that is in no offered shape.
    shape=R3
    entry="${staging[-1]}"
    for path in "${staging[@]}"; do
      if ! update_aside_offered_shape "$path"; then
        entry="$path"
        break
      fi
    done
  fi

  for path in "${staging[@]}"; do
    staging_list+="${staging_list:+, }$(update_aside_value "${repo_dir}/${path}")"
  done
  # B5: one line for each marked record.
  for i in "${!update_aside_records[@]}"; do
    dir="${update_aside_records[$i]}"
    phrase="$(update_marker_phrase "${reasons[$i]}")"
    says="record $(update_aside_value "$dir/update-record"), state $(update_aside_value "${update_aside_states[$i]}"), to-version $(update_aside_value "${update_aside_versions[$i]}"), backup $(update_aside_value "${update_aside_backups[$i]}")"
    head="An update in this folder did not finish and cannot be carried on: ${phrase} (${says})."
    case "$shape" in
      R1) line="${head} Repair can set the unfinished update aside: nothing is deleted, its record and what it left are moved into $(update_aside_value "$dir/set-aside"), and the update and Repair's other actions work again. Run: bash scripts/repair.sh --execute --dangerous" ;;
      # #2028: R2 (restore-transaction does not accept the copy), R3 and R4
      # are no-way-back states: line RF.
      R2) line="$(update_forward_line "$phrase" "$says")" ;;
      # The phrase install.sh's staging-unknown gives (update_forward_phrase).
      R3) line="$(update_forward_line "${staging_list} stand in a shape no update leaves" "$says")" ;;
      R5) line="${head} $(update_aside_value "$entry") holds a copy of files an update replaced, in rollback/original, and it may be the only copy. Move it out of this folder by hand and keep it, then run Repair again: it can then set the unfinished update aside. Repair's other actions stay held." ;;
      R4)
        # Only a record that says rolling-back has this line.
        [[ "${update_aside_states[$i]}" == rolling-back ]] || continue
        line="$(update_forward_line "$update_forward_rollback_phrase" "$says")"
        ;;
    esac
    update_aside_lines+=("$line")
  done
  update_unfinished_restore_ok=0
  if [[ "$shape" == R1 ]]; then
    update_aside_offer=1
    update_aside_staging="$entry"
  fi
  return 0
}

# The deploy lock, taken the engine's way (src/lib/deploy-lock.ts, as
# install.sh's deploy_lock_take): a temporary file beside the lock holding
# <pid>:<uuid> and a newline, mode 0600, hard-linked to .orbit-engine.lock,
# which fails while the name exists (-T: also when it is a folder or a link
# to one, never a file made inside it, #1990 L7). A lock the engine's stale
# rule lets go (engine_lock_idle: older than ten minutes, no flock held) is
# reclaimed as the engine does, renamed to .orbit-engine.lock.stale-<pid> and
# removed, then one more try. A younger one is not waited for: the caller
# stops. As root, every step is the folder owner's.
repair_engine_lock_held=0
repair_engine_lock_line=""
repair_engine_lock_take() {
  local uuid="" raw tmp stale=".orbit-engine.lock.stale-$$" linked=0
  if [[ -r /proc/sys/kernel/random/uuid ]]; then
    IFS= read -r uuid </proc/sys/kernel/random/uuid || uuid=""
  fi
  if [[ ! "$uuid" =~ ^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$ ]]; then
    raw="$(od -An -tx1 -N16 /dev/urandom 2>/dev/null)" || return 1
    raw="${raw//[[:space:]]/}"
    [[ "$raw" =~ ^[0-9a-f]{32}$ ]] || return 1
    uuid="${raw:0:8}-${raw:8:4}-4${raw:13:3}-a${raw:17:3}-${raw:20:12}"
  fi
  repair_engine_lock_line="$$:${uuid}"
  smtp_owner_write . "${engine_lock_path}.XXXXXX" 600 "" printf '%s\n' "$repair_engine_lock_line" || return 1
  tmp="$smtp_step_tmp"
  if as_folder_owner ln -T -- "$tmp" "$engine_lock_path" 2>/dev/null; then
    linked=1
  elif is_regular_non_symlink_file "$engine_lock_path" && engine_lock_idle &&
    as_folder_owner mv -n -T -- "$engine_lock_path" "$stale" 2>/dev/null &&
    [[ ! -e "$engine_lock_path" && ! -L "$engine_lock_path" ]]; then
    as_folder_owner rm -f -- "$stale" 2>/dev/null || true
    as_folder_owner ln -T -- "$tmp" "$engine_lock_path" 2>/dev/null && linked=1
  fi
  as_folder_owner rm -f -- "$tmp" 2>/dev/null || true
  smtp_step_tmp=""
  ((linked == 1)) || return 1
  repair_engine_lock_held=1
  return 0
}

# repair_engine_lock_release: the lock goes only while it still holds this
# run's line.
repair_engine_lock_release() {
  [[ "$repair_engine_lock_held" == 1 ]] || return 0
  repair_engine_lock_held=0
  is_regular_non_symlink_file "$engine_lock_path" || return 0
  update_owner_read "$engine_lock_path" 128 || return 0
  [[ "$update_read_text" == "${repair_engine_lock_line}"$'\n'x ]] || return 0
  as_folder_owner rm -f -- "$engine_lock_path" 2>/dev/null || true
}

# update_aside_stop <path> <reason>: C3. The one line for a stop, then the
# lock goes. Nothing is copied, deleted or moved back.
update_aside_stop() {
  printf 'Orbit repair: set-update-aside stopped at %s: %s. Nothing was copied, deleted or moved back. Once that is put right, run Repair again: it moves what is left.\n' \
    "$(clean_name "$1")" "$2" >&2
  repair_engine_lock_release
  return 1
}

# do_set_update_aside (#2021 C): under the deploy lock, B4 again, then each
# item renamed, only if it is there and never over anything: the staging
# entry (with the first record), then files, resume-files (what a killed
# resumed update leaves, #1990), update-refused and, last, update-record,
# into the record's own <stamp>/set-aside/ (made 0700 when it is not there;
# one that is a real folder is used as it stands). Every move
# is one rename on one file system (mv -n -T, checked: the source gone, the
# destination there). A rename that fails, or a name already taken, stops the
# action there; the record moves last, so the next run finishes it. Nothing
# is ever deleted here.
do_set_update_aside() {
  local i dir aside src dest said name src_dev dest_dev image="" version="" where=""
  local -a sources=() targets=()
  refuse_unless_owner_writes set-update-aside || return 1
  if ! repair_engine_lock_take; then
    engine_lock_shape
    if [[ -n "$engine_lock_problem" ]]; then
      printf 'Orbit repair: set-update-aside stopped before anything was moved: the deploy lock %s %s\n' \
        "$engine_lock_path" "$(engine_lock_shape_words)" >&2
      return 1
    fi
    printf 'Orbit repair: set-update-aside stopped before anything was moved: the deploy lock %s could not be taken, so an install or update may be running. Wait for it to finish, then run Repair again.\n' \
      "$engine_lock_path" >&2
    return 1
  fi
  # C3: B4 again, under the lock.
  update_unfinished_today
  update_aside_judge
  if [[ "$update_aside_offer" != 1 ]]; then
    repair_engine_lock_release
    printf 'Orbit repair: set-update-aside stopped before anything was moved: what stands in this folder changed since it was checked. Run Repair again to see it.\n' >&2
    return 1
  fi
  for i in "${!update_aside_records[@]}"; do
    dir="${update_aside_records[$i]}"
    if ((i == 0)) && [[ -n "$update_aside_staging" ]]; then
      sources+=("$update_aside_staging")
      targets+=("$dir/set-aside/$update_aside_staging")
    fi
    # install.sh's forward run sets aside the same names in this order
    # (update_forward_set_aside_step), with update-added and
    # update-added.list; the two share no code.
    for name in files resume-files update-refused update-record; do
      [[ -e "$dir/$name" || -L "$dir/$name" ]] || continue
      sources+=("$dir/$name")
      targets+=("$dir/set-aside/$name")
    done
  done
  # Every name is checked before the first rename.
  for dir in "${update_aside_records[@]}"; do
    aside="$dir/set-aside"
    if [[ -L "$aside" ]] || { [[ -e "$aside" ]] && ! is_real_non_symlink_directory "$aside"; }; then
      update_aside_stop "$aside" "it is there and is not a folder"
      return 1
    fi
  done
  for dest in "${targets[@]}"; do
    if [[ -e "$dest" || -L "$dest" ]]; then
      update_aside_stop "$(clean_name "$dest")" "that name is already taken"
      return 1
    fi
  done
  for dir in "${update_aside_records[@]}"; do
    aside="$dir/set-aside"
    [[ ! -e "$aside" && ! -L "$aside" ]] || continue
    if ! said="$(as_folder_owner mkdir -m 700 -- "$aside" 2>&1)"; then
      update_aside_stop "$aside" "it could not be made ($(clean_name "${said//[$'\t\n']/ }"))"
      return 1
    fi
  done
  for i in "${!sources[@]}"; do
    src="${sources[$i]}"
    dest="${targets[$i]}"
    src_dev="$(stat -c %d -- "$src" 2>/dev/null)" || src_dev=""
    dest_dev="$(stat -c %d -- "${dest%/*}" 2>/dev/null)" || dest_dev=""
    if [[ -z "$src_dev" || "$src_dev" != "$dest_dev" ]]; then
      update_aside_stop "$src" "it is not on the same file system as $(clean_name "${dest%/*}"), so it cannot be renamed there"
      return 1
    fi
    if ! said="$(as_folder_owner mv -n -T -- "$src" "$dest" 2>&1)"; then
      update_aside_stop "$src" "it could not be renamed to $(clean_name "$dest") ($(clean_name "${said//[$'\t\n']/ }"))"
      return 1
    fi
    if [[ -e "$src" || -L "$src" ]] || [[ ! -e "$dest" && ! -L "$dest" ]]; then
      update_aside_stop "$src" "it was not renamed to $(clean_name "$dest")"
      return 1
    fi
  done
  repair_engine_lock_release

  # C5.
  for dir in "${update_aside_records[@]}"; do
    [[ -z "$where" ]] || where+=" and "
    where+="$(update_aside_value "$dir/set-aside")"
  done
  if ((${#update_aside_records[@]} == 1)); then
    printf 'Orbit repair: the unfinished update was set aside; nothing was deleted. Its record and what it left are in %s.\n' "$where" >&2
  else
    printf 'Orbit repair: the unfinished updates were set aside; nothing was deleted. Their records and what they left are in %s.\n' "$where" >&2
  fi
  if is_regular_non_symlink_file "$environment_file"; then
    image="$(read_environment_value ORBIT_IMAGE 2>/dev/null)" || image=""
    image="${image//[[:cntrl:]]/}"
  fi
  for i in "${!update_aside_records[@]}"; do
    if [[ -n "$image" && "$image" == "${update_aside_to_images[$i]}" && -n "${update_aside_versions[$i]//[[:cntrl:]]/}" ]]; then
      version="${update_aside_versions[$i]//[[:cntrl:]]/}"
      break
    fi
  done
  if [[ -z "$image" ]]; then
    printf 'The image this folder runs now cannot be read from %s.\n' "$environment_file" >&2
  elif [[ -n "$version" ]]; then
    printf 'This folder now runs %s, which is version %s.\n' "$image" "$version" >&2
  else
    printf 'This folder now runs %s.\n' "$image" >&2
  fi
  printf "Orbit's data may already have been changed by the newer version; the record cannot tell.\n" >&2
  for i in "${!update_aside_records[@]}"; do
    if [[ -n "${update_aside_backups[$i]//[[:cntrl:]]/}" ]]; then
      printf 'The backup taken before that update is %s.\n' "$(update_aside_value "${update_aside_backups[$i]}")" >&2
    else
      printf 'Its record does not name the backup taken before that update.\n' >&2
    fi
  done
  printf 'Next: run the update from this folder. It starts fresh, takes its own backup, and either finishes or puts everything back.\n' >&2
  return 0
}

# The manual-step text for restore-unfinished, as raised right now: the
# journal is there, or the backups folder hides it (#1804 review 1).
restore_unfinished_guidance() {
  if backup_directory_unsearchable; then
    printf "repair can't tell whether a restore is unfinished, because the backups folder can't be searched; make %s searchable for the user running repair (or run repair with the ORBIT_BACKUP_DIR restore uses), then re-run repair" \
      "$backup_directory"
  else
    printf '%s' "${manual_guidance[restore-unfinished]}"
  fi
}

# #1823 O-S2, #1848 O-F2: a second manual-step line after the guidance. It
# defers to restore.sh --finish, which reads the journal (repair never does)
# and says whether Orbit may be started; the start command is given only on
# that condition. The Compose words are an argument so the source names no compose start
# outside do_start_services, do_recreate_services or
# do_retire_smtp_lines (repair.test.mjs).
print_restore_start_hint() {
  backup_directory_unsearchable && return 0
  printf 'manual step: run bash scripts/restore.sh --finish first and follow what it says; start Orbit with %s up -d from this folder only if --finish asks for it (the restore journal is at %s) (resolves=%s)\n' \
    'docker compose' "$(restore_journal_named)" "$1" >&2
}

check_database_reachability() {
  local db_ids db_id pg_user=orbit pg_db=orbit candidate
  local psql_output="" psql_status=0

  if [[ "$env_status" == ok ]]; then
    candidate="$(read_environment_value POSTGRES_USER 2>/dev/null || true)"
    [[ "$candidate" =~ ^[A-Za-z0-9_]+$ ]] && pg_user="$candidate"
    candidate="$(read_environment_value POSTGRES_DB 2>/dev/null || true)"
    [[ "$candidate" =~ ^[A-Za-z0-9_]+$ ]] && pg_db="$candidate"
  fi

  db_ids="$(timeout "$docker_probe_timeout" docker ps -a \
    --filter "label=com.docker.compose.project=$project" \
    --filter "label=com.docker.compose.service=$db_service_host" \
    --format '{{.ID}}' 2>/dev/null || true)"
  db_id=""
  if [[ -n "$db_ids" && "$db_ids" != *$'\n'* && "$db_ids" =~ ^[0-9a-f]{12,64}$ ]]; then
    db_id="$db_ids"
  fi

  # #1535: an absent or stopped database container is services-not-running,
  # already reported by check_services_running; there is nothing to probe.
  [[ "${service_running[$db_service_host]:-unknown}" != not-running ]] || return 0

  if [[ -z "$db_id" ]] || ! timeout "$docker_probe_timeout" docker exec "$db_id" \
    pg_isready -U "$pg_user" -d "$pg_db" >/dev/null 2>&1; then
    add_finding database-unreachable database fail
    return 0
  fi

  # Without a readable postgres-password secret there is nothing safe to
  # authenticate with; secret-missing/volume-retained-without-credentials
  # already cover that absence, so this check quietly stops here rather
  # than guessing. (Bare `return` would propagate the failing test's exit
  # status as this function's own return value and trip `set -e` at the
  # call site below, so every early exit here is an explicit `return 0`.)
  [[ "${secret_status[postgres-password]:-missing}" == ok ]] || return 0

  # The application container holds the credential under test (#632). Resolve
  # it here rather than depending on check_application_container's ordering:
  # this step must not become sensitive to where it sits in the diagnosis.
  local app_probe_ids app_probe_id=""
  app_probe_ids="$(timeout "$docker_probe_timeout" docker ps -a \
    --filter "label=com.docker.compose.project=$project" \
    --filter "label=com.docker.compose.service=orbit-app" \
    --format '{{.ID}}' 2>/dev/null || true)"
  if [[ -n "$app_probe_ids" && "$app_probe_ids" != *$'\n'* && "$app_probe_ids" =~ ^[0-9a-f]{12,64}$ ]]; then
    app_probe_id="$app_probe_ids"
  fi
  # Which container the credential comes from, and whether the result may
  # raise a finding. With an application container that can name its own
  # secret file, the credential under test is the one it presents, and a
  # failure IS a credential mismatch. Without one there is no application
  # credential to be wrong -- so the database's own copy is used purely to
  # reach the database for the migration backstop, and never classified.
  local reader_id="$app_probe_id" reader_script="$app_credential_reader"
  local classify_credentials=1
  # An application that cannot authenticate crash-loops under
  # `restart: unless-stopped` (docker-compose.yml), so the container this
  # check most needs to read from spends most of every cycle unreachable —
  # not only `restarting`, but also `exited` for the instant between the old
  # process dying and the restart policy relaunching it. Falling back
  # straight to the database's copy then drops the very finding the drift
  # should raise (#806): a deployment whose credential is wrong diagnosed as
  # anything but. Wait, bounded, while the container is alive or could still
  # come back on its own and try again on each pass. `restart: unless-stopped`
  # is exactly what makes `exited` a passing-through state rather than a
  # final one here, so treating it the same as `created` or `dead` — which
  # really do mean "nothing is bringing this back" — was itself the bug
  # (#822): a probe that happened to land in that instant gave up with the
  # rest of its budget unused, and silently fell back to the database's own
  # copy of the credential, which always "authenticates" against itself and
  # so raised no finding at all. A healthy container passes first time and
  # pays nothing.
  #
  # The budget itself was the next instance of the same bug (#1026): Docker's
  # restart-policy backoff for a container that keeps crashing grows on every
  # attempt, and was observed on this engine (docker-ce 29.7.2) to exceed 20s
  # within under a minute of crash-looping and to plateau under 65s. A 20s
  # budget can land entirely inside one backoff wait once the loop has been
  # crash-looping for a while — which this fault's own container always is,
  # by definition, so the miss was not timing luck but a budget shorter than
  # the wait it was meant to ride out. 75s clears the observed plateau with
  # margin. Even so, the plateau is a property of this engine and this
  # fault's crash rate, not a constant the code can rely on — see the
  # app_secret_readable==0-with-a-container branch below, which reports the
  # budget running out as its own distinct, visible finding rather than
  # trusting 75s to always be enough.
  #
  # ORBIT_REPAIR_APP_SECRET_BUDGET is a test-only override (mirroring
  # ORBIT_REPAIR_TTY_INPUT's precedent elsewhere in this file) so a unit test
  # can drive this loop to exhaustion in well under a second instead of
  # waiting out a real 75s budget.
  local app_secret_deadline=$((SECONDS + ${ORBIT_REPAIR_APP_SECRET_BUDGET:-75})) app_secret_readable=0 app_state
  while [[ -n "$app_probe_id" ]]; do
    # shellcheck disable=SC2016  # expanded by the container's shell, not this one
    if timeout "$docker_probe_timeout" docker exec "$app_probe_id" \
      sh -c 'f="${POSTGRES_PASSWORD_FILE:-}"; [ -n "$f" ] && [ -r "$f" ]' >/dev/null 2>&1; then
      app_secret_readable=1
      break
    fi
    app_state="$(timeout "$docker_probe_timeout" docker inspect \
      --format '{{.State.Status}}' "$app_probe_id" 2>/dev/null || true)"
    [[ "$app_state" == running || "$app_state" == restarting || "$app_state" == exited ]] || break
    ((SECONDS < app_secret_deadline)) || break
    sleep 0.25
  done
  if [[ "$app_secret_readable" == 0 ]]; then
    if [[ -n "$app_probe_id" ]]; then
      # There WAS an application container to test -- the loop above ran
      # against a real target and simply never caught it holding still long
      # enough to read its secret file before the budget ran out (#1026).
      # That is different from the case below (no app container at all,
      # where the database's own copy is read purely to reach the database
      # for the migration backstop and is explicitly never classified):
      # here, falling silently back to the database's self-authenticating
      # copy would report "no finding" for a container that has spent its
      # whole probe window unable to prove its credential works -- which is
      # exactly what let this read as three flaky CI sightings instead of
      # the real defect it was. Report the uncertainty itself: "no fault
      # found" and "could not determine" must never look the same on the
      # wire, and this check cannot tell a wrong credential apart from an
      # application crashing for an unrelated reason, so it must not guess
      # either way -- see `action_for_class`'s default of `manual` below,
      # which keeps this off the dangerous batch's rotate path entirely.
      add_finding database-credential-unverifiable database fail
      return 0
    fi
    reader_id="$db_id"
    reader_script="$db_credential_reader"
    classify_credentials=0
  fi

  # The credential crosses from one container to the other as bytes in a pipe.
  # No host process holds it: not argv, not an environment variable, not a
  # shell variable (#610's property, kept). The pipeline's exit status is
  # psql's, which is the one being classified below.
  #
  # Retried, on the same deadline as the readability loop above, for one case
  # only: $PROBE_NO_SECRET_STATUS from an APPLICATION reader (#1089). The loop
  # above guarded the question "can this container read its secret file"; the
  # read that answers it was left with a single attempt, against the one
  # container that is crash-looping by definition whenever the credential it
  # holds is the wrong one. `docker exec` into a container that is between
  # `restart: unless-stopped` restarts fails with "Container ... is
  # restarting, wait until the container is running" -- exit 1, nothing on
  # stdout (measured on docker-ce 29.7.2) -- so the probe downstream received
  # an empty password and exited 97, and 97 was read as "this container names
  # no secret file": no finding at all, the credential mismatch gone from the
  # diagnosis, and nothing left to plan rotate-database-credential from. That
  # is the same conflation #822 and #1026 each fixed one layer earlier.
  # An application reader cannot legitimately answer 97 here: the loop above
  # has just watched that same container read that same file.
  #
  # Four repair-journeys failures printed exactly that (jobs 18392, 18463,
  # 19795, 20612): `execution result=unactionable`, `dangerous result=empty
  # reason=none`, then `finding class=database-credential-mismatch` from the
  # re-diagnosis afterwards -- the mismatch was findable, just not on the pass
  # that had to plan from it. Each reached that point 6-9s into the journey,
  # far inside the 75s budget, so `database-credential-unverifiable` cannot
  # account for them; silence is what is left. Which journey noticed first
  # depended only on which assertion the empty batch tripped, which is why the
  # failure looked like it moved. (The other two sightings, jobs 20104 and
  # 20663, were a second and unrelated fault in the harness's own diagnostic:
  # scripts/test-repair-journeys.sh, app_secret_probe.)
  while :; do
    psql_status=0
    psql_output="$( { timeout "$docker_probe_timeout" docker exec "$reader_id" \
        sh -c "$reader_script" sh \
      | timeout "$docker_probe_timeout" docker exec -i "$db_id" \
        sh -c "$authenticated_probe" sh "$db_service_host" "$pg_user" "$pg_db"; } 2>&1)" || psql_status=$?
    [[ "$psql_status" == "$PROBE_NO_SECRET_STATUS" && "$classify_credentials" == 1 ]] || break
    if ((SECONDS >= app_secret_deadline)); then
      # Budget gone with the read never landing: report the uncertainty, in
      # the same terms the readability loop reports its own, rather than
      # letting "could not determine" look like "no fault found".
      psql_output=""
      add_finding database-credential-unverifiable database fail
      return 0
    fi
    sleep 0.25
  done
  # The DATABASE container could not tell us which file holds the password
  # (the no-application-container path above), so there is nothing to
  # authenticate with and nothing to report: no finding, rather than a guess
  # dressed up as one.
  [[ "$psql_status" != "$PROBE_NO_SECRET_STATUS" ]] || { psql_output=""; return 0; }
  # A probe that borrowed the database's own copy proves nothing about the
  # application's credential, so it may record coordinates but never a finding.
  if [[ "$classify_credentials" == 0 && "$psql_status" != 0 ]]; then
    psql_output=""
    return 0
  fi
  if [[ "$psql_status" != 0 ]]; then
    if [[ "${psql_output,,}" == *"password authentication failed"* ]]; then
      add_finding database-credential-mismatch database fail
    else
      add_finding database-unreachable database fail
    fi
  else
    # Authenticated probe succeeded: record the coordinates the
    # migration-failed SQL backstop would need. The backstop itself is
    # deliberately NOT run here — the primary channel is Step 12's app-log
    # sentinel scan, and check_migration_failed_backstop is sequenced after
    # it in run_diagnosis so the SQL only ever runs when that scan
    # found nothing (rotated logs, or the container removed entirely).
    migration_backstop_db_id="$db_id"
    migration_backstop_reader_id="$reader_id"
    migration_backstop_reader_script="$reader_script"
    migration_backstop_pg_user="$pg_user"
    migration_backstop_pg_db="$pg_db"
  fi
  psql_output=""
}

# The two programs the database probes run *inside* the database container,
# and the two properties they are built around (#610).
#
#   1. They connect to the compose service name, never to 127.0.0.1. The
#      official Postgres image ships a pg_hba.conf that trusts loopback
#      outright:
#
#        host all all 127.0.0.1/32  trust
#        host all all all           scram-sha-256
#
#      so a loopback connection is accepted whatever password is supplied,
#      and the probe that exists to detect a wrong password could never
#      detect one. The service name is the same network identity the
#      application uses and lands on the scram-sha-256 rule instead. SCRAM is
#      challenge-response, so the password itself never crosses the wire.
#
#   2. They test the credential the APPLICATION is actually using, read from
#      inside the application container and piped straight into psql inside
#      the database container. No process on the host ever holds it — not in
#      argv, not in an environment variable, and not in a shell variable
#      either; it exists only as bytes in a pipe between two containers.
#
#      Reading it from the DATABASE container instead was wrong, and wrong in
#      both directions (#629, #632). That container's copy is a bind mount of
#      the secret file's inode, frozen at its last start, and Postgres itself
#      stops caring the moment initdb has run — it authenticates from its own
#      catalogue afterwards. So after any replacement of the secret file the
#      database container's copy is neither what Orbit is configured with nor
#      what the database checks against. It reported a successful rotation as
#      failed (#629) and, worse, reported a deployment whose application could
#      not authenticate at all as merely unhealthy (#632).
#
#      The application container's copy is the one that matters, because it is
#      definitionally the credential the running application presents. It is
#      taken from $POSTGRES_PASSWORD_FILE inside that container — the runtime
#      copy container-entrypoint.sh makes, not the mount — so a container that
#      has not restarted is tested on what it is really using, which is the
#      truth this check exists to establish.
#
#      A deployment where that file cannot be read exits PROBE_NO_SECRET_STATUS,
#      which the callers treat as "cannot classify" and report nothing.
#
# The user, database and host are positional arguments, never interpolated
# into the shell text, and both queries stay fixed literals.
# The compose service name of the database: both the label this script
# discovers the container by and the host its probes dial. One name, so
# the two cannot drift apart.
readonly db_service_host="orbit-db"
readonly PROBE_NO_SECRET_STATUS=97
# Run in the APPLICATION container: emits the credential that container is
# actually using, and nothing else. Read-only, no network, no database.
# shellcheck disable=SC2016  # expanded by the container's shell, not this one
readonly app_credential_reader='
  secret_file="${POSTGRES_PASSWORD_FILE:-}"
  [ -n "$secret_file" ] && [ -r "$secret_file" ] || exit 97
  exec cat -- "$secret_file"
'
# Run in the DATABASE container: its own mounted copy of the secret. This is
# NOT a valid source for judging the application's credential (#629, #632) and
# is never used for that. It exists only so the migration-failed backstop can
# still reach the database when there is no application container to borrow a
# credential from -- the case that backstop was written for. A finding is never
# raised from a probe that used it.
# shellcheck disable=SC2016  # expanded by the container's shell, not this one
readonly db_credential_reader='
  secret_file="${POSTGRES_PASSWORD_FILE:-}"
  [ -n "$secret_file" ] && [ -r "$secret_file" ] || exit 97
  exec cat -- "$secret_file"
'
# Run in the DATABASE container, with that credential arriving on stdin. The
# assignment is a command substitution rather than a variable the shell keeps:
# `$(cat)` also strips the secret file's trailing newline, which a password
# must not carry.
# shellcheck disable=SC2016  # expanded by the container's shell, not this one
readonly authenticated_probe='
  PGPASSWORD="$(cat)"
  [ -n "$PGPASSWORD" ] || exit 97
  export PGPASSWORD
  exec psql -h "$1" -U "$2" -d "$3" -c "SELECT 1"
'
# shellcheck disable=SC2016  # expanded by the container's shell, not this one
readonly migration_backstop_probe='
  PGPASSWORD="$(cat)"
  [ -n "$PGPASSWORD" ] || exit 97
  export PGPASSWORD
  exec psql -h "$1" -U "$2" -d "$3" -t -A -F"|" \
    -c "SELECT \"outcome\", \"reason\" FROM \"drizzle\".\"orbit_migration_runs\" ORDER BY \"id\" DESC LIMIT 1"
'

# migration-failed backstop (issue #528 decision, 2026-08-23 comment): the
# SECONDARY channel, called from run_diagnosis after Step 12's app-log
# sentinel scan (the primary channel) and skipping itself whenever that scan
# already reported ($migration_failed_reported). It exists for the two cases
# the scan cannot answer: the sentinel rotated out of the bounded log window,
# or the container removed entirely. Reads its database coordinates from
# $migration_backstop_*, which Step 11 (check_database_reachability) sets
# only once the authenticated SELECT 1 probe has succeeded — so this runs
# strictly over that identical already-authenticated connection path, no new
# docker verb, no new exec target, never unauthenticated. Exactly one
# additional fixed-literal query, byte for byte, zero interpolation: reads
# the migrator's own outcome bookkeeping row (never a journal comparison this
# script would have to interpret). The response is untrusted: bounded to 256
# bytes and accepted only if it matches a strict `[a-z_]{1,32}` enum shape
# for both columns; a missing table, a database error, or any other
# non-matching byte sequence is treated identically — skip, never guess.
check_migration_failed_backstop() {
  local mig_output=""
  local -r mig_pattern='^([a-z_]{1,32})\|([a-z_]{0,32})$'

  [[ "$migration_failed_reported" == 0 ]] || return 0
  [[ -n "$migration_backstop_db_id" ]] || return 0
  [[ -n "$migration_backstop_reader_id" ]] || return 0
  [[ "${secret_status[postgres-password]:-missing}" == ok ]] || return 0

  # Same two containers, same pipe, same credential as the SELECT 1 that
  # already succeeded — no new exec target and no new way to obtain a secret.
  mig_output="$(
    { timeout "$docker_probe_timeout" docker exec "$migration_backstop_reader_id" \
      sh -c "$migration_backstop_reader_script" sh \
    | timeout "$docker_probe_timeout" docker exec -i "$migration_backstop_db_id" \
      sh -c "$migration_backstop_probe" sh "$db_service_host" \
      "$migration_backstop_pg_user" "$migration_backstop_pg_db" \
      2>&1 || true; } | head -c 256
  )"

  [[ "$mig_output" =~ $mig_pattern ]] || return 0
  if [[ "${BASH_REMATCH[1]}" == failed ]]; then
    add_finding migration-failed database fail
    migration_failed_reported=1
  fi
}

check_application_container() {
  local app_ids app_id pinned_image=""
  local inspect_output="" actual_image="" health_status="" started_at="" extra=""

  if [[ "$env_status" == ok ]]; then
    pinned_image="$(read_environment_value ORBIT_IMAGE 2>/dev/null || true)"
    # SF2-F9: the config contract (src/lib/config-contract.ts's
    # isValidOrbitImage) allows ORBIT_IMAGE to be either digest-pinned or an
    # installer-local tag (`orbit-local:<12 lowercase hex>`) — accept both
    # forms here too, rather than silently dropping every local-tag install
    # from the stale-container/image-identity comparisons below.
    if [[ ! "$pinned_image" =~ ^[A-Za-z0-9._:/-]+@sha256:[0-9a-f]{64}$ &&
          ! "$pinned_image" =~ ^orbit-local:[0-9a-f]{12}$ ]]; then
      pinned_image=""
    fi
  fi
  # Recorded globally for Step 13 (check_image_identity) regardless of how
  # this function returns below — see its declaration near $findings.
  app_identity_pinned_image="$pinned_image"

  app_ids="$(timeout "$docker_probe_timeout" docker ps -a \
    --filter "label=com.docker.compose.project=$project" \
    --filter "label=com.docker.compose.service=orbit-app" \
    --format '{{.ID}}' 2>/dev/null || true)"
  app_id=""
  if [[ -n "$app_ids" && "$app_ids" != *$'\n'* && "$app_ids" =~ ^[0-9a-f]{12,64}$ ]]; then
    app_id="$app_ids"
  fi
  app_identity_container_id="$app_id"
  # Every early exit below is an explicit `return 0`, never a bare `return`:
  # a bare `return` propagates the preceding failed test's exit status as
  # this function's own return value, which would trip `set -e` at the
  # call site (a bare `check_application_container` statement) below.
  [[ -n "$app_id" ]] || return 0

  # StartedAt rides along on Step 12's existing inspect rather than costing a
  # second probe: it is the lower bound the log scan below needs (#778).
  inspect_output="$(timeout "$docker_probe_timeout" docker inspect \
    --format '{{.Config.Image}}|{{if .State.Health}}{{.State.Health.Status}}{{end}}|{{.State.StartedAt}}' \
    "$app_id" 2>/dev/null || true)"
  [[ "$inspect_output" != *$'\n'* ]] || return 0
  IFS='|' read -r actual_image health_status started_at extra <<< "$inspect_output"
  [[ -z "$extra" ]] || return 0

  if [[ -n "$pinned_image" && -n "$actual_image" && "$actual_image" != "$pinned_image" ]]; then
    add_finding stale-container container warn
  fi
  if [[ "$health_status" == unhealthy ]]; then
    # An unhealthy container that refused to start over its database says so in
    # its own operational log. Report that precisely rather than as a generic
    # unhealthy app, because the two have different remedies and only one of
    # them is "restart" (#437). Read-only: docker logs mutates nothing.
    #
    # The window needs a lower bound as well as an upper one (#778). `docker
    # logs` keeps every run of a container, not just the current one, so a
    # container that refused to start over its database and was then revived
    # by the restart policy carries that dead boot's sentinel into the last 50
    # lines of a container now running perfectly well. Read only what the
    # current run wrote, so the sentinel deciding the remedy belongs to the
    # fault the operator is actually looking at. Without this a frozen app is
    # sent to "attach a different database" instead of "restart".
    #
    # Falls back to the unbounded read when the start time is unreadable: that
    # is exactly the behaviour before this fix, never a skipped scan, so a
    # genuine mismatch is still reported when inspect gives us nothing.
    local app_log=""
    if [[ "$started_at" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]+Z$ ]]; then
      app_log="$(timeout "$docker_probe_timeout" docker logs \
        --since "$started_at" --tail 50 "$app_id" 2>&1 || true)"
    else
      app_log="$(timeout "$docker_probe_timeout" docker logs --tail 50 "$app_id" 2>&1 || true)"
    fi
    # These reason= literals are pinned to src/lib/logger.ts's operationalReasons
    # by scripts/repair-log-contract.test.mjs (#447) — do not rename one without the other.
    if [[ "$app_log" == *"reason=database_mismatch"* ]]; then
      add_finding database-schema-mismatch application fail
    elif [[ "$app_log" == *"reason=migration_failed"* ]]; then
      # issue #528: the migrator's own wrapper (src/instrumentation-node.ts)
      # writes this sentinel before the crash-looping/exited container's
      # process exits, exactly like the #437 sentinel above — same
      # bounded `docker logs` read, same fixed-token match, no new docker
      # verb. Primary migration-failed detection path: the SQL backstop
      # (check_migration_failed_backstop, for the rotated-logs/no-container
      # cases) runs only after this scan, and skips itself entirely once
      # $migration_failed_reported is set here — so when this sentinel
      # matches, the backstop query is never issued at all.
      if [[ "$migration_failed_reported" == 0 ]]; then
        add_finding migration-failed application fail
        migration_failed_reported=1
      fi
    else
      add_finding application-unhealthy application fail
    fi
  fi
}

# Step 13 (issue #528): compares content-addressable image IDs, distinct from
# Step 12's stale-container comparison (Config.Image reference string only).
# Reads $app_identity_pinned_image / $app_identity_container_id, both set by
# check_application_container above (empty when ORBIT_IMAGE isn't
# digest-pinned, or when no app container was found) — this function never
# re-derives them itself, so it never issues a second `docker ps -a` probe.
# Every early exit is skip-only: an absent pinned image, an absent container,
# a locally-absent pinned image, or any malformed probe output all mean
# "nothing safe to compare", never a guessed mismatch.
check_image_identity() {
  local running_image_id="" pinned_image_id=""
  local -r image_id_pattern='^sha256:[0-9a-f]{64}$'

  [[ -n "$app_identity_pinned_image" && -n "$app_identity_container_id" ]] || return 0

  pinned_image_id="$(timeout "$docker_probe_timeout" docker image inspect \
    --format '{{.Id}}' "$app_identity_pinned_image" 2>/dev/null || true)"
  # The pinned reference's image is not present in this host's local image
  # store (e.g. never pulled, or pruned) — skip, never guess.
  [[ "$pinned_image_id" =~ $image_id_pattern ]] || return 0

  running_image_id="$(timeout "$docker_probe_timeout" docker inspect \
    --format '{{.Image}}' "$app_identity_container_id" 2>/dev/null || true)"
  [[ "$running_image_id" =~ $image_id_pattern ]] || return 0

  [[ "$running_image_id" == "$pinned_image_id" ]] || add_finding image-identity-mismatch image fail
}

# --- fix-permissions -------------------------------------------------------
#
# Re-validates the target's current type immediately before acting (see
# "Action implementations" above). Returns 0 (chmod applied) or 1 (nothing
# was safe to mutate; the caller reports this as `failed`).
#
# #1872 V6: as root in a folder another user owns, the chmod is that
# owner's (as_folder_owner), never root's by path; a target the owner does
# not own is left alone, named, and reported `failed`.
do_fix_permissions() {
  local resolves="$1" target="$2" path mode owner_uid

  refuse_unless_owner_writes fix-permissions || return 1

  case "$resolves" in
    managed-file-permissions)
      path="$environment_file"
      mode=600
      is_regular_non_symlink_file "$path" || return 1
      ;;
    secrets-directory-invalid)
      path="$secrets_directory"
      mode=700
      is_real_non_symlink_directory "$path" || return 1
      ;;
    secret-permissions)
      path="$secrets_directory/$target"
      mode=600
      is_regular_non_symlink_file "$path" || return 1
      ;;
    *)
      return 1
      ;;
  esac

  if [[ "$(id -u)" == 0 && "$smtp_folder_uid" != 0 ]]; then
    owner_uid="$(stat -c %u -- "$path" 2>/dev/null)" || owner_uid=""
    if [[ "$owner_uid" != "$smtp_folder_uid" ]]; then
      printf "Orbit repair: fix-permissions: %s is not owned by the deployment folder's owner (%s), so its mode was not changed; give it to that user, then re-run repair.\n" \
        "$path" "${smtp_owner_name:-uid $smtp_folder_uid}" >&2
      return 1
    fi
  fi
  as_folder_owner chmod "$mode" -- "$path"
}

# --- restore-compose-file (#1484) -------------------------------------------
#
# Puts back a MISSING docker-compose.yml from the pinned image. A present
# file (a file, a symlink, anything) is never replaced. In order (#1857 S3):
# the owner sweeps a killed run's scratch file (b1 O-S2, #1603); the
# deployment folder's owner makes a same-folder temporary file with the
# installer's mode 0644 (smtp_owner_write) and an owner child holds a flock
# on it (hold_compose_restore_lock), which root checks is still held before
# and after the rename (#1902 L1); root re-checks that nothing
# exists at the name, so a file that appeared since the diagnosis stops it
# before the image is read again (#1558); root reads the image's bytes
# (streamed, no shell text handling, so trailing blank lines, trailing
# spaces and non-ASCII survive) and the owner writes them into that file
# and flushes it (sync, best effort, b1 O-R4);
# the owner renames it onto the name with mv -nT, which refuses to overwrite
# a file that appeared meanwhile and, with -T, never moves the file into a
# folder that took the name (#1873 X2); the rename counts only when the
# temporary file is gone and docker-compose.yml is a regular file, also
# when the owner's mv step timed out after the rename landed, and the owner
# then flushes the folder (best effort, b1 O-R4). The
# image's bytes are capped at 1 MiB ($owner_read_cap) while they stream: the
# owner keeps at most one byte more, and a file over the cap fails the
# restore with a line saying it is too large (#1873 X4). Root writes,
# renames and chowns nothing in the folder; as root in a folder another
# user owns, check_folder_owner refuses first. Returns 1 with nothing left
# behind when any step fails (except a lock lost while the rename ran: the
# renamed file stays and the line says so); the caller reports `failed`.
# shellcheck disable=SC2016 # expanded by the child bash
readonly owner_fill_script='head -c "$2" > "$1" || exit 1; size="$(wc -c < "$1")" || exit 1; '\
'((size > 0)) || exit 1; ((size < $2)) || exit 4'
# b1 O-S2 (#1603), in the owner-writes flow: a run killed hard (no EXIT
# trap) leaves its scratch file. Each run holds a flock on its own scratch
# file while it exists, and the next restore sweeps only names of exactly
# the scratch shape (six characters of [A-Za-z0-9]) that it can lock: the
# kernel drops a dead run's lock, even after kill -9, while a running
# repair's scratch file stays locked. The owner's own files, such as
# .docker-compose.yml.repair.bak, never match. Without flock there is no
# sweep: a live run's file can't be told apart. Root only lists the folder;
# the opens, the flocks and the removals are the owner's (as_folder_owner),
# so root never deletes in a folder another user owns, and rm removes a link
# itself, never what it points at (a link is skipped anyway). Best effort:
# a sweep that fails or times out does not stop the restore.
# #1902 L3: root's listing is one `find -P` (never follows a link: the name
# test comes first and -type f checks the entry itself) under the owner-step
# limit, and passes at most $compose_restore_sweep_cap names to the owner;
# past that cap an "Orbit repair:" line says so and the rest stay.
readonly compose_restore_sweep_cap=64
# shellcheck disable=SC2016 # expanded by the child bash
readonly owner_sweep_script='for f in "$@"; do [[ -f "$f" && ! -L "$f" ]] || continue; '\
'{ exec {fd}<"$f"; } 2>/dev/null || continue; '\
'if flock -n "$fd" 2>/dev/null; then rm -f -- "$f" || true; fi; exec {fd}<&-; done'
sweep_compose_restore_scratch() {
  local leftover more=0
  local scratch_prefix="./.${compose_file}.repair."
  local -a candidates=()
  command -v flock >/dev/null 2>&1 || return 0
  while IFS= read -r -d '' leftover; do
    [[ "${leftover#"$scratch_prefix"}" =~ ^[A-Za-z0-9]{6}$ ]] || continue
    if ((${#candidates[@]} >= compose_restore_sweep_cap)); then
      more=1
      break
    fi
    candidates+=("$leftover")
  done < <(LC_ALL=C timeout -k "$owner_step_grace" "$owner_step_timeout" \
    find -P . -mindepth 1 -maxdepth 1 -name "${scratch_prefix#./}*" -type f -print0 2>/dev/null)
  if ((more)); then
    printf 'Orbit repair: restore-compose-file: more than %s leftover scratch files (%s*) were found; this sweep takes the first %s and leaves the rest in place.\n' \
      "$compose_restore_sweep_cap" "${scratch_prefix#./}" "$compose_restore_sweep_cap" >&2
  fi
  ((${#candidates[@]} > 0)) || return 0
  as_folder_owner bash -c "$owner_sweep_script" owner-sweep "${candidates[@]}" || true
}

# The lock holder of the restore's own scratch file (b1 O-S2): an owner
# child (as_folder_owner) that opens the file without creating it, takes a
# non-blocking flock and keeps it until root closes its stdin, or root dies
# (the pipe's write end is root's alone: bash keeps coproc descriptors out of
# the programs it runs). As root it is an owner step with its own limit,
# $compose_restore_lock_limit s, which covers the restore's bounded steps
# after it (#1858: still time-limited; #1902 L1: one step's limit, as
# before, ran out mid-restore); not root (or root in a folder root owns),
# it runs as the caller with no limit and ends only on that EOF. Either
# way, before the rename the restore checks that the holder still runs and,
# when it has a limit, that the limit outlasts the rename step's worst
# case, and after the rename that it still runs (compose_restore_lock_lost);
# otherwise the restore fails with a line saying the lock was lost, never
# silently. Exit 75 only when another run holds the lock (a sweep that won
# the race and is removing the file): give up. Any other flock failure,
# such as a filesystem without locks (ENOLCK), or no flock at all, means no
# lock: the restore goes ahead unlocked, and every sweep there keeps the
# file because it can't lock it.
# shellcheck disable=SC2016 # expanded by the child bash
readonly owner_lock_script='exec 3<"$1" || exit 1; s=0; '\
'if command -v flock >/dev/null 2>&1; then flock -n -E 75 3 2>/dev/null || s=$?; fi; '\
'((s != 75)) || exit 75; [[ -f "$1" && ! -L "$1" ]] || exit 1; printf "locked\n"; read -r _ || true'
compose_restore_lock_pid=""
compose_restore_lock_since=0
# The holder's limit, which starts as root starts waiting for its word: that
# wait (one owner step with its grace), the image's probe and read (5 s and
# 30 s, each with the grace) and, alongside the read, the fill, then the
# sync and the rename (each an owner step with its grace). The fill ends with
# the read or within its own limit, so the larger of the two counts; both
# are counted here, the simpler and safe bound.
readonly compose_restore_lock_limit=$((35 + 2 * owner_step_grace + 4 * (owner_step_timeout + owner_step_grace)))
# Slack at the limit for the margin check (compose_restore_lock_lost).
readonly compose_restore_lock_slack=3
# monotonic_seconds: whole seconds since boot (/proc/uptime), which a clock
# step does not move, as timeout(1) counts; SECONDS where it can't be read.
monotonic_seconds() {
  local up=""
  { read -r up _ </proc/uptime; } 2>/dev/null || up=""
  up="${up%%.*}"
  if [[ "$up" =~ ^[0-9]+$ ]]; then
    printf '%s' "$up"
  else
    printf '%s' "$SECONDS"
  fi
}
# hold_compose_restore_lock <scratch-file>: 0 once the holder says it holds
# the lock (or goes ahead without one), 1 otherwise (it is stopped first).
# Root's wait for that word is bounded like any owner step.
hold_compose_restore_lock() {
  local line=""
  compose_restore_lock_since="$(monotonic_seconds)"
  # The holder's own shell closes every descriptor above 2 it inherited
  # from root (the held locks' included) before the owner step starts.
  coproc compose_restore_lock {
    for fd in /proc/"$BASHPID"/fd/*; do
      fd="${fd##*/}"
      [[ "$fd" =~ ^[0-9]+$ ]] && ((fd > 2)) && [[ -e /proc/"$BASHPID"/fd/"$fd" ]] && eval "exec $fd>&-"
    done
    as_folder_owner --pipe --limit "$compose_restore_lock_limit" bash -c "$owner_lock_script" owner-lock "$1" 2>/dev/null
  }
  # shellcheck disable=SC2154 # set by coproc
  compose_restore_lock_pid="$compose_restore_lock_PID"
  if [[ -n "${compose_restore_lock[0]:-}" ]]; then
    read -r -t "$((owner_step_timeout + owner_step_grace + 1))" line <&"${compose_restore_lock[0]}" || true
  fi
  [[ "$line" == locked ]] && return 0
  release_compose_restore_lock
  return 1
}

# compose_restore_lock_lost [<seconds>]: 0 when the holder has ended, so the
# scratch file's lock is gone, or, with <seconds> given and a holder that
# has a limit (root in a folder another user owns), when that limit could
# run out within that many seconds, plus $compose_restore_lock_slack s; 1
# otherwise. The start was read (monotonic_seconds) before the holder
# started, so the margin errs early. Bash unsets the coproc's
# descriptors once it has reaped it; before that, the holder's stdout says
# nothing after its one word, so anything readable on it (end of file
# included) means every process holding it has ended.
compose_restore_lock_lost() {
  local fd="${compose_restore_lock[0]:-}" _
  [[ -n "$compose_restore_lock_pid" && -n "$fd" ]] || return 0
  kill -0 "$compose_restore_lock_pid" 2>/dev/null || return 0
  if [[ -n "${1:-}" && "$(id -u)" == 0 && "$smtp_folder_uid" != 0 ]] &&
    (($(monotonic_seconds) - compose_restore_lock_since + $1 + 1 + compose_restore_lock_slack >= compose_restore_lock_limit)); then
    return 0
  fi
  read -r -t 0 -u "$fd" _
}

# compose_restore_lock_lost_line <scratch-file> <landed>: the #1902 L1 line.
compose_restore_lock_lost_line() {
  local landed=""
  [[ "$2" != 1 ]] || landed="; ${compose_file} was already in place, so check it before relying on it"
  printf "Orbit repair: restore-compose-file: the lock on its scratch file %s was lost before the restore finished (the holder, run as the deployment folder's owner, ended, or as root its %s s limit could run out before the rename finished), so the restore failed%s.\n" \
    "$1" "$compose_restore_lock_limit" "$landed" >&2
}

# Ends the holder: closes its stdin and waits for it. Bash closes and unsets
# a coproc's descriptors itself once it has ended, so only those still set
# are closed here.
release_compose_restore_lock() {
  local fd
  [[ -n "$compose_restore_lock_pid" ]] || return 0
  fd="${compose_restore_lock[1]:-}"
  [[ -z "$fd" ]] || exec {fd}>&-
  fd="${compose_restore_lock[0]:-}"
  [[ -z "$fd" ]] || exec {fd}<&-
  wait "$compose_restore_lock_pid" 2>/dev/null || true
  compose_restore_lock_pid=""
}

do_restore_compose_file() {
  local image tmp status=0 landed
  if [[ "$(id -u)" == 0 ]] && ! check_folder_owner; then
    printf 'Orbit repair: restore-compose-file refused, nothing was changed: %s.\n' "$owner_refusal" >&2
    return 1
  fi
  image="$(pinned_orbit_image)" || return 1
  # b1 O-S2 (#1603): a run killed hard (no EXIT trap) leaves its scratch
  # file, and the next restore sweeps it (sweep_compose_restore_scratch).
  sweep_compose_restore_scratch
  smtp_owner_write . ".${compose_file}.repair.XXXXXX" 644 "" true || return 1
  tmp="$smtp_step_tmp"
  if ! hold_compose_restore_lock "$tmp"; then
    status=1
  elif [[ -e "$compose_file" || -L "$compose_file" ]]; then
    status=1
  else
    image_deployment_asset_bytes "$image" "$compose_file" |
      as_folder_owner --pipe bash -c "$owner_fill_script" owner-fill "$tmp" "$((owner_read_cap + 1))" >/dev/null || status=$?
    if [[ "$status" == 4 ]]; then
      printf "Orbit repair: restore-compose-file: the pinned image's %s is too large (over 1 MiB), so it was not restored.\n" "$compose_file" >&2
    elif [[ "$status" == 0 ]]; then
      # b1 O-R4 (#1603): the bytes reach the disk before the rename can make
      # them the live file, flushed as the owner. Best effort: a sync that
      # fails must not throw away a restore that is otherwise complete.
      as_folder_owner sync -- "$tmp" 2>/dev/null || true
      # mv -nT leaves the source in place when the target appeared in the
      # meantime (and, in newer coreutils, says so with exit 1).
      # #1902 L1: no rename once the lock is gone or could lapse during it,
      # and a lock lost while the rename ran fails the restore too.
      if compose_restore_lock_lost "$((owner_step_timeout + owner_step_grace))"; then
        compose_restore_lock_lost_line "$tmp" 0
        status=1
      else
        as_folder_owner mv -nT -- "$tmp" "$compose_file" || true
        if compose_restore_lock_lost; then
          landed=0
          [[ -e "$tmp" || -L "$tmp" ]] || ! is_regular_non_symlink_file "$compose_file" || landed=1
          compose_restore_lock_lost_line "$tmp" "$landed"
          status=1
        elif [[ "$owner_step_problem" == "timed out" ]]; then
          # #1873 X2: a rename is atomic, so a step stopped after it landed
          # leaves the temporary name gone and docker-compose.yml a regular
          # file (mv -nT never replaces one that appeared): that restore is
          # done. Anything else stays failed.
          if [[ -e "$tmp" || -L "$tmp" ]] || ! is_regular_non_symlink_file "$compose_file"; then
            status=1
          fi
        elif [[ -e "$tmp" || -L "$tmp" ]] || ! is_regular_non_symlink_file "$compose_file"; then
          printf 'Orbit repair: restore-compose-file: %s appeared while it was being restored (a file, a link or a folder), so the restored copy was not moved onto it.\n' "$compose_file" >&2
          status=1
        fi
      fi
    fi
  fi
  if [[ "$status" != 0 ]]; then
    as_folder_owner rm -f -- "$tmp" || true
    smtp_step_tmp=""
    release_compose_restore_lock
    return 1
  fi
  smtp_step_tmp=""
  release_compose_restore_lock
  # b1 O-R4: and the rename survives a power cut. Best effort, as the owner:
  # the file is already in place.
  as_folder_owner sync -- . 2>/dev/null || true
}

# --- restore-secret-placeholder (#2015) -------------------------------------
# Puts back the EMPTY oidc-client-secret file single sign-on off needs (the
# #2015 ruling, section 4; owner answer O1a, safe batch). Create-if-absent:
# the folder's owner makes an exclusive zero-byte temporary file, mode 600, in
# the secrets folder, then renames it with mv -nT, which never replaces
# anything. Every precondition is read fresh, never taken from the diagnosis;
# the first that fails stops it with nothing changed. Success is judged by the
# end state only. No backup, no restart: the container skips an empty file.
do_restore_secret_placeholder() {
  local path="$secrets_directory/oidc-client-secret" tmp mv_problem
  refuse_unless_owner_writes restore-secret-placeholder "$secrets_directory" || return 1
  if ! is_real_non_symlink_directory "$secrets_directory" || ! has_mode "$secrets_directory" 700; then
    printf 'Orbit repair: restore-secret-placeholder refused, nothing was changed: %s is not a real owner-only folder.\n' "$PWD/$secrets_directory" >&2
    return 1
  fi
  if ! placeholder_ok oidc-client-secret; then
    printf 'Orbit repair: restore-secret-placeholder refused, nothing was changed: .env-orbit now turns single sign-on on or names a client secret file, so an empty file would be wrong.\n' >&2
    return 1
  fi
  if [[ -e "$path" || -L "$path" ]]; then
    print_placeholder_appeared
    return 1
  fi
  smtp_owner_write . "$secrets_directory/.installing.XXXXXX" 600 "" true || return 1
  tmp="$smtp_step_tmp"
  # mv -nT leaves the temporary file in place when the name appeared in the
  # meantime (newer coreutils also exit 1), so only the end state counts.
  as_folder_owner mv -nT -- "$tmp" "$path" || true
  mv_problem="$owner_step_problem"
  if [[ -e "$tmp" || -L "$tmp" ]] || ! is_regular_non_symlink_file "$path" || [[ -s "$path" ]] || ! has_mode "$path" 600; then
    as_folder_owner rm -f -- "$tmp" || true
    smtp_step_tmp=""
    # A move stopped by its time limit has already said so (#1858 T5); only
    # a move that ran its course found something in the way.
    [[ "$mv_problem" == "timed out" ]] || print_placeholder_appeared
    return 1
  fi
  smtp_step_tmp=""
}

print_placeholder_appeared() {
  printf 'Orbit repair: restore-secret-placeholder: %s/oidc-client-secret appeared while it was being put back (a file, a link or a folder), so nothing was written over it.\n' "$PWD/$secrets_directory" >&2
}

# --- restore-transaction ----------------------------------------------------
#
# On any failure, every path already touched by this call is restored from
# this run's private recovery directory before returning 1; the staging
# directory is left in place for a future retry. On success, the staging
# directory is removed entirely and 0 is returned. See "Action
# implementations" above for the full rationale.
#
# #1872 V9: $touched holds only paths this call changed (see
# restore_transaction_fail), so an original that was never moved or removed
# is never removed here. When a path cannot be put back, the recovery folder
# is kept past exit (cleanup no longer knows it) and an "Orbit repair:" line
# names where the original is.
restore_transaction_self_restore() {
  local -a touched=("$@")
  local index path live_backup_path lost=0
  for ((index = ${#touched[@]} - 1; index >= 0; index--)); do
    path="${touched[index]}"
    live_backup_path="$recovery_dir/live/$path"
    if [[ -e "$live_backup_path" || -L "$live_backup_path" ]]; then
      if ! remove_repair_path "$path" ||
        ! as_folder_owner cp -a -- "$live_backup_path" "$path" 2>/dev/null; then
        printf 'Orbit repair: restore-transaction: %s could not be put back; its original is kept in %s.\n' \
          "$path" "$live_backup_path" >&2
        lost=1
      fi
    else
      remove_repair_path "$path" || true
    fi
  done
  if [[ "$lost" == 1 ]]; then
    printf 'Orbit repair: restore-transaction: the recovery folder %s was kept; copy what you need back from it, then remove it.\n' \
      "$recovery_dir" >&2
    recovery_dir=""
  fi
}

# restore_transaction_fail <path> <changed> [<touched>...] (#1872 V9): the
# self-restore after a failed step on <path>, which counts as changed only
# when <changed> is 1.
restore_transaction_fail() {
  local path="$1" changed="$2"
  shift 2
  if [[ "$changed" == 1 ]]; then
    restore_transaction_self_restore "$@" "$path"
  else
    restore_transaction_self_restore "$@"
  fi
}

# #1834 slice 4: true only when no engine transaction may be live: there is
# no .orbit-engine.lock, or it is a regular file older than the engine's own
# stale age (src/lib/deploy-lock.ts DEPLOY_LOCK_STALE_MS, ten minutes). The
# engine takes that lock with an exclusive create (O_EXCL) and reclaims it by
# age; it never uses flock, so the age rule is the real protection and the
# flock probe below adds none: it only notices some other process that
# happens to hold flock on the file. #1897: the lock is opened read-write
# only, never read-only, whoever runs repair, as the backup/restore lock is
# (#1890): a FIFO swapped in after the checks opens at once instead of
# waiting for a writer; stat must see a regular file just before the open,
# and the descriptor must be that file (same device, inode and change time).
# A lock that will not open read-write, or that is not that file, leaves
# $engine_lock_problem `unwritable`, and the caller refuses the action.
readonly engine_lock_path=".orbit-engine.lock"
readonly engine_lock_stale_seconds=600
engine_lock_problem=""
# #1915 O-S3 (re-ruled, note 66800): the lock was there at the first check,
# so an open that sees another file means the lock changed in between (an
# install or update just started or finished). Repair never removes the
# file: an install's fresh lock looks the same as an empty one repair's open
# created (same inode, empty, one link), and removing it could let two
# installs write at once. own_created_lock fixes its mode and owner, the run
# refuses as unwritable, and the refusal tells the operator what to check;
# the engine's own stale rule clears an empty lock after ten minutes.
engine_lock_idle() {
  local fd="" mtime now status=0 before opened
  engine_lock_problem=""
  lock_own_problem=""
  [[ -e "$engine_lock_path" || -L "$engine_lock_path" ]] || return 0
  if [[ -L "$engine_lock_path" || ! -f "$engine_lock_path" || ! -r "$engine_lock_path" ]]; then
    engine_lock_shape
    return 1
  fi
  mtime="$(stat -c %Y -- "$engine_lock_path" 2>/dev/null)" && now="$(date +%s)" || return 1
  ((now - mtime > engine_lock_stale_seconds)) || return 1
  if command -v flock >/dev/null 2>&1; then
    before="$(stat -c '%d:%i %F %.9Z' -- "$engine_lock_path" 2>/dev/null)" || before=""
    { exec {fd}<>"$engine_lock_path"; } 2>/dev/null || fd=""
    case "${before#* }" in
      "regular file "* | "regular empty file "*) ;;
      *) before="" ;;
    esac
    opened=""
    [[ -z "$fd" ]] || opened="$(stat -L -c '%d:%i %F %.9Z' -- "/dev/fd/$fd" 2>/dev/null)" || opened=""
    if [[ -z "$fd" || -z "$before" || "$opened" != "$before" ]]; then
      if [[ -n "$fd" && "$opened" != "$before" ]]; then
        own_created_lock "$fd" "$engine_lock_path"
        [[ -z "$before" ]] || lock_own_problem+="; the lock changed while repair was checking it (an install or update just started or finished), so the file now there may be an empty one repair's open created; if no install or update is running and $engine_lock_path is empty, remove it yourself, or the next install waits up to 10 minutes on it"
      fi
      [[ -z "$fd" ]] || exec {fd}<&-
      engine_lock_problem=unwritable
      return 1
    fi
    flock -n "$fd" >/dev/null 2>&1 || status=$?
    exec {fd}<&-
    [[ "$status" == 0 ]] || return 1
  fi
  return 0
}

# #1990 L2: the kinds of lock that waiting does not clear. engine_lock_shape
# sets $engine_lock_problem to `link`, `not-file` or `unreadable`, or empties
# it; engine_lock_shape_words says that kind and what to check, to follow the
# lock's name. An install may still be running, so neither says to delete it.
engine_lock_shape() {
  engine_lock_problem=""
  if [[ -L "$engine_lock_path" ]]; then
    engine_lock_problem=link
  elif [[ -e "$engine_lock_path" && ! -f "$engine_lock_path" ]]; then
    engine_lock_problem=not-file
  elif [[ -e "$engine_lock_path" && ! -r "$engine_lock_path" ]]; then
    engine_lock_problem=unreadable
  fi
}
engine_lock_shape_words() {
  local what kind next="once nothing is running, move it out of this folder"
  case "$engine_lock_problem" in
    link) what="is a symbolic link, which Orbit never makes" ;;
    not-file)
      kind="$(stat -c %F -- "$engine_lock_path" 2>/dev/null)" || kind="kind unknown"
      what="is not a regular file (${kind}), which Orbit never makes"
      ;;
    *)
      what="cannot be read by this account"
      next="once nothing is running, run Repair as the account that owns it or as root, or make it readable and writable by this account"
      ;;
  esac
  printf '%s, so Repair cannot tell whether an install or update is running. Waiting alone does not clear it. Check that no install or update is running, and look at it with ls -ld %s; %s. Then run Repair again.' \
    "$what" "$engine_lock_path" "$next"
}

# #1990: restore-transaction's refusal when engine_lock_idle said no for any
# reason but `unwritable`, which has its own line.
print_engine_lock_busy() {
  if [[ "$engine_lock_problem" == link || "$engine_lock_problem" == not-file || "$engine_lock_problem" == unreadable ]]; then
    printf 'Orbit repair: refusing restore-transaction; the engine lock %s %s Nothing was changed.\n' \
      "$engine_lock_path" "$(engine_lock_shape_words)" >&2
    return 0
  fi
  printf 'Orbit repair: refusing restore-transaction; the engine lock %s is held or was written less than 10 minutes ago, so an install or update may be running. Wait for it to finish, then run Repair again. Nothing was changed.\n' \
    "$engine_lock_path" >&2
}

# #1834 slice 4: the modes and types of a tree's entries, one line each,
# sorted, for comparing a saved folder with its live one. The pipeline fails
# when any part of it does (pipefail, #1897). With `live`, as root, the
# listing runs as the folder's owner (as_folder_owner: the owner-step
# timeout), and root reads at most $owner_read_cap bytes of it under the
# same limit plus the grace; more is refused (#1897 T1).
# shellcheck disable=SC2016 # expanded by the child bash
readonly tree_modes_script='set -o pipefail; cd -- "$1" && find . -mindepth 1 -printf "%P %y %m\n" | LC_ALL=C sort'
restore_transaction_tree_modes() {
  local out status=0
  if [[ "${2:-}" != live || "$(id -u)" != 0 ]]; then
    (set -o pipefail && cd -- "$1" && find . -mindepth 1 -printf '%P %y %m\n' | LC_ALL=C sort)
    return $?
  fi
  out="$(set -o pipefail
    as_folder_owner --pipe bash -c "$tree_modes_script" tree-modes "$1" </dev/null |
      LC_ALL=C timeout -k 1 "$((owner_step_timeout + owner_step_grace))" head -c "$((owner_read_cap + 1))")" || status=$?
  # The size first: a flood also fails the pipeline, and the line says why.
  if (("$(LC_ALL=C; printf '%s' "${#out}")" > owner_read_cap)); then
    printf "Orbit repair: %s: what the step tree-modes printed as the deployment folder's owner is too large (over 1 MiB), so it was not used.\n" "$owner_action" >&2 || true
    return 1
  fi
  [[ "$status" == 0 ]] || return 1
  printf '%s\n' "$out"
}

# #1834 slice 4: true only when a restore would change nothing: the staging
# folder saved at least one original, and every path on the fixed allowlist
# either exists on neither side or exists on both with the same type, mode
# and bytes (a folder entry by entry). A live path with no saved original
# was created by the transaction, so it is not a match. Symlinks on either
# side, or a symlinked parent, never match.
restore_transaction_originals_match_live() {
  local staging_root="$1" path backup_path saved=0 had_backup have_live backup_sum live_sum backup_modes live_modes
  for path in "${restore_transaction_paths[@]}"; do
    backup_path="$staging_root/rollback/original/$path"
    had_backup=0
    [[ -e "$backup_path" || -L "$backup_path" ]] && had_backup=1
    have_live=0
    [[ -e "$path" || -L "$path" ]] && have_live=1
    [[ "$had_backup" == "$have_live" ]] || return 1
    [[ "$had_backup" == 1 ]] || continue
    saved=1
    [[ ! -L "$backup_path" && ! -L "$path" && ! -L "$(dirname -- "$path")" ]] || return 1
    backup_modes="$(stat -c %a -- "$backup_path")" && live_modes="$(stat -c %a -- "$path")" && [[ -n "$backup_modes" && "$backup_modes" == "$live_modes" ]] || return 1
    if [[ -f "$backup_path" ]]; then
      # #1875 W3: as root, both sides through the bounded read and a
      # SHA-256 compare (never CRC32, which the folder's owner can forge);
      # a failed read is never "the same". Not root, an exact cmp.
      [[ -f "$path" ]] || return 1
      if [[ "$(id -u)" == 0 ]]; then
        backup_sum="$(folder_file_checksum "$backup_path")" || return 1
        live_sum="$(folder_file_checksum "$path")" || return 1
        [[ -n "$backup_sum" && "$backup_sum" == "$live_sum" ]] || return 1
      else
        cmp -s -- "$backup_path" "$path" || return 1
      fi
    elif [[ -d "$backup_path" ]]; then
      [[ -d "$path" ]] || return 1
      # #1887 R1: as root, `diff -r` runs as the folder's owner
      # (as_folder_owner: the owner-step timeout, its stderr capped and
      # shown), never as root over the owner's tree; a time-out, a stop,
      # an unreadable entry or any error is "cannot check", never "same".
      # Not root, as it was.
      if [[ "$(id -u)" == 0 ]]; then
        as_folder_owner diff -r --no-dereference -q -- "$backup_path" "$path" || return 1
      else
        diff -r --no-dereference -q -- "$backup_path" "$path" >/dev/null 2>&1 || return 1
      fi
      # #1897 T1: a listing that fails is "cannot check", never "same".
      backup_modes="$(restore_transaction_tree_modes "$backup_path")" || return 1
      live_modes="$(restore_transaction_tree_modes "$path" live)" || return 1
      [[ "$backup_modes" == "$live_modes" ]] || return 1
    else
      return 1
    fi
  done
  [[ "$saved" == 1 ]]
}

# #2010 case P: true only when every file, folder and entry an unverified
# copy holds under the fixed allowlist exists in the deployment folder at the
# same place with the same type, mode and bytes. What the folder has and the
# copy lacks is ignored, so a copy holding none of the paths matches. A link
# on either side, a path through a linked parent, or a read that fails or
# runs out of time never matches. The limits are those of
# restore_transaction_originals_match_live: a held file as root through the
# bounded read, a held folder's bytes compared as the folder's owner in one
# owner step, its listing through restore_transaction_tree_modes.
# shellcheck disable=SC2016 # expanded by the child bash
readonly copy_bytes_script='set -o pipefail; cd -- "$1" && find . -mindepth 1 -type f -print0 | { while IFS= read -r -d "" f; do cmp -s -- "$f" "$2/$f" || exit 1; done; }'
restore_transaction_copy_matches_live() {
  local staging_root="$1" path backup_path backup_sum live_sum backup_modes live_modes
  for path in "${restore_transaction_paths[@]}"; do
    backup_path="$staging_root/rollback/original/$path"
    [[ -e "$backup_path" || -L "$backup_path" ]] || continue
    [[ -e "$path" || -L "$path" ]] || return 1
    [[ ! -L "$backup_path" && ! -L "$path" && ! -L "$(dirname -- "$path")" && ! -L "$(dirname -- "$backup_path")" ]] || return 1
    backup_modes="$(stat -c %a -- "$backup_path")" && live_modes="$(stat -c %a -- "$path")" && [[ -n "$backup_modes" && "$backup_modes" == "$live_modes" ]] || return 1
    if [[ -f "$backup_path" ]]; then
      [[ -f "$path" ]] || return 1
      if [[ "$(id -u)" == 0 ]]; then
        backup_sum="$(folder_file_checksum "$backup_path")" || return 1
        live_sum="$(folder_file_checksum "$path")" || return 1
        [[ -n "$backup_sum" && "$backup_sum" == "$live_sum" ]] || return 1
      else
        cmp -s -- "$backup_path" "$path" || return 1
      fi
    elif [[ -d "$backup_path" ]]; then
      [[ -d "$path" ]] || return 1
      backup_modes="$(restore_transaction_tree_modes "$backup_path")" || return 1
      live_modes="$(restore_transaction_tree_modes "$path" live)" || return 1
      # Only folders and regular files in the copy; a link, or a name the
      # listing splits, is never a match.
      [[ -z "$backup_modes" ]] || ! LC_ALL=C grep -Evq ' [fd] [0-7]+$' <<<"$backup_modes" || return 1
      [[ -z "$(LC_ALL=C comm -23 <(printf '%s\n' "$backup_modes") <(printf '%s\n' "$live_modes"))" ]] || return 1
      as_folder_owner bash -c "$copy_bytes_script" copy-bytes "$PWD/$backup_path" "$PWD/$path" || return 1
    else
      return 1
    fi
  done
  return 0
}

# #1876 O-R3: rename to a tombstone, then delete. Renames the staging folder
# $1, in place, to `.orbit-repair-discard.<same suffix>` (one atomic step, so
# a kill part way through the removal never leaves a half-emptied folder that
# the next run reads as an interrupted install), then removes that name. The
# rename refuses to replace anything already there; if it fails nothing is
# deleted. Both steps are the folder owner's (#1872). Nothing else in this
# script reads a `.orbit-repair-discard.*`; remove_leftover_discards clears
# one a killed run left behind.
discard_staging_root() {
  local staging_root="$1" discard
  discard=".orbit-repair-discard.${staging_root#.orbit-install-staging.}"
  if [[ -e "$discard" || -L "$discard" ]]; then
    printf 'Orbit repair: %s could not be removed: %s is in the way of setting it aside; once Orbit is working, remove %s, then run Repair again.\n' "$(clean_name "$staging_root")" "$(clean_name "$discard")" "$(clean_name "$discard")" >&2
    return 1
  fi
  # #1915 O-S2: a rename is atomic, so a step stopped after it landed leaves
  # the staging name gone and the discard name a real folder: that rename is
  # done (as the compose restore's #1873 X2). Anything else stays failed.
  if ! as_folder_owner mv -n -T -- "$staging_root" "$discard"; then
    [[ "$owner_step_problem" == "timed out" ]] || return 1
  fi
  [[ ! -e "$staging_root" && ! -L "$staging_root" ]] || return 1
  is_real_non_symlink_directory "$discard" || return 1
  as_folder_owner rm -rf -- "$discard"
}

do_restore_transaction() {
  local -a staging_matches=()
  local staging_root live_secret_path live_secret_backup_path committed_without_original lock_idle=0 status=0

  # #1872 V1/V2: as root in a folder another user owns, every folder, copy,
  # move and removal below is the owner's (as_folder_owner): the recovery
  # folder and its copies, the dated backup, the restore copies and the
  # staging folder's rename and removal (discard_staging_root). Root only
  # reads and compares.
  refuse_unless_owner_writes restore-transaction || return 1

  shopt -s nullglob dotglob
  staging_matches=(.orbit-install-staging.*)
  shopt -u nullglob dotglob
  [[ ${#staging_matches[@]} -eq 1 ]] || return 1
  staging_root="${staging_matches[0]}"

  is_real_non_symlink_directory "$staging_root" || return 1
  # #1988 ruling Q: a copy of the originals that was stopped part way is
  # never restored from (original.partial is never read). With no engine
  # running, the folder is removed and no managed path is changed.
  if staging_unfinished_copy "$staging_root"; then
    if engine_lock_idle; then
      discard_staging_root "$staging_root" || return 1
      printf 'Orbit repair: removed %s; no install is running and it held only an unfinished copy made before any file was changed, so there was nothing to restore.\n' "$(clean_name "$staging_root")" >&2
      return 0
    fi
    if [[ "$engine_lock_problem" == unwritable ]]; then
      printf "Orbit repair: refusing restore-transaction; repair can't check whether an install is running: the engine lock at %s could not be opened for writing by the user running repair (repair opens it read-write so that the open can never wait, and only as the regular file it checked); make sure no install or update is running, then run repair as root or as the deployment folder's owner, or make the lock file writable for the user running repair%s.\n" \
        "$engine_lock_path" "$lock_own_problem" >&2
    else
      print_engine_lock_busy
    fi
    return 1
  fi
  is_real_non_symlink_directory "$staging_root/rollback" || return 1
  has_mode "$staging_root/rollback" 700 || return 1
  # #1985: an update's commit writes the committed marker and then moves
  # rollback/original into the update's own folder, so an update killed
  # after its commit and before its clean-up leaves a committed staging
  # folder with no rollback/original. It holds nothing to restore from.
  committed_without_original=0
  if [[ ! -e "$staging_root/rollback/original" && ! -L "$staging_root/rollback/original" &&
    -f "$staging_root/committed" && ! -L "$staging_root/committed" ]]; then
    committed_without_original=1
  else
    is_real_non_symlink_directory "$staging_root/rollback/original" || return 1
    has_mode "$staging_root/rollback/original" 700 || return 1
  fi

  # #2010: a copy with no completion sign, left by an older release or by a
  # run stopped just before the sign, is never restored from. With no engine
  # running: P (every file it holds
  # matches the one in the folder) removes the folder; U (anything else)
  # refuses with nothing changed. A sign that is not a regular file proves
  # nothing either way, and nothing is done. No managed path is ever
  # changed, removed or moved aside here.
  if [[ "$committed_without_original" != 1 && ! -e "$staging_root/committed" && ! -L "$staging_root/committed" ]]; then
    if staging_copy_unverified "$staging_root"; then
      if ! engine_lock_idle; then
        if [[ "$engine_lock_problem" == unwritable ]]; then
          printf "Orbit repair: refusing restore-transaction; repair can't check whether an install is running: the engine lock at %s could not be opened for writing by the user running repair (repair opens it read-write so that the open can never wait, and only as the regular file it checked); make sure no install or update is running, then run repair as root or as the deployment folder's owner, or make the lock file writable for the user running repair%s.\n" \
            "$engine_lock_path" "$lock_own_problem" >&2
        else
          print_engine_lock_busy
        fi
        return 1
      fi
      if restore_transaction_copy_matches_live "$staging_root"; then
        discard_staging_root "$staging_root" || return 1
        printf 'Orbit repair: removed %s; no install is running and every file in its copy matches the one in this folder, so there was nothing to restore. The copy is not marked as whole (an older release never marked one, and a run stopped just before the mark leaves one unmarked), so no file missing from the copy was touched.\n' "$(clean_name "$staging_root")" >&2
        return 0
      fi
      printf 'Orbit repair: refusing restore-transaction; %s was left by an install or update that was stopped. Its copy of the previous files is not marked as whole (an older release never marked one, and a run stopped just before the mark leaves one unmarked), so the copy may be incomplete. Nothing was restored and nothing was changed.\n' "$(clean_name "$staging_root")" >&2
      printf 'Orbit repair: if Orbit is working, or you only want to update, move %s out of this folder and run the update again. To get a file back as it was, copy it by hand from %s/rollback/original. Keep the folder until Orbit is working.\n' "$(clean_name "$staging_root")" "$(clean_name "$staging_root")" >&2
      return 1
    fi
    staging_copy_signed "$staging_root" || return 1
  fi

  # #1834 slice 4: with no engine transaction live, a staging folder whose
  # restore would change nothing (committed or not) is removed rather than
  # refused, and so is a committed one with nothing to restore from (#1985);
  # anything else falls through to the refusals and the restore. The lock is
  # checked once here: another check would clear $engine_lock_problem.
  ! engine_lock_idle || lock_idle=1
  if [[ "$committed_without_original" == 1 && "$lock_idle" == 1 ]]; then
    discard_staging_root "$staging_root" || return 1
    printf 'Orbit repair: removed %s; no install is running and it was left by an update that had already committed its files, so it held nothing to restore.\n' "$(clean_name "$staging_root")" >&2
    return 0
  fi
  if [[ "$committed_without_original" != 1 && "$lock_idle" == 1 ]] && restore_transaction_originals_match_live "$staging_root"; then
    discard_staging_root "$staging_root" || return 1
    printf 'Orbit repair: removed %s; no install is running and restoring from it would change nothing (every saved file matches the live one).\n' "$(clean_name "$staging_root")" >&2
    return 0
  fi
  if [[ "$engine_lock_problem" == unwritable ]]; then
    printf "Orbit repair: refusing restore-transaction; repair can't check whether an install is running: the engine lock at %s could not be opened for writing by the user running repair (repair opens it read-write so that the open can never wait, and only as the regular file it checked); make sure no install or update is running, then run repair as root or as the deployment folder's owner, or make the lock file writable for the user running repair%s.\n" \
      "$engine_lock_path" "$lock_own_problem" >&2
    return 1
  fi

  # install.sh writes $staging_root/committed the moment its own transaction
  # commits (immediately before the long image-pull/health-wait phase — see
  # its own comment there). A staging directory bearing that marker was left
  # behind by an install that already succeeded, not an interrupted one, so
  # restoring from it would silently revert a completed update/rotation back
  # to the pre-update files (issue #383 finding 2). Refuse loudly instead of
  # guessing: this is exactly the kind of leftover a human operator must
  # look at, not something this script may ever act on automatically.
  if [[ -e "$staging_root/committed" ]]; then
    printf 'Orbit repair: refusing restore-transaction; %s is marked committed by a completed install.\n' \
      "$(clean_name "$staging_root")" >&2
    printf 'Orbit repair: this staging directory was left behind after installation already succeeded; restoring from it would revert that update. Remove it manually once you have confirmed the current deployment is correct.\n' >&2
    return 1
  fi

  # #1990 L5: never restore beside a run that may be live.
  if [[ "$lock_idle" != 1 ]]; then
    print_engine_lock_busy
    return 1
  fi

  # O2-S1: .env-orbit and .orbit-secrets hold the deployment's LIVE
  # credentials, unlike every other path in restore_transaction_paths —
  # restoring them from an install-staging snapshot is never "safe" the
  # way a managed-file restore is, however old or however it got left
  # behind. Before anything is touched, and only when this staging snapshot
  # actually carries a backup of one of them: never run unattended. This
  # finding fires precisely because `--safe-only`'s non-interactive
  # automation path (confirm_safe_batch) proceeds with no prompt at all; a
  # live-secret restore must have a real confirmation channel (a human at a
  # controlling terminal, or an explicit ORBIT_REPAIR_PROMPTS=machine
  # caller) before it may run, exactly like the dangerous batch's own
  # "never automatable" rule. (A "snapshot older than the live file"
  # refusal was tried and withdrawn: an interrupted install has by
  # construction rewritten the live file after snapshotting it, so that
  # rule refused the one case this restore exists for; the live copy is
  # kept beside the restored one below instead.)
  for live_secret_path in .env-orbit .orbit-secrets; do
    live_secret_backup_path="$staging_root/rollback/original/$live_secret_path"
    [[ -e "$live_secret_backup_path" || -L "$live_secret_backup_path" ]] || continue

    if [[ "$interactive" != 1 && "$machine_prompts" != 1 ]]; then
      printf 'Orbit repair: refusing restore-transaction; %s would restore the live %s from an install-staging snapshot.\n' \
        "$(clean_name "$staging_root")" "$live_secret_path" >&2
      printf 'Orbit repair: this is never automatic; re-run with a controlling terminal, or ORBIT_REPAIR_PROMPTS=machine, to confirm it explicitly.\n' >&2
      return 1
    fi
  done

  # #1990 L5: the lock is held while files move, so that no install, update or
  # configuration change starts in between. The copy is read again under it:
  # a run that ended since the check above may have committed or removed it.
  if ! repair_engine_lock_take; then
    engine_lock_shape
    if [[ -n "$engine_lock_problem" ]]; then
      print_engine_lock_busy
    elif [[ ! -e "$engine_lock_path" && ! -L "$engine_lock_path" ]]; then
      # #1990 L10: no lock stands, so no other run took it.
      printf 'Orbit repair: refusing restore-transaction; the engine lock %s could not be made: the disk may be full or read-only, or may not support hard links. Nothing was changed.\n' \
        "$engine_lock_path" >&2
    else
      printf 'Orbit repair: refusing restore-transaction; the engine lock %s could not be taken, so an install or update may be running. Wait for it to finish, then run Repair again. Nothing was changed.\n' \
        "$engine_lock_path" >&2
    fi
    return 1
  fi
  if [[ -e "$staging_root/committed" ]] || ! staging_copy_signed "$staging_root"; then
    printf 'Orbit repair: refusing restore-transaction; %s changed while Repair was checking it. Nothing was changed. Run Repair again to see it.\n' \
      "$(clean_name "$staging_root")" >&2
    status=1
  else
    restore_transaction_put_back "$staging_root" || status=1
  fi
  repair_engine_lock_release
  return "$status"
}

# restore_transaction_put_back <staging folder>: do_restore_transaction's
# restore, after its refusals and under the engine lock.
restore_transaction_put_back() {
  local -a touched=()
  local staging_root="$1" path parent backup_path live_backup_path had_backup have_live dated_backup_path changed

  ensure_recovery_dir || return 1

  for path in "${restore_transaction_paths[@]}"; do
    parent="$(dirname -- "$path")"
    # Never operate on a path through a symlinked parent directory, exactly
    # like install.sh's own rollback_transaction.
    if [[ "$parent" != "." && -L "$parent" ]]; then
      restore_transaction_self_restore "${touched[@]}"
      return 1
    fi

    backup_path="$staging_root/rollback/original/$path"
    had_backup=0
    [[ -e "$backup_path" || -L "$backup_path" ]] && had_backup=1
    if [[ "$had_backup" == 1 && -L "$backup_path" ]]; then
      # A symlinked backup entry is not trustworthy staged content.
      restore_transaction_self_restore "${touched[@]}"
      return 1
    fi

    have_live=0
    [[ -e "$path" || -L "$path" ]] && have_live=1

    # Nothing existed before the interrupted transaction and nothing
    # exists now: no action needed for this path.
    [[ "$have_live" == 0 && "$had_backup" == 0 ]] && continue

    if [[ "$have_live" == 1 ]]; then
      live_backup_path="$recovery_dir/live/$path"
      as_folder_owner mkdir -p -- "$(dirname -- "$live_backup_path")" || {
        restore_transaction_self_restore "${touched[@]}"
        return 1
      }
      as_folder_owner cp -a -- "$path" "$live_backup_path" || {
        restore_transaction_self_restore "${touched[@]}"
        return 1
      }
    fi

    # #1872 V9: $path joins $touched once it is changed; a failed or
    # timed-out step that left it as it was keeps it out, so the
    # self-restore never removes an unchanged original.
    if [[ "$have_live" == 1 ]]; then
      if [[ "$path" == .env-orbit || "$path" == .orbit-secrets ]]; then
        # O2-S1: never delete the live copy of a secret — move it to a
        # dated backup beside it instead, so it survives even after this
        # run's private $recovery_dir is cleaned up at exit. The recovery
        # copy above (cp -a into $recovery_dir/live) is for this action's
        # own mid-transaction self-restore only; this is the operator's
        # durable one.
        dated_backup_path="${path}.pre-restore.$(date -u +%Y%m%dT%H%M%SZ)"
        if [[ -e "$dated_backup_path" || -L "$dated_backup_path" ]]; then
          restore_transaction_self_restore "${touched[@]}"
          return 1
        fi
        # A rename either happened or did not: changed only if the dated
        # name now exists.
        as_folder_owner mv -- "$path" "$dated_backup_path" || {
          changed=0
          [[ ! -e "$dated_backup_path" && ! -L "$dated_backup_path" ]] || changed=1
          restore_transaction_fail "$path" "$changed" "${touched[@]}"
          return 1
        }
      else
        # rm -f of a file or link is all or nothing; a folder may be half gone.
        remove_repair_path "$path" || {
          changed=1
          [[ ! -L "$path" && ( ! -e "$path" || -d "$path" ) ]] || changed=0
          restore_transaction_fail "$path" "$changed" "${touched[@]}"
          return 1
        }
      fi
    fi
    touched+=("$path")

    if [[ "$had_backup" == 1 ]]; then
      # cp, not mv: the staged backup stays intact in case a later path in
      # this same action fails and the whole action must self-restore.
      as_folder_owner cp -a -- "$backup_path" "$path" || {
        restore_transaction_self_restore "${touched[@]}"
        return 1
      }
    fi
    # had_backup == 0 && have_live == 1: this path did not exist before the
    # interrupted transaction, so it must have been created by it; it has
    # already been removed above, mirroring install.sh's own rollback
    # removal loop.
  done

  discard_staging_root "$staging_root" || return 1
  return 0
}

# --- restore-transaction (configuration-migration-interrupted boundary) -----
#
# ADR-0014 decision 7: extends restore-transaction to a second, unrelated
# boundary — configuration.sh's own `.orbit-config.rollback` copy — rather
# than adding a new action class. A separate function, not a branch inside
# do_restore_transaction above, because the two boundaries share nothing
# beyond the action-class name: this one restores exactly one fixed literal
# path (never anything enumerated from disk), and configuration.sh's own
# migrate_file() already wrote the rollback content, so there is no staging
# tree to walk.
#
# Discipline mirrors do_restore_transaction exactly: re-verify (TOCTOU-safe)
# immediately before touching anything; refuse a symlinked parent directory
# on either side and a symlinked rollback file; back up the current live
# .env-orbit into this run's private recovery directory before it is
# touched (its own one, owner_recovery_dir, #1857 S4); on any failure report failed, leaving both .env-orbit and the
# rollback copy exactly as they were for a future retry; on full success,
# remove the rollback copy (mirroring do_restore_transaction's own
# staging-directory removal) and report done.
#
# Unlike do_restore_transaction's remove-then-cp replacement, this action
# writes the new content to a same-directory temporary file first and
# renames it onto .env-orbit — an atomic same-filesystem rename, matching
# configuration.sh's own migrate_file() write pattern, so .env-orbit is
# never observably absent or partially written.
#
# #1857 S4: as root in a folder another user owns, every file and folder
# this action makes or replaces there is made by that owner (as_folder_owner,
# smtp_owner_write): the recovery folder and its evidence copy, the staged
# file and its rename, and the removal of the rollback copy. Root only reads
# the rollback copy (smtp_read_file, never through a link), after the owner
# checks of check_folder_owner.
do_restore_configuration_rollback() {
  local rollback_path="${environment_file}${configuration_rollback_suffix}"
  local parent staged

  is_regular_non_symlink_file "$rollback_path" || return 1
  has_mode "$rollback_path" 600 || return 1

  parent="$(dirname -- "$environment_file")"
  [[ "$parent" == "." || ! -L "$parent" ]] || return 1
  parent="$(dirname -- "$rollback_path")"
  [[ "$parent" == "." || ! -L "$parent" ]] || return 1

  if [[ "$(id -u)" == 0 ]] && ! check_folder_owner; then
    printf 'Orbit repair: restore-transaction refused, nothing was changed: %s.\n' "$owner_refusal" >&2
    return 1
  fi

  ensure_owner_recovery_dir || return 1

  if [[ -e "$environment_file" || -L "$environment_file" ]]; then
    as_folder_owner mkdir -p -- "$(dirname -- "$owner_recovery_dir/live/$environment_file")" || return 1
    as_folder_owner cp -a -- "$environment_file" "$owner_recovery_dir/live/$environment_file" || return 1
  fi

  # No branch below calls restore_transaction_self_restore, deliberately.
  # None of them can have changed .env-orbit: the new content is assembled in
  # a separate temporary file, and the only write to .env-orbit is a
  # same-filesystem rename, which either succeeds or leaves the target
  # exactly as it was. Self-restoring an untouched path is not free — that
  # helper removes the path first and then copies the backup back, swallowing
  # a failure of the copy — so calling it here could delete a file this
  # action never modified. The backup above is still taken: it is the
  # operator's evidence in the one case that does end with .env-orbit
  # changed and the action reporting failed, the rollback-copy removal below.
  smtp_owner_write . "${environment_file}.repair-restore.XXXXXX" 600 "" smtp_read_file "$rollback_path" || return 1
  staged="$smtp_step_tmp"
  # b1 O-R4 (#1603): flushed before the rename, and the folder after it, both
  # as the owner. Both best effort: a failing sync must not stop the rollback.
  as_folder_owner sync -- "$staged" 2>/dev/null || true
  # #1915 O-R2: a rename is atomic, so a step stopped after it landed leaves
  # the staged name gone and .env-orbit a regular file: that restore is done
  # (as the compose restore's #1873 X2). Anything else stays failed.
  if ! as_folder_owner mv -fT -- "$staged" "$environment_file"; then
    if [[ "$owner_step_problem" != "timed out" || -e "$staged" || -L "$staged" ]] ||
      ! is_regular_non_symlink_file "$environment_file"; then
      as_folder_owner rm -f -- "$staged" || true
      smtp_step_tmp=""
      return 1
    fi
  fi
  smtp_step_tmp=""
  as_folder_owner sync -- . 2>/dev/null || true

  as_folder_owner rm -f -- "$rollback_path" || return 1
  return 0
}

# --- restart-services --------------------------------------------------------
#
# Both finding classes this action resolves only ever target this
# deployment's orbit-app container (see check_application_container above),
# so the service name is fixed here; $1 is accepted only for call-site
# symmetry with the other do_* functions and documentation purposes.
do_restart_services() {
  restart_compose_service orbit-app
}

# Restarts one Compose service of this deployment by container id, memoised
# per service. Split out of do_restart_services so the rotation can also
# restart the database (see do_restart_services_after_rotation, #629);
# do_restart_services keeps its own contract unchanged.
restart_compose_service() {
  local service="$1"
  local container_ids="" container_id=""

  if [[ -n "${service_restart_result[$service]:-}" ]]; then
    [[ "${service_restart_result[$service]}" == "done" ]]
    return $?
  fi

  if [[ -z "$project" || "$docker_available" != 1 ]]; then
    service_restart_result[$service]=failed
    return 1
  fi

  container_ids="$(timeout "$docker_probe_timeout" docker ps -a \
    --filter "label=com.docker.compose.project=$project" \
    --filter "label=com.docker.compose.service=$service" \
    --format '{{.ID}}' 2>/dev/null || true)"
  if [[ -n "$container_ids" && "$container_ids" != *$'\n'* && "$container_ids" =~ ^[0-9a-f]{12,64}$ ]]; then
    container_id="$container_ids"
  fi
  if [[ -z "$container_id" ]]; then
    service_restart_result[$service]=failed
    return 1
  fi

  if timeout "$docker_restart_timeout" docker restart "$container_id" >/dev/null 2>&1; then
    service_restart_result[$service]="done"
    return 0
  fi
  service_restart_result[$service]=failed
  return 1
}

# --- retire-smtp-lines (#1817) ------------------------------------------------
#
# The same one-shot migration install.sh --update completes (see its "retiring
# the SMTP lines" section; repair.sh is standalone, so this is a same-shape
# copy): gated on Orbit's own done-marker, each step idempotent, every file
# written to a temporary file beside it and renamed over it, and the step
# record .orbit-smtp-retirement saying how far a retirement got, so a crash
# between steps resumes on the next run of either tool. Order: copy the
# lines the rewrite removes from .env-orbit (never SMTP_PASSWORD= or any
# other line) and the overlay into an undo copy,
# orbit-install-backups/<stamp>-repair/ (mode 700, named on stderr), rewrite .env-orbit
# without the SMTP_* keys and the overlay's COMPOSE_FILE entry (refused with
# no change when .env-orbit changed after it was read), `up -d --no-build`,
# wait until Orbit answers the done-marker again, then delete the overlay and
# .orbit-secrets/smtp-password. The secret is deleted, never copied (owner
# decision, 2026-11-13): it cannot be rolled back, and the plan says so.
# Then the done-marker is asked again (#1834, owner decision 10a): usable,
# the undo copy, its folder when empty, and the record go; otherwise they
# stay and one line names the copy, and the next run asks again. Run as root
# in a folder another user owns, every file it leaves behind belongs to the
# deployment folder's owner (#1844): every create, write, chmod, rename and
# removal under the folder runs as that owner through setpriv
# (as_folder_owner, #1848 FIX-S1), so a symlink they plant reaches only what
# they could already write. The child runs with that owner's own primary
# group from the user database and their own supplementary groups
# (--init-groups, as su does), never the folder's group, in a new session
# with no controlling terminal (setsid), stdin and stdout from and to
# /dev/null (the owner-write script's are the pipes repair feeds and checks),
# stderr to a 4 KiB pipe root prints on failure, a cleared environment, and
# every other descriptor closed, the held lock's included. That includes the backup/restore lock: a missing
# backups folder or lock file is made as the owner (wherever ORBIT_BACKUP_DIR
# points), and root only opens the existing lock (read-write only, never
# read-only, #1873 X3, #1890) and takes flock on it. Root
# reads, decides and runs docker; it creates, writes, chmods, renames and
# removes nothing under the folder, so never through a symlink. In a
# root-owned folder root writes directly. Either way a .orbit-secrets or its
# secret file, an orbit-install-backups, an undo folder to adopt or the one
# the step record names that belongs to anyone but the user whose files the
# run makes is refused, named, before anything is written. Every file goes to
# a name root chooses, which the owner creates exclusively (dd conv=excl,
# #1873 X1), and is renamed into place. Root in a folder it does
# not own refuses, nothing changed, without setpriv or setsid, or when the
# owner has no user-database entry.
readonly smtp_retirement_record=".orbit-smtp-retirement"
# Written into the undo copy's folder before the copy, naming that folder, so
# a run killed before the step record leaves a copy the next run can adopt
# (#1834 slice 4); a dated folder without it is never taken for one.
readonly smtp_copy_marker=".orbit-smtp-undo"
readonly smtp_secret_file=".orbit-secrets/smtp-password"
readonly smtp_overlay_file="docker-compose.mail.yml"
readonly mail_sending_status_timeout=30s
readonly smtp_retirement_ready_seconds=120

# smtp_env_rewrite <retire|backup> < .env-orbit > copy — install.sh's, byte for
# byte: retire drops the SMTP_* keys (src/lib/config-contract.ts's list) and
# the overlay's COMPOSE_FILE entry; backup keeps only the lines retire drops
# or rewrites, never SMTP_PASSWORD= (#1834).
# Exits 3 when a COMPOSE_FILE line naming the overlay is not a plain
# colon-separated list or would be left empty.
smtp_env_rewrite() {
  awk -v mode="$1" '
    BEGIN { keys["SMTP_HOST"]; keys["SMTP_PORT"]; keys["SMTP_SECURITY"]; keys["SMTP_USER"]
            keys["SMTP_PASSWORD"]; keys["SMTP_PASSWORD_FILE"]; keys["SMTP_FROM"]; refused = 0 }
    {
      key = $0; sub(/=.*/, "", key)
      if (index($0, "=") == 0) key = ""
      if (mode == "backup") {
        if ((key in keys && key != "SMTP_PASSWORD") || (key == "COMPOSE_FILE" && $0 ~ /docker-compose\.mail\.yml/)) print
        next
      }
      if (key in keys) next
      if (key == "COMPOSE_FILE" && $0 ~ /docker-compose\.mail\.yml/) {
        cr = ""; value = substr($0, 14)
        if (value ~ /\r$/) { cr = "\r"; value = substr(value, 1, length(value) - 1) }
        if (value !~ /^[A-Za-z0-9._\/:-]+$/) { refused = 1; exit 3 }
        n = split(value, parts, ":"); kept = ""
        for (i = 1; i <= n; i++) {
          if (parts[i] == "docker-compose.mail.yml" || parts[i] == "./docker-compose.mail.yml" || parts[i] == "") continue
          kept = (kept == "" ? parts[i] : kept ":" parts[i])
        }
        if (kept == "") { refused = 1; exit 3 }
        print "COMPOSE_FILE=" kept cr
        next
      }
      print
    }
    END { if (refused) exit 3 }
  '
}

smtp_lines_present() {
  grep -qE '^SMTP_(HOST|PORT|SECURITY|USER|PASSWORD|PASSWORD_FILE|FROM)=' "$environment_file" 2>/dev/null
}

smtp_overlay_listed() {
  grep -qE '^COMPOSE_FILE=.*docker-compose\.mail\.yml' "$environment_file" 2>/dev/null
}

# Any of the three the issue names (the SMTP lines; the overlay's COMPOSE_FILE
# entry; the secret file), or an unfinished retirement's record. The shipped
# overlay file alone does not count, as in install.sh: every install lays it.
smtp_retirement_due() {
  smtp_lines_present || smtp_overlay_listed ||
    [[ -e "$smtp_secret_file" || -L "$smtp_secret_file" || -e "$smtp_retirement_record" ]]
}

# The gate: exactly one answer from the closed vocabulary, exit 0, and a source
# of imported or ui. A missing command (an older image), a stopped container, a
# timeout or any other answer: the gate does not hold.
mail_sending_gate_holds() {
  local answer
  # At most 257 bytes are read, and the sentinel keeps trailing newlines that
  # $(...) would strip, so an answer over 256 bytes is refused.
  answer="$(set -o pipefail
    { timeout --signal=TERM --kill-after=1s "$mail_sending_status_timeout" \
      docker compose --project-name "$project" --env-file "$environment_file" \
      exec -T orbit-app node /opt/orbit/cli/orbit.js mail-sending-status </dev/null 2>/dev/null; } |
      head -c 257 && printf x)" || return 1
  answer="${answer%x}"
  ((${#answer} <= 256)) || return 1
  answer="${answer%$'\n'}"
  [[ "$answer" =~ ^mail-sending\ source=(imported|ui|none)\ imported-from-environment=(true|false)$ ]] || return 1
  [[ "${BASH_REMATCH[1]}" != none ]]
}

# The undo copy's folder, relative to the deployment folder, once made or read
# back from the step record; empty when none is known. The step, as read back.
smtp_copy_dir=""
smtp_record_step=""

# #1848 FIX-S1: the deployment folder's owner, read once per run by
# smtp_owner_init; $smtp_writer_uid is the uid whose files this run makes
# (the folder's owner as root, else the running user). As root in a folder
# another user owns, that user's name and primary gid come from the user
# database (getent passwd, addendum 2 item 3), never from the folder's group:
# a folder in the docker group must not hand that group to the child. A
# lookup that fails leaves them empty, and the action refuses. Their home
# (field 6, "/" when empty) is the child's HOME (addendum 3 item 2).
smtp_folder_uid=""
smtp_writer_uid=""
smtp_owner_name=""
smtp_owner_gid=""
smtp_owner_home=""
smtp_owner_init() {
  local ids entry
  ids="$(stat -c %u .)" && [[ "$ids" =~ ^[0-9]+$ ]] || return 1
  smtp_folder_uid="$ids"
  smtp_writer_uid="$(id -u)" || return 1
  [[ "$smtp_writer_uid" == 0 && "$smtp_folder_uid" != 0 ]] || return 0
  smtp_writer_uid="$smtp_folder_uid"
  entry="$(getent passwd "$smtp_folder_uid" 2>/dev/null)" || return 0
  # name:password:uid:gid:gecos:home:shell; only an entry for this very uid is used.
  [[ "$entry" =~ ^([^:]+):[^:]*:([0-9]+):([0-9]+):[^:]*:([^:]*): && "${BASH_REMATCH[2]}" == "$smtp_folder_uid" ]] || return 0
  smtp_owner_name="${BASH_REMATCH[1]}"
  smtp_owner_gid="${BASH_REMATCH[3]}"
  smtp_owner_home="${BASH_REMATCH[4]:-/}"
}

# #1857 S1: the one owner check of every action that writes in the
# deployment folder (retire-smtp-lines, start-services, recreate-services,
# restore-compose-file, the .env-orbit configuration-rollback restore). Reads
# the folder's owner (smtp_owner_init); as root in a folder another user
# owns, the owner's steps need setpriv, a setsid with --wait and the owner's
# user-database entry. Leaves the refusal in $owner_refusal and returns 1,
# or returns 0 with it empty. Run in the caller's shell: it sets the
# smtp_owner_* globals as_folder_owner reads.
owner_refusal=""
check_folder_owner() {
  owner_refusal=""
  if ! smtp_owner_init; then
    owner_refusal="the deployment folder's owner could not be read"
  elif [[ "$(id -u)" != 0 || "$smtp_folder_uid" == 0 ]]; then
    :
  elif ! command -v setpriv >/dev/null 2>&1; then
    # #1848 FIX-S1: as root it writes only as the folder's owner.
    owner_refusal="run as root, it writes as the deployment folder's owner through setpriv (util-linux), which is not on PATH"
  elif ! setsid --wait true </dev/null >/dev/null 2>&1; then
    # #1848 FIX-S1 addendum 2 item 2: that child runs in a new session, and
    # root waits for it (addendum 3 item 4: --wait is util-linux 2.31+).
    owner_refusal="run as root, it runs the deployment folder's owner's commands in a new session through setsid --wait (util-linux 2.31 or later), which is not on PATH or does not support --wait"
  elif [[ -z "$smtp_owner_gid" ]]; then
    # #1848 FIX-S1 addendum 2 item 3: the owner's own group, from the user
    # database; addendum 3 item 3: no entry, no getent or a failed lookup.
    # #1915 O-S4: repair has no way round it (no group for setpriv, and
    # compose as root leaves root-owned files, #1897), so the way back.
    owner_refusal="run as root, it could not look up the deployment folder's owner (uid $smtp_folder_uid) in the user database (getent passwd), so it cannot write in the deployment folder as that user; add a user with that uid to the user database (for example: useradd --uid $smtp_folder_uid --no-create-home <name>), then run repair again as root or as that user; do not start or change Orbit as root by hand, which leaves root-owned files in the deployment folder"
  fi
  [[ -z "$owner_refusal" ]]
}

# refuse_unless_owner_writes <action> [<path>...] (#1872 V1, V4): the owner
# check of an action that, as root, writes in the deployment folder only as
# its owner. Not root, it checks nothing and returns 0. As root it runs
# check_folder_owner and, in a folder another user owns, also refuses when
# a <path> that is a real folder or file belongs to anyone but that owner
# (foreign_owner_refusal; .orbit-secrets, guarantee 17), since the owner's
# steps could not write there. A refusal prints the usual
# "<action> refused, nothing was changed:" line and returns 1.
refuse_unless_owner_writes() {
  local action="$1" path refusal=""
  shift
  [[ "$(id -u)" == 0 ]] || return 0
  if ! check_folder_owner; then
    refusal="$owner_refusal"
  elif [[ "$smtp_folder_uid" != 0 ]]; then
    for path in "$@"; do
      [[ ! -L "$path" && ( -d "$path" || -f "$path" ) ]] || continue
      refusal="$(foreign_owner_refusal "$path")" && break
      refusal=""
    done
  fi
  [[ -n "$refusal" ]] || return 0
  printf 'Orbit repair: %s refused, nothing was changed: %s.\n' "$action" "$refusal" >&2
  return 1
}

# clean_terminal_text: stdin to stdout, made safe for root's terminal the way
# docker_output_excerpt cleans Compose's output: escape sequences, invalid
# UTF-8, C1 controls, bidi overrides and C0 controls other than tab and
# newline are removed (#1848 FIX-S1 addendum 4 item 1).
clean_terminal_text() {
  local esc=$'\033'
  LC_ALL=C sed -E "s|${esc}\\[[0-9;?]*[ -/]*[@-~]||g" |
    { if command -v iconv >/dev/null 2>&1; then iconv -c -f UTF-8 -t UTF-8 2>/dev/null || true; else LC_ALL=C tr -d '\200-\377'; fi; } |
    LC_ALL=C sed $'s/\xc2[\x80-\x9f]//g; s/\xe2\x80[\xaa-\xae]//g; s/\xe2\x81[\xa6-\xa9]//g' |
    LC_ALL=C tr -d '\000-\010\013-\037\177'
}

# clean_name <text>: one name, cleaned as clean_terminal_text does, for a
# message (#1915 SEC-O3).
clean_name() {
  printf '%s' "$1" | clean_terminal_text
}

# owner_step_timed_out <step> [<limit>]: the #1858 T5 line for a step run as the
# deployment folder's owner, or a read of what it controls, that ran out of
# time and was stopped.
owner_step_timed_out() {
  printf "Orbit repair: %s: the step %s, run as the deployment folder's owner (%s), timed out after %s s and was stopped.\n" \
    "$owner_action" "$1" "${smtp_owner_name:-uid ${smtp_folder_uid:-unknown}}" "${2:-$owner_step_timeout}" >&2 || true
}

# as_folder_owner [--pipe] <cmd...> (#1848 FIX-S1): logrotate's `su`,
# OpenSSH's temporarily_use_uid. As root in a folder another user owns, runs
# <cmd> as that user, so a link they plant reaches only what they could
# already write: setpriv with their uid, their primary group and their own
# supplementary groups (--init-groups, as su does), no new privileges. The
# child is hardened the way su/runuser are against a less trusted user
# (addendum 2 item 2, the CVE-2016-2779 class): a new session with no
# controlling terminal (setsid), stdin and stdout from and to /dev/null,
# and every other descriptor closed, the held lock's included (root's process
# keeps it, so the lock stays held), in a cleared environment keeping only
# PATH, LC_ALL=C, HOME, USER, LOGNAME (sudo's env_reset, `su -`; addendum 3
# item 2): PATH is root's own, which root already trusts (under sudo it is
# secure_path). Its stderr goes to a pipe root reads, at most 4096 bytes
# (addendum 3 item 1): when the child fails, what it said is printed as one
# "Orbit repair:" line, tabs and newlines as spaces and every other control
# (C0, C1, bidi overrides, escape sequences, invalid UTF-8) removed by
# clean_terminal_text (addendum 4 item 1); the caller prints the
# line naming the step and path. With --pipe, stdin and stdout stay the
# caller's pipes (smtp_owner_write reads and checks what comes back).
# With --limit <s> (after --pipe), the step's limit is <s> instead: only the
# compose-restore lock holder, whose limit covers the restore (#1902 L1).
# #1858 T1/T2: the child runs under `timeout`, $owner_step_timeout s, then
# TERM (with CONT, so a stopped child ends too) and KILL $owner_step_grace s
# later; root's read of its stderr is bounded by the same limit plus the
# grace, so a grandchild that keeps the pipe open can't hold root either. A
# time-out (status 124 or 137) prints one "Orbit repair:" line naming the
# action and the step, and sets $owner_step_problem for a caller that
# silences stderr.
# Otherwise runs <cmd> as it is. Root without setpriv or setsid, or with no
# user-database entry for the owner: returns 1.
owner_step_problem=""
owner_action="repair"
as_folder_owner() {
  local pipe=0 said="" status=0 step limit="$owner_step_timeout"
  owner_step_problem=""
  if [[ "${1:-}" == --pipe ]]; then
    pipe=1
    shift
  fi
  if [[ "${1:-}" == --limit ]]; then
    limit="$2"
    shift 2
  fi
  if [[ "$(id -u)" != 0 || "$smtp_folder_uid" == 0 ]]; then
    "$@"
    return $?
  fi
  [[ -n "$smtp_folder_uid" && -n "$smtp_owner_gid" ]] &&
    command -v setpriv >/dev/null 2>&1 && command -v setsid >/dev/null 2>&1 || return 1
  # fd 3 carries the caller's stdout past the capture; the child closes it.
  # Past 4096 bytes head exits and the child's next write fails (EPIPE), so
  # a flood never keeps root reading.
  {
    said="$(set -o pipefail
      (
        if [[ "$pipe" == 1 ]]; then exec 2>&1 1>&3; else exec 2>&1 1>/dev/null </dev/null; fi
        fds=()
        for fd in /proc/"$BASHPID"/fd/*; do
          fd="${fd##*/}"
          [[ "$fd" =~ ^[0-9]+$ ]] && ((fd > 2)) && fds+=("$fd")
        done
        for fd in "${fds[@]}"; do
          [[ ! -e /proc/"$BASHPID"/fd/"$fd" ]] || eval "exec $fd<&-"
        done
        exec env -i PATH="$PATH" LC_ALL=C HOME="$smtp_owner_home" USER="$smtp_owner_name" LOGNAME="$smtp_owner_name" \
          timeout -k "$owner_step_grace" "$limit" \
          setsid --wait setpriv --reuid="$smtp_folder_uid" --regid="$smtp_owner_gid" --init-groups --no-new-privs -- "$@"
      ) | LC_ALL=C timeout -k 1 "$((limit + owner_step_grace))" head -c 4096 3>&- | clean_terminal_text 3>&-)" || status=$?
  } 3>&1
  if ((status == 124 || status == 137)); then
    # The step's name: a `bash -c <script> <name>` child's own, else the command's.
    step="${1##*/}"
    [[ "$step" != bash || "${2:-}" != -c ]] || step="${4:-bash}"
    owner_step_problem="timed out"
    owner_step_timed_out "$step" "$limit"
    return "$status"
  fi
  if [[ "$status" != 0 ]]; then
    said="${said//[$'\t\n']/ }"
    [[ -z "${said// /}" ]] ||
      printf "Orbit repair: as the deployment folder's owner (%s), %s said: %s\n" "$smtp_owner_name" "${1##*/}" "$said" >&2 || true
  fi
  return "$status"
}

# The owner-side script of smtp_owner_write (#1873 X1): $1 the full temp
# name root chose, $2 the folder, $3 the template it was made from, $4 the
# mode. The owner checks that $1 is the template's shape in that folder,
# creates exactly $1, refusing anything already there, a link or a FIFO
# included (dd conv=excl: O_CREAT|O_EXCL), writes stdin into it, sets mode
# $4 and prints the name. One line, so logs
# of the setpriv call stay one line each. The caller chose the name, so the
# caller removes it on any failure; once the owner has made the file, its
# own EXIT trap also removes it until the name is handed over, so a parent
# killed meanwhile leaves none (#1848 FR-S1b). Nothing it did not make is
# ever removed by that trap.
# shellcheck disable=SC2016 # expanded by the child bash
readonly smtp_owner_write_script='umask 077; trap "exit 1" HUP INT PIPE TERM; [[ "$1" == "$2/${3%XXXXXX}"?????? ]] || exit 1; '\
'dd if=/dev/null of="$1" conv=excl status=none || exit 1; '\
'trap "rm -f -- \"\$1\"" EXIT; cat > "$1" && chmod "$4" -- "$1" && printf "%s\n" "$1" || exit 1; trap - EXIT'

# owner_temp_suffix: six characters of [A-Za-z0-9] from /dev/urandom, the
# shape and strength of a mktemp suffix (#1873 X1: root picks the name).
readonly owner_temp_alphabet='ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'
owner_temp_suffix() {
  local bytes byte suffix=""
  bytes="$(od -An -N32 -tu1 /dev/urandom 2>/dev/null)" || return 1
  for byte in $bytes; do
    # 248 = 4 * 62: no modulo bias.
    ((byte < 248)) || continue
    suffix+="${owner_temp_alphabet:byte % 62:1}"
    ((${#suffix} < 6)) || break
  done
  [[ "${#suffix}" == 6 ]] || return 1
  printf '%s' "$suffix"
}

# smtp_owner_write <folder> <template> <mode> <target> <producer...>: the one
# write primitive of retire-smtp-lines (#1848 FIX-S1). Root makes the bytes
# (<producer>'s stdout); the folder's owner writes them to a new file in
# <folder> with <mode> and, once the producer succeeded, renames it over
# <target> (mv -fT, same folder). An empty <target> leaves the name in
# $smtp_step_tmp for the caller. The pipeline's status is left in
# $smtp_write_status: with pipefail it is the rightmost failure, so it is
# <producer>'s own (smtp_env_rewrite's 3) only when the owner's side
# succeeded; the owner's side exits 0 or 1 (setpriv 1 or 127).
#
# #1873 X1, the standard pattern "the caller owns the name": root picks the
# full name, <template> with its XXXXXX replaced by an unpredictable suffix
# (owner_temp_suffix), and the owner creates exactly that name,
# create-exclusive. Because root knows the name before the owner starts, it
# is in $smtp_step_tmp for the EXIT trap from then on, and on any failure,
# a time-out included (a stopped, stalled, TERM-proof or flooding owner
# step), root removes it as the owner. Nothing is left behind.
#
# #1858: root's reads are bounded. <producer> feeds the owner from bytes
# root collected first (#1935), so an owner that stops reading can't hold
# root; what the owner prints back is read through
# `head -c 4097` under the same bound, refused over 4096 bytes, and must be
# exactly the chosen name. The reader's own status follows it as a last line
# only root writes.
smtp_write_status=0
smtp_owner_write() {
  local folder="$1" template="$2" mode="$3" target="$4" name suffix said="" status=0 produced=0 collected="" out reader bound problem
  shift 4
  smtp_step_tmp=""
  smtp_write_status=1
  [[ "$template" == *XXXXXX ]] || return 1
  suffix="$(owner_temp_suffix)" || return 1
  name="$folder/${template%XXXXXX}$suffix"
  smtp_step_tmp="$name"
  bound="$((owner_step_timeout + owner_step_grace))"
  # #1935: the owner step's limit times only the owner's write. Root collects
  # <producer>'s bytes first, bounded by its own limit, in memory (base64,
  # so NUL bytes survive; never in a file, so a secret is never on disk),
  # and only then starts the owner step, fed the decoded bytes. As with the
  # pipe it replaces, the producer's failure is the step's status only when
  # the owner's side succeeded.
  collected="$(set -o pipefail; ("$@") | base64 -w0)" || produced=$?
  out="$(printf '%s' "$collected" | base64 -d |
    as_folder_owner --pipe bash -c "$smtp_owner_write_script" smtp-owner-write "$name" "$folder" "$template" "$mode" |
    { LC_ALL=C timeout -k 1 "$bound" head -c 4097; printf '\n%s' "$?"; })" || status=$?
  collected=""
  [[ "$status" != 0 ]] || status="$produced"
  reader="${out##*$'\n'}"
  said="${out%$'\n'*}"
  while [[ "$said" == *$'\n' ]]; do said="${said%$'\n'}"; done
  if ((reader == 124 || reader == 137)) && ((status != 124 && status != 137)); then
    owner_step_timed_out smtp-owner-write
    owner_step_problem="timed out"
    status="$reader"
  fi
  smtp_write_status="$status"
  if (("$(LC_ALL=C; printf '%s' "${#said}")" > 4096)); then
    printf "Orbit repair: %s: what the step smtp-owner-write printed as the deployment folder's owner is too large (over 4096 bytes), so it was not used.\n" "$owner_action" >&2 || true
    [[ "$status" != 0 ]] || status=1
  elif [[ "$status" == 0 && "$said" != "$name" ]]; then
    status=1
  fi
  if [[ "$status" == 0 ]] && { [[ -z "$target" ]] || as_folder_owner mv -fT -- "$name" "$target"; }; then
    [[ -z "$target" ]] || smtp_step_tmp=""
    return 0
  fi
  # The removal must not hide why the write failed (a caller reads it).
  problem="$owner_step_problem"
  as_folder_owner rm -f -- "$name" || true
  owner_step_problem="$problem"
  smtp_step_tmp=""
  return 1
}

# smtp_read_file <path>: its bytes, as root, from a file the deployment
# folder's owner controls (#1858 T4). The lstat-open-fstat-compare pattern:
# the path must be a regular file (lstat, no link followed), and the file
# opened must be that same regular file (same device and inode, so a link or
# a FIFO swapped in between is never read), at most 1 MiB before and after
# the read. The whole read runs under $owner_step_timeout, TERM then KILL
# $owner_step_grace s later, so a FIFO or a stalled file can't hold root;
# the open itself gets $owner_open_timeout s (a watchdog TERMs the reader),
# so a FIFO swapped in after the lstat fails at once rather than holding
# root for the whole limit (#1875 W4). The watchdog closes every inherited
# descriptor above 2 (the held locks' included), kills its own sleep and is
# waited for, so it never keeps a lock held even if the reader is killed.
# A refusal prints one "Orbit repair:" line naming the action, the file and
# the reason; any other failure returns 1 quietly, as dd did.
readonly owner_read_cap=1048576
readonly owner_open_timeout=5
# shellcheck disable=SC2016 # expanded by the child bash
readonly owner_read_script='before="$(stat -c "%d:%i %F" -- "$1")" || exit 1
case "${before#* }" in "regular file"|"regular empty file") ;; *) exit 3;; esac
{ for fd in /proc/"$BASHPID"/fd/*; do fd="${fd##*/}"; [[ "$fd" =~ ^[0-9]+$ ]] && ((fd > 2)) && eval "exec $fd<&-"; done
trap "kill \$s 2>/dev/null; exit 0" TERM; sleep "$3" & s=$!; wait "$s" && kill -TERM "$$"; } </dev/null >/dev/null 2>&1 &
watchdog=$!
exec 3<"$1" || exit 1
kill "$watchdog" 2>/dev/null
wait "$watchdog"
read -r id size type < <(stat -L -c "%d:%i %s %F" /dev/fd/3) || exit 1
case "$type" in "regular file"|"regular empty file") ;; *) exit 3;; esac
[[ "$id" == "${before%% *}" ]] || exit 5
((size <= $2)) || exit 4
head -c "$2" <&3 || exit 1
size="$(stat -L -c %s /dev/fd/3)" || exit 1
((size <= $2)) || exit 4'
# folder_file_checksum <path> (#1875 W3): the SHA-256 of a file in the
# deployment folder, for root's compares (collision-resistant: the folder's
# owner controls the bytes, so a CRC such as cksum's could be forged). As
# root through smtp_read_file (no link followed, regular files only, 1 MiB,
# time limit); otherwise read by path. Returns non-zero when the read fails
# (pipefail), so a caller never counts an unread file as the same.
folder_file_checksum() {
  local sum
  if [[ "$(id -u)" == 0 ]]; then
    sum="$(set -o pipefail; smtp_read_file "$1" | sha256sum)" || return 1
  else
    sum="$(sha256sum < "$1")" || return 1
  fi
  printf '%s\n' "${sum%% *}"
}

smtp_read_file() {
  local status=0 reason
  LC_ALL=C timeout -k "$owner_step_grace" "$owner_step_timeout" bash -c "$owner_read_script" owner-read "$1" "$owner_read_cap" "$owner_open_timeout" || status=$?
  case "$status" in
    0) return 0 ;;
    3) reason="it is not a regular file" ;;
    4) reason="it is too large (over 1 MiB)" ;;
    5) reason="it changed while it was being opened" ;;
    143) reason="opening it did not finish within $owner_open_timeout s (not a regular file)" ;;
    124 | 137) reason="reading it timed out after $owner_step_timeout s and was stopped" ;;
    *) return 1 ;;
  esac
  printf 'Orbit repair: %s: %s was not read: %s.\n' "$owner_action" "$1" "$reason" >&2 || true
  return 1
}

# The step record's lines for step $1.
smtp_record_lines() {
  printf 'step=%s\n' "$1"
  if [[ -n "$smtp_copy_dir" ]]; then printf 'copy=%s\n' "$smtp_copy_dir"; fi
}

# .env-orbit through smtp_env_rewrite <retire|backup>.
smtp_env_lines() {
  smtp_read_file "$environment_file" | smtp_env_rewrite "$1"
}

# smtp_write_record <step>: the step record (step=, and copy= naming the undo
# copy's folder when one is known), written to a name root chooses (created
# by the owner O_EXCL, mode 600, #1873 X1) and renamed over the record, so no fixed name a planted
# symlink could sit at is ever opened for writing (FIX-S1).
smtp_write_record() {
  smtp_owner_write . "${smtp_retirement_record}.XXXXXX" 600 "$smtp_retirement_record" smtp_record_lines "$1"
}

# #1848 FR-S1b: the temporary name that exists right now, for the EXIT trap
# (cleanup): the rewrite of .env-orbit, and one of the record or undo-copy
# temporary files, which never exist at the same time.
smtp_rewrite_tmp=""
smtp_step_tmp=""

# Removes do_retire_smtp_lines's rewritten copy, if one was made. It reads and
# clears the caller's `local tmp`, which bash's dynamic scoping allows.
smtp_discard_rewrite() {
  [[ -z "$tmp" ]] || as_folder_owner rm -f -- "$tmp" || true
  tmp=""
  smtp_rewrite_tmp=""
}

# smtp_read_record: sets $smtp_record_step and $smtp_copy_dir from the step
# record. A copy= line naming anything but a dated folder directly inside
# orbit-install-backups is ignored, so nothing outside it is ever removed.
smtp_read_record() {
  local entry
  smtp_record_step=""
  smtp_copy_dir=""
  if [[ ! -f "$smtp_retirement_record" || -L "$smtp_retirement_record" ]]; then return 0; fi
  while IFS= read -r entry || [[ -n "$entry" ]]; do
    if [[ "$entry" == step=* ]]; then
      smtp_record_step="${entry#step=}"
    elif [[ "$entry" =~ ^copy=(orbit-install-backups/[0-9]{8}T[0-9]{6}Z(-repair)?(-[2-9])?)$ ]]; then
      smtp_copy_dir="${BASH_REMATCH[1]}"
    fi
  done < "$smtp_retirement_record"
  return 0
}

# smtp_discard_copy: the change is confirmed. Removes the files the
# retirement wrote into the undo copy's folder (.env-orbit's lines, the copy
# marker and, from repair.sh, the overlay, with any temporary file a killed
# run left for either, the older fixed name included), the
# folder when nothing else is in it, then the step record. Anything else in
# the folder stays.
smtp_discard_copy() {
  if [[ -n "$smtp_copy_dir" && ! -L orbit-install-backups && -d "$smtp_copy_dir" && ! -L "$smtp_copy_dir" ]]; then
    as_folder_owner rm -f -- "$smtp_copy_dir/.env-orbit" "$smtp_copy_dir/$smtp_overlay_file" "$smtp_copy_dir/$smtp_copy_marker" \
      "$smtp_copy_dir/.env-orbit.smtp-copy.tmp" "$smtp_copy_dir"/.env-orbit.smtp-copy.?????? \
      "$smtp_copy_dir/$smtp_overlay_file".smtp-copy.?????? "$smtp_copy_dir/$smtp_copy_marker".?????? || return 1
    as_folder_owner rmdir -- "$smtp_copy_dir" 2>/dev/null || true
  fi
  as_folder_owner rm -f -- "$smtp_retirement_record"
}

# smtp_find_orphan_copy: with no step record, the newest dated folder in
# orbit-install-backups whose copy marker is a regular file naming that same
# folder is a killed run's undo copy; sets $smtp_copy_dir to it. A folder
# without the marker (a hand-made one included), with a symlinked marker, or
# whose copy is a link or not a file, is never taken.
smtp_find_orphan_copy() {
  local saved_options folder name marker found=""
  smtp_copy_dir=""
  [[ -d orbit-install-backups && ! -L orbit-install-backups ]] || return 1
  saved_options="$(shopt -p nullglob dotglob)" || true
  shopt -s nullglob
  shopt -u dotglob
  for folder in orbit-install-backups/*; do
    name="${folder#orbit-install-backups/}"
    [[ "$name" =~ ^[0-9]{8}T[0-9]{6}Z(-repair)?(-[2-9])?$ && -d "$folder" && ! -L "$folder" ]] || continue
    marker="$folder/$smtp_copy_marker"
    [[ -f "$marker" && ! -L "$marker" && "$(head -c 128 -- "$marker")" == "copy=$folder" ]] || continue
    if [[ -L "$folder/.env-orbit" ]] || { [[ -e "$folder/.env-orbit" ]] && [[ ! -f "$folder/.env-orbit" ]]; }; then
      continue
    fi
    found="$folder"
  done
  eval "$saved_options"
  [[ -n "$found" ]] || return 1
  smtp_copy_dir="$found"
}

# smtp_write_copy <folder>: the undo copy of the lines the retirement removes
# from .env-orbit, written as the owner to a name root chooses in <folder>
# (created exclusively, mode 600, #1873 X1) and renamed over <folder>/.env-orbit, so an existing copy (a hard
# link or a symlink included) is replaced, never written through (#1834,
# #1848 FIX-S1).
smtp_write_copy() {
  smtp_owner_write "$1" .env-orbit.smtp-copy.XXXXXX 600 "$1/.env-orbit" smtp_env_lines backup
}

# smtp_copy_overlay <folder>: the mail overlay, when it is a regular file,
# copied with its mode into <folder> the same way (#1848 FIX-S1).
smtp_copy_overlay() {
  local mode
  [[ -f "$smtp_overlay_file" && ! -L "$smtp_overlay_file" ]] || return 0
  mode="$(stat -c %a -- "$smtp_overlay_file")" && [[ "$mode" =~ ^[0-7]{3,4}$ ]] || return 1
  smtp_owner_write "$1" "${smtp_overlay_file}.smtp-copy.XXXXXX" "$mode" "$1/$smtp_overlay_file" smtp_read_file "$smtp_overlay_file"
}

# smtp_confirm_or_keep: after the secret is gone, asks the gate again.
# Usable: the undo copy and the record go. Otherwise both stay, and one line
# names the copy; the next run of repair or an update asks again.
smtp_confirm_or_keep() {
  local copy="$PWD/${smtp_copy_dir}/.env-orbit"
  if mail_sending_gate_holds; then
    smtp_discard_copy && return 0
    printf 'Orbit repair: retire-smtp-lines could not remove the undo copy %s; the next run tries again.\n' "$copy" >&2 || true
    return 0
  fi
  if [[ -n "$smtp_copy_dir" && -f "$smtp_copy_dir/.env-orbit" ]]; then
    printf 'Orbit repair: retire-smtp-lines kept the undo copy %s, because mail sending could not be confirmed after the SMTP password file was deleted; the next run of repair or an update removes it once it is.\n' "$copy" >&2 || true
  fi
}

# smtp_backup_dir: makes this run's undo-copy folder,
# orbit-install-backups/<UTC stamp>-repair (-2..-9 when the name exists),
# every level mode 700, in the installer's own backups folder; it goes once
# the retirement is confirmed (smtp_discard_copy). Sets $smtp_backup_dir, and
# $smtp_backup_root_made to 1 when this run made orbit-install-backups. Both
# are made as the folder's owner; an existing orbit-install-backups is used
# only when it is theirs (#1848 FIX-S1, FR-O5c).
readonly smtp_backup_root="orbit-install-backups"
smtp_backup_dir=""
smtp_backup_root_made=0
smtp_backup_dir() {
  local stamp suffix
  stamp="$(date -u +%Y%m%dT%H%M%SZ)" && [[ "$stamp" =~ ^[0-9]{8}T[0-9]{6}Z$ ]] || return 1
  if [[ -L "$smtp_backup_root" ]]; then
    return 1
  elif [[ -d "$smtp_backup_root" ]]; then
    [[ "$(stat -c %u -- "$smtp_backup_root")" == "$smtp_writer_uid" ]] &&
      as_folder_owner chmod 700 -- "$smtp_backup_root" || return 1
  else
    as_folder_owner mkdir -m 700 -- "$smtp_backup_root" || return 1
    smtp_backup_root_made=1
  fi
  for suffix in "" -2 -3 -4 -5 -6 -7 -8 -9; do
    if as_folder_owner mkdir -m 700 -- "$smtp_backup_root/${stamp}-repair${suffix}" 2>/dev/null; then
      smtp_backup_dir="$smtp_backup_root/${stamp}-repair${suffix}"
      return 0
    fi
  done
  return 1
}

# #1848 FIX-S1 addendum: as root, the run writes in orbit-install-backups and
# its undo folders by path, as the user whose files it makes (the folder's
# owner, or root in a root-owned folder). One owned by anyone else (a
# root-owned orbit-install-backups an earlier root run left, or another
# user's in a root-owned folder) is refused, named, before anything is
# written: .orbit-secrets and its secret file (addendum 2 item 1: an install
# or configure run as root can leave them root's), orbit-install-backups, an
# undo folder this run would adopt, and the one the step record names. Prints the refusal, or nothing (run in a
# subshell, so the globals it reads into stay unset). Not root,
# nothing is checked here (smtp_backup_dir still refuses a foreign
# orbit-install-backups).
smtp_foreign_folder_refusal() {
  local path
  local -a paths=()
  [[ "$(id -u)" == 0 ]] || return 0
  # Addendum 2 item 1: step 3 removes the secret as that user, which a
  # .orbit-secrets or secret file owned by anyone else would fail silently,
  # every run.
  [[ ! -d .orbit-secrets || -L .orbit-secrets ]] || paths+=(.orbit-secrets)
  [[ ! -f "$smtp_secret_file" || -L "$smtp_secret_file" || -L .orbit-secrets ]] || paths+=("$smtp_secret_file")
  [[ ! -d "$smtp_backup_root" || -L "$smtp_backup_root" ]] || paths+=("$smtp_backup_root")
  smtp_read_record
  if [[ -e "$smtp_retirement_record" || -L "$smtp_retirement_record" ]]; then
    [[ -z "$smtp_copy_dir" ]] || paths+=("$smtp_copy_dir")
  elif smtp_find_orphan_copy; then
    paths+=("$smtp_copy_dir")
  fi
  for path in "${paths[@]}"; do
    if [[ -L "$path" ]] || { [[ ! -d "$path" ]] && ! [[ "$path" == "$smtp_secret_file" && -f "$path" ]]; }; then continue; fi
    foreign_owner_refusal "$path" && return 0
  done
}

# foreign_owner_refusal <path>: when <path> belongs to anyone but
# $smtp_writer_uid, prints the refusal naming it and its owner and returns
# 0; otherwise prints nothing and returns 1.
foreign_owner_refusal() {
  local path="$1" owner_uid owner_name folder_name
  owner_uid="$(stat -c %u -- "$path")" || owner_uid=""
  [[ "$owner_uid" != "$smtp_writer_uid" ]] || return 1
  owner_name="$(stat -c %U -- "$path" 2>/dev/null)" || owner_name="uid $owner_uid"
  folder_name="$(stat -c %U -- . 2>/dev/null)" || folder_name="uid $smtp_folder_uid"
  if [[ "$path" == .orbit-secrets || "$path" == "$smtp_secret_file" ]]; then
    # The secret is still in use until the retirement deletes it: never
    # "remove it".
    printf "%s belongs to another user (%s); give it to the deployment folder's owner (%s), then re-run repair" \
      "$path" "$owner_name" "$folder_name"
  else
    printf "%s belongs to another user (%s); remove it if it is empty, or give it to the deployment folder's owner (%s), then re-run repair" \
      "$path" "$owner_name" "$folder_name"
  fi
  return 0
}

# A checksum of .env-orbit's bytes, to see that nothing edited it between the
# read and the rename (#1887 R2/R3): its SHA-256 (folder_file_checksum), as
# root through the bounded no-follow read (smtp_read_file), never CRC32,
# which the folder's owner can forge. A failed read prints nothing and
# returns non-zero, so it never matches an earlier sum: the first read
# refuses, and a later one counts the file as changed.
smtp_env_sum() {
  folder_file_checksum "$environment_file"
}

# Step 1 of retire-smtp-lines, run under the lock do_retire_smtp_lines holds:
# 1. The rewrite, the undo copy (only the lines the rewrite removes, never
# SMTP_PASSWORD=) and the record. The rewrite is made from .env-orbit as first read and checked
# against that read's checksum; the backup reads the file again, and the
# checksum is compared once more just before the rename, so the backup and
# the rewrite come from the same bytes and an edit made meanwhile is never
# lost.
retire_smtp_prepare() {
  local rewrite=0 tmp="" sum_read
  if smtp_lines_present || smtp_overlay_listed; then
    rewrite=1
    sum_read="$(smtp_env_sum)" || sum_read=""
    # Written early as the owner, renamed late (#1848 FIX-S1); smtp_env_rewrite's
    # exit 3 fails the write.
    if [[ -z "$sum_read" ]] ||
      ! smtp_owner_write . "${environment_file}.retire-smtp.XXXXXX" 600 "" smtp_env_lines retire; then
      if [[ -n "$sum_read" && "$smtp_write_status" == 3 ]]; then
        printf 'Orbit repair: retire-smtp-lines left %s as it was: its COMPOSE_FILE line could not be rewritten safely; remove docker-compose.mail.yml from it by hand.\n' "$environment_file" >&2
      else
        # #1848 FIX-S1 addendum: the owner's write failed (setpriv refused,
        # disk full), not the rewrite tool; no advice to edit by hand.
        printf 'Orbit repair: retire-smtp-lines refused, nothing was changed: %s could not be rewritten.\n' "$environment_file" >&2
      fi
      return 1
    fi
    tmp="$smtp_step_tmp"
    smtp_rewrite_tmp="$tmp"
    smtp_step_tmp=""
    if [[ "$(smtp_env_sum)" != "$sum_read" ]]; then
      smtp_discard_rewrite
      printf 'Orbit repair: retire-smtp-lines refused, nothing was changed: %s changed while it was being read; run repair again.\n' "$environment_file" >&2
      return 1
    fi
  fi
  if [[ ! -e "$smtp_retirement_record" ]]; then
    # #1834 slice 4: as install.sh does, a run killed before its step record
    # left a marked folder; it is adopted (its copy rewritten while
    # .env-orbit still holds the SMTP lines), never copied a second time.
    # Otherwise the marker naming the new folder goes first, then the copy.
    # Folders and files are made as the folder's owner (#1848 FIX-S1).
    local adopted=0
    if smtp_find_orphan_copy; then
      adopted=1
      smtp_backup_dir="$smtp_copy_dir"
    fi
    if ! { [[ "$adopted" == 1 ]] || { smtp_backup_dir &&
      smtp_owner_write "$smtp_backup_dir" "${smtp_copy_marker}.XXXXXX" 600 "$smtp_backup_dir/$smtp_copy_marker" \
        printf 'copy=%s\n' "$smtp_backup_dir"; }; } ||
      ! { [[ "$adopted" == 1 && "$rewrite" != 1 ]] || smtp_write_copy "$smtp_backup_dir"; } ||
      ! smtp_copy_overlay "$smtp_backup_dir"; then
      smtp_discard_rewrite
      [[ -z "$smtp_backup_dir" || "$adopted" == 1 ]] || as_folder_owner rm -rf -- "$smtp_backup_dir" || true
      # #1848 FR-O5a: as install.sh does, an orbit-install-backups this run
      # made goes too, by rmdir only. A SIGKILL inside the chain still leaves
      # it.
      if [[ "$smtp_backup_root_made" == 1 ]]; then
        as_folder_owner rmdir -- "$smtp_backup_root" 2>/dev/null || true
        smtp_backup_root_made=0
      fi
      printf 'Orbit repair: retire-smtp-lines refused, nothing was changed: the backup of %s could not be made in orbit-install-backups.\n' "$environment_file" >&2
      return 1
    fi
    smtp_copy_dir="$smtp_backup_dir"
    printf 'Orbit repair: retire-smtp-lines copied the lines it removes from %s (never SMTP_PASSWORD=) and the mail overlay into %s/%s, until mail sending is confirmed\n' \
      "$environment_file" "$PWD" "$smtp_backup_dir" >&2 || true
    if ! smtp_write_record backed-up; then
      smtp_discard_rewrite
      printf 'Orbit repair: retire-smtp-lines left %s as it was: its step record could not be written.\n' "$environment_file" >&2
      return 1
    fi
  fi
  if [[ "$rewrite" == 1 ]]; then
    if [[ "$(smtp_env_sum)" != "$sum_read" ]]; then
      smtp_discard_rewrite
      printf 'Orbit repair: retire-smtp-lines left %s as it was: it changed while it was being rewritten; run repair again.\n' "$environment_file" >&2
      return 1
    fi
    if ! as_folder_owner mv -f -- "$tmp" "$environment_file"; then
      smtp_discard_rewrite
      printf 'Orbit repair: retire-smtp-lines left %s as it was: the rewritten copy could not be renamed over it.\n' "$environment_file" >&2
      return 1
    fi
    smtp_rewrite_tmp=""
  fi
}

# #1848 FR-S1b: under the lock, before anything is written, unlinks the
# temporary names a killed retirement left in this folder (rm -f never
# follows a link), as the folder's owner (#1848 FIX-S1): exactly the fixed
# part and 6 of [A-Za-z0-9]. Silent.
smtp_sweep_stale_tmps() {
  local LC_ALL=C saved_options name
  local -a stale=()
  saved_options="$(shopt -p nullglob dotglob)" || true
  shopt -s nullglob
  for name in "./${smtp_retirement_record}".?????? "./${environment_file}".retire-smtp.??????; do
    if [[ "${name##*.}" =~ ^[A-Za-z0-9]{6}$ ]]; then stale+=("$name"); fi
  done
  eval "$saved_options"
  ((${#stale[@]} == 0)) || as_folder_owner rm -f -- "${stale[@]}" 2>/dev/null || true
  return 0
}

# #1848 O-F1/O-F3: check-then-act under the lock backup.sh, restore.sh and
# the other starts (do_start_services, do_recreate_services) hold. The
# journal and the lock are checked before anything is written, since
# .env-orbit is itself in the backup set, and the lock is held from the
# rewrite through the restart to the undo copy's removal; a backup or
# restore that starts meanwhile sees it held and refuses. A refusal changes
# nothing.
do_retire_smtp_lines() {
  local refusal="" detail="" status=0 deadline confirmed=0

  refusal="$(restore_guard_refusal)"
  if [[ -n "$refusal" ]]; then
    :
  elif [[ -z "$project" || "$docker_available" != 1 ]]; then
    refusal="docker is not available"
  elif [[ -L "$environment_file" || ! -f "$environment_file" ]]; then
    refusal="$environment_file is missing"
  elif ! environment_file_ok_now; then
    refusal="$environment_file has changed or is not valid (owner-only KEY=value lines naming this project)"
  elif ! check_folder_owner; then
    refusal="$owner_refusal"
  else
    refusal="$(smtp_foreign_folder_refusal)"
  fi
  if [[ -z "$refusal" ]]; then
    # #1848 FIX-S1 addendum: a missing backups folder or lock file is made
    # as the folder's owner.
    acquire_backup_restore_lock_as_owner
    refusal="$lock_refusal"
  fi
  if [[ -n "$refusal" ]]; then
    printf 'Orbit repair: retire-smtp-lines refused, nothing was changed: %s.\n' "$refusal" >&2
    return 1
  fi
  # Every return from here on releases the lock.
  smtp_sweep_stale_tmps
  smtp_read_record

  # A retirement that finished but was not confirmed (#1834): only the
  # confirmation is left, so its undo copy goes once the gate holds; nothing
  # new is copied.
  if [[ "$smtp_record_step" == retired ]] && ! smtp_lines_present && ! smtp_overlay_listed &&
    [[ ! -e "$smtp_secret_file" && ! -L "$smtp_secret_file" ]]; then
    smtp_confirm_or_keep
    release_backup_restore_lock
    return 0
  fi
  # #2102: the up below must not switch versions; a resumed run meets it too.
  if ! start_image_proof_ok; then
    release_backup_restore_lock
    printf 'Orbit repair: retire-smtp-lines refused, nothing was changed: %s.\n' \
      "the app container was not made from the image ORBIT_IMAGE in .env-orbit names, or repair could not compare the two; a start would switch Orbit to another version, so update instead" >&2
    return 1
  fi

  retire_smtp_prepare || { release_backup_restore_lock; return 1; }

  # 2. Start the stack on the rewritten file. Until it is up, the running
  # containers may still mount the secret, so it stays.
  detail="$(
    # #1893: repair's own process holds the backup/restore lock; the compose child does not.
    [[ -z "$held_lock_fd" ]] || exec {held_lock_fd}<&-
    set -o pipefail
    trap '' INT TERM HUP
    timeout --signal=TERM --kill-after=10s "${docker_compose_up_timeout_seconds}s" \
      docker compose --project-name "$project" --env-file "$environment_file" up -d --no-build \
      </dev/null 2>&1 | docker_output_excerpt)" || status=$?
  if [[ "$status" != 0 ]]; then
    [[ -z "$detail" ]] || printf 'Orbit repair: Docker said: %s\n' "$detail" >&2 || true
    release_backup_restore_lock
    printf 'Orbit repair: retire-smtp-lines kept the SMTP password file: Orbit could not be started on the rewritten %s; running repair again is safe.\n' "$environment_file" >&2
    return 1
  fi
  # Ready, and still saying the password is in its own Mail settings.
  deadline=$((SECONDS + smtp_retirement_ready_seconds))
  while :; do
    if mail_sending_gate_holds; then confirmed=1; break; fi
    ((SECONDS < deadline)) || break
    sleep 2
  done
  if [[ "$confirmed" != 1 ]]; then
    release_backup_restore_lock
    printf 'Orbit repair: retire-smtp-lines kept the SMTP password file: Orbit did not confirm its Mail settings after the restart; running repair again is safe.\n' >&2
    return 1
  fi
  # #1848 FIX-S1 addendum 3 item 1: each failure here names its step and path.
  if ! smtp_write_record restarted; then
    release_backup_restore_lock
    printf 'Orbit repair: retire-smtp-lines kept the SMTP password file: its step record %s could not be written after the restart (step 2); running repair again is safe.\n' "$smtp_retirement_record" >&2
    return 1
  fi

  # 3. Nothing mounts them now. The secret is deleted, never copied.
  if ! as_folder_owner rm -f -- "$smtp_overlay_file" "$smtp_secret_file"; then
    release_backup_restore_lock
    printf 'Orbit repair: retire-smtp-lines step 3 could not remove %s and %s as the deployment folder'"'"'s owner; running repair again is safe.\n' "$smtp_overlay_file" "$smtp_secret_file" >&2
    return 1
  fi

  # 4. The undo copy goes once Orbit confirms mail sending without the
  # secret (#1834); otherwise it is kept and named.
  smtp_write_record retired ||
    printf 'Orbit repair: retire-smtp-lines could not write its step record %s after step 3; the next run finishes it.\n' "$smtp_retirement_record" >&2 || true
  smtp_confirm_or_keep
  release_backup_restore_lock
}

# --- folder-moved / recreate-services (#1576) ---------------------------------

# Reads the com.docker.compose.project.working_dir label of every container of
# this project and compares each with this folder, logically and physically,
# ignoring trailing slashes. Sets $folder_old_path (first label naming a folder
# that no longer exists) and $folder_elsewhere_path (first label naming
# another folder that does exist), both empty when none. Returns 0 only when
# every label could be trusted; returns 1 (undecided) when the read failed, a
# line is malformed, or any label is not absolute, is over
# $max_folder_label_bytes, or holds a control character. A label that fails
# those tests is never printed, stored or compared.
scan_working_dir_labels() {
  local ps_output="" line="" container_id="" label="" trimmed="" physical="" ancestor=""
  local self_logical self_physical
  local LC_ALL=C

  folder_old_path=""
  folder_elsewhere_path=""
  [[ -n "$project" ]] || return 1

  ps_output="$(timeout "$docker_probe_timeout" docker ps -a \
    --filter "label=com.docker.compose.project=$project" \
    --format '{{.ID}}|{{.Label "com.docker.compose.project.working_dir"}}' 2>/dev/null)" || return 1

  self_logical="$PWD"
  self_physical="$(pwd -P 2>/dev/null)" || return 1
  while [[ "$self_logical" == */ && "$self_logical" != / ]]; do self_logical="${self_logical%/}"; done

  while IFS= read -r line || [[ -n "$line" ]]; do
    [[ -n "$line" ]] || continue
    container_id="${line%%|*}"
    label="${line#*|}"
    [[ "$line" == *'|'* && "$container_id" =~ ^[0-9a-f]{12,64}$ ]] || return 1
    [[ "$label" == /* && "${#label}" -le "$max_folder_label_bytes" ]] || return 1
    [[ "$label" != *[[:cntrl:]]* ]] || return 1
    # C1 controls (U+0080..U+009F) are two bytes in UTF-8.
    [[ "$label" != *$'\xc2'[$'\x80'-$'\x9f']* ]] || return 1

    trimmed="$label"
    while [[ "$trimmed" == */ && "$trimmed" != / ]]; do trimmed="${trimmed%/}"; done
    [[ "$trimmed" == "$self_logical" || "$trimmed" == "$self_physical" ]] && continue
    if [[ -e "$trimmed" ]]; then
      physical="$(CDPATH='' cd -P -- "$trimmed" 2>/dev/null && pwd -P)" || physical=""
      [[ -n "$physical" && "$physical" == "$self_physical" ]] && continue
      [[ -n "$folder_elsewhere_path" ]] || folder_elsewhere_path="$trimmed"
    else
      # Gone only when the nearest existing folder above it can be searched:
      # an unsearchable parent hides a folder that still exists (EACCES, not
      # ENOENT), and that is left undecided, never treated as moved.
      ancestor="${trimmed%/*}"
      while [[ -n "$ancestor" && ! -e "$ancestor" ]]; do ancestor="${ancestor%/*}"; done
      [[ -n "$ancestor" ]] || ancestor=/
      [[ -d "$ancestor" && -x "$ancestor" ]] || return 1
      [[ -n "$folder_old_path" ]] || folder_old_path="$trimmed"
    fi
  done <<< "$ps_output"
  return 0
}

# #2015: true for oidc-client-secret when OIDC is off, i.e. an owner-only,
# readable .env-orbit has ORBIT_AUTH_OIDC absent, empty or false (the app reads
# only "true" as on, config-contract.ts). Any other value, or a file Repair
# cannot trust or read: required. placeholder_ok, below, adds the
# OIDC_CLIENT_SECRET_FILE rule and is what the checks use.
secret_optional() {
  local value=""
  [[ "$1" == oidc-client-secret && -f "$environment_file" && ! -L "$environment_file" && -r "$environment_file" ]] || return 1
  has_mode "$environment_file" 600 || return 1
  # Absent only if no line names the key at all (export, padding, comments).
  value="$(read_environment_value ORBIT_AUTH_OIDC 2>/dev/null)" || ! grep -q ORBIT_AUTH_OIDC -- "$environment_file" || return 1
  [[ -z "$value" || "$value" == false ]]
}

# #2015 ruling, "placeholder-ok": the empty oidc-client-secret file is the
# right content. secret_optional (single sign-on off, .env-orbit trusted) and
# OIDC_CLIENT_SECRET_FILE not set: the installer writes the placeholder only
# then (configure-engine.ts ensureOidcSecretPlaceholder), and with the
# variable set the container refuses an empty file. "Set" is a non-empty value
# as read_environment_value reads it, or any export or indented line naming
# it (fail closed); a commented line does not count.
placeholder_ok() {
  local value=""
  secret_optional "$1" || return 1
  value="$(read_environment_value OIDC_CLIENT_SECRET_FILE 2>/dev/null)" || value=""
  [[ -z "$value" ]] || return 1
  ! grep -Eq '^([[:blank:]]+|[[:blank:]]*export[[:blank:]]+)OIDC_CLIENT_SECRET_FILE[[:blank:]]*=' -- "$environment_file"
}

# True when every managed secret file is present, non-empty, a regular
# non-symlink file with mode 600 inside a real mode-700 secrets directory
# (#2015: the empty placeholder, above, may be an empty regular file; never
# absent, which Docker cannot start with). Read fresh at execution time,
# never taken from the diagnosis.
secrets_all_ok_now() {
  local name path
  is_real_non_symlink_directory "$secrets_directory" || return 1
  has_mode "$secrets_directory" 700 || return 1
  for name in "${secret_names[@]}"; do
    path="$secrets_directory/$name"
    if [[ ! -L "$path" && -f "$path" && ! -s "$path" ]] && placeholder_ok "$name"; then continue; fi
    [[ -f "$path" && ! -L "$path" && -s "$path" ]] || return 1
    has_mode "$path" 600 || return 1
  done
  return 0
}

# True when .env-orbit is, right now, what the diagnosis trusted: a regular
# owner-only file whose every line is blank, a comment or KEY=value, and whose
# COMPOSE_PROJECT_NAME (when it sets one) is the project the diagnosis
# resolved. Compose reads this file again on `up`, so a file changed or broken
# since the diagnosis could otherwise name a different project.
environment_file_ok_now() {
  local line candidate
  managed_file_result=""
  check_managed_file "$environment_file" environment-file 600
  [[ "$managed_file_result" == ok ]] || return 1
  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line%$'\r'}"
    [[ "$line" =~ ^[[:blank:]]*(#.*)?$ ]] && continue
    [[ "$line" =~ ^(export[[:blank:]]+)?[A-Za-z_][A-Za-z0-9_]*= ]] || return 1
  done < "$environment_file"
  candidate="$(read_environment_value COMPOSE_PROJECT_NAME 2>/dev/null || true)"
  [[ -z "$candidate" || "$candidate" == "$project" ]] || return 1
  return 0
}

# Recreates this deployment's containers from this folder. Everything is read
# again here: the diagnosis may be stale, and recreating containers is only
# right while the old folder is still gone, no other folder owns the
# containers, no secret is missing and both managed files are present. Never
# removes a volume, never runs `down`, never moves or renames a folder.
do_recreate_services() {
  local refusal="" detail="" status=0

  refusal="$(restore_guard_refusal)"
  if [[ -n "$refusal" ]]; then
    :
  elif [[ -z "$project" || "$docker_available" != 1 ]]; then
    refusal="docker is not available"
  elif ! scan_working_dir_labels; then
    refusal="the containers' folder labels could not be read or trusted"
  elif [[ -n "$folder_elsewhere_path" ]]; then
    refusal="another folder that still exists ($folder_elsewhere_path) holds this deployment's containers; run Repair or Update from there"
  elif [[ -z "$folder_old_path" ]]; then
    refusal="no container names a folder that is gone, so there is nothing to recreate"
  elif [[ -L "$environment_file" || ! -f "$environment_file" ]]; then
    refusal="$environment_file is missing"
  elif ! environment_file_ok_now; then
    refusal="$environment_file has changed or is not valid (owner-only KEY=value lines naming this project)"
  elif [[ -L "$compose_file" || ! -f "$compose_file" ]]; then
    refusal="the Compose file $compose_file is missing"
  elif ! secrets_all_ok_now; then
    refusal="a secret is missing or has the wrong permissions"
  elif ! start_image_proof_ok; then
    # #2102: --force-recreate would otherwise put the app on another version.
    refusal="the app container was not made from the image ORBIT_IMAGE in .env-orbit names, or repair could not compare the two; a start would switch Orbit to another version, so update instead"
  elif [[ "$(id -u)" == 0 ]] && ! check_folder_owner; then
    # #1857 S1: as root, the lock is made as the folder's owner.
    refusal="$owner_refusal"
  fi

  # #1823 O-R2: take the lock for the whole compose call; a run that starts
  # meanwhile sees it held and refuses. #1857 S2: a missing backups folder or
  # lock file is made as the deployment folder's owner.
  [[ -n "$refusal" ]] || { acquire_backup_restore_lock_as_owner; refusal="$lock_refusal"; }
  if [[ -n "$refusal" ]]; then
    printf 'Orbit repair: recreate-services refused, nothing was changed: %s.\n' "$refusal" >&2
    return 1
  fi

  printf 'Orbit repair: recreate-services is recreating this deployment'"'"'s containers from this folder; they were created in %s, which no longer exists.\n' \
    "$folder_old_path" >&2
  # #1804 point 4: Docker's words on a failure, bounded and control-free, as
  # start-services gives them; stdout stays enum-only.
  detail="$(
    # #1893: repair's own process holds the backup/restore lock; the compose child does not.
    [[ -z "$held_lock_fd" ]] || exec {held_lock_fd}<&-
    set -o pipefail
    trap '' INT TERM HUP
    timeout --signal=TERM --kill-after=10s "$docker_recreate_timeout" \
      docker compose --project-name "$project" --env-file "$environment_file" \
      up -d --no-build --force-recreate </dev/null 2>&1 | docker_output_excerpt)" || status=$?
  release_backup_restore_lock
  [[ "$status" == 0 ]] && return 0
  if [[ -n "$detail" ]]; then
    printf 'Orbit repair: Docker said: %s\n' "$detail" >&2 || true
  fi
  printf 'Orbit repair: recreate-services failed; running it again is safe.\n' >&2
  return 1
}

# --- start-services (#1535) ------------------------------------------------
#
# Docker's output as one line a terminal and the launcher can show safely: the
# same reduction as install.sh's docker_output_excerpt (repair.sh is
# standalone and source-less, so this is a same-shape copy, not a shared
# function). Escape sequences, invalid UTF-8, C0 and UTF-8-encoded C1
# controls and the bidirectional overrides are removed; only lines that report
# a failure are kept (Compose's progress lines dropped; the last line when
# none reads as an error), joined with " | ", and only the last
# $docker_output_bound characters kept. Pipes only, no temporary file: the
# disk may be what is full.
docker_output_excerpt() {
  local esc=$'\033' joined
  joined="$(tail -c "$docker_capture_bytes" |
    LC_ALL=C sed -E "s|${esc}\\[[0-9;?]*[ -/]*[@-~]||g" |
    LC_ALL=C tr '\r\t' '\n ' |
    { if command -v iconv >/dev/null 2>&1; then iconv -c -f UTF-8 -t UTF-8 2>/dev/null || true; else cat; fi; } |
    LC_ALL=C sed $'s/\xc2[\x80-\x9f]//g; s/\xe2\x80[\xaa-\xae]//g; s/\xe2\x81[\xa6-\xa9]//g' |
    LC_ALL=C tr -d '\000-\010\013-\037\177' |
    LC_ALL=C awk '
      { gsub(/^ +| +$/, "") }
      length($0) == 0 { next }
      { last = $0 }
      /^(Network|Volume|Container|Image|Service) .* (Creating|Created|Recreate|Recreated|Starting|Started|Stopping|Stopped|Removing|Removed|Waiting|Healthy|Running|Exited|Pulling|Pulled|Building|Built|Skipped)$/ { next }
      tolower($0) ~ /error|fail|denied|refused|cannot|unable|no space|not found|invalid|timed out|timeout/ {
        printf "%s%s", separator, $0; separator = " | "; kept = 1
      }
      END { if (!kept && length(last) > 0) printf "%s", last }')" || joined=""
  if ((${#joined} > docker_output_bound)); then
    joined="...${joined: -$((docker_output_bound - 3))}"
  fi
  printf '%s' "$joined"
}

# #2054: true when this project's orbit-app container, if it has one in any
# state, was made from the image ORBIT_IMAGE in .env-orbit names. A start with
# no --no-recreate would otherwise let Compose replace the app on another
# version and run its migrations, which is the update's job. Exactly one app
# container, ORBIT_IMAGE in one of the two accepted forms
# (check_application_container), and `docker image inspect` giving the id the
# container's .Image holds (check_image_identity's comparison); anything else is
# false. No app container: true, nothing to compare. A read at execution, never
# a finding. Start and recreate call it before the lock, retire-smtp under it.
start_image_proof_ok() {
  local app_ids pinned_image pinned_image_id container_image_id
  local -r image_id_pattern='^sha256:[0-9a-f]{64}$'
  app_ids="$(timeout "$docker_probe_timeout" docker ps -a \
    --filter "label=com.docker.compose.project=$project" \
    --filter "label=com.docker.compose.service=orbit-app" \
    --format '{{.ID}}' </dev/null 2>/dev/null)" || return 1
  [[ -n "$app_ids" ]] || return 0
  [[ "$app_ids" != *$'\n'* && "$app_ids" =~ ^[0-9a-f]{12,64}$ ]] || return 1
  pinned_image="$(read_environment_value ORBIT_IMAGE 2>/dev/null)" || return 1
  [[ "$pinned_image" =~ ^[A-Za-z0-9._:/-]+@sha256:[0-9a-f]{64}$ ||
     "$pinned_image" =~ ^orbit-local:[0-9a-f]{12}$ ]] || return 1
  pinned_image_id="$(timeout "$docker_probe_timeout" docker image inspect \
    --format '{{.Id}}' "$pinned_image" </dev/null 2>/dev/null)" || return 1
  [[ "$pinned_image_id" =~ $image_id_pattern ]] || return 1
  container_image_id="$(timeout "$docker_probe_timeout" docker inspect \
    --format '{{.Image}}' "$app_ids" </dev/null 2>/dev/null)" || return 1
  [[ "$container_image_id" =~ $image_id_pattern ]] || return 1
  [[ "$container_image_id" == "$pinned_image_id" ]]
}

# #2054: sets $start_set and $left_running (space-separated, in the order
# `config --services` gives) for this deployment, read at execution: every
# service the Compose files declare, minus those with any container of this
# project whose state is not exited, created or dead. Returns 1, setting
# neither, when either read fails, the service list is empty, or a name or a
# container line is not one repair can trust. $paused_services holds the
# required services with a paused container (#1990): Compose leaves one as it
# is, so a start cannot bring Orbit up.
start_set=""
left_running=""
paused_services=""
read_start_set() {
  local services="" containers="" service state extra name
  local -A busy=() paused=()
  local -r name_pattern='^[A-Za-z0-9][A-Za-z0-9_.-]*$'
  start_set=""
  left_running=""
  paused_services=""
  services="$(
    [[ -z "$held_lock_fd" ]] || exec {held_lock_fd}<&-
    timeout "$docker_probe_timeout" docker compose --project-name "$project" --env-file "$environment_file" config --services </dev/null 2>/dev/null)" || return 1
  containers="$(
    [[ -z "$held_lock_fd" ]] || exec {held_lock_fd}<&-
    timeout "$docker_probe_timeout" docker ps -a \
      --filter "label=com.docker.compose.project=$project" \
      --format '{{.Label "com.docker.compose.service"}} {{.State}}' </dev/null 2>/dev/null)" || return 1
  while IFS= read -r name; do
    [[ -n "$name" ]] || continue
    [[ "$name" =~ $name_pattern ]] || return 1
  done <<< "$services"
  [[ "$services" =~ [^[:space:]] ]] || return 1
  while IFS=' ' read -r service state extra; do
    [[ -n "$service$state$extra" ]] || continue
    [[ "$service" =~ $name_pattern && "$state" =~ ^[a-z]+$ && -z "$extra" ]] || return 1
    case "$state" in
      exited | created | dead) ;;
      *) busy[$service]=1 ;;
    esac
    [[ "$state" != paused || " ${required_services[*]} " != *" $service "* ]] || paused[$service]=1
  done <<< "$containers"
  while IFS= read -r name; do
    [[ -n "$name" ]] || continue
    [[ -z "${paused[$name]:-}" ]] || paused_services="${paused_services:+$paused_services }$name"
    if [[ -n "${busy[$name]:-}" ]]; then
      left_running="${left_running:+$left_running }$name"
    else
      start_set="${start_set:+$start_set }$name"
    fi
  done <<< "$services"
  return 0
}

# Compose's own reconcile, with this deployment's project and files (the same
# --project-name/--env-file pair every other compose call here uses, so
# COMPOSE_FILE in .env-orbit selects the files), scoped to the services that
# are not running (#2054): `up -d --no-build --no-deps <those services>`.
# Compose makes a stopped container again only when its settings changed,
# starts an unchanged one as it is and creates a missing one; a running
# container is never named, so never touched, and a service left alone is
# named on stderr. No service to start: no Compose call (`up` with no names
# means every service). A paused required service refuses the start (#1990).
# It never builds, never removes a container Compose
# does not know about, and never tears anything down. Bounded like
# install.sh's compose up (#1518): `timeout` runs it in a process group of its
# own, INT/TERM/HUP are ignored around the capture so a stop does not cut it
# part-way, and stdin is closed. Returns 0 when Compose succeeds or there is
# nothing to start, 1 otherwise, with Docker's words on stderr as one bounded
# `Docker said:` line. $1 is accepted for call-site symmetry.
do_start_services() {
  local detail="" status=0 refusal="" left_list=""
  local -a start_services=()
  if [[ -z "$project" || "$docker_available" != 1 ]]; then
    return 1
  fi
  # Everything a start depends on is read again here (#1798, #1804, #2054):
  # the plan may be stale.
  refusal="$(restore_guard_refusal)"
  if [[ -n "$refusal" ]]; then
    :
  elif ! scan_working_dir_labels; then
    refusal="the containers' folder labels could not be read or trusted"
  elif [[ -n "$folder_elsewhere_path" ]]; then
    refusal="another folder that still exists ($folder_elsewhere_path) holds this deployment's containers; run Repair or Update from there"
  elif [[ -n "$folder_old_path" ]]; then
    refusal="this deployment's containers were created in $folder_old_path, which no longer exists; re-run repair to plan recreate-services"
  elif [[ -L "$environment_file" || ! -f "$environment_file" ]]; then
    refusal="$environment_file is missing"
  elif ! environment_file_ok_now; then
    refusal="$environment_file has changed or is not valid (owner-only KEY=value lines naming this project)"
  elif [[ -L "$compose_file" || ! -f "$compose_file" ]]; then
    refusal="the Compose file $compose_file is missing"
  elif ! secrets_all_ok_now; then
    refusal="a secret is missing or has the wrong permissions"
  elif ! start_image_proof_ok; then
    refusal="the app container was not made from the image ORBIT_IMAGE in .env-orbit names, or repair could not compare the two; a start would switch Orbit to another version, so update instead"
  elif database_data_missing_now; then
    if [[ "$database_volume_list_failed" == 1 ]]; then
      refusal="there is no database container and repair could not list Docker's volumes, so it can't tell whether the database's data is there; check with docker volume ls, then re-run repair"
    else
      refusal="there is no database container and no database volume, so starting Orbit would make a new, empty database; restore from a backup or run the installer"
    fi
  elif [[ "$(id -u)" == 0 ]] && ! check_folder_owner; then
    # #1857 S1: as root, the lock is made as the folder's owner.
    refusal="$owner_refusal"
  fi
  # #1857 S2: a missing backups folder or lock file is made as the
  # deployment folder's owner.
  [[ -n "$refusal" ]] || { acquire_backup_restore_lock_as_owner; refusal="$lock_refusal"; }
  # #2054: the start set is read under the lock, so it is what Compose acts on.
  if [[ -z "$refusal" ]] && ! read_start_set; then
    release_backup_restore_lock
    refusal="repair could not list this deployment's services or their containers"
  fi
  if [[ -z "$refusal" && -n "$paused_services" ]]; then
    release_backup_restore_lock
    if [[ "$paused_services" == *" "* ]]; then
      refusal="the $paused_services containers are paused; resume them with docker unpause, then re-run repair"
    else
      refusal="the $paused_services container is paused; resume it with docker unpause, then re-run repair"
    fi
  fi
  if [[ -n "$refusal" ]]; then
    printf 'Orbit repair: start-services refused, nothing was changed: %s.\n' "$refusal" >&2
    return 1
  fi
  if [[ -z "$start_set" ]]; then
    release_backup_restore_lock
    return 0
  fi
  read -r -a start_services <<< "$start_set"
  detail="$(
    # #1893: repair's own process holds the backup/restore lock; the compose child does not.
    [[ -z "$held_lock_fd" ]] || exec {held_lock_fd}<&-
    set -o pipefail
    trap '' INT TERM HUP
    timeout --signal=TERM --kill-after=10s "${docker_compose_up_timeout_seconds}s" \
      docker compose --project-name "$project" --env-file "$environment_file" up -d --no-build --no-deps "${start_services[@]}" \
      </dev/null 2>&1 | docker_output_excerpt)" || status=$?
  release_backup_restore_lock
  if [[ "$status" == 0 ]]; then
    if [[ -n "$left_running" ]]; then
      left_list="${left_running// /, }"
      printf 'Orbit repair: start-services left these running services as they are: %s. If their settings changed since they were made, update to load them.\n' \
        "$left_list" >&2 || true
    fi
    return 0
  fi
  if [[ -n "$detail" ]]; then
    printf 'Orbit repair: Docker said: %s\n' "$detail" >&2 || true
  fi
  if ((status == 124 || status == 137)); then
    printf 'Orbit repair: Docker Compose did not finish within %s s, so it was stopped.\n' \
      "$docker_compose_up_timeout_seconds" >&2 || true
  fi
  return 1
}

# --- confirmation ------------------------------------------------------------
#
# Returns 0 (proceed) or 1 (declined). See "Confirmation model" and
# "Machine prompts" above for the full priority order and wire grammar.
confirm_safe_batch() {
  local safe_count="$1" answer=""

  if [[ "$machine_prompts" == 1 ]]; then
    print_plan_preview
    printf 'prompt field=safe-batch kind=confirm required=true attempt=1\n'
    if IFS= read -r answer && [[ "$answer" == y ]]; then
      printf 'prompt-accept field=safe-batch\n'
      return 0
    fi
    printf 'prompt-abort field=safe-batch\n'
    return 1
  fi

  if [[ "$interactive" == 1 ]]; then
    print_plan_preview
    printf 'Orbit repair: %d safe action(s) proposed above. Proceed? [y/N] ' "$safe_count" >&2
    if IFS= read -r answer && [[ "$answer" == y || "$answer" == Y ]]; then
      return 0
    fi
    return 1
  fi

  # Non-interactive automation: --safe-only is mandatory alongside --execute
  # in this slice, so reaching here already means this is the automation
  # contract's intended unattended path — proceed without a prompt.
  return 0
}

# --- stage two: rotate-database-credential (--execute --dangerous) ---------
#
# See "EXECUTE MODE (--execute --dangerous)" in the header for the full
# design rationale this section implements.

# Mirrors configure.sh's own generate_hex_secret exactly (same primitive,
# same fallback, same format check) — repair.sh is deliberately
# standalone/source-less (see the top-of-file header note) so this is a
# same-shape reimplementation, not a shared function.
generate_hex_secret() {
  local secret=""

  if command -v openssl >/dev/null 2>&1; then
    secret="$(openssl rand -hex 32)" || secret=""
  elif [[ -r /dev/urandom ]] && command -v od >/dev/null 2>&1; then
    secret="$(od -An -N32 -tx1 /dev/urandom | tr -d '[:space:]')" || secret=""
  fi

  [[ "$secret" =~ ^[0-9a-fA-F]{64}$ ]] || return 1
  printf '%s' "${secret,,}"
}

# Re-resolves this deployment's orbit-db container id and its configured
# POSTGRES_USER/POSTGRES_DB, exactly like check_database_reachability above
# (deliberately re-implemented rather than shared — see that function's own
# "never trusting diagnosis-time state" precedent for restart-services).
# Sets globals $rotate_pg_user/$rotate_pg_db/$rotate_db_id ($rotate_db_id is
# empty when no single unambiguous container was found).
resolve_rotate_db_identity() {
  local candidate db_ids
  rotate_pg_user=orbit
  rotate_pg_db=orbit
  rotate_db_id=""

  if [[ "$env_status" == ok ]]; then
    candidate="$(read_environment_value POSTGRES_USER 2>/dev/null || true)"
    [[ "$candidate" =~ ^[A-Za-z0-9_]+$ ]] && rotate_pg_user="$candidate"
    candidate="$(read_environment_value POSTGRES_DB 2>/dev/null || true)"
    [[ "$candidate" =~ ^[A-Za-z0-9_]+$ ]] && rotate_pg_db="$candidate"
  fi

  db_ids="$(timeout "$docker_probe_timeout" docker ps -a \
    --filter "label=com.docker.compose.project=$project" \
    --filter "label=com.docker.compose.service=$db_service_host" \
    --format '{{.ID}}' 2>/dev/null || true)"
  if [[ -n "$db_ids" && "$db_ids" != *$'\n'* && "$db_ids" =~ ^[0-9a-f]{12,64}$ ]]; then
    rotate_db_id="$db_ids"
  fi
}

# Invokes the ORBKEK01 CLI (issue #296 slice 1's scripts/recovery-crypto.mjs,
# reused unmodified) inside a one-off orbit-app container, exactly like
# export-recovery-bundle.sh does for the document KEK — see "Passphrase —
# the checkpoint" above for the full rationale, including why the passphrase
# only ever travels over this child's stdin. The bundle goes to stdout, for
# the deployment folder's owner to write (smtp_owner_write, #1872 V3).
checkpoint_encrypt_postgres_password() {
  printf '%s' "$checkpoint_passphrase" | timeout "$docker_checkpoint_timeout" \
    docker compose --project-name "$project" --env-file "$environment_file" \
    run --rm --no-deps -T --entrypoint node orbit-app \
    /opt/orbit/scripts/recovery-crypto.mjs encrypt /run/secrets/orbit-postgres-password \
    2>/dev/null
}

# Mirrors import-recovery-bundle.sh's own bind-mount-and-decrypt pattern.
# Prints the recovered 64-hex-character value on stdout (the caller alone is
# responsible for never printing it onward) or nothing on failure. $1 is
# the mount's source: the bundle itself, or as root its private copy
# (checkpoint_private_copy, #1875 W4).
checkpoint_decrypt_verify() {
  local mount_source="$1"
  printf '%s' "$checkpoint_passphrase" | timeout "$docker_checkpoint_timeout" \
    docker compose --project-name "$project" --env-file "$environment_file" \
    run --rm --no-deps -T \
    --volume "$mount_source:/recovery/postgres-password.enc:ro" \
    --entrypoint node orbit-app \
    /opt/orbit/scripts/recovery-crypto.mjs decrypt /recovery/postgres-password.enc 2>/dev/null
}

# #1875 W4: as root, the decrypt check never mounts a path in the
# deployment folder, which its owner controls: root reads the bundle through
# the bounded read (smtp_read_file: no link followed, regular file only,
# 1 MiB, time limit) into a new mktemp file (mode 600) of its own outside
# the folder (copy to a trusted location, then use), and that copy is
# mounted read-only. Its name is in $checkpoint_bundle_copy until it is
# removed, whatever the check's result (the EXIT trap removes it too).
# Returns 1, with no copy left, when the read fails: the check then cannot
# be made, which is never a pass.
checkpoint_bundle_copy=""
checkpoint_private_copy() {
  checkpoint_bundle_copy="$(mktemp "${TMPDIR:-/tmp}/orbit-repair-checkpoint-bundle.XXXXXX")" || {
    checkpoint_bundle_copy=""
    return 1
  }
  if ! smtp_read_file "$1" > "$checkpoint_bundle_copy" ||
    [[ ! -s "$checkpoint_bundle_copy" ]]; then
    discard_checkpoint_copy
    return 1
  fi
}

discard_checkpoint_copy() {
  [[ -z "$checkpoint_bundle_copy" ]] || rm -f -- "$checkpoint_bundle_copy"
  checkpoint_bundle_copy=""
}

validate_checkpoint_passphrase() {
  [[ "${#1}" -ge "$min_recovery_passphrase_length" ]] && printf '%s' "$1"
}

classify_checkpoint_passphrase_rejection() {
  if [[ -z "$1" ]]; then printf 'empty'; else printf 'too-short'; fi
}

# Collects and confirms the checkpoint passphrase (bounded at 3 attempts per
# field, matching configure.sh's own machine_prompt_collect convention).
# Sets the global $checkpoint_passphrase on success (0); leaves it empty and
# returns 1 on refusal/EOF. Never prints the passphrase itself, in either
# mode.
prompt_checkpoint_passphrase() {
  checkpoint_passphrase=""
  local attempt input value=""

  if [[ "$machine_prompts" == 1 ]]; then
    attempt=1
    while ((attempt <= 3)); do
      printf 'prompt field=checkpoint-passphrase kind=secret required=true attempt=%d\n' "$attempt"
      if ! IFS= read -r input; then
        printf 'prompt-abort field=checkpoint-passphrase\n'
        return 1
      fi
      if value="$(validate_checkpoint_passphrase "$input")"; then
        printf 'prompt-accept field=checkpoint-passphrase\n'
        input=""
        break
      fi
      printf 'prompt-reject field=checkpoint-passphrase reason=%s\n' "$(classify_checkpoint_passphrase_rejection "$input")"
      input=""
      attempt=$((attempt + 1))
      if ((attempt > 3)); then
        printf 'prompt-abort field=checkpoint-passphrase\n'
        return 1
      fi
    done

    attempt=1
    while ((attempt <= 3)); do
      printf 'prompt field=checkpoint-passphrase-confirm kind=secret required=true attempt=%d\n' "$attempt"
      if ! IFS= read -r input; then
        printf 'prompt-abort field=checkpoint-passphrase-confirm\n'
        value=""
        return 1
      fi
      if [[ "$input" == "$value" ]]; then
        printf 'prompt-accept field=checkpoint-passphrase-confirm\n'
        checkpoint_passphrase="$value"
        input=""
        value=""
        return 0
      fi
      printf 'prompt-reject field=checkpoint-passphrase-confirm reason=mismatch\n'
      input=""
      attempt=$((attempt + 1))
      if ((attempt > 3)); then
        printf 'prompt-abort field=checkpoint-passphrase-confirm\n'
        value=""
        return 1
      fi
    done
  fi

  if [[ "$interactive" == 1 ]]; then
    attempt=1
    while ((attempt <= 3)); do
      printf 'Orbit repair: checkpoint passphrase (at least %d characters, input hidden): ' \
        "$min_recovery_passphrase_length" >&2
      if ! IFS= read -r -s input; then
        printf '\n' >&2
        printf 'Orbit repair: no passphrase received; refusing to rotate the database credential.\n' >&2
        return 1
      fi
      printf '\n' >&2
      if value="$(validate_checkpoint_passphrase "$input")"; then
        input=""
        break
      fi
      input=""
      attempt=$((attempt + 1))
      if ((attempt > 3)); then
        printf 'Orbit repair: no valid passphrase received; refusing to rotate the database credential.\n' >&2
        return 1
      fi
      printf 'Orbit repair: passphrase must be at least %d characters; %d attempt(s) remaining.\n' \
        "$min_recovery_passphrase_length" "$((3 - attempt + 1))" >&2
    done

    attempt=1
    while ((attempt <= 3)); do
      printf 'Orbit repair: confirm checkpoint passphrase (input hidden): ' >&2
      if ! IFS= read -r -s input; then
        printf '\n' >&2
        printf 'Orbit repair: no confirmation received; refusing to rotate the database credential.\n' >&2
        value=""
        return 1
      fi
      printf '\n' >&2
      if [[ "$input" == "$value" ]]; then
        checkpoint_passphrase="$input"
        input=""
        value=""
        return 0
      fi
      input=""
      attempt=$((attempt + 1))
      if ((attempt > 3)); then
        printf 'Orbit repair: passphrases did not match; refusing to rotate the database credential.\n' >&2
        value=""
        return 1
      fi
      printf 'Orbit repair: passphrases did not match; %d attempt(s) remaining.\n' "$((3 - attempt + 1))" >&2
    done
  fi

  return 1
}

# Step 1 of the rotate-database-credential iterator. Returns 0 (checkpoint
# step satisfied — either verified-created, or legitimately nothing to
# preserve) or 1 (failed — the caller must stop before any database
# mutation). Sets $checkpoint_bundle_path (relative to $repo_dir) only when
# a bundle was actually created. See "Passphrase — the checkpoint" and
# "Checkpoint verification" above for the full rationale.
do_checkpoint_step() {
  checkpoint_bundle_path=""
  local secret_path="$secrets_directory/postgres-password"
  local original_hex="" recovered_hex="" checkpoint_dir="" bundle_path=""
  local verify_status=0

  if ! is_regular_non_symlink_file "$secret_path" || ! has_mode "$secret_path" 600; then
    printf 'Orbit repair: no existing postgres-password secret to preserve; proceeding without a content checkpoint.\n' >&2
    return 0
  fi
  original_hex="$(tr -d '\r\n' < "$secret_path" 2>/dev/null || true)"
  if [[ ! "$original_hex" =~ ^[0-9a-fA-F]{64}$ ]]; then
    printf 'Orbit repair: the current postgres-password secret is not in the expected format; proceeding without a content checkpoint.\n' >&2
    original_hex=""
    return 0
  fi

  if ! prompt_checkpoint_passphrase; then
    original_hex=""
    return 1
  fi

  # #1872 V3: the folder (mode 700) and the bundle in it (mode 600, by
  # rename from a root-chosen name beside it that the owner creates
  # exclusively, #1873 X1) are made by the deployment
  # folder's owner; root only produces the bundle's bytes.
  owner_private_dir checkpoint_dir ./.orbit-repair-checkpoint. || {
    # #1872 V10: a folder its timed-out owner step made and could not
    # remove is settled (named, kept) like any checkpoint of this run.
    [[ -z "$checkpoint_dir" ]] || run_checkpoint_dirs+=("$checkpoint_dir")
    checkpoint_passphrase=""
    original_hex=""
    return 1
  }
  run_checkpoint_dirs+=("$checkpoint_dir")

  bundle_path="$checkpoint_dir/postgres-password.orbkek"
  if ! smtp_owner_write "$checkpoint_dir" "postgres-password.orbkek.XXXXXX" 600 "$bundle_path" \
    checkpoint_encrypt_postgres_password || [[ ! -s "$bundle_path" ]]; then
    printf 'Orbit repair: could not create the pre-rotation checkpoint; refusing to rotate the database credential.\n' >&2
    checkpoint_passphrase=""
    original_hex=""
    as_folder_owner rm -rf -- "$checkpoint_dir" || true
    return 1
  fi

  if [[ "$(id -u)" == 0 ]]; then
    if ! checkpoint_private_copy "$bundle_path"; then
      printf 'Orbit repair: cannot check the pre-rotation checkpoint %s: it could not be read as a regular file, so it is not trusted; refusing to rotate the database credential.\n' "$bundle_path" >&2
      checkpoint_passphrase=""
      original_hex=""
      as_folder_owner rm -rf -- "$checkpoint_dir" || true
      return 1
    fi
    recovered_hex="$(checkpoint_decrypt_verify "$checkpoint_bundle_copy")" || verify_status=$?
    discard_checkpoint_copy
  else
    recovered_hex="$(checkpoint_decrypt_verify "$repo_dir/$bundle_path")" || verify_status=$?
  fi
  if [[ "$verify_status" != 0 || "$recovered_hex" != "$original_hex" ]]; then
    printf 'Orbit repair: the pre-rotation checkpoint failed verification; refusing to rotate the database credential.\n' >&2
    checkpoint_passphrase=""
    original_hex=""
    recovered_hex=""
    as_folder_owner rm -rf -- "$checkpoint_dir" || true
    return 1
  fi

  checkpoint_passphrase=""
  original_hex=""
  recovered_hex=""
  checkpoint_bundle_path="$bundle_path"
  printf 'Orbit repair: pre-rotation checkpoint created and verified at %s\n' "$checkpoint_dir" >&2
  printf 'Orbit repair: (passphrase-encrypted, ORBKEK01 format; keep the passphrase — Orbit never stores it — until this file is gone; repair removes it once a re-check is clean.)\n' >&2
  return 0
}

# Step 2. Generates a fresh credential, stages it to the FIXED
# $staged_postgres_password_path, by rename from a root-chosen name in the
# same folder that the owner creates exclusively (#1873 X1), BEFORE touching the database (see "Step
# iterator" above for why), then rotates the database role over a
# local-socket (trust-auth) connection so no prior knowledge of the
# database's current password is ever required.
do_rotate_credential_step() {
  resolve_rotate_db_identity
  [[ -n "$rotate_db_id" ]] || return 1
  is_real_non_symlink_directory "$secrets_directory" || return 1
  has_mode "$secrets_directory" 700 || return 1

  local new_password="" status=0
  new_password="$(generate_hex_secret)" || return 1
  # #1872 V4: the deployment folder's owner creates the root-chosen file
  # exclusively (#1873 X1), writes the
  # password it reads on stdin (printf is a builtin: on no command line),
  # sets mode 600 and renames it onto the staged name (smtp_owner_write).
  if ! smtp_owner_write . "$secrets_directory/.installing.XXXXXX" 600 "$staged_postgres_password_path" \
    printf '%s\n' "$new_password"; then
    new_password=""
    return 1
  fi

  # Delivered over psql's stdin (`-f -`), never as a `-c`/argv value — see
  # "Step iterator" above for the full rationale, including why both
  # interpolated values are injection-safe by prior validation regardless.
  printf 'ALTER ROLE "%s" WITH PASSWORD '"'"'%s'"'"';\n' "$rotate_pg_user" "$new_password" |
    timeout "$docker_rotate_timeout" docker exec -i "$rotate_db_id" \
      psql -v ON_ERROR_STOP=1 -U "$rotate_pg_user" -d "$rotate_pg_db" -f - \
      >/dev/null 2>&1 || status=$?
  new_password=""
  [[ "$status" == 0 ]]
}

# Step 3. Same-directory rename of the staged credential onto the live
# secret — re-verifies the secrets directory immediately before acting,
# exactly like fix-permissions's own TOCTOU re-check.
do_update_config_step() {
  [[ -f "$staged_postgres_password_path" && ! -L "$staged_postgres_password_path" ]] || return 1
  is_real_non_symlink_directory "$secrets_directory" || return 1
  has_mode "$secrets_directory" 700 || return 1
  # #1875 W1: as root in a folder another user owns, the rename is that
  # owner's (as_folder_owner, under the #1858 limits; the owner check ran
  # before the rotation), with -T so a folder planted at the name is never
  # renamed into. On failure the staged file stays for the guidance line.
  as_folder_owner mv -T -- "$staged_postgres_password_path" "$secrets_directory/postgres-password"
}

# Step 4 of the rotation, and the reason it is not do_restart_services itself.
#
# update-config lands the new secret with a rename of a newly made file, which is
# what makes a half-written secret impossible -- and which necessarily gives
# the path a NEW inode. A Compose `file:` secret is a bind mount of an inode,
# not of a path, so any container that keeps running across that rename holds
# the old file indefinitely. A plain `docker restart` re-resolves it.
#
# Postgres itself does not care: it read that file once, at initdb, and
# authenticates from its own catalogue thereafter. Repair's credential probe
# does care, because it reads the file through the database container -- so
# without this the rotation would complete correctly and then be diagnosed as
# failed by the very check meant to confirm it (#629).
#
# The database restarts first, so the application comes back against a
# database that has already finished restarting. Both must succeed: a rotation
# that cannot be verified afterwards is not a rotation that can be reported
# done.
do_restart_services_after_rotation() {
  restart_compose_service orbit-db || return 1
  restart_compose_service orbit-app
}

# Step 4 reuses do_restart_services verbatim (it already ignores its own
# unused positional argument, and its target is unconditionally orbit-app —
# see that function above).

declare -A dangerous_step_fn=(
  [checkpoint]=do_checkpoint_step
  [rotate-credential]=do_rotate_credential_step
  [update-config]=do_update_config_step
  [restart-services]=do_restart_services_after_rotation
)

# Independently callable per step — see the "Stage-two dangerous-step
# iterator" note near RESERVED CLASSES above for why this indirection
# (rather than one monolithic function) is deliberate.
#
# restart-services is special-cased here: do_restart_services memoizes its
# result per service (issue #383 finding 1) so that two safe-batch findings
# resolving to the same restart don't restart the container twice in one
# run. But that memo must never survive into the dangerous batch's own
# restart-services step — if the safe batch already restarted orbit-app
# (e.g. for application-unhealthy) before rotate-database-credential's own
# step 4 runs, the memo would make step 4 a silent no-op and the container
# would never pick up the freshly rotated credential. Clearing it right
# before this dispatch guarantees the post-rotation restart always
# executes, regardless of what ran earlier in the same --execute call.
run_dangerous_step() {
  local step="$1" fn
  fn="${dangerous_step_fn[$step]:-}"
  [[ -n "$fn" ]] || return 1
  if [[ "$step" == restart-services ]]; then
    # Both services the rotation restarts (#629), for the same reason: a memo
    # left by anything earlier in this run would make the post-rotation
    # restart a silent no-op, and a container that never restarts keeps the
    # pre-rotation secret file.
    unset 'service_restart_result[orbit-db]'
    unset 'service_restart_result[orbit-app]'
  fi
  "$fn"
}

# The straight-through cadence over $rotate_database_credential_steps — see
# "Step iterator" above. Stops at the first failing step; sets
# $dangerous_failure_reason to checkpoint-failed (step 1) or step-failed
# (steps 2-4) and prints stderr recovery guidance referencing the checkpoint
# (and, once step 2 has run, the staged new-credential path) before
# returning 1.
run_rotate_database_credential_steps() {
  local step
  dangerous_failure_reason=none
  # #1858 T5, #1872 V1/V4: the action an owner step's line names; as root,
  # the owner check before the passphrase prompt and any write.
  owner_action=rotate-database-credential
  if ! refuse_unless_owner_writes rotate-database-credential "$secrets_directory"; then
    dangerous_failure_reason="checkpoint-failed"
    return 1
  fi
  for step in "${rotate_database_credential_steps[@]}"; do
    if ! run_dangerous_step "$step"; then
      if [[ "$step" == checkpoint ]]; then
        dangerous_failure_reason="checkpoint-failed"
      elif [[ "$step" == restart-services ]]; then
        # O2-R2: by this step the rotation has already fully landed — the
        # database role's password was already changed (rotate-credential)
        # and the new secret file is already in place (update-config); only
        # restarting the containers to pick it up failed. The checkpoint
        # holds the OLD credential, which no longer matches the database at
        # this point, so printing the usual "recoverable from the
        # checkpoint" guidance here would send the operator to restore a
        # value that would now MISMATCH rather than fix anything.
        dangerous_failure_reason="step-failed"
        printf "Orbit repair: stage two step '%s' failed.\n" "$step" >&2
        printf 'Orbit repair: the database credential was already rotated and the new secret file is already in place; only restarting the containers failed.\n' >&2
        printf 'Orbit repair: restart orbit-db, then orbit-app, yourself to pick up the new credential.\n' >&2
        print_manual_restart_commands orbit-db orbit-app
        printf 'Orbit repair: do not restore the checkpoint now — it holds the OLD credential, which no longer matches the database and would reintroduce the mismatch.\n' >&2
      else
        dangerous_failure_reason="step-failed"
        printf "Orbit repair: stage two step '%s' failed.\n" "$step" >&2
        if [[ -n "$checkpoint_bundle_path" ]]; then
          printf 'Orbit repair: the pre-rotation credential remains recoverable from the checkpoint at %s\n' \
            "$checkpoint_bundle_path" >&2
          printf 'Orbit repair: (decrypt it with your checkpoint passphrase — see "EXECUTE MODE (--execute --dangerous)" in scripts/repair.sh for the exact command).\n' >&2
        fi
        if [[ "$step" != rotate-credential && -e "$staged_postgres_password_path" ]]; then
          printf 'Orbit repair: a newly rotated credential is already staged at %s;\n' \
            "$staged_postgres_password_path" >&2
          printf 'Orbit repair: move it into place as %s/postgres-password if the database still accepts it.\n' \
            "$secrets_directory" >&2
        fi
      fi
      return 1
    fi
  done
  return 0
}

# Dangerous-batch step for regenerate-secret: mints a fresh secret for one
# target. Only ever reached for a target whose secret-missing finding
# resolved to regenerate-secret at diagnosis time — never postgres-password
# with a retained database volume, never document-kek with a retained
# document volume, never oidc-client-secret or vapid-private-key
# (resolve_secret_missing_action and the EXCEPTIONs in the header route
# those to rotate-database-credential / manual instead).
#
# Ownership re-proof immediately before mutating (ADR-0014 decision 4),
# mirroring fix-permissions' own TOCTOU re-check: the secrets directory must
# still be real/non-symlink/mode 700, and the target must still be
# genuinely missing (absent, or present but empty — exactly Step 3's own
# secret-missing precondition) — this NEVER overwrites a secret that
# appeared in the confirmation gap.
#
# The write itself mirrors configure.sh's ensure_secret_file discipline
# (scripts/configure.sh:777-802) exactly, not a different one invented here:
# staged under the secrets directory at a name repair chooses, which the
# deployment folder's owner creates exclusively (dd conv=excl under umask
# 077: mode 600 atomically, before any content is written; #1873 X1), content written,
# mode 600 set again defensively, then an atomic same-directory rename onto
# the live secret path. No checkpoint step: the finding only ever fires when
# the secret file is absent/empty, so there is no valid prior content to
# preserve — see backup=not-required's own comment on backup_for_action.
do_regenerate_secret_step() {
  local target="$1"
  local path="$secrets_directory/$target"
  local new_secret=""

  is_real_non_symlink_directory "$secrets_directory" || return 1
  has_mode "$secrets_directory" 700 || return 1
  if [[ -e "$path" ]]; then
    [[ ! -L "$path" && -f "$path" && ! -s "$path" ]] || return 1
  fi

  new_secret="$(generate_hex_secret)" || return 1
  # #1872 V4: made, written from stdin (printf is a builtin: the secret is
  # on no command line), set to mode 600 and renamed into place by the
  # deployment folder's owner (smtp_owner_write); nothing is left on failure.
  smtp_owner_write . "$secrets_directory/.installing.XXXXXX" 600 "$path" printf '%s\n' "$new_secret" || {
    new_secret=""
    return 1
  }
  new_secret=""
}

# O-F1/O-F4 (#1670): the manual restart guidance names the same command
# repair itself uses (restart_compose_service: `docker restart <container>`).
# Compose's own "up -d" is not a substitute: it leaves a running container
# whose configuration is unchanged alone, so a fresh secret file would never
# be read. Compose's "ps -q <service>" finds the container the same way
# repair's own label lookup does. Prints commands only, never a secret.
print_manual_restart_commands() {
  local service
  printf 'Orbit repair: the commands below restart each service; if docker reports no such container "", that service is not running: start Orbit instead.\n' >&2
  printf 'Orbit repair: from the install directory, in this order:\n' >&2
  for service in "$@"; do
    # shellcheck disable=SC2016  # expanded by the operator's shell, not this one
    printf 'Orbit repair:   docker restart "$(docker compose --env-file .env-orbit ps -q %s)"\n' "$service" >&2
  done
}

# The straight-through cadence over every deferred regenerate-secret target,
# one do_regenerate_secret_step call per target, in the same order the
# targets were deferred (session-secret, postgres-password, document-kek —
# Step 3's own scan order; never oidc-client-secret, SF2-F10, and never
# vapid-private-key, #2053). Stops at the
# first failing target, exactly like run_rotate_database_credential_steps
# above (ADR-0014
# decision 8: "the iterator... stops at the first failed step; nothing
# later runs"). No checkpoint bundle to name in failure guidance here —
# unlike rotate-credential, a failed regenerate step has written nothing
# (exclusive create + rename is all-or-nothing), so there is no half-applied state to
# recover, only a target that still needs a secret.
#
# SS1-S5: a freshly minted secret only reaches the running orbit-app
# container by restarting it — the same bind-mount-is-an-inode lesson
# do_restart_services_after_rotation's own comment explains for the
# database credential (#629) applies identically here, since every one of
# these targets (session-secret, postgres-password, document-kek) is
# mounted into orbit-app. Without the restart the file on disk is new but
# the running process still reads the old value, and reporting success
# anyway would be dishonest. restart_compose_service memoizes per service, so
# this function clears orbit-app's own memo immediately before its restart
# call (#1151 RANGE-F7) -- otherwise a restart-services memo left by
# anything earlier in the same run, including rotate-database-credential's
# own step 4, would make this restart a silent no-op despite the fresh
# secret material just written above.
#
# O-R1 (#1670): "stops at the first failing target" does not undo the
# targets before it -- each one's rename already landed. When a later target
# fails after earlier ones were written, the run names the written targets
# (names only, never a value) and still restarts orbit-app so it loads them:
# a re-run would find nothing missing and so never restart it. The batch
# still reports failed (the failing target still needs a secret); if that
# restart fails too, the operator is told a restart is needed and how.
run_regenerate_secret_steps() {
  local target written=""
  dangerous_failure_reason=none
  owner_action=regenerate-secret
  if ! refuse_unless_owner_writes regenerate-secret "$secrets_directory"; then
    dangerous_failure_reason="step-failed"
    return 1
  fi
  for target in "$@"; do
    if ! do_regenerate_secret_step "$target"; then
      dangerous_failure_reason="step-failed"
      printf "Orbit repair: stage two regenerate-secret step for '%s' failed.\n" "$target" >&2
      if [[ -z "$written" ]]; then
        printf 'Orbit repair: no new secret material was written for this target; the deployment is unchanged here.\n' >&2
        return 1
      fi
      printf "Orbit repair: no new secret material was written for '%s', but earlier in this run a new secret was already written for:%s\n" "$target" "$written" >&2
      unset 'service_restart_result[orbit-app]'
      if restart_compose_service orbit-app; then
        printf 'Orbit repair: orbit-app was restarted so it loads the new secret(s) above. Re-run repair for the target that failed.\n' >&2
      else
        printf 'Orbit repair: restarting orbit-app failed; the running container still uses the OLD value(s) until it restarts. A restart is needed: restart orbit-app yourself.\n' >&2
        print_manual_restart_commands orbit-app
      fi
      return 1
    fi
    written+=" $target"
  done
  # #1151 RANGE-F7: a restart-services memo left by anything earlier in this
  # run -- including rotate-database-credential's own step 4, when it runs
  # before this in the same combined --execute --dangerous batch -- must
  # never make THIS restart a silent no-op. The secret material just
  # written above always needs a fresh restart check, regardless of what
  # ran earlier; otherwise the running container keeps reading the old
  # secret file while repair reports the regenerate-secret step done. Same
  # reasoning as run_dangerous_step's own restart-services memo clearing.
  unset 'service_restart_result[orbit-app]'
  if ! restart_compose_service orbit-app; then
    dangerous_failure_reason="step-failed"
    printf 'Orbit repair: new secret material was written, but restarting orbit-app failed.\n' >&2
    printf 'Orbit repair: the running container is still using the OLD value until it restarts. Restart orbit-app yourself, then check again with --check to confirm it is healthy.\n' >&2
    print_manual_restart_commands orbit-app
    return 1
  fi
  return 0
}

# Approval gate for stage two: the operator must type the literal action
# word for the class(es) being confirmed — "rotate" for
# rotate-database-credential, "regenerate" for regenerate-secret (ADR-0014
# decision 5; see "Approval model" above and confirm_dangerous_batch below
# for how the two are sequenced when a single run's dangerous batch contains
# both). Bounded at 3 attempts. Returns 0 (typed correctly) or 1 (refused:
# wrong word on the final attempt, empty input, or EOF). The
# non-interactive/non-machine case is never routed here at all — see
# execute_dangerous_batch below.
confirm_dangerous_action() {
  local count="$1" word="$2" attempt answer remaining

  if [[ "$machine_prompts" == 1 ]]; then
    attempt=1
    while ((attempt <= 3)); do
      printf 'prompt field=action-word kind=typed-word required=true attempt=%d\n' "$attempt"
      if ! IFS= read -r answer; then
        printf 'prompt-abort field=action-word\n'
        return 1
      fi
      if [[ "$answer" == "$word" ]]; then
        printf 'prompt-accept field=action-word\n'
        return 0
      fi
      if [[ -z "$answer" ]]; then
        printf 'prompt-reject field=action-word reason=empty\n'
      else
        printf 'prompt-reject field=action-word reason=mismatch\n'
      fi
      attempt=$((attempt + 1))
    done
    printf 'prompt-abort field=action-word\n'
    return 1
  fi

  if [[ "$interactive" == 1 ]]; then
    printf 'Orbit repair: stage two — %d dangerous action(s) proposed above.\n' \
      "$count" >&2
    attempt=1
    while ((attempt <= 3)); do
      printf "Orbit repair: type '%s' to proceed (anything else cancels): " "$word" >&2
      if ! IFS= read -r answer; then
        printf 'Orbit repair: no confirmation received; refusing the dangerous action.\n' >&2
        return 1
      fi
      if [[ "$answer" == "$word" ]]; then
        return 0
      fi
      remaining=$((3 - attempt))
      if [[ "$remaining" -gt 0 ]]; then
        printf 'Orbit repair: confirmation did not match; %d attempt(s) remaining.\n' "$remaining" >&2
      fi
      attempt=$((attempt + 1))
    done
    printf 'Orbit repair: stage two confirmation not received; refusing the dangerous action.\n' >&2
    return 1
  fi

  return 1
}

# Phase 2 of --execute --dangerous. Called unconditionally after the safe
# batch (phase 1) has already run, regardless of that phase's own outcome —
# see "Confirmation model" above. Prints one `execute action=... result=...`
# line per deferred dangerous-class plan entry, then one terminal `dangerous
# result=... done=<n> failed=<n> reason=...` line. Sets $dangerous_exit_code
# for execute_repair to fold into the run's final exit code.
execute_dangerous_batch() {
  local entry action fclass ftarget
  local -a dangerous_entries=()
  dangerous_exit_code=0

  for entry in "${plan_entries[@]:-}"; do
    [[ -n "$entry" ]] || continue
    IFS='|' read -r action fclass ftarget <<< "$entry"
    is_dangerous_action "$action" && dangerous_entries+=("$entry")
  done

  if [[ "${#dangerous_entries[@]}" -eq 0 ]]; then
    printf 'dangerous result=empty done=0 failed=0 reason=none\n'
    # #1915 O-F8/O-F10: nothing to confirm here, so clear as the safe batch
    # would, unless the operator declined that batch (guarantees 33 and 56).
    [[ "$safe_batch_exit_code" == 1 ]] || remove_leftover_discards
    return 0
  fi

  # Never automatable: refused outright, no prompt shown, whenever neither a
  # real approval channel is available — see "Never automatable" above.
  if [[ "$machine_prompts" != 1 && "$interactive" != 1 ]]; then
    for entry in "${dangerous_entries[@]}"; do
      IFS='|' read -r action fclass ftarget <<< "$entry"
      printf 'execute action=%s resolves=%s result=skipped\n' "$action" "$fclass"
    done
    printf 'dangerous result=refused done=0 failed=0 reason=non-interactive\n'
    dangerous_exit_code=6
    return 0
  fi

  print_entries_preview "${dangerous_entries[@]}"

  # ADR-0014 decision 5: each dangerous action class keeps its own typed
  # word. When a single run's dangerous batch spans both classes (e.g. a
  # retained database volume alongside an unrelated missing session-secret),
  # each is confirmed in turn, in dangerous_action_classes order — a single
  # yes must never cover both a credential rotation and live secret minting,
  # the same principle the ADR already applies between the safe and
  # dangerous batches (see "Alternatives rejected"). Refusing either word
  # refuses the WHOLE dangerous batch; nothing has mutated yet at this
  # point, for either class.
  local has_rotate=0 has_regenerate=0 rotate_count=0 regenerate_count=0 has_aside=0
  local -a regenerate_targets=()
  for entry in "${dangerous_entries[@]}"; do
    IFS='|' read -r action fclass ftarget <<< "$entry"
    if [[ "$action" == rotate-database-credential ]]; then
      has_rotate=1
      rotate_count=$((rotate_count + 1))
    elif [[ "$action" == regenerate-secret ]]; then
      has_regenerate=1
      regenerate_count=$((regenerate_count + 1))
      regenerate_targets+=("$ftarget")
    elif [[ "$action" == set-update-aside ]]; then
      has_aside=1
    fi
  done
  # #2021 B5: what is set aside, and why, before the word is asked for.
  [[ "$has_aside" != 1 ]] || print_update_unfinished_guidance update-unfinished

  local approved=1
  if [[ "$has_rotate" == 1 ]] && ! confirm_dangerous_action "$rotate_count" rotate; then
    approved=0
  fi
  if [[ "$approved" == 1 && "$has_regenerate" == 1 ]] && ! confirm_dangerous_action "$regenerate_count" regenerate; then
    approved=0
  fi
  # #2021 C1: the third class, its own word; no checkpoint, no passphrase.
  if [[ "$approved" == 1 && "$has_aside" == 1 ]] && ! confirm_dangerous_action 1 aside; then
    approved=0
  fi

  if [[ "$approved" != 1 ]]; then
    for entry in "${dangerous_entries[@]}"; do
      IFS='|' read -r action fclass ftarget <<< "$entry"
      printf 'execute action=%s resolves=%s result=skipped\n' "$action" "$fclass"
    done
    printf 'dangerous result=refused done=0 failed=0 reason=refused-by-operator\n'
    dangerous_exit_code=6
    return 0
  fi
  remove_leftover_discards

  # Approved. rotate-database-credential's own entries always share one
  # execution instance and outcome (mirrors do_restart_services's own
  # once-per-run dedup above). regenerate-secret runs once per distinct
  # missing-secret target. Both run straight through as ONE combined ordered
  # sequence — rotate first, then regenerate — stopping at the first
  # failure (ADR-0014 decision 8: "the iterator... stops at the first failed
  # step; nothing later runs"): every dangerous-class entry in this run,
  # including a regenerate-secret target never reached because rotation
  # failed first, reports the SAME shared outcome below, exactly like the
  # existing rotate-only case already does for its own multiple entries.
  # $dangerous_batch_in_progress brackets the whole sequence so the EXIT
  # trap (see "cleanup" above the argument-parsing block) knows whether an
  # abrupt termination happened mid-mutation and owes the operator the same
  # recovery guidance a synchronous step failure already prints.
  local step_status=0
  dangerous_batch_in_progress=1
  if [[ "$has_rotate" == 1 ]]; then
    run_rotate_database_credential_steps || step_status=$?
  fi
  if [[ "$step_status" == 0 && "$has_regenerate" == 1 ]]; then
    run_regenerate_secret_steps "${regenerate_targets[@]}" || step_status=$?
  fi
  dangerous_batch_in_progress=0
  # #2021 C: last, outside the credential bracket (it touches no secret).
  if [[ "$step_status" == 0 && "$has_aside" == 1 ]] && ! do_set_update_aside; then
    dangerous_failure_reason="step-failed"
    step_status=1
  fi

  local line_result done_count=0 failed_count=0
  if [[ "$step_status" == 0 ]]; then
    line_result="done"
    done_count="${#dangerous_entries[@]}"
  else
    line_result="failed"
    failed_count="${#dangerous_entries[@]}"
  fi
  for entry in "${dangerous_entries[@]}"; do
    IFS='|' read -r action fclass ftarget <<< "$entry"
    printf 'execute action=%s resolves=%s result=%s\n' "$action" "$fclass" "$line_result"
  done

  if [[ "$line_result" == "done" ]]; then
    printf 'dangerous result=complete done=%d failed=0 reason=none\n' "$done_count"
    dangerous_exit_code=0
  else
    printf 'dangerous result=failed done=0 failed=%d reason=%s\n' "$failed_count" "$dangerous_failure_reason"
    dangerous_exit_code=4
  fi
}

# --- execute mode driver -----------------------------------------------------

# Phase 1 (--safe-only): identical output/behavior to the original slice-4
# stage-one implementation when $dangerous==0 (verified byte-for-byte by the
# existing --execute --safe-only test suite, which never sets --dangerous).
# When $dangerous==1, every dangerous-class plan entry is deferred (see
# is_dangerous_deferred above) instead of being printed `skipped` here — it
# is reported by execute_dangerous_batch (phase 2) instead. Sets
# $safe_batch_exit_code (0/1/4, the same values the old inline `exit`
# statements used) rather than exiting directly, so execute_repair can run
# phase 2 and the final re-diagnosis afterward.
run_safe_batch() {
  local entry action fclass ftarget status result
  local safe_count=0 done_count=0 failed_count=0 terminal_result=""

  if [[ "$safe_only" == 1 ]]; then
    for entry in "${plan_entries[@]:-}"; do
      [[ -n "$entry" ]] || continue
      IFS='|' read -r action fclass ftarget <<< "$entry"
      is_safe_action "$action" && safe_count=$((safe_count + 1))
    done
  fi

  if [[ "$safe_count" -eq 0 ]]; then
    # $reported_count excludes entries deferred to the dangerous batch (see
    # is_dangerous_deferred above): a plan containing ONLY a deferred
    # rotate-database-credential entry must not be mislabeled `unactionable`
    # by the safe batch — phase 2 (execute_dangerous_batch) is about to
    # handle it. This is purely a label/exit-code nuance: $safe_batch_exit_code
    # is 0 either way, and when $dangerous==0 nothing is ever deferred, so
    # $reported_count always equals ${#plan_entries[@]} and this is
    # byte-identical to the original stage-one behavior.
    local reported_count=0
    for entry in "${plan_entries[@]:-}"; do
      [[ -n "$entry" ]] || continue
      IFS='|' read -r action fclass ftarget <<< "$entry"
      is_dangerous_deferred "$action" && continue
      printf 'execute action=%s resolves=%s result=skipped\n' "$action" "$fclass"
      [[ "$action" == manual ]] && print_manual_guidance "$fclass" "$ftarget" "${plan_held["$fclass|$ftarget"]:-0}"
      reported_count=$((reported_count + 1))
    done
    if [[ "$reported_count" -eq 0 ]]; then
      terminal_result=empty
    else
      terminal_result=unactionable
    fi
    printf 'execution result=%s done=0 failed=0\n' "$terminal_result"
    safe_batch_exit_code=0
    # #1876: nothing to confirm here; a dangerous batch clears after its own.
    [[ "$dangerous" == 1 ]] || remove_leftover_discards
    return 0
  fi

  if ! confirm_safe_batch "$safe_count"; then
    for entry in "${plan_entries[@]:-}"; do
      [[ -n "$entry" ]] || continue
      IFS='|' read -r action fclass ftarget <<< "$entry"
      is_dangerous_deferred "$action" && continue
      printf 'execute action=%s resolves=%s result=skipped\n' "$action" "$fclass"
      [[ "$action" == manual ]] && print_manual_guidance "$fclass" "$ftarget" "${plan_held["$fclass|$ftarget"]:-0}"
    done
    printf 'execution result=declined done=0 failed=0\n'
    safe_batch_exit_code=1
    return 0
  fi
  remove_leftover_discards

  for entry in "${plan_entries[@]:-}"; do
    [[ -n "$entry" ]] || continue
    IFS='|' read -r action fclass ftarget <<< "$entry"
    if ! is_safe_action "$action"; then
      is_dangerous_deferred "$action" && continue
      printf 'execute action=%s resolves=%s result=skipped\n' "$action" "$fclass"
      [[ "$action" == manual ]] && print_manual_guidance "$fclass" "$ftarget" "${plan_held["$fclass|$ftarget"]:-0}"
      continue
    fi

    status=0
    # #1858 T5: the action an owner step's failure line names.
    owner_action="$action"
    case "$action" in
      fix-permissions) do_fix_permissions "$fclass" "$ftarget" || status=$? ;;
      restore-compose-file) do_restore_compose_file || status=$? ;;
      restore-transaction)
        # Two independent boundaries share the restore-transaction action
        # class (ADR-0014 decision 7); $fclass tells them apart. See
        # do_restore_configuration_rollback's own comment for why this is a
        # separate function rather than a branch inside do_restore_transaction.
        if [[ "$fclass" == configuration-migration-interrupted ]]; then
          do_restore_configuration_rollback || status=$?
        else
          do_restore_transaction || status=$?
        fi
        ;;
      restart-services) do_restart_services "$fclass" || status=$? ;;
      start-services) do_start_services "$fclass" || status=$? ;;
      recreate-services) do_recreate_services || status=$? ;;
      retire-smtp-lines) do_retire_smtp_lines || status=$? ;;
      restore-secret-placeholder) do_restore_secret_placeholder || status=$? ;;
    esac

    if [[ "$status" == 0 ]]; then
      result="done"
      done_count=$((done_count + 1))
    else
      result=failed
      failed_count=$((failed_count + 1))
    fi
    printf 'execute action=%s resolves=%s result=%s\n' "$action" "$fclass" "$result"
  done

  if [[ "$failed_count" -gt 0 ]]; then
    terminal_result=failed
  else
    terminal_result=complete
  fi
  printf 'execution result=%s done=%s failed=%s\n' "$terminal_result" "$done_count" "$failed_count"
  if [[ "$terminal_result" == failed ]]; then
    safe_batch_exit_code=4
  else
    safe_batch_exit_code=0
  fi
}

# Credential checkpoint removal (#1834, owner decision 11b, 2026-11-14;
# ADR-0014 amendment 2026-11-15). Called once per --execute run, after that
# run's own full re-diagnosis; --check and --plan never call it. $1 is 1 only
# when that re-diagnosis reported `diagnosis result=healthy` (no credential
# finding, services ready), it could check Docker (docker_available, #1874
# O-S2), and no action in this run failed — "Orbit started" is never
# enough. $2 (optional) names why the checkpoint is kept:
# `version-unsupported` (the run stopped early) gives a next step that names
# the version problem, since re-running --execute would refuse the same way;
# `docker-unchecked` (healthy, but Docker could not be checked) says so and
# gives the Docker next step.
#
# Only $run_checkpoint_dirs is considered: the `.orbit-repair-checkpoint.*`
# entries that existed when this run started (snapshot_run_checkpoints) plus
# the one this run created (do_checkpoint_step). A folder another run creates
# mid-run belongs to that run and is left alone, unnamed. On a clean re-check
# each is removed: it holds the OLD database password, which after the ALTER
# ROLE opens nothing but a volume snapshot the operator took themselves.
# Otherwise each is kept, named on stderr, and the next step given; a later
# clean run removes it. Only a real, readable directory holding nothing but
# the bundle is removed; anything else under that name is named and left for
# the operator.
settle_credential_checkpoints() {
  local clean="$1" reason="${2:-}" dir
  # #1875 W2: as root the removal is the deployment folder's owner's
  # (as_folder_owner, under the #1858 limits); the owner globals are read
  # here when no action read them. A refused, failed or timed-out removal
  # keeps the folder and names it below.
  if [[ "$(id -u)" == 0 && -z "$smtp_folder_uid" ]]; then
    check_folder_owner || true
  fi
  for dir in "${run_checkpoint_dirs[@]:-}"; do
    [[ -n "$dir" ]] || continue
    [[ -e "$dir" || -L "$dir" ]] || continue
    if [[ "$clean" == 1 ]] && is_real_non_symlink_directory "$dir" && is_removable_checkpoint_dir "$dir"; then
      if as_folder_owner rm -rf -- "$dir"; then
        printf 'Orbit repair: the re-check is clean, so the pre-rotation credential checkpoint %s (the old database password) was removed.\n' "$(clean_name "$dir")" >&2
        continue
      fi
    fi
    if [[ "$clean" == 1 ]]; then
      printf 'Orbit repair: the credential checkpoint %s was kept: it is not the shape repair created, cannot be read, or could not be removed; check its contents and delete it yourself.\n' "$(clean_name "$dir")" >&2
    elif [[ "$reason" == docker-unchecked ]]; then
      printf 'Orbit repair: the pre-rotation credential checkpoint %s was kept, because this run'"'"'s re-check could not check Docker (docker-unavailable), so it could not confirm the rotated database password works.\n' "$(clean_name "$dir")" >&2
      printf 'Orbit repair: next step: ensure the docker CLI is installed and the daemon is reachable, then run repair again; the first run whose re-check is clean removes the checkpoint.\n' >&2
    elif [[ "$reason" == version-unsupported ]]; then
      printf 'Orbit repair: the pre-rotation credential checkpoint %s was kept, because repair refused to act on this deployment'"'"'s version.\n' "$(clean_name "$dir")" >&2
      printf 'Orbit repair: next step: fix the deployment version first (reinstall or update .env-orbit with an Orbit release, see docs/adr/0016); the first repair run after that whose re-check is clean removes the checkpoint.\n' >&2
    else
      printf 'Orbit repair: the pre-rotation credential checkpoint %s was kept, because this run'"'"'s re-check is not clean.\n' "$(clean_name "$dir")" >&2
      printf 'Orbit repair: next step: fix what the re-check reports, then re-run "repair.sh --execute"; a run whose re-check is clean removes the checkpoint.\n' >&2
    fi
  done
}

# Records the `.orbit-repair-checkpoint.*` entries present when this run
# starts, so settle_credential_checkpoints never touches one created later by
# another run. do_checkpoint_step appends this run's own.
snapshot_run_checkpoints() {
  local dir
  run_checkpoint_dirs=()
  for dir in ./.orbit-repair-checkpoint.*; do
    [[ -e "$dir" || -L "$dir" ]] || continue
    run_checkpoint_dirs+=("$dir")
  done
}

# True when $1 can be read and holds nothing but the checkpoint bundle (a
# regular file), or nothing at all (a run killed between mkdir and the
# bundle write). An unreadable folder cannot be listed, so it is never judged
# removable.
is_removable_checkpoint_dir() {
  local entry
  [[ -r "$1" && -x "$1" ]] || return 1
  for entry in "$1"/* "$1"/.[!.]* "$1"/..?*; do
    [[ -e "$entry" || -L "$entry" ]] || continue
    # #1915 O-F11: or the bundle write's temporary file (mktemp's .XXXXXX).
    [[ "$entry" == "$1/postgres-password.orbkek" || "$entry" == "$1"/postgres-password.orbkek.?????? ]] || return 1
    is_regular_non_symlink_file "$entry" || return 1
  done
  return 0
}

# #1876: removes each `.orbit-repair-discard.*` an earlier run left when it
# was stopped between discard_staging_root's rename and the end of its
# removal. Runs at most once per --execute, under the run lock, after the
# version gate: once a batch is confirmed, before any action, or at once on
# an empty or manual-only plan, which has nothing to confirm. A declined or
# refused run, and --check and --plan, never call it (guarantees 33 and 56).
# It never reads what is inside. Only a real folder is removed, as
# the folder owner (#1872), and rm -rf does not follow a symlink inside it;
# anything else under that name is named and left for the operator.
discards_cleared=0
remove_leftover_discards() {
  local dir
  local -a dirs=()
  [[ "$discards_cleared" == 0 ]] || return 0
  discards_cleared=1
  for dir in ./.orbit-repair-discard.*; do
    [[ -e "$dir" || -L "$dir" ]] || continue
    dirs+=("$dir")
  done
  [[ ${#dirs[@]} -gt 0 ]] || return 0
  refuse_unless_owner_writes discard-cleanup || return 0
  for dir in "${dirs[@]}"; do
    if is_real_non_symlink_directory "$dir" && as_folder_owner rm -rf -- "$dir"; then
      printf 'Orbit repair: removed %s, which an earlier run left part removed.\n' "$(clean_name "$dir")" >&2
      continue
    fi
    printf 'Orbit repair: %s was kept: it is not a folder repair made, or could not be removed; check it and delete it yourself.\n' "$(clean_name "$dir")" >&2
  done
}

# #1849: one --execute run per deployment folder. Takes an exclusive,
# non-blocking flock on a read-only descriptor of the folder itself (no lock
# file, so nothing to plant or leave behind) and keeps it open, not
# in a subshell, until the process exits (the descriptor is never closed). Held: refuses with exit 6 and
# changes nothing. No flock, or one that cannot lock the folder: says so on
# stderr and carries on without the lock. A taken lock's descriptor is left
# in $repair_run_lock_fd for the lock holder (#1893).
repair_run_lock_fd=""
acquire_repair_run_lock() {
  local fd status=0 words
  if ! command -v flock >/dev/null 2>&1; then
    printf 'Orbit repair: flock is not available, so this run goes on without the lock that keeps two Repair runs from working on this folder at once.\n' >&2
    return 0
  fi
  if ! { exec {fd}<.; } 2>/dev/null; then
    printf 'Orbit repair: this folder cannot be opened for locking, so this run goes on without the lock that keeps two Repair runs from working on it at once.\n' >&2
    return 0
  fi
  words="$(flock -n -x "$fd" 2>&1 >/dev/null)" || status=$?
  # Taken: $fd stays open (never closed) until the process exits.
  if [[ "$status" == 0 ]]; then
    repair_run_lock_fd="$fd"
    return 0
  fi
  exec {fd}<&-
  if [[ "$status" == 1 && -z "$words" ]]; then
    printf 'execution result=refused done=0 failed=0 reason=repair-running\n'
    if [[ "$dangerous" == 1 ]]; then
      printf 'dangerous result=refused done=0 failed=0 reason=repair-running\n'
    fi
    printf 'Orbit repair: another Repair run is working on this folder; wait for it to finish, then run Repair again.\n' >&2
    exit 6
  fi
  words="$(printf '%s' "$words" | lock_words_excerpt)"
  [[ -n "$words" ]] || words="exit status $status"
  printf 'Orbit repair: flock could not lock this folder (flock said: %s), so this run goes on without the lock that keeps two Repair runs from working on it at once.\n' "$words" >&2
  return 0
}

# #1893 (design note 63866): the lock holder, the `flock -o cmd` shape with a
# signal-forwarding supervisor and a parent-death signal (the init/tini
# shape). It holds the #1849 folder lock taken on $repair_run_lock_fd, does
# no work and runs no $(...), and starts the run itself again as its worker
# with the descriptor closed, so only the holder ever holds the lock: when the
# holder dies, the folder is free at once. The worker (stdin kept, marked by
# ORBIT_REPAIR_RUN_LOCK_HELD) dies with the holder: setpriv --pdeathsig
# (util-linux 2.33+) sends it TERM when the holder dies, even of KILL; without
# it only INT, TERM and HUP are passed on, and a KILLed holder's worker runs
# all its remaining steps with the lock free. The holder exits with the
# worker's status, or dies of the signal the worker died of (of INT, when INT
# ended the run), so the exit code and stdout are the worker's. Never returns.
#
# INT reaches the worker as TERM. #1919 (note 65893): the worker traps INT,
# TERM and HUP (on_terminating_signal), so it acts on a signal at the next
# command boundary, not mid-command: in a group kill the foreground child dies
# of the same signal and that boundary comes at once, but a signal during a
# compose $(...) call (whose subshells ignore INT/TERM/HUP) takes effect when
# the call ends, bounded by its timeout, and the lock is held until then.
# Signals that reach the worker twice (group and forwarded) are harmless.
holder_said_stop() {
  [[ -z "${stop_said:-}" ]] || return 0
  stop_said=1
  printf 'Orbit repair: stop requested; the step in progress finishes first, then this run stops and tidies up.\n' >&2
}

hold_lock_and_run_worker() {
  local worker_pid status rewait holder_signal="" stop_said=""
  # The subshell resets INT, which bash ignores in a background job (so a
  # Ctrl-C to the whole process group still reaches the worker), and execs
  # the worker; it never holds the lock.
  if command -v setpriv >/dev/null 2>&1 &&
    setpriv --pdeathsig=TERM -- true {repair_run_lock_fd}<&- </dev/null >/dev/null 2>&1; then
    (
      trap - INT
      ORBIT_REPAIR_RUN_LOCK_HELD="$$" exec setpriv --pdeathsig=TERM -- "$BASH" "$repair_script_path" "$@"
    ) {repair_run_lock_fd}<&- <&0 &
  else
    (
      trap - INT
      ORBIT_REPAIR_RUN_LOCK_HELD="$$" exec "$BASH" "$repair_script_path" "$@"
    ) {repair_run_lock_fd}<&- <&0 &
  fi
  worker_pid=$!
  # #1919: one line on the first signal only; the worker stops at its next
  # command boundary, which can be minutes away inside a compose call.
  trap 'holder_said_stop; holder_signal=INT; kill -TERM "$worker_pid" 2>/dev/null || true' INT
  trap 'holder_said_stop; kill -TERM "$worker_pid" 2>/dev/null || true' TERM
  trap 'holder_said_stop; kill -HUP "$worker_pid" 2>/dev/null || true' HUP
  for (( ; ; )); do
    status=0
    wait "$worker_pid" || status=$?
    if ((status > 128)); then
      # A trapped signal ends the wait early while the worker lives on: wait again.
      kill -0 "$worker_pid" 2>/dev/null && continue
      # The worker ended meanwhile: its saved status, not the signal's.
      rewait=0
      wait "$worker_pid" || rewait=$?
      ((rewait == 127)) || status="$rewait"
    fi
    break
  done
  # A worker that died of a signal: the holder dies of the same one (of INT,
  # when INT ended the run), so the caller sees what it saw before (#1893
  # note 63872). The holder has nothing of its own to clean up.
  if [[ -n "$holder_signal" ]] || ((status > 128)); then
    [[ -n "$holder_signal" ]] || holder_signal="$((status - 128))"
    trap - EXIT "$holder_signal" 2>/dev/null || true
    kill -s "$holder_signal" "$$" 2>/dev/null || true
  fi
  exit "$status"
}

execute_repair() {
  local entry action fclass ftarget

  recovery_dir=""
  owner_recovery_dir=""
  service_restart_result=()
  checkpoint_bundle_path=""
  safe_batch_exit_code=0
  dangerous_exit_code=0
  # #1893: the worker runs under its holder's lock; a run that took the lock
  # becomes its holder. With no lock taken, the run carries on as itself.
  if [[ -z "$repair_run_lock_held" || "$repair_run_lock_held" != "$PPID" ]]; then
    acquire_repair_run_lock
    [[ -z "$repair_run_lock_fd" ]] || hold_lock_and_run_worker "$@"
  fi
  snapshot_run_checkpoints

  run_diagnosis

  if [[ "$diagnosis_early" == 1 ]]; then
    compute_plan_entries
    for entry in "${plan_entries[@]:-}"; do
      [[ -n "$entry" ]] || continue
      IFS='|' read -r action fclass ftarget <<< "$entry"
      is_dangerous_deferred "$action" && continue
      printf 'execute action=%s resolves=%s result=skipped\n' "$action" "$fclass"
    done
    printf 'execution result=empty done=0 failed=0\n'
    if [[ "$dangerous" == 1 ]]; then
      printf 'dangerous result=empty done=0 failed=0 reason=none\n'
    fi
    print_retire_smtp_withheld
    run_diagnosis
    print_check_lines
    settle_credential_checkpoints 0
    exit 5
  fi

  compute_plan_entries

  # ADR-0016 refusal (criterion 9, #681): an unsupported deployment version
  # refuses the whole execution, not just its own (manual) plan entry.
  # Running even the safe executors against an unidentified deployment would
  # mutate a layout this script was never proven against, so nothing is
  # allowed to run — mirroring the dangerous batch's own refusal grammar,
  # with the reason carried on the line.
  local version_unsupported=0
  for entry in "${findings[@]:-}"; do
    [[ "$entry" == "deployment-version-unsupported|"* ]] && version_unsupported=1
  done
  if [[ "$version_unsupported" == 1 ]]; then
    printf 'execution result=refused done=0 failed=0 reason=deployment-version-unsupported\n'
    if [[ "$dangerous" == 1 ]]; then
      printf 'dangerous result=refused done=0 failed=0 reason=deployment-version-unsupported\n'
    fi
    # #1848 O-F10: no withheld line; --safe-only is refused here too.
    print_check_lines
    settle_credential_checkpoints 0 version-unsupported
    exit 6
  fi

  run_safe_batch

  if [[ "$dangerous" == 1 ]]; then
    execute_dangerous_batch
  fi

  print_retire_smtp_withheld
  cleanup_recovery_dir
  run_diagnosis
  print_check_lines

  # #1874 O-S2: docker-unavailable is info severity, so a re-check that
  # never reached Docker can read healthy; the checkpoint also needs Docker
  # checked, since only then is the rotated password known to work.
  local recheck_clean=0 recheck_reason=""
  if [[ "$check_worst" == healthy && "$safe_batch_exit_code" != 4 && "$dangerous_exit_code" != 4 ]]; then
    if [[ "$docker_available" == 1 ]]; then
      recheck_clean=1
    else
      recheck_reason=docker-unchecked
    fi
  fi
  settle_credential_checkpoints "$recheck_clean" $recheck_reason

  # Final exit code — see "EXIT CODES (--execute --dangerous)" above for the
  # full precedence table this implements. A real failure (4) in either
  # batch always wins; an explicit safe-batch decline (1) is reported next
  # — O2-F2 (#1151): checking it BEFORE the dangerous refusal (6) is the
  # point, not an arbitrary order, because the two batches are independent
  # and an operator's own explicit decline of one must never be silently
  # replaced by a structural refusal of the other; a dangerous refusal (6)
  # is preserved when nothing else overrides it; otherwise 0.
  # When $dangerous==0, $dangerous_exit_code stays 0 and this reduces to
  # exactly the original stage-one exit code (0/1/4) — see run_safe_batch's
  # own comment for why its output is unchanged in that case too.
  if [[ "$safe_batch_exit_code" == 4 || "$dangerous_exit_code" == 4 ]]; then
    exit 4
  fi
  if [[ "$safe_batch_exit_code" == 1 ]]; then
    exit 1
  fi
  if [[ "$dangerous_exit_code" == 6 ]]; then
    exit 6
  fi
  exit 0
}

# --- export-diagnostics (issue #531, ADR-0014 decision 10) ------------------
#
# Builds the fixed-format identity line described in "EXPORT MODE
# (--export-diagnostics)" above. Reads directly from the live .env-orbit
# (never via configure.sh — decision 2's source-less rule) and only when
# $env_status == ok, exactly like check_application_container's own
# ORBIT_IMAGE read: an untrustworthy managed file (missing, a symlink, wrong
# mode) means every field falls back to the fixed placeholder rather than
# reading content this script has not already proven safe to read. Each
# field is independently format-validated before being trusted; the
# ORBIT_IMAGE pattern is the exact one check_application_container already
# uses, duplicated here rather than shared across functions for the same
# reason repair.sh duplicates it from configuration.sh's own validators —
# small recognition primitives are mirrored, not linked, by design.
build_identity_line() {
  local schema="unknown" applied="unknown" image="unknown"
  local raw=""

  if [[ "$env_status" == ok ]]; then
    raw="$(read_environment_value ORBIT_CONFIG_SCHEMA_VERSION 2>/dev/null || true)"
    [[ "$raw" =~ ^[0-9]{1,10}$ ]] && schema="$raw"

    raw="$(read_environment_value ORBIT_CONFIG_APPLIED_VERSION 2>/dev/null || true)"
    [[ "$raw" =~ ^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]] && applied="$raw"

    raw="$(read_environment_value ORBIT_IMAGE 2>/dev/null || true)"
    [[ "$raw" =~ ^[A-Za-z0-9._:/-]+@sha256:[0-9a-f]{64}$ ]] && image="$raw"
  fi

  printf 'identity schema_version=%s applied_version=%s image=%s' "$schema" "$applied" "$image"
}

# --- confirmation (--export-diagnostics) -------------------------------------
#
# Returns 0 (proceed) or 1 (declined). Mirrors confirm_safe_batch's machine-
# prompt/interactive priority, with one deliberate difference: there is no
# non-interactive automation path here (contrast run_safe_batch's own
# "reaching here already means unattended is the intended contract" case).
# Decision 10 requires the exported content to be "explicitly confirmed
# before any file is written", so a run with no controlling terminal and no
# ORBIT_REPAIR_PROMPTS=machine opt-in declines rather than guessing at
# consent. The content itself is already on stdout by the time this is
# called (export_diagnostics_repair prints it first); this function only
# ever prints the prompt/answer exchange.
confirm_export_diagnostics() {
  local answer=""

  if [[ "$machine_prompts" == 1 ]]; then
    printf 'prompt field=export-diagnostics kind=confirm required=true attempt=1\n'
    if IFS= read -r answer && [[ "$answer" == y ]]; then
      printf 'prompt-accept field=export-diagnostics\n'
      return 0
    fi
    printf 'prompt-abort field=export-diagnostics\n'
    return 1
  fi

  if [[ "$interactive" == 1 ]]; then
    printf 'Orbit repair: write the diagnostics above to a file? [y/N] ' >&2
    if IFS= read -r answer && [[ "$answer" == y || "$answer" == Y ]]; then
      return 0
    fi
    return 1
  fi

  return 1
}

# Writes $1 (the already-previewed, already-confirmed export content) to a
# freshly created file, mirroring the checkpoint bundle's own discipline:
# a name repair chooses under the installation directory, created
# exclusively by the owner (mode 600 from creation; #1873 X1), content
# written, mode 600 set again defensively, then an atomic same-directory
# rename onto that name plus `.txt` — so a reader can never
# observe a partially-written file at the path this run ultimately reports.
# Returns 0 and prints the final path on stderr only (never stdout, matching
# the checkpoint bundle path above) on success; returns 1, with any partial
# temp file removed, on any failure.
#
# #1872 V5: the file is made, written (from stdin), set to mode 600 and
# renamed by the deployment folder's owner (smtp_owner_write,
# as_folder_owner); as root, after the owner check.
write_export_diagnostics() {
  local content="$1" tmp_path="" final_path=""

  owner_action=export-diagnostics
  refuse_unless_owner_writes export-diagnostics || return 1
  smtp_owner_write . ".orbit-repair-diagnostics.XXXXXX" 600 "" printf '%s\n' "$content" || return 1
  tmp_path="$smtp_step_tmp"

  final_path="${tmp_path}.txt"
  if ! as_folder_owner mv -T -- "$tmp_path" "$final_path"; then
    as_folder_owner rm -f -- "$tmp_path" || true
    smtp_step_tmp=""
    return 1
  fi
  smtp_step_tmp=""

  printf 'Orbit repair: diagnostics exported to %s\n' "$final_path" >&2
  printf 'Orbit repair: (plain text, mode 600 — no encryption; these are public values under ADR-0008.)\n' >&2
  return 0
}

export_diagnostics_repair() {
  run_diagnosis

  if [[ "$diagnosis_early" == 1 ]]; then
    print_check_lines
    print_plan_lines
    exit 5
  fi

  local export_content=""
  export_content="$(print_check_lines; print_plan_lines; printf '%s\n' "$(build_identity_line)")"

  printf '%s\n' "$export_content"

  if ! confirm_export_diagnostics; then
    exit 1
  fi

  if ! write_export_diagnostics "$export_content"; then
    printf 'Orbit repair: could not write the diagnostics export file.\n' >&2
    exit 4
  fi

  exit 0
}

case "$mode" in
  execute)
    execute_repair "$@"
    ;;
  export-diagnostics)
    export_diagnostics_repair
    ;;
  *)
    run_diagnosis
    if [[ "$diagnosis_early" == 1 ]]; then
      print_output_and_exit early
    else
      print_output_and_exit final
    fi
    ;;
esac
