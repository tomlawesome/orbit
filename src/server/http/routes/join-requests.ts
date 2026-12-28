import { listJoinRequests } from "@/server/join-requests";
import { json } from "@/server/http/json";
import { read } from "@/server/http/wrap";

/** Pending join requests the caller may decide: their owned households, or
 * everything for an instance admin (§11, #453; #735 port). */
export const GET = read(
  async (_event, session) => {
    const requests = await listJoinRequests(session.user.id);
    return json({ requests }, { headers: { "cache-control": "no-store" } });
  },
);
