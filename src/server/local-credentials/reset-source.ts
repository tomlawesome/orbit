import { isIP } from "node:net";
import { parseTrustedProxies } from "@/lib/trusted-proxies";
import { resolveClientAddress, slash64 } from "@/server/http/client-address";

/**
 * Who a forgotten-password request comes from, for its share of the intake
 * (#2172, ADR-0055 §2): the visitor's IPv4 address, or the /64 of an IPv6 one,
 * since one visitor commonly has a whole /64. `null` when there is no address,
 * or when the ORBIT_TRUSTED_PROXIES setting cannot be read.
 */
export function resetRequestSource(
  peer: string | null,
  forwardedHeader: string | null,
  trustedProxies: string | undefined,
): string | null {
  const trusted = parseTrustedProxies(trustedProxies);
  if (peer === null || trusted === null) return null;
  const address = resolveClientAddress(peer, forwardedHeader, trusted);
  return address !== null && isIP(address) === 6 ? slash64(address) : address;
}
