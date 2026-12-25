import { previewProviderLinks } from "@/server/local-credentials";
import { json } from "@/server/http/json";
import { read } from "@/server/http/wrap";

/**
 * What the Administration "Sign-in providers" card shows before anything is
 * removed (#1676, ADR-0041 §6): each issuer members are linked to, with its
 * members and who removal would leave with no other way in, who the primary
 * administrator is, and whether the viewer is them and has a password.
 * Names only, never an address or a subject. Instance administrators only;
 * the engine refuses everyone else (403).
 */
export const GET = read(
  async (_event, session) => {
    const preview = await previewProviderLinks(session.user.id);
    return json(preview, { headers: { "cache-control": "no-store" } });
  },
);
