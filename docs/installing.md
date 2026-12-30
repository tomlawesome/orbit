# Installing Orbit

How to install Orbit on a Linux machine, what the installer asks, and what
it sets up. Once it is running, [Running Orbit](operating.md) covers looking
after it, and [Upgrades and backups](upgrades-and-backups.md) covers updating
and backing up. [The installer's guarantees](installer-guarantees.md) list exactly
what each script promises.

## What you need

- A Linux machine with 64-bit x86 processors (amd64). Orbit's builds are
  made for amd64 only for now. The launcher itself also runs on arm64, but
  Orbit will not.
- Docker with Compose v2.
- `curl`, `openssl`, `tar`, `sha256sum` and `base64`, which most Linux
  systems already have.
- An HTTPS address for Orbit, served by a reverse proxy on that machine or
  in front of it.
- About 4 GiB of free memory for the malware scanner, on top of Orbit and
  its database.
- The install folder must be on a disk that can make hard links. A normal
  Linux disk can; FAT and exFAT drives and some network shares cannot. To
  move an existing install to another disk, see
  [Moving or renaming the deployment folder](operating.md#moving-or-renaming-the-deployment-folder).
  The backup folder must be on such a disk too. It is `backups/` in the
  install folder unless `ORBIT_BACKUP_DIR` names another.

Your reverse proxy must accept uploads a little larger than Orbit's document
limit. The limit is 50 MiB by default, and an administrator can change it
(up to 100 MiB) with "Largest document" under Administration → Documents. Mail has a
separate limit of its own, which the proxy never sees. Many proxies
refuse much smaller requests unless told otherwise, and a document over the
proxy's own limit fails with "413" before it reaches Orbit. Set the proxy a
little above the limit your administrator chooses: 51 MiB for the default,
or 101 MiB to cover every possible setting.

Bringing a household in from an Orbit archive that includes documents sends
a much larger request: the archive holds the whole household, so it can be
as large as the household document quota plus a little, about 5.1 GiB at the
default 5 GiB quota (`DOCUMENT_HOUSEHOLD_QUOTA_BYTES`). If you will import
archives, set the proxy to 5200 MiB instead (more if you raised the quota);
it covers every document setting too. An archive upload may take a long
time on a slow link; Orbit cuts it only if no data arrives for 30 seconds,
or if less than 30 KiB arrives in 30 seconds (about 1 KiB/s), so the proxy
should not cut a request that is still sending. Orbit stores the upload on
disk before it processes it, so a slow upload does not hold up anyone else's
archive; the 30-second stall rule still applies while it arrives. Once stored,
a restore can wait up to 10 minutes for its turn and is then processed in the
same request, so set the proxy's response timeout (nginx `proxy_read_timeout`,
for example) above 10 minutes plus the time a restore takes. With a shorter
one the browser shows a gateway error although the restore still finishes:
check the household before trying again.

- nginx: `client_max_body_size 51m;` (or `101m;`, or `5200m;`). Its default
  is 1 MB, so this setting is needed.
- Caddy: limits request bodies only if you set
  `request_body { max_size 51MiB }` (or `101MiB`, or `5200MiB`).
- Traefik: limits request bodies only if the buffering middleware sets
  `maxRequestBodyBytes` (53477376 is 51 MiB; 105906176 is 101 MiB;
  5452595200 is 5200 MiB).

If the document limit is raised later, raise the proxy setting to match.

Orbit sends its own Content-Security-Policy with every page, which tells the
browser where a page may load scripts, images and other content from. If your
proxy also sends one, the browser enforces both, and every page goes blank
unless the proxy's policy allows everything Orbit's does. That includes inline
scripts Orbit marks with a fresh nonce on each page, which a proxy cannot list
in advance. So the simplest rule is: send no policy of your own, or one with no
`script-src` (and no `default-src`) restriction. Do not make the proxy remove
Orbit's header.

Orbit also refuses to be shown inside another site's frame: every response
carries `X-Frame-Options: DENY`, and the policy on every page the server draws
says `frame-ancestors 'none'`. The three sign-in pages built ahead of time
(`/login`, `/logout`, `/auth/error`) carry their policy in the page itself,
where `frame-ancestors` has no effect, so the `X-Frame-Options` header covers
them. A proxy need not add either.

A page opened from a setup or reset link also answers `Referrer-Policy:
no-referrer`, so the browser never passes the link on to another address. If
your proxy sets that header itself, let Orbit's stand on `/setup/`.

## What runs where

Orbit runs as a few Docker containers on one machine. Your browser talks only
to the Orbit container, usually through your reverse proxy. The database and
the other helpers cannot be reached from the browser.

```mermaid
flowchart LR
    user["Browser or installed app"]
    proxy["Your reverse proxy"]
    orbit["orbit (the app and its background work)"]
    db[("orbit-postgres: database")]
    files[("Document volume, encrypted")]
    clamav["orbit-clamav: malware scanner"]
    tika["orbit-tika (optional): document text reader"]
    ollama["orbit-ollama: private AI model server, only where a deployment already runs one"]
    mail["Your mail servers (IMAP and SMTP)"]
    push["Browser push services"]
    oidc["Your identity provider (optional)"]

    user <-->|HTTPS| proxy
    proxy <-->|"port 3000"| orbit
    orbit <--> db
    orbit --> files
    orbit --> clamav
    orbit --> tika
    orbit --> ollama
    orbit <--> mail
    orbit --> push
    orbit <-.-> oidc
```

| Container | What it does | When it runs |
| --- | --- | --- |
| `orbit` | Orbit itself: the web app, plus the background work that sends reminders, processes documents and collects mail. | Always. |
| `orbit-postgres` | The database (PostgreSQL 18). | Always. |
| `orbit-clamav` | The malware scanner. Uploads are scanned before they are kept. | Unless you turn it off (on by default and recommended): the installer asks, and `scripts/configure.sh --set-scanner off` turns it off later. |
| `orbit-tika` | Reads the text in documents so Orbit can suggest an item's details. | Only with the Document processing profile, or on a deployment that already runs a local model with it. |
| `orbit-ollama` | A private AI model server on your own machine. | Only on a deployment that already runs a local model. The installer does not offer one: local models are not offered yet. |

Things worth knowing:

- Orbit listens on port `3000` by default. `ORBIT_PORT` changes the port and
  `ORBIT_BIND_ADDRESS` chooses which network address it listens on; see
  [Open Orbit](operating.md#open-orbit).
- Your documents are kept encrypted in one Docker volume, and the database is
  in another. A backup covers both:
  see [Upgrades and backups](upgrades-and-backups.md).
- The scanner, the text reader and the model server share a private network
  with Orbit. Of the three, only the scanner has a separate connection out,
  which it uses to update its malware signatures. None of them can reach
  the database.
- Orbit itself connects out to the mail servers you set up, to browser push
  services when people turn on alerts, and to your identity provider if you
  use one.

## Install

From an empty directory, run:

```bash
curl -fsSL https://raw.githubusercontent.com/tomlawesome/orbit/main/scripts/get-orbit.sh | bash
```

This one line downloads and checks the signed Orbit launcher before it runs
anything:

- it checks the release's signed manifest (the list of files that make up
  the release) against Orbit's public key;
- if `cosign` is installed, it also checks a second, independent signature,
  and refuses if that signature is missing;
- it checks every file it downloads against the checksum in the manifest.

Only once everything checks out does it start the launcher, which runs the
installer described below. It installs the newest stable release. To install
one particular release instead, put `ORBIT_VERSION=v0.3.0` (or another
version) in front of `bash`. [Installer guarantees](installer-guarantees.md)
says exactly what is checked (its `get-orbit.sh` section), and [Releasing](releasing.md) says how the
signatures are made.

Git is not needed and nothing is cloned. A deployment needs only the Compose
files, a few operator scripts and a published build of Orbit, not the source
code.

That line is for installing. To update later, run `./update.sh` in the Orbit
directory (it works from any directory too, as `/path/to/orbit/update.sh`):

```bash
./update.sh
```

It first updates itself: it downloads the newest `update.sh` from its one
fixed address on GitHub and, if that differs, replaces itself and runs the
new copy. If that download fails (no network, GitHub down), it says so and
stops without running anything; try again once the network is back. Then it
fetches the current `get-orbit.sh` from the same address as the line above
and runs it for that directory, so every check above still applies;
`ORBIT_VERSION=v0.3.0 ./update.sh` pins a release in the same way. Because
the installer's address lives only in `update.sh`, it keeps working even if
the installer moves ([Installer guarantees](installer-guarantees.md) records
the fixed address). A deployment installed before `update.sh` was shipped
does not have it yet; run the install line in its directory once, and choose
**Update**.

### What the installer asks

The installer shows a menu: Install, Update, Configure, Repair or Exit.
Configure is listed only when the directory already holds an Orbit.

- **Install** sets up a new Orbit in an empty directory. It first asks which
  profile you want: Standard (Orbit, its database and the malware scanner) or
  Document processing (adds a local document text reader), and whether to run
  the malware scanner. It then asks whether
  people will sign in with Orbit's own accounts only (the default) or also
  through an identity provider, an external sign-in service such as
  Authentik. With Orbit's own accounts, it needs only Orbit's public address.
  With an identity provider, it also needs the provider's address (the
  "issuer"), the client ID the provider gave you, and the client secret,
  which you type hidden. Nothing in the directory changes until you accept
  the final review screen.
