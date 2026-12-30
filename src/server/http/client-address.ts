import { isIP } from "node:net";
import { parseTrustedProxies, type TrustedProxies } from "@/lib/trusted-proxies";

/**
 * One spelling for each address: no IPv6 zone, IPv6 in its short form, and an
 * IPv4-mapped IPv6 address as the IPv4 address it holds. `null` when the text
 * is not an address.
 */
function asAddress(text: string): string | null {
  const version = isIP(text);
  if (version === 0) return null;
  if (version === 4) return text;
  const short = new URL(`http://[${text.split("%", 1)[0]}]/`).hostname.slice(1, -1);
  const mapped = /^::ffff:([\da-f]{1,4}):([\da-f]{1,4})$/u.exec(short);
  if (!mapped) return short;
  return mapped.slice(1).flatMap((group) => {
    const value = Number.parseInt(group, 16);
    return [value >> 8, value & 0xff];
  }).join(".");
}

/**
 * A forwarded entry's address. Some proxies add the port: `address:port` for
 * IPv4, and `[address]` or `[address]:port` for IPv6, are the address alone.
 */
function asForwarded(entry: string): string | null {
  const bracketed = /^\[([^\]]*)\](?::\d{1,5})?$/u.exec(entry)?.[1];
  if (bracketed !== undefined) return isIP(bracketed) === 6 ? asAddress(bracketed) : null;
  return asAddress(/^([\d.]+):\d{1,5}$/u.exec(entry)?.[1] ?? entry);
}

/** As many proxies as the list may name (`parseTrustedProxies`). */
const MAX_WALKED = 32;

/**
 * The visitor's address (ADR-0054 section 2, #2173): the rightmost address that
 * is not on the list. `peer` is the socket's address and `forwardedHeader` the
 * whole `X-Forwarded-For`. `null` means unknown: the peer is not an address, or
 * a named proxy passed on nothing usable.
 *
 * What holds: the header is read only when the peer is on the list. What does
 * not: everything on the list is believed, so a device inside a named range can
 * say what it likes. That is for the setting to prevent, not for this function.
 */
export function resolveClientAddress(peer: string, forwardedHeader: string | null, trusted: TrustedProxies): string | null {
  const from = asAddress(peer);
  if (from === null || !trusted.includes(from)) return from;

  /* Back from the end one entry at a time, so a long header costs no more than
     the entries walked. After 32 named proxies the next entry is the visitor
     only if it is the header's first: with more to its left, it is unknown. */
  const header = forwardedHeader ?? "";
  let end = header.length;
  for (let walked = 0; walked <= MAX_WALKED; walked += 1) {
    const comma = end === 0 ? -1 : header.lastIndexOf(",", end - 1);
    if (walked === MAX_WALKED && comma !== -1) return null;
    const address = asForwarded(header.slice(comma + 1, end).trim());
    if (address === null || !trusted.includes(address)) return address;
    if (comma === -1) return null;
    end = comma;
  }
  return null;
}

/** Whether an IPv4 address is a public one: not private, shared, loopback, link-local, unspecified, multicast or reserved. */
function isPublicIPv4(address: string): boolean {
  const [a = 0, b = 0] = address.split(".").map(Number);
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  return !(a === 192 && b === 168);
}

/** The first four groups of an IPv6 address in its short form: its /64. */
function firstFourGroups(address: string): number[] {
  const [head = "", tail] = address.split("::");
  const groups = head === "" ? [] : head.split(":");
  if (tail !== undefined) {
    const after = tail === "" ? [] : tail.split(":");
    while (groups.length + after.length < 8) groups.push("0");
    groups.push(...after);
  }
  return groups.slice(0, 4).map((group) => Number.parseInt(group, 16));
}

/** The /64 of an IPv6 address in its short form, as text to count by. */
export function slash64(address: string): string {
  return `${firstFourGroups(address).map((group) => group.toString(16)).join(":")}::/64`;
}

/**
 * What failed sign-ins from an address are counted under (ADR-0054 section 3,
 * #2173): the whole IPv4 address, or the /64 of an IPv6 one. `null` when the
 * address cannot tell visitors apart, because it is unknown or not public. For
 * IPv6, public is the global unicast space, 2000::/3, which leaves out every
 * loopback, link-local, unique-local and multicast address.
 */
export function addressLimitKey(address: string | null): string | null {
  const plain = address === null ? null : asAddress(address);
  if (plain === null) return null;
  if (isIP(plain) === 4) return isPublicIPv4(plain) ? plain : null;
  return firstFourGroups(plain)[0] >> 13 === 1 ? slash64(plain) : null;
}

let readList: { text: string | undefined; trusted: TrustedProxies | null } | undefined;

/** The proxies the setting names now, or null when its text cannot be read. Parsed again only when the text changes. */
function trustedProxies(): TrustedProxies | null {
  const text = process.env.ORBIT_TRUSTED_PROXIES;
  if (readList === undefined || text !== readList.text) readList = { text, trusted: parseTrustedProxies(text) };
  return readList.trusted;
}

/** What the setting says: no proxy, at least one, or something that cannot be read (which names none). */
export function proxySetting(): "not_named" | "unreadable" | "named" {
  const trusted = trustedProxies();
  if (trusted === null) return "unreadable";
  return trusted.size === 0 ? "not_named" : "named";
}

/**
 * How a request came: `direct` from a peer nobody named, `forwarded` by a named
 * proxy that said for whom, or `unusable`: from a named proxy that did not.
 */
export type RequestKind = "direct" | "forwarded" | "unusable";

/** Where a request comes from, by the `ORBIT_TRUSTED_PROXIES` setting. */
export interface RequestAddress {
  /** The visitor's address, or null when it is unknown. */
  address: string | null;
  /**
   * What its failed sign-ins are counted under. `null` unless a named proxy
   * passed the request on: any other peer may be a proxy nobody named, and
   * counting it would refuse everybody behind it at once.
   */
  limitKey: string | null;
  kind: RequestKind;
}

/** `peer` is the socket's address, null when the shell knows none. */
export function requestAddress(peer: string | null, forwardedHeader: string | null): RequestAddress {
  const from = peer === null ? null : asAddress(peer);
  const trusted = trustedProxies();
  if (from === null || trusted === null || !trusted.includes(from)) return { address: from, limitKey: null, kind: "direct" };
  const address = resolveClientAddress(from, forwardedHeader, trusted);
  return { address, limitKey: addressLimitKey(address), kind: address === null ? "unusable" : "forwarded" };
}
