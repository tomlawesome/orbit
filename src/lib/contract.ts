/* Types that both the engine and the shell in web/ may name (ADR-0035,
 * amendment A). Types only: nothing here exists at run time.
 */

/* What the routes of #1326, slice 6 answer: the pages will draw from these. */

/** `GET /api/instance/state`. `maintenance` is null while the key is unusable. Times are ISO text. */
export interface InstanceState {
  key: "usable" | "unusable";
  maintenance: { active: boolean; expectedEndAt: string | null } | null;
  documentReading: boolean;
}

/** One published line of a maintenance window. */
export interface MaintenanceNoticeEntry {
  id: string;
  kind: "scheduled" | "started" | "update" | "resolved";
  body: string;
  publishedAt: string;
}

/** `GET /api/maintenance`. */
export type MaintenanceNotice =
  | { kind: "key"; contactAddress: string | null }
  | { kind: "window"; entries: MaintenanceNoticeEntry[]; expectedEndAt: string | null }
  | { kind: "none" };

/** `POST /api/invitations/begin` and `/redeem`. Only `redeem` answers the last three states. */
export interface InvitationAnswer {
  state: "open" | "used" | "expired" | "withdrawn" | "unknown" | "joined" | "already_member" | "mismatch";
  inviterName: string | null;
}

/** `POST /api/auth/approve/view`. Both moments are worded, as the mail words them. */
export interface ApprovalView {
  request: {
    instance: string;
    device: string;
    where: string;
    requestedAt: string;
    expiresAt: string;
    state: "open" | "approved" | "denied" | "lapsed";
  } | null;
}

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
