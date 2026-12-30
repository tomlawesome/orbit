# Engine event stream v0

The operational engine's plain-mode status lines are a versioned machine
interface. `orbit-launcher` renders its mission console from this stream
(orbit-launcher#73), and the Phase 2 engine CLI must keep emitting it
unchanged across the runtime port (ADR-0011, #297). The emitter is
`installer_ui_emit` in `scripts/installer-ui.sh`; `scripts/install.sh`
routes every operator-relevant progress transition through it.

## Line format

One event per line on stdout, in plain mode only:

```
phase=<phase> component=<component> state=<state> reason=<reason> action=<action> elapsed=<seconds>s
```

- `elapsed` is a non-negative integer number of seconds followed by `s`;
  malformed inputs are rendered as `0s`.
- Simulation runs append ` simulation=true` as a trailing field. Consumers
  must tolerate unknown trailing `key=value` fields.
- A terminal `failed` event that follows a `recovery-command:` line appends
  ` recovery=command` (after `elapsed=`, and after `simulation=true` when
  present); consumers tolerate it as any trailing field. See "Recovery
  command (v0)" below.
- Every field value is validated against the fixed vocabulary below before
  emission; an unrecognised value is rendered as the literal `unknown`,
  never echoed verbatim. Events carry enums only — never configuration
  values, secrets, paths, or free text.

## Mode selection

Plain mode (and therefore this stream) is selected when stdout is not a
terminal, `NO_COLOR` is set, `TERM=dumb`, `ORBIT_INSTALLER_PLAIN=1`, or
`--plain` is passed. A consumer that runs the engine with stdout as a pipe
gets this stream with no flags. TTY mode renders the same events as human
formatting and is not a machine interface.

## Non-interactive contract

The engine never prompts without a controlling terminal. In a
non-interactive run with incomplete configuration it refuses before
starting Compose, prints guidance naming only the missing field names, and
emits a terminal `state=failed` event (`reason=configuration-failure` for
the configuration phase). That reason is never emitted once the deployment
files are committed: a failure after that point is the generic `failure`
(#1227). A consumer that receives this outcome should
re-run configuration interactively (for `orbit-launcher`: the terminal
handoff stretch), then retry.

A consumer that wants to run that configuration itself sets
`ORBIT_LAUNCHER_CONFIG_TREE` to an empty directory it created (mode 0700,
owned by the running user) (#1225). On any exit whose event reason is
`configuration-failure`, before the event and before rolling back, the
install engine copies the configure tree from its own digest-pinned image
into it at the same relative paths (`src/lib/launcher-config-tree.ts`;
`install.sh` only mounts the directory into the engine, #1212): `scripts/configure.sh`,
`scripts/installer-ui.sh` and `.env-orbit.example`, plus the image pin
`.orbit-image`, which holds the resolved digest reference
(`ghcr.io/<repo>@sha256:<64 hex>`) on one newline-terminated line. All are
owner-only (0600/0700) regular files, written all or nothing: a failed copy
removes what it wrote. The pin is written only into this launcher tree; a
deployment never has an `.orbit-image`. If the directory is missing,
not a directory, a symlink, not mode 0700, not empty or not owned by the
current user, it writes nothing and prints one stderr line; the event,
guidance and exit status are unchanged either way. Unset or empty, nothing
is written.

The tree is two-way (#1519). Once the consumer has run configuration in it,
it leaves the result there and runs the install again with the same
setting, rather than writing anything into the deployment folder itself:
`.env-orbit` (an owner-only regular file, mode 0600) and, when it has one,
`.orbit-secrets/` (a real directory, mode 0700, of owner-only regular
files). On a fresh install whose folder has neither, the engine takes them
in as the guided configuration, asks nothing, and writes them through its
install transaction like any staged configuration, so the engine's own
rollback and `install.sh`'s rollback after the commit both remove them and
leave the folder as the person had it. The tree itself is never changed.
A handed-in configuration that is incomplete is refused before anything is
written, with `reason=configuration-failure`, the missing field names as
above, and the configure tree written beside it (those two entries are the
only ones it may be written beside; anything else still counts as "not
empty"). One of another shape (a symlink, a file open to group or others)
is refused the same way. When the folder already has a configuration, or
the run is an update, the handed-in one is ignored, with one stderr line
saying so, and the folder's own is used.

## Profile request (v0)

A consumer running without a terminal (for `orbit-launcher`: plain mode)
chooses the deployment profile by setting `ORBIT_INSTALL_PROFILE` before it
runs `install.sh`: on a fresh install (#1504), and on an update to change an
existing deployment's profile (#1542, the launcher's Configure option).
`install.sh` forwards the variable to the engine by name only, so the value
never appears on a command line.

| Value | Fresh install | Update |
|---|---|---|
| unset | `standard`, as before | the deployment's profile is kept, as before |
| `standard` | `standard` | over `standard` or `processing`: `standard`; `COMPOSE_PROFILES` and `TIKA_URL` are emptied, and a running `orbit-tika` is stopped and removed |
| `processing` | `processing`: `COMPOSE_PROFILES=processing`, `TIKA_URL=http://orbit-tika:9998`, and `orbit-tika` is started | over `standard` or `processing`: `processing`, set and started as on a fresh install |
| `standard` or `processing` over an `ai` or `full` deployment | (no existing deployment) | refused before the engine writes anything: `phase=host component=host state=failed`, message `ORBIT_INSTALL_PROFILE cannot change a deployment that uses a local model; use the installer at a terminal.` |
| anything else, empty included | refused before the engine writes anything: `phase=host component=host state=failed`, message `ORBIT_INSTALL_PROFILE must be standard or processing.` | refused the same way, with the same message, whatever the deployment's profile |

`ai` and `full` are refused here on purpose: no installer route offers a
local model (#1999), and a change away from a deployment that has one is made
only by Configure at the installer's menu ("Configure (v0)" below). On a fresh
install the request is read only on a run that shows no wizard: an
interactive install takes the wizard's answer. An update never asks about
optional services (#1998), so on an update it is read on every run, except
that Configure ignores it: the menu's choosing run says `ORBIT_INSTALL_PROFILE is
ignored: Configure asks instead.` and asks. The outcome file's `profile=`
names the profile now in place. Requesting the profile a deployment already
has changes nothing.

Compose does not treat a service behind a now-inactive profile as an orphan,
so `up -d --remove-orphans` leaves it running (checked with Compose v5.7.0,
#1542). When a profile change drops an optional service -- from this
variable or Configure -- the engine names it in the outcome
file's `drop-services=` line, and `install.sh` stops and removes it by name
after `up`; its named volumes stay. Failing to stop it does not fail the
run: the completion screen names the command to run by hand.

## Scanner request (v0)

The private virus scanner (ClamAV) is on by default (#1170). A consumer
installing without a terminal can set `ORBIT_INSTALL_SCANNER` before it runs
`install.sh`; it is forwarded to the engine by name only, like the profile.

| Value | Fresh install |
|---|---|
| unset | on, as before |
| `on` | on |
| `off` | `DOCUMENT_SCAN_MODE=disabled` and `docker-compose.scanner-off.yml` in `COMPOSE_FILE`; `orbit-clamav` is not pulled, started or waited on |
| anything else, empty included | refused before the engine writes anything: `phase=host component=host state=failed`, message `ORBIT_INSTALL_SCANNER must be on or off.` |

An interactive install asks instead (after the profile; Enter keeps it on).
An update never asks and never reads the variable, and keeps the
deployment's choice; to change it, choose Configure at the installer's menu
("Configure (v0)" below), which asks and says `ORBIT_INSTALL_SCANNER is
ignored: Configure asks instead.` when the variable is set, or run
`scripts/configure.sh --set-scanner on|off` and then update. The engine's
outcome carries `scanner=on|off`, the choice in the final `.env-orbit`.
An update the menu chooses (#2001) passes the variable to its choosing run
and its apply run but not its plan run, so the engine's note that it is
ignored on an update is not repeated by the plan run.

## Folder-moved request (v0)

An update whose containers were made in a folder that no longer exists (the
deployment folder was moved or renamed, #1576) is a finding, not a failure
by itself. The engine never moves the folder. A consumer without a terminal
sets `ORBIT_INSTALL_FOLDER_MOVED` before it runs `install.sh`; it is
forwarded to the engine by name only, like the profile.

| Value | Update with the finding |
|---|---|
| unset or empty | at a terminal, a choice: "Run from this folder (containers made again; data kept)" or "Move it back to the old path first" (stops, nothing written). Plain or without a terminal: refused before Compose, `phase=host component=host state=failed reason=folder-moved`, naming the old path and both ways on |
| `recreate` | no prompt; the containers are made again from this folder (`--force-recreate`); data volumes are kept |
| anything else | refused before the engine writes anything, on any run: `phase=host component=host state=failed`, message `ORBIT_INSTALL_FOLDER_MOVED must be recreate.` |

The variable is ignored when there is no finding and on a fresh install. A
label naming another folder that still exists keeps the other-folder refusal
(#1570), whatever the variable holds. The engine's outcome always carries
`recreate=0|1`: 1 only when the update made the containers again.

## Update (v0)

An update (`install.sh --update`, an update the menu chooses, or a
Configure) is a checkpointed transaction
([ADR-0049](adr/0049-update-is-a-checkpointed-transaction.md)): a verified
backup before any change, the change, a health gate, and a rollback to the
backup when the gate fails, with a write-ahead record that the next update
reads. A run takes the steps in this order: the checks that change nothing,
the measuring and the room check, the plan run and its plan line, the record
and the backup, the apply run, `compose up` and the health gate, and the
rollback when the gate fails. The next update in the folder carries on an
update that stopped part way, or finishes a rollback that was interrupted.
Each of these is an addition to v0, and a consumer tolerates unknown
trailing fields.

### Plan

An update (`install.sh --update`) has a plan stage before anything changes
(#1984, the #1573 design). After the checks that change nothing (release
manifest, update path, image pull and digest, update readiness, host facts),
a first engine run, `orbit install --action update --plan`, makes every
check the update makes before its first write (target validation, the
ownership and folder proofs, an open key rotation, the profile request) and
stages nothing. On a terminal it also shows the review screen and asks
"Start the update?"; No ends the run with exit 130 and nothing changed. A
refusal is the same refusal, event and exit status as a full run's, before
any backup. When the plan passes, `install.sh` prints the plan line once,
then the apply run, a second engine run (`--planned`: the review is not
shown again), makes the change non-interactively with the plan's choices: `ORBIT_INSTALL_PROFILE` (standard or processing;
a local-model profile is kept by leaving it unset) and
`ORBIT_INSTALL_FOLDER_MOVED=recreate` when the plan accepted it. `--install`
stays one engine run. A run with no action is first a choosing run,
`--action auto --choose` (#2001, replacing #1985 decision 1): it shows the
menu (or auto-detects), makes the engine's read-only checks, asks
Configure's two questions and the folder-moved question where they apply,
and, when an update is chosen, ends just before the review with `status=ok
choice=1 action=update recreate=0|1` (and, for Configure, `configure=1`,
`profile=` and `scanner=`): no `plan` key, no plan facts, nothing staged.
The update then goes on exactly as `--update` does, in this order: choose,
measure, room check, plan run (`--action update --plan`, given the room
figures, `ORBIT_INSTALL_FOLDER_MOVED=recreate` for `recreate=1` and a
Configure's two answers), plan line, backup, apply run (`--action update
--planned`). When it chooses an install, the same run carries on and
installs. So every update is room-checked before its one question, and the
engine never applies an update in a run that was not `--planned`.
`install.sh` refuses, with nothing changed, a choosing run's outcome that
carries `choice=1` with a `plan` key, an action other than `update` or a
non-zero exit status, and any other success than a fresh install.

One exception to a non-interactive apply run: when the plan names missing
required settings (`missing-config`, names only), the apply run gets the
terminal, or with `ORBIT_CONFIGURE_PROMPTS=machine` the machine-prompt
pipe, and asks only for those settings, as an update did before the plan
stage; the OIDC client secret cannot travel by environment variable. The
plan run itself has no pipe; it reads `ORBIT_CONFIGURE_PROMPTS` to know the
apply run will. Ctrl-C at one of those questions ends the run with exit 130
and "Cancelled; no deployment files or services were changed.", the folder
restored. With neither a terminal nor machine prompts, the plan run itself
ends with the refusal the apply run would give (`phase=configuration
reason=configuration-failure`, the same guidance and exit status), so
`--plan` never exits 0 for an update that would be refused there. The plan
run also makes the apply run's read-only configuration checks (the
`.env-orbit` preflight and the Compose project name), with their refusals.

The plan line, on stdout, once per run, after the backup room check (#1986) and before the backup is taken:

```
update plan folder=<path> from=<version> from-digest=<sha256:...> to=<version> to-digest=<sha256:...> backup-dir=<path> needs=<bytes> free=<bytes> rollback-room=yes|no resume=yes|no rollback-needs=<bytes> missing-config=<names> [backup=<path>]
```

- Every value is percent-encoded: UTF-8, every byte outside `A-Z a-z 0-9`
  and `/ . _ ~ -` as `%XX`, so a value holds no space, `=`, `%` or control
  character of its own; `decodeURIComponent` gives it back.
- `folder` is the deployment folder's physical path, the one folder the
  update acts on. `from` and `from-digest` are the installed release as
  `.env-orbit` records it (`none` when it does not). On a resume
  (`resume=yes`, #1988) they are the release the interrupted update was
  leaving, read from its record: `from` the version its `files/` copy's
  `.env-orbit` records, `from-digest` the digest of the record's
  `from-image` (each `none` when it cannot be read). `to` and `to-digest`
  the release this update installs. `backup-dir` is `ORBIT_BACKUP_DIR`
  (made absolute against the folder) or `backups/` in the folder.
- `needs` is the backup's room in bytes, twice the size of the database
  and the document tree that the new image's `orbit update --measure`
  measured (#1986); `free` is the free space available to this user, in
  bytes, of the filesystem `backup-dir` is on (the check makes no folder,
  so it measures the nearest existing parent while `backup-dir` does not
  exist yet). The run
  refuses when `free` is below `needs`; `rollback-room=no` when `free` is
  below `rollback-needs`: the update goes on, but a rollback would run out of
  room. `resume` is `yes` when an interrupted update is carried on
  (#1988), else `no`.
- `rollback-needs` and `missing-config` come after `resume`, in that order,
  on every plan line (`--update --plan` and a full `--update` alike).
  `rollback-needs` is a plain decimal byte count: the free room, at plan
  time, below which a rollback would run out, today twice `needs` (capped at
  999999999999999999, as `free` is). A reader takes `rollback-needs - free`
  for the amount short and does not work it out from `needs`.
  `missing-config` is the plan outcome's `missing-config`: the names of the
  required settings the folder lacks, in the outcome's order, joined by
  single spaces and then percent-encoded like the other values, so a space
  is `%20` (`OIDC_ISSUER%20APP_URL`). Names only, never a value; empty
  (`missing-config=` and nothing after) when the folder lacks none.
- `backup` comes last, only on a resume (`resume=yes`, #1988): the
  interrupted update's recovery point, the backup its record names,
  percent-encoded like the other values. No new backup is taken.
- A consumer tolerates unknown trailing `key=value` fields. The line is
  the authoritative statement of what the run acts on.
- The forward run of an update (#2028: the new release installed fresh over
  an unfinished update, `install.sh` setting `ORBIT_INSTALL_FORWARD=1` for
  the engine) prints the same line with `forward=yes` added after
  `missing-config`. Its database may be down at this point, because the
  forward run measures and checks room in its own backup step instead; then
  `needs=`, `free=` and `rollback-needs=` are empty, and `rollback-room=yes`
  (nothing was measured to fall short). The forward run takes its own backup, so
  `resume=no` and there is no `backup=` field.
- The forward run ends with one stdout line, `update forward result=`,
  followed by `step=` and `backup=` (the backup's path, percent-encoded
  like the other values). `update forward result=complete step=done
  backup=<path>` after the last step, with exit 0. `update forward
  result=incomplete step=<step> backup=<path>` when a step failed, `step`
  being the step the record last reached (`stop`, `guard`, `set-aside`,
  `files`, `backup` or `start`) and `backup` empty when no backup had been
  taken; Orbit is left stopped and the run's terminal failure event comes
  before this line. The lines after it say so only when the stop succeeded:
  else `Orbit may still be running: it could not be stopped.`, or `Orbit was
  not stopped.` when the run failed before the stop (#1990).

`bash install.sh --plain --update --plan` runs the stages up to the plan,
prints the plan line and exits: 0 when the update may proceed (a `--plan`
run never exits 0 without a plan line), otherwise the usual terminal
`failed` event and exit status. Nothing in the folder or in Docker is
changed. `--plan` with `--install`, `--repair`, `--simulate` or no action
is a usage error (exit 2).

### Measuring and the room check

`phase=backup component=backup` (#1986, the #1573 design's backup phase).
Every update (`--update`, with or without the applied stamp, `--plan`
included) measures what its backup needs room for as a step of its own,
after a ready readiness check and the image and host facts, before the room
check and the plan run; a database that is not running is not measured (the
update has already been refused, "Backup and the update record" below). An update the engine's menu
chooses is measured and its room checked in the same way, after its
choosing run and before its one plan run (#2001), so its review shows the
room figures too. The
new image's `orbit update --measure` runs as a second named one-off with
**no total time limit; stops after 10 minutes without progress** (#2033):
on its stdout, `update-measure: database` before it asks the database its
size, `update-measure: documents entries=0` once it has the size and before
it walks the document tree, then `update-measure: documents entries=<n>`
while it walks (the first growing count at once, later ones at most one line
every 2 seconds, and only when the count has grown), then
`update-measure: sizes database=<bytes> documents=<bytes>`. The step emits
`state=starting reason=backup-space action=check` once, before the one-off
starts, and while it runs `state=waiting reason=backup-space action=wait` at
most once a poll interval, and only when the engine has printed something
new since the last event: the seconds keep moving while the measuring moves
and stop when it has stopped. On a plain stream these events, and the
installer's events queued before them, are written as they happen, not after
the engine has run. There is no stall message while it waits: a
measurement that has stopped moving shows no more events, and an interrupt
(Ctrl-C, TERM, HUP) stops and removes the one-off and exits with the
signal's status, nothing changed. When the engine has printed no new line
for the stall time, the installer stops it: a stall stop (an idle timeout,
as rsync's `--timeout` counts idle time), not a total time limit, so a slow
measurement that keeps printing is never cut off. The stall time is 600 s;
`ORBIT_INSTALLER_MEASURE_STALL_SECONDS` (1-3600) sets it, and any other
value exits 2 before anything runs. The one-off is stopped and removed as on
an interrupt, nothing has changed, and the run ends before the plan run
with `state=failed reason=backup-space action=retry` and one line naming
the part it was on, from the last `update-measure: database` or
`update-measure: documents` line: `Measuring Orbit's database for the backup made no progress for 10 minutes, so it was stopped. Nothing was changed. Check that the database is answering, then run the update again.` (the last line was `update-measure: database`), `Measuring Orbit's documents for the backup made no progress for 10 minutes, so it was stopped. Nothing was changed. Check the disk that holds Orbit's documents, then run the update again.` (the last such line was a `documents` one), or `Measuring for the backup did not start within 10 minutes, so it was stopped. Nothing was changed. Check that Docker is responding, then run the update again.` (no line at all). The time reads
`1 minute` or `<n> minutes` for whole minutes, else `<n> s`. On a terminal they read in plain words on stderr as they happen:
`Orbit installer: Measuring Orbit's database and documents for the backup.`
and `Orbit installer: Still measuring Orbit's database and documents for the
backup (<n> s).` There the starting event is also shown once in the
terminal's own form, as before; a waiting event is its plain words only, so
no heartbeat is shown again later. However long it runs, what the installer
keeps of the one-off's output is bounded and the sizes line is never lost. A
reader that cannot record that output is a failed measurement too. A one-off that
exits non-zero, because the measuring failed (a document folder it cannot
read fails it rather than counting short), ends the run before the plan run
with `state=failed reason=backup-space action=retry`, the engine's first
lines as `Orbit installer: <line>` notes (at most 20), and `Orbit couldn't
measure its database and documents, so the update cannot check there is
room for its backup. Nothing has changed. Run the update again; if it stops
here again, keep these lines when you ask for help.` The room check
comes before the plan run, so a person short of room is never asked "Start
the update?": after the measuring step's `starting` event, the free space of
the backup folder, or of its nearest existing parent while it is missing, is
measured, making nothing. When it
is below what the backup needs (twice the two sizes), the run ends with
`state=failed reason=backup-space action=retry`, before the plan run and
with no plan line, and one stderr line: `Not enough room for the backup:
about <needs> is needed in <dir> and <free> is free. Free some space, or set
ORBIT_BACKUP_DIR to a folder with room, then run the update again.` Sizes
read as a person reads them: binary units labelled `MB` and `GB`, to one
decimal, needs rounded up and free rounded down (`1.2 GB`, `50.0 MB`). A
backup folder that cannot be measured ends the run the same way. Once the
plan has passed, a full update makes the backup folder (mode 0700, as
`backup.sh` does) before it takes its backup there ("Backup and the update record" below)
and before the apply run, and one that cannot be made ends
the run the same way; a run that then stops removes the folder, and the
parents it made, while still empty (a folder holding the update's backup
is kept). After the plan run of `--update`, so the engine's
own refusals come first, and before the plan line (before the plan run for
an update the menu chose, whose choosing run made those refusals): an unreadable sizes line
(malformed, or more than one) ends the run with the same `backup-space`
failure, and so does no sizes line at all (the measuring one-off exited 0
and reported none), with `Orbit couldn't measure its database and documents,
so the update cannot check there is room for its backup. ...` (#1990). The
database is named only when it never answered (below).
In every case nothing else has changed.

### Backup and the update record

An update takes and checks its own backup after its room check (#1986,
"Vocabulary" below, `phase=backup component=backup`) and its plan line, and
before the apply run (#1985; checkpoint before apply, with a write-ahead
record).
`install.sh` runs the folder's own `scripts/backup.sh` from the folder, with
`ORBIT_BACKUP_DIR` set to the plan line's `backup-dir`, then `bash
scripts/backup.sh --verify <path>` on the file it names. The events:

```
phase=backup component=backup state=running reason=backup-point action=start
phase=backup component=backup state=completed reason=backup-verified action=verify
```

then one stdout line naming the backup:

```
update backup path=<path>
```

A backup that fails ends `phase=backup component=backup state=failed
reason=backup-failure action=retry`, a check that fails `reason=backup-unverified
action=retry`, each with `backup.sh`'s own last stderr line forwarded as
`Orbit installer: <line>`. The apply run does not start, nothing in the
folder was changed, and Orbit is running: `install.sh` starts `orbit-app`
itself, except after `backup.sh` exit 75, when another backup or restore owns
it. An update whose database is not running is refused before its plan run
(right after the choosing run, with no measuring, for an update the menu
chooses), with
`reason=backup-failure action=retry` and `Orbit installer: Orbit's database is
not running, so the update cannot take its backup. Start Orbit from this
folder (or run Repair), then run the update again.` A folder that is not an
Orbit deployment (no regular `.env-orbit` or `docker-compose.yml`, or no real
`.orbit-secrets/`) is not refused here: it goes on to the plan run and gets
the engine's own refusal (#1990). The earlier records are
read first (#2021): an update that carries on a stopped one starts `orbit-db`
alone instead, or only waits for it when its container is running (#2028).
If `orbit-db`'s image has to be pulled for that, the pull's events come before
the plan run. It refuses with the same reason and action when the volume its
record names is missing or the database does not start or answer
([guarantee 73](installer-guarantees.md)). A folder with no
`scripts/backup.sh` (an older deployment) first gets this release's copy from
the image, said on one stderr line.

The update record, `orbit-install-backups/<stamp>/update-record` (0600, each
write a temporary file renamed over it), holds `from-image`, `to-image`,
`backup` and `backup-sha256` (#2028; left out when it could not be taken)
once the check passed, and `state`: `backing-up`, `backed-up`,
`committed` (the apply run committed), `started` (just before `compose up`).
The apply run is told `ORBIT_INSTALL_UPDATE_FILES_DIR=orbit-install-backups/<stamp>/files`
and keeps the previous managed files there; a `--planned` run without it
is a usage error. A healthy update removes the record and `files/` and keeps
the backup; the completion screen names it. An apply run that changed
nothing (refused because the plan no longer holds, cancelled at a question,
or a failure it rolled back) removes the record, keeps the backup, and ends
stderr with `Orbit installer: the update changed nothing. The backup it took
first is <path>.`, with the exit status that failure has. A record left by an
earlier run is renamed in place to `update-record.stopped` and named on one
stderr line, unless it is an unfinished update ("Resume" below).

### Resume

Since #1988 every write also carries `to-version` (the manifest's version),
`pid` and `pid-start` (field 22 of `/proc/<pid>/stat`). Before its plan run
an update reads every earlier record against the folder (rulings G-I and
K-P, #1988 notes 74625, 74757, 74774, 74775). A record whose process is
running (a valid pid, `^[1-9][0-9]{0,9}$`, with the same start time, or one
that cannot be read) stops the run, `action=retry`. A dead `committed` or
`started` record, or a `backed-up` one with its `files/` copy or the
engine's marked staging folder, is carried on: the commit's last move is
finished (one rename, only when both sides are on one filesystem; otherwise
the `committed` marker is removed and the run refuses as an update stopped
while writing), a marked staging folder is removed, the record is written
with this run's pid, and the line `Orbit installer: Continuing the update to
<to> that stopped on <time>; its backup <path> is the way back.` and one
more (#2034, ruling U; `<taken>` the backup file's modification time, as
`27 November 2026, 10:15`), `Orbit installer: if this run fails, that
backup is restored only after a yes: typed at the terminal, or
ORBIT_FINISH_ROLLBACK=yes set beforehand. Restoring it loses anything Orbit
stored after <taken>.`, or with `ORBIT_FINISH_ROLLBACK=yes` set `Orbit
installer: ORBIT_FINISH_ROLLBACK=yes is set: if this run fails or is
stopped, that backup is restored without asking, and anything Orbit stored
after <taken> is lost.`, come before the plan run, whose plan line says `resume=yes` and ends
`backup=<path>`. A No at its review leaves the record unfinished and
resumable and ends stderr with `Orbit installer: the update to <to> is still
unfinished. Run the update again to carry on with it; its backup <path> is
still the way back.` An unmarked staging folder in the shape "the copy was
not finished" (ruling Q, #1988 note 74905: no `committed` marker, holding
nothing or only a real `rollback` folder, which holds nothing or only a real
folder `original.partial`) changed no file Orbit uses, and is removed whole
under the deploy lock, the shape read again under it: under a `committed` or
`started` record once resume's checks pass, at the take-over, and the run
resumes; under a `backed-up` record with no `files/`, before the plan run,
and the record is then set aside and the run is a fresh one with a new
backup. A lock left by a killed engine is waited out first. A plan-only run
removes nothing. The removal is named on one stderr line, `Orbit installer:
an earlier update in this folder was stopped before it had changed any
file. Its unfinished working copy, <folder>, was removed; nothing else was
touched.` Refusals, each changing nothing: a staging folder with no marker
and a whole `rollback/original` (`action=repair`, "stopped while it was
writing its files", or, under a `committed` or `started` record, "stopped
again" when that copy's `.env-orbit` is a regular file naming the record's
`to-image`); a folder near Q's shape but not it
(`original.partial` beside `rollback/original` or with a `committed`
marker, anything else inside the staging folder or `rollback`, a link or
non-folder there, more than one staging folder) or that otherwise does not
match its record (`action=repair`); an unmarked copy that differs from the
folder (#2010; `action=abort` since #1990, with no `recovery-command:` line:
its text says not to run Repair on it); a newer release than the record's
`to-version` (`action=retry`, `recovery-command: ORBIT_VERSION=<to-version>
./update.sh`). A dead `rolling-back` record is finished ("Finishing an
interrupted rollback" below).

### An update that cannot be carried on

Since #2021 the "does not match its record" refusal names what does not
match, and a real run records the reason for Repair in
`orbit-install-backups/<stamp>/update-refused`, beside the record. The file
is mode 0600, written to a temporary name and renamed into place, never
through a link, and holds three lines: `record-sha256=<the record's
SHA-256>`, `reason=<code>` and `at=<UTC time>`. The codes and the phrase
each prints:

| reason | phrase |
| --- | --- |
| `records-several` | `more than one unfinished update's record stands` |
| `record-fields` | `its record's fields cannot be used` |
| `files-copy` | `its copy of the previous files is missing or is not the previous version's` |
| `live-image` | `the image this folder runs is not the one its record names` |
| `staging-folder` | `a staging folder stands in a shape no update leaves` |

A `staging-folder` marker may instead come with the line that names
`ORBIT_UPDATE_FORWARD=yes ./update.sh` (`action=retry`), where the folder has
no other way out: a whole copy Repair's `restore-transaction` does not accept
is one such folder.

A real run ends `action=repair`, with `bash scripts/repair.sh --check` as the
`recovery-command:` line:

```
Orbit installer: an earlier update in this folder did not finish, and <phrase>, so nothing was touched. The reason is recorded for Repair. Run Repair from this folder: it shows what stands and, where that is safe, offers to set the unfinished update aside.
```

Two lines are new, and each ends `action=retry` with no
`recovery-command:` line. A plan-only run records nothing:

```
Orbit installer: an earlier update in this folder did not finish, and <phrase>, so nothing was touched. A plan-only run records nothing: run the update itself, which records the reason for Repair.
```

A marker that cannot be written (its name taken by a link or a folder, or
the folder not writable) leaves the folder as it was:

```
Orbit installer: an earlier update in this folder did not finish, and <phrase>, so nothing was touched. The reason could not be recorded for Repair (<the system's reason>); make sure this folder can be written to, then run the update again.
```

The two refusals that mean the record changed under this run (a claim that
lost a race, a record that appeared after the plan) keep the old line, `Orbit
installer: an earlier update in this folder did not finish, and what it left
does not match its record, so nothing was touched. Run Repair from this
folder to see what stands.`, and write nothing. The marker is removed when
the record is carried on, finished as a rollback, or kept as
`update-record.stopped`. Repair reads it as "`set-update-aside`" below says.

A record that is a regular file this account cannot read gets no marker and
touches nothing. A real run and a plan-only run alike end `action=retry`, with
no `recovery-command:` line and `<path>` the record's path from the install
folder:

```
Orbit installer: an earlier update in this folder did not finish, and its record, <path>, cannot be read by this account, so nothing was touched. Run the update as the account that made the record, or make that file readable by the account that runs the update; then run the update again.
```

An `orbit-install-backups/` that this account cannot list may hide such a
record, and is refused the same way, named as a folder (#1990):

```
Orbit installer: an earlier update in this folder may not have finished: its backups folder, orbit-install-backups, cannot be listed by this account, so nothing was touched. Run the update as the account that made the folder, or make that folder readable and searchable by the account that runs the update; then run the update again.
```

### Health gate and rollback

- An update is rolled back to the previous version when it fails, is
  interrupted or ends early between the engine's commit and the
  application's health gate (#1987, amending #1518's roll-forward). The
  first event after the commit is `phase=compose component=compose
  state=completed reason=compose-validation`, so a consumer can tell before
  the commit from after it. From there an interrupt (INT, TERM or HUP, to
  the installer or its whole process group) cuts no step part-way: an image
  pull or a required wait (`database`, `application`) stops at once (within
  one poll), `compose up` is left to finish; then the rollback runs, and a
  second signal does not cut it short. The terminal event of an interrupt
  is `state=failed reason=failure` with the phase and component of the step
  it stopped in, and the exit status is 130 (INT), 143 (TERM) or 129 (HUP);
  any other failure exits 1. In the optional phase an interrupt ends the run
  as "install.sh after the commit" below says, complete, exit status 0.
- An update's health gate: `orbit-db` as before (`reason=database-auth-migration`
  when it is not healthy within the bound), then `orbit-app`: three good
  answers in a row, one per poll, each with the container running the
  update's image (image IDs compared), `/api/health` answering 200 with
  `service` `orbit` and `status` `ready` or `maintenance`, and no restart
  since the previous good answer. A container that exits, has restarted
  three times or runs another image ends the wait at once
  (`reason=application-startup`); one still running at the bound ends it
  with `reason=health-timeout`. The application's bound is 300 s on an
  update (180 s on a fresh install), the database's 180 s;
  `ORBIT_INSTALLER_READINESS_TIMEOUT_SECONDS` (1-900) sets both. Once the
  application passes, the update is kept: optional services never cause a
  rollback, and one not ready still ends `optional-unavailable` with
  `repair`.
- The update's rollback: `phase=rollback component=installer state=running
  reason=rollback action=rollback`, then `state=completed` when the previous
  version passed the same gate. Then one stdout line,
  `update rollback result=<complete|incomplete|not-ready> files=<restored|kept>
  containers=<previous|stopped|unknown> data=<restored|unchanged|interrupted>
  backup=<path>`, its values percent-encoded as on the plan line
  (`containers=unknown`: not known to be stopped, because the stop failed
  or could not be tried; `containers=stopped` only after a stop that
  succeeded),
  then the terminal `failed` event, which keeps the failing step's phase,
  component and reason. After a complete rollback its action is `retry`,
  with no `recovery` field. A rollback that could not finish leaves Orbit
  stopped, prints the one command to run as the `recovery-command:` line,
  and ends with `action=repair recovery=command` ("Recovery command (v0)").
  `result=not-ready` (#2050): the undo is complete (files restored, data
  restored or never touched) but the previous version did not start, so
  the record is closed as after a complete rollback; Orbit is stopped,
  the `recovery-command:` line is `bash scripts/repair.sh --check` and the
  action `repair`, as for `incomplete`. A close that cannot write
  `rolled-back` reports `incomplete` instead, the record kept
  `rolling-back`; one that wrote it but could not remove the record still
  reports `not-ready`, and the next run sets that finished record aside.
  The backup is kept either way; the update's record is left only when the
  rollback could not finish (`incomplete`). A run that finishes an interrupted rollback
  (#1988 ruling S, "Finishing an interrupted rollback" below) prints this
  line with no plan line before it.
- A resumed update (`resume=yes`) whose rollback would restore the backup
  an earlier run took (the record has reached `started`) first needs a yes
  (#2034, ruling U), settled once when the run has failed, before anything
  is held, stopped or written: `ORBIT_FINISH_ROLLBACK=yes` (any other
  value is as if unset) is the yes whatever ended the run; otherwise a stop
  by signal (INT, TERM or HUP, the engine's `stopped` outcome included) is a
  no and asks nothing; otherwise, on a terminal (the conditions and the
  reader of "Finishing an interrupted rollback"), only a typed `yes` is the
  yes; otherwise no. With the setting, and before the question, two stderr
  lines (`<what failed>` the failure's message, `it was interrupted` for a
  stop; `<taken>` as above):

  ```
  Orbit installer: the update to <to-version> did not finish: <what failed>.
  Orbit installer: putting the previous version, <from-version>, back restores the backup <path>, taken <taken>, which an earlier run of this update took. Anything Orbit stored after that is lost.
  Put the previous version back and restore that backup? Only "yes" does; anything else changes nothing [yes/N]: 
  ```

  A yes runs the rollback above, unchanged. A no prints no `phase=rollback`
  events and no `update rollback` line: the terminal `failed` event keeps
  the failing step's phase, component and reason (`reason=failure` for a
  stop), `action=retry`, no `recovery` field; then stderr has Docker's words
  and the notes, `Orbit installer: the update to <to-version> failed: <what
  failed>.`, `Orbit installer: nothing was put back and nothing was
  restored. The new version's files are in place, and its containers were
  started or were being started.` and `Orbit installer: run the update again to carry on from
  here. If it fails again, it asks before it restores the backup <path>,
  taken <taken>; with ORBIT_FINISH_ROLLBACK=yes set, it restores it without
  asking. Restoring it loses anything Orbit stored after that.` Nothing is
  stopped, put back or restored, no guard is made, and the record stays
  `started` for the next run to carry on from. The exit status is the
  signal's (130, 143 or 129), else the failure's own (1; 3 for the engine's
  `repair` outcome).

From the engine's outcome on (`reached=committed`), every write of the record
also carries `database-volume=<name>` (empty when the outcome named none);
a resumed update's take-over keeps the line its record had, and every
`rolling-back` write carries it, with the value the rollback's volume check
used (empty when the volume was never learned; #2020 O-F3). Before the
rollback switches any file it saves the list of paths the update
added as `update-added.list` in the record's folder (a temporary file renamed
over it), read again by a repeated files step and removed with the record.
While `reached=started` and the rollback's restore has not succeeded, the
rollback keeps a "do not start" guard in the folder (#1988 ruling T, note
75034), the one signal earlier releases' Repair obeys: a real folder
`.orbit-install-staging.rollback`, mode 700, holding only `README.txt`, mode
600, written by temporary file and rename, with these three lines:

```
Orbit: an update in this folder failed, and putting the previous version back has not finished.
Do not start Orbit and do not remove this folder: the database may still hold what the newer version wrote.
Run the update again from this folder (./update.sh). It finishes putting the previous version back and removes this folder itself.
```

It is made after `compose stop` succeeds and before the record is written
`step=files` (one already there in its exact shape is kept; when it cannot
be made no file is switched, `files=kept`), and removed once `restore.sh`
has exited 0 and the record is written `step=health`, before `compose start`.
A guard with no unfinished record beside it is removed under the deploy lock
by the next update, in its exact shape only, with `Orbit installer: a "do
not start" guard left by an earlier rollback, <folder>, was removed; no
rollback is unfinished in this folder.` (`<folder>` the guard's path); a
plan-only run removes nothing and its engine is told the guard's name.

### Finishing an interrupted rollback

A dead `rolling-back` record is finished by the next update, `--update` or
an update the menu chooses, before the image is pulled (#1988 ruling S, note
75029; the question stays, note 75032): a restartable rollback, redone from
the write-ahead record. Its checks read only; any that fails touches nothing.
The record must have `step` (one of the five), `reached` (`committed` or
`started`), `from-image`, a `database-volume` line and, when the backup is
restored, an absolute `backup` path; its `files/` must pass #1987's checks;
the live `ORBIT_IMAGE` must be `from-image` or `to-image`; and the folder's
staging entries must be none, or the guard alone in its exact shape (or,
in a folder this run can read and search, emptied, as a removal that
stopped part way leaves it, or half made: the folder holding only one regular file, `README.txt.` and mktemp's six
characters, as a run killed while making it leaves it). Each failing gives
the "does not match its record" refusal. A restore under way
(`.orbit-restore-pending`, or `<dir>/.orbit-restore/restore.journal` with
`<dir>` the folder of the record's `backup` or this run's backup folder)
gives, `action=repair`, the command as the `recovery-command:` line (with
`ORBIT_BACKUP_DIR=<dir>` in front when the folder holding the journal, or
for the marker alone the record's, is not `<folder>/backups`):

```
Orbit installer: The last update's rollback was interrupted. Keep Orbit stopped and run bash scripts/restore.sh --recover (or bash scripts/restore.sh --finish if Orbit is running the restored data), then run the update again.
```

A journal shown to be another install's (#2014) is not a restore under way:
it is a regular file (not a link) the installer can read, at most 65536
bytes with no NUL byte, with exactly one well-formed `install_id=` line whose
id differs from this folder's `.orbit-install-id` (at most 4096 bytes, no NUL
byte, else it cannot be compared) or this folder has none, and there is nothing at this
folder's `.orbit-restore-pending`. Anything short of that is a restore under
way, as above. Such a journal gives no refusal above and no
`recovery-command:` line. (The engine's own test differs: see guarantee 74.) When the backup is to be restored and that journal
is in this run's backup folder, where the restore would run, the run refuses
in the same read-only way, `action=repair` and no `recovery-command:` line,
with `<dir>` that folder, shell-quoted:

```
Orbit installer: The last update's rollback was interrupted, and the backup folder <dir> holds an unfinished restore that belongs to another Orbit install. Finish that restore from its own install's folder, then run the update again. Each install needs its own backup folder.
```

Otherwise it carries on as if that journal were not there.

A backup that is not a regular file, when it is to be restored, gives the
resume's refusal for a missing backup. The backup is restored when
`reached=started` and `step` is not `health`. Then it asks, on a terminal
(the conditions and the reader of the "old undo copies" question), on
stderr, `<time>` the backup file's modification time, local, as `27 November
2026, 10:15`, and `<from>` read as the resume reads it:

```
Orbit installer: an earlier update in this folder, to <to-version>, failed, and putting the previous version, <from>, back was interrupted. This run finishes that; it does not update.
Orbit installer: it restores the backup <path>, taken <time>. Anything Orbit stored after that is lost.
Finish putting the previous version back? Only "yes" does; anything else changes nothing [yes/N]: 
```

`ORBIT_FINISH_ROLLBACK=yes` is the yes, with the first two lines printed and
no question; any other value is as if unset. It is the one setting, with
one meaning, that also says yes on a resumed update (#2034, "Health gate
and rollback"): the installer may restore a backup an earlier run took. Anything but yes touches
nothing, leaves the record byte for byte as it was, removes this run's own
record and dated folder, exits 130, and ends stderr with `Orbit installer:
the previous version is still not back, and Orbit should stay stopped. Run
the update again to finish putting it back.` With no terminal and no
variable, and on every `--plan` run, nothing is touched; `action=repair`,
exit 1, the command as the `recovery-command:` line:

```
Orbit installer: an earlier update in this folder, to <to-version>, failed, and putting the previous version back was interrupted. <data sentence>Nothing was changed. To finish putting it back, run the command below from this folder.
Orbit installer:   <command>
```

`<data sentence>` is `Finishing it restores the backup <path>, taken
<time>; anything Orbit stored after that is lost. ` with `<command>`
`ORBIT_FINISH_ROLLBACK=yes ./update.sh`; on a `--plan` run where the backup
is not restored the sentence is left out and `<command>` is `./update.sh`.
When the backup is not restored there is no question, one line, then the
work: `Orbit installer: an earlier update in this folder, to <to-version>,
failed, and putting the previous version, <from>, back was interrupted.
This run finishes that; it does not update. Your data is not changed.`

The work: under the deploy lock the record is read again and, only while it
is byte for byte what the checks read, still dead, and with the pid the
checks read, written with this run's pid (still `rolling-back`, the same
`step` and `reached`); one another run finished or claimed meanwhile (while
this one waited at the question) gives that run's running line when it is
live, else the "does not match its record" refusal, nothing touched: the
temporary files a killed run left in the dated folder
(`update-record.XXXXXX`, `update-added.list.XXXXXX`, and `.held-out.<pid>`
of a run that is gone) are removed only after the claim, under the lock.
This run's own record and dated folder go, and a deploy lock whose owner line names the record's earlier pid, a process
that no longer exists, is taken back (not waited out) as a stale lock is
reclaimed: hard-linked to a name of this run's own and read again there,
left as it is unless that still holds the dead run's exact line, then
renamed to a second such name and removed only while it is still that
same file; anything else is put back by hard link, never over a lock made
since, and waited for as usual; then #1987's rollback runs again from its first step, held, with `reached`
from the record and the volume from `database-volume`: its checks, `stop`,
`files`, `containers`, `data` only when the backup is restored, `health`,
each recorded before it is taken; from `step=health` the steps before it are
recorded as `health`, so a kill in them never loses that the restore
succeeded. The guard is made again when the backup is still to be restored
(an emptied one filled again; a half-made one has its temporary file removed
first), and one left beside `step=health` is removed. A guard still there
when the services are to start (its removal failed) stops the rollback,
`result=incomplete`, the record kept at `step=health`, so the next run
removes it and finishes; rm's own last line, when it says one, is among the
notes. Staged
copies a killed put-back left (`<name>.orbit-rollback.<old pid>`) are
removed under the deploy lock before staging again. It needs nothing from
the new image: no plan run, no engine run, no backup, no pull, and no plan
line, so its `update rollback` line comes with no plan line before it. The
bound is the update's (300 s for the application). It ends as #1987's
rollback, its terminal event `phase=backup component=backup
reason=failure` (the refusal's), `action=retry` when complete and `action=repair`
when not, exit 1; `data=restored` when `reached=started` and the data step
is done, by this run or, at `step=health`, by the earlier one. In place of
"the update to `<to>` failed: ...", complete: `Orbit installer: the update
to <to-version> that failed earlier has now been undone.` and #1987's two
closing lines; not complete: `Orbit installer: the update to <to-version>
that failed earlier could not be undone this time either.` and #1987's four
lines, the record left `rolling-back` at the step it reached. The run never
goes on to update: the next run is a fresh update with its own backup.
Whenever a rollback (the first one or a finishing run) leaves the record
`rolling-back`, one more line follows #1987's four: `Orbit installer: then
run the update again from this folder: it finishes putting the previous
version back before it does anything else.`

### What a launcher reads

**Stop requests.** Before the commit a stop ends the run with nothing
changed. The measuring step stops at once, and so do an image pull and a
required wait after the commit (within one poll); `compose up` runs to its
end within its bound ("install.sh after the commit" below). Two steps are
held: the backup with its check, and the rollback, a finishing run's
included. A stop request (INT, TERM or HUP, to the installer or its whole
process group) during either is only stored. The step runs to its end, and
a second request does not cut it short. Then the run exits with the first
request's status (130, 143 or 129): after the backup, with the record
removed and nothing changed; after the rollback, with the rollback's own
lines and terminal event. No event marks a held request, so a launcher shows
it as held itself ("Finishing the backup first", "Finishing the rollback
first") and waits for the run to end. Neither step has a time bound of the
installer's own: the backup and the restore take as long as the data needs,
and the stream keeps going.

**The four outcomes.** An update that got past the commit ends in one of
four shapes. Read them from the events and the exit status, never from the
stderr lines.

1. **Updated.** No `phase=rollback` events and no `update rollback` line.
   The run ends `phase=complete component=installer state=completed
   reason=deployment-ready action=complete`, exit 0; the backup is kept and
   the completion screen names it. Once the application has passed its gate
   the update is kept: an optional service that is not ready ends the run
   `reason=optional-unavailable action=repair` instead, still with no
   rollback events.
2. **Rolled back.** `phase=rollback component=installer state=running
   reason=rollback action=rollback`, then `state=completed`, then
   `update rollback result=complete ...`, then the terminal `failed` event
   with the failing step's phase, component and reason, `action=retry` and
   no `recovery` field. The previous version is running. Exit 1, or the
   signal's status.
3. **The rollback could not finish.** The `running` rollback event with no
   `completed` one, then `update rollback result=incomplete ...`, the
   `recovery-command:` line, and the terminal `failed` event with
   `action=repair recovery=command`. Orbit is stopped, or, with
   `containers=unknown`, may still be running. Show the command as
   written ("Recovery command (v0)"); while the record is left
   `rolling-back`, the next update finishes the rollback, so offer the
   update again once the command has run.
4. **Undone, not started** (#2050). The `running` rollback event with no
   `completed` one, then `update rollback result=not-ready ...`, the
   `recovery-command: bash scripts/repair.sh --check` line, and the
   terminal `failed` event with `action=repair recovery=command`. The
   update is undone and its record closed, but the previous version did
   not start; Orbit is stopped, or, with `containers=unknown`, may still be
   running. Offer Repair; do not offer the update as
   the next step (a later update is an ordinary one, with a fresh backup).

A resumed update that was not given the yes to restore an earlier run's
backup (#2034, "Health gate and rollback" above) ends `failed`
`action=retry` with no `update rollback` line and the new version in
place: offer the update again, which carries it on. Any other run that
ends `failed` with no `update rollback` line stopped before the
commit, or was refused, and changed nothing the update owns; its terminal
event's action and any `recovery-command:` line say what comes next, as on
any run. A run that finishes an interrupted rollback ends in shape 2, 3 or 4,
with three differences: no plan line comes before its `update rollback`
line, its terminal event is `phase=backup component=backup state=failed
reason=failure`, and it exits 1 even when the rollback is complete, because
it never updates. The next run is a fresh update. When it cannot finish the
rollback unasked, it changes nothing and ends `action=repair` with
`recovery-command: ORBIT_FINISH_ROLLBACK=yes ./update.sh` (or `./update.sh`)
and no `update rollback` line ("Finishing an interrupted rollback" above).

## Configure (v0)

Configure is an entry on the installer's terminal menu (#1998), between
Update and Repair, listed only when the folder already holds something. It
has no flag, no plain-mode form and no launcher vocabulary: a launcher uses
its own Configure, `ORBIT_INSTALL_PROFILE` on an update ("Profile request
(v0)" above). It is an update whose choosing run (#2001) asks two
questions, Optional services (`standard`, `processing`, and `keep` first on
an `ai` or `full` deployment; never a local-model profile, a model name or a
download) and the install wizard's scanner question, and ends there. Answers
that leave the deployment as it is end the run as Exit does (130) with
`Nothing to change: this Orbit already has these choices. Nothing was
changed.`, with no measuring; Back, Ctrl-C and end of input end it as at any
other question. Otherwise `install.sh` measures, checks the room, and the
plan run shows the update's review under the title `Configure Orbit`, with
`Services` and `Scanner` rows (`(was ...)`) and the room figures, and asks
`Apply these choices?` once; No ends it with nothing changed. Nothing is
staged in either run.

- The choosing run's outcome is an update's choice (`choice=1`,
  `action=update`) with `configure=1`; `profile=` and `scanner=` hold the
  answers. The plan run handed them asks no question but the review's, and
  its outcome is an update's plan (`plan=1`) with `configure=1`, `profile=`
  and `scanner=`. `install.sh` then goes on exactly as for an update: plan
  line, record, backup, verify, apply run ("Update (v0)" above). A
  Configure plan is accepted only when the choosing run chose Configure, and
  a run that chose Configure accepts no other plan.
- The plan run and the apply run get the answers in two variables that only
  `install.sh` sets, and only for a Configure; it unsets both at start, so a
  value from the caller never reaches the engine, and unsets
  `ORBIT_INSTALL_PROFILE` and `ORBIT_INSTALL_SCANNER` for those runs; an
  apply run carrying `ORBIT_INSTALL_CONFIGURE_SCANNER` never says the
  scanner request is ignored. A launcher never sets them.
  - `ORBIT_INSTALL_CONFIGURE_PROFILE`: `standard` or `processing`; unset
    when a local-model profile is kept. It selects the profile on the
    update, over a local-model deployment too, and is written by the
    existing profile change (`drop-services=` included).
  - `ORBIT_INSTALL_CONFIGURE_SCANNER`: `on` or `off`, always set for a
    Configure plan; applied as an install's scanner answer is.
- The engine reads them only on a plan run (`--plan`) or an apply run
  (`--planned`) of an update. Either one set on any other run (a choosing
  run included), either one with another value (empty included), or
  `ORBIT_INSTALL_CONFIGURE_PROFILE` together with `ORBIT_INSTALL_PROFILE`, is
  a usage error (exit 2) naming the variable; nothing is changed.
- Configure chosen in a run that is not a choosing run (the engine started
  by hand) is refused before any question: `phase=host component=host
  state=failed`, `Configure runs through scripts/install.sh, which takes the
  backup first; run it at a terminal and choose Configure. Nothing was
  changed.`
- With the database not running, Configure is refused right after it is
  chosen, before any question, with the update's refusal ("Update
  (v0)" above), inside the choosing run. `install.sh` tells the menu's
  choosing run by `-e ORBIT_INSTALL_DATABASE_DOWN=1`, set only on that run
  and only when its health probe found the database down.

## Vocabulary

Additions to a field's vocabulary are allowed within v0 and must update
this document in the same pull request (enforced by
`scripts/engine-events.test.mjs`). Renaming or removing a value is a
breaking change requiring a version bump and coordination with consumers.

### phase

```
bootstrap
host
identity
backup
assets
configuration
oidc
compose
preparation
database
application
optional
complete
rollback
```

### component

```
installer
host
image
backup
assets
configuration
oidc
compose
database
application
clamav
tika
ollama
```

### state

```
waiting
starting
running
healthy
skipped
completed
blocked
failed
```

Terminal outcomes: `failed` and `blocked` are refusals or failures;
`completed` on the `complete` phase is success. `skipped` records an
explicitly bypassed step.

### reason

```
initial
target
channel
digest
source-revision
semantic-version
revision
configuration
configuration-required
discovery
compose-config
database-image
service-start
status-verified
installed
host-tools
image-identity
assets-verified
configuration-migration
provider-discovery
compose-validation
service-preparation
database-health
application-health
optional-status
deployment-ready
docker-host
image-registry
configuration-failure
provider-unavailable
database-auth-migration
application-startup
health-timeout
optional-unavailable
failure
rollback
repair-unavailable
update-path
update-readiness
folder-moved
backup-point
backup-verified
backup-failure
backup-unverified
backup-space
hard-links
unknown
```

### action

```
begin
validate
pull
inspect
fetch
configure
verify
check
start
wait
health
skip
status
complete
retry
rollback
repair
continue
display
abort
```

`abort` marks a failure that no retry can clear (#1038): the installer
emits it in place of the phase's usual `retry`, and a consumer should stop
the run rather than loop. It first appears on the ADR-0019 refusal of an
image published without bundled deployment assets. `install.sh` also emits
it (#1456) when a failed fresh install's folder could not be put back (an
entry could not be removed, moved aside or put back, or the backup folder
`orbit-install-backups/<stamp>` could not be made when a file needed
moving), when a backup folder could not be made at the start (every name
from `<stamp>` to `<stamp>-9` taken), and when `orbit-install-backups` is a
symlink or a file rather than a folder. A rollback that put the folder
back but left something in Docker ends `retry` instead, with the one
command to run first ("Recovery command (v0)").

`reason=update-path` (#1667) ends an update that would skip too many
releases: `phase=identity component=image state=failed reason=update-path
action=abort`, then one stderr line `Orbit installer: <line>` that names the
release to update to first. It comes before anything is pulled or changed; a
consumer should show that line as written and stop.

`reason=update-readiness` (#1779) ends an update the new release's database
migrations would refuse, or one whose database could not be asked:
`phase=identity component=image state=failed reason=update-readiness
action=retry`. With Orbit's database running, the installer runs the new
image's `orbit update --preflight` as a one-off before anything is changed,
under a 60-second time limit. It checks readiness only and measures nothing
(#1986): its answer is `update-preflight: ready` or the blocked lines.
When it reports that the running version has not finished preparing the data
(for example, documents still being moved under the household key), the
engine's lines follow on stderr as `Orbit installer: <line>`, the first
`update-preflight: blocked <table.column> rows=<n>`; when the check could not
run, the last line is `Orbit installer: Orbit could not check whether the
database is ready for this release; see the lines above.`, after `Orbit
installer: The update readiness check did not finish within 60 s, so it was
stopped.` when it ran out of time. That holds after a ready line too: a
failure or a timeout of this check is always `update-readiness`. Nothing was changed
and the running version keeps running, so the next step is to run the update
again later. A database that is not running is not asked, and the update then
cannot take its backup: it is refused before its plan run with
`reason=backup-failure` ("Update (v0)", #1985).

`phase=backup component=backup` (#1985, #1986, the #1573 design's backup
phase) is the update's own: the measuring and room check
(`backup-space`), then the backup and its check (`backup-point`,
`backup-verified`, `backup-failure`, `backup-unverified`). Its events are
under "Update (v0)" above.

### recovery

```
command
```

Present only on a terminal `failed` event, and only when the line just
before it on stdout is a `recovery-command:` line ("Recovery command (v0)").

### install.sh after the commit (#1455, #1456)

- Starting the containers is the last step of `preparation`:
  `phase=preparation component=compose`, `state=starting`/`completed`,
  `reason=service-start action=start`. A failed start is
  `phase=preparation component=compose state=failed reason=docker-host`,
  with `action=retry` after a complete rollback (a fresh install's, below,
  or an update's, "Update (v0)" above); the `database` phase begins only
  once the containers exist. Docker's own
  words come on stderr as one `Orbit installer: Docker said: ...` line
  before the failure message (control characters removed, at most 2,000
  characters).
- A fresh install that fails after the commit is rolled back before the
  terminal event: `phase=rollback component=installer state=running
  reason=rollback action=rollback`, then `state=completed` when the folder
  and Docker are back as they were. The terminal `failed` event follows and
  keeps the failing step's phase, component and reason; its action is
  `retry` after a complete rollback (there is nothing left to repair).
  Nothing is kept between runs: there is no recovery record, and the next
  install starts from what it finds in the folder. When the rollback could
  not finish (no `completed` rollback event) but put the folder back -- the
  containers could not be stopped, or a volume could not be removed -- the
  action is also `retry`, the one command to run first is printed as the
  `recovery-command:` line and the event carries `recovery=command`. When
  the folder could not be put back the action is `abort`, and no
  `recovery-command:` line is printed.
  Files the install did not write are moved, never deleted, into
  `orbit-install-backups/<stamp>/moved` inside the folder, and stderr says
  where. `.env-orbit` and `.orbit-secrets/` are put back whole from the copy
  taken at the start, so an edit or a file added inside them while the
  install ran is replaced (the closing line says so when the rollback
  finishes). `.orbit-files`, the list of files Orbit installed that the
  launcher's Remove reads, is written with the other files on every install
  and update and is put back or removed with them on rollback (#1496). A
  fresh install's interrupt or other unplanned exit after the commit is
  rolled back the same way, and then ends with one terminal
  `state=failed reason=failure` event for the phase it stopped in.
- An update after the commit: its health gate, its rollback and the
  `update rollback` line are under "Update (v0)" above ("Health gate and
  rollback").
- `compose up -d` runs under a bound of **300 seconds** (then TERM, and KILL
  10 seconds later), in its own process group, so neither a signal to the
  installer's group nor a terminal Ctrl-C reaches it. This holds for a fresh
  install as well as an update. A consumer that stops the installer while
  `compose up` runs, on either, should therefore allow the bound plus a
  margin before it kills the installer outright. On a fresh install the
  rollback follows once `compose up` has ended. An up that reaches the bound ends
  as a failed start (`reason=docker-host`, above), and stderr says it was
  stopped at the bound and names the setting. `ORBIT_INSTALLER_COMPOSE_UP_TIMEOUT_SECONDS`
  (1-900) lowers or raises it; these two figures are install.sh's
  `compose_up_timeout_default` and `compose_up_timeout_ceiling`.
- A failed image pull (`compose pull`, or the release image's
  `docker pull`) carries Docker's words on the same `Docker said:` line.
- A required service's wait that ends on a fresh install (#1456 decision):
  a container that is not running (exited, dead, restarting, missing) is a
  failure -- rolled back as above, `action=retry`; one still running with
  its probe failing is left in place -- no rollback events, the terminal
  `failed` event has `action=repair`, and the folder is a deployment, so
  the next run is an Update.
- An optional component (`clamav`, `tika`, `ollama`) never fails a fresh
  install: its last event is `phase=optional state=waiting
  reason=optional-status action=continue`, the run still ends with
  `phase=complete ... deployment-ready`, and the completion screen names
  each such service. A failed confirmed model download ends the same way
  for any install (`component=ollama ... action=continue`). When a model
  download is requested, it runs after the completion screen, and
  `phase=complete` comes only after the download has ended (done or
  failed), so `complete` is always the run's last event. An update keeps
  failing on an optional service with `optional-unavailable` and `repair`.
- The private scanner off by choice (#1170: `DOCUMENT_SCAN_MODE=disabled`,
  the engine's outcome `scanner=off`): `clamav` is not pulled or waited on,
  on an install or an update, and its events are
  `phase=preparation component=clamav state=skipped
  reason=service-preparation action=skip` and `phase=optional
  component=clamav state=skipped reason=optional-status action=skip`. A
  still-running `orbit-clamav` is then stopped and removed after the
  containers are started (`compose rm -s -f`, bounded); that step emits no
  event of its own, and a failure of it does not fail the run (the
  completion screen names the command to run by hand).
- The rollback is disarmed once the database and the application are
  ready. An interrupt after that ends the optional waits: each component
  not yet ready ends `waiting reason=optional-status action=continue`, and
  the run ends with the normal `phase=complete ... state=completed` and
  exit status 0. A required service that keeps restarting during its wait
  counts as stopped (rolled back, `retry`).

## Consumer guidance

- Parse `key=value` tokens; ignore unknown keys; treat unknown enum values
  as renderable-but-unstyled.
- Key success and failure handling off events plus the process exit code,
  never off human-readable prose (which is unstable by design).
- The stream is pinned by the operational guarantee catalogue
  (`docs/installer-guarantees.md`) and exercised by the Phase 1 acceptance
  harness.

## Recovery command (v0)

When `install.sh` has a command for the person to run -- after a fresh
install's rollback could not stop the containers, or could not remove a
volume it created, or after an update's rollback could not finish -- it says so in a fixed shape a launcher can show in a
copy box, without matching prose:

```
recovery-command: <command>
phase=<phase> component=<component> state=failed reason=<reason> action=<retry|abort|repair> elapsed=<seconds>s recovery=command
```

1. **One stdout line, plain mode only, fixed prefix.** Immediately before
   the terminal `failed` event it prints exactly one line, the first above.
   `recovery-command: ` (the prefix and one space) is fixed; the rest of the
   line is the command, verbatim, as the person is to run it. Every word of
   the command is shell-quoted with `printf %q`, so a folder or project name
   can never be shell syntax, and the line can never contain a newline or a
   control character. It is the only plain-mode stdout line that carries a
   path, and it never carries a secret (today: the folder, the Compose
   project name, the fixed env-file name `.env-orbit`, volume names). Show
   it verbatim and do not parse it. It is printed at most once per run, and
   not in TTY mode, where the stderr lines serve. The commands today:
   - the containers could not be stopped: the folder is put back and what
     the engine wrote is kept in the dated backup folder's `engine/`, so
     the command runs from there:
     `cd <folder>/orbit-install-backups/<stamp>/engine && docker compose --project-name <p> --env-file .env-orbit down --remove-orphans && docker volume rm -- <volume>...`,
     where the `&& docker volume rm -- ...` part names exactly the volumes
     this attempt created (never `down --volumes`, which would also take a
     volume that predates it) and is left out when it created none;
   - a volume could not be removed after the containers were stopped:
     `docker volume rm -- <volume>...`, this attempt's volumes by exact name;
   - an update's rollback could not finish (#1987), run from the folder:
     `bash scripts/restore.sh --recover` when the restore of the backup was
     interrupted (`ORBIT_BACKUP_DIR=<dir> bash scripts/restore.sh --recover`
     when the backup folder is not `<folder>/backups`): the marker is there,
     or a journal that is not shown to be another install's (#2014,
     "Finishing an interrupted rollback"); with only another install's
     journal the backup could not be restored, and the command below applies;
     `docker pull <from-image>` when the previous image
     is no longer on the machine and its reference is a digest reference;
     otherwise `bash scripts/repair.sh --check`, a restore that never ran
     included (#1988 ruling S: a restore run by hand would only be run a
     second time by the update);
   - an earlier update's rollback is unfinished and this run cannot finish
     it unasked (#1988 ruling S): `ORBIT_FINISH_ROLLBACK=yes ./update.sh`,
     or `./update.sh` on a `--plan` run where no restore is needed;
2. **A trailing field on the terminal event.** The terminal `failed` event
   that follows carries ` recovery=command` (vocabulary under `### recovery`).
   It is present only when a `recovery-command:` line was printed just
   before it, so a consumer that sees the field looks one stdout line back;
   one that sees neither has no command to show. It appears only with
   `action=retry`: once the command has run the folder is fresh and no
   volume of this attempt is left, so installing again can work; and
   with `repair`, on an update whose rollback could not finish.
3. **stderr is for people.** The stderr lines carry the same command alone
   on its own line, after a line ending "Run this in a terminal, then
   install again:" (after a fresh install's rollback) or "run this in a
   terminal, from this folder:" (after an update's rollback that could not
   finish). They are unstable prose by contract; consumers must
   not match on them.

## Machine prompts (v0)

The guided configuration flow (`scripts/configure.sh --init` and
`--set-oidc-secret`) normally prompts on the controlling terminal, exactly as
today (`docs/engine-events.md`'s non-interactive contract above, and the
Phase 1 acceptance harness, are unaffected). Setting
`ORBIT_CONFIGURE_PROMPTS=machine` in `configure.sh`'s environment switches
the *same* guided flow to a machine-readable protocol instead: prompt lines
on stdout, one answer line read from stdin per prompt. `install.sh` never
sets this variable, so its contract with the Phase 1 acceptance harness is
byte-identical whether or not this section exists; a consumer that wants
machine-driven configuration runs `scripts/configure.sh` directly with
`ORBIT_CONFIGURE_PROMPTS=machine` rather than through `install.sh`.

This is a second, independent line grammar layered under the `configuration`
phase; it does not use `installer_ui_emit` and does not appear unless machine
prompt mode is active.

### Line grammar

One line per exchange, `key=value` tokens only, in the order below:

```
prompt field=<FIELD> kind=<KIND> required=true attempt=<n>
prompt-reject field=<FIELD> reason=<REASON>
prompt-accept field=<FIELD>
prompt-abort field=<FIELD>
```

- `prompt` is written first; the engine then blocks reading exactly one
  answer line from stdin.
- If the answer validates, the engine writes `prompt-accept` and moves to
  the next field (or finishes).
- If the answer fails validation, the engine writes `prompt-reject` with a
  `reason` naming the failure class, then writes another `prompt` line for
  the same field with `attempt` incremented by one.
- `attempt` starts at `1` and is bounded at `3`: after a third rejected
  answer for the same field the engine writes `prompt-abort` instead of a
  fourth `prompt`, then fails through the existing refusal path (a
  descriptive message on stderr and a non-zero exit) — the same outcome as
  today's TTY prompt being cancelled.
- `required` is always the literal `true` in v0; there is no optional
  machine prompt yet.
- End-of-input (stdin closed with no answer line available) is treated the
  same as `prompt-abort`: the engine fails through the same refusal path
  without a fourth `prompt`.

### field

```
APP_URL
OIDC_ISSUER
OIDC_CALLBACK_URL
OIDC_CLIENT_ID
OIDC_CLIENT_SECRET
```

`OIDC_CALLBACK_URL` is derived from an accepted `APP_URL`
(`<APP_URL>/api/auth/callback`) and is never itself prompted for; it is
listed here because it shares `APP_URL` and `OIDC_ISSUER`'s `kind`.

### kind

```
url
text
secret
```

`APP_URL`, `OIDC_ISSUER` and `OIDC_CALLBACK_URL` are `kind=url`;
`OIDC_CLIENT_ID` is `kind=text`; `OIDC_CLIENT_SECRET` (collected only via
`--set-oidc-secret`) is `kind=secret`.

### reason-class

```
empty
invalid-characters
not-https
not-absolute-url
forbidden-host
too-large
```

These are exactly the refusal classes the existing validators in
`scripts/configure.sh` distinguish for the guided fields:

- `empty` — the answer line was blank.
- `invalid-characters` — the answer contains a control character, leading
  or trailing whitespace, or (for `OIDC_CLIENT_ID`) any whitespace/control
  character at all.
- `not-https` — a URL-kind answer does not start with `https://`.
- `not-absolute-url` — a URL-kind answer starts with `https://` but is not
  a bare origin/issuer authority: it carries embedded credentials, a query
  or fragment, an unexpected path (`APP_URL` only — `OIDC_ISSUER` permits a
  path), an empty host, or a host that does not parse as a valid hostname
  or port.
- `forbidden-host` — the URL's host is a loopback address or the
  documented `example.com` placeholder.
- `too-large` — the `OIDC_CLIENT_SECRET` answer exceeds the existing
  65,536-byte maximum.

### Security

An `OIDC_CLIENT_SECRET` answer is read from stdin exactly like any other
answer, but its value is never echoed, never logged and never appears in
any `prompt`, `prompt-reject`, `prompt-accept` or `prompt-abort` line —
only the fixed field name `OIDC_CLIENT_SECRET` does. No prompt line, for
any field, ever carries a configuration value: only the fixed `field`,
`kind`, `reason` and `attempt` vocabulary above. Machine mode never
manipulates terminal echo state; it is designed for a piped, programmatic
caller (see `scripts/engine-prompt-renderer.fixture.mjs`), not direct
interactive keyboard entry.

### Validation

Every answer is accepted or rejected by exactly the same validator
functions the TTY prompts call today (`normalize_public_origin`,
`validate_oidc_issuer`, `is_valid_client_id`, and the OIDC client secret's
existing non-empty/size checks). The `reason` classification is a
diagnostic-only second pass over a rejected answer using the same
underlying primitives (`contains_forbidden_characters`, `is_forbidden_host`);
it never itself decides acceptance.

Additions to `field`, `kind` or `reason-class` are allowed within v0 and must
update this document in the same pull request (enforced by
`scripts/engine-prompts.test.mjs`, mirroring
`scripts/engine-events.test.mjs` above). Renaming or removing a value is a
breaking change requiring a version bump and coordination with consumers.

## Configuration readiness report (v0)

`scripts/configure.sh --check` (and `--check-rollback`, identical in every
respect but the file it checks) emits a fixed-vocabulary readiness summary on
stdout: one line per required field or optional group, from `evaluateReadiness`
(`src/lib/config-contract.ts`), run in the engine as `orbit check` (and
`orbit check --rollback`). This is orbit-launcher's own machine interface
onto configuration state — separate from the `phase=...` event stream and
from the "Machine prompts (v0)" prompt grammar above, sharing neither their
line shape nor `installer_ui_emit`. orbit-launcher's `RunConfigCheck`
(`internal/deploy/configure.go`) parses it to decide what a deployment still
needs before it can be brought up, and what it can fix itself through the
guided machine prompts above.

### Line grammar

```
ready <FIELD>
missing <FIELD>
optional <FIELD>
app-managed <FIELD>
not in use <FIELD>
```

- One line per readiness item, in the fixed order below.
- A consumer parses exactly the first two whitespace-separated tokens per
  line; orbit-launcher's own parser discards any line that does not split
  into exactly two fields, and treats a run that produces no `ready`,
  `missing`, `optional` or `app-managed` line at all as a structural failure
  rather than "everything is ready". `not in use <FIELD>` is four tokens, so
  that same parser discards it today rather than misreading it — the safe
  outcome, since a "not in use" field must never appear in `Missing` or
  `Unfixable` either.
- `app-managed <FIELD>` means the field's credential is administration-
  screen configuration stored encrypted in the database, not .env-orbit
  (ADR-0017): it is reported unconditionally, regardless of any environment
  content, is never counted toward `Missing`/`Unfixable`, and never turns
  the exit status non-zero.
- `not in use <FIELD>` (ADR-0023 §1) means the field belongs to a sign-in
  method that is currently switched off (`ORBIT_AUTH_OIDC=false`, the
  default): a value left in .env-orbit is neither validated nor required
  while the method is off, so operators can disable a provider without
  deleting its configuration. It is never counted toward `Missing`/
  `Unfixable` and never turns the exit status non-zero.
- `<FIELD>` is always a fixed name, never a configured value: `--check` never
  discloses secrets, URLs or other configured content, by field name alone.
- `warning ORBIT_MEMORY_LIMIT ...` is a sentence for the operator, printed
  only when the limit is below 1g (it still starts, but a maximum-size
  import can be stopped part-way). It is more than two tokens, so the parser
  above discards it; it never turns the exit status non-zero. The install
  and update engine says every `warning ` line in the installer window once
  the readiness gate passes.
- `warning ORBIT_TRUSTED_PROXIES ...` is a sentence of the same kind, printed
  only when the value is present but is not a list Orbit can read: at most 32
  IP addresses or ranges separated by commas, no range wider than `/16` (IPv4)
  or `/64` (IPv6), and no host names. Orbit still starts, and trusts no proxy.
  The line never holds the value.
- Exit status is non-zero whenever any line reports `missing`, zero
  otherwise.

### field

Required fields — reported as `ready` or `missing`, and additionally, for the
four OIDC fields below, as `not in use` whenever `ORBIT_AUTH_OIDC` is not
`true`:

```
APP_URL
ORBIT_IMAGE
OIDC_ISSUER
OIDC_CLIENT_ID
OIDC_CLIENT_SECRET
OIDC_CALLBACK_URL
```

Optional groups — `ready` when fully and correctly configured, `missing` when
partially configured (present but not usable), `optional` when entirely
absent:

```
processing
ai
mail
push
```

App-managed groups — always reported as `app-managed <FIELD>`, never `ready`,
`missing` or `optional`, regardless of environment content:

```
imap
```

Shape-checked fields — reported only as `missing <FIELD>`, and only when the
value is present but invalid; nothing is printed when it is absent or valid:

```
session-ttl
memory-limit
```

`session-ttl` is `SESSION_TTL_SECONDS` set to anything other than a whole
number of seconds from 900 to 2592000 (15 minutes to 30 days).
`memory-limit` is `ORBIT_MEMORY_LIMIT` set to anything outside Compose's size
grammar: a number (decimals allowed), one optional space, then an optional unit
`b`, or `k`, `m`, `g`, `t` or `p` optionally followed by `b` or `ib`, any case,
all 1024-based (such as `2g`, `3.5g`, `1.5GiB` or `2048m`); empty counts as
absent.

### Consumer guidance

- orbit-launcher's `ConfigCheck.Missing` collects every field reported
  `missing`. `NeedsSecret` is true iff `OIDC_CLIENT_SECRET` is in `Missing`.
  `Unfixable` lists every `Missing` field that is neither a guided
  machine-prompt field (see "field" under "Machine prompts (v0)" above) nor
  `OIDC_CLIENT_SECRET` nor `ORBIT_IMAGE` — `install.sh` persists `ORBIT_IMAGE`
  itself, from the image it resolves, before this readiness gate ever runs.
- An `app-managed` field is never `missing` and never appears in
  `ConfigCheck.Missing`: there is nothing for the environment or the guided
  machine prompts to fix, because the credential lives in the database and is
  set from the administration screen after Orbit is up.
- The readiness report never reveals which value is wrong for a `missing`
  field, only that it is missing; the guided machine prompts above are the
  only path for a consumer to learn more.

### Changing this vocabulary

Adding a field is allowed within v0 and must update this document in the same
pull request, enforced both ways (implemented vocabulary against documented,
and back) by `scripts/configure-check-contract.test.mjs`, mirroring
`scripts/engine-events.test.mjs` above. Renaming or removing a field, or
changing whether it can report `optional`, is a breaking change requiring a
version bump and coordination with orbit-launcher.

## Machine prompts: backup/restore/recovery (v0)

The backup/restore/recovery-bundle family
(`orbit backup`/`orbit restore`/`orbit export-recovery-bundle`/
`orbit import-recovery-bundle`, `src/cli/orbit.ts`, issue #296 slice 4) has
its own interactive passphrase and confirmation prompts, ported from
`export-recovery-bundle.sh`/`import-recovery-bundle.sh`/`restore.sh`'s own
`read -s`/`read -p` prompts. This is the vocabulary extension the #296
slice plan (`docs/adr-notes/296-backup-port-plan.md`) calls "extending that
vocabulary is this slice's job" — a second, independent instance of the
"Machine prompts (v0)" section above's exact line grammar, scoped to this
CLI family rather than `configure.sh`'s guided fields (which remain exactly
as documented above, unaffected).

Setting `ORBIT_RECOVERY_PROMPTS=machine` in the CLI's own environment
switches these commands' passphrase/confirmation prompts to the same
machine-readable line grammar `ORBIT_CONFIGURE_PROMPTS=machine` uses for
`configure.sh`: prompt lines on stdout, one answer line read from stdin per
prompt, bounded at three attempts, `prompt-abort` (or end-of-input) routing
into the same refusal path a cancelled interactive prompt takes. Without
this variable set, these commands prompt on the real controlling terminal
instead (masked input for `kind=secret` fields, matching `read -s`) and
refuse if stdin is not a terminal — this variable and its TTY-mode
default do not change anything about `configure.sh`'s own
`ORBIT_CONFIGURE_PROMPTS=machine` contract above, and vice versa.

### Line grammar

Identical grammar to the "Machine prompts (v0)" section above:

```
prompt field=<FIELD> kind=<KIND> required=true attempt=<n>
prompt-reject field=<FIELD> reason=<REASON>
prompt-accept field=<FIELD>
prompt-abort field=<FIELD>
```

The same `attempt` bounds (starts at `1`, bounded at `3`, `prompt-abort` on
the third rejection or end-of-input) and `required=true`-only-in-v0 rule
apply, implemented by `src/lib/recovery-prompts.ts`'s
`collectMachinePromptField`.

### recovery field

```
RECOVERY_PASSPHRASE
RECOVERY_PASSPHRASE_CONFIRM
IMPORT_CONFIRMATION
RESTORE_CONFIRMATION
```

`RECOVERY_PASSPHRASE_CONFIRM` is only collected by
`orbit export-recovery-bundle` (matching `export-recovery-bundle.sh`'s own
read-then-confirm entry); `orbit import-recovery-bundle`'s own passphrase
entry has no confirmation step (matching `import-recovery-bundle.sh`, which
reads the recovery passphrase once). `IMPORT_CONFIRMATION` is
`orbit import-recovery-bundle`'s literal `IMPORT RECOVERY` phrase
(`import-recovery-bundle.sh` guarantee #17). `RESTORE_CONFIRMATION` is
`orbit restore`'s literal `RESTORE` phrase (`restore.sh` guarantee #46) —
also collected a second time, independently, inside
`orbit import-recovery-bundle` itself, because `import-recovery-bundle.sh`
invokes its own inner `restore.sh` without `--yes`/
`ORBIT_NONINTERACTIVE_RESTORE`, so the inner script's confirmation prompt
genuinely fires again (see Flags, `docs/adr-notes/296-backup-port-plan.md`,
Slice 4).

### recovery kind

```
secret
text
```

`RECOVERY_PASSPHRASE` and `RECOVERY_PASSPHRASE_CONFIRM` are `kind=secret`;
`IMPORT_CONFIRMATION` and `RESTORE_CONFIRMATION` are `kind=text` (a typed
literal phrase, not itself sensitive, but still never echoed back in any
protocol line — see Security below).

### recovery reason-class

```
empty
too-short
mismatch
no-match
```

- `empty` — the answer line was blank (any field).
- `too-short` — `RECOVERY_PASSPHRASE` was under the existing 12-character
  minimum (`recovery-bundle.ts`'s `MIN_RECOVERY_PASSPHRASE_LENGTH`,
  matching `export-recovery-bundle.sh`/`recovery-crypto.mjs`'s own
  defense-in-depth check).
- `mismatch` — `RECOVERY_PASSPHRASE_CONFIRM` did not exactly equal the
  already-accepted `RECOVERY_PASSPHRASE`.
- `no-match` — `IMPORT_CONFIRMATION`/`RESTORE_CONFIRMATION` was not exactly
  the required literal phrase.

### Security

Identical contract to the "Machine prompts (v0)" section above: no prompt
line, for any field, ever carries the prompted value itself — only the
fixed field/kind/reason vocabulary. `RECOVERY_PASSPHRASE`/
`RECOVERY_PASSPHRASE_CONFIRM` are never echoed, logged, or passed to any
subprocess's argument list or environment; `src/lib/recovery-prompts.test.ts`
and `src/cli/orbit.test.ts` both assert a supplied passphrase never appears
in any protocol line or in the CLI's own stdout/stderr.

### Validation

Every answer is accepted or rejected by the same validators
`src/lib/backup-restore-cli.ts`'s orchestration itself enforces a second
time as defense-in-depth (`requireValidPassphrase`,
`requireMatchingPassphrase`, and the literal-phrase equality checks) — the
`reason` classification is a diagnostic-only second pass, exactly as the
"Machine prompts (v0)" section above already establishes for
`configure.sh`'s own fields.

Additions to this section's `recovery field`, `recovery kind` or
`recovery reason-class` are allowed within v0 and must update this document
in the same pull request. Renaming or removing a value is a breaking change
requiring a version bump and coordination with consumers.

## Maintenance result line (v0)

`orbit start-maintenance` and `orbit end-maintenance` (run by
`scripts/start-maintenance.sh` and `scripts/end-maintenance.sh`) each print
one machine-readable line on standard output, last. Read it; do not read the
prose lines before it.

```
maintenance action=start result=started|already-active|failed [reason=<reason>] until=<RFC3339>|none
maintenance action=end   result=ended|not-active|failed   [reason=<reason>] cancelled=<n>
```

- `until` is the end time of the window this command opened, in UTC. It is
  `none` when no end was given and for every result but `started`.
- `cancelled` is how many due scheduled windows `end` cancelled.
- `reason` appears only with `result=failed`: `database-unavailable`,
  `notice-invalid` (empty or over 500 characters, more than 8 lines, or a control character), `until-invalid` (not an RFC
  3339 time with an offset or `Z`, or a date that does not exist such as 02-30) or `until-in-past`. Argument checks run
  before the database is used.

Exit codes: `0` for every result except `failed` (running it again is safe),
`1` for `failed`, `2` for a usage error (unknown or incomplete option; no line
is printed), `5` from the scripts when docker, `.env-orbit` or the Compose
project is missing (no line), `130` when interrupted. New reasons may be added
within v0; renaming or removing one needs a version bump.

## In-container engine invocation (v0)

Engine-delivery architecture (owner decision, 2026-08-13, recorded across
comments on issue #295): host bash scripts remain the only thing that ever
runs `docker` commands — a handful of explicit invocations, at operator
request, never continuous or backgrounded. The TypeScript engine (this
repository's `src/cli/orbit.ts`) ships INSIDE the app image, bundled to a
single dependency-free file at `/opt/orbit/cli/orbit.js`
(`scripts/bundle-orbit-cli.mjs`, wired into the Dockerfile's `cli-builder`
stage), and is invoked by host scripts as a disposable one-off container, in
one of two shapes (below) — the same idea `scripts/repair.sh` already uses to
call `scripts/recovery-crypto.mjs` (see that script's "Passphrase — the
checkpoint" section), generalized to the engine CLI. The engine container is
never handed the Docker socket, never starts/stops/inspects other containers,
and no host in this architecture is ever required to have Node installed
outside the image.

### Invocation contract

Two shapes, chosen by what the command needs from the host.

**File-only commands (`check`, `configure`): a plain `docker run --rm`.**
These need only the deployment directory, so the one-off does not go through
Compose. Compose's `--env-file` requires `.env-orbit` to exist before the
container can start, which is the file `configure` creates; a plain `docker
run` has no such precondition. `scripts/configure.sh` runs (#1210):

```
docker run --rm --network none [-i [-t]] \
  -e ORBIT_HOST_UID=<uid> -e ORBIT_HOST_GID=<gid> -e ORBIT_IMAGE \
  -e ORBIT_CONFIGURE_TRUST_ORBIT_IMAGE -e ORBIT_CONFIGURE_PROMPTS \
  -e ORBIT_CONFIGURE_APP_URL -e ORBIT_CONFIGURE_OIDC_ISSUER \
  -e ORBIT_CONFIGURE_OIDC_CLIENT_ID -e ORBIT_CONFIGURE_AUTH_MODE \
  -v "<host-deployment-dir>:/orbit-deploy:<ro|rw>" \
  --entrypoint node "$engine_image" /opt/orbit/cli/orbit.js \
  <check [--rollback] | configure ...> --dir /orbit-deploy
```

- `--rm --network none` — a throwaway container with no network: the work is
  file work only.
- `-e NAME` with no value — Docker reads the value from the script's own
  environment and passes it only when set, so no configured value or secret is
  ever on a command line. The OIDC client secret arrives only on standard
  input.
- `-i` for a flow that reads standard input (a piped OIDC secret, machine
  prompts); `-t` as well only when `--init` or `--set-oidc-secret` will
  prompt a person on a terminal (no `ORBIT_CONFIGURE_*` answers and not
  `ORBIT_CONFIGURE_PROMPTS=machine`). The engine prompts on that terminal
  itself. `--check` never gets `-t`, so its output stays plain lines. Without
  `-t` the engine's stdio is the caller's, and the "Machine prompts (v0)"
  grammar above flows over it unchanged.
- `--entrypoint node` — bypasses `container-entrypoint.sh` (the secret
  bootstrap/privilege-drop entrypoint the normal `orbit-app` service uses)
  entirely; the process runs as the image's own declared `USER` (`root`).
- The deployment directory is bind-mounted at the fixed in-container path
  `/orbit-deploy`: `:ro` for `check`, `:rw` for `configure`, which writes
  `.env-orbit`, `.orbit-secrets/` and the VAPID keys. For `--preflight` and
  `--migrate` the mount is the directory of the `--file`, `:ro` and `:rw`
  respectively, because the rollback copy and the deploy lock sit beside it.
  `configure` is pure file work, never Docker (see "Fail-closed guard"
  below).
- The image is resolved by the script before the first engine call, and the
  script never writes configuration itself: `ORBIT_IMAGE` from the
  environment, else the last `ORBIT_IMAGE=` line in `.env-orbit` (read as
  text, never sourced; `--check-rollback` also looks in the rollback copy),
  else it refuses with `No Orbit image to run configuration with. Set
  ORBIT_IMAGE to an immutable registry digest (or the local tag
  scripts/build-container.sh builds), or install with get-orbit.sh, which
  records it in .env-orbit.` The reference must be a digest or the
  installer-generated local tag. A digest that is not present locally is
  pulled; a local tag that is not present is refused, because there is
  nothing to pull.
- Ownership of what the engine writes: the one-off runs as the image's
  `root`, so on rootful Docker the files it created would be root-owned and
  `install.sh` would refuse them. The script passes `ORBIT_HOST_UID` and
  `ORBIT_HOST_GID` (the operator's own ids on rootful Docker; `0:0` on
  rootless Docker, which it detects from `docker info --format
  '{{.SecurityOptions}}'` containing `rootless`, because there container root
  already is the operator), and the engine hands every file and directory it
  creates under `--dir` to that pair (`src/lib/host-ownership.ts`, called by
  every writer). It never uses `--user`: under rootless Docker a numeric
  `--user` maps to a subordinate id the operator cannot access. If it cannot
  hand a file over it refuses rather than leave one behind (#1258).

**`install`/`update`: the install engine one-off.** `scripts/install.sh`
runs the engine from the image it has just pulled and verified, as a plain
`docker run` with the deployment directory mounted (#1212): once for an
install, a repair or a run whose action is chosen at the engine's menu and
is not an update, twice for `--update`, the plan run (`--plan`) then the
apply run (`--planned`, "Update (v0)" above), and three times for an
update the menu or auto-detect chooses: the choosing run (`--choose`), then
those two:

```
docker run --rm --init [-i [-t]] [-e ORBIT_INSTALL_INTERACTIVE=1] \
  [-e ORBIT_INSTALLER_PLAIN=1] [-e COMPOSE_PROJECT_NAME] \
  [-v "<launcher-tree>:/orbit-launcher-config-tree:rw" \
   -e ORBIT_LAUNCHER_CONFIG_TREE=/orbit-launcher-config-tree
   | -e ORBIT_LAUNCHER_CONFIG_TREE_UNAVAILABLE=<reason>] \
  -e ORBIT_HOST_UID=<uid> -e ORBIT_HOST_GID=<gid> -e ORBIT_HOST_DEPLOY_DIR=<host-deployment-dir> \
  -e ORBIT_IMAGE=<verified digest reference> -e ORBIT_CHANNEL=<channel> \
  -e ORBIT_INSTALLER_ELAPSED=<seconds> -e ORBIT_INSTALL_HOST_FACTS \
  -e ORBIT_INSTALL_PROFILE -e ORBIT_INSTALL_SCANNER -e ORBIT_INSTALL_FOLDER_MOVED \
  -e ORBIT_INSTALL_BACKUP_DIR=<host backups folder> \
  -e ORBIT_INSTALL_BACKUP_NEEDS=<bytes> -e ORBIT_INSTALL_BACKUP_FREE=<bytes> \
  -e ORBIT_INSTALL_BACKUP_ROLLBACK_NEEDS=<bytes> \
  [-e ORBIT_INSTALL_DATABASE_DOWN=1] [-e ORBIT_INSTALL_FORWARD=1] \
  [-e ORBIT_INSTALL_CONFIGURE_PROFILE] [-e ORBIT_INSTALL_CONFIGURE_SCANNER] \
  [-e ORBIT_INSTALL_RESUME_BACKUP_TAKEN=<seconds>] \
  [-e ORBIT_INSTALL_RESUME_BACKUP_ZONE=<+hhmm>] \
  -e ORBIT_CONFIGURE_PROMPTS -e ORBIT_CONFIGURE_APP_URL \
  -e ORBIT_CONFIGURE_OIDC_ISSUER -e ORBIT_CONFIGURE_OIDC_CLIENT_ID \
  -e ORBIT_CONFIGURE_AUTH_MODE \
  -v "<host-deployment-dir>:/orbit-deploy:rw" \
  -v "<private-temp-dir>:/orbit-install-result:rw" \
  --entrypoint node "$resolved_reference" /opt/orbit/cli/orbit.js \
  install --action <install|update|auto> [--plan|--planned|--choose] --dir /orbit-deploy \
  --outcome /orbit-install-result/outcome
```

- `--choose` (with `--action auto` only; with `--plan`, `--planned` or a
  named action it is a usage error) is the menu's choosing run (#2001,
  "Update (v0)" above). An update chosen ends before the review, and
  its outcome is `status=ok choice=1 action=update recreate=0|1`, with
  `configure=1`, `profile` and `scanner` for a Configure only: no `plan`
  key, no plan facts, nothing staged. An install chosen carries on in the
  same run. `-e ORBIT_INSTALL_DATABASE_DOWN=1` is set on this run only.
- `--plan` (with `--action update` only) is the update's plan run ("Update
  (v0)", "Plan" above): it stages nothing, and its outcome is `status=ok
  plan=1` with `action`, `configure=1` for a Configure plan only ("Configure
  (v0)" above), `profile`, `scanner`, `from-version`,
  `from-digest`, `from-profile` and `from-scanner` (the deployment's
  profile and scanner as the plan found them, before any Configure
  answer), `to-version`, `to-digest`, `folder`, `backup-dir`
  (both percent-encoded), `database-volume`, `recreate` and
  `missing-config` (the names of required settings the folder lacks,
  space-separated, empty when none; never a value). Its stdin is a
  terminal or closed, never the machine-prompt pipe, so the launcher's
  answers are left for the apply run, which is run without a terminal or
  pipe unless `missing-config` is non-empty (see "Update (v0)").
- `-e ORBIT_INSTALL_RESUME_BACKUP_TAKEN` is set on a resumed update's plan
  run only: the backup file's modification time in seconds since the epoch,
  or `0` when it cannot be read. `-e ORBIT_INSTALL_RESUME_BACKUP_ZONE`
  (#1990) goes with it, except beside a `0`: the host's offset from UTC at
  that time, as `+0530` or `-0500`, since the container has a zone of its own.
- `-e ORBIT_INSTALL_FORWARD=1` (#2028) is set by `install.sh` on the plan
  and apply runs of its forward run, set by `ORBIT_UPDATE_FORWARD=yes` or
  `forward` typed at its question: an install of the release fresh over an
  unfinished update with no way back. The plan run passes over every
  staging entry and, when `.orbit-secrets` is missing, reads the one staged
  `.orbit-secrets.orbit-rollback.<digits>` copy in its place; the apply run
  passes over the "do not start" guard's exact name. Neither asks a
  question.
- `--planned` (with `--action update` only) is the apply run after a plan
  that passed: the review screen is not shown again. It needs what the plan
  saw, `-e ORBIT_INSTALL_PLANNED_FROM_VERSION`, `_FROM_DIGEST`, `_TO_DIGEST`,
  `_FOLDER` (percent-encoded, as the plan wrote it), `_FROM_PROFILE` and
  `_FROM_SCANNER`, and refuses before anything is staged, `phase=host`,
  naming each value that changed, when the deployment no longer matches
  them (another update ran in between, or `configure.sh` changed the
  profile or scanner during the backup, say): for example `The deployment
  changed after this update was planned (from-scanner was on, is now off);
  nothing was changed. Run the update again to plan it afresh.`
  `ORBIT_INSTALL_BACKUP_DIR` is the absolute host path the review screen
  and the plan show. On an update, the plan run and the apply run are both
  handed the backup's room figures, as the plan line gives them (and, for
  a Configure, both are handed its two answers, "Configure (v0)" above):
  `ORBIT_INSTALL_BACKUP_NEEDS` (`needs`), `ORBIT_INSTALL_BACKUP_FREE`
  (`free`) and `ORBIT_INSTALL_BACKUP_ROLLBACK_NEEDS` (`rollback-needs`).
  The three travel together: all three or none (empty is none), each a
  plain decimal byte count of at most 18 digits; any other mix is refused
  before anything is read. The review screen's rollback line uses the
  handed `rollback-needs`; the engine never works it out from `needs`.

- Unlike `configure`, the default network: OIDC discovery runs in here,
  over the network the application itself will use.
- `--init` makes the engine an ordinary child of a minimal init, so a
  signal reaches it as a signal; the engine rolls its transaction back on
  SIGINT/SIGTERM before exiting.
- `ORBIT_INSTALL_HOST_FACTS` is JSON: every Docker output the engine's
  volume-safety check needs, gathered by the shell with the argv
  `src/lib/database-volume-safety.ts` documents and base64-encoded byte for
  byte, `null` for a call that failed (`src/lib/host-facts.ts`). Anything
  malformed fails closed.
- A terminal is passed through (`-i -t`, `ORBIT_INSTALL_INTERACTIVE=1`)
  when install.sh has one; under `ORBIT_CONFIGURE_PROMPTS=machine` stdin is
  passed without `-t`; otherwise stdin is closed, so a piped `curl | bash`
  never feeds the rest of the script to the engine.
- The engine prints its own events (assets, configuration, oidc) as plain
  lines and asks its own questions; the shell renders the phases before and
  after it. The outcome file is owner-only `key=value` lines: `status=ok`
  with `fresh`, `profile`, `scanner`, `model-pull`, `database-volume`,
  `recreate` (0 or 1) and, only when a profile change dropped an optional
  service, `drop-services` (space-separated service names, #1542);
  `status=failed` with `phase`, `component`, `reason`, `action` and
  `message`; `status=stopped` with `message`; or `status=repair`. Exit
  status 0, 1, 130 (cancelled), 2 (an answer refused) or 3 (Repair). The
  terminal `failed` event is the shell's to emit. An engine that leaves no
  usable outcome is reported with `docker run`'s exit status and
  `reason=failure`.
- `orbit install` refuses to run outside the image
  (`ORBIT_ENGINE_CONTEXT=container`).

**Commands that need the deployment itself (`backup`, `restore`,
`export-recovery-bundle`, `import-recovery-bundle`): the compose-attached
one-off.** They read and write the database, the document volume and the
mounted secrets, so they run on the `orbit-app` service, inside the
deployment (#1211). `scripts/backup.sh`, `restore.sh`,
`export-recovery-bundle.sh` and `import-recovery-bundle.sh` run:

```
docker compose --env-file "$environment_file" \
  run --rm --no-deps -i <-t|-T> \
  -e ORBIT_HOST_UID=<uid> -e ORBIT_HOST_GID=<gid> -e ORBIT_HOST_DEPLOY_DIR=<host-deployment-dir> \
  [-e <switch>=<value> ...] \
  -v "<host-deployment-dir>:/orbit-deploy:rw" \
  [-v "<backup-dir>:/orbit-backups:rw" -e ORBIT_HOST_BACKUP_DIR=<backup-dir>] \
  [-v "<bundle>:/orbit-input/bundle.tar:ro" -e ORBIT_HOST_INPUT_FILE=<bundle>] \
  --entrypoint node orbit-app /opt/orbit/cli/orbit.js <command> ... \
  --dir /orbit-deploy [--backup-dir /orbit-backups]
```

- `--rm --no-deps` — a throwaway container on the `orbit-app` service; no
  other service is started. The one-off is on the project network, so the
  engine reaches `orbit-db` over TCP, has the compose secrets under
  `/run/secrets`, and has the document volume at `DOCUMENTS_ROOT`. It runs
  `pg_dump`, `pg_restore` and `psql` from the image (PostgreSQL 18 client,
  pinned to the server's major by `src/lib/postgres-client-major.test.ts`;
  the engine refuses with `preflight/tools failed` before a dump if the
  server is a different major) and `tar` on the volume, all locally
  (`src/lib/in-container-adapter.ts`). The database password reaches each
  tool as `PGPASSWORD` in its own environment, never on a command line.
- `-i` always; `-t` when both standard input and standard output are a
  terminal, otherwise `-T`. On a terminal the engine prompts for the
  recovery passphrase and the `RESTORE`/`IMPORT RECOVERY` confirmations
  itself. `ORBIT_RECOVERY_TEST_MODE=true` reads each answer as a plain line
  on standard input with no prompt text, as the scripts' test mode always
  did; the "Machine prompts: backup/restore/recovery (v0)" grammar above is
  unchanged.
- Switches travel as `-e NAME=value`, only when set: `ORBIT_NONINTERACTIVE_RESTORE`,
  `ORBIT_RECOVERY_PROMPTS`, `ORBIT_RECOVERY_TEST_MODE`, and restore.sh's test switches
  (`ORBIT_RESTORE_TEST_*`, which `scripts/test-backup-restore.sh` sets). None
  is a secret; passphrases only ever travel on standard input.
- `ORBIT_ENV_FILE` is the `--env-file`. `ORBIT_BACKUP_DIR`, when it names
  somewhere other than the deployment's own `backups/`, gets a mount of its
  own and is passed as `--backup-dir`; the script creates an outside backup
  directory (mode 700) itself, so Docker never creates it as root. The
  secrets are always the deployment's own `.orbit-secrets/`.
  The bundle being read is mounted read-only at `/orbit-input/bundle.tar`.
  The `ORBIT_HOST_*` variables let the engine print host paths
  (`src/lib/host-paths.ts`): `Orbit backup created: /srv/orbit/backups/...`,
  never the mount point.
- Ownership: the one-off runs as the image's `root` (it must read the
  `orbit`-owned document objects). Every file and directory it creates under
  `/orbit-deploy` or `/orbit-backups` (the secrets live under
  `/orbit-deploy/.orbit-secrets`) — the backups
  directory, the lock file, bundles, the restore journal and checkpoints, a
  swapped document key — is handed to `ORBIT_HOST_UID:ORBIT_HOST_GID`, as for
  `configure` above. The document tree on the volume keeps the owners in its
  archive, as `tar` running as root always gave it.
- The backup/restore lock is the engine's: a `flock` on
  `backups/.orbit-backup-restore.lock`, on the bind mount, so it excludes a
  second run on the same host kernel (a backups directory on NFS is not
  supported). Only runs whose shell stopped `orbit-app` take it; a run that
  finds it held refuses at once and exits `75`, and the shell then leaves
  `orbit-app` to the run that holds it.
- The shell stops and starts `orbit-app`; the engine never does. `backup.sh`
  stops it, runs `backup`, and starts it again. `restore.sh <bundle>` and
  `import-recovery-bundle.sh` validate first: while Orbit still runs, they
  run the engine once with `--preflight` (`restore --preflight` or
  `import-recovery-bundle --preflight`, standard input `/dev/null`, so `-T`
  and no prompt; the passphrase is asked once, in the full run). It stops
  nothing, so it takes no lock (the lock's holder owns `orbit-app`) and
  leaves any killed run's checkpoint to the full run to remove; it creates
  no checkpoint or journal, drops its stage database and scratch on exit,
  and prints nothing when the bundle passes. Any refusal ends the script
  there with Orbit untouched
  (amendment E3a on #1211: validate before taking the service down). Only
  then do they stop `orbit-app` and run the full command, which repeats
  every check; `restore.sh --recover` has no bundle and stops first. After
  the full run they start it and wait up to 45 seconds for `/api/health`.
  A failed run that leaves `backups/.orbit-restore/restore.journal` keeps
  Orbit stopped for `bash scripts/restore.sh --recover`. A successful
  restore or import also leaves the journal and its checkpoint: the shell
  starts Orbit, and only once health passes runs `restore --finish`
  (standard input `/dev/null`), which removes them under the lock. If Orbit
  never becomes healthy on the restored data (say, a bundle from a newer
  build than the running image), the shell stops `orbit-app` again, prints
  the `--recover` line and exits 1; nothing rolls back automatically.
  `backup.sh --verify` and `export-recovery-bundle.sh` leave it
  running. The engine reports, once, on standard error, that it left the
  app's lifecycle to the shell:
  `phase=application component=application state=skipped reason=application-startup action=skip elapsed=0s`.
- Exit statuses pass through unchanged.

### Fail-closed guard: no Docker access from inside the engine container

Owner's hard constraint (issue #295, 2026-08-13): "the engine can never
manage the Docker socket. Ever." No code path inside the bundled CLI may
even ATTEMPT to spawn `docker` while running as this in-image engine — not
"attempts and fails for lack of a socket," but structurally refuses before
any such attempt.

`src/cli/orbit.ts` bakes this in two parts:

1. The Dockerfile's `runner` stage sets `ENV ORBIT_ENGINE_CONTEXT=container`.
   `ENV` (unlike `CMD`/`ENTRYPOINT`) is part of the image's own config and is
   present in every container started from it regardless of
   `--entrypoint`/`--user` overrides — the one fact the engine trusts. A
   container started any other way (a host checkout run directly via
   `pnpm run orbit`/`tsx`, with no image involved) never has it set.
2. No command spawns `docker`, so nothing is left to refuse: the
   `refuseDockerInContainer` guard (exit `9`,
   `reason=docker-command-forbidden-in-container`) went once the
   backup/restore commands (#1211) and `install`/`update` (#1212) stopped
   spawning it. `check` and `configure` (the pure-logic commands — `configure`
   added by issue #294, and the commands that run in the plain `docker run`
   shape above) work fully
   against a bind-mounted deploy directory, in or out of a container, and
   never spawn `docker` under any invocation — `src/cli/orbit.test.ts`,
   `src/cli/orbit.configure.test.ts`, and the bundle's own smoke test assert
   this with a booby-trapped `docker` on `PATH`.
3. `backup`, `restore`, `export-recovery-bundle` and `import-recovery-bundle`
   spawn no `docker` at all since #1211: they run only inside the
   deployment, and anywhere else refuse with `orbit: <command> runs inside
   the deployment; use bash scripts/<script>.sh.` (exit 1).
   `src/cli/orbit.test.ts` asserts a booby-trapped `docker` is never called.
   `install`/`update` spawn no `docker` at all since #1212: everything they
   need from Docker arrives as data, and they refuse to run anywhere but
   inside the image (`scripts/bundle-orbit-cli.test.mjs` traps `docker`
   around them too).

This is a permanent architectural boundary, not a placeholder pending a
future slice: any command that genuinely needs to touch Docker stays a
host-side operation for good, per the owner's decision above — the engine
computes, validates, and directs; the host's own bash scripts are the only
layer that ever runs `docker`.

### Delegation points

Since #1210 every flow of `scripts/configure.sh` runs in the engine. There is
no opt-in variable and no bash fallback. With no image to run,
`configure.sh` refuses (message above) rather than configure by other means.

| `configure.sh` flow | Engine command | Mount |
|---|---|---|
| (no flag) | `configure` | `:rw` |
| `--init` | `configure --init` | `:rw` |
| `--set-oidc-secret` | `configure --set-oidc-secret` | `:rw` |
| `--set-deployment-profile standard\|processing` | `configure --set-deployment-profile PRESET [MODEL]`; `ai` and `full` are refused before the model is read: `orbit: local-model profiles are not offered yet; choose standard or processing.`, exit 1, nothing written (#1999) | `:rw` |
| `--check` | `check` | `:ro` |
| `--check-rollback` | `check --rollback` | `:ro` |
| `--preflight`, `--migrate` | `configure --preflight`, `configure --migrate` (with `--file`; the arguments install.sh passed before #1212) | the file's directory, `:ro` and `:rw` |

- The exit status and standard output are the engine's, unchanged: `--check`
  and `--check-rollback` print the same enum-only readiness report (see
  "Configuration readiness report (v0)") and exit codes `repair.sh` and
  `orbit-launcher` already read.
- VAPID keys are generated by the engine, as the last step of the bare flow
  (`src/lib/vapid-keys.ts`); nothing in `configure.sh` builds or runs another
  image for them.
- A real terminal is passed through to the engine, which does all the
  prompting itself (`--init`, `--set-oidc-secret`). The non-terminal shapes
  are the same as before: the fully-scripted `ORBIT_CONFIGURE_*` environment
  triad, the `ORBIT_CONFIGURE_PROMPTS=machine` grammar above, and a piped
  secret line.
- `repair.sh` calls `scripts/configure.sh`; `deploy-container.sh` builds or
  pulls the image first, then runs `configure.sh`. `install.sh` no longer
  calls it: since #1212 the install engine runs the configure engine and the
  configuration migration in its own process.
- `backup`, `restore` and the recovery-bundle commands use the compose-attached
  shape above (#1211).

`docs/adr-notes/294-configure-write-port-plan.md` records the design of the
opt-in era this replaced.

## Repair stream (v0)

`scripts/repair.sh` writes its own line grammar, separate from the installer
event stream above: no `installer_ui_emit`, no `phase`/`component` vocabulary.
It is documented here as a versioned machine interface because the launcher
consumes it (#533), and a consumer that has to guess is a consumer that breaks
silently when the wording changes.

**stdout is unconditionally plain**, deterministic and ANSI-free, regardless of
terminal or of `--plain` — which is accepted anywhere in the argument list and
is inert, kept only so a caller may pass it without special-casing repair.
Human guidance goes to **stderr**, never stdout. A consumer therefore reads
stdout for state and stderr for nothing at all.

The rule that makes this safe to depend on: **parse enums, exit codes and the
prompt grammar; never parse prose.** Prose on stderr is deliberately unstable.

### Line grammar

```
finding class=<class> target=<target> severity=info|warn|fail
diagnosis result=<result> checked=<n> skipped=<n>
plan action=<action> resolves=<class> mutation=<mutation> backup=<backup> target=<target> rollback=<rollback> expect=<expect>
plan result=<result> actions=<n> manual=<n>
execute action=<action> resolves=<class> result=done|failed|skipped
execution result=<result> done=<n> failed=<n> [reason=<reason>]
dangerous result=<result> done=<n> failed=<n> reason=<reason>
```

The `plan action=` line's trailing three fields are #681's preview contract:
`target` repeats the resolved finding's own target enum, `rollback` names
the rollback point (`recovery-directory | backup-folder-except-secret |
credential-checkpoint | prior-mode | not-required`), and `expect` names the
expected result of the action succeeding (`files-restored |
compose-file-restored | placeholder-restored | permissions-safe | secret-recreated |
authentication-restored | services-healthy | smtp-lines-retired |
configuration-valid | update-set-aside | operator-action`). All three are closed enums; unknown-key tolerance means
a pre-#681 consumer keeps working unchanged. `execution result=refused`
carries a `reason=` key: `deployment-version-unsupported` or `repair-running`
(#1849, another `--execute` run holds the folder's lock); no other execution
result does.

Unknown keys are ignored by consumers; unknown enum values are renderable but
unstyled, exactly as for the installer stream.

### result vocabularies

Each line form has its own closed set. They are not interchangeable — a
consumer must not, for example, expect `failed` on a `plan` line.

```
diagnosis result=  healthy | attention | failed
plan result=       empty | ready | manual-required
execute result=    done | failed | skipped
execution result=  empty | complete | unactionable | declined | failed
                   | refused
dangerous result=  empty | complete | refused | failed
dangerous reason=  none | non-interactive | refused-by-operator
                   | checkpoint-failed | step-failed | repair-running
```

`refused` is not a failure: the dangerous batch was never attempted, and
`reason` says why. Treating it as a failure reports a problem where the
operator simply declined, or where no terminal was available to ask.

### finding class

```
application-unhealthy                   image-identity-mismatch
compose-file-drift                      managed-file-missing
compose-file-restorable                 managed-file-permissions
compose-interpolation-failed            managed-file-symlink
configuration-incomplete                migration-failed
configuration-invalid                   not-orbit-directory
configuration-migration-interrupted     restore-unfinished
container-foreign-owner                 scanner-configuration-mismatch
database-credential-mismatch            secret-missing
database-credential-unverifiable        secret-permissions
database-schema-mismatch                secrets-directory-invalid
database-unreachable                    service-restarting
database-volume-missing                 services-not-running
deployment-version-unsupported          staging-evidence-present
docker-unavailable                      stale-container
document-volume-retained-without-key    unrelated-resource-present
folder-elsewhere                        volume-retained-without-credentials
folder-moved                            smtp-lines-retirable
secret-placeholder-missing              update-unfinished
```

`secret-placeholder-missing` (#2015, `target=oidc-client-secret
severity=warn`) replaces `secret-missing` when single sign-on is off in a
trusted `.env-orbit` and `OIDC_CLIENT_SECRET_FILE` is not set: the absent
file is the empty placeholder Docker needs, not a lost secret. It is planned
as `restore-secret-placeholder` (`rollback=not-required
expect=placeholder-restored`), with a stderr line saying the file is empty and
no secret is made. It runs in the safe batch (owner answer O1a): it creates
the empty mode-600 file only if nothing is at the name, never replaces
anything and restarts nothing; `--execute --dangerous` alone reports it
`skipped`. It blocks `start-services`
and `recreate-services` like the other `secret-*` findings.

`secret-missing target=vapid-private-key` (#2053, `severity=warn`): the
push-notification key file is absent or empty. It is always planned `manual`,
never `regenerate-secret`, because the key is half of a pair whose other half
is worked out from it (`VAPID_PUBLIC_KEY` in `.env-orbit` only records it, #2055),
and a new key ends every subscription. The stderr line says to put back a kept
copy of the file, or, with no copy, to run `bash scripts/configure.sh`, which
makes a new pair, then update. `--execute` reports it `skipped` and writes
nothing. It blocks `start-services` and `recreate-services` like the other
`secret-*` findings. A wrong type or mode is `secret-permissions`, fixed by
`fix-permissions` like any other secret. The diagnosis now counts 21 checks.

`services-not-running` (#1535): a required service's container (`orbit-db`,
`orbit-app`) is absent or not running. It replaces `database-unreachable` when
the database container is absent or stopped; `database-unreachable` now means
only that the database container is running but `pg_isready` did not succeed,
and stays `manual`.

`folder-moved` and `folder-elsewhere` (#1576) come from the Compose
`working_dir` label of this project's containers: a folder that no longer
exists, or another folder that still exists. `folder-elsewhere` is manual
only and wins when both are present. A label that is not absolute, is over
4096 bytes or holds a control character gives neither finding and is never
printed. Neither finding ever puts a path on stdout; the folder is named on
stderr only. `folder-elsewhere` is also one of the `start-services`
preconditions, so it plans `services-not-running` as `manual`. A label that
cannot be read or trusted leaves the folder check undecided, and that blocks
`start-services` too (#1798): `services-not-running` is planned `manual`,
telling the operator to check the containers with `docker ps -a`.

`update-unfinished` (#1988, `target=deployment severity=fail`): an update's
write-ahead record, `orbit-install-backups/<stamp>/update-record` (never an
`update-record*.stopped` one), says the update did not finish: its state is
`committed`, `started` or `rolling-back`, or `backed-up` with its `files/` copy
or a staging folder holding the engine's `committed` marker. A record whose
`pid=`/`pid-start=` name a running process (field 22 of `/proc/<pid>/stat`
matching, or unreadable) counts too. While it stands every planned action is
`manual`, so `--execute` changes nothing. The guidance is the update's own:
for a running update, `An update is running in this folder (process <pid>);
wait for it to finish.`; for `committed` or `started`, run the update again
from the folder (it carries on, or puts the previous version back) and the
record's backup is the way back; for `rolling-back` (#1988 ruling S, note
75029), with a restore under way (`.orbit-restore-pending` or the restore
journal, looked for in the folder of the record's `backup` and in Repair's
backup folder; a journal shown to be another install's, as the installer's
"Finishing an interrupted rollback" defines it, does not count, #2014), `The last update's rollback was interrupted. Keep Orbit stopped and
run bash scripts/restore.sh --recover (or bash scripts/restore.sh --finish if
Orbit is running the restored data), then run the update again.`, with
`ORBIT_BACKUP_DIR=<dir>` in front of the command when that folder is not
`<folder>/backups`, and otherwise `The last update failed and putting the
previous version back was interrupted. Keep Orbit stopped and run the update
again from this folder: it finishes putting the previous version back before
it does anything else.` The rollback's "do not start" guard,
`.orbit-install-staging.rollback` (ruling T, note 75034), beside the record
never gets `restore-transaction`: the record holds every action `manual`.
The `committed`/`started` guidance adds `If
the update says a newer version has been released, run the command it
prints.` A `committed` or `started` record whose `from-image` is neither
`ORBIT_IMAGE` nor `ORBIT_PREVIOUS_IMAGE` is stale, as `install.sh` reads it,
and raises nothing; a `pid=` that is not a process number is dead. Under a
dead `committed` or `started` record with exactly one staging folder and no
`committed` marker, the one action not held back is `restore-transaction`
for `staging-evidence-present`, and only for two shapes. With a whole
`rollback/original` (a resumed apply run stopped while writing) it is
offered only when that copy's `.env-orbit` is a regular file of at most 1
MiB whose `ORBIT_IMAGE` is the record's `to-image`; it puts those files back
as that update left them, and the guidance says so. On ruling Q's shape
"the copy was not finished" (a resumed apply run stopped inside its copy of
the originals) it only removes the staging folder, changing no managed
path, and the guidance is the general "did not finish ... run the update
again" text. Otherwise every action stays `manual`.
Read only: the records, the staging folder and `/proc`.

Since #2021 a record with the update's refusal marker beside it
(`update-refused`, "An update that cannot be carried on" above) raises
`update-unfinished` whatever its state says. The marker counts only when it
is a regular file, not a link, beside the record or in the record's
`set-aside/` folder, holds exactly its three lines with a known reason, and
names the record's SHA-256 as it is now. A running update, a restore under
way, and an unmarked record that raises the finding keep the lines above.
Otherwise the guidance is one line per marked record, beginning `An update
in this folder did not finish and cannot be carried on: <phrase> (record
<path>, state <state>, to-version <version>, backup <backup>).`, each value
`not given` when the record has none. It either offers `set-update-aside`
or says why not: a staging folder holding `rollback/original` that is not
the restorable copy above, one marked committed that still holds
`rollback/original` and must be moved out by hand, or one in a shape Repair
does not know. A marked `rolling-back` record gets `An update in this folder
failed, and putting the previous version back cannot be finished from its
record: <phrase> (...). Repair's other actions stay held; keep Orbit
stopped.` and the backup taken before that update, and nothing is offered
(#2028).
A record that is a regular file, not a link, that this account cannot read
raises `update-unfinished` too and holds every action, as a running update
does, with the guidance `An update in this folder did not finish, and its
record, <path>, cannot be read by this account, so Repair cannot tell whether
that update is still running. Run the update as the account that made the
record, or make that file readable by the account that runs the update; then
run the update again. Repair's other actions stay held.` An
`orbit-install-backups/` that cannot be listed does the same (#1990), with
`An update in this folder may not have finished: its backups folder, <path>,
cannot be listed by this account, so Repair cannot tell whether one is still
running. Run the update as the account that made the folder, or make that
folder readable and searchable by the account that runs the update; then run
the update again. Repair's other actions stay held.` A running update or
a restore under way keeps its own line first. While such a record stands,
set aside is offered for no record.

`restore-unfinished` (#1804, `target=restore severity=warn`): a restore left
its journal, `<backups>/.orbit-restore/restore.journal`, where `<backups>` is
`${ORBIT_BACKUP_DIR:-<deployment folder>/backups}` exactly as `backup.sh` and
`restore.sh` read it, so repair must run with the same `ORBIT_BACKUP_DIR` as
restore. Anything at that path counts, a symlink too (dangling or not; never
followed, read or removed), and so does a `.orbit-restore` folder, or a backups
folder, that cannot be searched (for the backups folder the guidance says
repair can't tell whether a restore is unfinished). So does anything at
`<deployment folder>/.orbit-restore-pending` (#1823), the marker `restore.sh`
writes, holding the journal's absolute path, before it stops Orbit and removes
only once that journal is gone; it is found whatever `ORBIT_BACKUP_DIR` says,
and a marker that is a symlink, unreadable or the wrong type counts too. A
journal shown to be another install's (#2014) does not count, here or in the
start guards below: a regular file (not a link) repair can read, at most
65536 bytes with no NUL byte, with exactly one well-formed `install_id=` line
whose id differs from this folder's `.orbit-install-id` (at most 4096 bytes,
no NUL byte, else it cannot be compared) or this folder has none, and nothing at the
marker's path. Repair reads that one line only, never through a link (the engine's own test differs: see guarantee 74);
everything else above still counts. It is `manual` (run `restore.sh --finish` and follow what it
says, which includes when Orbit may be started, or roll back with
`restore.sh --recover`; repair reads nothing else in the journal, so its start command
is given only for when `--finish` asks for it, #1848 O-F2) and a `start-services`
precondition, so `services-not-running` and `folder-moved` are planned
`manual` with that guidance. Repair's other actions are planned as usual.

`service-restarting` (#1804, `target=container severity=fail`): a required
service's container keeps restarting. It is `manual` (read that container's
logs), is not counted for `services-not-running`, and is a `start-services`
precondition. With `orbit-db` restarting the database checks still run, so
`database-unreachable` and its guidance appear as for a running database.

`smtp-lines-retirable` (#1817, `target=env-file severity=warn`): Orbit holds
outgoing mail in its own Mail settings (`orbit mail-sending-status`, asked once
in `orbit-app` with `compose exec -T`, answers `source=imported` or
`source=ui` in at most 256 bytes; it answers `none` unless Orbit can open the
stored password) and the old `SMTP_*` lines, the `docker-compose.mail.yml`
entry in `COMPOSE_FILE` or `.orbit-secrets/smtp-password` are still there. The
shipped overlay file alone does not count. Asked only while orbit-app is
running and something is left; a `none` answer, an older image without the
command, a non-zero exit or any other answer gives no finding. As a warn it
makes `--check` say `result=attention` (exit 3), and `--plan` exits 3 too. It
is planned as `retire-smtp-lines`, offered only in the safe batch.

`database-volume-missing` (#1804, `target=database severity=fail`): raised
beside `services-not-running` when there is no `orbit-db` container at all (not
merely a stopped one) and this project's database volume does not exist, or
could not be listed. Starting would make a new, empty database, so it is
`manual` (restore from a backup or run the installer) and a `start-services`
precondition. When the volume list failed, the guidance says instead that
repair could not list Docker's volumes and to check with `docker volume ls`.

### action, mutation and backup

Every planned action declares what it may change and whether it takes a
content backup first. `mutation` is the field a consumer keys destructiveness
off — never the action's name.

| action | mutation | backup |
| --- | --- | --- |
| `restore-transaction` | `reversible` | `required` |
| `restore-compose-file` | `reversible` | `not-required` |
| `restore-secret-placeholder` | `reversible` | `not-required` |
| `fix-permissions` | `reversible` | `not-required` |
| `regenerate-secret` | `reversible` | `not-required` |
| `rotate-database-credential` | `credential-rotation` | `required` |
| `restart-services` | `service-restart` | `not-required` |
| `start-services` | `service-start` | `not-required` |
| `recreate-services` | `containers` | `not-required` |
| `retire-smtp-lines` | `secret-deletion` | `required` |
| `set-update-aside` | `reversible` | `not-required` |
| `rerun-configuration` | `none` | `not-required` |
| `manual` | `none` | `not-required` |

`recreate-services` (#1576) replaces `restart-services` in a run that plans
it, and never removes a volume, runs `down` or moves a folder. When it is
planned (a `folder-moved` finding), neither `restart-services` nor
`start-services` is also planned. Since #1804 it is planned only when every
`start-services` precondition below holds; otherwise `folder-moved` is planned
`manual`, naming the first unmet one. A failed recreate writes one bounded
`Docker said:` line to stderr, as `start-services` does.

`retire-smtp-lines` (#1817) resolves `smtp-lines-retirable` with
`rollback=backup-folder-except-secret expect=smtp-lines-retired`, and runs
only in the safe batch the operator chooses (owner decision 1): only
`--execute --safe-only` (alone or with `--dangerous`) runs it. `--check`
reports `smtp-lines-retirable`; `--plan` and `--export-diagnostics` list
`retire-smtp-lines`, followed by the no-rollback stderr line, because they
show what `--execute --safe-only` would do. `--execute --dangerous` without
`--safe-only` does not run it and says so in one stderr line (#1848 O-F10). It copies only the lines it
removes from `.env-orbit` (never `SMTP_PASSWORD=` or any other line) and the
overlay into an undo copy, `orbit-install-backups/<stamp>-repair/` (mode 700,
its path named on stderr), rewrites `.env-orbit` without the `SMTP_*` keys and the overlay's
`COMPOSE_FILE` entry (refused with no change if `.env-orbit` changed after it
was read), runs `up -d --no-build`, waits until Orbit gives the same
answer again, then deletes the overlay and `.orbit-secrets/smtp-password`. The
secret is deleted, never copied, so it cannot be rolled back: `mutation` is
`secret-deletion`, and every plan line for it is followed on stderr by a line
saying so. Once the secret is gone it asks Orbit again (#1834): a usable answer
removes the undo copy, its folder when empty, and the step record; otherwise
they stay and one stderr line names the copy, and the next run removes them. A
crash between steps leaves the step record `.orbit-smtp-retirement` and the
next run resumes; the secret stays until the stack has restarted
without it.

`set-update-aside` (#2021) resolves `update-unfinished` with
`rollback=not-required expect=update-set-aside`. It is a third dangerous
class, so only `--execute --dangerous` runs it, after the typed word `aside`
(the same three tries, terminal or `ORBIT_REPAIR_PROMPTS=machine`), with no
checkpoint and no passphrase. `--check` and `--plan` report it, and
`--execute --safe-only` alone reports it `skipped`. Under the deploy lock,
`.orbit-engine.lock`, it judges the folder again, then moves by `mv -n -T`,
on one file system, the staging folder, `files`, `resume-files` (#1990),
`update-refused` and, last, `update-record` into
`orbit-install-backups/<stamp>/set-aside/` (made mode 700 only when absent). A taken name or a failed rename stops it with one
stderr line naming the path, and the batch ends `dangerous result=failed
reason=step-failed`. Nothing in the install is copied, deleted or moved back,
and the next run moves what is left. The only files it removes are its own
lock files. On success it says on stderr where the record went,
the image the folder runs, that the data may already have been changed by
the newer version, the backup taken before that update, and `Next: run the
update from this folder. It starts fresh, takes its own backup, and either
finishes or puts everything back.`

`manual` is not an action repair performs: it marks a finding a human must
resolve, and carries one value-free guidance line on stderr. A finding that
is `manual` only because `update-unfinished` stands carries the same line
whatever its class (#1990): `manual step: an update in this folder has not
finished; finish it first (see the update-unfinished line), then re-run
repair, which plans this after it (resolves=<class>)`. `--execute` prints
the same guidance line for each `manual` entry it reports `skipped`, whether
the safe batch ran or was declined (#1804).

`start-services` (#1535, ADR-0014 amendment) resolves `services-not-running`
in the safe batch, with `rollback=not-required expect=services-healthy`. It
runs Compose's own reconcile with the deployment's project and files,
scoped to the services not running (#2054):
`up -d --no-build --no-deps <those services, in config order>` (never orphan
removal, never `--force-recreate`). Compose makes a stopped container again
when its settings changed, so a start loads the settings on disk into every
container it starts and never into one that is running; a service left
running is named on stderr (`Orbit repair: start-services left these running
services as they are: <names>. If their settings changed since they were
made, update to load them.`), and with nothing to start there is no Compose
call. At execution it reads again `.env-orbit`, the Compose file and the
secrets as `recreate-services` does, and refuses when the app container was
not made from the image `ORBIT_IMAGE` names (or that cannot be compared) or
when the services or their containers cannot be listed, or when `orbit-db`
or `orbit-app` has a paused container, which Compose would leave paused
(#1990; the refusal names it and says to resume it with `docker unpause`).
Bounded at 300 s as
`install.sh`'s Compose start is (#1518). It is planned only when the deployment
is complete on disk and only Docker is missing: any `managed-file-*`,
`compose-file-restorable`, `secret-*`, `secrets-directory-invalid`,
`configuration-incomplete`, `configuration-invalid`,
`configuration-migration-interrupted`, `compose-interpolation-failed`,
`docker-unavailable`, `container-foreign-owner`, `unrelated-resource-present`,
`deployment-version-unsupported`, `image-identity-mismatch`,
`staging-evidence-present`, `volume-retained-without-credentials`,
`document-volume-retained-without-key`, `restore-unfinished`,
`service-restarting` or `database-volume-missing` finding, at any severity, or
an undecided folder check, plans it `manual` instead, with a guidance line
naming the first of them in diagnosis order. On failure it reports
`execute action=start-services result=failed` and writes Docker's own words to
stderr as one bounded `Docker said:` line with control characters removed;
re-diagnosis follows as for every action.

Refusals at execution (#1798, #1804). The plan may be stale, so just before
acting:

- `start-services` and `recreate-services` both refuse when the backups folder
  cannot be searched ("repair can't check whether a backup, restore or export
  is running: <folder> can't be searched"), while the restore journal is
  present, as `restore-unfinished` counts it ("a restore has not been finished (journal at <path>)"), and, when
  `flock` is on `PATH`, while another process holds
  `<backups>/.orbit-backup-restore.lock` ("a backup, restore or export is
  running right now": `backup.sh`, `restore.sh` and a recovery-bundle export
  all hold it). A lock file nobody holds does not block; one that is not a
  regular, non-symlink, readable file is refused without being opened ("the
  lock at <path> can't be read"); one that cannot be opened for writing by
  the user running repair (repair opens it read-write, so the open can never
  wait) is refused ("the lock at <path> could not be opened for writing by the
  user running repair", with how to fix it: run repair as root or as the
  owner of the backups folder, or make the lock file writable); one that
  `flock` cannot test is refused with flock's own words ("the lock at <path>
  can't be tested on that filesystem (flock said: ...)", with how to start
  Orbit by hand). Once past these checks, both actions take that lock themselves and
  hold it for the whole Compose call (#1823), so a backup or restore starting
  meanwhile finds it held and is never reported as a running backup. When
  the lock file does not exist and the backups folder or the lock file
  cannot be created (#1848 O-F5), the refusal names the folder and says how
  to fix it: create or mount it and make it writable, or point
  `ORBIT_BACKUP_DIR` at the folder `backup.sh` uses. Without `flock` the lock is not checked; the
  journal still is.
- `recreate-services`' Compose call is bounded with `--kill-after`, as
  `start-services`' is.
- `recreate-services` also refuses, with `start-services`' words, when the
  app container was not made from the image `ORBIT_IMAGE` names or that
  cannot be compared (#2102): `--force-recreate` would otherwise switch
  Orbit to another version.
- `retire-smtp-lines` refuses with the same words (#2102), under the lock,
  after its confirm-only path and before it rewrites `.env-orbit`, a resumed
  run included: its `up -d --no-build` would otherwise switch Orbit to
  another version. The refusal releases the lock and records nothing; the
  confirm-only path starts nothing and still completes.
- `start-services` also reads the containers' `working_dir` labels again and
  refuses when any names another folder (gone or existing) or cannot be read
  or trusted, and refuses when the database container and volume are both
  gone.

A refusal changes nothing, prints
`Orbit repair: <action> refused, nothing was changed: <reason>.` on stderr, and
reports `execute action=<action> result=failed` (exit 4). The few seconds
between `backup.sh` stopping Orbit and its engine taking the lock are not
detected.

### Exit codes

Repair's exit vocabulary is its own and **collides with `install.sh`'s** —
install's `3` is "blocked", repair's `3` is "attention". A consumer must never
route one script's exit code through the other's table.

| Mode | 0 | 1 | 2 | 3 | 4 | 5 | 6 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `--check` | healthy | — | usage | attention (warn only) | failed (any fail) | not-an-orbit-installation | — |
| `--plan` | empty | — | usage | plan-available | unplannable-failures-present | not-an-orbit-installation | — |
| `--execute --safe-only` | succeeded | declined | usage | — | failed | not-an-orbit-installation | execution refused |
| `--execute --dangerous` | empty or complete | safe batch declined | usage | — | failed in either batch | not-an-orbit-installation | refused (either gate) |
| `--export-diagnostics` | written | declined | usage | — | could not write | not-an-orbit-installation | — |

`5` (`not-an-orbit-installation`) has the identical trigger and meaning in
every mode: the target directory carries no Orbit fingerprint at all. A
consumer that treats it as a generic failure will tell an operator their
deployment is broken when in fact they are standing in the wrong directory.

`6` uniformly means "refused, unmutated" — nothing was attempted. Under
`--execute --dangerous` that is the dangerous batch's own refusal
(non-interactive, or declined by the operator). Under either `--execute`
form it is also the whole-execution refusal on an unsupported deployment
version (`execution result=refused reason=deployment-version-unsupported`,
ADR-0016/#681), or a second `--execute` run on the same folder
(`reason=repair-running`, #1849). It is not a failure.

`130` is the interrupted-by-signal case, as everywhere else.

### Machine prompts

`ORBIT_REPAIR_PROMPTS=machine` extends the #297 prompt grammar to repair,
regardless of TTY-ness. Prompt lines on stdout, one answer line per prompt on
stdin:

```
prompt field=safe-batch                    kind=confirm    required=true attempt=1
prompt field=action-word                   kind=typed-word required=true attempt=<n>
prompt field=checkpoint-passphrase         kind=secret     required=true attempt=<n>
prompt field=checkpoint-passphrase-confirm kind=secret     required=true attempt=<n>
prompt field=export-diagnostics            kind=confirm    required=true attempt=1
```

With neither a controlling terminal nor this opt-in, there is nobody to ask, and
each confirmation resolves on its own terms rather than by one blanket rule:

| Confirmation | Unattended outcome |
| --- | --- |
| safe batch (`--execute --safe-only`) | **proceeds** |
| dangerous batch (`--execute --dangerous`) | refused: `dangerous result=refused … reason=non-interactive`, exit `6` |
| `--export-diagnostics` | declines, exit `1` |

The safe batch proceeds because `--safe-only` is mandatory alongside `--execute`
in v0, so reaching that point is already the automation contract's intended
unattended path — every action in the batch is reversible and none of them mints
or rotates a credential. Nothing dangerous ever runs unattended.

One consequence a consumer has to handle: **the unattended safe batch emits no
`plan` lines.** The plan preview exists to show an operator what they are
approving, so where nothing is asked, nothing is previewed. A consumer that
waits for a `plan` line before reading `execute` lines will wait forever on this
path.

### Changing this vocabulary

Any change to the enums, fields or exit codes above lands **in the same pull
request as its update here**. A consumer pinned to v0 is entitled to assume
that a value it has never seen is new rather than renamed; splitting the change
from its documentation is what breaks that.
