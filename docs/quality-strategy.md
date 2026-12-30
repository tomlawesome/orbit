# Orbit quality and CI strategy

## Objective

Quality is the ability to make a release claim and produce proportionate
evidence for it. Orbit does not target a number of tests. It maps each
requirement in the [v1 charter](v1-charter.md) to the cheapest reliable tests,
then adds higher-level evidence only where boundaries or real integrations
require it.

The delivery decisions are recorded in
[ADR-0002](adr/0002-evidence-driven-delivery.md) and
[ADR-0003](adr/0003-gitflow-preview-and-stable-channels.md).

## Test-first policy

- **Defect:** commit or demonstrate a failing regression test that reproduces
  the incorrect behaviour before implementing the fix.
- **New behaviour:** write acceptance cases and failing domain, service,
  contract, or browser tests before implementation where the interface is
  sufficiently understood.
- **Refactor:** add characterization tests around the behaviour and boundaries
  being changed before restructuring them.
- **Exploratory UI:** a disposable prototype may inform the specification, but
  merged production behaviour requires acceptance criteria and automated
  evidence.
- **Security or privacy:** include denial, enumeration, stale-authority,
  malformed-input, and safe-error cases, not only the successful path.

Tests must assert observable behaviour. Avoid tests that duplicate
implementation details, snapshots with no reviewed meaning, or mocks that
remove the boundary the test claims to prove.

## Test layers

| Layer | Purpose | Typical subjects | CI position |
| --- | --- | --- | --- |
| Static | Catch invalid types, imports, unsafe patterns and style defects | TypeScript, ESLint, workflow/governance validation | first, parallel where useful |
| Unit/domain | Prove deterministic rules cheaply | dates, recurrence, validation, state reducers, crypto envelopes, safe categories | first |
| Service/repository integration | Prove transactions, constraints, leases and authorization with PostgreSQL | workspace commands, membership, documents, jobs, archives, account lifecycle | before image publication |
| Route/API integration | Prove HTTP schema, sessions, CSRF, cache policy, status and non-disclosure | all critical route groups | before image publication |
| Adapter contract | Prove bounded behaviour at replaceable external boundaries | OIDC, ClamAV, Tika, SMTP, IMAP, Web Push, local storage | before enabling that adapter |
| Browser/accessibility | Prove critical user journeys and rendered privacy | OIDC sign-in, households, items, documents, admin, mobile, keyboard, axe | exact production image |
| Container/operational | Prove runtime identity, migrations, health, secrets, restart, backup/restore and degraded dependencies | Compose topology and scripts | exact production image |
| Representative manual | Prove operator and provider realities that cannot be safely automated | update, SMTP/push where enabled, protected-preview deployment and restore | preview feedback or release acceptance |

Unit tests may mock I/O. Integration tests use real PostgreSQL and isolated
temporary storage. Contract tests may use disposable protocol implementations,
but must not add production authentication bypasses.

### Three runners (ADR-0039)

