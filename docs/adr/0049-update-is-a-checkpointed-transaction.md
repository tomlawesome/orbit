# ADR-0049: An update is a checkpointed transaction: it takes a verified backup, checks the new version's health and puts the old version back on failure

**Status:** Proposed (#1573, design note 72525)
**Date:** 2026-11-28
**Amends:** [ADR-0004](0004-supported-upgrades-and-recoverable-restore.md)
migration contract (the verified recovery point is now taken by the update
itself, not by the operator before it); #1518's rule that an update stopped
after its commit rolls forward (it now rolls back until the new version has
passed its health gate)
**Relates to:** #1573 (update in one step), built as #1984 (plan and apply),
#1985 (backup and record), #1986 (room), #1987 (health gate and rollback),
#1988 (resume) and #1989 (these docs); #1456 (the fresh install's start record
and rollback); ADR-0032 (the host shell around the engine); ADR-0034 (the
engine owns every rule); ADR-0040 (the upgrade matrix)

## Context

Until this change an update asked the operator to do most of the safe part by
hand: go to the right deployment folder, with nothing on screen confirming
which one; paste a block that took and checked a backup and saved
`.env-orbit`; run the update; check `/api/health` and sign in; and, if the new
build started and then failed, paste a second block in the same shell to stop
Orbit and put the saved settings and the backup back. On a real device an
update between two patch releases took an evening: an older folder with the
same Compose project name was the one the update ran in, nothing on screen
named the folder or the versions, and the manual workaround acted on the
wrong stack.

ADR-0004 already says "Update procedures therefore create and retain a
verified recovery point before applying migrations", and that going back after
an incompatible migration means restoring that recovery point with the
matching previous image. It left both to the operator. #1518 made an update
stopped after its file commit roll forward: nothing was undone, and the run
ended as a failure of the step it stopped in, with Repair as the next step
once Compose had started.

## Decision

