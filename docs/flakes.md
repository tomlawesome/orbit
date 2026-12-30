# Flakes

A flake is a check that failed and passed again on unchanged code. One heading
per flake, one line per sighting: `date · commit · pipeline/job · symptom`.
The third sighting under a heading gets an issue, linked from the heading;
fixing the cause deletes the heading in the same commit. Name a sharded browser
job as GitLab does (`pipeline 3600 / rig_webkit 2/3`); the heading carries the
test's own name, which does not move with the shard.

## Full `npx vitest run`: mass timeouts at host load about 50 (host) (#1864, agent-infra#170)

- 2026-11-15 · local, chore/next-4 on 5b3cdc20 plus the #1848 D-F8 change (sidecar-freshness-issue.sh only) · load average 47-52 · 54 tests in 15 files hit their deadlines (`runRepair`/`runInstall` child killed, `Test timed out`, one 54 ms > 50 ms timer check): scripts/install.{readiness,renamed-folder,rollback,update-profile,update-retire-smtp,interrupts-journal}, scripts/repair-{preconditions-1804,restore-guard,retire-smtp-1817,start-services}, scripts/ci/{import-door,upgrade-versions}, scripts/gitlab-ci-lanes, scripts/web-build-stamp, src/server/portable-archive-container. The 15 files re-run with 4 workers passed 740/740. First sighting.
- 2026-11-15 · local, chore/next-4 on 26da27ce plus the #1848 SEC-D-S4 change (github-await-handoff.sh only) · full `npx vitest run`, load average about 40 · 9 tests in 6 files timed out (check-svelte-server-parse child deadline, `Hook timed out`, `Test timed out`): scripts/check-svelte-server-parse, scripts/web-build-stamp, tests/unit/administration-{failed-card,mail-settings}-screens, tests/unit/v19-mail-sender-check, tests/unit/v19-tour-chapter-the-item. Re-run with 4 workers: 178/178. Second sighting.
- 2026-11-30 · local, landing/v0.3.11-b on 3e05e29f3 · 15 installer and engine test files run one at a time, load average 25-30 · 1 test of 455 hit its child deadline (`runInstall: the child was killed after its 30000ms deadline`, during the rollback): scripts/install.update-rollback-1987 "data, never ran: restore.sh refuses before it changes anything". Alone it passed in 15 s.
- 2026-11-30 · local, audit-fix/v0311e on 0a5dbde17 · 8 backup, restore and installer test files with `--maxWorkers=2`, load average 64-80 · 7 tests of 528 hit their own deadlines (`Test timed out` at 5 s, 20 s and 30 s; one unhandled `kill ESRCH`): 6 in src/lib/backup-restore-cli.test.ts, 1 in src/lib/recovery-bundle.backup.test.ts. Both files passed run alone straight after, at load 34-55.
- 2026-12-12 · local, chore/batch-b-cut-2 on f66636328 (the joined batch-b cut) · `vitest run` of tests/unit and the policy tests with the default worker count (CI uses 4), beside three other local test runs, load average about 42 · 7 files of 491 hit the 10 s hook limit in their `beforeAll` (compiling a Svelte page), no test failed: tests/unit/inbox-{filed-from-2085,layout-2086,relay-address-copy,screens-landed-then-reread,terminal-outcomes-screen}, tests/unit/sign-out-provider-session, tests/unit/v19-mail-sender-check. The seven passed run alone straight after (146 tests, exit 0), at load 28.
- 2026-12-23 · local, feat/v0314 on de1fcb70b (the joined v0.3.14 branch) · `vitest run tests/unit src`, load average 25-40 · 20 tests in 5 files hit the 5 s limit (`Test timed out`) or the 10 s hook limit: src/lib/restore-engine.{owner-2014,removing-2024}, tests/unit/{v19-mail-sender-check,v19-tour-chapter-the-item,wallclock-guard-2039}. Run alone straight after, at load 22-35, all five files passed (292 tests); the wall-clock guard's own fix (#2146) had been joined in between.

## src/lib/recovery-import-newer-backup-1965.independent.test.ts "recovery import: different history (#1965) > a differing entry plus extra entries is still a mismatch, not newer"

- 2026-12-14 · !1605 6ee43b1c7 · pipeline 7533 / fast 1/5 (job 89867, retried as 90019) · `Test timed out in 15000ms` on a loaded runner; 2.1 s locally on the same tree. First sighting.

## src/lib/recovery-import-newer-backup-1965.independent.test.ts "recovery import: backup newer than this Orbit (#1965) > a newer backup with several extra entries is refused the same way"

- 2026-12-21 · !1629 ce9a34482 · pipeline 8002 / fast 1/5 (job 95286) · `Test timed out in 15000ms` (16.2 s) on a loaded runner; the file passed alone on the same tree. First sighting. The same file's mismatch test timed out the same way on 2026-12-14 (above).

## scripts/install.update-resume-consent-2034.test.mjs "a resumed run that fails or is stopped with no yes puts nothing back (#2034, points 1 to 5) > not healthy in time, record `committed` before the run: nothing restored, the record still `started`, the two no lines, exit non-zero; the next run carries on to healthy"

- 2026-12-14 · !1605 6ee43b1c7 · pipeline 7533 / fast 4/5 (job 89870, retried as 90080) · the next run ended `The database did not become healthy within 10 s` (exit 1, expected 0) on a loaded runner; the whole file passed locally on the same tree (62/62). First sighting.

## tests/integration/mail-limit-migration-1388.test.ts "carries an upload override of 10 MiB over as a 10 MiB mail override"

- 2026-12-14 · !1591 8ce1ea888 · pipeline 7525 / integration (job 89674, retried as 89755) · `Test timed out in 15000ms` (16.6 s) on a loaded runner; the retry passed on the same commit. First sighting.

## scripts/ci/upgrade-versions.test.mjs "refuses v0.3.11's manifest when it is {} while v0.3.8 is in releases"

- 2026-12-13 · local, fix/2113-upgrade-stop on 334ac68d7 plus the blockedFromMap stop check · three test files with `--maxWorkers=1`, load average about 25 · `Test timed out in 60000ms` (111 s); the change does not touch the CLI path it runs. The file passed alone straight after at load 14. First sighting.

## scripts/install.update-gate-1987.test.mjs "install.sh --update: healthy, then the optional phase (#1987 decision 1) > writes healthy, then removes the files copy and the record, before the optional services are waited for"

- 2026-12-13 · !1601 9f8b87621 · pipeline 7401 / fast 5/5 (job 88063) · `Could not verify the existing Orbit database volume ownership; refusing to start Compose.` in a 1742 s run on a loaded runner; the change does not touch that check. The file passed locally on the same tree. First sighting.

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
- 2026-11-28 · dev eecb2052e · nightly pipeline 5783 / smoke (job 70572, retried as job 70648, green; the test is now at :37, mobile-chromium) · `toHaveURL(/\/home\?item=…$/)` stayed on `/create` after 5000ms; passed on the in-job retry. Second sighting.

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

## v19-create.spec.ts:1256 "the desk's create form: dropping another file while Adding… shows still attaches the file that was picked" — desktop-firefox

- 2026-10-25 · 9dba0fd1 (dev, !1092 merged; hand-started for browser evidence) · pipeline 2981 / smoke_firefox (job 39404) · the held item write never seen within 20 s after Add was clicked (line 1317); passed on the in-job retry. First sighting.

## `fast_docker` job (host): the runner's container lost its network bridge while fetching download.docker.com

- 2026-10-28 · deb80eac (!1107) · pipeline 3110 / fast_docker (job 40867), 19:13 UTC · `apt`'s fetch of download.docker.com got no answer for 5 minutes and the runner logged the job container as disconnected from its network bridge; every later job in the pipeline was skipped. Retried as job 40990 on the same commit: passed in the usual time. Noted on #1546 at the time. First sighting.

## test-e2e-local.test.mjs "tears down exactly once when SIGINT interrupts the suite"

