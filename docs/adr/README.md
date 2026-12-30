# Architecture decision records

ADRs record durable decisions that affect more than one part of the system,
and their consequences. Issues track delivery work; ADRs do not contain
changing implementation status.

## Governance

- New or materially revised ADRs are reviewed and accepted by the repository
  owner under the working model in the repository `AGENTS.md`.
- Use the next four-digit number and a short lowercase filename.
- State the context, decision, consequences, alternatives, and which older
  decision (if any) this one replaces.
- Do not rewrite accepted history to make an old decision appear current.
  Supersede it with a new ADR.

## Working notes

[`docs/adr-notes/`](../adr-notes/) holds design notes and recorded parameters that
are not ADRs. For example, [#1391: twelve sections](../adr-notes/1391-twelve-sections.md).

## Index

- [ADR-0001: Self-hosted single-instance deployment](0001-self-hosted-single-instance.md)
- [ADR-0002: Evidence-driven delivery and immutable promotion](0002-evidence-driven-delivery.md)
- [ADR-0003: Protected preview lane and stable promotion](0003-gitflow-preview-and-stable-channels.md)
- [ADR-0004: Supported upgrades and recoverable restore](0004-supported-upgrades-and-recoverable-restore.md)
- [ADR-0005: Private reviewed ingestion and mailbox staging](0005-reviewed-ingestion-and-mailbox-staging.md)
- [ADR-0006: Online-authoritative private workspace](0006-online-authoritative-private-workspace.md)
- [ADR-0007: Dual-pipeline agent governance](0007-dual-pipeline-agent-governance.md)
- [ADR-0008: Installer-resolved release digests](0008-installer-resolved-release-digests.md)
- [ADR-0009: Sol-governed, capability-routed implementation](0009-capability-routed-implementation.md)
- [ADR-0010: Outage-recoverable document scanning](0010-outage-recoverable-document-scanning.md)
- [ADR-0011: Operator experience as product, single-reviewer governance](0011-operator-experience-as-product.md)
- [ADR-0012: The front end leaves React for SvelteKit](0012-front-end-leaves-react.md)
- [ADR-0013: Maintenance mode state, interception and 503 semantics](0013-maintenance-mode-state-and-interception.md)
- [ADR-0014: Repair mode — diagnosis, planning and safe execution](0014-repair-mode-diagnosis-planning-and-execution.md)
- [ADR-0015: Operator recovery packaging and the meaning of "end"](0015-operator-recovery-packaging-and-end-semantics.md)
- [ADR-0016: The supported-install floor is v1.3.0](0016-release-identity-and-installer-era-boundary.md) (Accepted; amended 2026-10-04: the floor is v0.3.0 and v1.0.0 to v1.2.0 are retracted)
- [ADR-0017: Mail-in credential ownership and per-user relays](0017-mail-in-credential-ownership-and-per-user-relay.md)
- [ADR-0018: The engine is a library, `orbit-web` links it, adapter-node ships it](0018-engine-library-and-adapter-node-packaging.md)
- [ADR-0019: Deployment assets ship inside the image](0019-deployment-assets-ship-inside-the-image.md)
- [ADR-0020: Validation evidence is a cosign attestation binding digest and policy version; publication only consumes it](0020-validation-evidence-binds-digest-and-policy.md) (an attestation is a signed proof record about one exact image)
- [ADR-0021: Local passwords are hashed with Argon2id via `@node-rs/argon2`](0021-local-password-hashing-argon2id.md) (Proposed)
- [ADR-0022: The instance is claimed with a code printed once in the container's own log, and a lost administrator is recovered from the deployment host](0022-bootstrap-claim-and-lost-administrator-recovery.md) (Proposed)
- [ADR-0023: One user, two optional sign-in methods; OIDC self-registers, local is administrator-created, sensitive actions always re-challenge](0023-registration-linking-and-recent-authentication.md) (Proposed; OIDC is sign-in through an outside identity provider)
- [ADR-0024: Tier 1 metadata encrypts under one per-household DEK beneath the existing KEK, with a derived per-household blind index](0024-tiered-metadata-encryption.md) (Accepted; each household's data has its own key, itself protected by the master key, and a blind index lets exact-match lookups work without decrypting)
- [ADR-0025: Model extraction is a schema-bound, evidence-grounded proposer on a fixed internal endpoint, gated by a hold-out corpus](0025-local-model-extraction.md) (Accepted; §4 amended 2026-09-10)
- [ADR-0026: Extraction finds every candidate, tags each with the label beside it, then chooses per field](0026-extraction-sieves-tags-then-chooses.md) (Accepted)
- [ADR-0027: Every password sign-in is completed by an emailed approval link](0027-email-second-factor.md) (Accepted)
- [ADR-0028: CI job reuse is keyed on the artefact under test, not on a guess at its inputs](0028-ci-reuse-keyed-on-tested-artefact.md) (Accepted)
- [ADR-0029: One extraction queue, one job at a time, turns by who is waiting; the GPU is observed, never declared](0029-model-allocation.md) (Accepted)
- [ADR-0030: Every document takes the queue; the upload form keeps a quick rules-only read as the lesser choice](0030-one-route-in-with-a-quick-rules-read.md) (Accepted)
- [ADR-0031: The launcher is built from a pinned tag, signed with the image as one manifest, and shipped with each Orbit release](0031-signed-launcher-shipped-with-orbit.md) (Accepted; design details proposed)
- [ADR-0032: TypeScript is the engine; bash is the thin Docker shell](0032-typescript-engine-bash-docker-shell.md) (Accepted)
- [ADR-0033: Uploaded PDFs and images are kept safe the way established document systems do it, not by a checker of our own](0033-document-safety-standard-patterns.md) (Accepted)
- [ADR-0034: The engine owns every rule; the browser sends intent and shows refusals](0034-engine-owns-every-rule.md) (Accepted)
- [ADR-0035: The engine serves its own API; the web app is a client of it, sign-in included](0035-engine-serves-its-own-api.md) (Accepted)
- [ADR-0036: The Orbit family is one project in four repositories; act across them without asking](0036-the-orbit-family-is-one-project.md) (Accepted)
- [ADR-0037: Non-commercial data and dependencies are acceptable in Orbit](0037-non-commercial-data-and-dependencies-acceptable.md) (Accepted)
- [ADR-0038: The PDF structure check opens the file in a memory-capped, killable worker](0038-pdf-structure-check-in-a-sandboxed-worker.md) (Proposed; amends ADR-0033 item 3)
- [ADR-0039: Three test runners, and every check lives in the cheapest one that proves it](0039-three-test-runners-cheapest-that-proves-it.md) (Accepted, 2026-11-01; #1517)
- [ADR-0040: The upgrade matrix installs the old version fresh in every cell, and covers exactly the releases the installer allows](0040-upgrade-matrix-fresh-install-per-cell.md) (Accepted, 2026-11-03; #1647)
- [ADR-0041: The primary administrator removes a sign-in provider's links in one step, and everyone left with no password is mailed the existing setup link](0041-provider-removal-and-bulk-recovery.md) (Accepted, 2026-11-04; #1676)
- [ADR-0042: A delivery push stands on trusted passes of the same work; only what changed runs again](0042-delivery-push-stands-on-trusted-passes.md) (Proposed; supersedes part of ADR-0028, amends ADR-0020; #1546)
- [ADR-0043: One layout switch: 840 px wide, 480 px tall](0043-one-layout-switch.md) (Accepted, 2026-11-05; #1382)
- [ADR-0044: An item has no type; its schedule follows from its date and its repeat](0044-an-item-has-no-type.md) (Accepted, 2026-11-05; amends ADR-0034 decision 2; #1466, #1468)
- [ADR-0045: The portable archive is a stream of independently authenticated segments, imported by staging every document and switching once](0045-portable-archive-v2-streamed-segments.md) (Proposed, 2026-11-07; #1390)
- [ADR-0046: PDF checks and page draws run poppler in a kernel-limited child; page previews are drawn once and kept encrypted](0046-poppler-renderer-and-kept-previews.md) (Accepted, 2026-11-07; supersedes in part ADR-0038, amends ADR-0033; #1436, #1433)
- [ADR-0047: The household export is a leased background job; its key is wrapped under the instance KEK for the job's life](0047-household-export-leased-background-job.md) (Accepted, 2026-11-25; amends ADR-0045; #1774)
- [ADR-0048: An error says what Orbit saw](0048-an-error-says-what-orbit-saw.md) (Accepted, 2026-11-27; #1384, #1978)
- [ADR-0049: An update is a checkpointed transaction: it takes a verified backup, checks the new version's health and puts the old version back on failure](0049-update-is-a-checkpointed-transaction.md) (Proposed, 2026-11-28; amends ADR-0004 and #1518's roll-forward rule; #1573, #1984-#1989)
- [ADR-0050: The readiness check accepts an earlier green browser run when the change cannot reach the browsers](0050-readiness-accepts-earlier-browser-run.md) (Accepted, 2026-11-27; amends ADR-0042 section 6; #1953; decision 2 amended by ADR-0051)
- [ADR-0051: The readiness check also accepts a merged landing's pipeline for the relaxed browser match](0051-readiness-accepts-release-landing-pipeline.md) (Accepted, 2026-12-20; amends ADR-0050 decision 2; #2122)
- [ADR-0052: Orbit's tests run in CI as named chunks whose inputs are generated](0052-ci-test-chunks.md) (Accepted, 2026-12-21; follows ai/agent-infra's CI chunks decision; #2128)
- [ADR-0053: An upgrade cell may stand on an earlier pass with the same inputs, checked against GitLab's own job](0053-upgrade-cells-stand-on-earlier-pass.md) (Accepted, 2026-12-24; replaces ADR-0040 decision 7 and owner decisions 59a and 60a; amends ADR-0028 and ADR-0020 for these cells; #2152)
- [ADR-0054: Password attempts are limited by network address, behind a named proxy](0054-address-limits-behind-a-named-proxy.md) (Proposed, 2026-12-24; reverses in part ADR-0022 and ADR-0023; #2173, #1194)
- [ADR-0055: A member can reset a forgotten password by email](0055-reset-a-forgotten-password-by-email.md) (Accepted, 2026-12-29; reverses a rejected alternative in ADR-0023 and ADR-0041; #2172)