1. **The standard pattern: checkpoint, apply, verify, roll back.** A verified
   recovery point before any change, the change, a health gate, and an
   automatic rollback to the recovery point when the gate fails. It is what
   self-hosted applications do with a backup before each update, and what
   deployment tools do with a health-gated rollout. The one shape of Orbit's
   own is the **update record**, a write-ahead record read on the next start,
   the same start-record-and-rollback shape the fresh install's rollback
   already uses (#1456). There is no other departure from the pattern.
2. **Where it runs.** Everything runs in `scripts/install.sh`, the host shell
   around the engine (ADR-0032), which already runs Docker, the engine,
   `compose up` and the readiness waits, and calls the deployment's own
   `scripts/backup.sh` and `scripts/restore.sh`. The engine keeps every rule
   it owns (the target and ownership proofs, the file transaction; ADR-0034)
   and gains a plan mode and `orbit update --measure`. The launcher builds no
   logic of its own: it shows screens, runs
   `install.sh --plain --update [--plan]` and reads the event stream and the
   exit code.
3. **Plan, then apply.** An update runs the engine twice. The plan run makes
   every check that changes nothing (the release manifest, the update path,
   the image pull and digest check, the update readiness check, the folder
   and ownership proofs, an open key rotation, the version rule), stages
   nothing and, on a terminal, shows the review screen: the folder, the
   installed version, the version to install and where the backup goes, then
   "Start the update?". A refusal here is the same refusal as before this
   change, before any backup. The apply run follows the backup, asks nothing
   the plan already asked (only settings that are missing), and refuses
   before staging if the version, digest or folder changed in between.
   `install.sh --plain --update --plan` runs the plan stage alone, prints the
   plan line and exits, so the launcher can show the same facts before it
   confirms.
4. **The room rule.** Before the plan run, `orbit update --measure` measures
   the database and the document tree in the new image, as a step of its own
   with no time limit that keeps reporting progress while it moves. The
   backup needs about twice their sum (`needs`); a rollback needs about
   twice that (`rollback-needs`). Free space in the backup folder's
   filesystem below `needs` refuses the update before anything changes, and
   says how much is needed and how much is free. Below `rollback-needs` the
   update goes on, and the review screen and the plan line say that a
   rollback would run out of room. The figures are worked out in one place,
   the installer.
5. **The recovery point.** After the plan has passed, the update writes its
   record, runs the deployment's own `scripts/backup.sh` and then
   `scripts/backup.sh --verify` on the file it made; both must succeed. The
   backup is an ordinary Orbit backup with the ordinary name, in `backups/` or
   `ORBIT_BACKUP_DIR`, and Orbit never deletes it. It holds the database and
   the documents. The settings and secrets are covered by the second half of
   the recovery point: at its commit the engine keeps its copy of the
   previous managed files, `.env-orbit` and `.orbit-secrets/` among them, in
   `orbit-install-backups/<date>/files/` instead of releasing it. There is no
   switch that updates without a verified backup, and an update whose
   database is not running stops before anything changes, since the backup
   cannot be taken.
6. **What healthy means.** After `compose up`: `orbit-db` answers
   `pg_isready`; the `orbit-app` container is running and its image ID is the
   target's; `/api/health` answers 200 with `status` `ready` or
   `maintenance`; and three such answers come in a row, one per poll, with no
   restart between them. Migrations that did not apply are caught by the
   same probe, since the application does not answer ready on a database it
   cannot use, and sign-in is served by the same process from the same
   database. The application wait on an update is 300 s by default (180 s on
   a fresh install); `ORBIT_INSTALLER_READINESS_TIMEOUT_SECONDS` (1-900) sets
   it. A container that exits or keeps restarting ends the wait at once; one
   still starting at the bound is rolled back. The optional services are
   outside the gate: once the application has passed, people can sign in and
   write, and a rollback would put the backup over their work.
7. **What rollback restores.** A failure after the commit and before the
   gate passes, an interrupt (INT, TERM, HUP) in that window included, runs
   the rollback: Orbit is stopped; every managed path is put back whole from
   `files/`, under the engine's deploy lock, by staging beside each path and
   then renaming over it; the paths the update added are moved to
   `orbit-install-backups/<date>/update-added/`; the previous version's
   containers are created again from the previous files; the database and
   documents are restored from the backup with the previous release's
   `restore.sh`, only when the new build's containers had been started; and
   the previous version must pass the same health gate. The rollback never
   pulls an image and never creates a database volume. Its rule for every
   doubt is to stop, leave Orbit stopped and print the one command that moves
   it on.
8. **An update deletes nothing before the gate.** An update never deletes a
   file from the deployment folder before the gate has passed, so a file only
   the old release managed is still there for the rollback. A release that
   retires a file does it after the gate, as the SMTP retirement does.
9. **The update record.** `orbit-install-backups/<date>/update-record` holds
   `key=value` lines (`from-image`, `to-image`, `to-version`, `backup`,
   `state`, and on a rollback `step` and `reached`, then `pid` and
   `pid-start`), each write a temporary file and a rename, made before the
   step it names. The states are `backing-up`, `backed-up`, `committed`,
   `started`, `healthy`, `rolling-back` and `rolled-back`; the record and
   `files/` are removed once the update is healthy or rolled back. The next
   update in the folder reads any record left: one whose process is still
   running stops it; one that never got past the backup is set aside as
   `update-record.stopped`, and the run starts afresh with a new backup; one
   that had committed is resumed with its own backup as the way back and no
   new backup; one whose rollback was interrupted is refused with the
   command for the step it stopped at; and one that does not match what the
   folder holds is refused, with nothing touched. A resume carries on only
   with the build the record names; when a newer release has come out since,
   it prints the pinned update to run first. While a record stands, Repair
   reports `update-unfinished` and plans no change of its own beyond putting
   back the files of an update stopped while it was writing them.
10. **Held steps.** The backup, from its first record write to `backed-up`,
    and the whole rollback are held: a stop request is stored and acted on
    when the step ends, and the step's commands run where a signal to the
    installer's process group does not reach them. A kill or a power loss is
    covered by the record instead.

### How this amends ADR-0004

ADR-0004's migration contract stands: no automatic database downgrade, and
going back after a migration means restoring the pre-update backup with the
matching previous image. What changes is who does it. The verified recovery
point is now taken, checked and named by the update itself, before the first
change, and the restore with the previous image is now the update's own
rollback rather than a block the operator pastes. The restore contract is
unchanged: the rollback calls `restore.sh`, which keeps its own checkpoint,
journal and `--recover`.

### How this amends #1518

#1518's rule that an update stopped after its commit rolls forward is
replaced for the window from the commit to the gate: a failure or an
interrupt there now rolls back to the recovery point, then the run ends
failed with `action=retry` and the previous version running (or
`action=repair` and Orbit stopped when the rollback could not finish).
Before the commit nothing has changed, as before. After the application has
passed the gate nothing is rolled back: an optional service that is not ready
still ends `optional-unavailable` with the new version running. #1518's other
parts stand: `compose up` runs in its own process group and is not cut part
way, and every stop ends with exactly one terminal event.

## Consequences

- An update is two steps for the operator: run `./update.sh` (or the
  launcher) and choose **Update**. The manual backup block and the manual
  rollback block leave the docs; the only manual step left is the one
  command an incomplete rollback prints.
- Every update needs room for its backup, and a large install on a small
  disk sets `ORBIT_BACKUP_DIR` to a disk with room. Every update takes a few
  minutes of downtime for the backup, and one more container start for the
  measuring step.
- Because `install.sh` is fetched fresh for every update, every supported
  update gets the backup from the day this ships, whatever release is
  installed.
- A false negative at the gate costs an update, never data: the operator can
  raise the bound and run the update again.
- A rollback after the new build started returns the data to the moment of
  the backup. A resumed update says when its backup was taken before it asks.
- The event stream gains the `backup` phase, the plan line, the backup line
  and the rollback line, all additive (`docs/engine-events.md`).
- A release that changes the database engine image must keep the previous
  cluster's data directory until its update is healthy, so the rollback can
  start the previous engine on it; the upgrade matrix proves it per release
  (ADR-0040), and a rollback cell in CI updates a real earlier release to a
  build that fails on start.

## Alternatives considered

- **A switch that skips the backup.** Without a verified backup there is no
  way back after a migration (ADR-0004). Rejected.
- **Roll back only the files, not the data.** ADR-0004 rules out running a
  previous image on a migrated database. Rejected.
- **A separate plan run before the image pull, so the review comes before the
  download.** The engine runs from the new image, so the pull must come
  first; the download changes nothing. Rejected.
- **Folder proofs in the shell so the backup could run before the engine.**
  It would copy an engine rule (ADR-0034); the plan run keeps it in one
  place. Rejected.
- **Keep rolling forward after the commit (#1518).** A half-updated folder
  with a failed build and Repair as the next step was the harm this change
  exists to remove. Rejected for the window before the gate.
- **The rollback's file put-back as a new engine command.** The previous
  image has no such command, and the new image is the build that has just
  failed. The installer is fetched fresh for every update and already puts
  `.env-orbit` and `.orbit-secrets/` back on a fresh install. Rejected.
