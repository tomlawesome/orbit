# Testing Orbit

Orbit's tests are in separate layers, so quick feedback does not depend on
Docker, while anything that claims something about the database or an HTTP
boundary is checked against real services.

## Commands

Three runners, and a check lives in the cheapest one that proves it
([ADR-0039](adr/0039-three-test-runners-cheapest-that-proves-it.md)):

- **Vitest** (`pnpm test`, below) proves logic and server behaviour with no
  browser and no Docker.
- **The rig** proves front-end behaviour in a real browser against the fixture
  app, with no database, identity provider or mail: `pnpm --filter orbit-web rig`
  (Chromium desktop and phone), `rig:firefox`, `rig:webkit` (desktop and phone;
  `rig:webkit:desktop` and `rig:webkit:phone` run one each, as CI does)
  and `rig:all` (all five). Its specs are in `web/tests/rig/`; the visual gate
  (package script `fidelity`) and its WebKit twin (`fidelity:webkit`) share its
  config; neither is a CI job now, the rig jobs run them.
- **The stack** proves the real thing end to end, with the database, sign-in
  and mail: `scripts/test-frontend.sh` against a running instance, or
  `scripts/test-e2e-local.sh` with a disposable stack. It runs Chromium; WebKit
  only the sign-in sliver in `tests/e2e/webkit-sliver-specs.txt`; Firefox not
  at all (`ORBIT_E2E_ENGINES=firefox` says so and exits 0).

- `pnpm test` runs the fast unit and domain suite. It does not need Docker.
- `pnpm test:integration` starts one throwaway PostgreSQL 18 Alpine container
  on a random loopback port, applies every migration, runs the PostgreSQL and
  API integration suite, and removes that exact container whether the run
  passes, fails or is interrupted. The container image is the official one,
  pinned by digest (a fingerprint that names one exact image, so a moved tag
  cannot change what the tests run against).
- `pnpm test:e2e` runs browser tests against an application that is already
  running.