- **Update** moves an existing Orbit to the new release. If the current
  settings are complete, it keeps them and your secrets as they are and does
  not ask for them again. It keeps the optional services and the scanner as
  they are, and from a terminal it shows a review screen and asks only
  whether to start the update. It takes and checks a backup first, and puts
  the old version back if the new one is not healthy: see
  [Upgrades and backups](upgrades-and-backups.md#update).
- **Configure** changes an existing Orbit's optional services and malware
  scanner. It asks two questions: the optional services (Standard or
  Document processing, the current choice marked; a deployment that already
  runs a local model can also keep it), then whether to run the scanner. It
  does not offer a local model. It then runs as an update: it shows a review
  screen, and when you accept, Orbit stops for a few minutes, a backup is
  taken and checked first, and Orbit starts with the new choices on the new
  release. When your answers change nothing, it says so and stops.
- **Repair** changes nothing. It tells you to run
  `bash scripts/repair.sh --check` to find what is wrong, then `--plan` to
  see what a repair would do.

When everything is running, the last screen shows Orbit's address, the
version, the exact build installed, the profile, and the commands for status
and logs. It then tells you two things to do next:

- Claim the new Orbit: the link that creates its first administrator is printed
  in the Orbit container's log. See
  [Claiming a fresh install](authentication.md#claiming-a-fresh-install).
- Export a recovery bundle, the only way back in if the document encryption
  key is ever lost. See
  [Exporting a recovery bundle](administrator-operations.md#exporting-a-recovery-bundle).

### What gets installed

The installer downloads Orbit from the release registry and records exactly
which build it downloaded, using the build's digest: a fingerprint that
identifies one build and nothing else. That fingerprint is written to
`.env-orbit`, and that build is what runs, so nothing can swap in a
different build behind your back.

The Compose files and operator scripts come out of that same build, so they
always match the version they came with. The directory ends up holding
`docker-compose.yml`, the extra Compose files `docker-compose.mail.yml`,
`docker-compose.kek-rotation.yml`, `docker-compose.no-document-key.yml` and
`docker-compose.scanner-off.yml`,
`.env-orbit.example`, `config/tika-config.json`, `update.sh` at the top of
the directory (the one file installed executable), the scripts in `scripts/`:
`configure.sh`, `backup.sh`, `restore.sh`, `repair.sh`,
`export-recovery-bundle.sh`, `import-recovery-bundle.sh`, `start-maintenance.sh`,
`end-maintenance.sh` and `installer-ui.sh`, your settings in `.env-orbit`, and your secrets in
`.orbit-secrets/`. Every update replaces these files with the new release's
copies, `update.sh` included.

The installer itself only fetches, checks and starts things. Everything that
reads or writes the directory — checking it is safe to install into, asking
your questions, writing the settings and secrets, and checking your sign-in
provider — runs inside that same build, in a short-lived container that is
removed when it finishes. If anything goes wrong before Orbit starts, it puts
the directory back exactly as it was.

The installer then generates four separate secrets: one for sign-in
sessions, the database password, the document encryption key, and the
private key for browser alerts. They live in `.orbit-secrets/`, readable only by
the user who ran the installer. Each container is given only the secret
files it needs; secret values never go into container environment
variables. Later runs keep the secrets you already have.

It reports success only once the database is healthy, Orbit's own health
check at `/api/health` says ready, the malware scanner is healthy, and each
optional service you chose answers its check.

If you cancel during the questions, or a run finds a setting that needs
attention, the installer puts its files back as they were and prints only
the names of the settings and what to do next. Run the install line again,
or fix the settings directly from the deployment directory:

```sh
bash scripts/configure.sh --init
bash scripts/configure.sh --set-oidc-secret
bash scripts/configure.sh --check
```

These commands run inside the Orbit image, so Docker must be running and
the image must be available, even for a one-line change. `configure.sh`
takes the image from `ORBIT_IMAGE` in your environment, or else from the
`ORBIT_IMAGE=` line the installer wrote to `.env-orbit`. If it finds neither
it stops with:

```text
Orbit configuration: No Orbit image to run configuration with. Set ORBIT_IMAGE to an immutable registry digest (or the local tag scripts/build-container.sh builds), or install with get-orbit.sh, which records it in .env-orbit.
```

To go on, set `ORBIT_IMAGE` to the build's registry digest and run the
command again. A digest that is not on this machine yet is pulled first.
Files `configure.sh` creates belong to the user who ran it.

### If an install fails

When a new install fails after it has started writing files, the installer
puts the directory back as it found it and removes the containers and
volumes it created. It deletes only the files it wrote itself: anything else
new in the directory, such as a note you saved there while it ran, is moved
into `orbit-install-backups/<date and time>/moved/`, and the installer
prints where. One exception: `.env-orbit` and `.orbit-secrets/` are
put back whole from the copy taken at the start, so an edit or a file added
inside them while the install ran is replaced, and the closing line says so
when the rollback finishes.
If it could not stop the containers, it keeps the files it wrote in that
dated folder's `engine/` instead, and prints one command to stop them; run
it, then install again.

`orbit-install-backups/` is not a backup of your Orbit data (that is what
`scripts/backup.sh` makes). It is readable only by you. A run removes its
own copy of your original files once they are put back, and its own dated
folder when that leaves it empty. Your own files that an install moved aside
(`moved/`, `engine/`) and the copy of your original files from an earlier run
(`originals/`) are never deleted; the installer names them and leaves them for
you. Undo copies from changes to an existing install (the SMTP and
configuration-migration copies, and Repair's credential checkpoint) are
removed once the change is confirmed, and an update lists any left by earlier
releases and removes them only when you say so. See guarantee 58 in the
[guarantee catalogue](installer-guarantees.md) for exactly what is and is not
removed. You can leave the folder there.

### If an update stops

An update writes down how far it has got before each step, in
`orbit-install-backups/<date and time>/update-record`, so an update stopped
part-way (a power cut, a reboot) is picked up by the next one. Run the
update again from the same folder. It reads the record and:

- **Stopped before its files were written** (during or before its backup):
  it sets the record aside, says so, and starts afresh with a new backup:
  `Orbit installer: an earlier update in this folder did not finish; its record is kept as <path>.`
- **Stopped after its files were written:** it carries that update on. It
  takes no new backup, because the stopped update's backup is still the way
  back, and says so first:
  `Orbit installer: Continuing the update to v0.3.11 that stopped on 27 November 2026, 10:15; its backup /srv/orbit/backups/orbit-20261127-101500.tar is the way back.`
  From a terminal the review screen has a **Backup** line naming that file
  and when it was taken, and asks **Carry on with the update?** Look at the
  time: putting the old version back would take the data back to that
  moment, so anything Orbit stored since would be lost. No leaves it
  unfinished, with nothing changed, to carry on next time:
  `Orbit installer: the update to <version> is still unfinished. Run the update again to carry on with it; its backup <path> is still the way back.`
  The next line says what happens if this run fails:
  `Orbit installer: if this run fails, that backup is restored only after a yes: typed at the terminal, or ORBIT_FINISH_ROLLBACK=yes set beforehand. Restoring it loses anything Orbit stored after 27 November 2026, 10:15.`
  The update then starts Orbit and checks its health. If it fails or is
  not healthy once the stopped update's new version had been started, it
  does not put the old version back by itself, because that backup was
  taken by an earlier run: from a terminal it names the backup and its time
  and asks **Put the previous version back and restore that backup?**, and
  only `yes` does. Anything else, no terminal, or a stop (Ctrl-C, a closed terminal) leaves
  everything as it stands, the new version's files and containers in
  place, and says so; run the update again to carry on. Setting
  `ORBIT_FINISH_ROLLBACK=yes` beforehand is the yes without asking, also
  for a stop. If the stopped update had not yet started the new version,
  a failure puts the old files back as any update does, with no question
  and no restore.
- **A newer release has come out since:** it does not switch to it in the
  middle. It prints the command that finishes the stopped update, for
  example `ORBIT_VERSION=v0.3.11 ./update.sh`; run that, then update again
  for the newer release.
- **The stopped update was putting the old version back:** it finishes
  that, and does not update. If it has to restore the update's backup
  again, it first names the backup and when it was taken, and asks
  **Finish putting the previous version back?** Only `yes` goes on;
  anything else changes nothing. With no terminal it cannot ask: it changes
  nothing and prints `ORBIT_FINISH_ROLLBACK=yes ./update.sh`, the command
  that says yes. `ORBIT_FINISH_ROLLBACK=yes` has one meaning wherever it is
  set: the installer may restore a backup an earlier run took. If a restore of the backup is still unfinished, it changes
  nothing and says to run `bash scripts/restore.sh --recover` first. Do not
  start Orbit by hand in the meantime. Once the old version is back, run the
  update again for the new one. See
  [Go back after a failed update](upgrades-and-backups.md#go-back-after-a-failed-update).
- **Another update is still running in the folder:** it changes nothing and
  names that process; wait for it to finish.
- **The stopped update was writing its files, or left something that does
  not match its record:** it changes nothing and sends you to Repair,
  `bash scripts/repair.sh --check`.

While an update is unfinished, Repair reports `update-unfinished` and says
what to run, and makes no change of its own except two: putting back the
files of an update that was stopped while writing them, and removing the
staging folder of an update that was stopped while copying the originals,
before it changed any file.

While an interrupted rollback still has the backup to restore, the folder
holds `.orbit-install-staging.rollback`, a "do not start" guard with a
`README.txt` that says so. Leave it: the update removes it once the backup
is restored. Repair from the old version obeys it and does not start Orbit.

An update made by an installer older than this release kept no record. If it
stopped before the containers were replaced, the next run may refuse because
the running build differs from `ORBIT_IMAGE`. Then start the deployment again
from its folder, and run the update again.

An update that stops with `update-preflight: blocked` before anything was
changed is waiting for the running version to finish preparing its data; see
[The database is checked before anything changes](upgrades-and-backups.md#the-database-is-checked-before-anything-changes).

## Logged and unattended runs

The options in this section belong to `install.sh`, the installer script
the launcher runs for you. Running `install.sh` on its own is not a
supported way to install (see [Releasing](releasing.md)); the options are
listed for automated and test runs. Add `--plain` for output with no screen drawing, one line at
a time, safe for logs and pipes. Name the action with `--install`,
`--update` or `--repair`; with none, it installs into an empty directory and
updates a directory that already holds Orbit. `--install` accepts only an
empty directory (or a prepared one, below); `--update` accepts only a
directory that already holds Orbit.

`--simulate` (with `--plain` if you like) is a rehearsal. It shows the same
menus, questions and example success and failure screens, using clearly
labelled made-up values. It does not read or change the directory, and it
never contacts Docker, a registry or an identity provider. It cannot be
combined with `--install`, `--update` or `--repair`.

### Installing with no questions

For an unattended install, the directory must already hold a complete
`.env-orbit` and, optionally, an `.orbit-secrets/` directory, and nothing
else. Before it downloads anything, the installer checks that:

- `.env-orbit` is a plain file (not a symlink) with permissions `0600`;
- `.orbit-secrets/`, if it is there, is a real directory (not a symlink)
  with permissions `0700`, and every file inside it is a plain, non-empty
  file with permissions `0600`;
- if `.env-orbit` sets `ORBIT_AUTH_OIDC=true` (people sign in through an
  identity provider), `.orbit-secrets/oidc-client-secret` exists. With
  Orbit's own accounts only, `.env-orbit` on its own is enough: the
  installer creates `.orbit-secrets/` and generates the other secrets.
  The exception is an `.env-orbit` that still names
  `OIDC_CLIENT_SECRET_FILE` (kept when SSO is switched off): then the
  secret file must be there too, or the install stops and changes nothing;
- `.env-orbit` passes `bash scripts/configure.sh --check`.

Anything else is refused before Docker or any download starts: extra files,
symlinks, empty files, looser permissions, a setting that still needs
attention, an invalid callback address, or an optional group of settings
that is only half filled in. If the configuration check, the identity
provider lookup or the Compose check then fails, your files are left exactly
as they were.
