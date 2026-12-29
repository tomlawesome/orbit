# Orbit agent instructions

These instructions apply to every automated agent working on Orbit, alongside
the global agent instructions. Procedure lives in scripts, reasoning in ADRs and
docs; this file keeps project rules and one-line traps.

## Working model

Architecture and security decisions are recorded in ADRs; the governance
decision is [ADR-0011](docs/adr/0011-operator-experience-as-product.md).

**One project, not siblings** ([ADR-0036](docs/adr/0036-the-orbit-family-is-one-project.md);
recorded as an exception in `~/.config/agents/EXCEPTIONS.md`).

- The Orbit family (`ai/orbit`, `ai/orbit-launcher`, `ai/orbit-site`, `ai/orbit-base-image`) is one project (Orbit ADR-0036): each repo's files, layout and scripts are the whole project's own, never designed around as an outside system. The launcher owns install, update, repair and removal; removal work belongs in the launcher, not a separate tool in Orbit.
- When work here needs a change in another of the four, do not make it from here: file an issue there with the design fully worked out, labelled `cross-repo`, in that repo's nearest open milestone, and link it from this repo's issue, parked as blocked. That repo's session builds and closes it; on resuming, check blocked issues, and bump any pin once the other repo has released. A `cross-repo` issue is ordinary work in its milestone. ADR-0036 still covers reading sibling repos and one-line pin or doc fixes (owner, 2026-10-22: avoids two sessions editing one repo at once).

Anything describing Orbit to the public (a feature claim, an install step, a screenshot) belongs on the site,
so check it when Orbit's behaviour changes. The launcher and site point here for
this rule.

Non-commercial data and dependencies are acceptable here
([ADR-0037](docs/adr/0037-non-commercial-data-and-dependencies-acceptable.md)).

## Where the work lives

**`ai/orbit` on `gitlab.tomlawson.io`, project 49, is the source of truth**:
issues, milestones, merge requests and the CI that merges wait on. GitHub is an
owner-managed push mirror (CodeQL, secret scanning, a second CI opinion); a red GitHub run
never blocks a GitLab merge, and its frozen issues are stale. Issue and MR
numbers are GitLab's. Operators pull from GHCR; GitLab publishes there
(`docs/releasing.md`).

- Credentials, the `glab` and `git push` incantations: the host-credentials
  skill. Host lookups fail now and then, so retry two or three times before
  treating one failure as an answer.
- **Check the pipeline's trigger user after a push.** If the credential helper
  does not carry the skill's env prefix, the push goes out as Codex, the api
  still answers Claude, and only `glab api projects/49/pipelines/<id>` (`.user`)
  shows it.
- `glab issue create` has no `-F`: pass the body with `-d "$(cat file)"`. Notes:
  `glab api -X POST projects/49/issues/<iid>/notes -f body=…`.
- What a pipeline runs, the `ci: acceptance` and `ci: rerun` labels, reuse,
  runners and Renovate: `docs/quality-strategy.md` ("Who starts a pipeline, and where it runs")
  and [ADR-0028](docs/adr/0028-ci-reuse-keyed-on-tested-artefact.md). Release
  status is the milestone and `docs/releasing.md`.
- A Renovate-flagged stale pin on `main` is not work: `main` is expected to be
  far behind. Check `dev`.

## Delivery rules

- Run fast checks before container and browser checks; those suites cost
  minutes each and the fast suite catches most of what they would.
