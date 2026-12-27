import { readWorkspace } from "@/server/workspace-repository";
import { json } from "@/server/http/json";
import { read } from "@/server/http/wrap";

/** The workspace a signed-in reader sees — everything home draws (#451; #735 port). */
export const GET = read(
  async (_event, session) => {
    const workspace = await readWorkspace(session.user.id, session.id, session.activeHouseholdId);
    return json({ workspace }, { headers: { "cache-control": "no-store" } });
  },
);
