import { BlockList, isIP } from "node:net";

/** The proxies `ORBIT_TRUSTED_PROXIES` names (ADR-0054 section 1, #2173). */
export interface TrustedProxies {
  /** How many entries were named; 0 means no proxy is trusted. */
  readonly size: number;
  /** Whether `address` is one of them. Anything that is not an address is not. */
  includes(address: string): boolean;
}

const MAX_ENTRIES = 32;

const familyOf = (address: string): "ipv4" | "ipv6" => (isIP(address) === 4 ? "ipv4" : "ipv6");

/**
 * Reads the setting: comma-separated IPv4 or IPv6 addresses or CIDR ranges, at
 * most 32, with no host names, keywords, zones or empty entries. Unset or blank
 * is an empty list. `null` means the text does not parse; no part of it is used.
 */
export function parseTrustedProxies(text: string | undefined): TrustedProxies | null {
  const trimmed = text?.trim() ?? "";
  const entries = trimmed === "" ? [] : trimmed.split(",");
  if (entries.length > MAX_ENTRIES) return null;

  const list = new BlockList();
  for (const entry of entries) {
    const [address = "", prefix, ...rest] = entry.trim().split("/");
    const version = isIP(address);
    if (version === 0 || address.includes("%") || rest.length > 0) return null;
    if (prefix === undefined) {
      list.addAddress(address, familyOf(address));
      continue;
    }
    if (!/^\d{1,3}$/u.test(prefix) || Number(prefix) > (version === 4 ? 32 : 128)) return null;
    list.addSubnet(address, Number(prefix), familyOf(address));
  }
  return {
    size: entries.length,
    includes: (address) => isIP(address) !== 0 && list.check(address, familyOf(address)),
  };
}
