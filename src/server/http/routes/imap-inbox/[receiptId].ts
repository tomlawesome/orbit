import { z } from "zod";
import { assignImapReceiptHousehold, discardImapReviewItem, getImapReview } from "@/server/mail-in/imap-inbox";
import { json } from "@/server/http/json";
import { read, write } from "@/server/http/wrap";

const bodySchema = z.object({ householdId: z.uuid() });
const querySchema = z.object({ householdId: z.uuid() });

export const GET = read(async (event, session) => {
  const receiptId = event.params.receiptId;
  const { householdId } = querySchema.parse({ householdId: event.url.searchParams.get("householdId") });
  return json(await getImapReview(session.user.id, receiptId, householdId), { headers: { "cache-control": "no-store" } });
});

export const PUT = write(async (event, session) => {
  const receiptId = event.params.receiptId;
  const { householdId } = bodySchema.parse(await event.request.json());
  await assignImapReceiptHousehold(session.user.id, receiptId, householdId);
  return json({ ok: true }, { headers: { "cache-control": "no-store" } });
});

export const DELETE = write(async (event, session) => {
  const receiptId = event.params.receiptId;
  await discardImapReviewItem(session.user.id, receiptId);
  return json({ ok: true }, { headers: { "cache-control": "no-store" } });
});
