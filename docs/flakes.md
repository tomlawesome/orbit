# Flakes

A flake is a check that failed and passed again on unchanged code. One heading
per flake, one line per sighting: `date · commit · pipeline/job · symptom`.
The third sighting under a heading gets an issue, linked from the heading;
fixing the cause deletes the heading in the same commit. Name a sharded browser
job as GitLab does (`pipeline 3600 / rig_webkit 2/3`); the heading carries the
test's own name, which does not move with the shard.

## Full `npx vitest run`: mass timeouts at host load about 50 (host)

- 2026-11-15 · local, chore/next-4 on 5b3cdc20 plus the #1848 D-F8 change (sidecar-freshness-issue.sh only) · load average 47-52 · 54 tests in 15 files hit their deadlines (`runRepair`/`runInstall` child killed, `Test timed out`, one 54 ms > 50 ms timer check): scripts/install.{readiness,renamed-folder,rollback,update-profile,update-retire-smtp,interrupts-journal}, scripts/repair-{preconditions-1804,restore-guard,retire-smtp-1817,start-services}, scripts/ci/{import-door,upgrade-versions}, scripts/gitlab-ci-lanes, scripts/web-build-stamp, src/server/portable-archive-container. The 15 files re-run with 4 workers passed 740/740. First sighting.
- 2026-11-15 · local, chore/next-4 on 26da27ce plus the #1848 SEC-D-S4 change (github-await-handoff.sh only) · full `npx vitest run`, load average about 40 · 9 tests in 6 files timed out (check-svelte-server-parse child deadline, `Hook timed out`, `Test timed out`): scripts/check-svelte-server-parse, scripts/web-build-stamp, tests/unit/administration-{failed-card,mail-settings}-screens, tests/unit/v19-mail-sender-check, tests/unit/v19-tour-chapter-the-item. Re-run with 4 workers: 178/178. Second sighting.

## tests/integration/portable-archive-review-lease.test.ts "ruling 1: the heartbeat runs while one long document is being staged ... lease_renewed_at moves forward ..." (and the two ruling 9 tests after it, as a knock-on)

- 2026-11-15 · !1325 dev 13eec37c · pipeline 4218 / integration 3/4 (job 51434) · timed out at 300 s on a loaded runner (job 888 s against ~500 s usual); the ruling 9 tests then failed with document_not_found. The same tree passed in pipeline 4211. First sighting.

## src/server/documents/preview.test.ts "renderDocumentPagePreview (real pdftoppm/pdfinfo) > passes an already-raster PNG through, downscaling ..."

- 2026-11-15 · !1325 dev 13eec37c · pipeline 4228 / fast (job 51590) · timed out at the 5s default on a loaded runner; retried as job 51647. First sighting.
- 2026-12-05 · !1546 2b593a7b7 · pipeline 6469 / fast 1/2 (job 77847) · `Orbit could not draw a picture of this document` on a loaded runner; the change touches none of it. Retried as job 77932, passed. Second sighting.

## scripts/web-playwright-config.test.mjs "web/playwright.config.js rig projects > has the five rig projects"

- 2026-11-20 · !1438 7a4f3b1b · pipeline 4984 / fast (job 59774) · `Test timed out in 5000ms` in a 1429 s run on a loaded runner; the change touches none of it. First sighting.

## tests/unit/v19-tour-chapter-the-item.test.mjs "the chapter played for real > a jump mid-chapter puts everything back, the row too — clear(), the same law unread() gives unwear()" and "... > leaves the real DOM exactly as it found it once the film is cleared"

- 2026-11-20 · !1438 7a4f3b1b · pipeline 4984 / fast (job 59774) · both `Test timed out in 5000ms` in a 1429 s run on a loaded runner; the change touches none of it. First sighting.

## tests/integration/imap-attachment-processing.test.ts "records discard purge intent before an injected storage failure and retries safely"

- 2026-11-15 · local, chore/next-4 at 33e1669d plus the #1848 A-F2 change (sender clock only) · all mail and imap integration files together on a loaded shared host · `Test timed out in 15000ms`. A re-run of the file passed 15/15. First sighting.

## tests/unit/system-status-route.test.mjs "answers the real per-service state for a signed-in reader (positive case)"

- 2026-11-15 · local, chore/next-4 on 635b8481 plus the #1848 O-R1 change · full `npx vitest run`, host load about 31 · timed out at 5 s with `connect ECONNREFUSED 127.0.0.1:3000`. A re-run of the file passed. First sighting.

## tests/unit/v19-home-drawer-attach-id.test.mjs "keeps the id when the attach landed but the read failed, and sends it again on a re-pick"

- 2026-11-15 · local, chore/next-4 on 635b8481 plus the #1848 O-R1 change · full `npx vitest run`, host load about 31 · timed out at 5 s. A re-run of the file passed. First sighting.

## scripts/repair.test.mjs "restores the .orbit-config.rollback copy into .env-orbit, removes the rollback file, and ends healthy" (:3852)

- 2026-11-15 · local, chore/next-4 on 635b8481 plus the #1848 O-R1 change · full `npx vitest run` on the shared host · `runRepair: the child was killed after its 30000ms deadline` after its stdout already showed both actions done and 0 failed. A re-run of the file passed. First sighting.

## tests/unit/admin-sending-route-1629.test.mjs "GET /api/admin/sending answers the sending half as sending, no-store, read for the caller's own id" (and the next test, as a knock-on)

- 2026-11-13 · !1302 6028593c · pipeline 4068 / fast (job 50111, a retry) · the first test timed out at 5 s on its first `await route()`, the cold import of the route, on a loaded runner; the next test then got 200 for 403, as the timed-out test's still-running call took its one-shot mock. The same commit's first run passed the file (job 50081). First sighting.

## scripts/ci/upgrade-cell.test.mjs "upgrade-cell.sh: oidc stand-in provider (#1750)" (two tests of the block, the same 5s timeout)

- 2026-11-09 · fix/1535-repair-start e227e22b · local `scripts/test-backend.sh` (395s), shared host under load · "starts the tests/oidc sidecar with the stand-in issuer before step 4" timed out at the 5s default; the file alone passed on the rerun. First sighting.
- 2026-11-09 · feat/1419-held-view d37a4df7 · local `scripts/test-backend.sh` (408s), shared host under load · "stops the sidecar in clean-up after a failure in the old install (step 4)" timed out at the 5s default; the file alone passed on the rerun (59/59). Second sighting.

## scripts/repair-compose-from-image.test.mjs "repair.sh --check drift report ... shows exactly 20 differing lines and says more were not shown when there are more than 20"

- 2026-11-05 · fix/v038-batch-a-intake 8c2d0d58 (+ CI-rule edits nowhere near repair.sh) · local `pnpm exec vitest run scripts/ci/ scripts/*.test.mjs`, shared host under load · failed once; the file alone passed on the rerun (92/92). First sighting.

## tests/unit/auth-pending-login-session-callback.test.mjs "passes session creation as collectSignInApproval's own mint callback, not a separate call"

- 2026-11-04 · batch/v037-1 a5d0141f · local `pnpm exec vitest run --coverage`, shared host at load 35-65 · timed out at the 5s default (6.5s); the file's first test pays for the cold, instrumented import. Failed again run alone with two other files, then passed run alone (5/5). First sighting.
- 2026-11-20 · !1441 68d651e2f · pipeline 4980 / fast retry (job 59988) · timed out at 5 s, with "never calls createSession outside the callback" in the same file failing after it. Passed in jobs 59718 and 59854.

## tests/unit/portable-archive-download-route.test.mjs "answers 200 with the stream's bytes, Content-Length equal to sizeBytes, and the unchanged headers"

- 2026-11-04 · batch/v037-1 a5d0141f · local `pnpm exec vitest run --coverage`, shared host at load 35-65 · timed out at the 5s default (6.7s), the file's first test, as above. Failed again on one rerun, then passed (5/5 with the file above). First sighting.

## tests/unit/document-responses-null-csp.test.mjs "the download route: the document's bytes as a file"

- 2026-11-04 · batch/v037-1 a5d0141f · local `pnpm exec vitest run --coverage`, shared host at load 35-65 · timed out at the 5s default; passed on the rerun (4.5s). First sighting.

## availability-route.test.mjs "GET /api/auth/availability carries phase: starting straight from getBootPhase" (#869)

