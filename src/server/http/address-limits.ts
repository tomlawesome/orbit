import { proxySetting, type RequestKind } from "@/server/http/client-address";
import { signInAttempts } from "@/server/http/sign-in-attempts";

/*
 * What the administrator is told about the limits by visitor address (ADR-0054
 * section 7, #2173). One value is kept, in memory: how the last request from a
 * named proxy came. No address, no count and no time.
 */
let lastFromProxy: Exclude<RequestKind, "direct"> | null = null;

/** Notes how a request came. One from a peer nobody named says nothing about the proxy, so it changes nothing. */
export function noteRequestKind(kind: RequestKind): void {
  if (kind !== "direct") lastFromProxy = kind;
}

/** The limits' row of the health answer. Never holds an address or the setting's text. */
export interface AddressLimitsHealth {
  state: "off" | "ok" | "warn";
  /** Why it is not `ok`; null only when it is. */
  reason: "not_named" | "unreadable" | "not_seen" | "not_forwarded" | null;
  /** How many address groups are banned now. */
  banned: number;
}

export function addressLimitsHealth(): AddressLimitsHealth {
  const setting = proxySetting();
  if (setting !== "named") return { state: "off", reason: setting, banned: 0 };
  const banned = signInAttempts.bannedCount;
  if (lastFromProxy === "forwarded") return { state: "ok", reason: null, banned };
  return { state: "warn", reason: lastFromProxy === null ? "not_seen" : "not_forwarded", banned };
}
