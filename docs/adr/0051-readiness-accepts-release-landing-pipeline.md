# ADR-0051: The readiness check also accepts a merged landing's pipeline for the relaxed browser match

**Status:** Accepted (owner 99c and 100a on #2122, 2026-12-20; design note
89741)
**Date:** 2026-12-20
**Amends:** [ADR-0050](0050-readiness-accepts-earlier-browser-run.md)
decision 2 (whose runs count for the relaxed match)
**Relates to:** [ADR-0028](0028-ci-reuse-keyed-on-tested-artefact.md) (reuse
keyed on the tested artefact); [ADR-0042](0042-delivery-push-stands-on-trusted-passes.md)
section 1 (a merge-request pipeline runs the branch's own CI file); #2122,
#2124, #2128

## Context

Before the `dev` -> `preview` promotion opens, `slow-gates-green` wants
`screens_chromium` and `smoke` green on a `dev` pipeline with the source tree,
or, under ADR-0050, on an earlier one whose tree differs only in paths the
browsers cannot reach. No merge request into `dev` ran either job, so the
evidence was always the nightly or a separate browser run on `dev`: about
three and a half hours of wall time, most of it repeating `classify`, the
`fast` shards and `build_image`, before a promotion could open.

#2122 makes the release landing run the two jobs. Interim, until the #2128
chunk skipping is live: a merge request into `dev` whose description has a
`Cut: release` line (RE2 `(^|\n)Cut: release(\s|$)`, with no inline flag; `\b` would also take
`Cut: release-notes`), or whose description GitLab cut off at 2,700
characters, runs `smoke` and `screens_chromium` for real on its own tree. The
rule sets `ORBIT_BROWSER_EVIDENCE=true` on `build_image`, `smoke` and
`screens_chromium` only, and with it those jobs pass the lane, system,
`ORBIT_E2E` and `ORBIT_WEB` skips; the nightly lanes still stop them.

The exact-tree match already takes a merge-request pipeline into `dev` (the
project merges with a merge commit after a forced rebase, so the merged
commit has the landing's tree). The relaxed match did not: ADR-0050 decision
2 read pipelines on ref `dev` only. A docs-only change after the landing
would therefore still have cost a browser run.

## Decision

1. **The relaxed match also takes a merge-request pipeline into `dev` whose
   commit is an ancestor of the source commit** (`git merge-base
   --is-ancestor`). This replaces ADR-0050 decision 2's "only pipelines on ref
   `dev`". The ancestor test keeps out branches that never reached the source.
   A pipeline that fails it, or whose commit the checkout lacks (no ancestor
   it can show), is passed over silently, as a merge-request pipeline was
   before: it is neither `rejected` nor `unread`.
2. **Everything after that is ADR-0050 unchanged**: the 7-day window, every
   differing path browser-unreachable, a reaching path recorded as `rejected`,
   the newest qualifying pipeline deciding red or green (a red landing newer
   than a green nightly is reported red), and #2124's log check (a gate job
   that printed `skipped: ` is no evidence; one that stood on an earlier run
   of the same key is).
3. **Why a branch's own CI file is safe here.** ADR-0050 left merge-request
   pipelines out because they run the branch's CI file. For the relaxed match
   every differing path must be unreachable, and `.gitlab-ci.yml` and
   `scripts/ci/**` are in no unreachable class (ADR-0050 decision 5), so an
   accepted pipeline ran the same pipeline definition as the source tree.
4. **Both lists are read back over the whole window**: pages of 100, until a
   page holds a pipeline older than 7 days, at most 200 pipelines per list.
   One page of 40 reached back as little as four days in a busy week.
5. **The messages name the route.** The unproven text adds "or put `Cut:
   release` on the landing"; the relaxed success text says "merge request
   pipeline into dev" when that is the evidence.

The pattern is build once, promote what was tested: evidence keyed on the
tested tree, the stance of ADR-0028.

## Consequences

- A promotion that follows a release landing opens without a separate browser
  run, and so does one whose only changes since that landing are
  browser-unreachable.
- A release landing costs about 37 more runner minutes (`smoke` 30,
  `screens_chromium` 7), and so does a long non-release landing whose
  description is cut off: any doubt gives run.
- A red `smoke` on the release landing fails its pipeline and blocks the
  merge, so browser failures are met before `preview`, not on it.
- The `preview` push is unchanged: it still runs or reuses each job by its own
  key (ADR-0042).
- The rule comes off when #2128 is live; this ADR's readiness change does not
  depend on it and stays.

## Alternatives considered

- **Every landing into `dev` runs the two jobs.** No line to forget, at about
  37 runner minutes and 30 to 40 minutes of wall time on every landing (16
  landings for about two promotions in three weeks). Switching later is one
  rule.
- **A `ci: browsers` label.** The design note's first form; replaced by the
  `Cut: release` line the release landing already carries (owner, #2122).
- **Reuse `ci: acceptance`.** It adds the WebKit suites and forces every axis,
  about an hour more than the evidence needs.
- **Keep ADR-0050 decision 2.** Safe, and a docs-only change after the landing
  costs a browser run before the promotion.