- 2026-09-27 · 6420d955 (+ #1003's uncommitted notification-history work, nowhere near auth/availability) · local `scripts/test-backend.sh`, worktree `1003-notification-history`, seven agents building in parallel on the same shared host · timed out at the 5s default in a run that took 393s overall against 232s for the same file set minutes before, with unrelated files failing alongside it — wall-clock-under-load, not this test. First sighting.
- 2026-09-27 · 6420d955 (+ #1002's uncommitted desk archive card, none of it near this route; six other worktrees building in parallel on this host) · local `scripts/test-backend.sh` · timed out at the 5s default; green on an immediate rerun of the file alone (2.1s for all 6 tests). Same wall-clock-under-load shape as the check-base-image-current.test.mjs flake (#1134, since fixed); first sighting for this test.

## extraction-shortlist-recall.test.ts "countShortlistRecall over real corpus pages adds to the tallies it is given rather than replacing them"

- 2026-09-27 · 6420d955 (+ #1003's uncommitted notification-history work, nowhere near document extraction) · local `scripts/test-backend.sh`, worktree `1003-notification-history`, seven agents building in parallel on the same shared host · timed out at the 5s default in the same heavily-loaded run as the sighting above. First sighting.

## web/tests/rig/v19-keyboard.spec.js "settings: reached via the account panel" (was tests/e2e/v19-keyboard.spec.ts:432, moved by #1609; the sightings below are from there)

- 2026-09-08 · af13319 · local `scripts/test-e2e-local.sh`, kept stack, 10 repeat runs · failed 2 of 10. The settings sessions list renders one "sign out of <device>" button per session and is unbounded, so on a stack reused across runs (168 sessions by the tenth) `auditTabOrder`'s 60-stop cap is exhausted, and `readSessions()` resolving after `.cards` lets rows arrive after the visibility snapshot. Likely fix shape: the `.cand` exclusion the household test already uses.
- 2026-09-20 · c463c2f · pipeline 1335 / smoke (job 17734, !958, mockups and docs only — no `web/` change) · the same test, now at `:437`, desktop-chromium. Passed on the retried job 17753 on the same commit. Second sighting.

## repair_journeys: hostile-value-privacy-negatives, "could not start the labelled container vector"

- 2026-09-09 · 9e27d38 · pipeline 822 / repair_journeys (!908) · `docker run … busybox:stable sleep 600` failed after the four journeys before it passed; the job was green on 810–815 the same morning on unchanged harness code (M7 touches nothing in `scripts/test-repair-journeys.sh`). The `docker run` sends its own output to `/dev/null` (`test-repair-journeys.sh:955-960`), so the log cannot say whether it was a Docker Hub pull failure or something else; the next sighting should show that output first.
- 2026-10-18 · 5b460996 (!1074; launcher pin and Go image only since the green c9df1a49 run, nothing the repair journeys read) · pipeline 2702 / `repair_journeys` job 37078 · same message, after the four journeys before it passed; the log does not name the docker error. Second sighting.

## v19-tour.spec.ts:354 "journey 1: the first landing on home gets the walk, and skipping ends it"

- 2026-09-15 · 332f237 · pipeline 1127 / smoke (job 13936, !918) · desktop-chromium — `page.evaluate: Execution context was destroyed, most likely because of a navigation`. Playwright reported it flaky: it failed once and passed on its own retry inside the same run, so the job was green.

A `page.evaluate` racing a navigation is the spec reading the page while the
walk is still moving it, not a product fault on the evidence so far. One
sighting proves nothing either way.

## migrations.test.ts "migrates every current migration into a fresh PostgreSQL 18 database"

- 2026-09-10 · `feature/m8-tier2` · local `vitest run --project integration tests/integration/migrations.test.ts` against a disposable PostgreSQL 18 container · failed once, then passed on three consecutive re-runs of the same file on unchanged code. The failing run took 18.8 s against 1.4–1.8 s on each passing run, so it looks like contention with the containers the other migration scenarios in the same file create and drop, rather than a schema-contract mismatch. First sighting; no issue yet (an issue on the third, per the testing-and-ci skill). The next sighting should capture the assertion itself, which this one did not.

## fidelity: `first-run-error matches its mockup (porting)` — the mockup capture drifts, the app render does not

- 2026-09-16 · 55f8e36 · pipeline 1159 / fidelity (job 14458) · 5458 of 1,600,000 pixels differ (0.3411%) against a 0.1000% budget, the other 44 tests green and the job healthy at 2.5 minutes. The diff is confined to the card's text block (x 650-948, y 330-672): the app draws "already exists here—" and the mockup "already exists here —", about a pixel apart vertically. The same screen's baseline test passed at 0 pixels in the same run, so the app render is byte-identical to what is committed and only the freshly-captured mockup moved. Job 14352 ran the full gate on this merge's own parent 1dfdee1 two hours earlier and got 13 pixels on this same test, with every other screen's count identical across the two runs — so the merge (`feature/m8-addresses`, whose only web file is a new refusal in `login/+server.js`) cannot have caused it. 13 to 5458 pixels on an unchanged app render points at text shaping in the mockup capture; the host has only ten fonts and substitutes silently, which is the first thing to check on the next sighting.

## extraction-shortlist-recall.test.ts "adds to the tallies it is given rather than replacing them" (first seen alongside a password.test.ts timeout, since fixed under #1104)

- 2026-09-18 · `fix/m9-surface-bugs` · local `pnpm run test` (whole unit suite, 270 files in parallel) · both timed out at 5000 ms in the full run, then passed together in isolation (32/32, ~4.5 s for both files) on unchanged code. The full run was under heavy load (import phase 239 s, tests 833 s), so this reads as scheduler starvation rather than anything in either test — neither file changed on this branch. First sighting of each; no issue yet (an issue on the third, per the testing-and-ci skill).

## web/tests/rig/v19-keyboard.spec.js "administration: the local-user controls are reachable and announced" (was tests/e2e/v19-keyboard.spec.ts:568, moved by #1609)

- 2026-09-19 · d0d5b47 (+ #1062's uncommitted end-cap focus-ring work, none of it near administration) · local `scripts/test-e2e-local.sh --spec tests/e2e/v19-keyboard.spec.ts --project desktop-chromium` · the "send a new setup link" button was not found at all: `expect(locator).toHaveAttribute` on `.person` filtered to the row that is not "· you", timing out at 5s with "element(s) not found". The other 22 tests in the run passed. The same test passed on the same code in CI — pipeline 1281 / smoke (job 16738), `✓ 111 [desktop-chromium] ... (3.1s)` — where the run's only two failures were the belt end-caps #1062 was fixing. So the row either had no second person or had not rendered when the assertion looked, rather than the control being missing. First sighting; no issue yet (an issue on the third, per the testing-and-ci skill).

## extraction-shortlist-recall.test.ts:108 "adds to the tallies it is given rather than replacing them" — #1087

- 2026-09-22 · b7a5a883 (!964, which changes only the base-image digest in `Dockerfile` and `.github/supply-chain-policy.json`) · pipeline 1417 / fast (job 18983) · `Error: Test timed out in 5000ms`, 5535ms. Passed on the retried job 19206 on the same commit. `dev` ran the same test green at the same base on pipeline 1379.

The failure is a timeout, not an assertion: the test is synchronous, so it
exceeded the 5 s cap doing its own work. It is the only test in the file that
runs `countAll` over the whole real corpus twice (`SAMPLE.slice(0, 3)` and then
`SAMPLE`) instead of reading the `tallies` the describe block computes once, and
the `fast` project's `testTimeout` is `5_000` (`vitest.config.ts:81`). A loaded
runner is enough to push it over. If it recurs, the fix shape is a per-test
timeout on this one case rather than a global raise.

- 2026-09-22 · 25b3c913 (the `dev` merge of !966, which touches only `web/src` and one e2e spec) · pipeline 1454 / fast (job 19676) · `Error: Test timed out in 5000ms`, alongside a timeout in `password.test.ts`. Retried as job 19693 on the same commit: green, 273 of 273 files and 4338 tests. The diff cannot reach either file, and both failures were timeouts rather than assertions, which is why the job was re-run rather than investigated as a regression. Two pipelines were executing on the same host at the time — 1455 was started manually two minutes into 1454 — so the contention was partly self-inflicted. **Third sighting: #1087 filed.**

## v19-create.spec.ts:50 "the create form saves a real item into the orbit"

- 2026-09-22 · 4fc18a27, same session · local `scripts/test-e2e-local.sh --ci-cap`, `ORBIT_E2E_WORKERS=8`, desktop-chromium · `expect(page).toHaveURL(/\/home$/)` at `tests/e2e/v19-create.spec.ts:69` stayed on `/create` after 5000ms instead of navigating to `/home`. Did not occur at 1, 2 or 4 workers on the same code, only at 8. First sighting; no issue yet (an issue on the third, per the testing-and-ci skill).

## v19-entry.spec.ts:99 "a signed-out visit lands in login and returns to the page it wanted"

- 2026-09-23 · 079bd351 (#1080) · local `scripts/test-e2e-local.sh --ci-cap`, `ORBIT_E2E_WORKERS=4`, mobile-chromium · `expect(locator('.dialwrap, .mdial').visible()).toHaveCount(1)` at `tests/e2e/v19-entry.spec.ts:114` received `0` after 5000ms. The test seeds its own household a beat earlier, so there is nothing for another worker to have taken away; under four workers on a 0.6-cpu app the screen had simply not drawn inside the five seconds. Green at two workers in the run before. First sighting; an issue on the third, per the testing-and-ci skill.
- 2026-10-16 · 6f768016 (!1070, `dev` -> `preview`) · pipeline 2657 / smoke_firefox (job 36649), desktop-firefox · now at :102; failed once, passed on retry.

## v19-item-actions.spec.ts:188 "completing an item from the v19 view moves its orbit"

- 2026-09-23 · 079bd351 (#1080) · local `scripts/test-e2e-local.sh --ci-cap`, `ORBIT_E2E_WORKERS=4`, mobile-chromium · `page.waitForURL: Navigation failed because page crashed!` inside `settleArrival` (`tests/e2e/support/arrival.ts:29`). The browser process died, not an assertion: the host was carrying four chromium workers, the capped stack and other projects' containers, with 2.2Gi free of 23Gi and 10.6Gi of swap in use when the run started. Green at two workers in the run before. First sighting; an issue on the third.

## web/tests/rig/v19-keyboard-pocket.spec.js "inbox (pocket): fully reachable by keyboard" — rig-phone (was tests/e2e/v19-keyboard-pocket.spec.ts:570 on mobile-chromium, moved by #1609)

- 2026-09-27 · 7b812e69 (+ #1149's uncommitted home-dial Escape work, none of it near the inbox) · local `scripts/test-e2e-local.sh`, both projects, keyboard-pocket and mail-review specs together · `auditTabOrder` reported `Tab reached a control the screen does not show as visible: a "open the relay →"` — the empty queue's relay card (`.pki-quiet`, inbox/pocket.svelte) was on screen (the test's own `toBeVisible` wait had passed) but its pill was left out of the visible-controls snapshot, so the audit took it for an invisible stop. The same spec on the same code was green in the run before (one project, 18 of 19 passing) and in the run after (23 passed, 14 skipped). First sighting; the next one should record the pill's computed opacity at snapshot time, since the audit's `isReallyVisible` reads it.
- 2026-09-27 · 2bc73418 · local `scripts/test-e2e-local.sh`, full suite, mobile-chromium · the same `a "open the relay →"` report, on a branch that does not touch the inbox. Opacity not captured. Attempted fix in the same commit as this line: the spec now waits for `.pk-inbox`'s entrance animations to finish before the audit, as the household (pocket) test already does; delete this heading once CI has run it green a few times.

## Runner host killed two jobs at once with exit 137, mid-run

- 2026-10-03 · 58dec64f (!1017) · pipeline 2005, jobs 30264 (`smoke_webkit_mobile`) and 30265 (`smoke_local_only`) · both jobs' `step_script` sections ended at the identical second, `section_end:1791018971:step_script` at 09:16:11Z, and both then failed with `exit code 137` a few seconds into `after_script`. 30265 was still mid-pull of a 489MB image layer with no error logged first; 30264 was 15 tests from the end of its own run. Neither job's own log explains the kill -- a job container cannot see the host's OOM killer -- and `after_script`'s own "Cannot connect to the Docker daemon" is the same non-diagnostic noise already recorded under the `v19-first-run-door.spec.ts:250` heading above (#1096's own note), not evidence of cause here. The same pipeline's `smoke_webkit` (30263) had already finished 55s earlier, on its own `maxFailures` cutoff, with several previously-green tests failing or flaky (below) -- consistent with the host already under load before whatever killed the other two, though not proof of it. First sighting of two jobs dying together like this; a one-off host event, not a code suspect, so no issue yet.

## sign-in-methods.spec.ts:129, :162 and web/tests/rig/v19-axe-sweep.spec.js (was tests/e2e/v19-axe-sweep.spec.ts:372, moved by #1609), /settings never draws its cards — desktop-webkit (#1195)

- 2026-10-03 · 58dec64f (!1017) · pipeline 2005 / smoke_webkit (job 30263) · three in one run, all the `.cards`-never-renders shape #1195 already names: `:129` "the helm lists the sign-in methods an account actually has" and `:162` "a reader changes their password from the helm, inline" each timed out in `openSettings` (`expect(page.locator(".cards")).toBeVisible({ timeout: 30_000 })`, line 121) on both their attempts; `v19-axe-sweep.spec.ts:372`'s `/settings` case instead hung inside axe's own `.analyze()` for the full 60000ms test timeout on attempt 1, then hit "Target page, context or browser has been closed" on retry -- a hang rather than the quick element-not-found the other two show, but on the one screen #1195 already says draws broken. `:129` and `v19-axe-sweep.spec.ts:372`'s `/settings` case both already carry `test.fail(test.info().project.name === "desktop-webkit", ...)` from 00e44355, yet both are in this job's own failed-test list rather than reported as expected failures; `:162` carries no such marker at all. Not established here why the existing markers did not keep these out of the failure count, or whether #1195 is the whole explanation for the axe hang rather than a contributing one -- both worth the next sighting's attention. Not treated as a fresh flake needing its own issue: the cause is already #1195's.

## v19-explore-search.spec.ts:314 "clicking the note line's add act, at rest, opens /create" — desktop-chromium

- 2026-09-30 · 6f720bed (!1005, none of it in the search strip) · pipeline 1827 / smoke (job 26687) · `#strip-note .act` "add an item" resolved but stayed hidden for 5000ms; Playwright's in-job retry passed in 3.7s. First sighting.

## v19-explore-search.spec.ts, five tests in one run — desktop-webkit

- 2026-10-03 · 58dec64f (!1017) · pipeline 2005 / smoke_webkit (job 30263) · five tests in the same file and run, each an element or count that should appear after typing into `#explore` not showing within its 5000ms: `:161` "typing in #explore filters the results by title, section and provider" -- `#explore-results` never contained "Kwik-Fit MOT proving" (failed on both attempts); `:230` "#strip never draws below the field, even on a short viewport" -- `#strip` stayed `hidden` (passed on retry, 16.7s); `:260` "ArrowRight steps the strip's selection and Enter opens the selected entry" -- `#explore-results li` stayed at 0 of an expected 2 (passed on retry); `:284` "hovering a mark selects it" -- `#strip .match` stayed at 0 of an expected 2 (passed on retry); `:314` "clicking the note line's add act, at rest, opens /create" -- `#strip-note .act` "add an item" stayed `hidden` on attempt 1, and the retry was interrupted by the job's own `maxFailures` cutoff rather than failing on its own account. One sighting here covers all five rather than five headings, since they share one shape (search results not appearing in time) in one run; first sighting on desktop-webkit. `:314` has one earlier desktop-chromium sighting above with the identical locator and symptom (2026-09-30, pipeline 1827) -- not combined with this one, different engine. An issue on the third sighting of any of these on desktop-webkit.
- 2026-10-03 · 6ce69cf0 (!1017) · pipeline 2011 / smoke_webkit (job 30393) · `:296` "hovering a mark selects it" -- `#strip .match` stayed at 0 of an expected 2 for 5000ms, then passed on the in-job retry (12.8s). Second sighting of this one. The other four from the first line now carry `test.fail` under #1197 (the strip not opening on desktop Safari at all) and fail consistently rather than by chance -- `:161`, `:236`, `:269` held in pipelines 2009 and 2011, and `:326` (the add act hidden on both attempts here) was marked after this run. This hover test is the one that keeps passing on retry, so it stays unmarked and recorded here.

## backup-restore-cli.test.ts:337 "refuses (capacity-insufficient) before ever calling confirm(), when the document volume has no room"

- 2026-09-27 · 6420d955 (+ #1069's uncommitted desk-create work, nowhere near backup/restore) · local `scripts/test-backend.sh`, seven worktrees running it at once · `Error: Test timed out in 5000ms`, alongside the sighting below in the same file. The whole file passed alone immediately after on the same code — 24 of 24, the two above included, 60s total — so it is the 5s default under a very loaded host, not the test. First sighting.

## backup-restore-cli.test.ts:362 "refuses (restore-not-confirmed) and takes no checkpoint when confirm() returns false, only after preflight/capacity already passed"

- 2026-09-27 · 6420d955 (+ #1069's uncommitted desk-create work, nowhere near backup/restore) · local `scripts/test-backend.sh`, seven worktrees running it at once · `Error: Test timed out in 5000ms`, alongside the sighting above in the same file. Same rerun, same result: green alone. First sighting.

## pocket-measure.spec.js:540 "/home · film-create meets the pocket floors" — pocket-measure, 390x664

- 2026-09-30 · 0135f516 (!1006, the batch that built this film chapter) · pipeline 1855 / fidelity (job 27168) · `page.waitForFunction` hit the 60000ms test timeout. The same test passed on pipeline 1836 (same film code), and the job retried as 27270 on the same commit was green. First sighting; an issue on the third.

## v19-layout-and-themes.spec.ts:288, /settings/mail axe check in the retrograde pack — desktop-firefox

- 2026-10-15 · 0a2cec29 (dev, !1067 merged) · dev pipeline 2628 / smoke_firefox (job 36379) · "/settings/mail in the retrograde pack has no WCAG A/AA violations" failed its first attempt and passed on the in-job retry. The same parametrised axe check as #1307, on another screen. First sighting.

## v19-arrival.spec.ts:290 — the newcomer never reaches /home — desktop-webkit

- 2026-10-04 · ba984c1b (!1017, the WebKit suite's first full run) · pipeline 2099 / smoke_webkit (job on the desktop-webkit project) · `toHaveURL(/\/home/)` gave up after three polls with no "Timeout" line, so the attempt ended on an error rather than the 30 s wait; the body kept class `instrument`. The in-job retry at line 164 failed too, because the first attempt had already created the newcomer's household (the spec header warns of exactly this; its screenshot shows /home). Seven local runs on desktop-webkit in the pinned Playwright image (alone, under the CI cpu cap, and with two workers beside it) all passed. First sighting; an issue on the third.

## settings-notification-history.spec.ts:137 "a member sees their own last sent reminders, plainly, on both dialects" — desktop-firefox

- 2026-10-09 · 11e0e1c4 (#1325; the spec's only change there is its seed payload) · pipeline 2277 / smoke_firefox (job 33640) · `getByRole('tabpanel', { name: 'sent to you lately' })` not visible in 5 s after the tab click; passed on the in-job retry. First sighting.

## web/tests/fidelity screens.spec.js "household"

- 2026-10-06 · f3e61aeb (#1248, #1251; neither touches the household screen) · local `pnpm --filter orbit-web fidelity` · drifted 0.1109% once, passed on the next run on the same code. First sighting.

## v19-archive.spec.ts:192 "write an archive, then bring it into a second household — a clash stays out" on desktop-webkit

- 2026-10-08 · 24866e53 (door batch, !1044) · CI pipeline 2248 `smoke_webkit` · failed once (49.6s), passed on retry. First sighting.

## bootstrap-protection.spec.ts:387 "once the instance is claimed the code is spent, cookie or no cookie" — [unclaimed]

- 2026-10-08 · 059878f1 (#1325, which touches no sign-in code) · local `scripts/test-e2e-local.sh --spec 'tests/e2e/v19-(home-drawer|create|item-actions|mail-review)\.spec\.ts'` · `expect(session.ok()).toBe(true)` at `tests/e2e/support/bootstrap.ts:112` (`claimInstanceAsAdministrator`): `/api/auth/session` was not OK straight after the claim's sign-in. Every project depends on `[unclaimed]`, so 141 tests did not run. The next run of the same command on the same commit passed it. Traces: `~/projects/.backups/orbit/e2e-orbit-e2e-local-ecd11949-2436667-20261008-222859`. First sighting.

## v19-home-drawer.spec.ts:212 "on the desk › the dial's documents chip opens the item's drawer at its real documents" (desktop-webkit)

- 2026-10-09 · 52e9f358 · local `scripts/test-e2e-local.sh --spec tests/e2e/v19-home-drawer.spec.ts`, all projects · `.callout.show .chip` never appeared within 5s after `dispatchEvent("mouseenter")` on the dial body, desktop-webkit only (the other desk projects green). Green on an immediate rerun of the spec on desktop-webkit alone, same commit. First sighting.

## belt-endcap-controls.spec.js:68 "an end-cap press is the arrow key's press at 1600x1000"

- 2026-10-09 · dad77c25 (#1325 rebased onto dev; the tree differs from pipeline 2287's green 8170fecb only in design files, an ADR, this log and one e2e spec) · pipeline 2290 / fidelity (job 33718) · `ArrowRight did not come back`; the same test passed at 390x844 in the same run. 45/45 locally with `--repeat-each=5` on the same commit; job retried as 33765. First sighting.

## v19-tour-chapter-add.test.mjs

- 2026-10-09 · 73481e5e (#1345) · local scripts/test-backend.sh under parallel load · 5–7 s timeout; passed alone and on rerun
- 2026-12-05 · !1553 463f1ec1c · pipeline 6503 / fast 1/2 (job 78277) · every test passed, but Vitest caught one unhandled `ReferenceError: window is not defined` from this file (a callback running after the test's page environment was torn down), so the job exited 1; the change touches only the supply-chain policy and docs. Retried as job 78283. Second sighting.

## notification-worker-health.test.ts — #1365

- 2026-10-09 · 3d6d7c20 (#1349) · local scripts/test-backend.sh under parallel load · 5–7 s timeout; passed alone and on rerun
- Third sighting: filed as #1365 (unattended-install case times out under host load).

## web/tests/rig/v19-keyboard-pocket.spec.js "item page (pocket): actions and the back link work by keyboard" — mobile-webkit (was tests/e2e/v19-keyboard-pocket.spec.ts:411, moved by #1609)

- 2026-10-09 · 1e0299ab (!1050) · pipeline 2313 / smoke_webkit_mobile (job 33924) · `Tab never reached the requested control within 60 presses`; after the reschedule save, focus went to `body` past the pills. Failed on both attempts. Passed in jobs 33895 and 33901 on the same commit, in 33925, and locally. The /item page is retired by #1319 (merged in 51d9a8ef), so this spec goes with it. First sighting.

## desk-phone-small-drifts.test.mjs

- 2026-10-10 · b929a182 (#1329) · local scripts/test-backend.sh under parallel load · 5 s timeout on the dynamic import in "burnsInOf, the phone's"; passed alone and on rerun

## web/tests/rig/v19-screen-reader.spec.js "/administration" — mobile-chromium (was tests/e2e/v19-screen-reader.spec.ts:347, moved by #1609)

- 2026-10-10 · d80cf61b (!1054) · pipeline 2392 / smoke (job 34442) · failed after 15.8 s on the first attempt; the job was cut off by the 30-minute limit before the retry or any error text. Passed locally on mobile-chromium, and 1.1 s on pipeline 2382.

## v19-home-drawer.spec.ts:241 "a document opens its preview beside the drawer; the page opens the reader; Escape walks back" — desktop-chromium

- 2026-10-10 · 65e369b5 (!1057) · local `scripts/test-e2e-local.sh --ci-cap --reuse`, 6 runs of the spec · failed once in 9.2 s with `apiRequestContext.get: socket hang up`; passed on the other five. First sighting.

## v19-upload-limit.spec.ts:76 "an administrator lowers the upload limit, an over-limit upload is refused, and the default comes back" — desktop-chromium

- 2026-10-13 · 3a297cc8 (!1065) · pipeline 2570 / smoke (job 36067) · failed its first attempt in 1.5 s, passed on the in-job retry. First sighting.
- 2026-12-05 · preview 8ee50543a (v0.3.10 promotion, same tree as dev ba3a3aa4e) · pipeline 6520 / smoke (job 78523) · the card still read "1 MB set by an administrator" when "the configured default" was expected (5 s), on both attempts; the same tree passed smoke in nightly 6512 (job 78390). Second sighting.

## v19-tour.spec.ts:170 "a first-time reader gets the film, works its transport, and a second arrival stays silent" — desktop-webkit

- 2026-10-13 · 3a297cc8 (!1065) · pipeline 2570 / smoke_webkit (job 36069) · failed its first attempt in 3.4 s, passed on the in-job retry. First sighting.
- 2026-10-28 · 6274d16c (!1104, a merge of `dev` into the audit branch; the same app code passed this job on pipeline 3073, job 40320) · pipeline 3086 / smoke_webkit (job 40434) · `anEmptySky`'s `page.evaluate` fetch of the session failed with WebKit's `TypeError: Load failed` on both in-job attempts (3.8 s and 5.3 s); 287 others passed. Job retried as 40443. Second sighting.

## v19-administration.spec.ts:146 "document jobs and the two mail tests (#1071) › the relay test's pill and reason ..." — desktop-firefox

- 2026-10-13 · 6a06e88d (!1065) · pipeline 2574 / smoke_firefox (job 36099) · failed its first attempt, passed on the in-job retry. First sighting.

## v19-mail-review.spec.ts:398 "the desk reads a staged paper's page one, from the suggestion's drawer and from the inbox ..." — desktop-firefox

- 2026-10-13 · 6a06e88d (!1065) · pipeline 2574 / smoke_firefox (job 36099) · failed its first attempt, passed on the in-job retry. First sighting.
- 2026-10-22 · 77ffcabb (`preview` push of v0.3.1, same tree as 5635d9f3) · pipeline 2908 / smoke_firefox (job 38685) · failed once, passed on retry. Second sighting.

## v19-create.spec.ts:399 "the quick add's box takes a document by click or by drop, and opens the full form with it" — desktop-firefox, `socket hang up`

- 2026-10-14 · 0c6e60bf · local `scripts/test-e2e-local.sh` full run, 2 workers, stopped at 681/1413 under host load · `apiRequestContext.get: socket hang up` on `GET /api/auth/session` from the household-cleanup helper, after 9.9s. Passed alone on the same code and a fresh stack (`--reuse … --project desktop-firefox --spec tests/e2e/v19-create.spec.ts:399`, 9.7s). First sighting.

## GitLab outage during artifact transfer (502 / connection refused)

- 2026-10-15 · a6168fe6 (!1069, v0.3 security batch) · pipeline 2640 / acceptance and repair_journeys (jobs 36463 and 36464), 20:46-20:54 UTC · both failed while moving artifacts, GitLab answering 502 or refusing connections; both passed on retry (jobs 36469 and 36470) with no change. First sighting.
- 2026-10-31 · c17bfabd (!1122, policy dates and the Trivy pin only) · pipeline 3266 / `integration` job 42505 · 834 tests passed, then the artifact upload failed: `lookup gitlab.tomlawson.io: i/o timeout`. Retried as job 42514: passed. Second sighting.

## v19-create.spec.ts:207 "a document picked on the create form is attached to the saved item" — desktop-webkit

- 2026-10-15 · 1c636dbd (!1069, v0.3 security batch with follow-ups) · pipeline 2643 / smoke_webkit (job 36491), desktop-webkit · failed its first attempt (9.8 s), passed on the in-job retry. No error text printed: the job was cut off at its 30-minute timeout before the report. First sighting.

## web/tests/rig/v19-screen-reader.spec.js "/household/[id]" — desktop-webkit (was tests/e2e/v19-screen-reader.spec.ts:312, moved by #1609)

- 2026-10-15 · 1c636dbd (!1069, v0.3 security batch with follow-ups) · pipeline 2643 / smoke_webkit (job 36491), desktop-webkit · failed its first attempt (1.8 s); the live log shows the in-job retry passing (3.1 s). No error text printed: the job was cut off at its 30-minute timeout before the report. First sighting.

## v19-create.spec.ts:1022 "the desk's lane offers 'not this one' while it is still reading, and pressing it closes the lane" — desktop-webkit

- 2026-10-16 · a08de7a1 (!1069, v0.3 security batch) · pipeline 2650 / smoke_webkit (job 36591), desktop-webkit · failed once, passed on retry. First sighting; an issue on the third.

## validation.test.ts "structural document classification > classifies unsupported %PDF-1.7 ... as unsupported_structure"

- 2026-10-20 · 0469e455 · pipeline 2774 / fast (job 37576), same run as the sighting above · timed out at the 5 s default. Wall-clock-under-load shape. First sighting.

## build_image: Corepack could not download the pnpm binary from registry.npmjs.org

- 2026-10-22 · 39134f33 (!1081) · pipeline 2875 / `build_image` job 38351 · `Could not download the pnpm 12.4.1 binary: Could not reach https://registry.npmjs.org/@pnpm/exe.linux-x64-musl/12.4.1: timed out after 30s` in the `web-deploy.sh` step, a minute after the `deps` stage of the same build, on the same base image, had fetched pnpm 12.4.1 fine. Retried. First sighting.

## v19-mail-sender-check.spec.ts:123 "a member sends the check email from the settings mail screen, opens the link, and the relay starts listening" — desktop-webkit

- 2026-10-22 · 5635d9f3 (!1084, `dev` -> `preview` for v0.3.1; same product code as a98c6f88, whose pipeline 2889 passed this job) · pipeline 2901 / smoke_webkit (job 38636), desktop-webkit · failed once (`toHaveURL` expected `/settings/mail$`, got `/settings/mail?sender=verified`), passed on retry. First sighting.

## v19-create.spec.ts:1182 "dropping a new file after a refusal relabels the button 'not this one' and hides 'refused'" — desktop-webkit

- 2026-10-22 · 77ffcabb (`preview` push of v0.3.1, same tree as 5635d9f3) · pipeline 2908 / smoke_webkit (job 38686) · failed once, passed on retry. First sighting.

## v19-explore-search.spec.ts:336 "Enter on the no-match add act carries the typed name to /create" — desktop-webkit

- 2026-10-22 · 77ffcabb (`preview` push of v0.3.1, same tree as 5635d9f3) · pipeline 2908 / smoke_webkit (job 38686) · failed once, passed on retry. First sighting.

## sign-out-descent.spec.ts:267 "sign out from another page's menu plays the descent (wide desk)" on desktop-firefox

- 2026-10-22 · 39134f33 (!1081) · pipeline 2875 / `smoke_firefox` job 38354 · "#1253: the page is still showing over the dusk", 10 s predicate timeout; passed on Playwright's retry in the same run. First sighting for this variant and browser.

## web/tests/rig/v19-axe-sweep.spec.js "the signed-in v19 sweep › /settings/mail has no automated WCAG A/AA violations" on desktop-firefox (was tests/e2e/v19-axe-sweep.spec.ts:388, moved by #1609)

- 2026-10-22 · 39134f33 (!1081) · pipeline 2875 / `smoke_firefox` job 38354 · failed its first attempt, passed on Playwright's retry in the same run. The same screen as the layout-and-themes axe flake above, from the sweep spec. First sighting.

## document-lifecycle.test.ts "recovers an outage-staged upload after the bounded retry delay without re-upload" (integration)

- 2026-10-23 · 14491076 (the !1088 merge; same tree passed `integration` in MR pipeline 2933) · `dev` push pipeline 2934 / `integration` job 38935 · `lifecycle` was `rejected`, expected `available` (`tests/integration/document-lifecycle.test.ts:662`): the retry after the bounded delay had not landed when the test looked. Retried as job 38942: passed. Wall-clock shape (#1447). First sighting.

## sign-out-descent.spec.ts:196 "sign out from home's menu reaches the dusk (narrow desk, world forced)" — desktop-chromium

- 2026-10-25 · 9dba0fd1 (dev, !1092 merged; hand-started for browser evidence) · pipeline 2981 / smoke (job 39403) · "#1262: the forced world was not drawn beneath the descent", then "#1253: the dusk never arrived"; passed on the in-job retry. First sighting since the #1447 rewrite (2c37d733).
- 2026-12-05 · dev ba3a3aa4e · pipeline 6512 (nightly browsers) / rig_chromium 1/3 (job 78373) · rig-desktop: `page.waitForFunction: Timeout 150000ms exceeded` on both world-forced cases (narrow desk and wide desk), on both attempts. No app or web code changed since the green nightly 6437 (2c61b788). Host load about 17. Retried as job 78395. Second sighting.

## sign-out-descent.spec.ts:267 "sign out from another page's menu plays the descent (phone-narrow)" — desktop-chromium

- 2026-10-25 · 9dba0fd1 (dev, !1092 merged; hand-started for browser evidence) · pipeline 2981 / smoke (job 39403) · "#1253: the dusk never arrived" (`#dusk` absent); passed on the in-job retry. First sighting since the #1447 rewrite (2c37d733).
- 2026-12-05 · dev ba3a3aa4e · pipeline 6512 (nightly browsers) / rig_chromium 1/3 (job 78373) · rig-desktop: failed its first attempt, passed on the in-job retry, in the same job as the two world-forced failures under the heading above. No app or web code changed since the green nightly 6437 (2c61b788). Retried as job 78395. Second sighting.

## v19-create.spec.ts:1256 "the desk's create form: dropping another file while Adding… shows still attaches the file that was picked" — desktop-firefox

- 2026-10-25 · 9dba0fd1 (dev, !1092 merged; hand-started for browser evidence) · pipeline 2981 / smoke_firefox (job 39404) · the held item write never seen within 20 s after Add was clicked (line 1317); passed on the in-job retry. First sighting.

## `fast_docker` job (host): the runner's container lost its network bridge while fetching download.docker.com

- 2026-10-28 · deb80eac (!1107) · pipeline 3110 / fast_docker (job 40867), 19:13 UTC · `apt`'s fetch of download.docker.com got no answer for 5 minutes and the runner logged the job container as disconnected from its network bridge; every later job in the pipeline was skipped. Retried as job 40990 on the same commit: passed in the usual time. Noted on #1546 at the time. First sighting.

## test-e2e-local.test.mjs "tears down exactly once when SIGINT interrupts the suite"

- 2026-10-29 · 37c9fcad (+ uncommitted #1546 review fixes, none near this script) · local `vitest run scripts/` on this host while Docker was pulling two Tika images · the `suite-running` marker file never appeared inside its 25 s wait (`e2e-local-teardown-…/suite-running never appeared`); the file alone passed on an immediate rerun, 50 of 50. Wall-clock under load. First sighting.

## tour-pocket-webkit.spec.js:1188 "the danger-zone ring pulses red while chapter 5 shows it (#1174 round 5) › on the desk, normal motion" — pocket-webkit

- 2026-10-22 · 2f16facd (!1081; browser-test and flakes-log changes only since the green 39134f33 run) · pipeline 2878 / fidelity_webkit (job 38381), pocket-webkit · `the danger ring red, pulsing (or still, reduced) and gone after` (line 1242): "playing: the ring's frames never changed (5 samples)". 23 others passed. Job retried as 38420: green. First sighting.

## local-sign-in.spec.ts:352 "no sign-in card sits over the chooser and the count" — desktop-chromium

- 2026-10-21 · b331397f (!1074, installer-only change) · pipeline 2834 / smoke_local_only (job 38082) · `the chooser: the frame sampler never saw the newcomer's frame` (0 frames, line 275). 77 others passed in 1.9 m. Job retried as 38096: green. The spec's timing was reworked afterwards under #1447 (33b94d9e). First sighting.
- 2026-11-05 · dbc2e3ba (chore/batch-a-intake-1, !1174) · pipeline 3615 / `rig_webkit` job 46466 (rig-webkit-phone; the test moved to `web/tests/rig/local-sign-in.spec.js:134` with #1609) · `locator.scrollIntoViewIfNeeded` at :71 "waiting for element to be stable" ran to the 30 s test timeout (called from :148). host load; code unchanged since 3614. Second sighting.

## launcher TestLive_InstallPortConflictFailsCleanly (`launcher_install_compat`)

- 2026-10-31 · c17bfabd (!1122, policy dates and the Trivy pin only) · pipeline 3266 / `launcher_install_compat` job 42511 · the install stopped at "OIDC provider is unavailable" before reaching the port clash, so `live_test.go:1528` never saw the compose-up reason; same minutes as the `integration` job's DNS timeout above. Retried as job 42513: passed. First sighting.

## v19-mail-sender-check.spec.ts:123 "a member sends the check email from the settings mail screen, opens the link, and the relay starts listening" — desktop-chromium

- 2026-10-31 · 88c445af (`chore/1353-admin-settings-twins`) · local `scripts/test-e2e-local.sh` from a worktree, other sessions' builds on the host · `page.goto: net::ERR_ABORTED` at `/api/auth/login?returnTo=/home`; the spec alone passed. First sighting for this browser (the desktop-webkit heading above is a different symptom).

## cleanup-stacks.test.mjs:302 (the image list line "orbit-local:bbb222 (1 day ago, 419MB)")

- 2026-10-31 · the v0.3.3 seventh batch dry run (dev 756aa2b6 + ten lanes) · local `npx vitest run`, loaded host, eleven other files timing out alongside it · wrong line; the file alone passed 23 of 23. First sighting.

## home-suggestion-drawer.spec.js:156 "the staged paper opens the preview beside the drawer" (fidelity)

- 2026-10-31 · a2f11fd5 (`chore/1352-home-inbox-twins`) · local fidelity run from a worktree, other sessions' builds on the host · the preview card wore "open still" without `snap`, then the preview server on 4173 was gone and the next three tests got `ERR_CONNECTION_REFUSED`; the spec alone passed 7 of 7, then 21 of 21 at `--repeat-each=3`. Why the server stopped is not known. First sighting.

## v19-arrival.spec.ts:160 "the newcomer's arrival: the climb, the labelled sky, the real count, the question" — desktop-webkit

- 2026-11-01 · 6299c4fa (`deps/1565-sveltekit-3`, #1565; the SvelteKit 3 upgrade, not touching the arrival journey) · browser e2e run on this branch · failed, then passed on a rerun of unchanged code. First sighting.

## scripts/install.interrupts-journal.test.mjs "B19: nothing is written under HOME, XDG_STATE_HOME or TMPDIR, whatever the run"

- 2026-11-23 · !1453 9338b5a3f · pipeline 5244 / fast (job 62788) · `Test timed out in 45000ms` (51.9 s) on a loaded runner; the change touches no installer code. The rerun (job 62838) ran past the job's 30m limit, so it neither passed nor failed. First sighting.
- 2026-12-04 · !1538 56fe5c3f9 · pipeline 6429 / fast 2/2 retry (job 77482) · `Test timed out in 45000ms` on a loaded runner, the only failure of 8,900 tests; the change touches no installer code. Second sighting.

## src/lib/install-transaction.interruption.test.ts "SIGKILL interruption leaves install.sh-equivalent recovery evidence > leaves the target untouched for an uncommitted managed path ..."

- 2026-11-23 · !1453 9338b5a3f · pipeline 5244 / fast (job 62788) · `installer rehearsal never reached the pause`, then the file's clean-up hit `ENOTEMPTY` removing its temp root, on a loaded runner; the change touches no installer code. First sighting.

## tests/unit/archive-slot.test.mjs "an upload that drips for a long time (#1390) > is never cut while it keeps moving, however long it takes, and the slot stays held until the caller releases it"

- 2026-11-21 · local, fix/1943-audit-h-held on 1c35745f (nothing near the archive slot) · full `npx vitest run` with 8 workers, 1668 s on a shared host · the stall timer fired (`The archive failed to upload`, archive-slot.js:314) while the drip was still moving. The file alone passed right after. First sighting.
- 2026-12-04 · !1538 3429c2e0d · pipeline 6417 / fast 2/2 (job 77308) · failed after 1667 ms in a 1507 s run on a loaded runner; the change touched only the supply-chain policy and docs. Second sighting.

## archive-slot.spec.ts:171 "while one archive upload is in progress a second is refused at once, and goes through after it ends" — mobile-webkit

- 2026-11-01 · 6299c4fa (`deps/1565-sveltekit-3`, #1565; the SvelteKit 3 upgrade) · browser e2e run on this branch · failed, then passed on a rerun of unchanged code. First sighting.

## test-e2e-local.test.mjs:626 "an explicit COMPOSE_PROJECT_NAME that names existing resources is refused > looks for both containers and volumes by the project label before compose up"

- 2026-11-01 · 51aa93dd (`fix/local-test-tools`, nothing uncommitted; the change touches `scripts/test-e2e-local.sh`'s report folders and dependency step, not its port choice) · local `pnpm test`, the full suite on this shared host · the script exited 1 with `port <n> (GreenMail SMTP (TEST_SMTP_PORT)) is already in use -- likely a real Orbit deployment on this host`, so `expect(result.status).toBe(0)` failed. The file alone passed on an immediate rerun (79 of 79 apart from the #1526 hooks test, which fails for its own reason). A port the fixture's run picked was taken by something else running at the same moment. First sighting.

## tests/e2e/v19-mail-review-unread.spec.ts:209 "home phone: a landed approve whose re-read fails is woken as done and the row shows the done line" (mobile-webkit)

- 2026-11-02 · a9527f1d (`deps/1565-sveltekit-3`; nothing near mail review) · local `scripts/test-e2e-local.sh`, all projects, 1.5 h run on a shared host · `mail.approvals` stayed 0 for the 20 s poll: the approval never reached the test's route. The same spec on mobile-webkit with `--repeat-each=3` on the same branch passed 16 of 16. First sighting.

## install.update-interrupts.test.mjs:98 "on SIGTERM during an image pull: stops at once, retry, and the containers are never started"

- 2026-11-01 · fd3ac6cc (+ #1636's uncommitted pipeline-rule change, nothing `scripts/install.sh` reads) · local `scripts/test-backend.sh`, worktree `hotfix-1632`, other sessions' builds on the host · `result.hungAlive` came back true (the hung pull child outlived the signal); the same file passed in the full run before and 12 of 12 alone right after. First sighting.

## web-build-stamp.test.mjs, timeout under load (host)

- 2026-11-02 · 3748dda7 · local `scripts/test-backend.sh`, worktree `v035-audit-tests`, same parallel runs as above · timed out alongside check-base-image-current.test.mjs; passed alone afterwards. First sighting.

## tests/integration/imap-attachment-preview.test.ts:113 "answers a real rendered page under the documents preview route's own headers, and creates no documents row"

- 2026-11-04 · d69aff99 (`fix/v037-three-webkit-b`, rig test files and docs only; nothing near mail or previews) · pipeline 3553 / `integration` job 45644 · `expected 422 to be 200`: the preview route refused to render. The file alone passed 9 of 9 locally straight after. Likely the render-under-load shape of #1549. First sighting.

## src/server/boot.test.ts:256 "validates, reports auth, checks and migrates before workers"

- 2026-11-01 · 7b9d415d (tests/unit and fidelity only) · local full vitest run, load average 42-72 · timed out at the 5 s default, and the next test (:277) then saw doubled boot steps from the timed-out test's leftovers; the file alone passed 41/41 twice. Wall-clock-under-load shape. First sighting.

## web/tests/rig/v19-axe-sweep.spec.js "/administration has no automated WCAG A/AA violations" — rig-phone

- 2026-11-01 · 4d1a8f2c (#1609) · local `playwright test --project=rig-desktop --project=rig-phone`, busy shared host · color-contrast violation on `#ad-uploads`, seen once in the first rig run of the moved spec and in none of the later ones on the same code. First sighting; no issue yet.

## tests/e2e/v19-home-drawer.spec.ts "an attach whose record read fails says the done line and keeps its id, so a re-pick stores one copy" (desktop; first seen as the rig copy, which #1609 took back to the stack)

- 2026-11-01 · b48f96a0 + #1609 batch 1 specs · local rig run, both rig projects, loaded host · hit the 30s test timeout (the failing line was `page.unroute` after the browser closed); alone it passed twice at 1.7s and 1.9s. First sighting.

## v19-create.spec.js "the phone's create form shows page one and fills the fields the read found" (rig-phone)

- 2026-11-01 · b48f96a0 + #1609 batch 1 specs · local rig run, both rig projects, loaded host · the reading card stayed at "orbit is reading the pages it was given" for 20s, no page one; alone it passed twice at about 1s. Second sighting in the one batch (an earlier run of the same specs showed it once as well).

## tests/e2e/v19-home-drawer.spec.ts "an attach whose read of home fails says the done line and keeps its id, so a re-pick stores one copy" (phone; first seen as the rig copy, which #1609 took back to the stack)

- 2026-11-01 · ead52a87 + #1609 batch 1 merge · local rig run, both rig projects, shared host · `papersOf` (the test's own papers route) threw "apiResponse.json: Response has been disposed": a read still in flight when the page closed. The next run of the same code passed. First sighting.

## v19-mail-review-unread.spec.js (rig) "home desk: a landed approve whose re-read fails shows the done line on the row, buttons at rest" and "inbox: a landed remove of a failed message whose re-read fails is done, not 'not removed'"

- 2026-11-01 · 1610-auth, 5bef5327 + the #1610 fixture-state change (nothing near mail or the inbox) · local `playwright test --project=rig-desktop --project=rig-phone` over the twelve #1610 rig specs, other agents' builds on the host · both rig-desktop tests failed with `apiResponse.json: Response has been disposed` (a `route.fetch()` body read in `tests/rig/mail-support.js:74` after the page had gone); rig-phone green. The identical run minutes before was green, 111 passed. First sighting.

## src/server/documents/preview.test.ts "draws the page asked for, every one of them, to the last", 5s timeout (host)

- 2026-11-04 · aa7202d3 (#1612 lower-layer tests, none near documents) · local full `pnpm exec vitest run`, loaded host · timed out at the 5s default; passed alone afterwards. First sighting.

## scripts/ci/upgrade-versions.test.mjs "prints the exact KEY=value lines, in order, for a readable diff that touches nothing relevant", 60s timeout (host)

- 2026-11-04 · aa7202d3 (#1612 lower-layer tests, none near CI scripts) · local full `pnpm exec vitest run`, loaded host · timed out at 60s (75 s); passed alone afterwards. First sighting.
- 2026-11-11 · fix/1810-mediums (batch-a 0a7cf63b + #1810 mail-in sender fixes, nowhere near CI scripts) · local `scripts/test-backend.sh` fast gate, shared host · "Test timed out in 60000ms"; the file passed alone on the rerun (with its pair, 64/64). Second sighting.

## sidecar-pins-sync-guard test, 5s timeout (host)

- 2026-11-03 · 1980a41e (#1611 batch 3, tests only) · local full `pnpm vitest run`, loaded host · timed out at the 5s default; passed alone afterwards and the next full run was green. Wall-clock under load. First sighting.

## web/tests/rig/sign-in-methods.spec.js "changes their password" (rig-desktop)

- 2026-11-03 · 4eb5ee33 (unchanged baseline for #1611's review fixes) · local rig run, rig-desktop and rig-phone, shared host · failed 1 run in 6 on the same code. First sighting.
- 2026-11-03 · 40fbecdd (#1611 review fixes, none in this spec) · local rig run, the touched specs and their neighbours · failed in the full run; passed 4 of 4 alone. Second sighting.

## web/tests/rig/v19-feedback-recovery.spec.js "mail suggestion approval fails"

- 2026-11-03 · 40fbecdd (#1611 review fixes, none in this spec) · local rig run, the touched specs and their neighbours · failed once, passed on Playwright's retry in the same run. First sighting.

## src/server/mail-in/core/dkim.test.ts "verifies a body of 200,000 blank lines and a last line quickly (relaxed/relaxed)"

- 2026-11-03 · 58148bc6 (fix/v036-lane-c; no mail code changed on the branch) · local fast gate (`run-gate -- bash scripts/test-backend.sh`), shared host with other sessions' stack runs · took 224 ms against the test's 200 ms ceiling; the result itself was right. The previous gate on the same code passed, and `npx vitest run src/server/mail-in/core/dkim.test.ts` straight after gave 62 passed. First sighting.

## claim.setup.ts:43 "the stack is claimed before any spec depends on it", net::ERR_CONNECTION_REFUSED

- 2026-11-04 · 55dfd60d · local `scripts/test-e2e-local.sh --reuse` on a stack kept from a `--ci-cap` desktop-chromium run that included bootstrap-protection.spec.ts · desktop-webkit (Playwright image) · `page.goto` refused at `/api/auth/login` before any spec ran; mobile-webkit straight after, and a desktop-webkit rerun, both passed on the same stack. The app was probably still restarting after bootstrap-protection's own restart; not shown. First sighting.

## web/tests/rig/v19-first-run-door.spec.js:65 "arriving by the notice's link fills the code, sends it, and clears the fragment" — rig-desktop

- 2026-11-04 · fix/v037-three-flakes with #1381's changes, then uncommitted, now 3a7ec42a (pocket top bar and the keyboard audit; nothing on the first-run door) · local full rig, rig-desktop and rig-phone, default workers, shared host · `page.waitForRequest: Page crashed` at line 70, then `Target crashed`. 380 others passed. The spec alone straight after: 6 passed. First sighting.

## approve-with-operation.test.mjs "approveWithOperation is exported beside approveReceipt"

- 2026-11-04 · fd2f927e (+ #1685's uncommitted stylesheet swaps, nowhere near the approve seam) · local `npx vitest run tests/unit`, other sessions testing on the host, Node's compile cache just cleared · timed out at 5000 ms on the file's first test, the cold dynamic import in `seam()`; 3166 others passed, and the file passed 37/37 alone straight after. First sighting.

## Test flake, fixed by #1719: fixture-api-matches-routes.test.mjs route tests, timeout or failure in the full unit run (host) (agent-infra#108)

- 2026-11-04 · fe76a7cb (fix/v037-lane-d-auth merged with batch/v037-1) · local `pnpm exec vitest run src/server/local-credentials tests/unit`, host load about 12 on 20 cores, other sessions testing · `GET /api/auth/session` failed; the run's error output showed ECONNREFUSED to port 3000, source not shown. 3451 others passed. First sighting.
- 2026-11-04 · fe76a7cb · same command, straight after · `GET /api/admin/mailbox` failed; 3451 others passed. Second sighting.
- 2026-11-04 · fe76a7cb · same command, straight after · `GET /api/auth/session` timed out at 5000 ms: the first test in the file pays the cold import of the route modules. Alone, that test takes 1.3 s on this branch and on batch/v037-1. The same command passed 3452/3452 straight after. Third sighting: a host flake, filed as ai/agent-infra#108 (host load).

## web/tests/rig/v19-importance.spec.js "drawer: the importance row reads 'not set' …" (rig-webkit-desktop)

- 2026-11-05 · feat/v037-three-sky 9834d7e8 · local sky-run.sh rig-webkit-desktop, `--cpus=3`, shared host at load 15-18 · `body[data-home-ready]` not reached after a reload within the 5s expect default; passed when the drawer tests were re-run alone. First sighting.
- 2026-11-05 · feat/v037-three-sky 20d05324 (waits now 20s SETTLE) · same · the test's 60s budget ran out waiting for home after the reload; the next run of the file passed (20 of 20). Second sighting.

## web/tests/rig/v19-screen-reader.spec.js:172 "/home?item=<id>: the item drawer, read and edited" — rig-firefox

- 2026-11-05 · 34e87dae (chore/batch-a-intake-1, !1174) · pipeline 3609 / `rig_firefox` job 46352 · in the editing walk, links #9 to #14 (the dial's last body link and the manifest rows, by a local probe of the same state) read an empty accessible name, until the 30 s test timeout. Local rig-firefox on the same commit passed 16 of 16 at eight workers, and every one of those links is named there. Same run, rig-webkit-desktop timed out at `locator.count()` in the same walk. First sighting.
- 2026-11-05 · dbc2e3ba (chore/batch-a-intake-1, !1174) · pipeline 3615 / `rig_webkit` job 46466 (rig-webkit-desktop; the spec is at :180 now) · `locator.count()` in `assertEveryControlIsNamed` ran to the 30 s test timeout in the same walk. host load; code unchanged since 3614. Second sighting.

## web/tests/rig/v19-document-preview.spec.js:278 "each page turn in the reader asks the server for that page's picture once"

- 2026-11-05 · dbc2e3ba (chore/batch-a-intake-1, !1174) · pipeline 3615 / `rig_webkit` job 46466 (rig-webkit-desktop) · `toHaveAccessibleName` at :286: Expected "Page 2 of three-page-proving.pdf", Received "" until the 30 s test timeout. host load; code unchanged since 3614. First sighting.

## web/tests/rig/v19-home-quick-add-back.spec.js:75 "a type held from an earlier press does not carry over to Add opened from \"Something else\""

- 2026-11-05 · dbc2e3ba (chore/batch-a-intake-1, !1174) · pipeline 3615 / `rig_webkit` job 46466 (rig-webkit-desktop) · `locator.click` at :89 on "Something else" in `#createdrawer`: "waiting for element to be visible, enabled and stable" until the 30 s test timeout. host load; code unchanged since 3614. First sighting.

## web/tests/rig/local-sign-in.spec.js:112 "no sign-in card sits over the arrival with no climb owed" — rig-webkit-phone

- 2026-11-05 · dbc2e3ba (chore/batch-a-intake-1, !1174) · pipeline 3615 / `rig_webkit` job 46466 · `locator.click` at :130 on "name your own system": "waiting for element to be visible, enabled and stable" until the 30 s test timeout. host load; code unchanged since 3614. First sighting.

## `film_webkit` job: killed at its 35 min limit (host) (#1546)

- 2026-11-05 · dbc2e3ba (chore/batch-a-intake-1, !1174) · pipeline 3615 / `film_webkit` job 46467 · "execution took longer than 35m0s"; 22 of the pocket-webkit specs had passed and the last running was `tour-pocket-webkit.spec.js:1418` (chapter 8, at 390x844, 46 s in). host load; code unchanged since 3614. First sighting. #1546 (CI sharding) removes these kills.

## src/server/documents/pdf-structure-sandbox-poppler.test.ts "line 14: with check 1 / view 1, a render holding the view slot does not delay a structure check" (after-test check, :108)

- 2026-11-12 · chore/v039-batch-b-ci d92e92b6 (Dockerfile pin and JSON policy only, nowhere near the PDF sandbox) · pipeline 4032 / fast (job 49856) · "§1.5 line 16: a child still in flight after the test: expected 1 to be +0"; the retried job 49859 passed. First sighting.
- 2026-11-18 · !1371 batch-a 5a2828af (the batch-a dev gate fix: an exceptions file and coverage floors, nowhere near the PDF sandbox) · pipeline 4550 / fast (job 54979) · the timing check: "expected 87.98 to be less than or equal to 86.68" (ms, the 2x-solo bound); the retried job 55050 passed. Second sighting.

## src/server/documents/pdf-structure-sandbox-poppler.test.ts "D5: a background draw holding its one slot does not delay a view draw (within 2x its solo time)"

- 2026-11-15 · fix/1834-undo-copies 605f583e (a one-line install.sh change since cb70f4e1, nowhere near the PDF sandbox) · pipeline 4220 / fast (job 51469) · failed at 1293 ms in a job that hit the 20-minute limit on a loaded runner; it passed in pipeline 4212 / fast (job 51358) on cb70f4e1. A wall-clock assertion. First sighting.

## scripts/install.rollback.test.mjs "install.sh: an interrupt rolls a fresh install back (#1456) > emits one well-formed terminal `failed` event after the rollback events, even though the exit was not a planned failure"

- 2026-11-15 · fix/1834-undo-copies 605f583e (a one-line change in install.sh's SMTP undo copy, not on the interrupt path) · pipeline 4220 / fast (job 51469) · failed in the same loaded job that hit the 20-minute limit; it passed in pipeline 4212 / fast (job 51358) on cb70f4e1, and passed twice locally on 605f583e. First sighting.

## src/server/documents/image-sandbox.test.ts "accepts a 1x1 JPEG/PNG padded to the size limit ..." (:185)

- 2026-11-18 · !1371 batch-a 5866edd4 (the batch-a dev gate: pins and exceptions only, nowhere near the image sandbox) · pipeline 4563 / fast (job 55116) · "expected 'structure_check_unavailable' to be 'supported_structure'" in a 1320 s job on a loaded runner: the child decode did not answer in time. The image-sandbox files are unchanged since, and the fast job passed on !1371's next pipeline and on !1395. First sighting.

## src/server/documents/validation.test.ts "structural document classification > answers an image's page count as 1 (#1436 D8)" (:80)

- 2026-11-26 · !1487 fix/1933-fast-shards 1415c6f7 (CI shard layout, integration shards and a base-image re-pin; nowhere near the image sandbox) · pipeline 5531 / fast 1/2 (job 66646) · received `{ reason: "structure_check_unavailable" }` instead of `supported_structure` with `pageCount: 1`, in a 774 s shard on a loaded runner: the child decode did not answer in time, the same symptom as the image-sandbox entry above. Retried as job 66729, which failed on a different test (below). First sighting.

## scripts/web-deploy.test.mjs "scripts/web-deploy.sh serializes concurrent runs (#1151 D1-S3) > never lets a second run start its own deploy before the first one's cleanup finishes" (:199)

- 2026-11-26 · !1487 fix/1933-fast-shards 1415c6f7 (CI shard layout; web-deploy.sh unchanged) · pipeline 5531 / fast 1/2 retry (job 66729) · "expected '' to contain 'another web-deploy is already running…'": both runs exited 0, but the second never reported waiting, so it started after the first had finished; an 865 s shard on a loaded runner. Retried as job 66782. First sighting.

## scripts/install.readiness.test.mjs "install.sh: a service that is not running at the deadline rolls a fresh install back (#1456 decision) > when the application container is missing: rolls back ..." (:201)

- 2026-11-26 · !1487 fix/1933-fast-shards 1415c6f7 (CI shard layout; install.sh unchanged) · pipeline 5531 / fast 2/2 (job 66647) · "expected [ 'orbit_orbit-db-data' ] to deeply equal []": a volume was still listed after the rollback; a 900 s shard on a loaded runner. Retried as job 66783. First sighting.

## `fast` shards: many timeouts at once on an overloaded runner (host)

- 2026-11-26 · !1498 test/1964-step1-release 1b1c9ea6 (rig config and a dev merge; no installer or document code) · pipeline 5549 / fast 1/2 (job 66944, 1292 s) and fast 2/2 (job 66945, 1636 s, against about 900 s normally) · about a dozen unrelated failures, nearly all "killed after its 30000ms deadline ... a hang or a slow runner", "Test timed out in 45000ms" or ECONNREFUSED to a test server, across install, repair and document-preview tests. !1499's pipeline 5547 ran its own fast shards at the same time. Retried as jobs 67058 and 67059. First sighting.

## tour-pocket-webkit.spec.js:685 "the pocket film in WebKit (#1174) › plays end to end at 430x932 under normal motion" — pocket-webkit

- 2026-11-19 · bed6d036 (batch-b) · local run in the Playwright image, no pipeline · `locator.tap` on `#pocket-entry .pc-chip[data-imp="low"]` (line 818) retried "element was detached from the DOM" until the 600 s test timeout. 27 others passed. Rerun of the same case on unchanged code: passed (3.4m). First sighting.
- 2026-11-25 · dev cd403cae · nightly 5441 / `film_webkit` 1/2 (job 65559) · pocket-webkit 430x932, failed at :854 with faults `{"pill faint (dim top) · /home · ch7": 1}`; no trace kept and the key holds no figures. #1960 (pill faint, diagnostics): diagnostics added; no fix yet. First sighting of this symptom.

## upgrade_cell: [latest-3, all-keys] "Could not download the release manifest for channel v0.3.7" (image-registry)

- 2026-11-19 · !1409 a44b60f8 · pipeline 4800 / upgrade_cell: [latest-3, all-keys] (job 57816) · the old installer's identity phase failed `reason=image-registry`, then "Could not download the release manifest for channel v0.3.7", step=install assertion=install-exited-0. The retry, job 57965, passed on the same commit. First sighting.

## scripts/install-undo-copy-1848.test.mjs "#1874 O-R2 install.sh prune: Ctrl-C at the undo-copy prompt > restores echo on the terminal"

- 2026-11-20 · !1433 602b02c06 · pipeline 4890 / fast (job 58758) · timed out with only the fake banner printed. Passed in pipeline 4902 on the same test code. First sighting.

## scripts/ci/batch-intake-ci.test.mjs "every other pipeline is as it is without the batch-intake rule (#1720) > scheduleInstallBootstrap: same pipeline, same jobs, same verdicts"

- 2026-11-20 · !1433 602b02c06 · pipeline 4890 / fast (job 58758) · `Test timed out in 5000ms` on a loaded runner. Passed in pipeline 4902 on the same test code. First sighting.

## scripts/installer-ui.test.mjs "installer text prompts with double-width characters (#1885) > shows exactly the stored value after right arrow across a wide character on a repainting terminal"

- 2026-11-20 · !1433 f1ddf6952 · pipeline 4902 / fast (job 58884) · output ended before `VALUE=a中Xb` was printed. Passed in pipeline 4890 and locally on the same test code. First sighting.

## scripts/repair-owner-writes-1872.test.mjs "#1872 V7: ... > rotate-credential: a stalled owner step ends as timed out within the limit plus grace, no lock held, nothing left"

- 2026-11-20 · !1431 c13324bc · pipeline 4885 / fast (job 58706) · failed in the same loaded 1507 s run; the change touched only scripts/test-backup-restore.sh. Retried as job 58725, passed. First sighting.

## classify (CI job) "fails at its last step with exit 1 and no message"

- 2026-11-20 · !1439 7b273238 · pipeline 4965 / classify (job 59524) · the step after `fast_checks: stands on job 59091` exited 1 with nothing printed. Retried as job 59552, passed. First sighting.

## src/lib/backup-restore-cli.test.ts "runBackup > O2-R3: a SIGTERM while the adapter is dumping leaves the .orbit-backup.* scratch in place, and the next runBackup removes it"

- 2026-11-20 · !1433 80582f500 · pipeline 4912 / fast retry (job 59031) · `Test timed out in 5000ms`. Passed in job 58965 on the same code. First sighting.

## scripts/ci/job-inputs.test.mjs (a case timed out at the 5 s default)

- 2026-11-20 · local, ci/1927-backup-drill-nightly at 77299f33 (.gitlab-ci.yml and its tests) · the 37 files that read .gitlab-ci.yml, on the loaded shared host · one case timed out at 5 s; a re-run passed. First sighting.

## scripts/repair-owner-writes-1872.test.mjs "#1872 V7: each owner step is time- and size-bounded; a failure releases the lock and leaves nothing root made > restore-transaction (mv): an owner ..."

- 2026-11-20 · !1433 eb548d90a · pipeline 4944 / fast (job 59284) · "a temp file or folder was left behind: expected [ '.orbit-repair-recovery.…' ] to deeply equal []". Passed in the retries (jobs 59336, 59391). Possibly a cleanup race, not load; Orbit is having it diagnosed. First sighting.

## tests/unit/admin-alert-repeat-1810.test.ts "the alert footer says the rule for its kind (#1810 A-F8) > scanner_unavailable html / text: the scanner sentence, not the per-fault one"

- 2026-11-20 · !1433 eb548d90a · pipeline 4944 / fast retry (job 59336) · the html case timed out at 5 s and the text case then saw the mail sender called twice, not once. The file passed 3 of 3 locally and in job 59391. First sighting.
- 2026-11-20 · !1441 68d651e2f · pipeline 4980 / fast retry (job 59988) · the same pair: html timed out at 5 s, text then saw the sender called twice. Second sighting.

## tests/unit/v19-tour-chapter-done.test.mjs "the chapter played for real > played on from chapter 8, closes the drawer chapter 8 opened and leaves home exactly as it found it"

- 2026-11-20 · !1441 68d651e2f · pipeline 4980 / fast (job 59718) · took 5652 ms against the 5 s limit; locally 1.5 to 1.8 s, 3 of 3 passed. Passed in the retry (job 59854). First sighting.

## scripts/repair-lock-rw-1890.test.mjs "#1890 L1: no open of the lock waits, read-only lock or not > a lock the user can only read (0444): swapped for a link to a regular file between the lstat and the open, the link is not followed"

- 2026-11-20 · !1441 68d651e2f · pipeline 4980 / fast retry (job 59854) · "expected true to be false". Passed in job 59718 on the same code. First sighting.

## tests/unit/about-page-load.test.mjs "the About page load reads the library list once per build (#1465) > does not read the library list again on a second visit"

- 2026-11-20 · !1441 68d651e2f · pipeline 4980 / fast retry (job 59854) · `Test timed out in 5000ms`. Passed in job 59718 on the same code. First sighting.

## tests/unit/about-prebuilt-libraries.test.mjs "the About page load reads the list built with the image (#1575) > returns exactly the prebuilt list, with no fetch and no grouping"

- 2026-11-20 · !1441 68d651e2f · pipeline 4980 / fast retry (job 59854) · `Test timed out in 5000ms`. Passed in job 59718 on the same code. First sighting.

## tests/unit/admin-alert-wording-1800.test.ts "the undo-failed alert wording (#1800) > html: carries the lede verbatim and nothing after it" and "html: carries the new Orbit did fact and not the old one"

- 2026-11-20 · !1441 68d651e2f · pipeline 4980 / fast retry (job 59988) · timed out at 5 s. Passed in jobs 59718 and 59854 on the same code. First sighting.

## tests/unit/admin-mailbox-fetch-now-route-1651.test.mjs "POST /api/admin/mailbox fetch_now > runs the engine for the caller's own id ..." and "passes the refusal already_running back as the outcome"

- 2026-11-20 · !1441 68d651e2f · pipeline 4980 / fast retry (job 59988) · timed out at 5 s. Passed in jobs 59718 and 59854 on the same code. First sighting.

## scripts/install-undo-copy-1848.test.mjs "#1915 O-F1/O-F3 install.sh smtp_discard_copy: the copy marker's temporary file > is removed with the folder once mail sending is confirmed"

- 2026-11-21 · !1445 ee011d95c · pipeline 5061 / fast (job 60610) · the second update exited 1, not 0, in a 1463 s full run on a loaded runner. Passed in jobs 60143, 60215 and 60270, and locally at ee011d95c six times at once (#1944). The assertion now prints the update's stderr. First sighting.

## scripts/repair.test.mjs "scripts/repair.sh --execute --dangerous: regenerate-secret (#530 slice) > a permissions change on the secrets directory during the approval window fails the step cleanly: reason=step-failed, exit 4, secret still absent and recoverable on retry"

- 2026-11-21 · !1450 692921fe0 · pipeline 5077 / fast (job 60776) · `Timed out waiting for stderr predicate`, then spawnRepair killed the child after 20 s without output, at the `type 'regenerate'` prompt, in a 1523 s full run on a loaded runner. The change touches none of repair.sh. Passed in job 60770 (pipeline 5076, same batch-a base) and locally. First sighting.

## scripts/repair-retire-privdrop-1848.test.mjs "#1848 FIX-S1 addendum 2, item 3: the group is U's own, not the folder's > with the folder in U's own group, the calls are the same shape (U's gid, --init-groups, no --clear-groups)"

- 2026-11-21 · !1454 51b164933 · pipeline 5109 / fast (job 61066) · the repair diagnosed the retirable SMTP lines but executed nothing (`execution result=empty done=0`), so the expected `execute action=retire-smtp-lines ... result=done` line was missing, in a 1557 s full run on a loaded runner (8.4 s for the test). Passed 3 of 3 locally on unchanged code straight after. First sighting.

## scripts/repair.test.mjs "scripts/repair.sh --export-diagnostics (issue #531, ADR-0014 decision 10) > tolerates --plain in either order around --export-diagnostics"

- 2026-11-21 · !1454 51b164933 · pipeline 5109 / fast (job 61066) · the two runs' output differed: the first reported `finding class=docker-unavailable` (checked=19 skipped=1), the second did not (checked=20), so the docker probe answered differently between two runs a moment apart, in the same 1557 s loaded run (7.2 s for the test). Passed 3 of 3 locally on unchanged code straight after. First sighting.

## tests/integration/mail-relay-sender-check-failures.test.ts:687 "M-R8: a send attempt counts when it starts, and the mailer call holds no lock > the relay settings read for that member resolves within 2 s while the mailer is stuck"

- 2026-11-23 · !1462 b9629da38 (release record only: CHANGELOG, release notes, docs/releases; nothing near mail) · pipeline 5245 / integration 3/4 (job 62806) · `expected 'hung' to be 'read'`: the settings read did not settle inside the test's 2 s window, in a 252 s integration run on a loaded runner; the other 154 tests in the job passed. Wall-clock-under-load shape. First sighting.
## scripts/ci/carry-previous-release.test.mjs "sign_evidence still running: a bounded wait on an in-flight dependency (#1607 note 48548, item 3) > a sign_evidence that stays preparing past the poll cap fails, saying it is still running and to run this job again"

- 2026-11-21 · !1447 8264fee23 · pipeline 5072 / fast (job 60738) · the child was killed at its 30 s deadline without exiting, in a 1446 s full run on a loaded runner. The audit fixes don't touch this script or its test. Passed locally at 8264fee23 (377/377), and in job 60610 on the same script. First sighting.
- 2026-11-27 · !1513 15e729057 · pipeline 5687 / fast 2/2 (job 69248) · the child was killed at its 30000 ms deadline without exiting, in a 1112.32 s run; the change is an allow-list file and touches none of it. Passed in the retry (job 69294). Second sighting.

## scripts/install.update-prune-undo-copies.test.mjs "install.sh --plain --update: nothing to prune (#1834 slice 5) > prints nothing about old copies when there is no orbit-install-backups folder, with or without the flag"

- 2026-11-21 · !1447 cf420ec53 · pipeline 5080 / fast (job 60786) · `install.sh --update` exited 1 instead of 0, in a 1390 s full run on a loaded runner; the test doesn't print the child's stderr, so the cause is not shown. The audit fixes don't touch install.sh or this test. Passed locally at cf420ec53 three times in a row. First sighting.

## tests/integration/document-kept-previews.test.ts "pages drawn once and kept, encrypted (#1433 §2.6) (real pdftoppm/pdfinfo) > line 5: a view before the worker ran draws on demand ..." (:277)

- 2026-11-21 · !1457 batch-b 1eb93654 · pipeline 5167 / integration 1/4 (job 61922) · `expected 422 to be 200` on a loaded runner, alongside fast's poppler clock miss above; the change touches none of it. First sighting.

## tests/integration/reviewed-intake-route-retry.test.ts (whole file: Postgres connection ended)

- 2026-11-21 · !1457 batch-b 1eb93654 · pipeline 5167 / integration 2/4 (job 61923) · `write CONNECTION_ENDED postgres:5432` in `delete from "instance_authority"`, then 15 s timeouts and further CONNECTION_ENDED errors in the same file; the change touches none of it. First sighting.

## scripts/install.interrupts-journal.test.mjs "B21: dated folder names never collide: an existing name is skipped, never reused or emptied; past -9 the install is refused at the start"

- 2026-11-22 · !1457 batch-b 3d2a694c · pipeline for !1457 / fast (job 62291) · failed after 74 s on a loaded runner, with two other long shell-driven tests in the same run; the change touches none of it. First sighting.
- 2026-11-24 · !1466 1ca05f76 · pipeline 5303 / fast (job 63701) · failed after 47 s on a loaded runner; the change touches none of it. Passed on retry (job 63755).

## scripts/repair-retire-smtp-1817.test.mjs "7: a retirement interrupted at step=backed-up is refused while a journal exists, record and secret stay, and a later clean run finishes"

- 2026-11-22 · !1457 batch-b 3d2a694c · pipeline for !1457 / fast (job 62291) · failed after 53 s on a loaded runner; the change touches none of it. First sighting.

## scripts/repair-retire-privdrop-1848.test.mjs "owned by the folder's owner (the shim lies about nothing): not refused"

- 2026-11-22 · !1457 batch-b 3d2a694c · pipeline for !1457 / fast (job 62291) · failed after 33 s on a loaded runner; the change touches none of it. First sighting.

## scripts/install.bootstrap.test.mjs "prepares the processing profile's service and fails its bounded wait with a stable reason"

- 2026-11-23 · !1463 18e9f0ca · pipeline 5266 / fast (job 63120) · failed after 60 s on a loaded runner, with five other long shell-driven tests in the same run; the change touches none of it. Both profile tests pass locally on the same commit in about 5 s each. First sighting.

## scripts/install.bootstrap.test.mjs "prepares the ai profile's service and fails its bounded wait with a stable reason"

- 2026-11-23 · !1463 18e9f0ca · pipeline 5266 / fast (job 63120) · failed after 31 s on a loaded runner, with five other long shell-driven tests in the same run; the change touches none of it. First sighting.

## scripts/install.interrupts-journal.test.mjs "R6-10: an original cannot be put back and an engine entry cannot be removed: both lines, with the copy sentence"

- 2026-11-23 · !1463 18e9f0ca · pipeline 5266 / fast (job 63120) · failed after 32 s on a loaded runner, with five other long shell-driven tests in the same run; the change touches none of it. First sighting.

## scripts/install.interrupts-journal.test.mjs "B3: the person's top-level file is moved into <stamp>/moved, the folder put back, the copy released, and the output says where"

- 2026-11-23 · !1463 18e9f0ca · pipeline 5266 / fast (job 63120) · failed after 32 s on a loaded runner, with five other long shell-driven tests in the same run; the change touches none of it. First sighting.

## scripts/repair-retire-smtp-1817.test.mjs "test 5: a mkdir of the dated folder that fails as the folder's owner refuses with the backup message and leaves no backup"

- 2026-11-23 · !1463 18e9f0ca · pipeline 5266 / fast (job 63120) · failed after 39 s on a loaded runner, with five other long shell-driven tests in the same run; the change touches none of it. First sighting.

## scripts/install.update-retire-smtp.test.mjs "--install never touches an existing smtp-password either"

- 2026-11-23 · !1463 18e9f0ca · pipeline 5266 / fast (job 63120) · failed after 13 s on a loaded runner, with five other long shell-driven tests in the same run; the change touches none of it. First sighting.

## scripts/install.update-retire-smtp.test.mjs "removes an inline SMTP_PASSWORD line too, and the password is then in no file of the folder or the installer's state"

- 2026-11-24 · dev 1d397e4a · pipeline 5313 (nightly browsers, started early) / fast (job 63916) · failed after 12 s on a loaded runner, the only failure of 16,661; the change touches none of it. First sighting.

## tests/unit/v19-create-check-unavailable.test.mjs: the file's `beforeAll` (compiles the pocket component)

- 2026-11-24 · !1469 274bfc7b3 · pipeline 5325 / fast (job 64148) · `Hook timed out in 10000ms` at line 196 on a loaded runner (load average about 52); the change is CI-only. The file passed locally. First sighting.

## scripts/install.model-and-restarts.test.mjs "install.sh: one or two restarts are not a crash loop; three are (O-S2) > the database running, restart count +3 since the earlier sample: a crash loop, rolled back, `retry`"

- 2026-11-24 · !1469 274bfc7b3 · pipeline 5325 / fast (job 64148) · the result did not deeply equal the expected 3-field outcome, on a loaded runner (load average about 52); the change is CI-only. The file passed locally. First sighting.

## tests/unit/inbox-screens-landed-then-reread.test.mjs (whole file: beforeAll compiling the inbox page, 10 s hook limit)

- 2026-11-25 · !1478 batch-a 24ea50a2 · pipeline 5427 / fast (job 65419) · `Hook timed out in 10000ms` at line 159 (the beforeAll that compiles `routes/inbox/+page.svelte`), on a runner slow enough that the same job hit its 30-minute limit on two earlier runs; the change touches nothing the inbox draws. The file passed locally on the same commit. First sighting.

## tests/unit/workspace-commands-dry-run-route.test.mjs "answers an empty success when the engine would accept, and writes nothing" (5 s test limit), and the next test in the file

- 2026-11-25 · #1633 branch 4e1164f1a · local full gate (not CI) · the first test timed out at 5 s on a loaded host (load average about 22); the next test then saw the engine mock already called once, by the timed-out test. The change touches nothing this route uses. The file passed on its own on the same commit. First sighting.


## tests/unit/v19-mail-sender-rows-1650.test.mjs (beforeAll: compiles the desk's Svelte files)

- 2026-11-26 · !1500 7c2c7f43 · pipeline 5515 / fast (job 66449) · `Hook timed out in 10000ms` at line 117 in a 1608 s run on a loaded runner; the change (#1774) touches no mail-sender code. Two retries then hit the 30-minute job limit with the host load at 15 to 19 (#1933); the third (job 66741) passed. First sighting of the hook; the file's own test timed out on 2026-11-20 (above).

## scripts/repair-root-left-1897.test.mjs "repair blocked opening the FIFO" (line 247)

- 2026-11-25 · 6bb43c996 (feat/1387-start-maintenance; repair.sh only gained one path in an array) · pipeline 5449 / fast 65681 · `result.hung` was true; the file passed 17/17 three times locally on the same commit and once on batch-a
## scripts/install.interrupts-journal.test.mjs "B26: the rollback never reads, runs, moves or deletes anything in an earlier run's folder; its own folder is a sibling"

- 2026-11-26 · !1499 a294def9 · pipeline 5504 / fast (job 66354) · failed after 8.5 s on a loaded runner (no stamp/moved/docker-compose.yml, line 606), the only failure of 16,674; the change touches none of it. Passed 3 of 3 locally on the same commit. First sighting.

## scripts/install.rollback.test.mjs "install.sh: an interrupt rolls a fresh install back (#1456) > on SIGHUP: exits non-zero, restores the folder, removes the attempt's volumes by exact name, and a retry installs"

- 2026-11-26 · !1487 039cb685 · pipeline 5489 / fast 1/2 (job 66191) · `expected 1 to be +0` after 39 s on a loaded runner, one of four load failures in the job; the change touches none of it. Passed on retry (job 66217). First sighting.

## scripts/repair-retire-privdrop-1848.test.mjs "#1848 FIX-S1 addendum 4: the owner's identity, quiet successes, and clean error text > a child that succeeds but writes to stderr: the run still succeeds and the text is not printed"

- 2026-11-26 · !1487 039cb685 · pipeline 5489 / fast 1/2 (job 66191) · `runRepair: child killed after its 30000ms deadline` on a loaded runner; the change touches none of it. Passed on retry (job 66217). First sighting.
- 2026-12-06 · !1565 7f66fbd19 · pipeline 6578 / fast 1/2 (job 79173) · the child was killed at its 30 s deadline. Second sighting.

## src/cli/orbit.configure.test.ts "orbit configure --set-deployment-profile > standard clears the profile fields" and "... > wrong argument count exits 2 with a usage message"

- 2026-11-26 · !1487 039cb685 · pipeline 5489 / fast 1/2 (job 66191) · both `Hook timed out in 10000ms` (11.5 s, 11.4 s) on a loaded runner; the change touches none of it. Passed on retry (job 66217). First sighting.

## tests/integration/mail-relay-sender-addresses-1650.test.ts "removal: DELETE /api/settings/mail-relay/senders/:id > answers 404 sender_address_unknown for an unknown id and for another member's row, and removes nothing" (integration)

- 2026-11-26 · !1487 039cb685 · pipeline 5489 / integration 1/4 (job 66203) · `Hook timed out in 15000ms` (22 s) on a loaded runner, the only failure of 651; the change touches none of it. First sighting.

## tests/integration/maintenance.test.ts "window lifecycle, versioned mutations and audit (#522, #585)": two lifecycle tests time out, then "rejects a stale or replayed version ..." fails as a knock-on (integration)

- 2026-11-26 · !1487 039cb685 · pipeline 5489 / integration 3/4 (job 66205) · "schedules, opens, updates and resolves a window ..." and "schedules a window, opens it on the tick ..." `Test timed out in 15000ms` (15.9 s, 16.8 s) on a loaded runner; "rejects a stale or replayed version with no state change and no audit row" then threw `Maintenance state changed since it was read`, the timed-out tests' window left behind. The change touches none of it. First sighting.

## tests/integration/document-lifecycle.test.ts "authenticated encrypted document lifecycle > uploads, downloads, soft-deletes, restores, and irreversibly purges ciphertext" and "... > still lists a deleted document as pending deletion, so Restore stays reachable (G-B4-2, #1671)" (integration)

- 2026-11-26 · !1487 039cb685 · pipeline 5489 / integration 4/4 (job 66206) · both `Test timed out in 15000ms` on a loaded runner; the change touches none of it. First sighting.

## scripts/install-retire-lock-1855.test.mjs "install.sh --plain --update: the SMTP retirement takes the backup/restore lock (#1855) > flock exiting 1 with an error on stderr is untestable, not held: the could-not-be-tested line names the lock file and flock's words"

- 2026-11-26 · !1497 a0971112 · pipeline 5496 / fast (job 66225) · `expected 1 to be +0` after 9.3 s in a 1656 s run on a loaded runner, one of four load failures in the job; the change (a base image re-pin) touches none of it. First sighting.

## scripts/repair-owner-producer-1935.test.mjs "#1935: the owner step's limit excludes root's producer > a checkpoint encryption slower than the owner limit (2 s) but within its own does not fail the checkpoint; the rename goes through setpriv" and "... > control: the same run with no encryption delay rotates as before"

- 2026-11-26 · !1497 a0971112 · pipeline 5496 / fast (job 66225) · both failed after about 15-17 s on a loaded runner: the checkpoint reported as failed, and the control's result empty; the change (a base image re-pin) touches none of it. First sighting.
- 2026-12-05 · !1550 c371b24ac · pipeline 6491 / fast 1/2 (job 78122) · the owner step smtp-owner-write `timed out after 2 s`, so the checkpoint was reported as failed (:53), 19.4 s, on a loaded runner; the change touches only the supply-chain policy and docs. Retried as job 78171. Second sighting.
- 2026-12-07 · !1566 · pipeline 6677 / fast 1/2 retry (job 80232) · the control's read "slower than the owner limit (2 s)" timed out after 2 s (#2038). Third sighting.
- !1568 · pipeline 6711 (job 80526) · failed in the same job as installer-ui #1885 End-after-left-arrows and poppler line 4. Fourth sighting.

## tests/unit/document-preview-page-route.test.mjs "preview routes: ?page=N and X-Orbit-Page-Count (#1300) > draws page one when no page is asked for, and carries the page count"

- 2026-11-26 · !1497 a0971112 · pipeline 5496 / fast (job 66225) · `Test timed out in 15000ms` (16.9 s) on a loaded runner; the change (a base image re-pin) touches none of it. First sighting.

## Fast job hits the 30-minute job limit on a loaded runner, no test failing (host)

- 2026-11-26 · !1497 a0971112 · pipeline 5497 / fast (job 66247) · `job_execution_timeout` at 1807 s, no summary: 17,231 of 17,235 started tests done, none failed. Passed on retry (job 66391, 1333 s). First sighting.
- 2026-12-06 · !1564 · fast 2/2 (job 78982) · hit the 30-minute job limit. Retried as job 79086. Evidence for the 24a condition on #2039 (limits reassessed if tests keep failing under them). Second sighting.

## upgrade_cell: [latest-1, mail] and [latest-1, secrets-file] hit the 8-minute job limit on a loaded runner, no step failing (host)

- 2026-11-26 · !1499 168be281 · pipeline 5547 / upgrade_cell: [latest-1, mail] (job 66903) and [latest-1, secrets-file] (job 66904) · `execution took longer than 8m0s` at 496 s and 483 s, while the pipeline's other 13 cells took 220-464 s; the change is the installer's key reader, and the cells run the installer with --plain, which reads no keys. Both passed on retry (jobs 67084, 67085, 250 s and 234 s). First sighting.

## scripts/install.readiness.test.mjs "install.sh: a service still running at the deadline is left in place (#1456 decision) > the database running with its probe still failing: no rollback, `repair`, left running, and an Update is accepted"

- 2026-11-23 · !1333 bf57751bf · pipeline 5229 / fast (job 62669) · `expected 1 to be +0` at line 247 (the Update's exit status) on a loaded host; the change is a @sveltejs/kit bump only. First sighting.

## scripts/repair-lock-rw-1890.test.mjs "#1890 L3: nothing is written to the lock > start-services: after the probe, the acquire and the release the lock's bytes, size, mode, mtime and owner are unchanged"

- 2026-11-26 · !1504 e4d396ae · pipeline 5563 / fast 1/2 (job 67212) · took the docker-unavailable manual-step path at 9.3 s under host load of about 10, in a 1047 s run; the change is policy and docs only. Passed on retry (job 67273). First sighting.

## scripts/ci/carry-previous-release.test.mjs "sign_evidence still running: a bounded wait on an in-flight dependency (#1607 note 48548, item 3) > a sign_evidence that stays running past the poll cap fails, saying it is still running and to run this job again" and "... > a sign_evidence that stays scheduled past the poll cap fails, saying it is still running and to run this job again"

- 2026-11-26 · !1504 e4d396ae · pipeline 5563 / fast 2/2 (job 67213) · both: the child was killed at its 30000 ms deadline (31.9 s, 30.1 s) in a 1210 s run on a slow runner; the change is policy and docs only. Passed on retry (job 67274). First sighting.

## scripts/install.update-retire-smtp.test.mjs "install.sh --plain --update: retire the SMTP lines (#1817) > source=ui imported-from-environment=false > leaves the rest of .env-orbit and the secrets folder alone, keeps mode 600, and keeps commented lines"

- 2026-11-27 · !1513 15e729057 · pipeline 5687 / fast 2/2 (job 69248) · `expected 1 to be +0` at line 153 (the update's exit status), in a 1112.32 s run; the test prints nothing of the child's stderr, so the cause is not shown. The change is an allow-list file and touches none of it. Passed in the retry (job 69294). First sighting.

## scripts/ci/handoff-job.test.mjs "handoff_to_github job (#1824) > is created on push pipelines for preview and hotfix/* and on no other event"

- 2026-12-04 · !1538 56fe5c3f9 · pipeline 6429 / fast 1/2 (job 77456) · `Test timed out in 30000ms` in a 1050 s run on a loaded runner; the change touches none of it. First sighting.

## scripts/release-readiness-limits-1866.test.mjs "fetchJson against a real server > parses a body under the cap"

- 2026-12-04 · !1538 56fe5c3f9 · pipeline 6429 / fast 2/2 (job 77457) · `the thing did not answer within 1s` from a local test server on a loaded runner; the change touches none of it. First sighting.

## src/server/portable-archive-import.test.ts "an import whose undo fails tells the administrators (#1421, on #1390's flow) > point 1 ... does not make the member wait on the alert" (and point 2's "raises import_undo_failed once" in the same run)

- 2026-12-04 · !1538 56fe5c3f9 · pipeline 6429 / fast 1/2 retry (job 77481) · `expected 'waited' to be an instance of AppError` (:785), then point 2's alert mock was not called as expected, on a loaded runner; the change touches none of it. First sighting.

## scripts/install.update-retire-smtp.test.mjs "install.sh --plain --update: retire the SMTP lines (#1817) > source=ui imported-from-environment=true > restarts the stack on the rewritten file before the secret goes: the secret is still there at the last start"

- 2026-12-05 · dev dcc2aaead · pipeline 6487 (nightly browsers) / fast 2/2 (job 78081) · `expected 1 to be +0` at line 167 (the update's exit status) after 11.8 s on a loaded runner; the test prints nothing of the child's stderr, so the cause is not shown. The same shape as the 2026-11-27 sighting under the `imported-from-environment=false` heading above. The same tree had passed in pipelines 6481 and 6484. Retried as job 78119, passed. First sighting.

## scripts/repair.test.mjs "scripts/repair.sh EXIT trap (issue #383 finding 4) > removes the recovery directory even when killed during its creation, not only afterwards"

- 2026-12-05 · dev dcc2aaead · pipeline 6487 (nightly browsers) / fast 2/2 (job 78081) · `Timed out waiting for stderr predicate` (:1015) after 5.4 s on a loaded runner, in the same run as the install.update-retire-smtp failure above. The same tree had passed in pipelines 6481 and 6484. Retried as job 78119, passed. First sighting.
- 2026-12-06 · !1559 · fast 2/2 (job 78853) · failed again. Retried as job 78900. Second sighting.

## smoke: the acceptance stack's app container reported unhealthy before any test ran (scripts/ci/start-acceptance-stack.sh:45)

- 2026-12-05 · dev dcc2aaead · pipeline 6487 (nightly browsers) / smoke (job 78101) · `container orbit is unhealthy` 60 s after start on a loaded runner (health probe refused, then timed out at 3 s; one migration_integrity block that cleared 13 s later); no test ran. Retried as job 78150, passed. First sighting.

## scripts/test-e2e-local.test.mjs "teardown removes everything the run created (#1241) > sweeps up a container of the project that `down` did not remove"

- 2026-12-05 · !1550 c371b24ac · pipeline 6491 / fast 1/2 retry (job 78171) · `port 39729 (the Orbit application) is already in use`, exit 1 (:561): the port the test picked was taken on the shared runner host; the change touches only the supply-chain policy and docs. Retried as job 78172. First sighting.

## scripts/install.model-and-restarts.test.mjs "install.sh: a crash-looping required container counts as stopped (#1456 round 2) > the database reporting `running` with a rising restart count: rolled back, retry, and the facts show restarts ..."

- 2026-12-05 · !1553 463f1ec1c · pipeline 6503 / fast 2/2 (job 78278) · `runInstall: the child was killed after its 30000ms deadline without exiting` on a loaded runner; the change touches only the supply-chain policy and docs. Retried as job 78284. First sighting.

## web/tests/rig/relay-in-settings-1509.spec.js:344 "a rotate in flight stays held, and its answer shows once it lands" and web/tests/rig/relay-lows-1810.spec.js:83 "W-R2: a rotate whose answer was lost but which applied" — rig-webkit-phone

- 2026-12-05 · dev ba3a3aa4e · pipeline 6512 (nightly browsers) / rig_webkit 3/4 (job 78380) · both failed on both attempts (`the address the server now holds is shown`, `the second press fired the write`); archive-card-1354:219 and household-acts-1354:261 flaky in the same run (`element(s) not found`, ~45 s). No app or web code changed since the green nightly 6437 (2c61b788), where this shard passed. Retried as job 78404. First sighting.

## tests/unit/sign-out-provider-session.test.mjs (whole file)

- 2026-12-06 · !1564 · fast 1/2 (job 78981) · the whole file failed in setup (13 skipped, ~10 s). Retried. First sighting.

## src/server/documents/image-sandbox.test.ts, the 40 Mpx JPEG test (full test name not recorded)

- !1564 · fast 1/2 retry (job 79072) · failed, on different tests from the first attempt. Retried again. First sighting.

## scripts/repair-retire-privdrop-1848.test.mjs, three tests (names not recorded)

- !1564 · fast 1/2 retry (job 79072) · three tests failed, on different tests from the first attempt. Retried again. First sighting.

## fast_checks job: hit its 10-minute limit inside svelte-check (host)

- 2026-12-06 · !1564 · fast_checks (job 78984) · hit its 10-minute limit inside svelte-check (SIGTERM). Retried as job 79085. Evidence for the 24a condition on #2039 (limits reassessed if tests keep failing under them). First sighting.

## tests/unit/pocket-inbox.test.mjs "#1584 web-wr9-3: an amendment the engine replayed says so…"

- 2026-12-06 · !1564 · pipeline 6572 / fast 1/2 (job 79089) · failed with the runner focused on Orbit. Retried. First sighting. Cause removed by #2037 (fix/2039-sweep).
- 2026-12-06 · !1565 7f66fbd19 · pipeline 6578 / fast 1/2 (job 79173) · `expected 'true' not to be 'true'`. Second sighting. Cause removed by #2037 (fix/2039-sweep).
- 2026-12-07 · !1567 · pipeline 6697 / fast 1/2 (job 80324) · aria-disabled waitFor. Third sighting. Cause removed by #2037 (fix/2039-sweep).

## tests/unit/pocket-inbox.test.mjs "review & amend"

- 2026-12-06 · !1565 7f66fbd19 · pipeline 6578 / fast 1/2 (job 79173) · failed. First sighting. Cause removed by #2039 (fix/2039-sweep).
- !1568 · pipeline 6711 (job 80565) · failed in the same job as install.backups slow compose down. Second sighting. Cause removed by #2039 (fix/2039-sweep).

## src/cli/orbit.configure.test.ts "ai sets the profile and model"

- 2026-12-06 · !1565 7f66fbd19 · pipeline 6578 / fast 1/2 (job 79173) · hook timed out at 10 s. First sighting.

## scripts/install.rollback.test.mjs "install.sh: application readiness probe > answers ready, from orbit with exit 0"

- 2026-12-06 · !1565 534eda54a · pipeline 6590 / fast 1/2 (job 79214) · failed at 3528 ms (siblings ~160 ms); file and install.sh identical on dev and batch-b; passes locally. First sighting.

## scripts/install.backups.test.mjs "a slow but healthy compose down (4 s) is not a timeout"

- 2026-12-06 · !1565 534eda54a · pipeline 6590 / fast 1/2 retry (job 79335) · failed at 12.4 s (#1976); the second crowding failure on this pipeline. First sighting. Cause removed by #2039 (fix/2039-sweep).
- !1568 · pipeline 6711 (job 80565) · failed in the same job as pocket-inbox review & amend. Second sighting. Cause removed by #2039 (fix/2039-sweep).

## src/server/documents/preview.test.ts "an image is drawn in one sandbox child run > starts exactly one child for a preview of a PNG"

- 2026-12-07 · !1566 batch-b 534eda54a+merge · pipeline 6677 / fast 1/2 (job 80077) · AppError "could not draw a picture"; file and preview.ts the same on dev and batch-b. First sighting.

## classify (CI job): job_token_expired after 8 minutes fetching sources (infra)

- 2026-12-07 · !1566 batch-b 534eda54a+merge · pipeline 6677 / classify (job 80075) · `job_token_expired` after 8 minutes fetching sources. First sighting.

## scripts/installer-ui.test.mjs "#1967 a pasted payload keeps a byte that came back with status 142"

- 2026-12-07 · !1566 b5c43b3fb · pipeline 6706 / fast 1/2 (job 80455) · failed at 2195 ms (siblings ~15 ms). First sighting.

## scripts/installer-ui.test.mjs #1885 End-after-left-arrows

- !1568 · pipeline 6711 (job 80526) · failed in the same job as repair-owner-producer control and poppler line 4. First sighting.

## src/server/documents/pdf-structure-sandbox-poppler.test.ts "line 4"

- !1568 · pipeline 6711 (job 80526) · failed in the same job as installer-ui #1885 End-after-left-arrows and repair-owner-producer control. First sighting. Cause removed by #2039 (fix/2039-sweep).

## src/lib/backup-restore-cli.test.ts:1665 "swaps the live KEK across filesystems" (sync cross-filesystem KEK swap)

- 2026-12-08 · local, chunk 8 proof run 1 · 31 src test files running at once · hit its 20 s test limit; passed runs 2-3 and alone. Unchanged test. First sighting.
- 2026-12-08 · local, chunk 8 rebase run · load 5.3 · timed out at 20 s; passes alone, 97/97. Second sighting.

## web/tests/rig/household-acts-1354.spec.js — rig-phone

- 2026-12-08 · f9c759170 · local, `--repeat-each`, shared host busy with the e2e stack · 13 of 102 runs timed out in settle(); unchanged code. First sighting.
