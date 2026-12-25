import { describe, expect, it } from "vitest";
import { parseTrustedProxies } from "@/lib/trusted-proxies";
import { resolveClientAddress } from "./client-address";

/*
 * ADR-0054 section 2 (#2173): which address is the visitor's. The forwarded
 * header is believed only when the socket's peer is a named proxy, and then
 * only from the right, skipping named proxies. `null` is "unknown".
 */

const PROXY = "192.0.2.1";
const OTHER_PROXY = "192.0.2.2";
const FORGED = "198.51.100.7";
const VISITOR = "203.0.113.9";

const proxies = (text: string) => {
  const list = parseTrustedProxies(text);
  if (!list) throw new Error(`not a valid proxy list: ${text}`);
  return list;
};
const NONE = proxies("");

describe("the visitor's address is the peer unless a named proxy vouches for another (#2173)", () => {
  it("with no proxy named, the peer is the visitor and the header is ignored whatever it says", () => {
    expect(resolveClientAddress(PROXY, FORGED, NONE)).toBe(PROXY);
    expect(resolveClientAddress(PROXY, null, NONE)).toBe(PROXY);
  });

  it("from a peer that is not named, the peer is the visitor and the header is ignored", () => {
    expect(resolveClientAddress(OTHER_PROXY, VISITOR, proxies(PROXY))).toBe(OTHER_PROXY);
  });

  it("from a named peer, the visitor is the address in the header", () => {
    expect(resolveClientAddress(PROXY, VISITOR, proxies(PROXY))).toBe(VISITOR);
  });

  it("a part the visitor forged on the left is never believed: the rightmost address that is not a named proxy is taken", () => {
    expect(resolveClientAddress(PROXY, `${FORGED}, ${VISITOR}`, proxies(PROXY))).toBe(VISITOR);
  });

  it("skips every named proxy from the right", () => {
    expect(resolveClientAddress(PROXY, `${VISITOR}, ${OTHER_PROXY}`, proxies(`${PROXY},${OTHER_PROXY}`))).toBe(VISITOR);
  });

  it("skips a named range from the right", () => {
    expect(resolveClientAddress(PROXY, `${VISITOR}, ${OTHER_PROXY}`, proxies("192.0.2.0/24"))).toBe(VISITOR);
  });

  it("the walk stops at the first address that is not named", () => {
    expect(resolveClientAddress(PROXY, `${FORGED}, ${VISITOR}, ${OTHER_PROXY}`, proxies(`${PROXY},${OTHER_PROXY}`))).toBe(VISITOR);
  });

  it("ignores spaces around the entries", () => {
    expect(resolveClientAddress(PROXY, `  ${FORGED} ,  ${VISITOR}  `, proxies(PROXY))).toBe(VISITOR);
  });

  it("a named IPv6 peer is believed the same way", () => {
    expect(resolveClientAddress("2001:db8:ffff::1", "2001:db8:1::5", proxies("2001:db8:ffff::/48"))).toBe("2001:db8:1::5");
  });

  it.each([
    ["a missing header", null],
    ["an empty header", ""],
    ["a header that is not an address", "garbage"],
    ["a header whose rightmost entry is not an address, whatever stands on its left", `${VISITOR}, garbage`],
    ["a non-address met on the way through the named proxies", `garbage, ${OTHER_PROXY}`],
    ["a header of named proxies only", `${PROXY}, ${OTHER_PROXY}`],
  ])("from a named peer, %s leaves the visitor unknown", (_name, header) => {
    expect(resolveClientAddress(PROXY, header, proxies(`${PROXY},${OTHER_PROXY}`))).toBeNull();
  });

  it("a list that trusts everything ends in unknown, never in a forged address", () => {
    expect(resolveClientAddress(PROXY, FORGED, proxies("0.0.0.0/0"))).toBeNull();
  });

  describe("how addresses are written", () => {
    it("a peer written as an IPv4-mapped IPv6 address matches a list holding the IPv4 address", () => {
      expect(resolveClientAddress(`::ffff:${PROXY}`, VISITOR, proxies(PROXY))).toBe(VISITOR);
    });

    it("a peer written as an IPv4-mapped IPv6 address is returned as the IPv4 address", () => {
      expect(resolveClientAddress(`::ffff:${VISITOR}`, null, NONE)).toBe(VISITOR);
    });

    it("an IPv6 zone is removed from the peer", () => {
      expect(resolveClientAddress("2001:db8::7%eth0", null, NONE)).toBe("2001:db8::7");
    });

    it("a named peer written with a zone is still a named peer", () => {
      expect(resolveClientAddress("2001:db8:ffff::1%eth0", VISITOR, proxies("2001:db8:ffff::/48"))).toBe(VISITOR);
    });

    it("an IPv4-mapped IPv6 entry in the header is returned as the IPv4 address", () => {
      expect(resolveClientAddress(PROXY, `::ffff:${VISITOR}`, proxies(PROXY))).toBe(VISITOR);
    });

    it("an IPv4-mapped IPv6 entry in the header matches a named IPv4 proxy and is skipped", () => {
      expect(resolveClientAddress(PROXY, `${VISITOR}, ::ffff:${OTHER_PROXY}`, proxies(`${PROXY},${OTHER_PROXY}`))).toBe(VISITOR);
    });
  });
});
