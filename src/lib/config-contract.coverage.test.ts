import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { ALLOWED_KEYS } from "./config-contract";

// Every environment key the application reads anywhere must be documented
// in the configuration contract (#292): an undocumented key is invisible
// configuration. Non-contract keys the platform or tooling own are listed
// explicitly, never silently.

const srcRoot = fileURLToPath(new URL("..", import.meta.url));

const PLATFORM_KEYS = new Set([
  // Node/Next platform and test-harness keys — not deployment configuration.
  "NODE_ENV",
  "NEXT_RUNTIME",
  "NEXT_PHASE",
  "NO_COLOR",
  "TERM",
  "CI",
  "ORBIT_TEST_COVERAGE",
  "PLAYWRIGHT_BASE_URL",
  "ORBIT_ACCEPTANCE_OIDC",
  "ORBIT_SKIP_E2E",
  // The process search path: the PDF sandbox finds pdfinfo and pdftoppm on
  // it, then hands the child an empty environment (#1436 D1). An operating
  // system key, not Orbit configuration.
  "PATH",
  // The fixture harness (#451, #410 §15). Deliberately NOT in the deployment
  // contract: it is a harness toggle for the fidelity gate and `vite dev`, and
  // a production build that finds it set refuses to start (#773). Documenting
  // it as configuration would invite an operator to set the one variable the
  // startup check exists to refuse. It reaches src/ only because that check
  // reads it.
  "ORBIT_FIXTURES",
  // CLI-invocation-only operational toggles (issue #296 slice 4,
  // src/cli/orbit.ts) — never written to .env-orbit, so out of the
  // deployment configuration contract entirely, mirroring the Bash
  // scripts' own non-contract operational env vars (e.g. restore.sh's
  // ORBIT_NONINTERACTIVE_RESTORE, configure.sh's ORBIT_CONFIGURE_PROMPTS).
  // ORBIT_RECOVERY_PROMPTS=machine switches orbit backup/restore/export-
  // recovery-bundle/import-recovery-bundle's passphrase/confirmation
  // prompts to the machine-readable line grammar (docs/engine-events.md,
  // "Machine prompts"); ORBIT_NONINTERACTIVE_RESTORE=true is required
  // alongside `orbit restore --yes` for unattended restore (guarantee #46).
  "ORBIT_RECOVERY_PROMPTS",
  "ORBIT_NONINTERACTIVE_RESTORE",
  // #2014: ORBIT_RESTORE_CLAIM=yes, set for one `orbit restore` run (restore.sh
  // and the backup scripts forward it), claims a restore journal that names no
  // install. Same per-run scope as ORBIT_NONINTERACTIVE_RESTORE; documented in
  // docs/upgrades-and-backups.md and ADR-0014, never written to .env-orbit.
  "ORBIT_RESTORE_CLAIM",
  // The recovery-bundle scripts' test mode (answers as plain lines on
  // standard input), which the shells forward to the engine since #1211.
  "ORBIT_RECOVERY_TEST_MODE",
  // orbit configure's own machine-prompt/scripted-guided-init toggles
  // (issue #294, src/cli/orbit.ts / src/lib/configure-engine.ts), mirroring
  // configure.sh's own identically-named, identically-scoped environment
  // variables (configure.sh's guided_init dispatch): never written to
  // .env-orbit, so out of the deployment configuration contract entirely,
  // same reasoning as ORBIT_RECOVERY_PROMPTS above.
  "ORBIT_CONFIGURE_PROMPTS",
  "ORBIT_CONFIGURE_APP_URL",
  "ORBIT_CONFIGURE_OIDC_ISSUER",
  "ORBIT_CONFIGURE_OIDC_CLIENT_ID",
  // O1-F1: the local/oidc guided-init auth-mode switch, same scope and the
  // same never-written-to-.env-orbit reasoning as its three siblings above.
  "ORBIT_CONFIGURE_AUTH_MODE",
  // The installer's own marker that its ORBIT_IMAGE was checked (configure.sh's
  // persist_orbit_image, forwarded to the engine by run_engine): set by
  // install.sh alone, never by a person, never written to .env-orbit.
  "ORBIT_CONFIGURE_TRUST_ORBIT_IMAGE",
  // What install.sh hands the install engine it runs as a one-off (#1212,
  // src/cli/orbit.ts commandInstallOrUpdate): its Docker facts, its plain
  // mode, whether it passed a terminal through, the seconds already spent,
  // and (tests only) where the bundled assets are. Set by the shell alone,
  // never by a person, never written to .env-orbit.
  "ORBIT_INSTALL_HOST_FACTS",
  "ORBIT_INSTALLER_PLAIN",
  "ORBIT_INSTALL_INTERACTIVE",
  "ORBIT_INSTALLER_ELAPSED",
  "ORBIT_INSTALL_TEST_ASSETS_ROOT",
  "ORBIT_INSTALL_TEST_HARD_INTERRUPT_STAGE",
  // The launcher's profile request for a fresh install without a terminal
  // (#1504, docs/engine-events.md "Profile request (v0)"): forwarded by
  // install.sh by name, read once by the engine, never written to .env-orbit
  // itself (the profile it selects is, as COMPOSE_PROFILES and TIKA_URL).
  "ORBIT_INSTALL_PROFILE",
  // The launcher's scanner request for a fresh install without a terminal
  // (#1170, docs/engine-events.md): `on` or `off`, read like
  // ORBIT_INSTALL_PROFILE on a fresh install only. Ignored on an update,
  // where .env-orbit's DOCUMENT_SCAN_MODE stands. Never written to
  // .env-orbit itself.
  "ORBIT_INSTALL_SCANNER",
  // The operator's answer for an update from a moved folder (#1576): `recreate`. Never written to .env-orbit.
  "ORBIT_INSTALL_FOLDER_MOVED",
  // The update's backup folder as a host path, which install.sh resolves and passes to the engine for its review and plan (#1984). Never written to .env-orbit.
  "ORBIT_INSTALL_BACKUP_DIR",
  // The backup's three room figures (#1986), which install.sh measures and passes to the plan and apply runs. Never written to .env-orbit.
  "ORBIT_INSTALL_BACKUP_NEEDS",
  "ORBIT_INSTALL_BACKUP_FREE",
  "ORBIT_INSTALL_BACKUP_ROLLBACK_NEEDS",
  // What the update's plan run saw, passed by install.sh to the apply run, which refuses when the folder no longer matches (#1984). Never written to .env-orbit.
  "ORBIT_INSTALL_PLANNED_FROM_VERSION",
  "ORBIT_INSTALL_PLANNED_FROM_DIGEST",
  "ORBIT_INSTALL_PLANNED_TO_DIGEST",
  "ORBIT_INSTALL_PLANNED_FOLDER",
  // The deployment's profile and scanner when the update was planned (#1998): the apply run refuses when either differs now. Never written to .env-orbit.
  "ORBIT_INSTALL_PLANNED_FROM_PROFILE",
  "ORBIT_INSTALL_PLANNED_FROM_SCANNER",
  // A resumed update's plan run (#1988): install.sh alone sets these, from its reading of the update record, for that
  // run only (RESUME_STAGING for a plan-only run). Never written to .env-orbit.
  "ORBIT_INSTALL_RESUME_FROM_VERSION",
  "ORBIT_INSTALL_RESUME_FROM_DIGEST",
  "ORBIT_INSTALL_RESUME_BACKUP",
  "ORBIT_INSTALL_RESUME_BACKUP_TAKEN",
  // The backup's host zone as `+HHMM` or `-HHMM`, so the resume review shows the host's wall time (#1990). Set by install.sh alone; optional.
  "ORBIT_INSTALL_RESUME_BACKUP_ZONE",
  "ORBIT_INSTALL_RESUME_STAGING",
  // The forward run out of an unfinished update (#2028): install.sh alone sets it, to 1, for its engine runs. Never
  // written to .env-orbit.
  "ORBIT_INSTALL_FORWARD",
  // A test stop point inside the engine's copy of the originals (#1988 ruling Q), as the other ORBIT_INSTALL_TEST_*
  // keys: tests only; install.sh never passes it.
  "ORBIT_INSTALL_TEST_STOP_IN_COPY",
  // A test stop point between the rename of the copy of the originals and its completion sign (#2010), as above.
  "ORBIT_INSTALL_TEST_STOP_BEFORE_SIGN",
  // Where an update's apply run keeps the previous files, relative to the deployment folder (#1985). Set by install.sh alone; never written to .env-orbit.
  "ORBIT_INSTALL_UPDATE_FILES_DIR",
  // A Configure plan's answers, which install.sh sets for the apply run only (#1998): the profile (standard or processing) and the scanner (on or off). Read only with --planned; never written to .env-orbit.
  "ORBIT_INSTALL_CONFIGURE_PROFILE",
  "ORBIT_INSTALL_CONFIGURE_SCANNER",
  // install.sh found the database not running before the plan run (#1998): Configure is refused for it before any question. Never written to .env-orbit.
  "ORBIT_INSTALL_DATABASE_DOWN",
  // Release metadata baked into the image at build time (Dockerfile's
  // runner stage, from the ORBIT_VERSION/ORBIT_REVISION/ORBIT_CHANNEL
  // ARGs), read back by GET /api/admin/health (#1000,
  // src/server/admin-health.ts). Never written to .env-orbit and never
  // operator-set, the same reasoning as NODE_ENV above.
  "ORBIT_VERSION",
  "ORBIT_CHANNEL",
  "ORBIT_REVISION",
  // The archive upload's stall limit (#1326). Only tests shorten it. It was
  // read in web/, which this scan does not cover, until the upload helper
  // moved into the engine; it has never been offered to operators.
  "ORBIT_ARCHIVE_BODY_STALL_MS",
]);

