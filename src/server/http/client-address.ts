import { isIP } from "node:net";
import type { TrustedProxies } from "@/lib/trusted-proxies";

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
