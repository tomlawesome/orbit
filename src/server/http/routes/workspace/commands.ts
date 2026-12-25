import { parseWorkspaceCommand } from "@/lib/workspace";
import { applyWorkspaceCommand, checkWorkspaceCommand } from "@/server/workspace-repository";
import { dryRunOf, verdict, withoutDryRun } from "@/server/http/dry-run";
import { json } from "@/server/http/json";
import { write } from "@/server/http/wrap";

const NO_STORE = { "cache-control": "no-store" };

/**
 * Applies a workspace command — the arrival card's create, and every other
 * workspace write (#735 port; was the fixture-only stand-in for #410 §15).
 *
 * `dryRun: true` beside the command (ADR-0034 decision 3, #1325) runs it
 * through the same parse, access check and pre-write checks as the real call
 * and writes nothing. It is a question, so it answers 200 either way: `{}`
 * when the save would go through, `{ refusal: { code, message } }` when the
 * engine would refuse it — the same code and words the real call puts in its
 * error envelope, in the member's words where it is one of theirs
 * (src/lib/refusals.ts). The browser sends one at every pause as the member
 * types, so it shows the engine's rules rather than a copy of them, and a
 * browser never logs an expected "not yet" as a failed request (the amendment
 * of 2026-10-09). A dry run of `item.complete` that would go through also
 * answers `{ preview: { nextDate } }`, the date the real completion would then
 * store (#1337); no preview when the completion ends the schedule. Only a
 * dry run that could not be heard — maintenance, no session, a stale CSRF
 * token, a fault — answers with a status.
 */
export const POST = write(async (event, session) => {
  const body = await event.request.json();
  if (dryRunOf(body)) {
    return verdict(async () => {
      const command = parseWorkspaceCommand(withoutDryRun(body));
      return checkWorkspaceCommand(session.user.id, session.id, command);
    });
  }
  const command = parseWorkspaceCommand(body);
  const workspace = await applyWorkspaceCommand(session.user.id, session.id, command);
  return json({ workspace }, { headers: NO_STORE });
});
