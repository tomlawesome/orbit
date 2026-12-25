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
 * The visitor's address (ADR-0054 section 2, #2173): the rightmost address that
 * is not a named proxy. `peer` is the socket's address and `forwardedHeader`
 * the whole `X-Forwarded-For`. The header is read only when the peer is a named
 * proxy; otherwise the visitor is the peer. `null` means unknown: a named proxy
 * passed on no usable address.
 */
export function resolveClientAddress(peer: string, forwardedHeader: string | null, trusted: TrustedProxies): string | null {
  const from = asAddress(peer) ?? peer;
  if (!trusted.includes(from)) return from;
  for (const entry of (forwardedHeader ?? "").split(",").reverse()) {
    const address = asAddress(entry.trim());
    if (address === null || !trusted.includes(address)) return address;
  }
  return null;
}