- 2026-10-29 · 37c9fcad (+ uncommitted #1546 review fixes, none near this script) · local `vitest run scripts/` on this host while Docker was pulling two Tika images · the `suite-running` marker file never appeared inside its 25 s wait (`e2e-local-teardown-…/suite-running never appeared`); the file alone passed on an immediate rerun, 50 of 50. Wall-clock under load. First sighting.

## tour-pocket-webkit.spec.js:1188 "the danger-zone ring pulses red while chapter 5 shows it (#1174 round 5) › on the desk, normal motion" — pocket-webkit

- 2026-10-22 · 2f16facd (!1081; browser-test and flakes-log changes only since the green 39134f33 run) · pipeline 2878 / fidelity_webkit (job 38381), pocket-webkit · `the danger ring red, pulsing (or still, reduced) and gone after` (line 1242): "playing: the ring's frames never changed (5 samples)". 23 others passed. Job retried as 38420: green. First sighting.

## web/tests/rig/local-sign-in.spec.js:143 "no sign-in card sits over the chooser and the count" (was local-sign-in.spec.ts:352) — desktop-chromium — #2008

- 2026-10-21 · b331397f (!1074, installer-only change) · pipeline 2834 / smoke_local_only (job 38082) · `the chooser: the frame sampler never saw the newcomer's frame` (0 frames, line 275). 77 others passed in 1.9 m. Job retried as 38096: green. The spec's timing was reworked afterwards under #1447 (33b94d9e). First sighting.
- 2026-11-05 · dbc2e3ba (chore/batch-a-intake-1, !1174) · pipeline 3615 / `rig_webkit` job 46466 (rig-webkit-phone; the test moved to `web/tests/rig/local-sign-in.spec.js:134` with #1609) · `locator.scrollIntoViewIfNeeded` at :71 "waiting for element to be stable" ran to the 30 s test timeout (called from :148). host load; code unchanged since 3614. Second sighting.
- 2026-11-28 · dev eecb2052e · nightly pipeline 5783 / rig_webkit 1/4 (job 70560, rig-webkit-desktop, retried as job 70649, green; now `web/tests/rig/local-sign-in.spec.js:143`) · failed both attempts: `locator.scrollIntoViewIfNeeded` at :79 ("waiting for element to be stable") ran to its 14.7 s limit. The same job failed `:160` and flaked `:89` (see their headings). Third sighting; no issue filed yet.

## launcher TestLive_InstallPortConflictFailsCleanly (`launcher_install_compat`)

- 2026-10-31 · c17bfabd (!1122, policy dates and the Trivy pin only) · pipeline 3266 / `launcher_install_compat` job 42511 · the install stopped at "OIDC provider is unavailable" before reaching the port clash, so `live_test.go:1528` never saw the compose-up reason; same minutes as the `integration` job's DNS timeout above. Retried as job 42513: passed. First sighting.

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

## sidecar-pins-sync-guard test, 5s timeout (host)

- 2026-11-03 · 1980a41e (#1611 batch 3, tests only) · local full `pnpm vitest run`, loaded host · timed out at the 5s default; passed alone afterwards and the next full run was green. Wall-clock under load. First sighting.

## web/tests/rig/sign-in-methods.spec.js "an administrator sends a new setup link from somebody's row" (rig-desktop)

- 2026-12-23 · local, fix/2143-admin-lows on 4339942f4 · the administration rig specs in all five rig projects, other test runs on the host, load average about 10 · the staged `/api/workspace` route (web/tests/fidelity/pocket-states.js:242) threw "apiResponse.json: Response has been disposed": a read still in flight when the page closed. 15 runs of 15 passed straight after. First sighting here; the same fault as the 2026-11-01 one in `papersOf`.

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

## web/tests/rig/v19-screen-reader.spec.js:172 "/home?item=<id>: the item drawer, read and edited" — rig-firefox — #2013

- 2026-11-05 · 34e87dae (chore/batch-a-intake-1, !1174) · pipeline 3609 / `rig_firefox` job 46352 · in the editing walk, links #9 to #14 (the dial's last body link and the manifest rows, by a local probe of the same state) read an empty accessible name, until the 30 s test timeout. Local rig-firefox on the same commit passed 16 of 16 at eight workers, and every one of those links is named there. Same run, rig-webkit-desktop timed out at `locator.count()` in the same walk. First sighting.
- 2026-11-05 · dbc2e3ba (chore/batch-a-intake-1, !1174) · pipeline 3615 / `rig_webkit` job 46466 (rig-webkit-desktop; the spec is at :180 now) · `locator.count()` in `assertEveryControlIsNamed` ran to the 30 s test timeout in the same walk. host load; code unchanged since 3614. Second sighting.

## web/tests/rig/v19-document-preview.spec.js:278 "each page turn in the reader asks the server for that page's picture once"

- 2026-11-05 · dbc2e3ba (chore/batch-a-intake-1, !1174) · pipeline 3615 / `rig_webkit` job 46466 (rig-webkit-desktop) · `toHaveAccessibleName` at :286: Expected "Page 2 of three-page-proving.pdf", Received "" until the 30 s test timeout. host load; code unchanged since 3614. First sighting.

## web/tests/rig/v19-home-quick-add-back.spec.js:75 "a type held from an earlier press does not carry over to Add opened from \"Something else\""

- 2026-11-05 · dbc2e3ba (chore/batch-a-intake-1, !1174) · pipeline 3615 / `rig_webkit` job 46466 (rig-webkit-desktop) · `locator.click` at :89 on "Something else" in `#createdrawer`: "waiting for element to be visible, enabled and stable" until the 30 s test timeout. host load; code unchanged since 3614. First sighting.

## web/tests/rig/local-sign-in.spec.js:120 "no sign-in card sits over the arrival with no climb owed" — rig-webkit-phone — #1962, #2047

- 2026-11-05 · dbc2e3ba (chore/batch-a-intake-1, !1174) · pipeline 3615 / `rig_webkit` job 46466 · `locator.click` at :130 on "name your own system": "waiting for element to be visible, enabled and stable" until the 30 s test timeout. host load; code unchanged since 3614. First sighting.
- 2026-11-28 · dev 69668406 (the !1516 merge; no product code) · nightly pipeline 5714 / rig_webkit 3/4 (job 69746, rig-webkit-phone; now at :120) · flaky: failed its first attempt and passed on Playwright's in-job retry; the job failed on other tests (see the settings-sign-out heading below); host load about 10-35. Second sighting.
- 2026-11-28 · dev 69668406 (the !1516 merge; no product code) · nightly pipeline 5714 / rig_webkit 1/4 (job 69744, rig-webkit-desktop, so another project of the same test; now at :120) · flaky: failed its first attempt and passed on Playwright's in-job retry, in a job whose :89 and :160 failed (see their headings); host load about 10-35. Third sighting: needs an issue.
- 2026-12-02 · dev fa23c92c9 (v0.3.10) · nightly pipeline 6221 / rig_webkit 3/4 (job 75170, rig-webkit-phone; now at :120) · flaky: `locator.click` on "name your own system" timed out at 15 s; passed on the in-job retry; the tests ran 2-3x slower than in pipeline 5919. Fourth sighting: #2047.

## `film_webkit` job: killed at its 35 min limit (host) (#1546)

- 2026-11-05 · dbc2e3ba (chore/batch-a-intake-1, !1174) · pipeline 3615 / `film_webkit` job 46467 · "execution took longer than 35m0s"; 22 of the pocket-webkit specs had passed and the last running was `tour-pocket-webkit.spec.js:1418` (chapter 8, at 390x844, 46 s in). host load; code unchanged since 3614. First sighting. #1546 (CI sharding) removes these kills.

## src/server/documents/pdf-structure-sandbox-poppler.test.ts "line 14: with check 1 / view 1, a render holding the view slot does not delay a structure check" (after-test check, :108)

- 2026-11-12 · chore/v039-batch-b-ci d92e92b6 (Dockerfile pin and JSON policy only, nowhere near the PDF sandbox) · pipeline 4032 / fast (job 49856) · "§1.5 line 16: a child still in flight after the test: expected 1 to be +0"; the retried job 49859 passed. First sighting.
- 2026-11-18 · !1371 batch-a 5a2828af (the batch-a dev gate fix: an exceptions file and coverage floors, nowhere near the PDF sandbox) · pipeline 4550 / fast (job 54979) · the timing check: "expected 87.98 to be less than or equal to 86.68" (ms, the 2x-solo bound); the retried job 55050 passed. Second sighting.

## src/server/documents/pdf-structure-sandbox-poppler.test.ts "D5: a background draw holding its one slot does not delay a view draw (within 2x its solo time)"

- 2026-11-15 · fix/1834-undo-copies 605f583e (a one-line install.sh change since cb70f4e1, nowhere near the PDF sandbox) · pipeline 4220 / fast (job 51469) · failed at 1293 ms in a job that hit the 20-minute limit on a loaded runner; it passed in pipeline 4212 / fast (job 51358) on cb70f4e1. A wall-clock assertion. First sighting.

## scripts/install.rollback.test.mjs "install.sh: an interrupt rolls a fresh install back (#1456) > emits one well-formed terminal `failed` event after the rollback events, even though the exit was not a planned failure"

- 2026-11-15 · fix/1834-undo-copies 605f583e (a one-line change in install.sh's SMTP undo copy, not on the interrupt path) · pipeline 4220 / fast (job 51469) · failed in the same loaded job that hit the 20-minute limit; it passed in pipeline 4212 / fast (job 51358) on cb70f4e1, and passed twice locally on 605f583e. First sighting.

## src/server/documents/validation.test.ts "structural document classification > answers an image's page count as 1 (#1436 D8)" (:80)

- 2026-11-26 · !1487 fix/1933-fast-shards 1415c6f7 (CI shard layout, integration shards and a base-image re-pin; nowhere near the image sandbox) · pipeline 5531 / fast 1/2 (job 66646) · received `{ reason: "structure_check_unavailable" }` instead of `supported_structure` with `pageCount: 1`, in a 774 s shard on a loaded runner: the child decode did not answer in time, the same symptom as the image-sandbox tests made clock-independent in #2003. Retried as job 66729, which failed on a different test (below). First sighting.
- 2026-12-01 · !1535 fix/2040-openssl-exception 00d107d3 (JSON and Dockerfile only; touches neither the test nor the code under it) · pipeline 6188 / fast 1/2 (job 74900, itself the retry of job 74848; retried as job 74946, passed) · expected {pageCount: 1, reason: "supported_structure"}, received reason "structure_check_unavailable", at :80. First sighting.

## web/tests/rig/v19-feedback-recovery.spec.js:393 "a decision in flight ignores every press (#1182) › desk /inbox: a press, an Enter, or another receipt's buttons send nothing while an approval is out" — rig-desktop

- 2026-12-02 · dev fa23c92c9 (v0.3.10) · nightly pipeline 6221 / rig_chromium 1/3 (job 75163, retried, green) · flaky: failed its first attempt and passed on the in-job retry; no error text: the job hit its 15-minute limit before the report; the tests ran 2-3x slower than in pipeline 5919. First sighting.

## web/tests/rig/v19-feedback-recovery.spec.js:433 "a decision in flight ignores every press (#1182) › home drawer: approve, dismiss and review & amend do nothing while an approval is out" — rig-desktop

- 2026-12-02 · dev fa23c92c9 (v0.3.10) · nightly pipeline 6221 / rig_chromium 1/3 (job 75163, retried, green) · flaky: failed its first attempt and passed on the in-job retry; no error text: the job hit its 15-minute limit before the report; the tests ran 2-3x slower than in pipeline 5919. First sighting.

## web/tests/rig/v19-feedback-recovery.spec.js:538 "focusHeld waits for a painted frame (#1705) › focus that stays is still reported as the element" — rig-desktop

- 2026-12-02 · dev fa23c92c9 (v0.3.10) · nightly pipeline 6221 / rig_chromium 1/3 (job 75163, retried, green) · failed its first attempt (5.4 s); no error text and no retry reported: the job hit its 15-minute limit first; the tests ran 2-3x slower than in pipeline 5919. First sighting.

## web/tests/rig/v19-whats-new.spec.js:132 "All release notes dismisses and goes to About's release notes" — rig-firefox

- 2026-12-02 · dev fa23c92c9 (v0.3.10) · nightly pipeline 6221 / rig_firefox 2/2 (job 75167, retried, green) · failed its first attempt (13.2 s); no error text and no retry reported: the job hit its 15-minute limit first; the tests ran 2-3x slower than in pipeline 5919. First sighting.

## web/tests/rig/household-acts-1354.spec.js:250 "handing the system over › two taps hand it to the chosen member and say they own it now" — rig-webkit-desktop

- 2026-12-02 · dev fa23c92c9 (v0.3.10) · nightly pipeline 6221 / rig_webkit 1/4 (job 75168, retried, green) · flaky: `.handover .said` stayed empty for 15 s where "Emma Harlow owns Harlow Home now · you’re a member" was expected; passed on the in-job retry; the tests ran 2-3x slower than in pipeline 5919. First sighting.

## web/tests/rig/household-acts-1354.spec.js:261 "handing the system over › the sheet closes at once on the phone but only once the server has said yes on the desk" — rig-webkit-desktop

- 2026-12-02 · dev fa23c92c9 (v0.3.10) · nightly pipeline 6221 / rig_webkit 1/4 (job 75168, retried, green) · flaky: an `expect(...).toBe(1)` received 0; passed on the in-job retry; the tests ran 2-3x slower than in pipeline 5919. First sighting.

## web/tests/rig/household-acts-1354.spec.js:286 "the owner cannot leave › pressing leave sends nothing, says an owner can't, and lets go after a few seconds" — rig-webkit-desktop

- 2026-12-02 · dev fa23c92c9 (v0.3.10) · nightly pipeline 6221 / rig_webkit 1/4 (job 75168, retried, green) · flaky: `locator.click` on the "leave this system" button timed out at 15 s; passed on the in-job retry; the tests ran 2-3x slower than in pipeline 5919. First sighting.

## web/tests/rig/household-acts-1354.spec.js:333 "asking for deletion › two taps send the typed name and say deletion is requested" — rig-webkit-desktop

- 2026-12-02 · dev fa23c92c9 (v0.3.10) · nightly pipeline 6221 / rig_webkit 1/4 (job 75168, retried, green) · flaky: the status line "requested · Harlow Home stops now, and is gone for good in …" was not attached within 15 s (53.3 s); passed on the in-job retry (13.2 s); the tests ran 2-3x slower than in pipeline 5919. First sighting.

## web/tests/rig/household-acts-1354.spec.js:333 "asking for deletion › two taps send the typed name and say deletion is requested" — rig-webkit-phone

- 2026-12-02 · dev fa23c92c9 (v0.3.10) · nightly pipeline 6221 / rig_webkit 3/4 (job 75170, retried, green) · flaky: the status line "Harlow Home is asked to be deleted · gone for good in …" did not appear within 15 s (33.9 s); passed on the in-job retry (13.6 s); the tests ran 2-3x slower than in pipeline 5919. First sighting.

## web/tests/rig/relay-in-settings-1509.spec.js:344 "leaving the tab and coming back › a rotate in flight stays held, and its answer shows once it lands" — rig-webkit-desktop

- 2026-12-02 · dev fa23c92c9 (v0.3.10) · nightly pipeline 6221 / rig_webkit 1/4 (job 75168, retried, green) · flaky: "the second press fired the write" — the request log was empty, without `PUT /api/settings/mail-relay`; passed on the in-job retry; the tests ran 2-3x slower than in pipeline 5919. The same test flaked under rig-webkit-phone, fixed by the paused clock. First sighting under this heading.

## web/tests/rig/renew-card-1881.spec.js:145 "a lapsed hold turns the card into its lapsed state, with the way back to sign in" — rig-webkit-desktop

- 2026-12-02 · dev fa23c92c9 (v0.3.10) · nightly pipeline 6221 / rig_webkit 1/4 (job 75168, retried, green) · flaky: `locator.click` on `#idbtn` timed out at 15 s in `reachTheRenewCard` (:53); passed on the in-job retry; the tests ran 2-3x slower than in pipeline 5919. First sighting.

## web/tests/rig/local-sign-in.spec.js:89 "no sign-in card sits over the climb, or the drawer it lands on" — rig-webkit-phone

- 2026-12-02 · dev fa23c92c9 (v0.3.10) · nightly pipeline 6221 / rig_webkit 3/4 (job 75170, retried, green) · flaky: failed its first attempt on a 45 s predicate timeout (received false, expected true; 1.0 m) and passed on the in-job retry; the tests ran 2-3x slower than in pipeline 5919. The same test flaked under rig-webkit-desktop (see that heading). First sighting under this heading.

## web/tests/fidelity/household-owner-badge.spec.js:23 "the owner's name and OWNER badge do not overlap at desktop 1280" — fidelity

- 2026-12-02 · dev fa23c92c9 (v0.3.10) · nightly pipeline 6221 / screens_chromium (job 75174, retried, green) · failed at :62 in 2.3 s: "the owner's member row, name and badge were not found" (the measured rects were null), so not an overlap; the only failure in a 10.4-minute run of 141 passed; the tests ran 2-3x slower than in pipeline 5919. First sighting.

## scripts/web-deploy.test.mjs "scripts/web-deploy.sh serializes concurrent runs (#1151 D1-S3) > never lets a second run start its own deploy before the first one's cleanup finishes" (:199)

- 2026-11-26 · !1487 fix/1933-fast-shards 1415c6f7 (CI shard layout; web-deploy.sh unchanged) · pipeline 5531 / fast 1/2 retry (job 66729) · "expected '' to contain 'another web-deploy is already running…'": both runs exited 0, but the second never reported waiting, so it started after the first had finished; an 865 s shard on a loaded runner. Retried as job 66782. First sighting.

## scripts/install.readiness.test.mjs "install.sh: a service that is not running at the deadline rolls a fresh install back (#1456 decision) > when the application container is missing: rolls back ..." (:201)

- 2026-11-26 · !1487 fix/1933-fast-shards 1415c6f7 (CI shard layout; install.sh unchanged) · pipeline 5531 / fast 2/2 (job 66647) · "expected [ 'orbit_orbit-db-data' ] to deeply equal []": a volume was still listed after the rollback; a 900 s shard on a loaded runner. Retried as job 66783. First sighting.

## `fast` shards: many timeouts at once on an overloaded runner (host)

- 2026-11-26 · !1498 test/1964-step1-release 1b1c9ea6 (rig config and a dev merge; no installer or document code) · pipeline 5549 / fast 1/2 (job 66944, 1292 s) and fast 2/2 (job 66945, 1636 s, against about 900 s normally) · about a dozen unrelated failures, nearly all "killed after its 30000ms deadline ... a hang or a slow runner", "Test timed out in 45000ms" or ECONNREFUSED to a test server, across install, repair and document-preview tests. !1499's pipeline 5547 ran its own fast shards at the same time. Retried as jobs 67058 and 67059. First sighting.

## Test flake, fixed by #1973: tour-pocket-webkit.spec.js "the pocket film in WebKit (#1174) › plays end to end at 430x932 under normal motion", the reader's tap on /create — pocket-webkit

- 2026-11-26 · 1733f7b87 (fix/1960-ring-in-moving-sheet) · local run in the Playwright image, `--repeat-each=3`, host load about 6-7, no pipeline · the tap was never made (:856 `tapped` false, :857 chip read null): no sample landed while the film was on /create in chapter add, 716 samples against 810 and 815 in the two passing runs. No mark or pill fault. First sighting of this symptom.

## tour-pocket-webkit.spec.js:685 "the pocket film in WebKit (#1174) › plays end to end at 430x932 under normal motion" — pocket-webkit

- 2026-11-19 · bed6d036 (batch-b) · local run in the Playwright image, no pipeline · `locator.tap` on `#pocket-entry .pc-chip[data-imp="low"]` (line 818) retried "element was detached from the DOM" until the 600 s test timeout. 27 others passed. Rerun of the same case on unchanged code: passed (3.4m). First sighting.
- 2026-11-25 · dev cd403cae · nightly 5441 / `film_webkit` 1/2 (job 65559) · pocket-webkit 430x932, failed at :854 with faults `{"pill faint (dim top) · /home · ch7": 1}`; no trace kept and the key holds no figures. #1960 (pill faint, diagnostics): diagnostics added; no fix yet. First sighting of this symptom.

## upgrade_cell: [latest-3, all-keys] "Could not download the release manifest for channel v0.3.7" (image-registry)

- 2026-11-19 · !1409 a44b60f8 · pipeline 4800 / upgrade_cell: [latest-3, all-keys] (job 57816) · the old installer's identity phase failed `reason=image-registry`, then "Could not download the release manifest for channel v0.3.7", step=install assertion=install-exited-0. The retry, job 57965, passed on the same commit. First sighting.

## scripts/install-undo-copy-1848.test.mjs "#1874 O-R2 install.sh prune: Ctrl-C at the undo-copy prompt > restores echo on the terminal"

- 2026-11-20 · !1433 602b02c06 · pipeline 4890 / fast (job 58758) · timed out with only the fake banner printed. Passed in pipeline 4902 on the same test code. First sighting.

## scripts/ci/batch-intake-ci.test.mjs "every other pipeline is as it is without the batch-intake rule (#1720) > scheduleInstallBootstrap: same pipeline, same jobs, same verdicts"

- 2026-11-20 · !1433 602b02c06 · pipeline 4890 / fast (job 58758) · `Test timed out in 5000ms` on a loaded runner. Passed in pipeline 4902 on the same test code. First sighting.

## scripts/installer-ui.test.mjs "installer text prompts with double-width characters (#1885) > shows exactly the stored value after home then typing before a ⌚ character on a repainting terminal"

- 2026-12-08 · !1569 0f4800134 · pipeline 6874 / fast 1/4 (job 81861) · stdout ended `VALUE=Ya`, not `VALUE=Y⌚a`, with four shards side by side on one runner host; the change (fast shard count) touches none of it. The group passed locally, 28 of 28. First sighting.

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

## tests/unit/v19-tour-chapter-done.test.mjs "the chapter played for real > played on from chapter 8, closes the drawer chapter 8 opened and leaves home exactly as it found it"

- 2026-11-20 · !1441 68d651e2f · pipeline 4980 / fast (job 59718) · took 5652 ms against the 5 s limit; locally 1.5 to 1.8 s, 3 of 3 passed. Passed in the retry (job 59854). First sighting.
- 2026-11-27 · #1619 branch 36d0c4208 · local unit run (not CI) · timed out at 5 s on a loaded host (load average about 20); the change touches no tour code. Passed on rerun. Second sighting.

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

## scripts/repair-retire-privdrop-1848.test.mjs "#1848 FIX-S1 addendum 2, item 3: the group is U's own, not the folder's > with the folder in U's own group, the calls are the same shape (U's gid, --init-groups, no --clear-groups)"

- 2026-11-21 · !1454 51b164933 · pipeline 5109 / fast (job 61066) · the repair diagnosed the retirable SMTP lines but executed nothing (`execution result=empty done=0`), so the expected `execute action=retire-smtp-lines ... result=done` line was missing, in a 1557 s full run on a loaded runner (8.4 s for the test). Passed 3 of 3 locally on unchanged code straight after. First sighting.
- 2026-11-26 · !1503 388d0010 · pipeline 5580 / fast (job 67489) · hit the 30 s test limit on a loaded runner: the file took 711 s against 241 s in a passing batch-b run (job 67155); the change touches only the timeout shim's run-then-stop path, which this file does not use. The file passed locally on the same commit (205 s). Second sighting.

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

- 2026-11-21 · !1457 batch-b 1eb93654 · pipeline 5167 / integration 1/4 (job 61922) · `expected 422 to be 200` on a loaded runner, alongside fast's poppler clock miss (pipeline 5167, job 61981; its heading was dropped once #1972 fixed its cause); the change touches none of it. First sighting.

## tests/integration/reviewed-intake-route-retry.test.ts (whole file: Postgres connection ended)

- 2026-11-21 · !1457 batch-b 1eb93654 · pipeline 5167 / integration 2/4 (job 61923) · `write CONNECTION_ENDED postgres:5432` in `delete from "instance_authority"`, then 15 s timeouts and further CONNECTION_ENDED errors in the same file; the change touches none of it. First sighting.

## scripts/repair-retire-smtp-1817.test.mjs "7: a retirement interrupted at step=backed-up is refused while a journal exists, record and secret stay, and a later clean run finishes"

- 2026-11-22 · !1457 batch-b 3d2a694c · pipeline for !1457 / fast (job 62291) · failed after 53 s on a loaded runner; the change touches none of it. First sighting.
- 2026-12-01 · !1535 fix/2040-openssl-exception 00d107d3 (JSON and Dockerfile only; touches neither the test nor the scripts) · pipeline 6188 / fast 2/2 (job 74849, retried as job 74901, passed) · "Test timed out in 45000ms." at :1293. Second sighting.

## scripts/repair-retire-privdrop-1848.test.mjs "owned by the folder's owner (the shim lies about nothing): not refused"

- 2026-11-22 · !1457 batch-b 3d2a694c · pipeline for !1457 / fast (job 62291) · failed after 33 s on a loaded runner; the change touches none of it. First sighting.

## scripts/install.bootstrap.test.mjs "prepares the processing profile's service and fails its bounded wait with a stable reason"

- 2026-11-23 · !1463 18e9f0ca · pipeline 5266 / fast (job 63120) · failed after 60 s on a loaded runner, with five other long shell-driven tests in the same run; the change touches none of it. Both profile tests pass locally on the same commit in about 5 s each. First sighting.

## scripts/install.bootstrap.test.mjs "prepares the ai profile's service and fails its bounded wait with a stable reason"

- 2026-11-23 · !1463 18e9f0ca · pipeline 5266 / fast (job 63120) · failed after 31 s on a loaded runner, with five other long shell-driven tests in the same run; the change touches none of it. First sighting.

## scripts/install.bootstrap.test.mjs "keeps ClamAV by default: pulled and awaited, no overlay, scanning required"

- 2026-12-13 · !1600 e254254ff · pipeline 7389 / fast 2/5 (job 87841) · install.sh exited 1 (`expected 1 to be +0`) after 42 s in a 611 s run on a loaded runner; the change touches only scripts/test-repair-journeys.sh. The file passed locally on the same commit. First sighting.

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

## scripts/pty-deadline.test.mjs "pty deadline reporting > carries the output captured before the kill, so the stall can be located" (500 ms kill deadline)

- 2026-11-28 · fix/2001-menu-room 28958a5ba · local full gate (not CI) · `script` plus bash had printed nothing before the 500 ms kill, so the expected /reached-the-profile-menu/ text was missing; neither the file nor scripts/pty-deadline.mjs has changed since 2026-11-21. It passed alone three times on the same commit. First sighting.
- 2026-12-28 · !1677 fd06ff1bb · pipeline 8884 / test:node:scripts (job 107290, retried as job 107339, passed) · the expected /reached-the-profile-menu/ text was missing from the kill message again. Second sighting.

## tests/unit/document-preview-page-route.test.mjs "preview routes: ?page=N and X-Orbit-Page-Count (#1300) > draws page one when no page is asked for, and carries the page count"

- 2026-11-26 · !1497 a0971112 · pipeline 5496 / fast (job 66225) · `Test timed out in 15000ms` (16.9 s) on a loaded runner; the change (a base image re-pin) touches none of it. First sighting.
- 2026-11-27 · #1619 branch 36d0c4208 · local unit run (not CI) · timed out at 5 s on a loaded host (load average about 20); the change touches no preview code. Passed on rerun. Second sighting.

## tests/unit/mail-admin-paused-and-copy.test.mjs "#1654: the address while the administrator has paused ingest > desk: shows the address, copyable, with the paused line" (5 s test limit)

- 2026-11-27 · #1957 branch f489d5da7 · local unit run of 60 files (not CI) · timed out at 5 s at line 262 on a loaded host (load average about 20); the change touches no mail code. The file passed on its own on the same commit. First sighting.

## scripts/install-undo-copy-1848.test.mjs "FR-S1b (#1848) ... the overlay copy's temporary file: the folder is offered, and removed on an exact ..." (full name not kept)

- 2026-11-28 · feat/1988-resume before 46270914f, with uncommitted round 2 edits · local full gate (not CI), during the v0.3.10 nightly · failed; the error line was not kept. The file passed in the 16-file run on 8ae868106. First sighting.

## scripts/install.update-rollback-1987.test.mjs, one test under "a complete rollback (#1987)" (name not kept)

- 2026-11-28 · feat/1988-resume before 46270914f, with uncommitted round 2 edits · local full gate (not CI), during the v0.3.10 nightly · failed; which test, and its error line, were not kept. The file passed in the 16-file run on 8ae868106. First sighting.

## scripts/install.update-rollback-1987.test.mjs "install.sh --update: a complete rollback (#1987) > after the rollback's start, removes orbit-clamav when the put-back .env-orbit has DOCUMENT_SCAN_MODE=disabled" (runInstall's 30 s deadline)

- 2026-11-28 · test/1988-r4 9382d54f3 · local single-file run (not CI), during the v0.3.10 nightly · `Error: runInstall: the child was killed after its 30000ms deadline without exiting, so there is no exit code to assert. This is a hang or a slow runner, not a wrong exit status.` (scripts/process-budget.mjs:117). It passed alone in 16.45 s on the same commit. Possibly the same test as the unnamed "a complete rollback (#1987)" sighting above.

## scripts/install.update-rollback-1987.test.mjs "install.sh --update: where a rollback stops, and its one command (#1987 decisions 5 to 7) > data, never ran: restore.sh refuses before it changes anything: data=unchanged, its last stderr line, the repair line (#1988 ruling S)" (runInstall's 30 s deadline)

- 2026-11-28 · test/1988-r4 9382d54f3 · local single-file run (not CI), during the v0.3.10 nightly · the same deadline error. Run alone at load 1.0 on the same commit it finished in 13.4 s, failing only on its new ruling S assertion (expected before the S build). First sighting.

## scripts/repair-root-left-1897.test.mjs "repair blocked opening the FIFO" (line 247)

- 2026-11-25 · 6bb43c996 (feat/1387-start-maintenance; repair.sh only gained one path in an array) · pipeline 5449 / fast 65681 · `result.hung` was true; the file passed 17/17 three times locally on the same commit and once on batch-a

## scripts/install.interrupts-journal.test.mjs "B26: the rollback never reads, runs, moves or deletes anything in an earlier run's folder; its own folder is a sibling"

- 2026-11-26 · !1499 a294def9 · pipeline 5504 / fast (job 66354) · failed after 8.5 s on a loaded runner (no stamp/moved/docker-compose.yml, line 606), the only failure of 16,674; the change touches none of it. Passed 3 of 3 locally on the same commit. First sighting.

## scripts/install.rollback.test.mjs "install.sh: an interrupt rolls a fresh install back (#1456) > on SIGHUP: exits non-zero, restores the folder, removes the attempt's volumes by exact name, and a retry installs"

- 2026-11-26 · !1487 039cb685 · pipeline 5489 / fast 1/2 (job 66191) · `expected 1 to be +0` after 39 s on a loaded runner, one of four load failures in the job; the change touches none of it. Passed on retry (job 66217). First sighting.

## scripts/repair-retire-privdrop-1848.test.mjs "#1848 FIX-S1 addendum 4: the owner's identity, quiet successes, and clean error text > a child that succeeds but writes to stderr: the run still succeeds and the text is not printed"

- 2026-11-26 · !1487 039cb685 · pipeline 5489 / fast 1/2 (job 66191) · `runRepair: child killed after its 30000ms deadline` on a loaded runner; the change touches none of it. Passed on retry (job 66217). First sighting.
- 2026-12-06 · !1565 7f66fbd19 · pipeline 6578 / fast 1/2 (job 79173) · the child was killed at its 30 s deadline. Second sighting.

## tests/integration/mail-relay-sender-addresses-1650.test.ts "removal: DELETE /api/settings/mail-relay/senders/:id > answers 404 sender_address_unknown for an unknown id and for another member's row, and removes nothing" (integration)

- 2026-11-26 · !1487 039cb685 · pipeline 5489 / integration 1/4 (job 66203) · `Hook timed out in 15000ms` (22 s) on a loaded runner, the only failure of 651; the change touches none of it. First sighting.

## tests/integration/maintenance.test.ts "window lifecycle, versioned mutations and audit (#522, #585)": two lifecycle tests time out, then "rejects a stale or replayed version ..." fails as a knock-on (integration)

- 2026-11-26 · !1487 039cb685 · pipeline 5489 / integration 3/4 (job 66205) · "schedules, opens, updates and resolves a window ..." and "schedules a window, opens it on the tick ..." `Test timed out in 15000ms` (15.9 s, 16.8 s) on a loaded runner; "rejects a stale or replayed version with no state change and no audit row" then threw `Maintenance state changed since it was read`, the timed-out tests' window left behind. The change touches none of it. First sighting.

## tests/integration/document-lifecycle.test.ts "authenticated encrypted document lifecycle > uploads, downloads, soft-deletes, restores, and irreversibly purges ciphertext" and "... > still lists a deleted document as pending deletion, so Restore stays reachable (G-B4-2, #1671)" (integration)

- 2026-11-26 · !1487 039cb685 · pipeline 5489 / integration 4/4 (job 66206) · both `Test timed out in 15000ms` on a loaded runner; the change touches none of it. First sighting.

## scripts/install-retire-lock-1855.test.mjs "install.sh --plain --update: the SMTP retirement takes the backup/restore lock (#1855) > flock exiting 1 with an error on stderr is untestable, not held: the could-not-be-tested line names the lock file and flock's words"

- 2026-11-26 · !1497 a0971112 · pipeline 5496 / fast (job 66225) · `expected 1 to be +0` after 9.3 s in a 1656 s run on a loaded runner, one of four load failures in the job; the change (a base image re-pin) touches none of it. First sighting.

## Fast job hits the 30-minute job limit on a loaded runner, no test failing (host) (agent-infra#170)

- 2026-11-26 · !1497 a0971112 · pipeline 5497 / fast (job 66247) · `job_execution_timeout` at 1807 s, no summary: 17,231 of 17,235 started tests done, none failed. Passed on retry (job 66391, 1333 s). First sighting.
- 2026-12-06 · !1564 · fast 2/2 (job 78982) · hit the 30-minute job limit. Retried as job 79086. Evidence for the 24a condition on #2039 (limits reassessed if tests keep failing under them). Second sighting.
- 2026-12-13 · !1600 79b664f3d and 786dd8e18 · pipeline 7405 / fast 3/5 (job 88083) · `execution took longer than 30m0s`, with shell-driven installer and repair tests timing out along the way (repair-held-1915, install.update-signals-1987, install.update-finish-rollback-1988); the other shards took 910-1333 s. Retried as job 88235. Third sighting: the host cause is agent-infra#170 (admit only as many jobs as there are cores, with a CPU quota per job), now linked from the heading.
- 2026-12-13 · !1600 786dd8e18 · pipeline 7405 / fast 4/5 (job 88084) · `job_execution_timeout` at 1824 s, with six installer-update tests failing along the way (install.update-prune-undo-copies, install.update-resume-consent-2034 and others). Retried as job 88381. Fourth sighting.

## upgrade_cell: jobs hit the 8-minute job limit on a loaded runner, no step failing (host) (agent-infra#170)

- 2026-11-26 · !1499 168be281 · pipeline 5547 / upgrade_cell: [latest-1, mail] (job 66903) and [latest-1, secrets-file] (job 66904) · `execution took longer than 8m0s` at 496 s and 483 s, while the pipeline's other 13 cells took 220-464 s; the change is the installer's key reader, and the cells run the installer with --plain, which reads no keys. Both passed on retry (jobs 67084, 67085, 250 s and 234 s). First sighting.
- 2026-12-26 · !1667 217e9cd02 · pipeline 8633 / upgrade_cell: latest-1 secrets-file and all-keys, latest-2 plain and mail (jobs 103419, 103421, 103422, 103423) · `execution took longer than 8m0s`, no step failing, the runner at load 40 to 80 on 32 cores. Retried at load 25 to 35: 413, 258, 383 s and mail still running when this was written.
- 2026-12-27 · !1669 0003eedc5 · pipeline 8672 / upgrade_cell: latest-1 oidc and all-keys, latest-2 plain, mail and secrets-file, and upgrade_cell_rollback latest-1 (jobs 103991 to 103995, 104003) · `execution took longer than 8m0s`, no step failing, the runner overloaded; all six passed on retry (jobs 104686 to 104691). Third sighting.

## scripts/install.readiness.test.mjs "install.sh: a service still running at the deadline is left in place (#1456 decision) > the database running with its probe still failing: no rollback, `repair`, left running, and an Update is accepted"

- 2026-11-23 · !1333 bf57751bf · pipeline 5229 / fast (job 62669) · `expected 1 to be +0` at line 247 (the Update's exit status) on a loaded host; the change is a @sveltejs/kit bump only. First sighting.

## scripts/repair-lock-rw-1890.test.mjs "#1890 L3: nothing is written to the lock > start-services: after the probe, the acquire and the release the lock's bytes, size, mode, mtime and owner are unchanged"

- 2026-11-26 · !1504 e4d396ae · pipeline 5563 / fast 1/2 (job 67212) · took the docker-unavailable manual-step path at 9.3 s under host load of about 10, in a 1047 s run; the change is policy and docs only. Passed on retry (job 67273). First sighting.

## scripts/ci/carry-previous-release.test.mjs "sign_evidence still running: a bounded wait on an in-flight dependency (#1607 note 48548, item 3) > a sign_evidence that stays running past the poll cap fails, saying it is still running and to run this job again" and "... > a sign_evidence that stays scheduled past the poll cap fails, saying it is still running and to run this job again"

- 2026-11-26 · !1504 e4d396ae · pipeline 5563 / fast 2/2 (job 67213) · both: the child was killed at its 30000 ms deadline (31.9 s, 30.1 s) in a 1210 s run on a slow runner; the change is policy and docs only. Passed on retry (job 67274). First sighting.

## web/tests/rig/v19-create.spec.js "on the desk › the quick add's box takes a document by click or by drop, and opens the full form with it" (reported at :360; #1963)

- 2026-11-25 · dev cd403cae9 · nightly pipeline 5441 / rig_chromium 1/2 and rig_webkit 1/4 · `body[data-home-ready]` not attached within the 5 s default at :363, on a loaded runner (Chromium 1/2 hit its job limit; other WebKit tests took 32-35 s). Passed in 5335. First sighting.
- 2026-11-26 · dev 5730e30b · nightly pipeline 5485 / rig_webkit 1/4 (job 66157) · :360 and :276 hit the 30 s test limit waiting for `#nstar`, with home drawn; 6 other tests in the same job timed out under load. Passed 6 of 6 locally on rig-desktop and rig-webkit-desktop (CI image). Second sighting.

## scripts/install.update-retire-smtp.test.mjs "install.sh --plain --update: retire the SMTP lines (#1817) > source=ui imported-from-environment=false > leaves the rest of .env-orbit and the secrets folder alone, keeps mode 600, and keeps commented lines"

- 2026-11-27 · !1513 15e729057 · pipeline 5687 / fast 2/2 (job 69248) · `expected 1 to be +0` at line 153 (the update's exit status), in a 1112.32 s run; the test prints nothing of the child's stderr, so the cause is not shown. The change is an allow-list file and touches none of it. Passed in the retry (job 69294). First sighting.

## scripts/install.update-retire-smtp.test.mjs "install.sh --plain --update: the SMTP undo copy (#1834 slice 1) > the kept copy has mode 600 in a folder with mode 700"

- 2026-11-26 · !1502 c78e0ac0 · pipeline 5554 / fast (job 67054) · failed in a 1600 s run with three other timing-sensitive tests; the change (#1596, knip and jscpd scans) touches none of it. Retried as job 67155, passed. First sighting.

## scripts/repair-owner-writes-1875.test.mjs "#1875 W1: update-config renames the staged password as the owner, under the #1858 limits > an owner rename that floods its output is capped: bounded, the staged file stays, the line is printed, no lock held"

- 2026-11-26 · !1502 c78e0ac0 · pipeline 5554 / fast (job 67054) · failed in a 1600 s run with three other timing-sensitive tests; the change (#1596, knip and jscpd scans) touches none of it. Retried as job 67155, passed. First sighting.

## tests/dkim-dns/server.test.mjs "answers NXDOMAIN for example.test" (:112)

- 2026-11-26 · !1503 40dc2c23 · pipeline 5576 / fast (job 67409) · `ETIMEOUT` instead of `ENOTFOUND`: the test's resolver gives the local stand-in DNS server 500 ms and one try, and the answer came too late; the change (flake fixes, a parser bump) touches neither the server nor the test. Passed three times in a row locally on the same commit. First sighting.

## tests/dkim-dns/server.test.mjs "answers the configured name with the whole record, split into strings of at most 255 bytes" (:92)

- 2026-12-09 · !1569 930271210 · pipeline 6918 / fast 1/4 (job 82295) · `queryTxt ETIMEOUT` on the first query: the same 500 ms, one-try resolver as the :112 heading above, on a runner where every job ran slower than in pipeline 6899 (fast_checks 452 s against 363 s); the only change since 6899, a merge of batch-a's postgres re-pin, touches neither the server nor the test, and shard 1/4 passed in 6899. First sighting.

## scripts/repair-retire-privdrop-1848.test.mjs "#1848 FIX-S1 addendum 2, item 2: the setpriv child inherits nothing from root's process > every child runs in a new session, not the one repair (and its terminal) belongs to"

- 2026-11-26 · !1503 388d0010 · pipeline 5580 / fast (job 67489) · hit the 30 s test limit on a loaded runner: the file took 711 s against 241 s in a passing batch-b run (job 67155); the change touches only the timeout shim's run-then-stop path, which this file does not use. The file passed locally on the same commit (205 s). First sighting.

## scripts/repair-retire-privdrop-1848.test.mjs "#1848 FIX-S1 addendum 2, item 2: the setpriv child inherits nothing from root's process > not root: nothing is wrapped, so the run's children are not recorded under setpriv"

- 2026-11-26 · !1503 388d0010 · pipeline 5580 / fast (job 67489) · hit the 30 s test limit on a loaded runner: the file took 711 s against 241 s in a passing batch-b run (job 67155); the change touches only the timeout shim's run-then-stop path, which this file does not use. The file passed locally on the same commit (205 s). First sighting.

## scripts/repair-retire-privdrop-1848.test.mjs "#1848 FIX-S1 addendum 2, item 3: the group is U's own, not the folder's > with the folder in a group that is not U's primary group, every setpriv call uses U's primary gid and --init-groups"

- 2026-11-26 · !1503 388d0010 · pipeline 5580 / fast (job 67489) · hit the 30 s test limit on a loaded runner: the file took 711 s against 241 s in a passing batch-b run (job 67155); the change touches only the timeout shim's run-then-stop path, which this file does not use. The file passed locally on the same commit (205 s). First sighting.

## scripts/repair.test.mjs "scripts/repair.sh --plan > plans staging-evidence-present as restore-transaction (reversible, backup required)"

- 2026-11-26 · !1503 388d0010 · pipeline 5580 / fast (job 67489) · failed after 8.7 s (800 ms in job 67155) on the same loaded runner as the #1848 timeouts above; the change does not touch repair.sh --plan. First sighting.

## scripts/repair-retire-privdrop-1848.test.mjs "#1848 FIX-S1 acceptance 2: the results are as before > rewrite, secret and overlay gone; no SMTP lines; modes 600; nothing owned by anyone else; no leftovers"

- 2026-11-26 · !1507 batch-a 854aab78 · pipeline for !1507 / fast 1/2 (job 67704) · `runRepair: the child was killed after its 30000ms deadline` on a loaded runner (load about 12), after the repair had printed `execution result=complete done=1 failed=0`; the change (batch-a's dev catch-up) touches neither. Passed twice locally on the same commit. First sighting.

## src/cli/orbit.mail-sending-status.test.ts (whole file: a hook, 10 s limit)

- 2026-11-26 · !1507 batch-a 854aab78 · pipeline for !1507 / fast 2/2 (job 67705) · `Hook timed out in 10000ms` on a loaded runner (load about 12), the only failure of 8,874; the change touches none of it. Passed twice locally on the same commit. First sighting.

## scripts/install.model-and-restarts.test.mjs "install.sh: the confirmed model download (#1456 decision, #1474) > when the download succeeds: it runs through the orbit-ollama-model-pull service"

- 2026-11-26 · !1507 batch-a 854aab78 · pipeline for !1507 / fast 2/2 (job 67813, a retry) · `expected 1 to be +0` on a loaded runner, the only failure of 8,874, a different test from the first run's; the change touches none of it. First sighting.

## scripts/repair-held-1915.test.mjs "#1915 O-S2: discard_staging_root counts a timed-out rename that landed as done > the owner's rename lands and then stalls past the limit: the step is done, the staging name is gone"

- 2026-11-26 · !1507 batch-a 854aab78 · pipeline for !1507 / fast 2/2 (job 67826, a second retry) · `the owner's rename never ran: expected false to be true` on a loaded runner, one of 2 failures of 8,874; the change touches neither. Same cause as #1954, whose fix (beaebda39) is on batch-b and not yet on batch-a. First sighting.

## src/server/boot.test.ts "scanner readiness diagnostics > reports a failed first ping as starting and temporarily blocks uploads"

- 2026-11-27 · !1508 7dca4ebe0 (test-only) · pipeline for !1508 / fast 1/2 (job 68028, a retry) · `expected "vi.fn()" to be called 2 times, but got 14 times` in a 1213 s shard on a loaded runner; the change touches neither. First sighting.

## scripts/repair-retire-privdrop-1848.test.mjs "#1848 FIX-S1 addendum 3, item 1: a failure as the owner says why > a stderr larger than 4 KiB comes out cut to 4 KiB or less (and some of it is shown)"

- 2026-11-27 · !1508 7dca4ebe0 (test-only) · pipeline for !1508 / fast 1/2 (job 68028, a retry) · failed in a 1213 s shard on a loaded runner, beside four other timing failures; the change touches neither. First sighting.

## scripts/install.readiness.test.mjs "install.sh: printed recovery commands are safe to paste (#1456) > B24: with a space in the folder name, the single command a failed `down` prints parses, creates no stray file run from elsewhere"

- 2026-11-27 · !1508 7dca4ebe0 (test-only) · pipeline for !1508 / fast 2/2 (job 68029, a retry) · the printed command lacked ` && docker volume rm -- `, in a 1202 s shard on a loaded runner; the change touches neither. First sighting.
- 2026-12-01 · !1535 fix/2040-openssl-exception 00d107d3 (JSON and Dockerfile only; touches neither the test nor the scripts) · pipeline 6188 / fast 2/2 (job 74849, retried as job 74901, passed) · "expected 'cd /tmp/orbit-vitest-eHYvux/orbit-ins…' to contain ' && docker volume rm -- '" at :62. First sighting.

## scripts/installer-ui.test.mjs "installer semantic UI > survives a signal storm across live menu redraws without a parse error (#625)"

- 2026-11-27 · !1510 fix/1982-image-pins 68afc7808 (image pins and policy only) · pipeline for !1510 / fast 1/2 (job 68405) · the output lacked `STATUS=130 RESTORED=yes`: the menu was still redrawing when the test's read ended, on a loaded runner; the change touches no installer code. First sighting.

## scripts/install.rollback.test.mjs "install.sh: an interrupt rolls a fresh install back (#1456) > on SIGINT: exits non-zero, restores the folder, removes the attempt's volumes by exact name, and a retry installs"

- 2026-11-27 · !1507 batch-a b087410e4 · pipeline 5664 / fast 1/2 (job 68774) · `expected [ 'orbit_orbit-db-data', …(1) ] to deeply equal [ 'orbit_orbit-clamav-data', …(2) ]`: two volume names were removed where three were expected, after 22.8 s in a 1016 s shard on a loaded runner. Load is the likely cause, not proven: a second failure on retry is treated as a real fault and gets an issue. First sighting.

## scripts/release-readiness-limits-1866.test.mjs "every wait is bounded (R6) > times out when fetch ignores the signal and never settles"

- 2026-11-27 · !1507 batch-a b087410e4 · pipeline 5664 / fast 2/2 (job 68775) · `Test timed out in 5000ms`, in a 1268 s shard on a loaded runner. First sighting.

## web/tests/rig/settings-sign-out.spec.js:107 "settings: sign out of every device plays the goodbye and leaves through the provider" — rig-webkit-phone

- 2026-11-28 · dev 69668406 (the !1516 merge; no product code) · nightly pipeline 5714 / rig_webkit 3/4 (job 69746) · failed both attempts: "#1439: the dusk never arrived" (`#dusk` still absent after the 30 s predicate, :139); host load about 10-35. The job's other failed test is `v19-administration-gate.spec.js:45` (see its heading). Ten more tests failed a first attempt and passed on Playwright's in-job retry: `household-acts-1354.spec.js` :209, :217, :250, :274, :333 and :343, `local-sign-in.spec.js:120` (it has its own heading), `relay-in-settings-1509.spec.js:344`, `v19-administration-gate.spec.js` :30 and :39. The retried job 69881 passed. First sighting.
- 2026-11-28 · dev eecb2052e · nightly pipeline 5783 / rig_webkit 3/4 (job 70562, rig-webkit-phone) · flaky: "#1439: the dusk never arrived"; passed on the in-job retry. Second sighting.

## web/tests/rig/v19-administration-gate.spec.js:45 "the instance administrator is offered Administration and the page renders" — rig-webkit-phone

- 2026-11-28 · dev 69668406 (the !1516 merge; no product code) · nightly pipeline 5714 / rig_webkit 3/4 (job 69746) · failed both attempts: `link.click()` at :52 timed out after 15 s; host load about 10-35, in the job that also failed `settings-sign-out.spec.js:107` (see its heading). The retried job 69881 passed. First sighting.

## web/tests/rig/v19-invitations.spec.js:34 "an invited reader's arrival never draws the chooser: the sky moves to the household instead (#871)" — rig-webkit-desktop

- 2026-11-28 · dev 69668406 (the !1516 merge; no product code) · nightly pipeline 5714 / rig_webkit 2/4 (job 69745) · failed both attempts: the `expect.poll` for the `showwarp` body class at :48 hit its 20 s timeout; host load about 10-35. The retried job 69882 passed. First sighting.
- 2026-11-28 · dev 69afd2fcb · nightly pipeline 5817 / rig_webkit 2/4 (job 70983, rig-webkit-desktop, retried as job 71163) · failed both attempts (25.5 s, 25.6 s); no error text: the job hit its 20-minute limit before the report. Second sighting.

## web/tests/rig/local-sign-in.spec.js:89 "no sign-in card sits over the climb, or the drawer it lands on" — rig-webkit-desktop

- 2026-11-28 · dev 69668406 (the !1516 merge; no product code) · nightly pipeline 5714 / rig_webkit 1/4 (job 69744) · failed both attempts: `locator.click` on `#idbtn` at :104 timed out after 15 s; host load about 10-35. The same job failed `local-sign-in.spec.js:160` (see its heading) and flaked `:120` (see its heading). The retried job 69883 passed. First sighting.
- 2026-11-28 · dev eecb2052e · nightly pipeline 5783 / rig_webkit 1/4 (job 70560, retried as job 70649, green) · flaky: failed its first attempt on a 45 s predicate timeout and passed on the in-job retry. Second sighting.

## web/tests/rig/v19-axe-sweep.spec.js:209 "the signed-in v19 sweep › /home with an item's drawer open, its preview up, then its chooser up, has no automated WCAG A/AA violations" — rig-firefox

- 2026-11-28 · dev 69668406 (the !1516 merge; no product code) · nightly pipeline 5714 / rig_firefox 1/2 (job 69742) · failed both attempts at the 60 s test timeout (`frame.evaluate` and `page.evaluate` inside axe's `analyze`, :231 and :224); the job then hit its 15-minute limit and was terminated. `household-acts-1354.spec.js:261` also failed a first attempt and passed on in-job retry. Host load about 10-35. The retried job 69884 passed. First sighting.

## scripts/repair-lock-create-1899.test.mjs "#1899: probe_backup_restore_lock's guard leaves a swapped-in file alone > not root: a non-empty file swapped in at the open: no chmod, no chown, start-service"

- 2026-11-28 · !1518 4da8d1e1 (a Dockerfile base-image pin and a review note; no tested code) · pipeline 5735 / fast 1/2 (job 70036, retried as job 70168, result pending) · `expected true to be false`; host load about 6. First sighting.

## scripts/repair-retire-privdrop-1848.test.mjs "#1848 FIX-S1 addendum a: the restore lock's folder and file are made as the folder's owner > with the folder and lock already present, root only opens the…"

- 2026-11-28 · !1518 4da8d1e1 (a Dockerfile base-image pin and a review note; no tested code) · pipeline 5735 / fast 1/2 (job 70036, retried as job 70168, result pending) · `runRepair` child killed after its 30000ms deadline; host load about 6. First sighting.

## src/lib/recovery-bundle.determinism.test.ts "determinism > contrast: the ORBKEK envelope is deliberately non-deterministic (fresh salt/IV every call, recovery-crypto.mjs #3)"

- 2026-11-28 · !1519 a228319a (batch-a into dev; same tree as !1518) · pipeline 5754 / job 70212, retried as job 70325 · `Test timed out in 30000ms`; host load about 5 to 8. First sighting.
- 2026-12-28 · !1675 a9f7a0f7 (base image pin only) · pipeline 8823 / test:node:lib-cli (job 106139, retried as job 107018) · `Test timed out in 30000ms`. Second sighting.

## scripts/process-budget.test.mjs "process budgets > carries the output captured before the kill"

- 2026-11-28 · !1519 a228319a (batch-a into dev; same tree as !1518) · pipeline 5754 / fast 2/2 second run (job 70325, retried as job 70402) · expected a throw matching /reached-configure/ but got the deadline kill message (`runCli: the child was killed after it…`); a 969 s shard, host load about 5 to 7. First sighting.

## web/tests/rig/settings-sign-out.spec.js:107 "settings: this device's row plays the goodbye and leaves through the provider" — rig-webkit-phone

- 2026-11-28 · dev eecb2052e · nightly pipeline 5783 / rig_webkit 3/4 (job 70736, the second retry; green) · flaky: "#1439: the dusk never arrived"; passed on the in-job retry. First sighting. Same spec line as the "every device" test above.

## web/tests/rig/settings-sign-out.spec.js:111 "settings: this device's row plays the goodbye and leaves through the provider" — rig-webkit-desktop

- 2026-12-29 · dev f34520cf9 · nightly pipeline 8901 / rig_webkit 2/4 (job 107635) · flaky: "#1439: the dusk never arrived" (:143), as on rig-webkit-phone (above); passed on the in-job retry, the runner busy. First sighting on this browser.

## web/tests/rig/settings-sign-out.spec.js:111 "settings: sign out of every device plays the goodbye and leaves through the provider" — rig-webkit-desktop

- 2026-12-29 · dev f34520cf9 · nightly pipeline 8901 / rig_webkit 2/4 (job 107635) · flaky: `locator.click` on the armed button (`pressArmed`, :102) timed out at 15 s; passed on the in-job retry, the runner busy. Not the symptom seen on rig-webkit-phone (its own heading). First sighting on this browser.

## web/tests/rig/v19-about-loading.spec.js:112 "the loading announcement goes into a live region that was already on the page, empty" — rig-webkit-phone

- 2026-11-28 · dev eecb2052e · nightly pipeline 5783 / rig_webkit 3/4 (job 70727, retried as job 70736, green) · flaky: `locator.click` on the About link in the menu sheet timed out after 15 s although the link was visible, enabled and stable; passed on the in-job retry. First sighting.

## web/tests/rig/archive-card-1354.spec.js:144 "writing an archive: tap, tap again, confirm it is you, work in progress, written" — rig-webkit-phone

- 2026-11-28 · dev eecb2052e · nightly pipeline 5783 / rig_webkit 3/4 (job 70562, rig-webkit-phone; the same job also hit the other three archive-card tests, all on the missing dialog) · failed both attempts: the "Confirm it's you" dialog never became visible (15 s expect, then the 60 s test timeout). The later jobs 70727 and 70736 did not fail it. First sighting.

## web/tests/rig/archive-card-1354.spec.js:341 "bringing one in: choose the file, look inside, see what stays out, tap twice, confirm, brought in" — rig-webkit-phone

- 2026-11-28 · dev eecb2052e · nightly pipeline 5783 / rig_webkit 3/4 (job 70562, rig-webkit-phone; the same job also hit the other three archive-card tests, all on the missing dialog) · failed both attempts: the "Confirm it's you" dialog never became visible within 15 s. First sighting.
- 2026-11-28 · dev 69afd2fcb · nightly pipeline 5817 / rig_webkit 3/4 (job 70984, rig-webkit-phone, retried as job 71164) · flaky: the "Confirm it's you" dialog never became visible within 15 s; passed on the in-job retry. Second sighting.

## web/tests/rig/archive-card-1354.spec.js:195 "a wrong password is refused in the card's words, the challenge stays, and the right one goes through" — rig-webkit-phone

- 2026-11-28 · dev eecb2052e · nightly pipeline 5783 / rig_webkit 3/4 (job 70562, rig-webkit-phone; the same job also hit the other three archive-card tests, all on the missing dialog) · flaky: the "Confirm it's you" dialog never became visible (60 s test timeout); passed on the in-job retry. First sighting.
- 2026-11-28 · dev 69afd2fcb · nightly pipeline 5817 / rig_webkit 3/4 (job 70984, rig-webkit-phone, retried as job 71164) · flaky: the "Confirm it's you" dialog never became visible within 15 s; passed on the in-job retry. Second sighting.

## web/tests/rig/archive-card-1354.spec.js:219 "leaving the challenge writes nothing and keeps the passphrases, ready to start again" — rig-webkit-phone

- 2026-11-28 · dev eecb2052e · nightly pipeline 5783 / rig_webkit 3/4 (job 70562, rig-webkit-phone; the same job also hit the other three archive-card tests, all on the missing dialog) · flaky: the "Confirm it's you" dialog never became visible (60 s test timeout); passed on the in-job retry. First sighting.
- 2026-11-28 · dev 69afd2fcb · nightly pipeline 5817 / rig_webkit 3/4 (job 70984, rig-webkit-phone, retried as job 71164) · flaky: the "Confirm it's you" dialog never became visible within 15 s; passed on the in-job retry. Second sighting.

## web/tests/rig/relay-lows-1810.spec.js:238 "W-S: remove is arm, then tap again › Escape relaxes it, and no DELETE is sent" — rig-webkit-phone

- 2026-11-28 · dev eecb2052e · nightly pipeline 5783 / rig_webkit 3/4 (job 70562, rig-webkit-phone) · flaky: `locator.click` on the armed "Remove" pill timed out after 15 s; passed on the in-job retry. First sighting.

## web/tests/rig/create-no-invalid-before-submit-1468.spec.js:21 "naming the entry and picking a section shows no 'submitted data is invalid' before submit" — rig-webkit-phone

- 2026-11-28 · dev eecb2052e · nightly pipeline 5783 / rig_webkit 3/4 (job 70562, rig-webkit-phone) · flaky: `locator.click` on a section chip (`.pc-sec`) timed out after 15 s; passed on the in-job retry. First sighting.

## web/tests/rig/renew-card-1881.spec.js:73 "a marked password's approved sign-in lands on the renew card, which saves and goes on" — rig-webkit-phone

- 2026-11-28 · dev eecb2052e · nightly pipeline 5783 / rig_webkit 3/4 (job 70562, rig-webkit-phone) · flaky: `locator.click` on `#idbtn` ("Sign in") timed out after 15 s although the button was visible, enabled and stable; passed on the in-job retry. First sighting.

## web/tests/rig/renew-card-1881.spec.js:213 "a setup link whose save is answered with the hold goes to the renew step, not the front door" — rig-webkit-desktop

- 2026-12-29 · dev f34520cf9 · nightly pipeline 8901 / rig_webkit 2/4 (job 107635) · flaky: `locator.click` on `#idbtn` (:222) timed out at 15 s, as in the two other renew-card headings; passed on the in-job retry, the runner busy. First sighting.

## Rig browser jobs: killed at their job time limit (15 or 20 min) (host) (#2039, agent-infra#170)

- 2026-11-28 · dev eecb2052e · nightly pipeline 5783 / rig_firefox 2/2 (job 70559, retried as job 70728, green) · "execution took longer than 15m0s" (started 12:32, killed 12:47); the last test reported was `v19-sky-names.spec.js:223`, a failed first attempt at 12:47:32. The retry ran 218 passed in 9.4 m. First sighting.
- 2026-11-28 · dev eecb2052e · nightly pipeline 5783 / rig_chromium 1/3 (job 70555) · "execution took longer than 15m0s" (started 13:04, killed 13:19); 316 tests had reported, the last `v19-home-held-completion.spec.js:83`. Retried as jobs 70729 and 70735, which each failed on a separate, non-flaky test fault (#2006), not recorded here. Second sighting.
- 2026-11-28 · dev 69afd2fcb · nightly pipeline 5817 / rig_webkit 2/4 (job 70983, retried as job 71163) · "execution took longer than 20m0s" (started 20:42, killed 21:01); ten tests had failed an attempt, five of them passed on retry before the cut (each under its own heading). `web/tests/rig/v19-screen-reader.spec.js:180` (the item drawer walk, #2013) was in flight at the limit (21:01:37) and failed at 21:01:44, after 47.2 s, with the shard running 3 to 4 times slower than in 5783; it is counted here, not under its own heading (#2013 note 75160). Third sighting (this pipeline's two jobs count as one); at the threshold, so it needs an agent-infra issue, not yet filed.
- 2026-11-28 · dev 69afd2fcb · nightly pipeline 5817 / rig_firefox 1/2 (job 70980, retried as job 71165) · "execution took longer than 15m0s" (started 20:51, killed 21:06); three tests had failed a first attempt and passed on retry (each under its own heading). Same pipeline as the line above.
- 2026-12-02 · dev fa23c92c9 (v0.3.10) · nightly pipeline 6221 / rig_chromium 1/3 (job 75163, retried, green) · "execution took longer than 15m0s" (killed 02:38); the last test reported was `v19-feedback-recovery.spec.js:538`, a failed first attempt at 02:37:57; the tests ran 2-3x slower than in pipeline 5919. Fourth sighting (this pipeline's three jobs count as one); #2046.
- 2026-12-02 · dev fa23c92c9 (v0.3.10) · nightly pipeline 6221 / rig_firefox 2/2 (job 75167, retried, green) · "execution took longer than 15m0s" (killed 02:54); the last test reported was `v19-whats-new.spec.js:132`, a failed first attempt at 02:53:55. Same pipeline as the line above.
- 2026-12-02 · dev fa23c92c9 (v0.3.10) · nightly pipeline 6221 / rig_webkit 1/4 (job 75168, retried, green) · "execution took longer than 20m0s" (killed 02:42) after the shard's report: 208 passed, 6 flaky (each under its own heading, or the headings added below), none failed. Same pipeline as the lines above.
- 2026-12-29 · dev f34520cf9 · nightly pipeline 8901 / rig_chromium 1/3 (job 107629, retried as job 107751, green) · "execution took longer than 15m0s" (killed 02:43) on a busy runner; the sign-out-descent.spec.js:201 tests took 2 to 4 minutes each.

## tests/e2e/v19-mail-collection.spec.ts:371 "a message with no readable document lands in a bounded state on the relay" — desktop-chromium

- 2026-11-28 · dev 69afd2fcb · nightly pipeline 5817 / smoke (job 70994, retried as job 71162, green) · flaky: `.failures` never appeared, to contain "arrived, but could not be read", within 5000ms; passed on the in-job retry. First sighting.

## tests/e2e/v19-mail-sender-check.spec.ts:166 "the mail settings page shows no relay footer note (#1649)" — mobile-chromium

- 2026-11-28 · dev 69afd2fcb · nightly pipeline 5817 / smoke (job 70994, retried as job 71162, green) · flaky: the visible status row (`.kv, .p-row` holding "status") was not found within 5000ms; passed on the in-job retry. First sighting.

## web/tests/rig/v19-feedback-recovery.spec.js:309 "a save on /create that cannot reach Orbit is announced, and the act can be repeated by keyboard" — rig-webkit-desktop

- 2026-11-28 · dev 69afd2fcb · nightly pipeline 5817 / rig_webkit 2/4 (job 70983, rig-webkit-desktop, retried as job 71163) · flaky: failed its first attempt (21.6 s), passed on the in-job retry (8.9 s); no error text: the job hit its 20-minute limit before the report. First sighting.

## web/tests/rig/v19-explore-search.spec.js:181 "clicking the note line's complete act arms then fires, completing the closest item" — rig-webkit-desktop

- 2026-11-28 · dev 69afd2fcb · nightly pipeline 5817 / rig_webkit 2/4 (job 70983, rig-webkit-desktop, retried as job 71163) · flaky: failed its first attempt (45.5 s), passed on the in-job retry (8.4 s); no error text: the job hit its 20-minute limit before the report. First sighting.

## web/tests/rig/v19-explore-search.spec.js:209 "the strip's complete that lands while the read of home fails says the done line in the wake" — rig-webkit-desktop

- 2026-11-28 · dev 69afd2fcb · nightly pipeline 5817 / rig_webkit 2/4 (job 70983, rig-webkit-desktop, retried as job 71163) · flaky: failed its first attempt (29.6 s), passed on the in-job retry (13.7 s); no error text: the job hit its 20-minute limit before the report. First sighting.

## web/tests/rig/v19-held-paper-1419.spec.js:24 "a held paper's card shows the held plate and the line, and its foot is empty" — rig-webkit-desktop

- 2026-11-28 · dev 69afd2fcb · nightly pipeline 5817 / rig_webkit 2/4 (job 70983, rig-webkit-desktop, retried as job 71163) · flaky: failed its first attempt (31.5 s), passed on the in-job retry (20.2 s); no error text: the job hit its 20-minute limit before the report. First sighting.

## web/tests/rig/v19-importance.spec.js:209 "settings: the desk draws the three levels in order and the costliest roof smaller under importance" — rig-webkit-desktop

- 2026-11-28 · dev 69afd2fcb · nightly pipeline 5817 / rig_webkit 2/4 (job 70983, rig-webkit-desktop, retried as job 71163) · flaky: failed its first attempt (44.7 s), passed on the in-job retry (39.0 s); no error text: the job hit its 20-minute limit before the report. First sighting.

## web/tests/rig/v19-reduced-motion.spec.js:215 "reduced motion › signed-out screens hold still" — rig-webkit-desktop

- 2026-11-28 · dev 69afd2fcb · nightly pipeline 5817 / rig_webkit 2/4 (job 70983, rig-webkit-desktop, retried as job 71163) · failed both attempts (1.5 m, 8.7 s); no error text: the job hit its 20-minute limit before the report. First sighting.

## web/tests/rig/v19-screen-reader.spec.js:213 "/create" — rig-webkit-desktop

- 2026-11-28 · dev 69afd2fcb · nightly pipeline 5817 / rig_webkit 2/4 (job 70983, rig-webkit-desktop, retried as job 71163) · failed its first attempt (4.3 s); the job hit its 20-minute limit before the retry or any error text. First sighting.

## web/tests/rig/relay-lows-1810.spec.js:83 "W-R2: a rotate whose answer was lost but which applied › shows the new address and never says the address is unchanged" — rig-webkit-phone

- 2026-11-28 · dev 69afd2fcb · nightly pipeline 5817 / rig_webkit 3/4 (job 70984, rig-webkit-phone, retried as job 71164) · failed both attempts: "the address the server now holds is shown" — the new address never became visible in `#p-mail` within 15 s. First sighting.
- 2026-12-02 · dev fa23c92c9 (v0.3.10) · nightly pipeline 6221 / rig_webkit 3/4 (job 75170, rig-webkit-phone) · failed both attempts: `#p-mail` never showed the new address within 15 s, as the first sighting; the tests ran 2-3x slower than in pipeline 5919. Retried, green. Second sighting.

## web/tests/rig/sign-out-descent.spec.js:166 "sign out from home's menu reaches the dusk (wide desk, as the browser is)" — rig-firefox

- 2026-11-28 · dev 69afd2fcb · nightly pipeline 5817 / rig_firefox 1/2 (job 70980, retried as job 71165) · flaky: failed its first attempt (35.2 s), passed on the in-job retry (53.6 s); no error text: the job hit its 15-minute limit before the report. First sighting.

## web/tests/rig/sign-out-descent.spec.js:201 "sign out from home's menu reaches the dusk (narrow desk, world forced)" — rig-desktop, rig-webkit-desktop

- 2026-12-27 · dev 0003eedc5 · nightly pipeline 8673 · failed both attempts on an overloaded runner; listed with the rest of that night under "Nightly pipeline 8673" below. First sighting.
- 2026-12-29 · dev f34520cf9 · nightly pipeline 8901 / rig_webkit 2/4 (job 107635, rig-webkit-desktop, retried as job 107750, green) · failed both attempts: `locator.click` on `button.orb` (`openMenu`, :176) timed out at 15 s, on a busy runner. In the same pipeline rig_chromium 1/3 (job 107629, rig-desktop) failed its first attempt after 4.0 minutes and passed on the in-job retry (2.6 minutes). Second sighting (one pipeline counts once).

## web/tests/rig/sign-out-descent.spec.js:201 "sign out from home's menu reaches the dusk (phone-narrow, world forced)" — rig-webkit-desktop

- 2026-12-29 · dev f34520cf9 · nightly pipeline 8901 / rig_webkit 2/4 (job 107635) · flaky: `locator.click` on "sign out" in the menu sheet (:230) timed out at 15 s; passed on the in-job retry, the runner busy. First sighting.

## web/tests/rig/v19-duplicate-alert-add.spec.js:128 "the card says the file is already held › the read waits for the answer: nothing is read until the person keeps the file" — rig-firefox

- 2026-11-28 · dev 69afd2fcb · nightly pipeline 5817 / rig_firefox 1/2 (job 70980, retried as job 71165) · flaky: failed its first attempt (2.0 s), passed on the in-job retry (6.5 s); no error text: the job hit its 15-minute limit before the report. First sighting.

## web/tests/rig/v19-duplicate-alert-add.spec.js:138 "the card says the file is already held › keep it anyway returns the card to page one with a quiet kept line" — rig-firefox

- 2026-11-28 · dev 69afd2fcb · nightly pipeline 5817 / rig_firefox 1/2 (job 70980, retried as job 71165) · flaky: failed its first attempt (755 ms), passed on the in-job retry (5.8 s); no error text: the job hit its 15-minute limit before the report. First sighting.

## scripts/repair-lock-create-1899.test.mjs "#1899: probe_backup_restore_lock's open leaves only an owner's lock > simulated root: the lock removed just before the open: any created lock is the owner's, start-services is refused with exit 4"

- 2026-11-28 · dev 69afd2fcb · nightly pipeline 5817 / fast 1/2 (job 70973, retried as job 71083, green) · `expect(result.hung).toBe(false)` failed at :173: the child was killed at its deadline; the job started at load average 38.55 on 32 CPUs. First sighting.

## tests/unit/archive-slot-role-check.test.mjs "a caller who is not signed in > /api/households/[householdId]/portable-archives: is answered 401, not 429, while the owner's request holds the slot"

- 2026-11-29 · batch-a 901e57a6c (a base-image pin change only) · pipeline 5894 / fast 1/2 (job 71661, retried as job 71715) · at :342, `vi.waitFor` (1 s default) never saw `archiveSlotHeld()` go true, in a 995 s run on a loaded runner; the change touches none of it. First sighting.

## scripts/install.rollback.test.mjs "install.sh: an interrupt rolls a fresh install back (#1456) > B23: keeps the copy of the user's original files in the folder, and names it, when a second SIGTERM lands during the rollback"

- 2026-11-29 · batch-a 5a8446a90 (the base-image pin and the change-log date only) · pipeline 5898 / fast 1/2 (job 71718, retried as job 71814) · the child was killed at runInstallSignalled's 30000 ms deadline on a loaded runner; the change touches none of it. First sighting.

## scripts/install.rollback.test.mjs "install.sh: the launcher going away does not stop the rollback (#1456) > with stdout and stderr both closed: a failure after the commit still restores the folder and removes the volumes"

- 2026-11-29 · batch-a 5a8446a90 (the base-image pin and the change-log date only) · pipeline 5898 / fast 1/2 (job 71718, retried as job 71814) · the child was killed at runInstallSignalled's 30000 ms deadline on a loaded runner; the change touches none of it. First sighting.

## tests/unit/v19-mail-sender-check.test.mjs (whole file: the beforeAll at :117 that imports the Svelte compiler) — #2016

- 2026-11-29 · batch-a 5a8446a90 (the base-image pin and the change-log date only) · pipeline 5898 / fast 2/2 (job 71719, retried as job 71837) · "Hook timed out in 10000ms" in the beforeAll that imports the Svelte compiler, on a loaded runner, so the whole file failed; the change touches none of it. First sighting. Same shape as the v19-mail-sender-rows-1650.test.mjs whole-file beforeAll heading above.

## scripts/install.rollback.test.mjs "install.sh: a failed fresh install leaves its folder as it found it (#1456) > never rolls back an update: a failed start keeps the committed deployment and its files, the record of the running build included" (:296)

- 2026-11-29 · dev 0305c6512 · pipeline 5919 / fast 1/2 (job 72002, retried as job 72028) · timed out at 45000ms. First sighting. The test has since been overruled and replaced by #1987: `a failed compose up rolls the update back`, `scripts/install.update-rollback-1987.test.mjs:210`.
- 2026-12-01 · !1535 fix/2040-openssl-exception 00d107d3 (JSON and Dockerfile only; touches neither the test nor the scripts) · pipeline 6188 / fast 1/2 (job 74848, retried as job 74900, whose fast 1/2 run failed on a different test and did not repeat this one) · "Test timed out in 45000ms." at :296. Second sighting.

## scripts/install-retire-lock-1855.test.mjs "install.sh --plain --update: the SMTP retirement takes the backup/restore lock (#1855) > 1: the lock is held while .env-orbit is rewritten, while the secret is deleted and while the step record is removed, and free again afterwards"

- 2026-11-29 · dev 0305c6512 · pipeline 5919 / fast 1/2 (job 72002, retried as job 72028) · the setup install in `installedFolder()` (:73) exited 1 where 0 was expected. First sighting.

## scripts/test-backup-restore.sh test_ordinary_rollback (:1288) "Orbit was not healthy after automatic rollback."

- 2026-11-29 · dev 0305c6512 (the base-image re-pin since the last green drill) · pipeline 5919 / backup_drill (job 72021, retried as job 72047), alongside rig_webkit and smoke · `Orbit was not healthy after automatic rollback.` Cause, by reading: restore.sh:383 already waits for health before it exits after the rollback; the test then makes a single `curl --max-time 2` (`health_check`, :581), which can time out on a loaded runner while Orbit is up. First sighting. At a third, the fix belongs in the test's design; the time it allows is the owner's call.

## scripts/test-backup-restore.sh corrupt-manifest scenario "Orbit was not healthy after the corrupt manifest preflight rejection."

- 2026-12-29 · dev f34520cf9 · nightly pipeline 8901 / backup_drill 1/2 (job 107652, retried as job 107748, green) · the scenario ended after 7 s with that message, on a busy runner; the scenarios before it passed. First sighting.

## web/tests/rig/v19-axe-sweep.spec.js:209 "the signed-in v19 sweep › /home with an item's drawer open, its preview up, then its chooser up, has no automated WCAG A/AA violations" — rig-desktop (Chromium)

- 2026-11-29 · dev 0305c6512 · pipeline 5919 / rig_chromium 1/3 retry (job 72116; host load average 25-35 on 20 CPUs from other projects' local runs) · failed both attempts, about 1 min each: `page.evaluate: Test timeout of 60000ms exceeded` at :231, inside axe's analysis, as in the rig-firefox heading above. First sighting on Chromium.

## web/tests/rig/v19-create.spec.js:590 "on the desk › the desk's create form: dropping another file while Adding… shows still attaches the file that was picked" — rig-desktop (Chromium)

- 2026-11-29 · dev 0305c6512 · pipeline 5919 / rig_chromium 1/3 retry (job 72116; host load average 25-35 on 20 CPUs from other projects' local runs) · flaky: failed its first attempt and passed on Playwright's retry. `route.fetch: socket hang up` in the workspace-writes helper (web/tests/rig/workspace-writes.js:108, from :57), then `expect(page).toHaveURL(/\/home\?item=…/)` at :668 still on /create. First sighting on Chromium; the same test under its old path has a desktop-firefox heading above (v19-create.spec.ts:1256).

## web/tests/rig/v19-home-drawer-scrolled.spec.js:392 "with the quick-add drawer open, PageDown with focus on the page (not a control) closes it" — rig-desktop (Chromium)

- 2026-11-29 · dev 0305c6512 · pipeline 5919 / rig_chromium 1/3 (job 72205, retried as job 72283; the job hit its own time limit, job_execution_timeout at 904 s, after a 14.3-minute main run on a loaded host) · flaky: failed its first attempt and passed on Playwright's retry. First sighting.

## scripts/install.readiness.test.mjs "install.sh: printed recovery commands are safe to paste (#1456) > B24: with a backquote and semicolon in the folder name, the single command a failed `down` prints parses, creates no stray file run from elsewhere, and finds the Compose file in engine/"

- 2026-12-01 · !1535 fix/2040-openssl-exception 00d107d3 (JSON and Dockerfile only; touches neither the test nor the scripts) · pipeline 6188 / fast 2/2 (job 74849, retried as job 74901, passed) · "expected 'cd /tmp/orbit-vitest-eHYvux/orbit-ins…' to contain ' && docker volume rm -- '" at :62. First sighting.

## scripts/install.update-rollback-1987.test.mjs:255 "install.sh --update: a complete rollback (#1987) > after the rollback's start, removes orbit-clamav when the put-back .env-orbit has DOCUMENT_SCAN_MODE=disabled"

- 2026-11-30 · local run, worktree two-fixc, #1987/#1988 test files · host load average about 20-30 (other projects' test runs), run-gate log 20261130-160212-2134500.log · `runInstall: the child was killed after its 30000ms deadline without exiting`. The file rerun alone on the same code passed. First sighting.

## scripts/install.update-gate-1987.test.mjs:154 "install.sh --update: the bounds (#1987 decision 1) > the application bound on an update is 300 s by default (the bound handed to restore.sh)"

- 2026-11-30 · local run, worktree two-fixc, #1987/#1988 test files · host load average about 20-30 (other projects' test runs), run-gate log 20261130-162512-2567333.log · `runInstall: the child was killed after its 30000ms deadline without exiting`. The file rerun alone on the same code passed. First sighting.

## scripts/install.update-resume-1988.test.mjs:998 "a marked staging folder under a `committed` or `started` record is removed and the update resumed (#1988, M a) > committed: staging removed, files/ left, the resume line, resumed to the end"

- 2026-11-30 · local run, worktree two-fixc, #1987/#1988 test files · host load average about 20-30 (other projects' test runs), run-gate log 20261130-162512-2567333.log · `runInstall: the child was killed after its 30000ms deadline without exiting`. The file rerun alone on the same code passed. First sighting.

## scripts/install.update-resume-consent-2034.test.mjs "ORBIT_FINISH_ROLLBACK=yes on a resumed run, no terminal: the two lines, no question, the rollback as today (#2034, point 2.1) > SIGTERM, record `started` before the run"

- 2026-12-13 · !1600 786dd8e18 · pipeline 7405 / fast 4/5 (job 88381, the retry of job 88084) · `runInstallSignalled: the child produced no output for 20000ms and was killed` in a 1604 s run on a loaded runner; the change touches only scripts/test-repair-journeys.sh. The file passed locally on the same commit. Retried as job 88446, passed. First sighting.

## scripts/install.update-resume-consent-2034-terminal.test.mjs "a signal on a resumed run never asks (#2034, point 2.2) > SIGINT, no terminal, no setting: a no; with the setting: rolled back"

- 2026-12-13 · !1600 786dd8e18 · pipeline 7405 / fast 4/5 (job 88381, the retry of job 88084) · `runInstallSignalled: the child produced no output for 20000ms and was killed` in a 1604 s run on a loaded runner; the change touches only scripts/test-repair-journeys.sh. The file passed locally on the same commit. Retried as job 88446, passed. First sighting.

## scripts/install.update-signals-1987.test.mjs "install.sh --update: an interrupt after the commit runs the rollback, then exits with the signal's status (#1987 decision 9) > SIGTERM during compose up: the start runs to its end, then the rollback, exit 143"

- 2026-12-13 · !1600 79b664f3d · pipeline 7394 / fast 3/5 (job 87885) · `runInstallSignalled: the child produced no output for 20000ms and was killed` after the application pull, in a 1125 s run (about 600 s usual) on a loaded runner; the change touches only scripts/test-repair-journeys.sh. Passed locally on the same commit. First sighting.

## scripts/install.update-gate-1987.test.mjs:70 (table row) "install.sh --update: one good answer (#1987 decision 1) > 200 that is not JSON is not a good answer: the update is rolled back at the bound with health-timeout"

- 2026-11-30 · local run, worktree two-fixc, #1987/#1988 test files · host load average about 20-30 (other projects' test runs), run-gate log 20261130-164319-2985415.log · `runInstall: the child was killed after its 30000ms deadline without exiting`. The file rerun alone on the same code passed. First sighting.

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

## src/server/documents/image-sandbox.test.ts "the open check decodes in the sandbox child (#1572) > legitimate images are accepted, by a child, leaving none behind > accepts the progressive 40 Mpx JPEG through classifyDocumentStructure"

- 2026-12-06 · !1564 · pipeline 6561 / fast 1/2 retry (job 79072) · failed at 5256 ms, on different tests from the first attempt. Retried again. First sighting.

## scripts/repair-retire-privdrop-1848.test.mjs "#1848 FIX-S1 addendum 2, item 2 > every child runs in a new session, not the one repair (and its terminal) belongs to" and "item 3 > with the folder in a group that is not U's primary group, every setpriv call uses U's primary gid and --init-groups" and "item 3 > with the folder in U's own group, the calls are the same shape (U's gid, --init-groups, no --clear-groups)"

- 2026-12-06 · !1564 · pipeline 6561 / fast 1/2 retry (job 79072) · the three tests named in the heading failed (each about 30 s), on different tests from the first attempt. Retried again. First sighting.

## fast_checks job: hit its 10-minute limit inside svelte-check (host) (#2127, agent-infra#170)

- 2026-12-06 · !1564 · fast_checks (job 78984) · hit its 10-minute limit inside svelte-check (SIGTERM). Retried as job 79085. Evidence for the 24a condition on #2039 (limits reassessed if tests keep failing under them). First sighting.
- 2026-12-19 · preview push e05113d94 · pipeline 7825 / fast_checks (job 93464) · hit its 10-minute limit inside svelte-check (SIGTERM) on a busy runner; the same check took 333 s in preview pipeline 7814 on near-identical code. Retried as job 93745. Second sighting.
- 2026-12-22 · preview push 8064453ff · pipeline 8139 / fast_checks (job 97312, retried as 97376) · hit its 10-minute limit inside svelte-check (SIGTERM) on a crowded runner (load 38 to 45 on 32 cores); the same tree took 283 s in job 96327. Third sighting: the limit is due the reassessment #2039 asked for.
- Limit raised to 20 minutes on 2026-12-23 (#2127).

## tests/unit/pocket-inbox.test.mjs "review & amend"

- 2026-12-06 · !1565 7f66fbd19 · pipeline 6578 / fast 1/2 (job 79173) · failed. First sighting. Cause removed by #2039 (fix/2039-sweep).
- 2026-12-07 · !1568 49e57e356 · pipeline 6711 / fast (job 80565) · failed in the same job as install.backups slow compose down. Second sighting. Cause removed by #2039 (fix/2039-sweep).

## src/cli/orbit.configure.test.ts:230 "processing sets the profile and Tika's address" (was "ai sets the profile and model", replaced under #1999; the sighting is the file's hook timing out)

- 2026-12-06 · !1565 7f66fbd19 · pipeline 6578 / fast 1/2 (job 79173) · hook timed out at 10 s. First sighting.

## scripts/install.rollback.test.mjs "install.sh: application readiness probe > answers ready, from orbit with exit 0"

- 2026-12-06 · !1565 534eda54a · pipeline 6590 / fast 1/2 (job 79214) · failed at 3528 ms (siblings ~160 ms); file and install.sh identical on dev and batch-b; passes locally. First sighting.
- 2026-12-25 · !1666 5fba5d864 · pipeline 8607 / test:node:install-undo (job 103188) · failed at 3307 ms; passes locally on the same commit. Second sighting.

## scripts/install.backups.test.mjs "a slow but healthy compose down (4 s) is not a timeout"

- 2026-12-06 · !1565 534eda54a · pipeline 6590 / fast 1/2 retry (job 79335) · failed at 12.4 s (#1976); the second crowding failure on this pipeline. First sighting. Cause removed by #2039 (fix/2039-sweep).
- 2026-12-07 · !1568 49e57e356 · pipeline 6711 / fast (job 80565) · failed in the same job as pocket-inbox review & amend. Second sighting. Cause removed by #2039 (fix/2039-sweep).

## src/server/documents/preview.test.ts "an image is drawn in one sandbox child run > starts exactly one child for a preview of a PNG"

- 2026-12-07 · !1566 batch-b 534eda54a+merge · pipeline 6677 / fast 1/2 (job 80077) · AppError "could not draw a picture"; file and preview.ts the same on dev and batch-b. First sighting.

## classify (CI job): job_token_expired after 8 minutes fetching sources (infra)

- 2026-12-07 · !1566 batch-b 534eda54a+merge · pipeline 6677 / classify (job 80075) · `job_token_expired` after 8 minutes fetching sources. First sighting.

## scripts/installer-ui.test.mjs "#1967 a pasted payload keeps a byte that came back with status 142"

- 2026-12-07 · !1566 b5c43b3fb · pipeline 6706 / fast 1/2 (job 80455) · failed at 2195 ms (siblings ~15 ms). First sighting.

## scripts/installer-ui.test.mjs #1885 End-after-left-arrows

- 2026-12-07 · !1568 49e57e356 · pipeline 6711 / fast (job 80526) · failed in the same job as repair-owner-producer control and poppler line 4. First sighting.

## src/lib/backup-restore-cli.test.ts:2061 "swaps the live KEK across filesystems" (sync cross-filesystem KEK swap)

- 2026-12-08 · local, chunk 8 proof run 1 · 31 src test files running at once · hit its 20 s test limit; passed runs 2-3 and alone. Unchanged test. First sighting.
- 2026-12-08 · local, chunk 8 rebase run · load 5.3 · timed out at 20 s; passes alone, 97/97. Second sighting.

## web/tests/rig/household-acts-1354.spec.js — rig-phone

- 2026-12-08 · f9c759170 · local, `--repeat-each`, shared host busy with the e2e stack · 13 of 102 runs timed out in settle(); unchanged code. First sighting.

## scripts/install.update-signals-1987.test.mjs "install.sh --update: held steps (#1987 decision 9) > a signal during the rollback, and a second one, do not cut it short: restore.sh runs to its end, exit 143"

- 2026-12-09 · local, fix/2039-sweep on d5eb3412a plus the batch-a wait conversions (none in this test) · 21 installer and unit files in one `npx vitest run`, loaded shared host · `runInstallSignalled: the child produced no output for 20000ms and was killed` just after `phase=rollback ... state=running`, under a 3 s restore delay. The test alone passed. First sighting.

## tests/unit/relay-wording-1991.test.mjs "#1991: the desk, add and remove > add, a rejected fetch: the ruled line shows in the alert that takes focus"

- 2026-12-09 · local, fix/2039-sweep on d5eb3412a plus the batch-a wait conversions (settle now yields with nextTurn) · 21 installer and unit files in one `npx vitest run`, loaded shared host · `Test timed out in 5000ms`; the other 77 tests passed, and the test alone passed. First sighting.

## src/lib/restore-engine.owner-2014.test.ts "#2014 review: ... --finish with an id file over 4096 bytes refuses with L3 and never reads it whole" (:623)

- 2026-12-09 · !1575 0ff07a1db · pipeline 6951 / fast 1/5 (job 82594) · `Test timed out in 15000ms`, where the same test took 1.7 s for `--recover` in the same run and 0.7 s locally; the shard ran 924 s against 546 s for fast 1/5 in pipeline 6930, on a loaded runner. The change (CI rules and promote-stable.sh) touches neither the restore engine nor the test, and the test is synchronous with an 8 MiB sparse file and nothing that can wait. Passed locally on the same commit. First sighting.

## scripts/install.update-signals-1987.test.mjs:206 "install.sh --update: the rollback's deploy lock (#1987 decision 3) > a younger lock is waited for, saying so once, and the rollback goes on when it goes"

- 2026-12-10 · !1577 000530c42 · pipeline 7017 / fast 3/5 (job 83409) · `expected [] to have a length of 1 but got +0` on a loaded runner; the change (scan exceptions and sidecar pins) touches none of it. First sighting.

## scripts/install.update-measure-1986.test.mjs:572 "install.sh --update: the heartbeat moves while the run is still going (#1986) > the beat is timed by the clock, not by counting sleeps ..."

- 2026-12-10 · !1577 000530c42 · pipeline 7017 / fast 1/5 (job 83407) · `expected 2 to be greater than or equal to 3` on a loaded runner; the change (scan exceptions and sidecar pins) touches none of it. First sighting.
- 2026-12-28 · !1677 fd06ff1bb · pipeline 8884 / test:node:install-undo (job 107295, retried as job 107338, passed) · `expected 2 to be greater than or equal to 3` again. Second sighting.

## tests/dkim-dns/server.test.mjs:114 "answers NXDOMAIN for other._domainkey.example.test"

- 2026-12-10 · !1577 c14c0080d · pipeline 7046 / fast 1/5 (job 83647) · `NXDOMAIN, not ETIMEOUT`: got ETIMEOUT on a loaded runner; the change (scan exceptions and sidecar pins) touches none of it. Retried as job 83797, passed. First sighting.

## scripts/install.update-finish-rollback-1988.test.mjs "ruling S: the restore at step=data, a restore under way, and the way out (#1988) > the journey: a rollback killed during its restore, then the ..."

- 2026-12-10 · !1577 c14c0080d · pipeline 7046 / fast 3/5 (job 83649) · `runInstallOnTerminal: the pty child produced no output for 20000ms and was killed` after the `yes` answer, on a loaded runner; the change touches none of it. Retried as job 83796 (failed on another flake), then 83813, passed. First sighting.
- 2026-12-24 · !1656 0601c5d6b · pipeline 8384 / test:node:install-update-finish-rollback (job 100622, retried as job 100896) · `runInstallOnTerminal: the pty child produced no output for 20000ms and was killed` after the `yes` answer, in a 1187 s run on a loaded runner; the change is release text.

## tests/support/temp-root.ts afterAll (removing the per-file temp root) "Hook timed out in 10000ms", seen on scripts/publish-channel.test.mjs

- 2026-12-12 · !1597 batch-b cut 7e7775001 · pipeline 7309 / fast 1/5 (job 86644) · every test in the file passed, then the afterAll that deletes the file's temp root took over 10 s on a loaded runner (the shard took 959 s); the change touches neither file. Retried as job 86995. First sighting.
- 2026-12-23 · !1655 feat/v0314 d3776c900 · pipeline 8343 / test:node:scripts (job 100042) · every test in the file passed (3,727 in the job), then the same afterAll took over 10 s; the change touches neither file. Second sighting.

## scripts/install.update-interrupts.test.mjs "install.sh: the bound on `compose up` (#1518) > ORBIT_INSTALLER_COMPOSE_UP_TIMEOUT_SECONDS=2: an update whose start never ends fails as a failed start, the start is stopped, and the update is rolled back"

- 2026-12-12 · !1599 fix/2107-audit-h b756d8a99 · pipeline 7341 / fast 2/5 (job 87118) · `a rollback completed event: expected -1 to be greater than 24` (no rollback-completed event) on a loaded runner (the shard took 933 s); the change touches neither install.sh nor this test. The file passed on this host on the same tree (exit 0). First sighting.
- 2026-12-30 · !1679 605467d16 · pipeline 8990 / test:node:install-update-recover (job 109151, retried as job 109172) · the same line: the update failed as it should, but no rollback-completed event followed. The change touches neither install.sh nor this test. Second sighting.

## tests/integration/document-upload-stream.test.ts "one upload in a warmed process raises its peak memory by less than the document's base64 size (#1567) > holds under ceil(size / 3) * 4 bytes for a warm upload": the PDF, the progressive 40 Mpx JPEG padded to the size limit, and "holds the unpadded progressive 40 Mpx JPEG's first and warm growth"

- 2026-12-12 · !1591 batch-a 3863688298 · pipeline 7300 / integration 2/5 · the upload was refused (`document.inspection state=blocked reason=processing_interrupted`, after 5018 ms: "The file couldn't be uploaded") on a loaded runner. The same file passed at 3863688298 run alone on this host (scripts/test-integration.mjs, exit 0). First sighting.
- 2026-12-23 · !1648 e10dc237d · pipeline 8271 / test:integration:documents (job 98964, retried as 99024, passed) · the padded and the unpadded JPEG tests failed: the upload was refused with `structure_check_unavailable`, "The file couldn't be uploaded", on a loaded runner. Second sighting.

## scripts/install.update-resume-consent-2034-terminal.test.mjs "a resumed run on a terminal asks once, after the two lines (#2034, point 2.3)": "ORBIT_FINISH_ROLLBACK=yes with a terminal" and "ORBIT_CONFIGURE_PROMPTS=machine with a terminal"

- 2026-12-15 · !1608 0bd3ddc79 · pipeline 7561 / fast 4/5 (job 90265, retried as 90416) · both killed by the 20 s silence watchdog (`runInstallOnTerminal: the pty child produced no output for 20000ms`) during the rollback, on a loaded runner; the file took 1248 s. First sighting.

## src/lib/restore-engine.interruption.test.ts "SIGKILL after database-restored: journal/checkpoint survive, and --recover always restores the original state > leaves a durable journal (state=database-restored) and self-verified checkpoint, then recovers"

- 2026-12-15 · !1608 0bd3ddc79 · pipeline 7561 / fast 4/5 (job 90265, retried as 90416) · `runRehearsal: the child produced no output for 20000ms` after `outcome=recovered`, on a loaded runner. First sighting.

## Browser rig jobs hit the 15-minute job limit on a loaded runner (host)

- 2026-12-15 · dev f6342912d · nightly pipeline 7567 / rig_chromium 1/3 (job 90478, retried as 90611) and rig_firefox 2/2 (job 90482, retried as 90612) · `execution took longer than 15m0s`, tests failing only as the job ran out of time; both passed on retry. First sighting.

## web/tests/rig/v19-axe-sweep.spec.js:209 "the signed-in v19 sweep › /home with an item's drawer open, its preview up, then its chooser up, has no automated WCAG A/AA violations" — rig-webkit-desktop

- 2026-12-15 · dev f6342912d · nightly pipeline 7567 / rig_webkit 2/4 (job 90484, retried as 90613) · failed both attempts, on a loaded runner; passed on the job retry. First sighting in WebKit; the same test has flaked in rig-firefox and rig-desktop (Chromium), above.

## scripts/install.update-measure-1986.test.mjs "install.sh --update: the measuring step keeps the seconds moving while the engine moves (#1986) > a measurement that is slow and silent emits no waiting event"

- 2026-12-01 · local, fix/2033-measure-stall on 41bd24408 plus the #2033 change · the file run alone, load average 5-10 just after a host restart · the update ended 1 with `Orbit did not report ready within 2 s.`, after the measuring step had passed; the test passed twice straight after on the same tree, and twice on d78349634 without the change. First sighting.

## scripts/install.update-measure-1986.test.mjs:418 "an interrupt while measuring an update the menu chose (#2001) > SIGINT: the one-off is stopped and removed, the exit status is the signal's ..."

- 2026-12-22 · ci/chunks-prereqs-2128 1a6bc9c70 · local run of the `test:node:install-update-prepare` chunk job in the CI test image, three test workers, another chunk running beside it · `expected 1 to be 130`; the same case with SIGTERM passed in that run. The installer's output was not kept, so where the 1 came from is not known; the assertion now prints it. 240 repeats on the same code passed, 180 of them in the same image with three workers. First sighting.

## tests/integration/portable-archive-early-refusal-1797.test.ts:191 "#1797 test 11: an early refusal leaves nothing behind > no start record, no staged document and no .upload.tmp once the refusal is answered, with the rest of the body still unsent"

- 2026-12-22 · ci/chunks-prereqs-2128 09253f842 · local run of the `test:integration:archive` chunk job in the CI test image, another chunk running beside it · timed out at 300 s waiting for the early 413; the other early-refusal cases in the file passed in that run. The early check is best effort and swallows its own errors (web/src/lib/server/archive-upload.js:113), so what stopped it is not known; the final check still refuses. First sighting.

## scripts/repair.test.mjs "scripts/repair.sh --execute --safe-only > O-R4 review: a failing sync does not stop the .env-orbit rollback"

- 2026-12-20 · preview push ddc357977 · pipeline 7881 / fast 4/5 (job 94102) · the output held `execute action=fix-permissions ...` where `execute action=restore-transaction ...` was expected (repair.test.mjs:3293). The repair code is unchanged since preview pipeline 7825, where fast 4/5 passed (job 93461). Retried. First sighting.

## launcher TestLive_InstallHealthyEndpointThenRemove (`launcher_install_compat`)

- 2026-12-22 · !1636 8e9da234a · pipeline 8083 / launcher_install_compat (job 96207, retried as 96490) · the install stopped at "OIDC provider is unavailable". Same symptom as TestLive_InstallPortConflictFailsCleanly, above (2026-10-31). First sighting for this test.

## scripts/test-e2e-local.test.mjs "teardown removes everything the run created (#1241) > gives two runs at the same commit different tags (#1241, #1275)", `/tmp` full (host)

- 2026-12-22 · 2ebf29d77 (#2128 step 3) · local, 16 files with `--maxWorkers=1`, a second run beside it · `ENOSPC: no space left on device` copying `.gitlab-ci.yml` into the test's temporary folder: `/tmp` on the shared host is held in memory and was full. Passed on a rerun of the same commit. First sighting.

## tests/e2e/local-sign-in.spec.ts:163 "and the password signs them back in" — desktop-chromium (`smoke_local_only`)

- 2026-12-22 · preview push 8064453ff · pipeline 8139 / smoke_local_only (job 97330, retried as 97560) · `#idemail` not found within the default 5 s at :172; the page still showed the "Sign in" button it draws before the server's first answer, with no error state, and the sign-in page tests after it passed. The slow step was not found. First sighting. Job 90503 (dev, pipeline 7567) failed the same way in the test at :91, next heading.

## tests/e2e/local-sign-in.spec.ts:91 "the operator claims a provider-less Orbit and becomes its administrator" — desktop-chromium (`smoke_local_only`) — #2182

- 2026-12-24 · dev 7c83e2a6f · nightly pipeline 8382 / smoke_local_only (job 100606) · failed at :115 (`#claimcode`, not found within 5 s; no retries in this file). The door asks `/api/auth/availability` and then `/api/health` before it draws a card, and the container's own health probe of `/api/health` took 10.7 s while the test waited. The slow step is that health read. Fixed in this commit: the claim-card and sign-in-card waits first wait for both answers, registered before the navigation; no limit raised.
- 2026-12-26 · dev c2282da1 · nightly pipeline 8610 / smoke_local_only (job 103249) · `#idname` not found within 5 s: the server handled the claim about 2 s after the test gave up. What held it is not known. Changed in this commit (#2182), not yet run on a stack: the test waits for the claim's own answer and checks it is 200, and the file keeps a trace when it fails.

## scripts/test-backend-shard-1933.test.mjs "shard 1/5 runs the node --test guards", 10 s setup limit (host)

- 2026-12-22 · 3230e00fd (#2128 step 3) · local, 78 files with `--maxWorkers=3`, load average up to 30 · `Hook timed out in 10000ms`; no assertion failed. Passed alone straight after on the same commit. First sighting.

## tests/unit/whats-new-routes.test.mjs "GET /api/whats-new > answers the engine's { version, releases }, no-store, for the session's own user and the running version" (host)

- 2026-12-23 · e6a0832de (#1326) · local, full coverage run, load average about 50 · failed after 1.8 s, not a timeout; the run was killed at its two-hour limit before it printed the error, so the cause is unknown. Passed alone, six times with coverage, and in a full run of the unit tests on 65c5506cd. First sighting. Probable cause, found on 2026-12-24 in document-preview-page-route, which failed in 3 of 5 runs: several first imports started at once, before Vitest had registered the mocks. This file had the same shape and was changed with it; delete this heading if it stays quiet.

## src/server/mail-in/imap-worker-fetch-now-1651.test.ts "one check at a time across fetch now and the timer (#1651 review 1) > answers already_running, and runs no second cycle, when fetch now is pressed during a worker tick"

- 2026-12-24 · local, feat/api-1326-s4 on f57824d35 · part 4 of 10 of the unit tests, beside another local test run, load average about 35 · `Hook timed out in 10000ms` while the worker was first imported, then `Cannot read properties of undefined`; the file passed in an earlier run of the same part and alone. First sighting.

## tests/unit/admin-fixture-screen-unchanged.test.mjs "keeps the photographed rows, and the canned answers draw no alert"

- 2026-12-23 · 4c41fcdef and the #1357 change on top of it · local, the file run alone, load average 44-46 · timed out at 5 s once in two runs without the change and in both with it; 4.7 s when it passed. Its first case loads the screen's code inside the case. First sighting.

## web/tests/fidelity/door-station.spec.js:179 "the ring stands at the card's station at once" (390x664, motion reduce)

- 2026-12-23 · the #1357 change on 4c41fcdef · local fidelity run on a busy host · `clock.pauseAt: Cannot fast-forward to the past`; the whole file passed on a rerun, 60 of 60. First sighting.

## scripts/install.update-resume-1988.test.mjs:360 "install.sh --update: a `backed-up` record, read against the folder (#1988 ruling G) > the same, with the new build unhealthy after the `up`: `started` was written before the `up`, and the rollback restores the data from the record's backup"

- 2026-11-30 · local run, fix/2023-staging-tombstone d09e2c0c8, this file alone · host load average about 22, run-gate log 20261130-202811-3310453.log · `runInstall: the child was killed after its 30000ms deadline without exiting`. First sighting.
- 2026-11-30 · local run, the same commit, three tests picked with -t · host load average about 22, run-gate log 20261130-204328-3619036.log · the same kill at the 30000ms deadline. The test rerun alone on the same code passed (log 20261130-204752-3735848.log).

## scripts/install.update-resume-1988.test.mjs:844 "a resumed update that is itself killed (#1988, L) > killed during the rollback's health gate: the record stays in its own folder as `rolling-back` at step=health, and a third run, unasked, finishes putting the previous version back with no restore (ruling S)"

- 2026-11-30 · local run, fix/2023-staging-tombstone d09e2c0c8, this file alone · host load average about 22, run-gate log 20261130-202811-3310453.log · `runInstallSignalled: the child was still producing output 30000ms after it started and was killed`. Passed in the next run of the same code (log 20261130-204328-3619036.log). First sighting.

## tests/e2e/v19-document-preview.spec.ts:131 "the reader turns a multi-page document to its last page and back, by arrows and by keys" — mobile-chromium

- 2026-12-24 · dev 7c83e2a6f · nightly pipeline 8382 / smoke (job 100603) · flaky: the picture was still named "Page 2 of pages-proving.pdf" 20 s after the turn to page 3, though the foot already read page 3; passed on the in-job retry. First sighting. The foot turns at once and the picture follows when the server has drawn it; the server was cutting off previews at about 6 s in the same minute.

## scripts/install.update-rollback-1987.test.mjs "install.sh --update: a complete rollback (#1987) > runs the steps in order, each recorded first: stop, files, up --no-start, start orbit-db, restore.sh, start, the gate"

- 2026-12-24 · !1656 0601c5d6b · pipeline 8384 / test:node:install-update-rollback (job 100626, retried as job 100949) · the last record, `rolled-back`, was missing after the `health` step, in a 1156 s run on a loaded runner; the change is release text. The readiness wait before that record runs on the real clock, so a stalled machine is the likely cause; not proven. First sighting.

## scripts/repair-owner-limits-1858.test.mjs, 16 tests after one hit the hang guard

- 2026-12-24 · !1656 0601c5d6b · pipeline 8384 / test:node:repair-owner (job 100628, retried as job 100947) · the lock step with a hung grandchild: `the shim ended no call on the grandchild's marker`; the other 15 are the file refusing to start after the hang guard fired. Loaded runner. First sighting.

## test:node:install-update-resume and test:node:install-update-resume-consent (the whole part, no test failed)

- 2026-12-24 · !1656 0601c5d6b · pipeline 8384 (jobs 100624 and 100625, retried as 100898 and 100948) · each stopped at the job's 30-minute limit on a loaded runner. First sighting.


## tests/e2e/v19-first-run-door.spec.ts:149 "a fresh sign-in returned to /home meets the arrival, not the item form" — mobile-webkit

- 2026-12-24 · dev 7c83e2a6f · nightly pipeline 8382 / smoke_webkit_mobile (job 100605) · attempt 0 passed its body, then its `afterAll` (the household sweep) hit its 60 s limit with a WebKit network-process crash in the log; retry 1 signed in fast but landed on `/home`, because the account `doorstep` still had attempt 0's household, which the sweep that died would have removed. Orbit was right; the test was not safe to retry. Fixed in this commit: each attempt first removes the `doorstep` account's leftover households, and names its own household per attempt. Passed on job 90121. First sighting.

## WebKit network process crash in the CI Playwright image (job 100605)

- 2026-12-24 · dev 7c83e2a6f · nightly pipeline 8382 / smoke_webkit_mobile (job 100605) · the browser log read "corrupted double-linked list ... WebKit encountered an internal error ... networkProcessCrashed" while `v19-first-run-door.spec.ts`'s `afterAll` ran (whether before or during it is not settled from the log); the job's memory peak was 9536 MiB. Not Orbit. No fix claimed. First sighting.

## web/tests/rig/clock-support.spec.js:29 "a 60 s page timer fires during waitFor" — rig-webkit-desktop

- 2026-12-24 · dev 7c83e2a6f · nightly pipeline 8382 / rig_webkit 1/4 (job 100586) · failed both attempts: the real time was 28.97 s and 24.78 s against the test's bound of 15 s. `waitFor` makes one evaluate and one `fastForward(120)` per 120 ms of page time (500 round trips); in attempt 0 the fast-forwards alone took 17.9 s, six of them stalling 1.5-2.2 s. Green runs took 5.7 s (job 90483) and 10.3 s (job 90102). A blank page, no Orbit involved. No fix claimed. First sighting.

## web/tests/rig/clock-support.spec.js:55 and :144 — rig-webkit-desktop

- 2026-12-24 · dev 7c83e2a6f · nightly pipeline 8382 / rig_webkit 1/4 (job 100586) · flaky: :55 took 49.6 s against a bound of 45 s, :144 took 49.97 s against 45 s; both passed on the in-job retry (38.7 s and 43.1 s). The same round-trip cost as the :29 sighting on a loaded runner. No fix claimed. First sighting.

## web/tests/rig/archive-card-1354.spec.js:257 — rig-webkit-desktop

- 2026-12-24 · dev 7c83e2a6f · nightly pipeline 8382 / rig_webkit 1/4 (job 100586) · flaky: "The archive could not be written" was not visible within 15 s (attempt 0 took 39.9 s); passed on the in-job retry (40.2 s). The same job was slow throughout, but whether anything beyond load is involved is not settled. No fix claimed. First sighting.

## scripts/clamav-first-update.test.mjs "ClamAV first signature update before clamd starts (#1295) > still downloads the main database with no time limit, after the bounded update, when only a daily file is present"

- 2026-12-24 · !1655 feat/v0314 f479133e3 · pipeline 8359 / test:node:scripts (job 100298, retried as job 100538) · for `daily.cld`, the second stand-in download logged its start and never its end, so clamd's stand-in never started. The log shows about 7 s around this test where its neighbours took under 1 s, which fits the helper's own 6 s limit ending the script on a loaded runner; not proven, since the test does not print how the script ended. The change touches neither the file nor the entrypoint. First sighting.

## tests/unit/contract-types-1357.test.mjs "the type check catches a broken fixture (#1357) > refuses a missing field, an extra field, a wrong type, lifecycle "stored" and null for an optional field; accepts the good value"

- 2026-12-25 · !1663 ffa1c53cf · pipeline 8578 / test:node:unit (job 102873, retried as job 102929) · `Test timed out in 90000ms` on a loaded runner; the whole file took 95 s, against 48 s on the retry and 31 to 32 s in the two runs before (jobs 102773 and 102837). It runs the TypeScript checker, so its time follows the processor. First sighting.

## tests/e2e/v19-upload-limit.spec.ts:53 "an administrator lowers the upload limit, an over-limit upload is refused, and the default comes back"

- 2026-12-25 · dev 617cadf69 · nightly pipeline 8575 / smoke (job 102805) · failed both attempts: "Set by an admin" still shown at :93 after 5000ms, on a loaded runner. First sighting.
- 2026-12-26 · !1667 217e9cd02 · pipeline 8633 / smoke (job 103415, retried as job 103630, green) · the same at :93; on the in-job retry the test's own 120 s ran out during the clean-up, the runner at load 40 to 80 on 32 cores. Second sighting.

## tests/e2e/v19-document-preview.spec.ts:94 "pressing a paper opens the preview, and Esc closes it"

- 2026-12-26 · !1667 217e9cd02 · pipeline 8633 / smoke (job 103415, retried as job 103630, green) · the test's own 60 s ran out during the clean-up; passed on the in-job retry, the runner at load 40 to 80 on 32 cores. First sighting.

## upgrade_cell: [latest-1, oidc] stops at phase=oidc, provider-discovery

- 2026-12-26 · !1667 217e9cd02 · pipeline 8633 / upgrade_cell: [latest-1, oidc] (job 103420, retried as job 103632, green) · the sign-in provider's details did not arrive within the 10 s limit, so the update stopped, the runner at load 40 to 80 on 32 cores. The code that asks is the same as in v0.3.13. First sighting.

## Nightly pipeline 8673: browser jobs slow or stopped at their limit on an overloaded runner (host) (agent-infra#170)

- 2026-12-27 · dev 0003eedc5 · nightly pipeline 8673 · stopped at the job limit: screens_chromium (job 104032, 15 min), rig_chromium 1/3 and 2/3 (104016, 104017, 15 min), rig_webkit_phone 5/5 (104031, 20 min, 56 passed), backup_drill (104036, 45 min). Failed both attempts: clock-support.spec.js:29 on rig-phone and :144 on rig-desktop, sign-out-descent.spec.js:201 (narrow desk, world forced), rig local-sign-in.spec.js:106 on rig-webkit-desktop (120 s test limit), v19-first-run-door.spec.ts:149 on mobile-webkit. Failed once: sign-out-descent.spec.js:201 (wide desk, both forms), v19-importance.spec.js:252, pocket-date-sheet-1468.spec.js:93, v19-section-colour.spec.js:273 and :364, home-suggestion-drawer.spec.js:177, pocket-home-drawers.spec.js:132, household-acts-1354.spec.js:336 on rig-webkit-desktop, v19-entry.spec.ts:98 on mobile-webkit. The same tree passed its landing and promotion pipelines. film_webkit's clock-settle failure that night was the test's own fault (#2182), and pocket_measure's was real (#1894).
- 2026-12-27 · preview push def4a44eb · pipeline 8725 / screens_chromium (job 104718) · 184 passed, then stopped at the 15-minute limit; passed on retry.

## tests/e2e/no-item-type-1468.spec.ts:96 "an item with no date is added and read as a suggestion body" — desktop-chromium

- 2026-12-27 · preview push def4a44eb · pipeline 8725 / smoke (job 104722) · flaky: `expect(received).toBeDefined()`; passed on the in-job retry, the runner overloaded. First sighting.

## tests/e2e/page-csp.spec.ts:127 "every page, signed in and signed out, runs without one CSP violation, and enforces a policy" — desktop-chromium

- 2026-12-27 · preview push def4a44eb · pipeline 8725 / smoke (job 104722) · flaky: `page.waitForURL` ran out of its 20 s at sign-in; passed on the in-job retry, the runner overloaded. First sighting.

## tests/e2e/v19-create.spec.ts:37 "the create form saves a real item into the orbit" — mobile-chromium

- 2026-12-27 · preview push def4a44eb · pipeline 8725 / smoke (job 104722) · flaky: `toHaveURL` failed after the save; passed on the in-job retry, the runner overloaded. First sighting.

## tests/integration/local-sign-in.test.ts "answers seven wrong passwords alike for a real account and for an address nobody has"

- 2026-12-28 · dev 8289e4946 · weekly pipeline 8761 / test:integration:auth (job 105293, retried as 105884) · `Test timed out in 15000ms` on a loaded runner; 2.9 s locally on the same tree, where the file's 17 tests passed. First sighting.
- 2026-12-28 · !1677 fd06ff1bb · pipeline 8884 / test:integration:auth (job 107312, retried as job 107337, passed) · `Test timed out in 15000ms` again. Second sighting.

## tests/integration/provider-link-removal-mail.test.ts "mail mode: stranded members get the existing setup mail (#1676) > mails exactly the members left with no way in, once each, and leaves the others unmailed"

- 2026-12-28 · !1676 ebae283b (no product code) · pipeline 8834 / test:integration:mail-in (job 106325, retried as job 106405) · `Test timed out in 15000ms`; passed in the next pipeline (job 106470). First sighting.

## tests/e2e/v19-create.spec.ts:287 "the card and the lane show the nothing-extracted sentence, and the save attaches the photo" — mobile-chromium

- 2026-12-30 · dev 1fc3cfea5 · pipeline 8966 / smoke 1/2 (job 108898) · the sentence not shown within 20 s; on the retry the item not saved within 30 s. !1679's smoke 1/2, same product code, passed. Cause not known: no disk wait was measured in this job. First sighting.

## tests/e2e/v19-mail-sender-check.spec.ts:125 "a member sends the check email from the settings mail screen, opens the link, and the relay starts listening" — mobile-chromium

- 2026-12-30 · dev 1fc3cfea5 · pipeline 8966 / smoke 2/2 (job 108899) · `send it again` not shown within 5 s; the retry then met the half-done state. !1679's retried smoke 2/2, same product code, passed. The test database waited up to 55 s for the runner's disk in this job (#2193); possibly the cause. First sighting.

## tests/e2e/archive-slot.spec.ts:302 "two uploads from different accounts both arrive at once; a second from the same account is 429" — desktop-chromium

- 2026-12-30 · dev 1fc3cfea5 · pipeline 8966 / smoke 2/2 (job 108899) · no landing within 20 s of signing in; passed on retry. The test database waited up to 55 s for the runner's disk in this job (#2193); possibly the cause. First sighting.

## tests/e2e/v19-arrival.spec.ts:147 "the newcomer's arrival: the climb, the labelled sky, the real count, the question" — desktop-chromium

- 2026-12-30 · dev 1fc3cfea5 · pipeline 8966 / smoke 2/2 (job 108899) · still counting after 5 s; passed on retry. The test database waited up to 55 s for the runner's disk in this job (#2193); possibly the cause. First sighting.

## tests/e2e/v19-document-preview.spec.ts:208 "the preview's pager turns a multi-page document in place, and the reader opens on its page" — mobile-chromium

- 2026-12-30 · dev 1fc3cfea5 · pipeline 8966 / smoke 2/2 (job 108899) · page 2 not shown within 20 s; passed on retry. The test database waited up to 55 s for the runner's disk in this job (#2193); possibly the cause. First sighting.

## src/server/http/address-attempts.test.ts "when every key is banned, or every key has an attempt in progress (#2173) > 4096 banned keys and one more failing key: size stays 4096 and the ban that was ending soonest is gone"

- 2026-12-30 · !1679 53061b11a · pipeline 8992 / test:node:server (job 109240, retried as 109249) · went over its 15 s limit (409,600 calls, 5 s on a quiet machine); passed on retry. The longer limit is commit 1bf7e7b2e and lands with #2195. First sighting.

## tests/integration/local-sign-in.test.ts "local sign-in (ADR-0023 §4) > answers seven wrong passwords alike for a real account and for an address nobody has"

- 2026-12-30 · !1684 74ba99ec2 (docs and one unit test's limit) · pipeline 9005 / test:integration:auth (job 109564, retried as 109571) · `Test timed out in 15000ms`: 15 sign-ins, each a slow password check, on a loaded runner; passed on retry, in a job that took half as long. First sighting.
