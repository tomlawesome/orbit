import { z } from "zod";
import { documentJobStatus } from "@/db/schema";
import { updateDocumentJob } from "@/server/admin-operations";
import { json } from "@/server/http/json";
import { write } from "@/server/http/wrap";

const actionSchema = z.object({
  action: z.enum(["retry", "discard"]),
  expectedStatus: z.enum(documentJobStatus.enumValues),
});

/**
 * Retries or discards one document processing job, guarded by the status the
 * caller last saw (#735 port). Same compare-and-swap as the delivery sibling
 * route: `expectedStatus` must still match or the engine answers 409.
 */
export const POST = write(async (event, session) => {
  const jobId = event.params.jobId;
  const input = actionSchema.parse(await event.request.json());
  await updateDocumentJob(session.user.id, jobId, input.action, input.expectedStatus);
  return json({ ok: true }, { headers: { "cache-control": "no-store" } });
});
