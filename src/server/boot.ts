/**
 * Reports whether a required malware scanner is actually reachable.
 *
 * Scanning is fail-closed, so a required-but-absent scanner blocks every upload.
 * Surfacing that at startup turns a silent per-upload failure into one
 * actionable condition. It deliberately does not stop the process: document
 * operations fail closed while the rest of the application stays available.
 */
const SCANNER_STARTUP_WINDOW_MS = 180_000;
const SCANNER_READINESS_RETRY_INTERVAL_MS = 5_000;
/** How long the claim notice waits for the start-up reports: well past a healthy answer, and a third of the scanner ping's 30 s limit, so a hung report delays the link, never withholds it (#1450). */
export const STARTUP_REPORTS_WAIT_MS = 10_000;

/** Resolves when every report has settled or `waitMs` has passed, whichever is first; never rejects. */
export async function settleWithin(reports: Promise<unknown>[], waitMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const bound = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, waitMs);
    timer.unref?.();
  });
  try {
    await Promise.race([Promise.allSettled(reports), bound]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Where migrations are read from -- the one resolver both the running boot
 * and the documented manual `pnpm db:migrate` (`src/db/migrate.ts`) call, so
 * the two can never validate or apply a different set from each other
 * (#1151 A4-Q2). Boot honoured `DRIZZLE_MIGRATIONS_PATH` already; the manual
 * command used to hard-code `"drizzle"` regardless.
 */
export function resolveMigrationsFolder(environment: NodeJS.ProcessEnv = process.env): string {
  return environment.DRIZZLE_MIGRATIONS_PATH ?? "drizzle";
}

/**
 * What the operator needs when `migrate()` throws (#1151 A4-R1): never the
 * raw driver message, which can embed table or column text and, depending on
 * the failure, a connection string -- but the two safe facts that actually
 * say which migration and what kind of failure. `nextTag` is the first
 * migration this database's own journal has not recorded yet (so, almost
 * always, the one `migrate()` was mid-way through); `sqlstate` is the five
 * character code Postgres itself assigns the error, which identifies the
 * KIND of failure (a constraint violation reads differently from a syntax
 * error) without naming a single value, table or credential.
 *
 * Reading the journal to say which migration is itself best-effort: a
 * connection already gone must not turn one failure into a more confusing
 * second one, so this never throws -- it falls back to the sqlstate alone.
 */
export async function describeMigrationFailureDetail(
  client: import("@/db/migration-integrity").SqlClient,
  migrationsFolder: string,
  error: unknown,
): Promise<import("@/lib/logger").OperationalDetail> {
  const { operationalDetail } = await import("@/lib/logger");
  const rawCode = (error as { code?: unknown } | null)?.code;
  const sqlstate = typeof rawCode === "string" && /^[0-9A-Za-z_-]{1,10}$/u.test(rawCode) ? rawCode : "unknown";
  try {
    const { readAppliedMigrationHashes, readExpectedMigrationHashes } = await import("@/db/migration-integrity");
    const [applied, expected] = await Promise.all([
      readAppliedMigrationHashes(client),
      readExpectedMigrationHashes(migrationsFolder),
    ]);
    const nextTag = expected[applied.length]?.tag ?? "unknown_migration";
    return operationalDetail`migration ${nextTag} failed, sqlstate ${sqlstate}`;
  } catch {
    return operationalDetail`migration failed, sqlstate ${sqlstate}`;
  }
}

/**
 * The two words `GET /api/auth/availability` exposes as `phase` (#869): a
 * strict, terminating fact the process itself holds, so the sign-in door can
 * stop inferring boot from a content-free `degraded` readiness answer.
 * `"starting"` for every process from the moment it is created; `"running"`
 * exactly once, when {@link registerNode}'s own sequence — configuration,
 * readiness reports, migrate-on-boot, workers — has finished. A
 * `registerNode` rejection never flips it: `web/src/hooks.server.js` exits
 * the process instead, so a process still answering "starting" is never
 * wrong to have said so — it is dying, not stuck.
 */
export type BootPhase = "starting" | "running";

let bootPhase: BootPhase = "starting";

export function getBootPhase(): BootPhase {
  return bootPhase;
}

/**
 * Validates authentication configuration in the Node runtime without making
 * startup or public health depend on private runtime configuration.
 */
export async function reportAuthConfigurationReadiness(): Promise<void> {
  const [{ getAuthConfig }, { reportAuthConfiguration }] = await Promise.all([
    import("@/lib/env"),
    import("@/lib/auth/observability"),
  ]);

  try {
    getAuthConfig();
    reportAuthConfiguration("ready");
  } catch {
    reportAuthConfiguration("invalid");
  }
}

type ClamAvOptions = { host: string; port: number; timeoutMs: number };

function retryScannerReadiness(
  pingClamAv: (options: ClamAvOptions) => Promise<boolean>,
  clamAv: ClamAvOptions,
  onReady: () => void,
  onUnreachable: () => void,
): void {
  const deadline = Date.now() + SCANNER_STARTUP_WINDOW_MS;

  const retry = async (): Promise<void> => {
    let ready = false;
    try {
      ready = await pingClamAv(clamAv);
    } catch {
      // A startup ping failure is expected while the scanner is initialising.
    }

    if (ready) {
      onReady();
      return;
    }

    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      onUnreachable();
      return;
    }

    setTimeout(retry, Math.min(SCANNER_READINESS_RETRY_INTERVAL_MS, remainingMs)).unref();
  };

  setTimeout(retry, SCANNER_READINESS_RETRY_INTERVAL_MS).unref();
}

export async function reportScannerReadiness(): Promise<void> {
  const [{ getDocumentConfig }, { pingClamAv }, { log, operationalDetail }] = await Promise.all([
    import("@/server/documents/config"),
    import("@/server/documents/scanner"),
    import("@/lib/logger"),
  ]);

  let config: ReturnType<typeof getDocumentConfig>;
  try {
    config = getDocumentConfig();
  } catch {
    // Document configuration is reported by its own failure path on first use.
    log.warn({
      event: "document.scanner",
      state: "degraded",
      reason: "configuration_optional",
      action: "repair_configuration",
      impact: "document_upload_blocked",
    });
    return;
  }

  if (config.scanMode !== "required") {
    // #1170: off by choice is allowed, but logged once at warn with the remedy.
    log.warn({
      event: "document.scanner",
      state: "disabled",
      reason: "scan_mode_disabled",
      action: "enable_scanner",
      setting: "documents",
      detail: operationalDetail`virus scanning is off by choice; recommended: scripts/configure.sh --set-scanner on`,
    });
    return;
  }

  let ready = false;
  try {
    ready = await pingClamAv(config.clamAv);
  } catch {
    // A startup ping failure is expected while the scanner is initialising.
  }

  if (ready) {
    log.info({ event: "document.scanner", state: "ready", action: "none" });
    return;
  }

  log.info({
    event: "document.scanner",
    state: "starting",
    reason: "dependency_unavailable",
    action: "check_scanner",
    impact: "document_upload_blocked",
  });
  retryScannerReadiness(
    pingClamAv,
    config.clamAv,
    () => log.info({ event: "document.scanner", state: "recovered", action: "none" }),
    () => log.error({
      event: "document.scanner",
      state: "exhausted",
      reason: "scanner_unavailable",
      action: "check_scanner",
      impact: "document_upload_blocked",
    }),
  );
}

/**
 * Says, on every startup that finds `DOCUMENT_KEK_NEXT` loaded, that a
 * document-KEK rotation is in progress (#956) — and makes sure the rotation
 * has its one instance-level `document_kek_rotation_started` audit row, so
 * "how long has this been open?" is answerable from the instance.
 *
 * A rotation in progress is not a configuration problem — the operator put
 * the second key there on purpose, mid-procedure — so this is its own
 * `document.kek_rotation` event on the same boot-time surface as
 * `configuration.problem`, never filed as one. And it never blocks startup:
 * a hard cut-off would turn a slow rotation into an outage, which is worse
 * than the two-key window it would be guarding (#956, owner 2026-09-10).
 */
export async function reportKekRotationInProgress(): Promise<void> {
  const [{ getDocumentConfig }, { log, operationalDetail }] = await Promise.all([
    import("@/server/documents/config"),
    import("@/lib/logger"),
  ]);

  let config: ReturnType<typeof getDocumentConfig>;
  try {
    config = getDocumentConfig();
  } catch {
    // Broken document configuration is reported by its own path.
    return;
  }
  if (!config.nextKeyId) return;

  let startedAt: Date | null = null;
  try {
    const { recordRotationStarted } = await import("@/server/documents/rewrap-worker");
    startedAt = (await recordRotationStarted({
      previousKeyId: config.keyId,
      nextKeyId: config.nextKeyId,
    })).startedAt;
  } catch {
    // The reminder below still goes out; only the durable row and the
    // duration are missing, and refusing to start over bookkeeping is
    // exactly what this path must never do.
    log.warn({
      event: "document.kek_rotation",
      state: "degraded",
      reason: "unexpected_failure",
      action: "inspect_admin_diagnostics",
      impact: "none",
    });
  }

  log.warn({
    event: "document.kek_rotation",
    state: "starting",
    action: "inspect_admin_diagnostics",
    impact: "none",
    detail: operationalDetail`rotation in progress from key ${config.keyId} to ${config.nextKeyId} - deliberate and safe, but meant to be short: finish the rewrap and remove DOCUMENT_KEK_NEXT`,
    ...(startedAt ? { durationMs: Date.now() - startedAt.getTime() } : {}),
  });
}

/**
 * Warns when the PDF sandbox lacks something it relies on (#1316, #1427,
 * #1436, ADR-0038, ADR-0046). Each PDF job runs poppler in a child process
 * started through `/bin/sh` with `ulimit -v`, and is watched through `/proc`;
 * children started the same way say whether all three work here. Without
 * `/bin/sh` or poppler no child starts and every PDF check answers "try
 * again"; without `ulimit -v` the kernel backstop is gone; without `/proc` the
 * memory watchdog is blind, leaving the clock.
 */
export async function reportPdfSandboxSelfCheck(): Promise<void> {
  const [{ pdfSandboxSelfCheck }, { log, operationalDetail }] = await Promise.all([
    import("@/server/documents/pdf-structure-sandbox"),
    import("@/lib/logger"),
  ]);
  const problem = await pdfSandboxSelfCheck();
  if (!problem) return;
  const detail = {
    child_not_started: operationalDetail`the PDF sandbox cannot start the poppler tools through /bin/sh, so every PDF check and preview fails; run the image as shipped`,
    as_limit_not_applied: operationalDetail`ulimit -v does not apply as asked here; where the shell refuses it, the PDF sandbox runs no poppler tool and every PDF check and preview fails; run the image as shipped`,
    proc_unreadable: operationalDetail`/proc is unreadable, so the PDF sandbox cannot watch a child's memory; only the clock bounds a hostile PDF`,
  }[problem];
  log.warn({
    event: "document.inspection",
    state: "degraded",
    reason: "configuration_invalid",
    action: "check_configuration",
    impact: problem === "proc_unreadable" ? "none" : "document_upload_blocked",
    detail,
  });
}

/** `Promise.all` for the modules `registerNode` needs before its first log line; one that cannot be loaded is logged. */
async function loadedOrLogged<T extends readonly unknown[] | []>(loads: T) {
  try {
    return await Promise.all(loads);
  } catch (error) {
    /* The logger is one of them, so let the rest finish before asking for it. If it is
       the one that cannot be loaded, the load failure is still what is thrown. */
    await Promise.allSettled(loads);
    await import("@/server/boot-load-failure").then(({ logBootNotLoaded }) => logBootNotLoaded(error)).catch(() => {});
    throw error;
  }
}

export async function registerNode(): Promise<void> {
  const [{ validateStartupConfiguration, StartupConfigurationError }, { getDatabaseClient }, { verifyMigrationIntegrity, verifyMigrationJournalComplete, MigrationIntegrityError }, { log, operationalDetail, operationalErrorDetail }, { getConfigurationProblems }] = await loadedOrLogged([
    import("@/lib/startup-config"),
    import("@/db"),
    import("@/db/migration-integrity"),
    import("@/lib/logger"),
    import("@/lib/configuration-problems"),
  ]);

  log.info({ event: "application.startup", state: "starting", action: "none" });

  try {
    validateStartupConfiguration();
  } catch (error) {
    const issues = error instanceof StartupConfigurationError ? error.issues : [];
    if (issues.length > 0) {
      for (const issue of issues) {
        log.error({
          event: "configuration.problem",
          state: issue.code === "configuration_optional" ? "degraded" : "blocked",
          reason: issue.code === "configuration_version"
            ? "configuration_version"
            : issue.code === "configuration_optional" ? "configuration_optional" : "configuration_invalid",
          action: issue.code === "configuration_optional" ? "repair_configuration" : "check_configuration",
          impact: issue.code === "configuration_optional" ? "application_degraded" : "application_unavailable",
          setting: issue.field,
          problemCode: issue.code,
          fallback: issue.code === "configuration_optional" ? "feature_disabled" : "startup_blocked",
          /* The specific rule that failed and its remedy (#717), added
             alongside the coded fields above rather than replacing them —
             `reason`/`setting`/`problemCode` keep the exact shape anything
             already greps for (repair.sh's own trap, #447). */
          ...(issue.detail ? { detail: issue.detail } : {}),
        });
      }
    } else {
      log.error({
        event: "startup.configuration",
        state: "blocked",
        reason: "configuration_invalid",
        action: "check_configuration",
        impact: "application_unavailable",
      });
    }
    throw new Error("configuration_invalid");
  }

  await reportAuthConfigurationReadiness();

  if (process.env.MIGRATE_ON_START === "true") {
    const [{ migrate }, { getDb }, { ensureMigrationRunsTable, recordMigrationOutcome }] = await Promise.all([
      import("drizzle-orm/postgres-js/migrator"),
      import("@/db"),
      import("@/db/migration-outcome"),
    ]);
    /* The outcome table is bookkeeping, not a startup gate (#528): a
       problem creating or writing it must never mask or alter the
       migration's own success or failure, so failures here only degrade.
       Reuses existing sentinel vocabulary (no new reason/impact tokens) -
       the migration's own outcome is already logged in full above/below;
       this only flags that its bookkeeping row may be missing. */
    const logMigrationOutcomeUnavailable = (error: unknown) => log.warn({
      event: "startup.migration",
      state: "degraded",
      reason: "unexpected_failure",
      action: "inspect_admin_diagnostics",
      impact: "none",
      // #1288: the error's class and code only, never its message.
      detail: operationalErrorDetail(error),
    });
    // Resolved once and reused below (#1151 A4-Q2): the integrity check, the
    // migrate() call and the post-migration journal check must all read the
    // one folder this boot decided on, not three independent re-reads of the
    // environment that could in principle disagree.
    const migrationsFolder = resolveMigrationsFolder();
    try {
      log.info({ event: "startup.migration", state: "starting", action: "check_migrations" });
      await verifyMigrationIntegrity(getDatabaseClient(), migrationsFolder);
    } catch (error) {
      const code = error instanceof MigrationIntegrityError ? error.code : "migration_integrity";
      /*
       * Refusing to start against a database this build does not recognise is
       * correct and deliberate. Saying so unreadably is not (#437): the only
       * thing an operator saw was Next's "error occurred while loading
       * instrumentation hook", repeated on every restart, with the container
       * stuck at health: starting and no way to tell it from a slow boot.
       *
       * So the log now names the condition in Orbit's own words, carries the
       * bounded detail of what disagreed, and states the remedy - which is
       * never "restart", because a restart cannot change either side.
       */
      /* Only an actual integrity verdict earns the precise vocabulary. This
         catch also swallows connection failures - a wrong password reaches
         here too - and calling that a database mismatch would send an
         operator hunting the wrong problem. The reason and its remedy are one
         verdict, so they travel as one pair. */
      const verdict = !(error instanceof MigrationIntegrityError)
        ? ({ reason: "migration_integrity", action: "check_migrations" } as const)
        : ({ reason: "database_mismatch", action: "attach_matching_database" } as const);
      log.error({
        event: "startup.migration",
        state: "exhausted",
        ...verdict,
        /* The bounded description of what disagreed - tags and counts only,
           never SQL or credentials (see MigrationIntegrityError.detail). It
           is an OperationalDetail, so it is carried into the rendered text
           and JSON lines rather than dropped between here and stderr (#718). */
        ...(error instanceof MigrationIntegrityError && error.detail
          ? { detail: error.detail }
          : {}),
        impact: "migration_blocked",
      });
      throw new Error(code);
    }
    try {
      await ensureMigrationRunsTable(getDatabaseClient());
    } catch (error) {
      logMigrationOutcomeUnavailable(error);
    }
    const migrationStartedAt = new Date();
    try {
      await migrate(getDb(), { migrationsFolder });
    } catch (error) {
      // #1151 A4-R1: this used to be a bare `catch {}`, so the one person who
      // could act on a failed migration -- an operator reading the log --
      // was never told which migration or what kind of failure. The detail
      // is built from the journal and the error's own SQLSTATE, never the
      // raw driver message, which can carry table definitions or a
      // connection string.
      const detail = await describeMigrationFailureDetail(getDatabaseClient(), migrationsFolder, error);
      log.error({
        event: "startup.migration",
        state: "exhausted",
        reason: "migration_failed",
        action: "check_migrations",
        impact: "migration_blocked",
        detail,
      });
      try {
        await recordMigrationOutcome(getDatabaseClient(), {
          startedAt: migrationStartedAt,
          finishedAt: new Date(),
          outcome: "failed",
          reason: "migration_failed",
        });
      } catch (error) {
        logMigrationOutcomeUnavailable(error);
      }
      throw new Error("migration_failed");
    }
    try {
      await recordMigrationOutcome(getDatabaseClient(), {
        startedAt: migrationStartedAt,
        finishedAt: new Date(),
        outcome: "succeeded",
        reason: null,
      });
    } catch (error) {
      logMigrationOutcomeUnavailable(error);
    }
    try {
      await verifyMigrationJournalComplete(getDatabaseClient(), migrationsFolder);
    } catch {
      log.error({
        event: "startup.migration",
        state: "exhausted",
        reason: "migration_integrity",
        action: "check_migrations",
        impact: "migration_blocked",
      });
      throw new Error("migration_integrity");
    }
    log.info({ event: "startup.migration", state: "ready", action: "none" });
  }

  // Portable-archive crash recovery (#1151 RANGE-R2): a row left open by a
  // crash or restart mid-document-restore is rolled back before anything
  // else runs -- awaited, not fire-and-forget, so the document worker never
  // starts beside an import that is still half-done.
  const { rollBackUnfinishedPortableImports } = await import("@/server/portable-archive-repository");
  await rollBackUnfinishedPortableImports().catch(() => {
    log.error({
      event: "portable_archive.import",
      state: "degraded",
      reason: "unexpected_failure",
      action: "inspect_admin_diagnostics",
      impact: "application_degraded",
    });
  });

  /* The encryption key self-test (#1405): awaited, after migrations and the
     import rollback and before any worker, while the phase is still
     "starting", so the door shows "waking up" until the verdict exists and no
     request ever reaches a gate before it does. A database that cannot answer
     inside the startup window fails boot like any other boot step. */
  const { probeEncryptionKey, logKeyVerdict } = await import("@/server/key-state");
  let keyState: Awaited<ReturnType<typeof probeEncryptionKey>>;
  try {
    keyState = await probeEncryptionKey();
  } catch {
    log.error({
      event: "encryption.key",
      state: "exhausted",
      reason: "dependency_unavailable",
      action: "check_database",
      impact: "application_unavailable",
    });
    throw new Error("key_probe_failed");
  }
  logKeyVerdict(keyState);
  const keyUsable = keyState.verdict === "usable";

  /* The one-time carry-over of the old SMTP_* lines into the Mail settings
     (#1629, ADR-0017 amendment): before any worker, so the first reminder
     after an upgrade already goes through the imported account. It runs with
     an unusable key too, only to say so: the password is stored encrypted
     under the key, so nothing is copied until a start that can read it. A
     failure is logged and never fails boot; the next start tries again. */
  const mailLinesProblem = getConfigurationProblems()
    .some((problem) => problem.severity === "warning" && problem.setting === "mail");
  try {
    const { importSendingFromEnvironment } = await import("@/server/mail-in/sending-settings");
    const imported = await importSendingFromEnvironment();
    if (imported === "key_unavailable") {
      log.warn({
        event: "delivery.smtp",
        state: "blocked",
        reason: "key_unavailable",
        action: "check_configuration",
        impact: "none",
        detail: operationalDetail`the SMTP lines in .env-orbit were not copied into the Mail settings: the encryption key cannot be read; copied on the first start that can`,
      });
    } else if (imported === "lines_unusable" && !mailLinesProblem) {
      log.warn({
        event: "delivery.smtp",
        state: "degraded",
        reason: "configuration_optional",
        action: "repair_configuration",
        impact: "none",
        detail: operationalDetail`the SMTP lines in .env-orbit are unusable and were not copied; set sending up on Administration, Mail`,
      });
    }
  } catch {
    log.warn({
      event: "delivery.smtp",
      state: "degraded",
      reason: "unexpected_failure",
      action: "inspect_admin_diagnostics",
      impact: "none",
      detail: operationalDetail`outgoing mail not copied from the SMTP lines; tried again on the next start`,
    });
  }

  if (process.env.WORKER_ENABLED === "true" && !keyUsable) {
    /* No usable key (#1405): only the scheduled-maintenance worker, which
       needs none (ADR-0013 §5). The others cannot do their work without the
       key, and three of them would say so in the log every cycle; mail
       deliveries would spend their attempts on a fault no retry fixes.
       Leaving this state is a restart, which starts them normally. */
    const { startMaintenanceWorker } = await import("@/server/maintenance-worker");
    startMaintenanceWorker();
    log.warn({
      event: "application.startup",
      state: "blocked",
      reason: "key_unavailable",
      action: "check_configuration",
      impact: "application_unavailable",
      detail: operationalDetail`workers not started while the encryption key is unusable; only scheduled maintenance ticks`,
    });
  } else if (process.env.WORKER_ENABLED === "true") {
    const [{ startNotificationWorker }, { startDocumentWorker }, { startImapIngestionWorker }, { startImapReceiptWorker }, { startMaintenanceWorker }] = await Promise.all([
      import("@/server/notification-worker"),
      import("@/server/document-worker"),
      import("@/server/mail-in/imap-ingestion"),
      import("@/server/mail-in/imap-receipt-worker"),
      import("@/server/maintenance-worker"),
    ]);
    const optionalSettings = new Set(
      getConfigurationProblems()
        .filter((problem) => problem.severity === "warning")
        .map((problem) => problem.setting),
    );
    for (const problem of getConfigurationProblems().filter((problem) => problem.severity === "warning")) {
      if (problem.setting === "mail") {
        /* The deprecated SMTP_* lines (#1629): ignored now, whatever they
           hold, so a half-written set disables nothing. Said once. */
        log.warn({
          event: "configuration.problem",
          state: "degraded",
          reason: "configuration_optional",
          action: problem.remediation,
          setting: problem.setting,
          problemCode: problem.code,
          detail: operationalDetail`the SMTP lines in .env-orbit are incomplete and ignored; outgoing mail is set on Administration, Mail`,
        });
        continue;
      }
      log.warn({
        event: "configuration.problem",
        state: "degraded",
        reason: "configuration_optional",
        action: problem.remediation,
        impact: "application_degraded",
        setting: problem.setting,
        problemCode: problem.code,
        fallback: problem.fallback,
      });
    }
    /* Outgoing mail is the sending row's (#1629): the SMTP_* lines stop no
       worker. Mail waits, queued, until sending is set. */
    startNotificationWorker();
    startDocumentWorker();
    if (!optionalSettings.has("imap")) startImapIngestionWorker();
    if (!optionalSettings.has("imap")) startImapReceiptWorker();
    // Unconditional: scheduled maintenance depends on no optional setting.
    startMaintenanceWorker();
  }

  // The strict sequence (#869) is done: configuration, readiness reports,
  // migrate-on-boot, workers. Everything past this point is best-effort
  // post-boot reporting, not a boot step, so it flips before the scanner
  // probe kicks off rather than after.
  bootPhase = "running";

  /* The operator alert for a locked instance, or the one "working again"
     notice after an alert (#1405): only now the server is answering, so a
     slow mail server never delays boot, and never able to fail it. */
  const { sendKeyAlert, sendKeyRestoredNotice } = await import("@/server/key-alert");
  const keyMail = keyUsable ? sendKeyRestoredNotice() : sendKeyAlert(keyState);
  void keyMail.catch(() => {
    log.warn({
      event: "encryption.key",
      state: "degraded",
      reason: "unexpected_failure",
      action: "inspect_admin_diagnostics",
      impact: "none",
    });
  });

  // Best-effort: the reminder that a KEK rotation is open must appear in
  // every boot's log, but a failed audit write may not stop the boot (#956)
  // — every failure inside is caught, and this catch is the last net.
  // Awaited, unlike the scanner probe below, so the reminder lands in the
  // startup log deterministically rather than racing the claim notice; it
  // is one config read on the common no-rotation path.
  await reportKekRotationInProgress().catch(() => {
    log.warn({
      event: "document.kek_rotation",
      state: "degraded",
      reason: "unexpected_failure",
      action: "inspect_admin_diagnostics",
      impact: "none",
    });
  });

  // #1459: say once, plainly, when document reading is off. Best-effort.
  const documentReadingReport = import("@/server/documents/tika")
    .then((tika) => tika.reportDocumentReadingStatus())
    .catch(() => undefined);

  // Probed after workers start so a slow or absent scanner never delays them.
  // Failure is reported, never thrown: readiness is the health surface's job.
  const scannerReport = reportScannerReadiness().catch(() => {
    log.error({
      event: "document.scanner",
      state: "degraded",
      reason: "unexpected_failure",
      action: "inspect_admin_diagnostics",
      impact: "document_upload_blocked",
    });
  });

  // Best-effort, like the scanner probe: a weakened PDF sandbox must be
  // visible in the log, but checking for it never delays or fails start-up.
  const pdfSandboxReport = reportPdfSandboxSelfCheck().catch(() => undefined);

  /* #1450: the reports above are not boot steps and start-up does not depend
     on them, but the claim notice is meant to be the last thing an operator
     reads, so it waits for them. The wait is bounded: a hung report (the
     scanner ping can take 30 s) delays the link, it never withholds it. */
  await settleWithin([documentReadingReport, scannerReport, pdfSandboxReport], STARTUP_REPORTS_WAIT_MS);

  /* The last act of start-up (ADR-0022 §1). On an unclaimed instance this
     prints the claim notice, after the start-up reports above, so it lands
     after them in `docker logs orbit-app`; later lines (a scanner retry, say)
     can follow it, so the operator looks for the claim link in the log. On a claimed instance it generates nothing and
     prints nothing. It throws only when no code can be produced at all, which
     is a start-up fault like any other: an instance that is up and unclaimed
     always has a live code (ADR-0022 §3). */
  const { printClaimNotice } = await import("@/lib/auth/bootstrap");
  await printClaimNotice();
}
