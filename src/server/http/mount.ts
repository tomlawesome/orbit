/* The engine's one front door (#1326, ADR-0035 A). web/src/hooks.server.js
 * loads it on demand and is the only file under web/ that may. Importing it
 * does nothing: no environment is read, no database opened, no listener added,
 * and no handler loaded until one is asked for.
 */
import { log } from "@/lib/logger";
import { logBootNotLoaded } from "@/server/boot-load-failure";
import { createRouter } from "@/server/http/router";
import { routes } from "@/server/http/routes";

export { log } from "@/lib/logger";
export { drainUnread, holdBody } from "@/server/http/router";

/** Answers a request for one of the engine's routes; null for any other path, which is then the shell's to answer. */
export const { handle } = createRouter(routes);

/**
 * Boots the engine (`registerNode`, src/server/boot.ts). A rejection is
 * passed on as it is: the shell exits the process on it (#717). A boot module
 * that cannot be loaded is logged here, once. After that `registerNode` logs
 * its own failures.
 */
export async function start(): Promise<void> {
  const { registerNode } = await import("@/server/boot").catch((error: unknown) => {
    logBootNotLoaded(error);
    throw error;
  });
  await registerNode();

  /* Ask the database and the scanners their versions in the background, so
     the first About visit after a restart already has them (#1465). Not
     awaited: start-up does not wait on a sidecar, and a failure here costs
     nothing but the first visit probing for itself. */
  void import("@/server/about").then(({ warmAboutFacts }) => warmAboutFacts()).catch(() => {});
}

/**
 * Graceful shutdown on SIGTERM (#1583): stop accepting, drain, close the pool,
 * exit. adapter-node does the first two on SIGTERM and then emits
 * `sveltekit:shutdown` on `process`; it never exits itself. The Postgres
 * pool's open sockets then kept the event loop alive until Docker's 10 s grace
 * period ended in SIGKILL (exit 137). The forgotten-password pipeline stops
 * first, because it writes the rows of the mails still on their way (#2172).
 * Closing the pool is the last step. It is
 * the terminal close, `shutDownDatabase`, not `closeDatabase`: a worker cycle
 * still running when the pool closes would otherwise reopen it on its next
 * query, and the new pool's sockets would hold the process open until Docker
 * kills it. The process leaves on its own once the loop empties, so this does
 * not call `process.exit`. A failed close is logged by code and swallowed: the
 * error's own text can name the database host.
 */
export async function stop(): Promise<void> {
  log.info({
    event: "shutdown.signal",
    state: "stopping",
    reason: "signal_received",
    action: "none",
    impact: "none",
  });
  /* `stop` never rejects. A module that cannot be loaded has nothing waiting. */
  await import("@/server/local-credentials/reset-pipeline")
    .then(({ passwordResetPipeline }) => passwordResetPipeline.stop())
    .catch(() => {});
  try {
    const { shutDownDatabase } = await import("@/db");
    await shutDownDatabase();
  } catch {
    log.warn({
      event: "database.connection",
      state: "degraded",
      reason: "unexpected_failure",
      action: "none",
      impact: "none",
    });
  }
}
