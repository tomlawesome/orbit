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
#1988 (resume, and rulings S and T, notes 75029 and 75034: finishing an
interrupted rollback and the "do not start" guard) and #1989 (these docs);
#2021 (setting aside an update that cannot be carried on) and #2028 (a
stopped rollback whose record cannot be trusted); #2050 (a rollback whose
previous version does not start); #1456 (the fresh install's start record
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
   with no total time limit that keeps reporting progress while it moves and
   is stopped after 10 minutes without progress (#2033). The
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
   *(Amended 2026-12-24, #2021: recovery comes before new work. An update
   that carries on one that stopped takes no backup, so the need for a
   running database does not apply to it. The earlier records are read
   first. A record that cannot be carried on gets its own refusal. For one
   that can, the update checks that the database's volume is there, starts
   the database and nothing else, and carries on. If the run then stops
   before the apply run, it stops the database again. It never creates a
   volume. A database that is running but does not answer is only waited
   for: the update never starts or stops one it found running. Only the
   database's own container is created, and its image is pulled first if it
   is missing. An unfinished restore comes before all of this.)*
   *(Amended 2026-12-24, #2028: once the backup is verified, the record
   also keeps its SHA-256, so that a later run can tell a backup that has
   changed since.)*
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
   it on. When the backup is to be restored, a "do not start" guard stands in
   the folder from just after Orbit is stopped until the restore has
   succeeded: a folder `.orbit-install-staging.rollback` holding a
   `README.txt`. Once the files are put back, the folder's Repair is the
   previous release's, which cannot read the record; the Repair of v0.3.8 and
   v0.3.9 already refuses to start Orbit beside any `.orbit-install-staging.*`
   folder. A start by hand with Compose is not prevented; the docs say not
   to.
   *(Amended 2026-12-01, #2020 O-S1: when the previous release's folder had
   no `scripts/restore.sh`, the one the update added stays in the folder
   until the restore has succeeded, the restore runs with it, and only then
   is it moved aside to `update-added/`; see guarantee 65 in
   `docs/installer-guarantees.md`.)*

   **The rollback's record ends when the undo is complete (#2050).** The
   transaction ends with the undo, not with the service's health: the end
   record after undo in write-ahead-log recovery, or a saga whose
   compensation has finished. Once the files are back, the data restored or
   never touched, the guard gone and the deferred added file moved, a
   previous version that does not start (`compose start`, the database or
   the gate failing) is an ordinary failed start: the record is closed as a
   complete rollback closes it, Orbit is left stopped, the run reports
   `result=not-ready`, and its health is Repair's, which every release's
   Repair already handles. Running the same rollback again would change
   nothing between tries (a circuit breaker does not retry such a step), so
   the next update is an ordinary one with a fresh backup. A close that
   cannot write `rolled-back` removes nothing and keeps the record
   `rolling-back`, for the next run to finish. A close that wrote
   `rolled-back` but cannot remove the record still reports `not-ready`:
   that record, beside `update-added/`, is a finished leftover the next run
   sets aside (#1990).
8. **An update deletes nothing before the gate.** An update never deletes a
   file from the deployment folder before the gate has passed, so a file only
   the old release managed is still there for the rollback. A release that
   retires a file does it after the gate, as the SMTP retirement does.
9. **The update record.** `orbit-install-backups/<date>/update-record` holds
   `key=value` lines (`from-image`, `to-image`, `to-version`, `backup`,
   `state`, and on a rollback `step` and `reached`, then `pid` and
   `pid-start`, and from the engine's commit on `database-volume`; from
   2026-12-24, #2028, also `backup-sha256`, which older installers and
   Repairs ignore), each
   write a temporary file and a rename, made before the step it names. Before
   a rollback switches any file it saves the list of paths the update added
   as `update-added.list` beside the record, so its files step can be run
   again. The states are `backing-up`, `backed-up`, `committed`,
   `started`, `healthy`, `rolling-back` and `rolled-back`; the record and
   `files/` are removed once the update is healthy or rolled back. The next
   update in the folder reads any record left: one whose process is still
   running stops it; one that never got past the backup is set aside as
   `update-record.stopped`, and the run starts afresh with a new backup; one
   that had committed is resumed with its own backup as the way back and no
   new backup; one whose rollback was interrupted is finished (decision 11);
   and one that does not match what the folder holds is refused, with
   nothing touched but a marker for Repair (decision 12). A resume carries on only
   with the build the record names; when a newer release has come out since,
   it prints the pinned update to run first. While a record stands, Repair
   reports `update-unfinished` and plans no change of its own beyond putting
   back the files of an update stopped while it was writing them, and
   removing the staging folder of one stopped while copying the originals,
   before any file was changed, and setting aside one the update refused
   (decision 12).
10. **Held steps.** The backup, from its first record write to `backed-up`,
    and the whole rollback, a finishing run's (decision 11) included, are
    held: a stop request is stored and acted on when the step ends, and the
    step's commands run where a signal to the installer's process group does
    not reach them. A kill or a power loss is covered by the record instead.
11. **An interrupted rollback is finished, by the next update.** A rollback
    that has begun is finished, never abandoned and never itself undone: a
    restartable rollback, redone from the write-ahead record. Every step can
    be run again, so the next update in the folder runs the whole rollback
    again from its first step, and nothing else sets a `rolling-back` record
    aside; it leaves once the undo is complete (decision 7, #2050). That run
    needs nothing from the new image and never goes on to update: the next
    run is a fresh update with its own backup. Time may have passed and Orbit
    may have been used since the rollback began, so before it restores the
    backup again it names the backup and when it was taken and asks; with no
    terminal, `ORBIT_FINISH_ROLLBACK=yes` is the yes, and without it the run
    changes nothing and prints that command. Where the backup is not to be
    restored it goes ahead unasked. While a restore is still under way it
    changes nothing and names `restore.sh --recover`; a restore run by hand
    otherwise would only be run a second time by the update, so the lines of
    a rollback that could not finish never ask for one.
    *(Amended 2026-12-24, #2028: when the restore itself failed, those lines
    name one step by hand. If the restore stops for the same reason every
    time and the backup cannot be used, the person moves the backup out of
    its folder and runs the update again, which then offers decision 14's
    way forward. The update never moves the backup itself, and putting the
    file back undoes the step.)*
12. **An update that cannot be carried on is set aside by the operator**
    (#2021). The standard pattern is the one for abandoning an interrupted
    change whose record can no longer be trusted, as with a half-finished
    rebase or a stale lock: it is neither resumed nor undone automatically.
    The operator chooses to set it aside, nothing is deleted, and the
    ordinary tools work again. When the update refuses a record because what
    it left does not match, a real run writes a marker,
    `orbit-install-backups/<date>/update-refused`, beside that record. It
    holds the record's SHA-256, a reason code and the time, and is written to
    a temporary name and renamed into place, never through a link. A
    plan-only run records nothing. The marker goes when the record is carried
    on, finished as a rollback, or kept as `update-record.stopped`. Repair
    reads the marker, not the installer's checks: a marker counts only while
    its hash is the record's. Repair offers to set the update aside only when
    the live files are one whole release without what it moves, and nothing
    it moves is the only copy of files the folder may still need. The proof
    comes from the folder. The record's words may refuse the offer, never
    permit it. So it is offered when no marked record says `rolling-back`
    and the staging entry is one of three shapes. There is none. Or it is an
    unfinished copy, or a real folder with no `committed` file and no
    `rollback` entry. Or it is a real folder with a regular `committed`
    file, no `rollback/original` in any form (`original`, `original.whole`
    or `original.partial`), and the record's `files/` a real folder. It is not
    offered while the update is running or a restore is under way. Nor is it
    offered while any record cannot be read by the account running Repair,
    since that update may still be running: the update then refuses with no
    marker, Repair holds every action, and both say to run the update as the
    account that made the record or make the record readable. Set aside
    runs only under `--execute --dangerous` with the typed word `aside`. Under
    the deploy lock it judges the folder again, then moves the staging
    folder, `files/`, `resume-files/`, the marker and, last, the record into
    `orbit-install-backups/<date>/set-aside/`, each by a rename on one file
    system that never replaces anything. It copies nothing and deletes
    nothing in the install. The only files it removes are its own lock files,
    through the lock helpers. A run
    stopped part way is finished by the next one. Afterwards Repair names
    the image the folder runs and the backup taken before the update, says
    the data may already hold what the newer version wrote, and says to run
    the update again, which starts fresh with its own backup. A stopped
    rollback (decision 11) whose record cannot be trusted is not set aside
    here: it is closed by the forward run (decision 14).
13. **A rollback sign stops the update** (#2028). A record is never set
    aside, and a guard never removed, while a rollback sign stands: the
    guard, a staged `.orbit-rollback.<digits>` copy, `update-added.list` or
    `update-added/`, and `files/` beside a record whose state cannot be
    used. Ruling T's last clause, which removed a guard standing with no
    `rolling-back` record, is withdrawn: no interruption leaves a guard
    alone, so only a hand change does, and the folder may be part old and
    part new. The update refuses with nothing changed but the command of
    the forward run (decision 14); Repair holds every action.
    *(Amended 2026-12-24, #2028: in a dated folder with no record,
    `update-added/` is a sign only with `update-added.list` beside it. The
    write-ahead list is the sign, not what it leaves behind: a finished
    rollback removes the list and always leaves the folder.)*
14. **An update with no way back is closed by going forward** (#2028). The
    standard pattern is roll-forward recovery from a write-ahead step record.
    Some unfinished updates can be neither carried on nor undone: a stopped
    rollback whose record no longer matches the folder, a record that cannot
    be used beside a rollback sign, a guard alone, a staging folder in a
    shape no update leaves (under a record, a signed copy that Repair's
    restore-transaction does not accept is one: it does not name the
    record's `to-image`, or the record says `backed-up` with `files/`
    beside it), a committed staging folder holding
    `rollback/original` with no record while a sign of an unfinished
    update or rollback stands (a staged `.orbit-rollback.<digits>` copy,
    or an update's leavings in a dated folder with no record; with none,
    restore-transaction and the engine's refusal stand as today), an update whose backup is gone (a
    `started` record, or a rollback that still has to restore). A
    `committed` or `backed-up` record whose backup is gone is not one: the
    new version never started, so once the staging entry beside it is
    settled as the take-over settles it (ruling Q's copy, a marked staging
    folder or a matching old-layout copy removed; a differing one keeps
    #2010's refusal) the update puts the previous version back as a rollback that reached
    only `committed`, with no restore and no question, and says to run it
    again. In the states above the update installs the
    current release fresh over the folder, with consent only:
    `ORBIT_UPDATE_FORWARD=yes`, or `forward` typed at its question. Its
    record says `state=forward` and the step: stop, guard, set-aside (what
    the earlier update left renamed into `set-aside/`, never replacing
    anything), files (the engine's apply run), backup (taken with Orbit kept
    stopped, `ORBIT_BACKUP_KEEP_STOPPED=1`), start; each written before its
    action and safe to run again. It only renames and rewrites: nothing is
    deleted, no backup is restored or removed, and Orbit is not started
    before the start step. A failed step leaves Orbit stopped behind the
    guard; the same build's next run carries it on with no question. The
    previous version cannot be put back afterwards. Forward is used only in
    these states: where another way out stands (set aside, Repair's
    restore-transaction where it accepts the copy, R5's hand move) the
    setting changes nothing, and
    elsewhere it is an ordinary update. If the release installed this way
    does not come up, the way on is a newer release, run the same way.
    *(Amended 2026-12-24, #2028: a backup that is no longer the file the
    update verified is treated as one that is gone. That is said only on
    proof, when its bytes differ from the hash in the record. With no hash,
    or a file that cannot be read, nothing is known and the backup is
    handled as a good one. A run reads the backup for its hash at most once.
    The way forward is refused while the database
    volume the record names is missing or cannot be checked, since Orbit
    would start on an empty database (where the record that led there names
    none, an older record's volume counts only if it exists), and while a restore is unfinished in
    any record's backup folder.)*

2026-12-01 (#2034, ruling U): a rollback undoes only its own change; going
back to an older backup is a point-in-time restore, done only on a
confirmation that names what is lost. A run that carries on a stopped
update restores that update's backup, taken by an earlier run, only after a
yes: a typed `yes` on a terminal, or `ORBIT_FINISH_ROLLBACK=yes`, the same
setting with the same meaning as in decision 11 (the installer may restore
a backup an earlier run took). A stop by signal never asks. Without the yes
nothing is put back or restored and the next run carries the update on.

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
  rollback block leave the docs; the only manual steps left are the one
  command an incomplete rollback prints and running the update again, which
  finishes the rollback.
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
  and the rollback line, all additive (`docs/engine-events.md`). A run that
  finishes an interrupted rollback prints its `update rollback` line with no
  plan line before it.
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
- **Set an interrupted rollback's record aside, or leave the way out to
  `restore.sh` and Repair.** Once the files are put back, the folder's
  `restore.sh` and Repair are the previous release's and know nothing of the
  record, and a check that only looks at the folder cannot tell whether the
  data was put back. Only the rollback can finish a rollback. Rejected.
- **The restore marker as the "do not start" signal.** v0.3.8's Repair
  ignores it, and v0.3.9's tells the person to run `restore.sh --finish` or
  `--recover`, which removes it. The staging-named folder is the one signal
  both obey, at the cost that their Repair describes it as a leftover from
  an unfinished install. Rejected.
- **The rollback's file put-back as a new engine command.** The previous
  image has no such command, and the new image is the build that has just
  failed. The installer is fetched fresh for every update and already puts
  `.env-orbit` and `.orbit-secrets/` back on a fresh install. Rejected.
