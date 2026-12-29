/* The types of the engine's own HTTP front door, and the answers the page
 * gates and the pages of web/ read (#1326, ADR-0035). Types only:
 * nothing here exists at run time. web/ takes them from `orbit/lib/contract`.
 */

import type { AuthenticatedSession } from "@/lib/auth/session";
import type { BootPhase } from "@/server/boot";
import type { SignInMethods } from "@/server/local-credentials";
import type { SetupSendError } from "@/server/local-credentials/setup-mail";
import type { PublicReadiness } from "@/server/readiness";

/* What the page gates and the pages of web/ read (#1326). */

/** `GET /api/auth/session`, signed in. It holds the CSRF token, so no page is ever handed it whole. */
export interface SessionAnswer {
  authenticated: true;
  user: AuthenticatedSession["user"];
  activeHouseholdId: string | null;
  /** Whether there is a household to go to; null when that could not be read. */
  hasHousehold: boolean | null;
  expiresAt: string;
  csrfToken: string;
  limits: { archiveFileBytes: number; passphraseMin: number; passphraseMax: number };
  retention: { documentDays: number | null; recoveryDays: number; receiptDays: number };
  /** With `visibleHouseholds`, after an invitation: on every read until `POST /api/auth/session/landed`. */
  justJoined?: true;
  visibleHouseholds?: { id: string; name: string; requested: boolean }[];
}

/** `GET /api/auth/session`, signed out: the 401 body. */
export interface SignedOutAnswer {
  authenticated: false;
}

/** `GET /api/auth/availability`: what the signed-out door reads to choose its face (#2145). */
export interface AvailabilityAnswer {
  configured: boolean;
  claimed: boolean;
  methods: { local: true; oidc: boolean; localAccounts: boolean; secondFactor: boolean; passwordReset: boolean };
  phase: BootPhase;
  encryptionKey: "usable" | "unusable";
  contactAddress: string | null;
}

/** `GET /api/health`. `timestamp` is ISO text. */
export interface HealthAnswer {
  status: PublicReadiness["status"];
  service: "orbit";
  timestamp: string;
}

/** `GET /api/auth/methods`: the caller's own sign-in methods. The engine hands json() its dates; the contract's Wire<> turns them to ISO text. */
export type SignInMethodsAnswer = SignInMethods;

/** `POST /api/admin/users/{userId}/setup-link`: where the link went, never the link. */
export interface SetupLinkAnswer {
  sentTo: string;
  expiresAt: string;
  sendError: SetupSendError | null;
}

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

/** `POST /api/auth/local/setup/view`. One word for every reason a link is dead. */
export interface SetupLinkView {
  live: boolean;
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

/* What a route handler is given. */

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
  /**
   * The visitor's address: the socket's, or the one a proxy named in
   * ORBIT_TRUSTED_PROXIES passed on (#2173). Null, or a throw, when unknown.
   */
  getClientAddress(): string | null;
  /** What failed sign-ins from this request are counted under, or null when it is not counted by address. Never throws. */
  addressLimitKey(): string | null;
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
