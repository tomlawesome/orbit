import type { ApiRoute } from "@/server/http/router";

/**
 * Every route the engine serves (#1326, ADR-0035 F), by the route id
 * SvelteKit gave it. Each import is spelled out, so the bundler can make each
 * handler a chunk of its own, loaded on its first request.
 */
export const routes: ApiRoute[] = [];
