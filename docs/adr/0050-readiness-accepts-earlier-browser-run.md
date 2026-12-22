# ADR-0050: The readiness check accepts an earlier green browser run when the change cannot reach the browsers

**Status:** Accepted (owner 95a on #1953, 2026-11-24, with the compose rule as
the owner's requirement; the path classes are the design ruling of 2026-11-27
on #1953 and the owner can overrule any of them)
**Date:** 2026-11-27
**Amends:** [ADR-0042](0042-delivery-push-stands-on-trusted-passes.md) section 6
(what the readiness check accepts before a promotion opens)
**Amended by:** [ADR-0051](0051-readiness-accepts-release-landing-pipeline.md)
(decision 2, #2122)
**Relates to:** [ADR-0028](0028-ci-reuse-keyed-on-tested-artefact.md) (allowlist
stance: a forgotten entry costs a rerun, never a missed test); #1953, #1546,
#1741, #1980, #1996

## Context

Before the owner may open the `dev` -> `preview` promotion, the
`slow-gates-green` readiness check wants `screens_chromium`, `smoke`, the
`fast` shards and `fast_coverage` green on a `dev` pipeline whose commit has
exactly the source branch's tree. Any change at all, a docs line or a policy
file, therefore cost a new browser run on `dev`, which is about an hour of
shared runner time, before the promotion could open.

The check is a prediction, not the evidence. The `preview` push is the one
full run (ADR-0042); it reruns or reuses each job by its own reuse key
whatever this check said. So loosening the check skips no test on the
release. It removes the extra `dev` browser run.

## Decision

The pattern is affected-paths test selection (test impact analysis) with a
conservative allowlist that falls back to a full run: the family of Bazel's
reverse dependencies and Nx "affected", and the shape
`scripts/classify-changed-paths.mjs` already has for the merge-request lanes.
One departure: the map is by path class, not by a dependency graph, because
the browser gates' inputs span an image build, a compose stack and a web
build, with no single graph to ask. Tests check each class against the build's
own inputs instead (below).

1. **Two kinds of gate, judged separately.** The browser gates
   (`screens_chromium`, `smoke`) may stand on an earlier `dev` pipeline when
   every path that differs between its tree and the source tree is
   browser-unreachable. The fast gates (`fast`, `fast_coverage`) need the
   exact tree, as before: those suites read the pipeline file, the CI scripts
   and many docs, so no class is honestly out of their reach.
2. **Whose runs count.** For the relaxed match, only pipelines on ref `dev`,
   created within `EVIDENCE_WINDOW_DAYS` (7). A merge-request pipeline runs
   the branch's own CI file and counts only for the exact-tree match, as
   before. *Amended by [ADR-0051](0051-readiness-accepts-release-landing-pipeline.md)
   (#2122): a merge-request pipeline into `dev` whose commit is an ancestor of
   the source now counts for the relaxed match too.*
3. **The newest qualifying pipeline decides, green or red.** A red one is
   reported with "fix it on dev"; the check never looks past it for an older
   green one.
4. **The diff comes from git** (`git diff --no-renames --name-only`), so a
   rename is judged as both its old and its new path. A candidate whose
   commit is not in the checkout is neither fetched nor passed over: the
   search for browser evidence stops there and the check fails, naming it
   (fail closed).
5. **One map**, `browserUnreachable` in `scripts/classify-changed-paths.mjs`.
   A path is unreachable only when it matches a named class:
   `docs/**`; `*.md` at the root; `.agents/reviews/**/*.md`; `.github/**`;
   `.gitleaksignore`; `.private-details-allow.toml`; `.gitignore`;
   `.gitattributes`; `LICENSE`; `renovate.json`; `scripts/*.test.mjs`;
   `src/**/*.test.*`; and `docker-compose.yml` under the per-service rule.
   Everything else reaches. Fast risk in the lane classifier is not the test:
   `supply-chain/licence-policy.yml` runs nothing, yet it ships in the image
   and feeds the About screen that `smoke` opens, so it reaches.
6. **`docker-compose.yml` is judged per service** (owner, 2026-11-24). A
   change confined to services the CI stacks never start does not reach: the
   service carries a `profiles:` list with no entry in `CI_COMPOSE_PROFILES`,
   no other service names it (under `depends_on` or anywhere else in its
   block), and no compose file CI uses names it. Text outside
   the service blocks, an anchor, an alias, a merge key, `extends:`,
   `include:` or any shape the small line reader is not sure of makes the
   whole file reach.
7. **Doubt reaches.** An empty list, an odd path, an unknown directory, a
   parser doubt: each means a new browser run, never a pass.
8. **The message names the evidence**: the pipeline accepted, the commit it
   ran, and every path judged unreachable.

### How the map is kept honest

Three tests in `fast`, which runs on every merge request and on the promotion:

- every class is excluded by `.dockerignore` or named by no `COPY` line of
  the runtime stage;
- no code line in what the browsers run (`web/`, `tests/e2e/`, `src/`,
  `drizzle/`, the scripts the image carries, the compose files CI uses) names
  a path in a class. The test holds a short list of named exceptions, each
  with its reason: messages that tell the operator which docs page to read,
  the hand-run tool that writes the docs pictures, and one test fixture. A
  mention outside the list fails, and so does an exception that no longer
  matches anything;
- the list of classes is pinned, and the profile set is checked against the
  `COMPOSE_PROFILES=` and `--profile` values used by the CI scripts that
  start a stack (a script that only asks Compose to print the resolved file
  starts nothing and is left out).

## Consequences

- A promotion whose only changes since the last green browser run are docs,
  audit records, the vulnerability policy under `.github/` or unit tests
  opens without a new browser run on `dev`.
- `docker-compose.yml` ships inside the image, so a re-pin of a never-started
  service still changes the image and the `preview` push still reruns
  `smoke`. This decision removes the extra `dev` run, not that one (#1996,
  #1980).
- The merge-request lane choice is unchanged: `docker-compose.yml` stays a
  system-risk path there, because `acceptance` and `launcher_install_compat`
  install from it.
- A class that is wrong lets a promotion open on a stale browser pass; the
  `preview` push still runs or reuses each job by its own key, so the release
  itself is not judged by this map.

## Alternatives considered

- **Keep the exact-tree rule.** Safe, and costs an hour of browser run per
  docs-only change before every promotion.
- **Reuse `pathRisk === "fast"`.** Rejected: it answers "does this run
  code", not "can the browsers see it" (the licence policy is the counter
  example).
- **A real dependency graph.** No single graph covers the image build, the
  compose stack and the web build; the three honesty tests stand in for it.
- **A YAML library for the compose rule.** A new dependency for one file; the
  line reader fails closed instead.
