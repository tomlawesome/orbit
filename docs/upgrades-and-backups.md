# Upgrades and backups

How to update Orbit, how to back it up, and how to go back if an update goes
wrong. Run every command on this page from the deployment directory, the one
you installed into.

The short version: run `./update.sh` and choose **Update**. The update takes
and checks a backup first, checks that the new version is healthy, and puts
the old version back if it is not. Keep the backup it names until you are
sure.

## Back up

```sh
bash scripts/backup.sh
```

This makes one file in `backups/`, named like `orbit-YYYYMMDD-HHMMSS.tar`, and
prints `Orbit backup created:` followed by its path. The file holds a copy of
the database and an encrypted copy of the stored documents, with the page
pictures Orbit keeps for them (#1433). A backup taken while pages were still
being drawn restores cleanly: Orbit draws any missing picture again.

- Orbit is stopped while the backup runs, so the copy is of one moment in time,
  and is started again afterwards. With `ORBIT_BACKUP_KEEP_STOPPED=1` it is
  not started again: the update sets this for the backup of a fresh install
  over an unfinished update (below), which starts Orbit itself.
- To keep backups somewhere else, set `ORBIT_BACKUP_DIR` to that directory
  when you run the script. If you set it, set it the same way for every
  backup, restore, `--recover` and `--finish`: a restore keeps its recovery
  record in that directory. The backup folder must be on a disk that can
  make hard links. A normal Linux disk can; FAT and exFAT drives and some
  network shares cannot. One backup folder belongs to one install. Never
  point two installs at the same `ORBIT_BACKUP_DIR`: the folder holds one lock
  and one recovery record, so while one install has a restore unfinished the
  other's backups, restores and updates are refused. On a network
  filesystem where `flock` cannot lock a read-only file (NFSv4), repair
  cannot check for a running backup and
  refuses to start services, saying so; check that no backup, restore or
  export is running, then start Orbit by hand.
- `orbit-install-backups`, where an update keeps its copy of the previous
  files, must be an ordinary folder inside the Orbit folder, not another disk
  or mount (an update refuses it before taking its backup); to keep backups on
  another disk, use `ORBIT_BACKUP_DIR`.
- The scripts read the settings in `.env-orbit`. If yours are in another
  file, set `ORBIT_ENV_FILE` to it when you run the script, the same way for
  every backup and restore.
- The host needs Docker with Compose v2. Orbit's document key file,
  `.orbit-secrets/document-kek`, must be in place.
- A backup does not hold your settings (`.env-orbit`) or your secrets.

Check a backup at any time with:

```sh
bash scripts/backup.sh --verify backups/orbit-YYYYMMDD-HHMMSS.tar
```

This reads the file and changes nothing, and Orbit keeps running.

### A backup needs the document key

A backup is tied to the document encryption key it was made with, so it is
only useful on a machine that still has that key. To be able to recover after
losing the machine, also export a recovery bundle, protected by a passphrase,
and keep it somewhere else. See
[Exporting a recovery bundle](administrator-operations.md#exporting-a-recovery-bundle).

Backups, restores and updates are refused while a document key rotation is
open. See
[Rotating the document key-encryption key](administrator-operations.md#rotating-the-document-key-encryption-key).

## Update

Run `./update.sh` in the deployment directory, and choose **Update**:

```sh
./update.sh
```

It first updates itself from its fixed address on GitHub, then runs the
current installer for that directory, with the same checks as the install
line in [Installing Orbit](installing.md#install). If it cannot download its
newest copy, it says so and stops without running anything; run it again
once the network is back. A deployment installed before `update.sh` was
shipped does not have it: run that install line in the deployment directory
instead, once.

That is all you do. The update takes its own backup and checks it before it
changes anything, checks that the new version is healthy, and puts the old
version back if it is not. You do not need to back up first, and there is no
way to update without a backup.

**What you see first.** The update makes every check that changes nothing
before it asks you anything. From a terminal it then shows the folder it
will change, the version installed now, the version it will install, and
where the backup goes:

```text
Update Orbit

  Folder      /srv/orbit
  Installed   v0.3.9  (build sha256:…)
  Update to   v0.3.11  (build sha256:…)
  Backup to   /srv/orbit/backups (needs about 1.2 GB; 48.0 GB free)

Orbit stops for a few minutes while a backup is taken and checked, then starts
on the new version. If the new version is not healthy within five minutes, the
update puts the old version back, with your settings and data as they were.
```

(The builds are shown in full; they are shortened here.) The exact build
lines follow, then **Start the update?** No ends the update with nothing
changed. The folder is the deployment directory's full path: check that it
is the one you meant.

**The backup.** The update needs room for its backup: about twice the size
of the database and the documents, measured before it asks. Measuring has
no total time limit, but it stops after 10 minutes without progress, and the
update stops with nothing changed (`ORBIT_INSTALLER_MEASURE_STALL_SECONDS`,
1 to 3600, changes that). With less free space than that, it stops before
anything changes:

```text
Orbit installer: Not enough room for the backup: about 1.2 GB is needed in /srv/orbit/backups and 819.2 MB is free. Free some space, or set ORBIT_BACKUP_DIR to a folder with room, then run the update again.
```

Putting the old version back needs about as much room again. When there is
room for the backup but not for that, the update still goes on, and the
screen says so under the backup line: `If the update had to be rolled back,
about 1.2 GB more would be needed here; the rollback would then stop and say
what to do instead.`

Once you say yes, the update runs `scripts/backup.sh`, which stops Orbit
for the copy and starts it again, then `scripts/backup.sh --verify` on the
file it made. The backup is an ordinary one, in `backups/` (or your
`ORBIT_BACKUP_DIR`) with the usual name, and Orbit never deletes it. If the
backup or its check fails, the update stops there and is not applied, and
Orbit is started again. If Orbit's database is not running, the update
cannot take the backup and stops before anything changes:
`Orbit installer: Orbit's database is not running, so the update cannot take its backup. Start Orbit from this folder (or run Repair), then run the update again.`
An update that carries on an earlier one is different: it starts the
database itself (below).
When the update has finished it names the backup:
`The backup taken before this update is /srv/orbit/backups/orbit-20261127-101500.tar. Keep it until you are sure the new version is right; it is an ordinary Orbit backup.`
The backup holds the data; your settings and secrets are kept separately,
in `orbit-install-backups/`, until the update is over.

**The health check.** Once the new version is started, the update waits for
the database, then for Orbit itself: its container must be running the new
build, and `/api/health` must answer ready (or maintenance, for a deployment
in maintenance mode) three times in a row with no restart between. It waits
up to five minutes; `ORBIT_INSTALLER_READINESS_TIMEOUT_SECONDS` (1 to 900)
changes that. A container that stops or keeps restarting ends the wait at
once. The optional document services are not part of this check: once Orbit
itself is healthy the update is kept, and an optional service that does not
start is reported for Repair.

**The rollback.** If the new version is not healthy, or the update fails or
is interrupted once the new files are in place, the update puts the old
version back by itself. (Before the new files are in place, a failure
changes nothing.) It stops Orbit, puts back every file it replaced,
`.env-orbit` and `.orbit-secrets/` included, moves any file the new version
added into `orbit-install-backups/<date and time>/update-added/`, makes the
old version's containers again and, if the new version had been started,
restores the database and documents from the backup. It then checks the old
version's health the same way. It never downloads anything to do this. A
second Ctrl-C does not cut it short. It ends like this:

```text
Orbit installer: the update to v0.3.11 failed: Orbit did not report ready within 300 s.
Orbit installer: the previous version, v0.3.9, is running again with your settings and data as they were before the update (data restored from /srv/orbit/backups/orbit-20261127-101500.tar).
Orbit installer: nothing more to do now. Run the update again later; keep the lines above if you ask for help.
```

The backup is kept. Anything you typed for settings during the failed
update is asked again next time.

A rollback undoes only its own update's change. An update that carries on
one an earlier run left unfinished (see below) uses that run's backup, which
may be days old; when restoring it would be part of putting the old version
back, the update first asks. It names what is lost, then asks:

```text
Orbit installer: the update to v0.3.11 did not finish: Orbit did not report ready within 300 s.
Orbit installer: putting the previous version, v0.3.9, back restores the backup /srv/orbit/backups/orbit-20261127-101500.tar, taken 27 November 2026, 10:15, which an earlier run of this update took. Anything Orbit stored after that is lost.
Put the previous version back and restore that backup? Only "yes" does; anything else changes nothing [yes/N]:
```

Only `yes` puts it back as above. Anything else, no terminal, or a stop
(Ctrl-C, a closed terminal, or the machine shutting the installer down)
changes nothing: the
new version's files and containers stay as they are, and the last lines
say so:

```text
Orbit installer: nothing was put back and nothing was restored. The new version's files are in place, and its containers were started or were being started.
Orbit installer: run the update again to carry on from here. If it fails again, it asks before it restores the backup /srv/orbit/backups/orbit-20261127-101500.tar, taken 27 November 2026, 10:15; with ORBIT_FINISH_ROLLBACK=yes set, it restores it without asking. Restoring it loses anything Orbit stored after that.
```

Setting `ORBIT_FINISH_ROLLBACK=yes` before the run is the yes, with no
question, also for a stop; it has one meaning wherever it is set: the
installer may restore a backup an earlier run took. If the rollback itself cannot finish, see
[Go back after a failed update](#go-back-after-a-failed-update).

**If the old version does not start.** Sometimes the old version is put back
whole, files and data, but then does not start. The update is then finished
with: Orbit is left stopped, and the last lines say so and point to Repair:

```text
Orbit installer: the update to v0.3.11 failed: Orbit did not report ready within 300 s.
Orbit installer: the previous version, v0.3.9, is back in this folder with your settings and data as they were before the update (data restored from /srv/orbit/backups/orbit-20261127-101500.tar), but it is not running: the previous version did not report ready within 300 s.
Orbit installer: Orbit is stopped. Files: the previous version's. Containers: stopped, except the database. Data: restored from /srv/orbit/backups/orbit-20261127-101500.tar.
Orbit installer: nothing is left for the update to finish. To see why Orbit is not starting, and to start it, run Repair in a terminal, from this folder:
Orbit installer:   bash scripts/repair.sh --check
```

If the installer could not stop Orbit, or could not tell, the last lines say
`but it is not ready` and `Orbit may still be running.` instead.

Run Repair as the lines say: it shows why Orbit is not starting and can
start it. You may also run the update again later: it is an ordinary update
and starts from a fresh backup.

**If it stops part-way** (a power cut, a reboot), run the update again: it
reads the record the stopped update left and either starts afresh or carries
that update on, with its backup as the way back (restored only after a
yes, as above). If the database is stopped, that run starts it, and
nothing else, to carry the update on; if the database's image is no longer
on the machine, it is pulled first. If the run then stops before it
carries on, it stops the database again. A database that is running but does
not answer yet, as after a power cut, is only waited for, never started or
stopped. If the database's volume is
missing, the run starts nothing and says so: keep the backup it names. If a
restore of your data did not finish, it starts nothing and names the restore
command to run first. Reading a large backup to check it can take a few
minutes; the run says so. An update
stopped while it
was putting the old version back is finished the same way: the next run
finishes putting the old version back, and does not update. After an
install or update of v0.3.10 or earlier was stopped, run the update again
rather than Repair. See
[If an update stops](installing.md#if-an-update-stops).

Keep using `docker compose --env-file .env-orbit` from the deployment
directory, with no `--project-name`, so every command finds the same
containers and data.

### Update from no more than three releases back

An install can update directly only from the last three stable releases
before the one you are installing; retracted releases do not count. From
further back, the installer stops before it pulls or changes anything and
names the release to update to first, for example `This install is on v0.3.1.
Update to v0.3.4 first, then to v0.3.6.`

To step through, install the release it names (pin it with its version tag,
for example `ORBIT_VERSION=v0.3.4 ./update.sh`), check `/api/health`, then run the update
again for the next release. When the release it names cannot itself be updated
straight to the one you are installing, the message ends `then run the update
again from this folder: it names the next release to update to.` Each stop repeats the check, so a long way back
takes a few steps. An install whose `.env-orbit` records an applied
digest (`ORBIT_CONFIG_APPLIED_DIGEST`) but no `ORBIT_CONFIG_APPLIED_VERSION`, or
is on a version that is not a stable release, is refused with a line saying so
(an env file with neither is a fresh install); run
`bash scripts/repair.sh --check` first.

This rule is for stable installs. A preview install (`ORBIT_CHANNEL=preview`,
with a preview manifest) can update from any earlier version, and never to
an older one ([Installing a preview build](installing-preview.md)).

### The database is checked before anything changes

Before it replaces anything, the installer asks Orbit's running database
whether it is ready for the new release. Some releases remove data the
previous version was still moving in the background, for example documents
still being moved under the household key. Then the update stops with
`update-preflight: blocked documents.content_sha256 rows=<n>` and says how
many remain. Nothing has changed: leave Orbit running, and it finishes in the
background, about 200 documents a minute. A value Orbit cannot read is
reported on the administrator diagnostics and cleared by the same background
work, so the count only ever falls. Run the update again later. If
Orbit is locked because its household key is missing, restore the key and let
Orbit run first. If the database is not running, the installer cannot ask,
and the update stops before anything changes, with the line about the backup
above: start Orbit, then run the update again. An update that carries on an
earlier one starts a stopped database itself, or waits for a running one,
and then asks it.

## Go back after a failed update

An update that fails puts the old version back by itself (see
[Update](#update); one that carries on an earlier run's update asks first);
there is nothing to do by hand. You need this section
only when that rollback could not finish. Orbit is then left stopped (the
lines say `Orbit may still be running.` if it could not be), and
the installer's last lines say what could not be put back, what stands, and
the one command to run, for example:

```text
Orbit installer: the update to v0.3.11 failed: Orbit did not report ready within 300 s.
Orbit installer: the previous version, v0.3.9, could not be put back: the restore of the backup did not finish.
Orbit installer: Orbit is stopped. Files: the previous version's. Containers: stopped, except the database. Data: the restore of /srv/orbit/backups/orbit-20261127-101500.tar was interrupted.
Orbit installer: run this in a terminal, from this folder:
Orbit installer:   bash scripts/restore.sh --recover
Orbit installer: then run the update again from this folder: it finishes putting the previous version back before it does anything else.
```

Follow those lines: run the command they give, in a terminal, from the
deployment directory, then run the update again. Keep the lines if you ask
for help. The command is one of these:

- `bash scripts/restore.sh --recover` (with `ORBIT_BACKUP_DIR=` in front when
  your backups are not in `backups/`): the restore of the backup was
  interrupted. This puts back the state from before that restore, as in
  [Restore](#restore).
- `docker pull <image>`: an image the old version needs is no longer on this
  machine, and a rollback never downloads one.
- `bash scripts/repair.sh --check`: anything else, a restore that failed or
  never ran included. Repair says what stands. You do not restore the backup
  yourself: the update restores it when you run it again.

If the restore itself failed, one more line says what to do when it stops for
the same reason every time and the backup cannot be used. The old version can
then not be put back. Move the backup out of its folder, keep it, and run the
update again: it offers to install the new version over this folder instead,
and asks before it does. Until you agree to that, putting the backup back
undoes the step. See
[An update that can be neither carried on nor undone](#an-update-that-can-be-neither-carried-on-nor-undone).

**Then run the update again.** That run finishes putting the old version
back, and does nothing else: it does not update. If it has to restore the
backup again, it first names the backup and when it was taken, because
anything Orbit stored after that is lost, and asks:

```text
Orbit installer: an earlier update in this folder, to v0.3.11, failed, and putting the previous version, v0.3.9, back was interrupted. This run finishes that; it does not update.
Orbit installer: it restores the backup /srv/orbit/backups/orbit-20261127-101500.tar, taken 27 November 2026, 10:15. Anything Orbit stored after that is lost.
Finish putting the previous version back? Only "yes" does; anything else changes nothing [yes/N]:
```

Only `yes` goes on. Any other answer changes nothing, and Orbit stays
stopped until you run the update again. Where it cannot ask, with no
terminal, it changes nothing and prints the command to run instead:
`ORBIT_FINISH_ROLLBACK=yes ./update.sh`. Setting `ORBIT_FINISH_ROLLBACK=yes`
is your yes, here as for an update carried on: the installer may restore a
backup an earlier run took. If the backup does not need restoring again, it asks nothing
and says so (`Your data is not changed.`). If a restore of the backup is
still unfinished, it changes nothing and says to run
`bash scripts/restore.sh --recover` first.

When it has finished, it says `Orbit installer: the update to v0.3.11 that failed earlier has now been undone.`
and the old version is running. Run the update again later for the new
version: that is a fresh update, with its own backup. If it could not
finish this time either, it says so with the same kind of lines as above;
follow them again.

The update also records a checksum of its backup when it checks it. If the
file has changed since, for example because the disk is failing, the update
does not restore it. It says the backup `is no longer the file the update
checked when it took it` and gives the way out in the section linked above.
If you have a good copy of that backup, put it back under the same name and
run the update again.

**Do not start Orbit by hand** until the update has finished putting the
old version back: the database may still hold what the new version wrote.
While that is so, the deployment directory holds a folder
`.orbit-install-staging.rollback`, with a `README.txt` that says the same.
Leave it there: the update removes it itself. Repair from the old version
may list it as left over from an unfinished install and plan to put that
install's files back; that step fails without changing anything.

If restore.sh says outgoing mail is not set up, enter the SMTP password
again in Administration > Mail, under Sending. A backup taken before the update that moved
that password into Orbit's Mail settings does not hold it, and the copy on
the server was deleted then.

[Installer guarantees](installer-guarantees.md#before-and-after-an-upgrade)
lists exactly what the installer promises around an upgrade.

## An update that did not finish and cannot be carried on

An update that stopped part-way is normally carried on, or put back, by the
next run. Sometimes what it left no longer matches its record: a file was
changed by hand, a folder was damaged, or two records stand. The update then
changes nothing and says what does not match, for example:

```text
Orbit installer: an earlier update in this folder did not finish, and the image this folder runs is not the one its record names, so nothing was touched. The reason is recorded for Repair. Run Repair from this folder: it shows what stands and, where that is safe, offers to set the unfinished update aside.
```

It records the reason in a small file, `update-refused`, beside the record
in `orbit-install-backups/<date and time>/`. A plan-only run records nothing
and says so. If the reason cannot be recorded, the line says why. Make sure
the folder can be written to, then run the update again.

**What Repair offers.** Run `bash scripts/repair.sh --check` from the
deployment directory. Repair reads that file and shows what the record says:
its path, how far it got, the version it was going to and its backup. Where
it is safe, it offers one action: set the unfinished update aside. It is safe
when the files Orbit uses are one whole release and nothing it would move is
the only copy of files the folder may still need. Repair does not offer it
in these cases, and says why:

- While the update is still running, or a restore is under way. Repair says
  what to do, as it does for any unfinished update.
- When a staging folder holds the previous version's files in
  `rollback/original`. If Repair can put those files back, it plans that
  instead. Run it, then run Repair again. Repair never puts files back while
  an install or update may be running: it changes nothing and says to wait for
  it to finish, or what to check if waiting does not help. If the folder is marked committed,
  it may hold the only copy of the files the update replaced. Move it out of
  the deployment directory by hand and keep it, then run Repair again.
- When a staging folder is in a shape Repair does not know, or there are
  several.
- While any update's record cannot be read by the account that runs Repair.

**A record that cannot be read.** Then the update says its record cannot be
read by this account, and changes nothing. That update may still be running,
so Repair holds its other actions too. Run the update as the account that
made the record, or make that file readable by the account that runs the
update. Then run the update again.

An update that failed while putting the previous version back, and whose
copy of the previous files is gone, is not set aside: see the next section.

**Setting it aside.** Run `bash scripts/repair.sh --execute --dangerous` and
type `aside` when asked. Repair checks the folder again first. It then moves
the staging folder, the copy of the previous files, `resume-files` (what a
stopped attempt to carry the update on leaves), the `update-refused` file and,
last, the record into `orbit-install-backups/<date and time>/set-aside/`.
Nothing in the install is deleted. Each item is renamed, never copied. If a rename fails, or
a name in `set-aside/` is already taken, Repair stops there, names the path,
and moves nothing back. Put that right and run Repair again: it moves what is
left.

**What to do next.** Repair then names the image the folder runs now. It names
the version too, but only when that image is the one the update was moving to.
It also says where the backup taken before that update is. Orbit's data may already have
been changed by the newer version, and the record cannot tell. Run the update
again from this folder. It starts fresh, takes its own backup, and either
finishes or puts everything back. Keep the `set-aside/` folder until you are
sure all is well.

## An update that can be neither carried on nor undone

Some unfinished updates have no way back: a rollback stopped part way whose
record no longer matches the folder, a record that cannot be read beside
what a rollback leaves, a `.orbit-install-staging.rollback` guard with no
record, a staging folder in a shape no update leaves, or an update whose
backup is gone, or has changed since the update checked it, after the new
version may have started. A working copy of the previous files that Repair
cannot put back is one of these staging folders. The update then changes
nothing and ends with the command to run. When it is the backup that is
gone, it also says: "If that backup was only moved, or its disk is not
attached, put it back and run the update again instead."

If the backup is gone or changed but the new version was never started,
there is no dead end: the update clears away any unfinished working copy the stopped
update left, puts the previous version back itself, asks nothing,
restores no data, and, once the previous version is running again, tells
you to run the update again.

The refusal looks like this:

```text
Orbit installer: an earlier update in this folder did not finish, and putting the previous version back was interrupted and cannot be finished from its record, so nothing was touched. It can be neither carried on nor undone. The way out is to install v0.3.11 fresh over it: the previous version cannot be put back afterwards, your data is kept as it stands, and no backup is restored or removed. To do that, run the command below from this folder.
Orbit installer:   ORBIT_UPDATE_FORWARD=yes ./update.sh
```

Repair says the same and holds its other actions. Keep Orbit stopped.

`ORBIT_UPDATE_FORWARD=yes ./update.sh` (or `forward` typed at the update's
question on a terminal) installs the current release fresh over the folder.
It stops Orbit, moves what the earlier update left into
`orbit-install-backups/<date and time>/set-aside/`, writes every release file
again, backs up your data as it stands with Orbit still stopped, then starts
Orbit. Nothing is deleted, no earlier backup is restored or removed, and the
previous version cannot be put back afterwards. If it stops part way, Orbit
stays stopped: run the update again and it carries on from the step that
failed, without asking. If that release itself does not come up, the way on
is a newer release, run the same way.

It does not go forward while Orbit's database volume is missing or cannot be
checked, because Orbit would start with an empty database. It says so and
changes nothing. Check that Docker is running, then run the update again. If
the volume has been deleted, do not go forward: a backup taken before the
update holds your data, so keep it and see [Restore](#restore). It does not go
forward while a restore is unfinished either: it gives the command that
settles the restore first.

On a folder that does not need it, `ORBIT_UPDATE_FORWARD=yes` changes
nothing: the update says so in one line and runs as an ordinary update.
Where another way out stands (setting the update aside, or Repair putting
the previous files back where it can), the update refuses as above, unchanged.

## Restore

```sh
bash scripts/restore.sh backups/orbit-YYYYMMDD-HHMMSS.tar
```

The restore checks the backup, stops Orbit, checks the backup again, and asks
you to type `RESTORE`. If you do not, Orbit starts again unchanged. Once you
do, it takes a recovery checkpoint, replaces the database and the stored
documents with the ones in the backup, starts Orbit and waits for it to answer.

On a new machine, or any machine without the original document key, first put
the key back from your recovery bundle: see
[Restoring the document key-encryption key](administrator-operations.md#restoring-the-document-key-encryption-key).
Then run the restore.

A backup made by a newer Orbit than the one installed is refused before Orbit
is stopped: update Orbit to the release that made the backup, or newer, then
restore again. A backup whose database history does not match this Orbit's is
refused the same way; restore it with the release that made it. Backups from an
older Orbit restore normally, and Orbit brings them up to date as it starts.

If a restore is interrupted part-way, or Orbit is not healthy afterwards,
Orbit stays stopped and `bash scripts/restore.sh --recover` puts the previous
state back. If Orbit is running the restored data but the restore says it could
not finish, run `bash scripts/restore.sh --finish`. Until a restore is finished
or recovered, new backups and restores are refused. A restore records which
install started it, by the name in `.orbit-install-id` in the deployment
directory. Orbit makes that file at the first restore; leave it where it is,
and delete it from any copy you make of the deployment directory. `--recover`
and `--finish` refuse a restore that another install started, and say so. A
restore started by an older version of Orbit does not say whose it is: if it
was not started from this directory's `restore.sh`, the command stops and
prints the same command with `ORBIT_RESTORE_CLAIM=yes` in front. Use that only
when no other install uses the backup folder. If a newer Orbit was stopped
while removing a finished restore's checkpoint, an older version says the
restore journal is invalid: run `bash scripts/restore.sh --finish` with the
newer version.

If the disk holding the backups folder is full when a failed restore has put
the previous state back, Orbit starts again as usual, says the disk is full,
and leaves nothing to recover. Free some space before you restore again.

A restore needs the deployment directory to be on a file system that can make
hard links. Most can; exFAT and some shared or network folders cannot. On one
that cannot, the restore stops before changing anything and says so.

- Both scripts run Orbit's engine inside the deployment, so the host needs
  Docker with Compose v2. Restore also needs `curl`, to wait for Orbit to
  answer; backup does not.

An unattended restore skips the typed `RESTORE` only when given both
switches, so that neither alone can replace your data:

```sh
ORBIT_NONINTERACTIVE_RESTORE=true bash scripts/restore.sh --yes backups/orbit-YYYYMMDD-HHMMSS.tar
```

`--yes` without the variable stops before Orbit is touched.
