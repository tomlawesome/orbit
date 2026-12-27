import { appErrorResponse } from "@/lib/app-error";
import { json } from "@/server/http/json";

const NO_STORE = { "cache-control": "no-store" };

/**
 * The dry run's answer. The refusal's words are read off the very response
 * the real call would have sent, so the two cannot drift: whatever
 * `appErrorResponse` would say with a 4xx, the dry run says with a 200. The
 * code is not always the save's: a new item with no importance is
 * `validation_failed` on the save (#1463) and `importance_missing` on the dry
 * run (#1468), each pinned by its own test. A fault (5xx) is not an answer and
 * still fails the call as it would the save.
 *
 * `check` is the parse and checks the save would run, and the preview of the
 * result where the command has one. The fixture of the commands route asks
 * this same function (#1326), so the gate sees the engine's own refusals.
 */
export async function verdict(check: () => Promise<{ nextDate: string } | undefined | void>): Promise<Response> {
  try {
    const preview = await check();
    return json(preview ? { preview } : {}, { headers: NO_STORE });
  } catch (error) {
    const real = appErrorResponse(error);
    if (real.status >= 500) return real;
    const { error: refusal } = (await real.json()) as { error: { code: string; message: string } };
    /* The save answers a missing importance 422 validation_failed (#1463); the
       dry run says it for what it is, not as a malformed command. */
    const rule = (error as { rule?: string }).rule;
    const code = rule === "importance" || rule === "importanceReload" ? "importance_missing" : refusal.code;
    return json({ refusal: { code, message: refusal.message } }, { headers: NO_STORE });
  }
}

export function dryRunOf(body: unknown): body is Record<string, unknown> {
  return typeof body === "object" && body !== null && (body as { dryRun?: unknown }).dryRun === true;
}

export function withoutDryRun({ dryRun: _dryRun, ...command }: Record<string, unknown>): Record<string, unknown> {
  return command;
}
