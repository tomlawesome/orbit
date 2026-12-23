import type { ApiRoute } from "@/server/http/router";

/**
 * Every route the engine serves (#1326, ADR-0035 F), by the route id
 * SvelteKit gave it. Each import is spelled out, so the bundler can make each
 * handler a chunk of its own, loaded on its first request.
 */
export const routes: ApiRoute[] = [
  { id: "/api/about", load: () => import("./routes/about") },
  { id: "/api/health", load: () => import("./routes/health") },
  { id: "/api/reviewed-intake/approve", load: () => import("./routes/reviewed-intake/approve") },
  { id: "/api/system-status", load: () => import("./routes/system-status") },
  { id: "/api/whats-new", load: () => import("./routes/whats-new") },
  { id: "/api/whats-new/dismiss", load: () => import("./routes/whats-new/dismiss") },
];
