import { BlockList, isIP } from "node:net";

/** The proxies `ORBIT_TRUSTED_PROXIES` names (ADR-0054 section 1, #2173). */
export interface TrustedProxies {
  /** How many entries were named; 0 means no proxy is trusted. */
  readonly size: number;
  /** Whether `address` is one of them. Anything that is not an address is not. */
  includes(address: string): boolean;
}

const MAX_ENTRIES = 32;

/** The widest range each family may name: every address on the list is believed. */
const WIDEST_IPV4 = 16;
const WIDEST_IPV6 = 64;

/** The IPv6 addresses that stand for IPv4 ones; `BlockList` matches the two as equal. */
const MAPPED_START = "::ffff:0:0";
const MAPPED_PREFIX = 96;
const MAPPED = new BlockList();
MAPPED.addSubnet(MAPPED_START, MAPPED_PREFIX, "ipv6");

const familyOf = (address: string): "ipv4" | "ipv6" => (isIP(address) === 4 ? "ipv4" : "ipv6");

/**
 * Whether a range is no wider than its family allows. An IPv6 range that holds
 * IPv4-mapped addresses is a range of IPv4 addresses too, however it is
 * written, so the IPv4 width applies to that part: /112 is an IPv4 /16.
 */
function narrowEnough(address: string, prefix: number): boolean {
  if (isIP(address) === 4) return prefix >= WIDEST_IPV4 && prefix <= 32;
  if (prefix < WIDEST_IPV6 || prefix > 128) return false;
  if (prefix >= MAPPED_PREFIX + WIDEST_IPV4) return true;
  const range = new BlockList();
  range.addSubnet(address, prefix, "ipv6");
  return !MAPPED.check(address, "ipv6") && !range.check(MAPPED_START, "ipv6");
}

/**
 * Reads the setting: comma-separated IPv4 or IPv6 addresses or CIDR ranges, at
 * most 32, no wider than /16 (IPv4) or /64 (IPv6), with no host names, keywords,
 * zones or empty entries. A range with host bits set is its whole range. Unset
 * or blank is an empty list. `null` means the text does not parse; no part of it
 * is used.
 */
export function parseTrustedProxies(text: string | undefined): TrustedProxies | null {
  const trimmed = text?.trim() ?? "";
  const entries = trimmed === "" ? [] : trimmed.split(",");
  if (entries.length > MAX_ENTRIES) return null;

  const list = new BlockList();
  for (const entry of entries) {
    const [address = "", prefix, ...rest] = entry.trim().split("/");
    if (isIP(address) === 0 || address.includes("%") || rest.length > 0) return null;
    if (prefix === undefined) {
      list.addAddress(address, familyOf(address));
      continue;
    }
    if (!/^\d{1,3}$/u.test(prefix) || !narrowEnough(address, Number(prefix))) return null;
    list.addSubnet(address, Number(prefix), familyOf(address));
  }
  return {
    size: entries.length,
    includes: (address) => isIP(address) !== 0 && list.check(address, familyOf(address)),
  };
}
