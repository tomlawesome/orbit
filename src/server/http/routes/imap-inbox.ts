import { listImapInbox } from "@/server/mail-in/imap-inbox";
import { json } from "@/server/http/json";
import { read } from "@/server/http/wrap";

/** The mail-in review queue (#434/#463; #735 port). */
export const GET = read(
  async (_event, session) => json(await listImapInbox(session.user.id), { headers: { "cache-control": "no-store" } }),
);