- `pnpm test:coverage` produces V8 coverage for the fast suite, for
  information only. CI measures the coverage floors in `fast_coverage`, from
  the merged coverage blobs of the node chunk jobs (`test:node:*` in
  `ci/chunks-jobs.yml`, #1933, #2128); a local run is unsharded and
  unchanged.

The integration command needs Docker to be running. It never touches the
developer's own Orbit database, containers or volumes. Every run makes up a
unique container, database name, user and fake password, so repeated and
concurrent runs cannot share state. Test fixtures use only `example.invalid`
identities and made-up records. They never contact an OIDC provider, and they
add no way to skip real sign-in.

## Integration fixture contract

Integration fixtures create only the records a test needs, using the real
PostgreSQL schema: users, preferences, external identities, sessions,
households, owner and member memberships, sections, items and visible
document metadata. Sessions are created through the production session code,
and tests use the production cookie name and the production CSRF check (the
check that a request came from Orbit's own pages, not another site). Route
tests call the engine's real route handlers (`src/server/http/routes/`) with a
request event (`tests/integration/support/request-event.ts`), not a development
server or a mocked authorisation boundary.

The first examples cover a saved `household.update` workspace change, CSRF
rejection before anything changes, and household-scoped document listing with
an outsider response that reveals nothing. Uploading, parsing, scanning and
encrypting document bytes belong to higher test layers.

The PostgreSQL integration layer also holds a saved authorisation matrix. It
covers malformed, expired and disabled sessions; live membership removal;
workspace, household and lifecycle routes; denial of document list, download,
delete and restore; portable archive ownership and non-disclosure; and
administrator operations. For each denied request it asserts the bounded
error contract, a `no-store` response, an unchanged target and, where the
request would have changed something, an unchanged audit trail.

## Writing a migration: generate, then read the SQL

The migration history starts at one baseline, `drizzle/0000_baseline.sql`,
with its snapshot `drizzle/meta/0000_snapshot.json` (#1403); later migrations
follow it, each with its own snapshot. `pnpm db:generate` works again:
drizzle-kit compares `src/db/schema.ts` with the newest snapshot and writes
the difference.

1. Change `src/db/schema.ts`, then run `pnpm db:generate`. It writes
   `drizzle/NNNN_name.sql`, a new snapshot and a journal entry. Run it once
   more: on an unchanged schema it must write nothing.
2. **Read the generated SQL before anything else.** drizzle-kit guesses at
   renames (it may offer a drop and an add where you meant a rename) and
   writes only what the schema file says. A `DEFAULT`, `CHECK` or index that
   the schema does not declare is invisible to it. Edit the file by hand where
   it is wrong, and add a `DO $$ ... END $$` block only when existing rows must
   be changed, deliberately and auditably.
3. Update `tests/integration/support/migration-fixture.ts` for whatever the
   migration changes:
   - New or changed columns go in `EXPECTED_TABLE_COLUMNS` (kept sorted; the
     module sorts every entry once at load).
   - New indexes go in `EXPECTED_INDEXES`, constraints (primary key, unique,
     foreign key) in `EXPECTED_CONSTRAINTS`, and new enum labels in
     `EXPECTED_ENUMS`.
   - Everything here is compared word for word with `readSchemaContract` in
     `tests/integration/migrations.test.ts`, so a mismatch in either
     direction fails that test rather than passing quietly.
4. A migration that can fail on existing data needs a test that applies the
   migrations before it, adds the offending row, then applies it and checks the
   failure message and that nothing was recorded (`runMigrationsWithActionableError`
   and `createInvalidMigrationDirectory` in `migration-fixture.ts` are the
   helpers to start from).

The journal-integrity and drift checks hash the `.sql` files themselves, so
there is nothing to regenerate by hand: never edit a migration that has been
applied; add a new one.

### After the 0.3 squash: recreate your database

The history `0000`-`0057` was replaced by `0000_baseline` (#1403). A database
built from the old history records the old migrations, so the integrity check
refuses it ("applied migration 1 of <N> does not match 0000_baseline; this database was
migrated by a different build"). Every dev and CI
database built before the squash must be recreated (drop it and run
`pnpm db:migrate`, or remove the compose volume). Nobody runs Orbit yet, so
there is no upgrade path and none is needed.

## CI relationship

Merge requests into `dev` and pushes to `dev` run:

- lint, type checking and the complete unit suite;
- the source secret scan;
- the licence-policy check over the whole installed dependency tree;
- PostgreSQL integration;
- the container build, then `acceptance` (the deployment asset set, the
  confined document processor and the installer checks) and the recovery
  journeys (`repair_journeys`) against that build.

The nine browser jobs run elsewhere (#1412). They are the stack suite in
two jobs side by side -- `smoke` in Chromium, desktop and phone, in two chunks
with a stack each (#2166), and
`smoke_webkit` running the WebKit sign-in sliver, desktop and phone in two chunks
with a stack each (#1192, #2165, ADR-0039 section 4) -- plus `smoke_local_only` and
the rig on the no-Docker runners (#1615): `rig_chromium` (journeys on desktop
and phone), `rig_firefox` (desktop), `rig_webkit` (desktop) and
`rig_webkit_phone` (phone, one test at a time, #2089), each a set of
`parallel:` shards (3, 2, 4 and 5; #1546). `film_webkit` (the phone
film, #1692) also runs there, in 2 shards; it is a job of its own, split out of
`rig_webkit`, not a rig job (ADR-0042). So does `screens_chromium` (the pixel
screens, three chunks of one worker each, #2163), split out of `rig_chromium` (#1546). The tap-floor measurement is
`pocket_measure`, nightly only. They run every night on `dev` when `dev` has moved since the last
nightly run, and a red night opens an issue; at promotion, meaning the merge
requests into `preview` and `main` and pushes to `preview` and `hotfix/*`
branches; in a pipeline started by hand on `dev` (on any other working branch
the smoke jobs wait to be started by hand); and on a merge request into `dev`
labelled `ci: acceptance`, in a pipeline started on the merge request after
the label is added (#1514). A merge request into `dev` without that label,
and every push to `dev`, run none of them. The exception is `rig_chromium`,
`rig_firefox`, `rig_webkit`, `rig_webkit_phone` and `film_webkit`: they run nightly and nowhere
else, and nothing that publishes waits on them (owner answer 125, #1763).

CodeQL runs separately on the GitHub mirror.

Every push to protected `preview` (or a `hotfix/**` branch) runs the whole
path: source policy, PostgreSQL, the exact image, browser, security, recovery,
installer and publication. A merge to `main` checks the already-tested preview
digest, its embedded identity and its attestations (the signed proofs of what
it passed) without rebuilding it.

When selected, two integration runs at the same time prove that independent
runs share no PostgreSQL state or Docker resources. The command is still
usable as a single isolated run during local development.

If Docker is unavailable, the command fails with a clear message. If a run is
interrupted, look only at the uniquely named `orbit-integration-*` container
the run reported; do not use broad Docker prune or delete commands.

## What the accessibility checks cover

The `smoke` and `smoke_webkit` jobs run the
Playwright suite in `tests/e2e/` against the production container just built,
with the throwaway OIDC profile. In CI the suite runs on desktop Chromium and
mobile Chromium (a Pixel 7 profile) in `smoke`, and desktop WebKit (Safari)
and mobile WebKit (an iPhone 15 profile) in `smoke_webkit`,
which runs only the sign-in sliver
(`tests/e2e/webkit-sliver-specs.txt`); Firefox runs the rig instead
(`rig_firefox`, ADR-0039 section 4, #1615). The two Chromium projects cover both of Orbit's
layouts, and Firefox and WebKit repeat them on their own engines (#1183,
#1192). The maintenance-window spec runs once per project, after the rest,
one project at a time, for the Chromium and Firefox projects only -- WebKit
has no maintenance pass of its own yet. Locally, `scripts/test-e2e-local.sh`
runs all five unless told otherwise; `ORBIT_E2E_ENGINES=chromium`, `=firefox`
or `=webkit` picks one engine the way the jobs do, and
`ORBIT_E2E_WEBKIT_DEVICES=desktop` or `=mobile` narrows WebKit to
one device. On the development host the
WebKit projects run inside the CI Playwright image rather than on the host,
which lacks WebKit's system packages (#1235). The automated checks are
deliberately representative, not device certification:

| Contract | Automated evidence |
| --- | --- |
| WCAG A/AA | `web/tests/rig/v19-axe-sweep.spec.js` runs Axe over every signed-in route in both layouts; `web/tests/rig/signed-out.spec.js` covers the sign-in door, and `web/tests/rig/v19-first-run-door.spec.js` its first-run cards. |
| Keyboard and focus | `web/tests/rig/v19-keyboard.spec.js` and `web/tests/rig/v19-keyboard-pocket.spec.js` drive the core journeys by keyboard alone on desktop and mobile; the real sign-in and sign-out are walked by the stack's own sign-in specs. |
| Screen reader | `web/tests/rig/v19-screen-reader.spec.js` reads back what the browser's accessibility engine would announce on every core-journey screen, and writes the raw ARIA tree to `web/test-results/playwright/aria/<route>--<project>.txt` for a person to read. |
| Charts | `web/tests/rig/v19-chart-accessibility.spec.js` checks the home dial is a labelled group with a named link per body, and that nothing focusable inside it is unnamed. |
| Reduced motion | `web/tests/rig/v19-reduced-motion.spec.js` checks that `prefers-reduced-motion` and no-JS both fall back to the plain list. |
| Responsive layout | `web/tests/rig/v19-layout-and-themes.spec.js` opens every signed-in screen at 1440×900, 820×1180 and 412×915 and checks the page never scrolls sideways, every visible control sits inside the screen and is not cut off, and Axe finds nothing at that size. |
| Colour and theme packs | The same spec runs Axe over every screen in every theme pack other than the default (which `web/tests/rig/v19-axe-sweep.spec.js` covers), in both layouts, after confirming the pack is the one drawn. Text size is not checked: Orbit stores the setting but no v19 screen applies it yet. |
| Feedback and recovery | `web/tests/rig/v19-feedback-recovery.spec.js` makes things fail on purpose: a save on `/create` with no connection, a mail suggestion whose approval fails (item view and `/inbox`), a household deletion request that fails, and a document picked on `/create`. Each checks the message reaches a screen reader, focus is not dropped, and the same act works by keyboard once the fault is gone. |

Where one of these checks has found a real fault in Orbit, the test is
marked `test.fail` with the fault named in it, so it stays visible and turns
red the day the fault is fixed and the mark is still there.
Where a fault shows only sometimes on one browser, `test.fail` would pass or
fail by chance, so that check is marked `test.fixme` on that browser with the
fault named instead. Today that is the dropped-focus fault in
`web/tests/rig/v19-feedback-recovery.spec.js` on Firefox.

Fixtures use throwaway made-up households, items, documents and mailbox
metadata. The Playwright trace is kept only on the first retry. Checks on
real devices and with real assistive technology are still part of release
acceptance and are not implied by the automated Chromium, Firefox and WebKit
evidence.

## Local development

### Requirements

- Node.js 22, the version Orbit's image runs
- pnpm, at the version `package.json` pins under `packageManager`
- PostgreSQL 18, or Docker for the database only

### Start the development stack

```sh
pnpm install
bash scripts/build-container.sh
ORBIT_IMAGE="orbit-local:$(git rev-parse --short=12 HEAD)" bash scripts/configure.sh
pnpm db:migrate
pnpm --filter orbit-web dev
```

`configure.sh` runs inside the Orbit image, so the image has to exist first:
`build-container.sh` builds it as `orbit-local:<12-character commit>`, and
`configure.sh` records that tag in `.env-orbit`. To use a published image
instead, skip the build and set `ORBIT_IMAGE` to its digest.

The last command starts the development server for the app under `web/`;
the repository root has no `dev` script of its own.

To run only PostgreSQL in Docker:

```sh
docker compose -p <your-dev-name> --env-file .env-orbit up -d orbit-db
```

Give it a project name of your own with `-p`; without one the command attaches
to your real deployment's containers and data (see [Local traps](#local-traps)).

The default host and database settings in `.env-orbit.example` use the same
generated PostgreSQL password file as the container.

### Quality checks

```sh
bash scripts/test-backend.sh
pnpm test:coverage
bash scripts/test-frontend.sh
bash scripts/test-all.sh
```

Run one full suite at a time: the host is shared, and two full runs at once
push each other past the 5 s test timeout. Without `CI` set, Vitest runs at
most `min(8, max(1, floor(availableParallelism / 2)))` workers, half the CPUs
and never more than 8 (#1864). `ORBIT_TEST_WORKERS=<1 to 64>` replaces that cap
in any environment, and a bad value stops the run at config load; an explicit
`--maxWorkers` wins over both. In CI, each node and docker chunk job
(`ci/chunks-jobs.yml`, #2128) sets `ORBIT_TEST_WORKERS` from
`CHUNK_TEST_WORKERS`, a number below its lane's CPU count, so a job does not
take every CPU on a shared runner; other CI jobs set no cap. Before a full run,
`scripts/test-backend.sh` prints a load warning when the 1-minute load average
is above the CPU count. A failure that is only a timeout, seen under that
warning, is re-run once the host is quiet, not trusted.

The frontend script targets `http://127.0.0.1:3000` by default; set
`PLAYWRIGHT_BASE_URL` to test another non-production deployment. Use
`ORBIT_SKIP_E2E=true bash scripts/test-all.sh` for the fast static and unit
suite when no browser target is running.

The authenticated acceptance checks use a separate Compose overlay with a
disposable local OIDC provider. It performs discovery, PKCE, code exchange and
signed ID-token validation; it does not add an Orbit sign-in bypass. Run it only
against disposable data.

`bash scripts/test-e2e-local.sh` is the safe default: it brings up this same
overlay, plus the mail overlay, under an isolated Compose project derived from
this worktree and process (so it can never collide with a real deployment or
another concurrent run on the same host), waits for health, runs the browser
suite, and guarantees teardown, all mirroring the acceptance stage of the
container-validation workflow:

```sh
bash scripts/test-e2e-local.sh
bash scripts/test-e2e-local.sh --spec tests/e2e/v19-mail-review.spec.ts --project mobile-chromium
```

Re-running one failing spec need not pay for a fresh build and start each
time: `--keep` leaves the stack up, and a later `--reuse PROJECT` (the
project name that run's startup log line names) skips straight to Playwright
against it. `--reuse` identifies and health-checks that stack itself --
never assumes it is still healthy, and never tears it down:

```sh
bash scripts/test-e2e-local.sh --keep
# ... a spec fails; fix it, then:
bash scripts/test-e2e-local.sh --reuse <project> --spec tests/e2e/v19-mail-review.spec.ts
```

If you run the Compose commands by hand (for example to inspect a stack
between steps), always pass an isolating `-p`, or you can silently attach to
your real deployment's containers and data. `docker-compose.yml`'s
`name: orbit` and `.env-orbit`'s `COMPOSE_PROJECT_NAME` both default to the
same project name a real deployment uses, from any checkout, so a bare
`--env-file .env-orbit` command with no `-p` reuses that deployment's
containers and named volumes instead of creating its own. [Local traps](#local-traps)
documents this one, and issue #536 hit it for real. The `--keep` output prints the
exact teardown line to use:

```sh
docker compose -p orbit-acceptance-local --env-file .env-orbit -f docker-compose.yml -f compose/docker-compose.acceptance.yml up --build --wait
ORBIT_ACCEPTANCE_OIDC=true bash scripts/test-frontend.sh
docker compose -p orbit-acceptance-local --env-file .env-orbit -f docker-compose.yml -f compose/docker-compose.acceptance.yml down --volumes --remove-orphans
```

`scripts/compose-isolation-preflight.sh` is the scripted version of the same
check: source it and call `resolve_compose_project` and
`compose_isolation_preflight` before an `up`, and it refuses -- naming the
resolved project and the safe `-p` alternative -- when that project already
has containers running.

Install Playwright's local Chromium build once, then repeat browser tests
without using an AI service:

```sh
bash scripts/install-test-browser.sh
bash scripts/test-frontend.sh
```

Playwright verifies signed-out privacy in desktop and mobile Chromium and
uses the disposable OIDC profile for authenticated household-lifecycle
acceptance. Coverage is diagnostic while the database/API integration baseline
is established; it is not an arbitrary release percentage.

Every corpus committed to the repository is invented — real paperwork must
never be committed. If you want to know how extraction does against your own
real documents, [private local evaluation](private-eval.md) runs
entirely on your machine, against a directory you choose outside the repo,
and prints only per-field and overall scores; it structurally refuses to run
against anything inside the repository and never prints document content.

The [v1 charter](v1-charter.md) defines the supported release,
[architecture and ADRs](architecture.md) record durable system decisions,
and the [quality strategy](quality-strategy.md) defines test and CI
evidence. GitHub milestones and issues own delivery status. Product directions
outside the stable contract remain in the
[feature register](feature-register.md).

## Waiting in tests (#2039)

Tests wait on what they wait for, never on time, and state no limit of their
own: the test's timeout ends a hung wait.

- Vitest and node scripts: `until(label, condition, { unless })` from
  `scripts/test-wait.mjs` polls until the condition is truthy and names the
  label if the test dies waiting; `holds(() => expect(...))` turns an
  assertion into a condition; `nextTurn()` is one event-loop yield. Stack
  specs use `tests/e2e/support/until.ts`, the rig uses Playwright's own
  `expect(...)` and locator waits (`web/tests/rig/README.md`).
- Not `setTimeout` or `setInterval`, `page.waitForTimeout`, `Atomics.wait`,
  `sleep` in shell text, or `vi.waitFor`/`vi.waitUntil` (their own 1 s default is
  a limit), and no clock read in a loop or an `expect`. `eslint.config.mjs` and
  `scripts/ci/check-shell-sleep.mjs` refuse them, with no suppressions file.
- `until()` cannot run under `vi.useFakeTimers()` (its poll uses the faked
  `setTimeout`); see the header of `scripts/test-wait.mjs` for the file-local
  real-`setImmediate` turn.

To let one line through, where the timer or the limit is the thing under test,
put the reason on the line above and nothing else:

    // eslint-disable-next-line no-restricted-syntax -- <why this line must wait on real time>
    // shell-sleep-ok -- <why> (for `sleep` in shell text; `#` inside shell)

A disable with no reason after `--` is itself an error. A reviewer must be
able to check the reason from the line.

## Local harnesses

Check this list before building a test rig or handing a check to the owner.
Each script's own header holds its full usage.

| Script | What it does |
| --- | --- |
| `scripts/test-all.sh` | `test-backend.sh`, then `test-frontend.sh` (Playwright against a running instance; `ORBIT_SKIP_E2E=true` skips it). |
| `scripts/test-backend.sh` | Static analysis and the fast Vitest suite. |
| `scripts/test-frontend.sh` | Playwright against a running instance. It leaves out tests tagged `@quarantine` (flaky at three sightings, agent-infra#30), which `--quarantine` runs on their own: CI's browser jobs and the rig jobs (`rig_chromium`, `rig_firefox`, `rig_webkit`, `rig_webkit_phone`, `film_webkit`) run their quarantined tests after the gate; a failure there marks the job "passed with warnings" (exit 3, the only failure it allows; #1447), and a run so marked is not reused. In a file that runs in serial order, the tests after a quarantined one usually use its state, so they are tagged too and move with it. |
| `pnpm --filter orbit-web rig` | The rig (#1614, ADR-0039): browser specs in `web/tests/rig/` against the fixture app, in parallel (`ORBIT_RIG_WORKERS`, default half the CPUs, at least two). `rig` is Chromium desktop and phone; `rig:firefox` and `rig:webkit` (desktop and phone; `rig:webkit:desktop` and `rig:webkit:phone` one each) are their own commands, as WebKit needs the CI Playwright image on this host; `rig:all` runs all five. |
| `pnpm --filter orbit-web fidelity` | The v19 visual gate: stands up the adapter-node build and the mockup host, compares every screen in `SCREENS` against the committed baselines. In CI it runs as `screens_chromium` (it left `rig_chromium` in #1546), in three chunks, repeating a failed test once (#2163), pinned to the Playwright image the baselines were proven against; run it locally the same way if a diff disagrees. |
| `scripts/test-integration.mjs` | Integration suite against a real database. |
| `scripts/test-e2e-local.sh` | Local stack with disposable OIDC and GreenMail sidecars, then Playwright. `--profile local-only` swaps them for an Orbit with no identity provider and runs the short list in `tests/e2e/local-only-specs.txt`, which is what CI's `smoke_local_only` runs too (#916). `--reuse PROJECT` skips the build and `compose up` and runs Playwright against a stack a prior `--keep` run left up, identified by Compose's project/service labels and health-checked first; it never tears that stack down (#947). `--ci-cap` adds the cpu/memory overlay CI's acceptance stack runs under, so a local timing measurement transfers; off by default because an uncapped stack is the faster loop (#1080). **WebKit runs on this host only inside the CI Playwright image** (`mcr.microsoft.com/playwright:v1.63.0-noble`, already pulled): the host lacks WebKit's system packages, and that is not a reason to leave the check to a pipeline. The script does this itself for any run that includes a WebKit project (#1235); `--project desktop-webkit --spec <file>` with `--reuse` runs one file in WebKit alone. A change to a WebKit-affected e2e test is run locally on both WebKit projects before it is pushed; the pipeline is the second check, not the first (owner, 2026-10-06). |
| `scripts/test-install-acceptance.sh` | Real fresh install to a healthy `/api/health`, asserting `docs/installer-guarantees.md`; OIDC discovery is a fixture, so no provider credentials are needed. |
| `scripts/test-install-bootstrap.sh` | The direct bootstrap path (not a supported install entry since ADR-0031's 2026-10-04 amendment; `get-orbit.sh` is): fetches `install.sh` over the network from a branch, pipes it to bash, and proves the channel tag resolved to the digest the registry serves right now. Real network and registry; only OIDC discovery is redirected, to the `tests/oidc` sidecar. Non-interactive path only; `--red` proves the digest assertion fires. Runs two ways (#724): weekly, via the `install_bootstrap` job in `.gitlab-ci.yml` (maintenance stage, `INSTALL_BOOTSTRAP=true`), `--red` then the green run in that one job; and green-only, via `verify_bootstrap` in `.github/workflows/publish-from-gitlab.yml`, right after that workflow's `publish` job moves GHCR's `preview` tag, the publication path that can actually invalidate what the harness asserts. |
| `scripts/test-backup-restore.sh` | Backup and restore acceptance drill. Locally run it with `--own-stack`: it builds the working tree, installs a throwaway deployment (Compose project `orbit-backup-drill`) and removes it on every exit (#1273). Needs a host with no Orbit stack and no `*orbit-db-data` volume. With `--own-stack` it also uploads a real document through the app (`scripts/ci/upgrade-seed.sh seed`) and downloads it after every restore the drill expects to succeed and after the recovery-bundle import, so a document is proved to decrypt (#1199); needs `jq`. Without the flag it borrows the deployment `.env-orbit` names and never removes it; that path needs a deployment already running, which CI does not start. `--list-scenarios` prints the names of its scenarios, `--group 1/2` or `--group 2/2` runs one half of them, and the log gives each one's seconds. CI's nightly `backup_drill` job runs it with `--own-stack` in two chunks, one group each, on the image `build_image` built (`ORBIT_BACKUP_DRILL_IMAGE`) instead of building its own (#1927, #2167; the borrowed path was #1241's). |
| `scripts/test-repair-journeys.sh` | Live repair journeys: installs a real stack, breaks it, and proves `repair.sh` recovers it (`--list` shows the journeys, and any still absent). The last, `exact-image-prior-version` (#680), tears that stack down and installs the newest published release with its own installer, then repairs, backs up and restores it with this checkout's `repair.sh`, `backup.sh` and `restore.sh`; it needs github.com and ghcr.io, and `--journey exact-image-prior-version` runs it alone without building an image. |
| `scripts/test-malware-scanner.sh` | ClamAV detection. |
| `scripts/test-scanner-container.sh` | By hand, not in CI: the ClamAV service from `docker-compose.yml` on its own, under its own names. Proves the container comes back when clamd is killed, keeps running when the updater dies, starts offline and stops quickly (#2123). Offline and without pulling; `--online` adds the first download into an emptied volume. |
| `scripts/test-secret-scan.sh` | Proves the `gitleaks` CI job's full-history scan fires: plants a synthetic secret in a throwaway `mktemp -d` git repo (never committed to Orbit) and asserts detection and redaction. |
| `scripts/test-tika-processor.mjs` | Tika document extraction. |
| `scripts/installer-simulation.sh` | Installer command centre UI, no Docker. |
| `scripts/install-test-browser.sh` | One-time headless browser download. |
| `scripts/preview-lane-preflight.sh` | Preview-lane preflight checks. |
| `scripts/validate-compose-config.sh` | Compose configuration validation. |
| `scripts/ci/*.sh` | The container validation sequence, one script per workflow step, so GitHub Actions and the GitLab pipeline run the same checks rather than two paraphrases of them (#801). Inputs are environment variables; `$GITHUB_OUTPUT` and `$GITHUB_ENV` are written only when set. |
| `scripts/acceptance-mailbox.mjs` | Mailbox acceptance record for a digest. |
| `scripts/sidecar-pins.mjs` | Sidecar pin freshness: `check` reports drift between compose and policy, a moved tag, and stale packages inside a current pin (`--offline` is the drift axis alone, `--red` proves it fires); `sync` re-pins both places after a Renovate bump (move the pin first; it skips a pin whose manifest is not in the tag's current index). |
| `scripts/check-rolldown-jsdoc-trap.mjs` | Flags a JSDoc comment inside a `{#snippet}` parameter list, or inside a multi-line comma-separated parameter/argument list, before it reaches rolldown's own opaque parse crash on the production build (#782). `pnpm --filter orbit-web repro:782` drives the real crash against throwaway fixtures in `web/tests/rolldown-repro/` (slow, not wired into the fast suite). |
| `scripts/ci/prove-content-id.sh` | ADR-0028 section 6's proof (#1060 slice 2): three image builds showing that the same tree on two commits gives one image content ID and that a changed `src/` file gives another. By hand or as a manual job, never in an ordinary pipeline, because it builds the image three times. |
| `scripts/ci/repin-base-image.sh` | Base image freshness (#708): compares the Dockerfile pin to ai/orbit-base-image's published-digest.txt artifact and, on a mismatch, re-pins every location and opens a merge request; `--red` proves the comparison fires, `--dry-run` stops before any commit, push or merge-request call. Its header holds the job-token and Renovate arrangement. |
| `scripts/cleanup-stacks.sh` | Lists every `orbit*` Compose project on the host, marked running or stale (containers, volumes, networks, stopped and profile ones included, and networks left with no container). `--remove` tears down only stale projects and skips any with a running container, since other sessions share the host; `--project NAME --remove` removes that one even if running, `--remove --all` removes running ones too. Also removes unused `orbit-local`, `orbit-vapid-bootstrap` and `orbit-acceptance-local` images over a day old (not with `--project`). Keeps `orbit-ollama` and its model volume unless `--include-ollama`. Containers Compose did not create are listed, never removed (#1241). |
| `scripts/dev/test-bed.sh` | The demo and owner-review bed (#1241); see its header. |
| `scripts/corpus/stages-rerun.sh '<command>'` | Runs one command inside a Node container on the document-processing network, for eval runs that ask the model. See [Extraction method](extraction-method.md). |

## Exact-image mailbox acceptance

This procedure moved here from
[Administrator operations](administrator-operations.md#mailbox-provider-operation).
The mailbox (IMAP) password is not a mounted file: it is entered on the
administration screen and stored encrypted in the database, and so is the
sending password (the Sending part of Administration → Mail, #1629). The deprecated
`SMTP_*` lines and `.orbit-secrets/smtp-password` are only read once, to copy
an older install's set into Sending.

Acceptance against a real provider is release evidence, not an ordinary CI
secret. Use provider identities set aside for it, keep their credentials only
in the administration screen (Mailbox and Sending under Mail), and deploy the exact build under test by its
digest (the fingerprint that names one build and nothing else). Record the
image's `org.opencontainers.image.revision` label and require it to match the
accepted source revision.

Exercise, in order:

1. verified SMTP and IMAP TLS and sign-in;
2. preservation of the configured envelope-recipient header;
3. reconnect and container restart with the durable cursor preserved;
4. one controlled PDF receipt, including a replay that creates no second
   private draft;
5. a generic notification whose link requires sign-in and opens only the
   recipient's private inbox;
6. inspection of the notification content proving that no source, provider,
   recipient, household, item, attachment, alias or draft data is present;
7. a bounded provider failure followed by recovery without loss of the cursor,
   drafts or delivery identities.

The external harness reduces those observations to the yes/no stage schema
accepted by `scripts/acceptance-mailbox.mjs`. Set the expected and inspected
digest and revision independently, use `ORBIT_ACCEPTANCE_MODE=live`, and
direct the sanitised JSON record to a private evidence path with
`ORBIT_ACCEPTANCE_EVIDENCE_FILE`. The script rejects a digest or revision
mismatch and malformed or incomplete proof, and emits no raw provider
material.

`ORBIT_ACCEPTANCE_MODE=fake` produces predictable made-up contract evidence
for ordinary CI only. Its record says so, and cannot be used as live provider
or release acceptance.

## Local traps

Known ways to lose an afternoon, or worse. `AGENTS.md` carries each as one line;
the reasoning is here.

### A stack a script started is torn down by the same script

Stale containers are a defect, not housekeeping. Run
`bash scripts/cleanup-stacks.sh` at session end and before an acceptance run.
Plain `--remove` clears stale stacks and skips running ones (another session
may own them); a running stack you started yourself goes with
`--project NAME --remove` (#1241).

### Compose commands attach to whatever project `.env-orbit` names

`docker compose --env-file .env-orbit ...` with no `-p` silently adopts that
project (and its named volumes) from any checkout or worktree, and the fixed
`container_name` pins in `docker-compose.yml` then stop a second stack
coexisting instead of failing loudly. Source
`scripts/compose-isolation-preflight.sh` before an `up` you assemble by hand,
and see the isolated-stack recipe under "Quality checks" above. Fixed in the
acceptance-stack entry point by #536; still your job for a one-off manual
command.

### Never drive a pty test by closing its own stdin

`spawnSync({ input })` closes stdin as soon as the string is written, which
under `script` closes the pty master and makes the next read return EOF
instead of blocking. A widget that tells a timeout from a read error then takes
the wrong branch, and the test either races or silently never exercises what it
claims. Keep stdin open for the life of the child, as `runPty` in
`scripts/installer-simulation.test.mjs` and `runPtyInterrupted` in
`scripts/installer-ui.test.mjs` both do. Diagnosed twice: #510/#512, then #552.

### A pty driver's deadline belongs to `scripts/pty-deadline.mjs`

A child killed for running out of time has no exit status, so a driver that
hands the result to an exit-code assertion fails with `expected null to be 130`
and names the wrong fault: the child never exited at all. Take the deadline and
the failure from that module rather than writing another timer. A `spawn`-based
driver must reject rather than resolve, and its tests declare
`PTY_TEST_TIMEOUT_MS` so Vitest's 5s default does not speak first. See #595.

### A Compose `file:` secret is a bind mount of an inode, not of a path

Edit the file in place and every running container sees it at once; *replace*
it (`mktemp` + `mv`, `tar -x`, `rsync`) and each container keeps reading the
old file for as long as it keeps running. A plain `docker restart` re-resolves
the mount. Repair's rotation lands the new password by rename precisely so a
half-written secret is impossible, which left the database container reading a
spent copy and made repair diagnose its own successful rotation as failed.
Postgres itself never notices, because it reads that file once at initdb and
authenticates from its own catalogue afterwards. See #629.

### `scripts/test-backup-restore.sh` seeds its own state with SQL

Nothing else drives it. A dropped column passes every unit and integration
check and fails only the compose smoke test, so grep it before changing a
schema.

### Do not run `pnpm install` from a worktree

An install run from inside a worktree used to rewire the main checkout; this is
closed (#784, #858). `scripts/guard-worktree-install.mjs`, wired as pnpm's
`preinstall`, refuses `pnpm install` from a worktree whose `node_modules`
resolves outside itself; a worktree with its own `node_modules` installs safely
through pnpm's shared content-addressable store. `test-e2e-local.sh`'s two pnpm
calls no longer reach through the trap either. If it ever recurs,
`find node_modules web/node_modules -type l -lname '*worktrees*'` must be empty
in the main checkout; repair with `CI=true pnpm install` from the main checkout
root (it breaks other sessions' builds while it runs, so agree a window first).

### The web type check says SKIPPED in most worktrees, and that is correct

(#1029.) `web/node_modules/orbit` usually links to the main checkout, so
`orbit/server/*` would be read from whatever branch *that* has out: a wrong
answer either way, and a passing one is the dangerous half. Run it in the main
checkout or let CI answer; it is not a fault to fix.

### A red compose smoke job can be hiding the next failure

Its steps run in one job and it stops at the first, so fixing that step reveals
what was behind it rather than turning the job green. The favicon 404 hid nine
e2e failures all of 2026-09-03. Read the whole job before reporting what a
branch needs.

### Never hand-write a control-character range in a regular expression

The escapes are what break. Lose them and the intended "control characters or
backslash" collapses into a range running from space to backslash, matching most
ordinary characters: a path sanitiser then rejects every real path, or the
reverse, and no test notices unless it covers the boundary. Scan the string
explicitly instead, as `isApplicationRelative` in `web/src/lib/return-path.js`
does, and give it cases for the empty string, a protocol-relative `//` and a
backslash.

### A leftover volume of the same Compose project blocks an install

Another stack's database volume no longer does (#1239, #1261): a fresh install
is blocked only by the volume it would itself attach to, and an update whose
project name is known skips a volume labelled with another project that is not
provably its own. Two volumes that could both be this deployment's still refuse,
so a leftover volume of the *same* Compose project does too.
`scripts/cleanup-stacks.sh` lists them.

### A lockfile diff adding an `@pnpm/exe` block means the host pnpm is older than the pin

(#884, #901, #1185.) An older pnpm reads `packageManager` and hands over to the
pinned version, but first writes `@pnpm/exe` into `pnpm-lock.yaml`, even with
`--frozen-lockfile`. A correct 12.x lockfile has no such block. The owner
upgraded `/usr/local/bin/pnpm` to the pin (12.4.1) on 2026-10-07, after which
`CI=true pnpm install --frozen-lockfile` leaves `git status` clean. If the block
reappears, the pin has moved ahead of the host: discard the lockfile diff, run
`node --test scripts/lockfile-no-pnpm-exe.test.mjs` before committing a lockfile
change, and ask the owner to upgrade the host pnpm (`sudo npm install -g
pnpm@<pin>`). CI activates the pin through corepack, so it never sees this.

### Only ten usable text fonts exist on this host; anything else falls back silently

See "Fonts" in [the corpus README](../scripts/corpus/README.md#fonts) for the
list and the reason. Check with `fc-list : family` rather than assuming a
common font is present.

### Scratch work goes in `tmp/`

`tmp/` is gitignored scratch for prototypes and the experiment-log render. The
gates deliberately skip it (`tsconfig.json`, `eslint.config.mjs`,
`vitest.config.ts`; guarded by `scripts/scratch-dir-ignored.test.mjs`), because
a prototype there is expected to rot and must not break the suite for the next
session (#995). Nothing in `tmp/` is built, shipped or imported.

### The 44px tap floor

Every tappable thing on the phone layout is at least 44x44px. The size is the
token `--p-hit` in `web/src/lib/pocket/tokens.css`. It is checked where the
code that sets a tap size changes, cheapest first (ADR-0039 §6, #1616):

1. **Static, in a node chunk job.** `tests/unit/pocket-tap-floor.test.mjs` (the reading
   is in `pocket-tap-floor-lib.mjs`) reads the kit, `tokens.css`, every
   pocket page's own CSS and markup, and every `.svelte` file those pages
   import, followed transitively within `web/src` (relative and `$lib/`
   imports; most pocket controls live in those components, not the page
   shells). It fails with file and line when a rule that reaches a tappable
   element sets a literal size under 44px (write `var(--p-hit)`), when such a
   rule sets a size through a custom property it cannot resolve ("size not
   resolvable": use a literal or a token), when a tappable element has no
   rule giving it a `min-height` or `height` of 44px, or when `--p-hit` is not
   44px or is redeclared. It runs with `pnpm test`. It catches the common
   cause and does not replace the geometry: a control sized by its content,
   by padding, by an SVG circle or by a rule drawn in another component is
   listed in `UNREADABLE` in the lib, with its reason and its exact count, and
   left to the measurement; a desk-only small rule that the phone overrides is
   listed in `SMALL_RULE_OVERRIDDEN`. Both lists match by file, tag and class
   (or selector), not by element: a new control with the same tag and class in
   the same file is covered without a new entry. That drift is accepted; the
   geometry run covers it.
2. **One screen, while building.** Whoever changes code that can move a tap on
   a phone screen runs the measurement for the affected screens before the
   hand-back (about a minute for one screen) and says which screens and the
   exit code:
   `POCKET_SCREEN=/inbox pnpm --filter orbit-web exec playwright test --project=pocket-measure`
   (the first run builds the app, which takes longer
   than Playwright's server wait: run `pnpm --filter orbit-web build` first).
   `POCKET_SCREEN` is a comma-separated list of routes as `SIGNED_IN` in
   `web/tests/fidelity/pocket-states.js` writes them (`/home`, `/settings`,
   `/household/hh-harlow-1`), each matched whole. It keeps that route's states
   at all four sizes and its extra-large text run, and leaves out the door
   family and the error page's graphic; reach those with `--grep` on the
   title. A route that names no screen fails and lists the ones that exist.
3. **Everything, nightly only.** `web/tests/fidelity/pocket-measure.spec.js`
   (`MIN_HIT`, #1120) is the geometry proof: about 500 boxes, about 11
   minutes as one run. It runs nightly only, in its own job (`pocket_measure`,
   two chunks, `parallel: 2`, #2168), and never
   gates a merge request or a promotion (owner, 2026-11-01; see [the quality
   strategy](quality-strategy.md)): a miss is a Low (a cosmetic defect, fixed
   when convenient), so the job files one issue labelled `priority: low`
   naming the screens of both chunks and ends a chunk as a warning instead of
   failing the pipeline (#1616). By hand, `pnpm --filter orbit-web
   pocket-measure` still runs all of it. The quarantined states run after it
   on their own (`pocket-measure:quarantine`), logged only: they never file
   anything or change a chunk's result (#1670).