// Walks all of src/ (#2128).
// chunk-inputs: **
function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) out.push(...sourceFiles(path));
    else if (/\.(ts|tsx)$/.test(entry) && !/\.test\./.test(entry)) out.push(path);
  }
  return out;
}

function envKeysIn(content: string): Set<string> {
  const keys = new Set<string>();
  for (const match of content.matchAll(
    /(?:process\.env|environment)(?:\.([A-Z][A-Z0-9_]+)|\[["']([A-Z][A-Z0-9_]+)["']\])/g,
  )) {
    keys.add(match[1] ?? match[2]);
  }
  return keys;
}

describe("configuration contract coverage (#292)", () => {
  it("documents every environment key the application reads", () => {
    const undocumented: string[] = [];
    for (const file of sourceFiles(srcRoot)) {
      for (const key of envKeysIn(readFileSync(file, "utf8"))) {
        if (
          !(ALLOWED_KEYS as readonly string[]).includes(key) &&
          !(ALLOWED_KEYS as readonly string[]).includes(key.replace(/_FILE$/, "")) &&
          !PLATFORM_KEYS.has(key)
        ) {
          undocumented.push(`${file.replace(srcRoot, "src/")}: ${key}`);
        }
      }
    }
    expect(undocumented).toEqual([]);
  });
});