ADR-0039 (owner answers on #1517, 2026-11-01) sets the target: three runners
and no fourth. It is not live yet: the rig's journey folder, its browser
projects and the CI jobs land under #1614 and #1615, and until they do the
layers above describe what runs. The target:

- **Vitest**: node, or happy-dom for page markup and behaviour modules; the
  `integration` project adds real PostgreSQL. No browser.
- **The rig**: Playwright against the built web app with `ORBIT_FIXTURES=1`.
  A real browser, no Docker, no database, no sign-in provider. It is today's
  `web/tests/fidelity` runner, widened to carry journeys.
- **The stack**: Playwright against the full Compose stack
  (`scripts/test-frontend.sh`). Only for what nothing cheaper can prove.

A check lives in the cheapest runner that proves it. The rule applies when a
test is written and when one is moved:

| It proves | Runner |
| --- | --- |
| Logic, dates, reducers, wording, which controls a page shows, aria names in markup | Vitest default |
| Status codes, sessions, 401/303/503 boundaries, schema, authorisation, limits | Vitest integration |
| Real focus and keyboard, screen-reader readback via the browser's tree, axe, layout, scroll, motion, pixels, the tour | the rig |
| Real sign-in and cookies, uploads and the document pipeline (Tika, ClamAV), mail in and out, archive import and export, invitations and membership, the bootstrap claim, the maintenance window end to end, runtime properties of the image | the stack |

The rig is trusted because its fixtures match the engine: #1357 keeps every
canned answer parsing with the engine's schema, and lands before journeys move
onto the rig. A component harness (Vitest browser mode, Playwright component
testing) is declined as a fourth runner.

## Requirement traceability

Every delivery issue cites one or more v1 requirement IDs or explains why it is
non-v1 maintenance. The pull request links the issue and records:

- tests added at each relevant layer;
- negative and failure paths;
- migrations and upgrade evidence;
- documentation and operator impact;
- the CI run and, when applicable, preview digest and manual result.

GitHub issues are the live status; durable requirements remain in version
control.

## Coverage policy

Coverage is collected for diagnostic visibility. The initial baseline does not
fail on a global percentage.

1. Publish text and machine-readable coverage from `fast_coverage`, which
   merges the coverage blobs of the node chunk jobs (`test:node:*` in
   `ci/chunks-jobs.yml`; #1933, #2128).
2. Use uncovered critical modules and branches to refine risk-ranked issues.
3. Exclude generated declarations, tests, and intentionally declarative assets;
   do not exclude difficult production code merely to improve a number.
4. Coverage floors are per directory, in `supply-chain/coverage-floors.mjs`
   (#1099). The gate (`scripts/ci/coverage-floor-check.mjs`) fails when a
   directory drops below its floor, and also when it sits more than 5 points
   above it, so a gain is locked in by raising the floor. Floors only go up and
   are set at the measured value rounded down; a change that needs a lower
   floor needs more tests. CI measures the floors once, in `fast_coverage`:
   each node chunk job (#2128) runs its own files and writes their coverage
   into a Vitest blob with the thresholds off (`ORBIT_TEST_SHARD` set; Vitest
   enforces them per run, and a chunk sees only part of the suite), and
   `fast_coverage` fetches the blob of every such chunk from its last green
   run on the same inputs, merges them with `vitest --merge-reports`, which enforces the thresholds on the
   merged map, then runs the floor check. The merge gives the same totals as
   one unsharded run. To get numbers that match CI, run the unsharded
   equivalent locally:
   `ORBIT_TEST_COVERAGE=true ORBIT_TEST_SKIP_DOCKER=true bash scripts/test-backend.sh`
   with `ORBIT_TEST_CHANGED_BASE` and `ORBIT_TEST_SHARD` unset, and read
   `coverage/coverage-summary.json`, or download the `fast_coverage` job's
   `coverage/` artifact. Only `scripts/test-backend.sh` reads `ORBIT_TEST_COVERAGE`; it
   narrows to the tests a change touches only when `ORBIT_TEST_CHANGED_BASE`
   is set, and then measures no coverage at all; CI no longer sets it
   (#2128). A local run with the Docker suites moves the numbers
   up; set `ORBIT_COVERAGE_SKIP_HEADROOM=1` to skip only the "more than 5
   points above" check for such a run (CI never sets it, #1536).
5. The front end is measured with the rest: `vitest.config.ts` includes
   `web/src/**/*.{js,ts}` and has its own `web/src` floor (#1066). Its unit tests
   under `tests/unit/` import its page loads, hook and `$lib` modules directly;
   the API's route handlers count towards `src/server`.
   Svelte components are not in the number: they are checked by
   `svelte-check`, the rig's journeys and the fidelity pixel gate. Left out:
   `web/src/lib/door/**` (orbit-site's code, imported by
   `scripts/ci/import-door.sh`) and the `.d.ts` declarations.
6. Apply stronger expectations to security, authorization, lifecycle, and
   migration code than to declarative UI composition.

Since #2128 the tests run as one CI job per chunk of test files
(`ci/chunks-manifest.yml`, generated into `ci/chunks-jobs.yml`): the node
chunks (`test:node:*`, with coverage), `test:node:docker` (the suites that
need a Docker daemon, which `fast_docker` ran) and the integration chunks
(`test:integration:*`, real PostgreSQL). They run in the child pipeline
`chunks:run` starts, and only when needed (ADR-0052): `chunks:plan` skips a
chunk that has passed before with the same inputs, and a chunk that runs, runs
all of its files. The inputs are the import closure of its tests plus what a
`// chunk-inputs:` line declares, so a test that reads a file without importing
it (a fixture, a script run as a process) names it there. Vitest's own
`--changed`, which follows imports only, is not used in CI. A weekly schedule
runs every chunk whatever its record.

Coverage cannot prove authorization, concurrency, provider behaviour,
accessibility, or recoverability. Those require the appropriate layer above.

## The v19 type check

The SvelteKit front end in `web/` is outside `pnpm typecheck`: the root
`tsconfig.json` sets `"allowJs": false` and includes only `**/*.ts` and
`**/*.tsx`, and `web/src` holds no TypeScript. Its own checker, `svelte-check`,
had no caller in CI until #620, so 1,644 errors accumulated across 52 files --
overwhelmingly implicit `any` and DOM narrowing rather than defects.

Gating on zero would have failed every pull request on day one, so from #620
until #624 a per-file ledger recorded exactly how many errors
each file was still allowed, on the same ratchet principle as the coverage
floors above: a file that got worse failed, a file that got better also
failed (asking for its number to be lowered), and a file with no entry had to
be clean already. That was a holding position for the duration of the v19
rebuild (M2), not a standard, and M2 did not close while the ledger had
entries in it.

**#624 closed that out.** `scripts/check-v19-types.mjs` is now a plain
zero-error check: it runs `svelte-check` across `web/` and fails on any error,
anywhere, with no per-file exemption. The ledger file is gone.

`home/+page.svelte` was the last file still carrying tolerated errors: a
`{#snippet}` parameter is one of the positions where `svelte-check` accepts an
inline `@type` cast comment but the production rolldown build does not (#782),
so the type couldn't be written inline in the route's own `<script>`. It
reached zero by turning the snippets into real child components, whose
`$props()` destructuring is a plain `<script>` statement and takes the
annotation without issue: `home/CorridorRow.svelte` and `home/ItemView.svelte`
(home's two snippets closed over a large slice of the screen's own reactive
state and handlers, so those became typed props and callback props instead).
The route's reactive `view` state and lookup objects also moved into a small
companion module (`bands.js`) for the same reason. #782 stays open to carry the
upstream constraint and the workaround, but no file needs it worked around
today.

The same job compiles `web/` (`pnpm --filter orbit-web build`, about twenty
seconds). Before that, a `.svelte` file that did not compile could merge green
and first fail at the container build on the `preview` push.

It compiles it **once** (#1061). The build used to happen three times in one
pipeline — `scripts/test-backend.sh` did it, `fast` did it again on the same
checkout, and the fidelity gate's Playwright `webServer` did it a third time
from source. `fast_checks` now publishes `web/build` as an artefact (`fast` did until #1831) and `fidelity`
takes it. What stops a stale build being served instead is
`scripts/web-build-stamp.mjs`: the build records a hash of everything it was
made from — `web/` less its tests, `src/`, and the manifests that pin the
dependency versions — and anything wanting to serve that build re-reads those
files and compares. A mismatch, an absent build or an unstamped one all mean
"build it here", which is what makes `pnpm --filter orbit-web fidelity` still
work from a clean checkout with nothing to set up; `ORBIT_FORCE_WEB_BUILD=1`
forces one anyway. Timestamps cannot do this
job: a CI job clones the sources after the artefact was built, so the build
always looks older than what it was built from.

The container image still builds `web/` in its own `web-builder` stage, so the
published image stays reproducible from the `Dockerfile` alone, and the jobs
that load the image tarball run the application from the image rather than
from `web/build`.

## CI target

```mermaid
flowchart LR
    issue["Issue PR: static + unit"]
    dev["Protected dev"]
    train["Merge dev into preview"]
    integration["PostgreSQL service/API + migrations"]
    build["Build one production image"]
    system["Compose + browser + security + recovery against that image"]
    supply["SBOM + dependency/image scan + provenance"]
    preview["Publish preview digest"]
    manual["Representative release acceptance"]
    stable["Verify preview into main without rebuild"]
    promote["Promote exact digest"]

    issue --> dev --> train --> integration --> build --> system
    system --> supply --> preview --> manual --> stable --> promote
```

Protected previews are published only after source dependency/secret policy,
exact-image vulnerability and SBOM evidence, and the complete system gates
pass. Trusted publication then attaches and verifies digest-bound provenance
and SBOM attestations. The exact digest is eligible for stable acceptance only
when this complete path passes.

Pull requests also receive a read-only dependency-diff review. Newly
introduced high or critical vulnerabilities in any dependency scope and
dependencies outside the approved SPDX licence policy block integration.

### Who starts a pipeline, and where it runs

A push starts a pipeline only on `dev`, `preview`, `main` and `hotfix/*`. A
working branch is tested by its merge request; one with no merge request has no
pipeline until it gets one. `~/.local/bin/gl-pipeline-run ai/orbit <ref>` starts
a pipeline on any branch. `dev`, `preview` and `main` all take push
"No one", merge "Maintainers".

A push to `main` starts a pipeline holding only the manual `promote_stable`
(#1546, owner ruling 2026-10-28): the tree is the one already tested and
accepted on `preview`, and `promote_stable` itself verifies that identity (same
commit, digest unchanged, labels agree, tag unused). Merge requests into `main`
are unchanged.

Browsers are the exception to "a merge request is tested like a push": a merge
request into `dev` or `preview` starts no browser job. They run at promotion
and nightly on `dev` (see "Browsers run at promotion and every night" below, #1412). The
exception is a merge request labelled `ci: acceptance`, which runs them before
it merges (#1514). Interim, until the #2128 chunk skipping is live: the
release landing, a merge request into `dev` whose description has a
`Cut: release` line (or is cut off), runs `smoke` and `screens_chromium` for
real, so the promotion can stand on it (#2122, ADR-0051).

Five runners serve the project, all on the host `gitlab-runners` (32 CPUs,
47 GB, 13 jobs at once in all; owner, #1546, 2026-10-28). Each runner's job
limit and per-job cap are set in its `config.toml` on that host, not here:

| Tag | Jobs at once | Per job | Used for |
|---|---|---|---|
| `big` (gitlab-runners-01) | 2 | 8 CPUs, 18 GB | the default lane: the node chunk jobs (`test:node:*`) not on `light`, `sidecar_images`, `build_launcher` |
| `light` | 4 | 6 CPUs, 6 GB | the quick policy jobs, the rig (`rig_chromium`, `rig_firefox`, `rig_webkit`, `rig_webkit_phone`, `film_webkit`, `screens_chromium`, `pocket_measure`; three workers each (the film and the WebKit phone rig run one), `ORBIT_RIG_WORKERS`), the `test:integration:*` chunks, the 12 node chunks `scripts/ci/chunks-jobs.mjs` names (#1741) |
| `orbit-build` (runner 8) | 2 | 8 CPUs, 16 GB | privileged; every job needing a Docker daemon (`.privileged_runner`, #811): the image build, the browser suites and the other stack jobs; and `classify`, `chunks:plan` and `chunks:kit`, which need none but hold up every job after them (#878, #1741) |
| `docker` | 2 | 8 CPUs, 18 GB | the sibling projects' Docker jobs |
| `orbit-signing` and the publish runners | 1 each | | `sign_evidence`, `publish_channel`, `promote_stable` |

The `orbit-build` limit is why the browser suites run two at a time, and why
`#1546` sizes its shards from the `resource peak:` line each stack job prints
rather than from the host's size. `/builds` on that runner persists between
jobs, so a job that must start clean says so (#813, and the data-root wipe in
`.docker_in_job`). Three facts about that host live in its `config.toml` and
root cron, not in the repository:

- `dns` is 9.9.9.9 (owner, 2026-09-05), superseding `.dind_service`'s
  2026-09-04 note.
- `pull_policy = ["if-not-present"]` covers a job's own image but not a
  service's, which needs its own `pull_policy` line in `.gitlab-ci.yml`.
- `/usr/local/sbin/runner-docker-tidy.sh` prunes containers, volumes, untagged
  images and the builder cache (3 GB reserve) nightly, logging to
  `/var/log/runner-docker-tidy.log`; pinned job images survive it (owner,
  2026-09-08). It was set to 02:15; a later flake entry says 03:15, so read the
  cron entry for the real time.

CI pulls images through the open image cache (#1510, ai/agent-infra#14), which
replaced the GitLab group dependency proxy (#1022). The runner hosts mirror
Docker Hub, so a plain Docker Hub name in `.gitlab-ci.yml` or a Compose file
needs no prefix. ghcr.io and mcr.microsoft.com images are named through the
runner variables `CI_IMAGE_CACHE_GHCR` and `CI_IMAGE_CACHE_MCR` (the cache
hosts are plain HTTP and their addresses are never written in the repository).
The dind service and the in-job `dockerd` are not the host's daemon, so each is
started with the cache's mirror and insecure-registry flags. Trivy reads its
databases from the GHCR cache with `TRIVY_INSECURE` (owner decision, #1547).
Digests are unchanged through the cache.

Renovate replaces Dependabot on this host: `renovate.json` at the repo root, the
`renovate` job in `.gitlab-ci.yml`, and pipeline schedule 5 (`Renovate`,
Mondays 05:00 London, ref `dev`, variable `RENOVATE=true`). It runs nowhere else
and covers GitHub Actions too; `.github/dependabot.yml` is gone. It deliberately
excludes the Orbit base image (`renovate.json`'s `matchPackageNames` entry says
why); the `base_image_repin` job (#708) owns that one: it needs its own schedule
(variable `BASE_IMAGE_REPIN=true`), never rebuilds anything, never pushes to
`dev`/`preview`/`main` and never merges; it pushes `chore/base-image-repin` and
opens or refreshes one merge request. The header of
`scripts/ci/repin-base-image.sh` holds how it is authorised.

Merge requests opened by the project bots (Renovate, the base-image re-pin,
door imports) run with a job token that cannot read `ai/orbit-base-image`
(#1167), so their pipelines rely on two CI/CD variables the owner sets:

- `ORBIT_REUSE_TOKEN` -- read-only, unprotected; reuse lookup and the nightly
  check (see below).
- `ORBIT_BASE_IMAGE_PULL_USER` / `ORBIT_BASE_IMAGE_PULL_TOKEN` -- a deploy
  token with `read_registry` on `ai/orbit-base-image` only; unprotected (bot
  branches are not protected) and masked. `build_image` pulls the pinned base
  image with it; without it the build takes the same digest from GHCR.

All three stay unprotected and masked, and are scoped to the `ci-read-tokens`
environment (owner decision 11a, v0.3.2 audit, 2026-10-28): GitLab gives an
environment-scoped variable only to jobs that declare that environment, so
only `classify`, `build_image`, `build_image_release`,
`release_readiness`, `hotfix_tag_free` and `signing_image_age` receive them. Every other merge-request job, including those running a dependency
branch's install and tests, sees none of them. The six jobs declare it with
`action: prepare`, which records no deployment;
`scripts/gitlab-ci-lanes.test.mjs` checks that exactly the jobs reading the
tokens declare it. Scope them in Settings > CI/CD > Variables > Edit >
Environment scope: `ci-read-tokens`.

### Browsers run at promotion and every night, not on merge requests (#1412)

Owner ruling, 2026-10-22. A merge request into `dev`, and the push that lands
it, start none of the nine browser jobs: `smoke`, `smoke_webkit`,
`smoke_local_only`, `rig_chromium`, `rig_firefox`,
`rig_webkit`, `rig_webkit_phone`, `film_webkit` and `screens_chromium` (#1615, #1692, #2089; `smoke_firefox`, `fidelity` and `fidelity_webkit`
before it). They still get the fast checks, integration, the image
build and the non-browser journeys. `rig_chromium`, `rig_firefox`, `rig_webkit`,
`rig_webkit_phone` and `film_webkit` run nightly and nowhere else, and nothing that publishes waits
on them (owner answer 125, #1763). The other four run in full:

- at promotion: the push to `preview` (and `hotfix/*`). The `dev -> preview`
  merge request runs the quick checks a merge request into `dev` runs, no
  browsers (#1546);
- every night on `dev`, from a pipeline schedule that sets
  `ORBIT_NIGHTLY_BROWSERS=true`, 02:00 Europe/London every night except
  Monday. That pipeline holds only `classify`, the test chunks whose inputs changed, `fast_checks`, `fast_coverage`, `build_image`, the
  ten, `pocket_measure`, `backup_drill` (the backup and restore drill, in two chunks one after
  the other, #1927, #2167) and `browser_report`, plus `nightly_report`. It does nothing when `dev` has not moved since the
  last nightly run (`classify` asks `scripts/ci/nightly-browsers.mjs`; the
  jobs stop on the `nightly_idle` lane; a night that yielded or sat idle is
  not the last run, so the commit is still tested the next night), and it
  yields when a pipeline on
  `preview` or `main` is running or pending (the `nightly_yield` lane, #1546:
  two heavy pipelines on the one runner double each other's time, and the
  promotion is the one that matters). Other schedules on `dev` do not set the
  variable, so they start none of these jobs and the nightly none of theirs.

A red night must be seen. `nightly_report`, the last job and `on_failure`
only, files one issue titled "Nightly browser run failed on dev" in the
lowest open version milestone (`v0.3.9` before `v0.3.10`; never `v0.3.x`,
`v0.4`, `Parked` or `Waiting on upstream`; with none open, no milestone),
listing the failed jobs and failing tests, or comments on it while it is open. It reads `SIDECAR_ISSUE_TOKEN`, the same project token
`sidecar_pin_freshness` uses, scoped to the `ci-issue-token` environment, and
fails clearly if it is unset. A night is not
re-run on a commit it already ran on, even if red: retry the failed job.
A job that runs the built image (the backup drill, the smoke jobs) finds it
for 4 hours only: after that, retry `build_image` first, then the failed job.

Promotion does not wait on the nightly. The push to `preview` runs the full
browser set on the commit being promoted, and that run is the promotion proof
(owner decision 5a, 2026-10-28; moved from the merge request by #1546). A nightly that is
red or unfinished on the same commit does not hold it.

The schedule is a GitLab setting the owner creates (Settings > CI/CD >
Schedules): description "Nightly browsers on dev (#1412)", target branch `dev`,
interval `0 2 * * 0,2-6`, time zone Europe/London, variable
`ORBIT_NIGHTLY_BROWSERS` = `true`.

The cost: a change that breaks only a browser check is no longer caught on its
merge request. It is caught that night, or at promotion, against whatever else
has landed since.

Amended by ADR-0039 (owner answer 1a, 2026-11-01), as the target until
#1614 and #1615 land:

- A merge request into `dev` that touches `web/` runs the rig on Chromium
  desktop and phone, once that run measures under 10 minutes. Until then
  #1412 stands as written. The run holds the journeys and the pixel screens
  (decided with 1a, overrulable).
- The 44 px tap floor is checked where the code changes (owner, 2026-11-01).
  A fast static test in the node chunk jobs checks that every phone control takes its
  size from `--p-hit`, the one CSS token that holds the 44 px. Whoever
  changes a phone screen runs `pocket-measure` for the affected screens
  before handing back. The full 508-box measurement runs nightly only and
  never blocks: a miss is a Low (a cosmetic defect, fixed when convenient),
  so the nightly files an issue instead of failing (owner, 2026-11-01; #1616).
  The CI job for it is `pocket_measure`, two chunks, which runs in the nightly only.
- The stack browser jobs run only at promotion and nightly, on Chromium
  desktop and phone plus a WebKit sliver of the sign-in journeys (entry,
  local sign-in, first-run door). Firefox and WebKit otherwise run the rig
  nightly (answer 2a; nightly only since owner answer 125, #1763).
- The rig jobs (`rig_chromium`, `rig_firefox`, `rig_webkit`, `rig_webkit_phone`, `film_webkit`, `screens_chromium`; #1615, #1692, #2089) replace
  the `fidelity` jobs and carry the journeys (`web/tests/rig/`, #1614) as
  well as the screens gate.

### What runs where (ADR-0039)

Live in `.gitlab-ci.yml` since #1615 (with #1414 and #1616's nightly job),
except the merge-request rig run, which stays off until it measures under 10
minutes on three runs recorded on #1517. Where the sections above disagree,
this table is what runs.

| Event | Runs |
| --- | --- |
| Merge request into `dev` | every test chunk whose inputs changed, and the coverage floors over all of them (`fast_coverage`, #2128); lint and type check; `rig_chromium` (journeys, web changes; three shards) once it measures under 10 minutes on three runs (the rule is written and switched off until then) |
| Push to `dev` | `gitleaks` and `private-details` only (#1737): the merge request already tested what lands |
| Promotion (push to `preview`) | everything but the nightly browser suite and the tap-floor measurement: the full Vitest run and the Chromium pixel screens (`screens_chromium`, three chunks of one worker each, #2163), then `browser_report`, the stack on Chromium desktop and phone (`smoke`, two chunks, #2166; `smoke_local_only`) plus the WebKit sign-in sliver (`smoke_webkit`, two chunks, desktop and phone, #2165) |
| Nightly | the same, plus the backup and restore drill (`backup_drill`, two chunks of 30 minutes at most, on the image `build_image` built, #2167), and the full tap-floor measurement (`pocket_measure`, two chunks), which never fails the pipeline for a miss: a miss ends a chunk as a warning, and `pocket_measure_filing`, which installs nothing, alone holds the filing token and fails unless it holds both chunks' logs, files the screens that missed in either as one issue labelled `priority: low`; a failure that names no screen fails the filing job and is the night's ordinary failure |

The rig runs `fullyParallel` with workers sized to its runner, because it
shares no state. The stack suite keeps two workers and the reset gate; #949's
per-spec isolation is not built.

Sharded browser jobs (#1546, design note 52876, owner decision 97a).
The nightly runs nineteen rig-lane jobs where there were four (the promotion runs
only `screens_chromium` of them since #1763):
`rig_chromium` 3, `rig_firefox` 2, `rig_webkit` 4, `rig_webkit_phone` 5 (#2089) and `film_webkit` 2 shards,
plus `screens_chromium` 3 chunks (#2163). The shard rule: GitLab's `parallel:` gives each job
`CI_NODE_INDEX` and `CI_NODE_TOTAL`, `web/playwright.config.js` turns them
into Playwright's own `--shard` when the total is above one, and Playwright
splits by test (the rig projects, and `pocket-webkit` since it became
`fullyParallel`, are state-free). The target is about eight minutes a shard.
The pixel screens must not share a job's CPUs with parallel workers (#1148), so
they are their own job, split into three chunks (#2163): each chunk runs one test
at a time (`workers: 1`, `fullyParallel: false`), a test file is never divided
between chunks, and a failed test repeats once by itself in CI. All 184 tests in
one block took 11.5 to 12.3 minutes when they passed and ran out of 15 on a
loaded runner. Of the stack jobs only `smoke` is divided, into two chunks that each
pay for a stack of their own and run at the same time (#2166). Playwright's
`--shard` cannot divide that suite, whose projects depend on each other, so
`tests/e2e/playwright.config.ts` divides its spec files by recorded time
(`tests/e2e/chunk-weights.json`). The other stack jobs would pay the stack
start-up again for little. Each shard writes a blob report beside its `list` log, and
`browser_report` (always runs, may fail, nothing needs it) merges them into
one HTML report and one JUnit file for GitLab's Tests tab. A red shard reads
by its GitLab name, for example `rig_webkit 2/3`.

### Risk-proportional pull-request lanes

Every pull request runs lint, type checking and the complete unit suite. A
separate read-only workflow retains CodeQL. Dependency-diff review moved off
GitHub once the mirror flip (#801) left it no pull requests to diff against
(#815): GitLab's `licence_policy` job now walks the whole installed
dependency tree instead (see [supply-chain.md](supply-chain.md)). Higher-cost
evidence is concentrated on the protected release lane:

| Lane | Additional evidence | Typical eligible change |
| --- | --- | --- |
| issue pull request | static analysis and unit regression evidence | ordinary work targeting `dev` or a release-lane merge proposal |
| protected preview push | production build, source dependency/secret policy, two isolated PostgreSQL runs, exact-image Compose, vulnerability, malware, recovery, browser/accessibility, installer and digest-bound attestations | accepted merge to `preview` or a bounded `hotfix/**` source |
| stable pull request | existing preview digest, embedded identity and attestation verification | `preview` or a tested hotfix proposed to `main` |

The deterministic changed-boundary classifier remains fail-safe for reporting
and for the authoritative protected push. Required higher-cost job identities
are skipped at job level on pull requests so branch protection still receives
terminal check results; workflow-level path filters are not used.

### Narrow lanes on GitLab

`scripts/classify-changed-paths.mjs` also reports a *lane*: a verdict on the
whole change rather than on one path. It holds only while every changed file
belongs to it, and one file outside puts the change back in the ordinary
classified pipeline. `.gitlab-ci.yml`'s `orbit_lane_admits` holds the job list
for each.

| Lane | The change touches only | Jobs it runs |
| --- | --- | --- |
| documentation (`risk=fast`) | prose, issue templates, policy files and unit-only tests | `classify`, the test chunks whose inputs changed, `fast_coverage`, `base_image`, `gitleaks`, `licence_policy` where the file is one it reads; a change to `supply-chain/licence-policy.yml` also runs the image build (`build_image`) and the system jobs, because the Dockerfile fails the build on an apk licence that file does not allow (#1823) |
| ignore/policy (#889) | `.gitleaksignore` | `classify`, the test chunks whose inputs changed, `gitleaks`, `licence_policy`, `supply_chain_source` |
| CI definition (#889) | `.gitlab-ci.yml`, `scripts/ci/`, the classifier and the tests that read the pipeline file | `classify`, the test chunks whose inputs changed, `fast_checks`, `fast_coverage`, `gitleaks`, `supply_chain_source`, `code_scanners`, `knip_scan` |

The documentation lane is the risk classifier's `fast` result and predates the
other two: it shortens the pipeline by axis, so a job still runs when its own
axis asks for it. The two lanes below it are lists, and a job the list does not
name does not run whatever its axis says.

A lane is a merge-request economy, whether or not the diff runs against the
full gate. The `classify` job forces the *lane* to `full` on a push to `dev`,
`preview`, `main` or `hotfix/*` and on the merge request into `main`, so a
delivery push and a promotion always see every axis a job might ask for,
never the narrow ignore/policy or CI-definition lists. Which jobs actually
*run* is a separate question, decided per job by its own axis and, for the
system-risk lane, by `orbit_full_gate` below.

Nothing above can make a merge request run *more* than its diff asks for, and
sometimes a change deserves the whole gate before it merges. The label
`ci: acceptance` on the merge request is how to ask (#572): `classify` reads
`CI_MERGE_REQUEST_LABELS`, turns every flag on — lane `full`, system risk,
launcher install compatibility included — and says so in its log, so a full
run on a small diff is never a mystery. Remove the label and the next pipeline
is classified again. On a merge request into `dev` the label also brings back
the browser jobs (#1514). Adding a label starts no pipeline: start one on the
merge request afterwards (Pipelines tab, "Run pipeline").

A branch pipeline leaves the acceptance jobs manual, so playing one there asks
for the same thing.

`scripts/ci/` sits in the CI lane by the owner's decision on #889. Several of
those scripts are the acceptance stage's own checks, so a change confined to
the CI-definition lane's own merge request does not exercise them: that lane
runs the test chunks whose inputs changed, `fast_checks`, `fast_coverage`, `gitleaks`, `supply_chain_source`, `code_scanners` and `knip_scan` only, and
skips the acceptance stage entirely. One exception (#1231): where a merge
request changes the publish path, `build_image` and `build_launcher_branch`
build in this lane too, so that `publish_rehearsal` has an image to publish;
the jobs that test the image still skip. `scripts/ci/` matches no path in
`classifyCiRisk`'s `fastPatterns`, `systemPatterns` or `integrationPatterns`,
so it falls through to the function's catch-all default, `CI_RISK.SYSTEM`
(`scripts/classify-changed-paths.mjs`) — the same default `.gitleaksignore`
gets. That means a push to `dev` that changes a `scripts/ci/` file still
carries `ORBIT_SYSTEM=true` and still reaches the jobs `.system_lane_gate`
protects (`smoke` among them), even though `dev` no longer forces the full
gate. A changed CI script is exercised on the push that changes it, not
deferred to the next promotion.

### Testing what changed on `dev`, and the full gate at promotion (#1078)

Owner ruling, 2026-09-21: a push to `dev` tests what the push changed, the
same as a merge request; the full suite — the catch-all sanity check against
accidental drift — runs again in full only at the `dev -> preview` promotion.

`.gitlab-ci.yml`'s `orbit_full_gate` names the events that run every
`.system_lane_gate`-gated job (`smoke`, `smoke_local_only`, `acceptance`,
`build_image`, `repair_journeys`, `supply_chain_image`,
`supply_chain_source`) whatever the diff holds: a push to `preview`, `main`
or `hotfix/*` (`orbit_on_delivery_branch`), and the merge request into
`preview` or `main` — the two promotion gates. A push to `dev` is no longer
one of them, so these jobs now run on `dev` only when the pushed diff itself
carries the relevant risk, exactly as they already did on an ordinary merge
request. `fidelity` gates on `ORBIT_WEB` directly and never called
`orbit_full_gate` even before #1078, so it is unaffected by this section;
#1078 brought `smoke`'s click-through suite into the same shape by wrapping
only its `scripts/test-frontend.sh` call in a check of its own. Since #1181
that check reads `ORBIT_E2E`, not `ORBIT_WEB`: the same front-end paths plus
`tests/e2e/` and `scripts/test-frontend.sh`, so a merge request that only
adds or changes a spec runs the suite before merge (`smoke_webkit`
reads the same axis). When that check says no, the job ends there, before it records
reuse evidence (#1187): a run that never clicked through must not be one a
later pipeline can stand on. The rig jobs stay on `ORBIT_WEB`, because a
spec cannot move what they photograph. `smoke`'s
runtime-property checks (`verify-health-endpoint.sh`,
`verify-startup-banner.sh`, `verify-nonroot-runtime.sh`,
`verify-privacy-boundary.sh`) stay unconditional, because they prove the
image runs at all and every change can break that.

(#1412 has since taken the browser jobs off merge requests into `dev` and the
`dev` push altogether; see the section on nightly browsers above. The axes
still decide what a promotion reaches.)

The trade-off is accepted knowingly, not a side effect: a change that carries
no web risk and no system risk by `classifyCiRisk`'s reckoning — for example a
server route, a schema change, or a dependency bump that moves a rendered
value without touching `web/` — is not caught on the `dev` push that
introduces it. It is caught at the `dev -> preview` promotion, where
`orbit_full_gate` now includes `preview` as a merge-request target, so every
`.system_lane_gate`-gated job that the diff's own `ORBIT_LANE` reaches runs
for real. That is later, and against whatever else has landed on `dev`
since, so unpicking it costs more than it would have on the merge request. A
reader meeting a red `dev -> preview` promotion should expect this, not
treat it as a surprise.

`orbit_full_gate` answering yes does not by itself widen `ORBIT_LANE`, nor
the browser checks' own axes; `classify` does both. It forces the lane to
`full` for a push to any delivery branch and for a merge request into
`preview` or `main` (#1092), so a promotion whose whole diff sits in a narrow
lane still runs the acceptance stage. On the same events, except a push to
`dev`, it also switches `ORBIT_WEB` and `ORBIT_E2E` on (#1186), so the
`screens_chromium` and the stack browser
suites run at promotion even when its diff never touched
`web/`.

### Standing on an earlier run (#898, ADR-0028)

A fix pushed after one red job used to rerun every job that had already
passed. Now each job's reuse key is one SHA-256 over three axes: the checkout
minus that job's deny-list (`scripts/ci/job-inputs.json` — what the job
provably does not read, not what it is guessed to read), the job's own CI
definition (its block of `.gitlab-ci.yml` with every anchor, `extends` and
global block it reaches, the `scripts/ci/**` files that text calls, and the
reuse scripts; ADR-0028's 2026-10-29 amendment, #1546: a change to one
job's YAML reruns that job and nothing else, where it used to rerun
everything), and, for the six jobs that test the image (`smoke`,
`smoke_local_only`, `acceptance`, `repair_journeys`,
`launcher_install_compat`, `supply_chain_image`), the image's content ID.
`fidelity` has no artefact axis — it is keyed on the whole checkout, a
deliberate simplification rather than hashing the built `web/build` site.
The shard is the unit (#1546): a sharded job (`shards` in
`job-inputs.json`) is the GitLab jobs `rig_webkit 1/4` … `rig_webkit 4/4`,
each looked up and recorded under its full name, with one key for all of them.
`smoke 1/2` and `smoke 2/2` (#2166) are the same, though their key is finished
in `build_image` from the one source key `classify` publishes for `smoke`.
One shard's pass never stands for another's, and changing the count orphans
the old evidence because the names no longer match. The evidence file is named
by the job's slug (`ci-evidence/rig-webkit-2-3.json`), since the slash in the
name would make a folder. The same slug now names the file for every job, so a
job whose name contains `_` (`rig_chromium`, `screens_chromium`) moved from
`ci-evidence/<job>.json` to `ci-evidence/<slug>.json`: the first pipeline after
that change finds no earlier evidence for those jobs, and they run once
instead of being reused.

`build_image` always builds — it no longer skips — and, once the build
finishes, always computes the content ID: a SHA-256 over the runner image's
ordered layer content hashes, excluding the final per-commit stamp layer
(`scripts/ci/image-content-id.sh`). `classify` computes and looks up the
evidence for the source-keyed jobs (`fast_checks`, `fidelity`) before
anything is built; the test chunks keep records of their own (ADR-0052);
`build_image`
finishes the six image jobs' keys once it has the content ID and looks those
up too (`scripts/ci/reuse-lookup.mjs`). Where a lookup finds a passing run on
the same key, the job stands on it and stops; where it does not, it runs.
`build_image` itself is not a reuse candidate — it is not in
`job-inputs.json`, and it always builds.

The lookup walks the project's 20 most recent pipelines on any ref, newest
first, not only this merge request's own — a pass on `dev` or another branch
against the same content counts. It believes evidence up to seven days old,
from the job's `finished_at`, matching ADR-0020's publication rule. Delivery
pipelines (`dev`, `preview`, `main`, `hotfix/*`) never consume evidence, only
record it, so a flaky pass can carry a merge request no further than the next
full run (#1078 changed what `dev` admits, not this; `classify` reads
`CI_PIPELINE_SOURCE` directly, without sourcing `.reach_helpers`). The proof is `ci-evidence/<slug>.json` (<slug> is GitLab's `CI_JOB_NAME_SLUG`), written as the job's own
last script line and naming the key and any older run it stood on, so a job
that skipped itself leaves nothing and is never reused; a missing or
malformed artefact, or any lookup failure, reads as "no reuse".

Two ways to force a rerun regardless: the merge-request label `ci: rerun`,
and `ORBIT_REUSE=off` on a pipeline started by hand. The lookup reads the
API with `ORBIT_REUSE_TOKEN`, a read-only, unprotected credential the owner
created for exactly this; nothing falls back to `BASE_REPIN_TOKEN`, which can
push and has been protected since #1084 (it was the fallback until #1412). The
nightly check reads the pipelines API with the same token alone. Without it
every merge-request verdict is "runs" — the safe direction.

The tests run as chunk jobs (#2128; `ci/chunks-jobs.yml`, generated from
`ci/chunks-manifest.yml`), one named job per chunk of test files, each running
exactly its own files with no shards:

- the node chunks (`test:node:*`) run on the unprivileged `big` and `light`
  lanes (`scripts/ci/chunks-jobs.mjs` names the ones on `light`), and each
  writes a Vitest coverage blob that `fast_coverage` merges, publishing
  `coverage/` and running the floor check (#1933);
- `test:node:docker` runs on the privileged `orbit-build` lane the suites
  confirmed (by running them with `docker`
  absent from PATH, `big`'s real condition) to need the Docker binary or a
  daemon: `src/lib/recovery-bundle.parity.test.ts` and
  `scripts/test-e2e-local-reuse.test.mjs` (#947), which spawn scripts that
  gate on `docker`, `scripts/app-memory-limit-contract.test.mjs` (#1429) and
  `scripts/dev/test-bed-compose.test.mjs` (#1158, #1445, #1642), which render
  `docker compose config`;
- the integration chunks (`test:integration:*`) run against a PostgreSQL
  service.

`fast_checks` runs type-check, lint, the web build and the render proof and
publishes `web/build/`. Every check runs in exactly one job. A chunk
runs its files in full, or is skipped because it has passed on the same inputs.

The acceptance stage waits for `fast_checks` and `fast_coverage` (which needs
`chunks:run`, and so every test chunk), so a red
one of them costs no image build, no browser suite and no installer run. It no
longer also waits for
`gitleaks`, `licence_policy` and `supply_chain_source` (#945, owner ruling on
#923 rec 16b, 2026-09-09): those three queued 541–1105 s on the shared
`light` lane for about 68 s of actual policy work, holding the stage back by
over five minutes. A red one of the three still fails the pipeline overall —
none is `allow_failure: true` — it just no longer blocks a job that never
reads its result; the acceptance stage keeps running rather than being
cancelled (ADR-0028 §5 removed the project's `auto_cancel` on job failure).
The rig jobs still wait for all five: `fast_checks`, `fast_coverage`,
`gitleaks`, `licence_policy` and `supply_chain_source`.

`sidecar_images` and `launcher_install_compat` (#944, owner ruling on #923
rec 16a, 2026-09-09) used to queue for a slot and only then, inside
`script:`, read a classifier dotenv variable and decide there was nothing to
do — 143–300 s of `big` plus a 443–589 s queued tail on nearly every merge
request, for a job that never ran. `rules:` is evaluated before any job runs
and cannot read that dotenv artifact, so both jobs now decide with
`rules: changes:` instead, which reads the merge diff directly. Delivery
branches and the merge request into `main` still run both unconditionally.
`launcher_install_compat`'s list is an exact copy of the classifier's own
`launcherCompatPatterns`. `sidecar_images`' list is deliberately wider than
the classifier's `ORBIT_SYSTEM` axis: that axis defaults an unmatched path to
system risk, which `changes:` cannot express as a negation, so the list
covers everything except what the classifier calls definitely fast (`docs/`,
root-level markdown, `LICENSE`, `.gitignore`).

### Two more caches: the image build and the vulnerability database (#946)

`build_image` rebuilt its `deps`, `web-deps` and `cli-builder` stages from
scratch every pipeline (#923 finding 6a: 0 `CACHED` lines, ~26 s, even when
the lockfile had not changed). It now reads and writes a BuildKit registry
cache, one tag under this project's own registry
(`$CI_REGISTRY_IMAGE/build-cache:main`). Every build reads it; only a
delivery-branch push writes it, the same trust boundary `record_image`'s push
already draws — an ordinary merge request never writes the shared cache, only
benefits from what the last delivery push left there. The export is a
separate, best-effort build of the same already-warm graph rather than folded
into the main build: a combined build-and-export fails the whole build when
the push fails, where an export-only invocation cannot touch the image
already built. A registry outage or a login failure degrades to an uncached
build, never a red pipeline.

Dead code and duplication are reported, not yet blocking (#1596). jscpd
(duplicated TypeScript, JavaScript and Svelte) runs in `code_scanners` beside
#1592's scanners, a release binary pinned by checksum in
`scripts/ci/ensure-jscpd.sh`. knip (unused files, exports and dependencies,
read with `knip.json`) runs in its own `knip_scan` job, from the separate,
Renovate-ignored `tools/knip` manifest with `--ignore-scripts` installs, inside
a nested container with no network and a read-only root. Reports:
`.orbit-code-scan/jscpd.json` and `knip.json`.

The three Trivy scanner jobs (`supply_chain_source`, `sidecar_images`,
`supply_chain_image`) each downloaded the ~111 MB vulnerability database
fresh on every pipeline (#923 finding 6c). They now share one GitLab `cache:`
key, dated inside by the job rather than by the key — GitLab's own
`cache:key:` has no way to read today's date, so each job instead looks for a
subdirectory named for the current UTC date and downloads only when that is
missing, removing whatever is left from an earlier day first. A calendar-day
boundary is the whole invalidation story and happens to match Trivy's own
update cadence, so nothing here can serve a database more than about a day
old; a cold miss (first run of a new day, or an empty cache) costs exactly
what every run cost before this.

### The second browser lane: an Orbit with no identity provider (#916)

Since [ADR-0023](adr/0023-registration-linking-and-recent-authentication.md) §1
an identity provider is optional. An install that never configures one is a
supported deployment, not a broken one, so the browser evidence has to cover
it — and `smoke`'s stack cannot, because it has a provider and its specs sign
in through it.

`smoke_local_only` is that second lane. It runs the same job shape as `smoke`
against the same tested image, with `compose/docker-compose.local-only.yml`
in place of the OIDC and mail overlays: `ORBIT_AUTH_OIDC=false`, and no
provider sidecar at all. It runs the short list in
`tests/e2e/local-only-specs.txt` rather than the whole suite — the claim from
the container's own log, the first administrator's password, signing out and
signing back in, and the signed-out privacy checks, which are the journeys
that only exist when there is nothing else to sign in with.

`scripts/test-e2e-local.sh --profile local-only` is the same stack locally,
and reads the same list file, so a spec added to the lane reaches both callers
or neither.

Two things this lane does not change. It gates a merge on the same rules as
`smoke` and nothing else moves; and the ordinary suite still runs against the
provider stack, because most of Orbit has nothing to do with how anyone
signed in.

The negative half lives in the provider stack instead:
`tests/e2e/bootstrap-protection.spec.ts` proves that an unclaimed instance
refuses to start a provider sign-in at all ([ADR-0022](adr/0022-bootstrap-claim-and-lost-administrator-recovery.md)
§2), which is a refusal that only exists where there is a provider to refuse.

### Launcher install compatibility

`launcher_install_compat` (`.gitlab-ci.yml`) installs Orbit through a real
orbit-launcher build against the merge request's own `scripts/install.sh`
and the image the same pipeline built, served from a loopback registry the
way the `acceptance` job serves it. Because the image carries its own
helpers — `configure.sh`, `installer-ui.sh` and the rest of
`deployment_assets` (ADR-0019) — the pairing under test is the commit's
installer with the commit's helpers, so a changed helper that breaks the
launcher journey turns this job red before it reaches `preview`. Green means
the launcher contract (`--plain`, `--install|--update|--repair`) and the
journey it drives both hold for this commit. Line grammars are still enforced
per merge request, against `docs/engine-events.md`, by
`scripts/engine-events.test.mjs` (the `phase=...` event stream) and
`scripts/configure-check-contract.test.mjs` (`configure.sh --check`'s readiness lines).
Ruling: #606; pairing against the pipeline's own image: #736, delivered with
#890.

The job runs as two chunks side by side (`parallel: 2`, #1741, #2176), each
standing on its own reuse evidence as `launcher_install_compat 1/2` and
`launcher_install_compat 2/2`. Chunk 1 runs `TestLive_InstallHealthyEndpointThenRemove`
and `TestLive_InstallPortConflictFailsCleanly` by exact name and fails unless
both pass; chunk 2 runs everything else (`-skip` of the same two names), so a
test the launcher adds later always runs somewhere. A chunk where nothing ran
fails. The suite's limit is 15 minutes and the job's 23 minutes. Each chunk
keeps its own raw log and artifacts, named by chunk.

Merge requests run static and unit checks without a production application or
container build. Every accepted push to protected `preview` or `hotfix/**`
runs the complete exact-image system and publication path, so integration and
release evidence is never inferred from a cheaper merge-request lane. Until a
forge-native combined-state queue is available, only one release train is
admitted to protected CI at a time while
independent implementation and local validation continue concurrently.

### Launch timing: by hand on a quiet host, no pipeline (#2039)

Since #2039 (owner answer 46) no pipeline measures speed. The `launch_timing` job
is gone; `scripts/dev/run-benchmarks.sh` runs the `launch-timing` project, the
three speed tests under `tests/benchmarks/` and the report, by hand, on a quiet
host. What follows is the history of why the measurement left every merge (#1048).

Frame timings through the launch hand-off used to run on every front-end
merge request, because `web/package.json`'s `fidelity` script was a bare
`playwright test` and so collected `launch-timing.spec.js` along with the
screen comparisons. On a shared host the run-to-run noise was larger than the
effect being measured: the same unchanged build photographed twice differed by
up to 189 pixels, and a CSS-only phase nobody had touched moved as much as the
phase under test (measured on #873, 2026-09-17). A correct fix could read as a
regression and a bad one as a win.

The spec is now its own Playwright project. `fidelity` runs the `fidelity`
project — appearance, every front-end merge request, unchanged otherwise — and
the `launch_timing` job ran the `launch-timing` project at the `dev` →
`preview` promotion: the push to `preview` that lands it (the merge request
into `preview` runs the quick checks only, #1546). That `rules:` condition is
written out rather than reusing `orbit_full_gate`, whose first arm matches every push
to `dev` — the merge frequency this job exists to escape — and whose second
targets `main`, which is the later gate.

The phone floor measurement (`pocket-measure.spec.js`, #1120) is a third
project, `pocket-measure`. It is nightly work, never a gate (ADR-0039 §6,
#1616; the rest of this paragraph records why, while it shared a job with
`fidelity`, the two never overlapped). It once rode the `fidelity` job as a
second Playwright run after the first (#1148); now it is the nightly-only
`pocket_measure` job. It compares no pixels, so it runs on four
workers; run beside the one-at-a-time appearance project it shared four CPUs
with it and failed that project's timing-sensitive tests, so the two never
overlap. Together they measured 16.7 minutes on a quiet host. The
`pocket_measure` job now runs the measurement alone, as two chunks
(`parallel: 2`, Playwright's own `--shard`, #2168), each with a 20-minute limit,
one after the other in the same resource group: the one job took 25 of its 30
minutes on a loaded night.

Quiet, as far as the lanes allow: the project's own `orbit-build` runner,
which no other project's jobs reach, in the last stage with no `needs:`, so
nothing else of Orbit's is running beside it, and a `resource_group` so two
promotions cannot measure at once. Both runners share one host, and M11 rules
out new capacity, so another project's shared-runner work is residual noise
that cannot be removed here.

The comparison is candidate against candidate.
`scripts/ci/launch-timing-report.mjs` collects the per-pack numbers, reads the
report this job left on `preview` at the previous promotion, and prints the
two side by side with the commit range between them, which is what a
regression is bisected over. It takes no verdict from the numbers: nobody has
measured this measurement's noise floor on the quiet lane, and a threshold
invented before that is how #873 went wrong. Three or four promotions' reports,
or one run with `--repeat-each`, would earn one. The trade the owner accepted
(2026-09-18): a signal you can trust, late, instead of one you cannot trust,
immediately.

### Required behaviour

- Superseded runs are cancelled where safe.
- Pull requests have read-only permissions and never publish mutable release
  tags.
- Third-party actions are pinned to reviewed immutable commits.
- Dependency-change review uses read-only permissions, blocks newly introduced
  high/critical vulnerabilities in every scope and enforces the approved SPDX
  licence set.
- Test data and OIDC identities are disposable.
- Secrets are unavailable to untrusted pull-request code.
- Build output is identified once, loaded into Compose for system tests, and
  published only if that exact identity passes.
- AMD64 is the supported preview architecture. ARM64 publication requires a
  dedicated exact-image validation path before it can be enabled for a preview
  or release.
- Reports required for diagnosis are retained for a bounded period.
- Raw secret matches are never retained as artifacts; CI uploads only sanitized
  finding identity and policy decisions.
- High and critical dependency/image findings fail closed unless an owned,
  justified, linked and unexpired vulnerability exception matches exactly.
  All repository secret findings fail closed without an exception path.
- Scanner and attestation tooling is immutable at execution time, with
  provenance, licence, update ownership and review dates recorded in the
  [supply-chain policy](supply-chain.md).
- Upstream build, database, scanner, parser, optional-AI and disposable-test
  images are pinned to reviewed Linux/AMD64 manifests. Configuration tests
  reject untracked mutable references, and pulled Orbit deployments require an
  explicit application digest.
- Stable promotion accepts only a tested protected preview, derives its
  semantic version from the image, validates its source revision in `main` plus
  exact `main` tree identity, and never replaces an existing Git version.

## Required test scenarios by risk

### Authentication and authorization

- signed-out, malformed-session, disabled-user, member, owner, outsider and
  instance-administrator cases;
- removed membership and rotated/revoked session on the next request;
- cross-household identifiers return non-disclosing responses;
- missing/wrong CSRF and origin fail before mutation;
- provider discovery, signature, issuer, audience, nonce, PKCE and callback
  failures.

### Data and lifecycle

- fresh migrations and upgrade from the oldest explicitly supported version;
- concurrent ownership, quota, lease and state-transition conflicts;
- worker crash after claim, after durable intent, and after external side
  effect;
- synchronous clean `201`, invalid/malware terminal discard, retryable
  unavailable/timeout/protocol `202` recovery, generic scanner-error `503`,
  repeat-request idempotency and `409` content/scope mismatch;
- encrypted staging privacy/AAD separation, no download/draft/parse/action
  authorization, duplicate workers, ten-minute lease expiry and stale-worker
  fencing, restart recovery, five attempts/manual retry/24-hour expiry that
  never runs out while the scanner is unreachable (#1419), purge failure backlog, and reviewed pending attachment;
- backup/restore with missing, extra, corrupt and mixed-state document objects;
- backup/restore with in-flight encrypted scanner stages, correspondence
  validation, lease reset and requeue, with no plaintext quarantine archive;
- wrong or missing recovery key and interrupted restore;
- archive conflict and failure atomicity.

### Hostile inputs and integrations

- MIME mismatch, truncation, oversize, traversal, malformed document and
  malware cases;
- parser timeout, oversized output and hostile extracted instructions;
- provider outage, timeout, rejection, malformed response and bounded retries;
- admin counts/categories/expiry/retry/purge surfaces and user distinctions
  between recoverable outage, active retry, terminal rejection and success;
- no private content, filenames, addresses, endpoints, tokens or raw provider
  errors in logs and administrator responses.

### User experience

- authenticated core journeys on desktop and mobile;
- keyboard-only operation, focus management, text scaling, themes, contrast and
  automated accessibility;
- offline snapshot isolation, queued-command conflicts, retry, logout and local
  storage clearing if offline support remains advertised;
- understandable feedback timing and recovery from failed actions.

## Definition of done

An issue is complete only when:

- its acceptance criteria and non-goals still match the delivered scope;
- required tests were added and pass locally or in the strongest available
  clean environment;
- negative security/privacy cases pass;
- migrations, backward compatibility, backup/restore, deployment and rollback
  effects are addressed;
- documentation and ADRs reflect durable decisions without duplicating live
  status;
- the final diff is reviewed for unrelated files, secrets, personal data,
  debug output and dependency surprises;
- required CI passes;
- manual preview evidence is linked when the issue changes a real provider,
  deployment, upgrade, recovery, browser, or hardware-dependent boundary;
- protected-preview evidence is required at the feature-complete
  release gate.

Issue closure records the pull request and evidence. Passing unit tests alone is
not sufficient evidence for a cross-boundary change.
