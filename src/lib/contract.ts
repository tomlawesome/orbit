/* Types that both the engine and the shell in web/ may name (ADR-0035,
 * amendment A). Types only: nothing here exists at run time.
 */

/* The engine's own HTTP front door (#1326). Keep these together at the end of
 * the file: #1357 adds the workspace's shapes above them. */

/** The attributes a cookie may be written with, as SvelteKit's `cookies` takes them. */
export interface ApiCookieOptions {
  path: string;
  domain?: string;
  expires?: Date;
  httpOnly?: boolean;
  maxAge?: number;
  partitioned?: boolean;
  priority?: "low" | "medium" | "high";
  sameSite?: boolean | "lax" | "strict" | "none";
  secure?: boolean;
}

/** The request's cookies, and the answer's. */
export interface ApiCookies {
  get(name: string): string | undefined;
  getAll(): { name: string; value: string }[];
  set(name: string, value: string, options: ApiCookieOptions): void;
  delete(name: string, options: ApiCookieOptions): void;
  serialize(name: string, value: string, options: ApiCookieOptions): string;
}

/** What a route handler is given: the parts of SvelteKit's event the handlers use. */
export interface ApiEvent {
  request: Request;
  url: URL;
  /** The `[name]` parts of the route id, decoded. */
  params: Record<string, string>;
  cookies: ApiCookies;
  /** The pattern that matched, e.g. `/api/documents/[documentId]/download`. */
  route: { id: string };
  /** The reader's address as the shell knows it; null, or a throw, when it knows none. */
  getClientAddress(): string | null;
}

/** An answer, or undefined for "ask the real handler"; a promise of either. */
export type ApiHarnessAnswer = Response | undefined | Promise<Response | undefined>;

/** The test harness's interceptor: the engine asks it before the key gate (ADR-0035, amendment D). */
export type ApiHarness = (match: { id: string; method: string }, event: ApiEvent) => ApiHarnessAnswer;

/** What the shell passes with every request. */
export interface ApiContext {
  clientAddress: () => string | null;
  harness?: ApiHarness;
}