- Build every feature and fix for both the desk and the phone (pocket) layouts,
  or say in the issue why one is left out. Before closing, check both: the code
  for each, and a browser test on a desktop and a mobile project (owner,
  2026-10-07; #1059, #1298, #1243).
- The demo stack (`compose/docker-compose.demo.yml`) is disposable test data:
  if it will not start, rebuild it from current `dev` and current versions of
  what it depends on, rather than repair it.
- The owner cannot open files on this VM. Anything to review is hosted and
  handed over as a clickable link; sign-off is on running code, not a
  screenshot (`scripts/dev/test-bed.sh` header has the how).
- Mockups and review screenshots use the app's default theme (after dark).
- Mockups are shown to the owner only from the local design container (`orbit-design-host`, nginx, ports from 8307), with direct links in chat; never uploaded to issues or published on Pages (owner, 2026-10-21). Starting it needs no go-ahead: a standing auto-mode rule in the Claude settings allows it.
- An internal test harness (labelling, evaluation page, debug view) is not
  product UX: build it the ordinary way, no top-model design call.

## Extraction rules

Read #992 and [docs/extraction-method.md](docs/extraction-method.md) before
touching `src/server/documents/extraction-*`.

- Every field gets its own copy of every stage (sieve, tagging, chooser);
  duplication is expected, not a defect.
- Scanning rules state a fact about household paper in general; a rule naming
  one page's heading word or layout is a tune and stays out.
- The unseen hold-out documents are locked by `~/agent-hooks/holdout-gate.py`:
  never read them or run an eval with `--misses` or `--answers`; score them and
  read the score line. A hold-out author writes `ORBIT_HOLDOUT_AUTHOR=1` in the
  command text itself (an exported variable is not seen by the hook), and has
  then spent the right to tune on that set.
- Collected documents stay out of the repository; counts and score lines travel.
- Runs that ask the model go inside a container on
  `orbit_orbit-document-processing`: `scripts/corpus/stages-rerun.sh '<command>'`
  (from the host `orbit-ollama` does not resolve and the run scores 0%).
- Every scored eval run is logged in `docs/experiments/extraction.json` the same
  session (`node scripts/experiment-log.mjs record …`).

## Harnesses that already exist

Check [docs/testing.md](docs/testing.md#local-harnesses) before building a test
rig or handing a check to the owner. It lists each script; the rules that matter:

- Suites: `scripts/test-all.sh` (backend then e2e; `ORBIT_SKIP_E2E` skips e2e),
  `test-backend.sh` (static analysis and the fast suite), `test-frontend.sh`
  (Playwright against a running instance), `test-integration.mjs` (real
  database), `pnpm --filter orbit-web fidelity` (the visual gate).
- Stacks: `test-e2e-local.sh` (disposable local stack, then Playwright;
  `--keep` and `--reuse PROJECT` re-run one spec cheaply),
  `test-install-acceptance.sh` (fresh install to healthy),
  `test-install-bootstrap.sh`, `test-repair-journeys.sh`,
  `test-backup-restore.sh` (`--own-stack` locally), `dev/test-bed.sh` (demo and
  owner-review bed), `cleanup-stacks.sh` (lists and removes `orbit*` projects).
- Pins: `sidecar-pins.mjs` (`check`, `sync`), `ci/repin-base-image.sh`,
  `bump-launcher-pin.sh`.
- Browsers: test a change on the browsers and sizes it touches, and no more;
  a check lives in the cheapest runner that proves it (ADR-0039, owner,
  2026-11-01). A change under `web/` runs the rig suite whole locally on its Chromium
  desktop project: today `pnpm --filter orbit-web exec playwright test
  --project=fidelity --grep-invert @quarantine` (the tap-floor measurement is not part of `fidelity`: it is the separate
  `pocket-measure` project and script, 11 minutes by hand, two chunks in CI, nightly work, #1616: run
  one screen of it by the tap-floor trap below instead), and
  the `rig-desktop` project (specs in `web/tests/rig/`)
  (`pnpm --filter orbit-web rig` runs it with the phone project). Add the
  phone project for phone work and the WebKit project for WebKit work. The stack suite
  (`scripts/test-e2e-local.sh`) runs locally only when the change touches
  sign-in, documents and uploads, mail, archive or the server, and then the
  touched specs, not the suite. Never run every browser and size by habit: the
  full matrix is for promotion (owner, 2026-10-06 and 2026-10-14). WebKit runs
  on this host only inside the CI Playwright image; `test-e2e-local.sh` does
  that itself. Proof that a test is stable is `--repeat-each=3` on the projects
  that flaked, never more without the owner's go-ahead (owner, 2026-10-25:
  proof had come to cost more than the work; #1517).
- Acceptance browsers: desktop Firefox and phone Safari. There is no desktop
  Safari, so "Safari" means phone Safari, and visual or first-load work
  includes Firefox (2026-09-04).
- Design rounds: hand the owner links on the design host's network address
  (in the global `AGENTS.local.md`), never `localhost`: they view rounds from
  another machine (2026-09-09).
- `scripts/ci/prove-content-id.sh` runs by hand or as a manual job only; it
  builds the image three times.

## Local traps

Reasoning for each is in [docs/testing.md](docs/testing.md#local-traps).

- A stack a script started is torn down by that script; stale containers are a
  defect, not housekeeping. Run `bash scripts/cleanup-stacks.sh` at session end
  and before acceptance. Plain `--remove` skips running stacks (another session
  may own them); your own running stack goes with `--project NAME --remove`.
- `pnpm db:generate` writes the next migration from the schema; read the SQL it
  wrote before keeping it (`docs/testing.md`, "Writing a migration").
- `docker compose --env-file .env-orbit` without `-p` silently adopts that
  deployment's project and volumes, from any checkout. Source
  `scripts/compose-isolation-preflight.sh` before an `up` you assemble by hand.
- Never drive a pty test by closing its stdin: the pty master closes, reads
  return EOF, and the test proves nothing. Keep stdin open for the child's life.
- pty deadlines come from `scripts/pty-deadline.mjs`, not a new timer; tests set
  `PTY_TEST_TIMEOUT_MS` so Vitest's 5s default does not speak first.
- A Compose `file:` secret is an inode bind mount: edit in place and containers
  see it; replace it (`mv`, `tar -x`, `rsync`) and running containers keep the
  old copy until restarted.
- `test-backup-restore.sh` seeds its own state with SQL and nothing else drives
  it: a dropped column fails only the compose smoke test. Grep it before any
  schema change.
- `pnpm install` from a worktree is refused by `scripts/guard-worktree-install.mjs`
  unless the worktree has its own `node_modules` (#784, #858). If the main
  checkout is ever rewired again, `find node_modules web/node_modules -type l
  -lname '*worktrees*'` must be empty there; repair with `CI=true pnpm install`
  in the main checkout, after agreeing a window (it breaks other sessions' builds
  meanwhile).
- The web type check says SKIPPED in most worktrees, and that is correct (it
  would read another branch's `orbit/server/*`); run it in the main checkout.
- A red compose smoke job can hide the next failure, because it stops at the
  first bad step. Read the whole job before saying what a branch needs.
- Never hand-write a control-character range in a regex: lose an escape and it
  matches most ordinary characters. Scan explicitly, as `isApplicationRelative`
  in `web/src/lib/return-path.js` does, and test empty, `//` and backslash.
- Rebuild the base image yourself, never hand it to the owner: run
  `~/projects/orbit-base-image/scripts/rebuild-and-publish.sh --as claude --wait`
  with `~` written out in full, as the whole command; the allow rule matches
  only that bare absolute path (2026-10-21).
- A leftover volume of the same Compose project blocks an install;
  `scripts/cleanup-stacks.sh` lists them.
- A lockfile diff adding an `@pnpm/exe` block means the host pnpm is older than
  the pin: discard the diff, run `node --test scripts/lockfile-no-pnpm-exe.test.mjs`
  before committing a lockfile change, and ask the owner to upgrade the host
  pnpm.
- Only ten usable text fonts exist on this host; anything else falls back
  silently; check `fc-list : family` (list in `scripts/corpus/README.md`).
- A heap flag (`--max-old-space-size`, `NODE_OPTIONS`) no longer weakens the PDF sandbox: each job is a child process with its own heap flag (ADR-0038).
- `tmp/` is gitignored scratch for prototypes; the gates skip it. Nothing there
  is built or shipped.
- Every tappable thing on the phone layout is at least 44x44px (`--p-hit`).
  A static test in the unit test chunks (`tests/unit/pocket-tap-floor.test.mjs`) reads the
  pocket pages and every component they import, and catches a literal size
  under 44px, a size it cannot resolve, and a control no rule sizes. A change that can move
  a tap also runs the measurement for the affected screens before the
  hand-back, and the hand-back says which screens and the exit code (owner,
  2026-11-01): `POCKET_SCREEN=<route> pnpm --filter orbit-web exec playwright
  test --project=pocket-measure`, about a minute
  (`docs/testing.md`, "The 44px tap floor"). The full run is nightly work that never
  gates: the `pocket_measure` job, a miss filed as a Low (#1616).
- While a sub-agent edits and commits on the batch branch in the main
  checkout, make no other edits there: its commit can pick them up. Run
  parallel work in its own worktree, or wait.
- Docs that cite `scripts/install.sh` by line number
  (`docs/installer-guarantees.md`) are fixed after the batch's last
  `install.sh` change: every fix moves the lines, so an earlier docs fix goes
  stale.

## Sources of truth

[docs/README.md](docs/README.md) indexes the docs. The product contract is
`docs/v1-charter.md`; architecture is `docs/architecture.md` and `docs/adr/`;
the test and CI policy is `docs/quality-strategy.md`. GitLab issues, milestones
and labels are the delivery-status surface (owner, 2026-09-04): the milestone says
what is scheduled, open or closed says what is done. `SECURITY.md`
is the vulnerability-reporting contract.
