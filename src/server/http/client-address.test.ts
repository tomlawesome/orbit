import { afterEach, describe, expect, it, vi } from "vitest";
import { parseTrustedProxies, type TrustedProxies } from "@/lib/trusted-proxies";
import { addressLimitKey, requestAddress, resolveClientAddress } from "./client-address";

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
    expect(resolveClientAddress("2001:db8:ffff:1::1", "2001:db8:1::5", proxies("2001:db8:ffff:1::/64"))).toBe("2001:db8:1::5");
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

  it("a list whose every entry is trusted ends in unknown, never in a forged address", () => {
    expect(resolveClientAddress(PROXY, "192.0.2.77, 192.0.2.78", proxies("192.0.2.0/24"))).toBeNull();
  });

  it.each([
    ["an empty string", ""],
    ["text that is not an address", "not-an-address"],
  ])("a peer that is %s is unknown, with and without a list, and whatever the header says", (_name, peer) => {
    expect(resolveClientAddress(peer, VISITOR, NONE)).toBeNull();
    expect(resolveClientAddress(peer, null, NONE)).toBeNull();
    expect(resolveClientAddress(peer, VISITOR, proxies("192.0.2.0/24"))).toBeNull();
  });

  describe("ports and brackets", () => {
    it.each([
      ["an IPv4 address with a port", `${VISITOR}:4711`, VISITOR],
      ["a bracketed IPv6 address with a port", "[2001:db8::1]:4711", "2001:db8::1"],
      ["a bracketed IPv6 address", "[2001:db8::1]", "2001:db8::1"],
    ])("%s is read as the address alone", (_name, entry, expected) => {
      expect(resolveClientAddress(PROXY, entry, proxies(PROXY))).toBe(expected);
    });

    it.each([
      ["a port that is not a number", `${VISITOR}:port`],
      ["an unclosed bracket", "[2001:db8::1"],
    ])("%s leaves the visitor unknown", (_name, entry) => {
      expect(resolveClientAddress(PROXY, entry, proxies(PROXY))).toBeNull();
    });
  });

  describe("at most 32 entries are walked", () => {
    const range = proxies("192.0.2.0/24");
    const trustedEntries = (count: number) => Array.from({ length: count }, (_, index) => `192.0.2.${index + 1}`);

    it("32 trusted entries with the visitor on their left: the visitor is found", () => {
      expect(resolveClientAddress(PROXY, [VISITOR, ...trustedEntries(32)].join(", "), range)).toBe(VISITOR);
    });

    it("33 trusted entries with the visitor on their left: the visitor is unknown", () => {
      expect(resolveClientAddress(PROXY, [VISITOR, ...trustedEntries(33)].join(", "), range)).toBeNull();
    });

    it("a header of 5,000 trusted entries is given up on after no more than 33 lookups in the list", () => {
      const includes = vi.fn(() => true);
      const stub: TrustedProxies = { size: 1, includes };
      const header = Array.from({ length: 5000 }, () => "192.0.2.5").join(", ");
      expect(resolveClientAddress(PROXY, header, stub)).toBeNull();
      expect(includes.mock.calls.length).toBeLessThanOrEqual(33);
    });
  });

  it("the stated limit, not a guarantee: a device inside a named range is believed, so a forged entry it puts to the left of its own address is taken", () => {
    expect(resolveClientAddress("192.0.2.1", "203.0.113.66, 192.0.2.5", proxies("192.0.2.0/24"))).toBe("203.0.113.66");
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
      expect(resolveClientAddress("2001:db8:ffff:1::1%eth0", VISITOR, proxies("2001:db8:ffff:1::/64"))).toBe(VISITOR);
    });

    it("an IPv4-mapped IPv6 entry in the header is returned as the IPv4 address", () => {
      expect(resolveClientAddress(PROXY, `::ffff:${VISITOR}`, proxies(PROXY))).toBe(VISITOR);
    });

    it("an IPv4-mapped IPv6 entry in the header matches a named IPv4 proxy and is skipped", () => {
      expect(resolveClientAddress(PROXY, `${VISITOR}, ::ffff:${OTHER_PROXY}`, proxies(`${PROXY},${OTHER_PROXY}`))).toBe(VISITOR);
    });
  });
});

/*
 * ADR-0054 section 3 (#2173): only a public address tells visitors apart. The
 * key is the whole IPv4 address, or the /64 of an IPv6 address. `null` is "not
 * usable": the request is neither counted nor refused by address.
 *
 * The private, shared, link-local, loopback, unspecified and multicast ranges
 * are covered at their edges, with the addresses the owner approved (22a).
 */

/* Not counted: the key is null. Each is the first or last address of its range, or one inside it. */
const IGNORED = [
  ["10.0.0.0", "the first of 10/8"],
  ["10.255.255.255", "the last of 10/8"],
  ["172.16.0.0", "the first of 172.16/12"],
  ["172.31.255.255", "the last of 172.16/12"],
  ["192.168.0.0", "the first of 192.168/16"],
  ["192.168.255.255", "the last of 192.168/16"],
  ["100.64.0.0", "the first of 100.64/10"],
  ["100.127.255.255", "the last of 100.64/10"],
  ["169.254.0.0", "the first of 169.254/16"],
  ["169.254.255.255", "the last of 169.254/16"],
  ["127.0.0.1", "loopback"],
  ["0.0.0.0", "unspecified"],
  ["224.0.0.0", "the first multicast"],
  ["fc00::1", "IPv6 unique-local, fc00::/7"],
  ["fd00::1", "IPv6 unique-local, fd00::/8"],
  ["fe80::1", "IPv6 link-local"],
  ["ff02::1", "IPv6 multicast"],
] as const;

/* Counted: just outside each ignored range, so the key is the address itself. */
const COUNTED = [
  ["9.255.255.255", "just below 10/8"],
  ["11.0.0.0", "just above 10/8"],
  ["172.15.255.255", "just below 172.16/12"],
  ["172.32.0.0", "just above 172.16/12"],
  ["192.167.255.255", "just below 192.168/16"],
  ["192.169.0.0", "just above 192.168/16"],
  ["100.63.255.255", "just below 100.64/10"],
  ["100.128.0.0", "just above 100.64/10"],
  ["169.253.255.255", "just below 169.254/16"],
  ["169.255.0.0", "just above 169.254/16"],
] as const;

describe("which addresses can tell visitors apart, and what they are counted under (#2173)", () => {
  it.each([
    ["IPv6 loopback", "::1"],
    ["IPv6 unspecified", "::"],
    ["no address at all", null],
  ])("%s is not usable", (_name, address) => {
    expect(addressLimitKey(address)).toBeNull();
  });

  it.each([
    ["a documentation address", "203.0.113.9"],
    ["an IPv6 documentation address", "2001:db8:1:2::1"],
  ])("%s is usable", (_name, address) => {
    expect(addressLimitKey(address)).not.toBeNull();
  });

  it("an IPv4 address is counted whole: two addresses next to each other are two keys, one address is one key", () => {
    expect(addressLimitKey("203.0.113.9")).toBe(addressLimitKey("203.0.113.9"));
    expect(addressLimitKey("203.0.113.9")).not.toBe(addressLimitKey("203.0.113.10"));
  });

  it("an IPv6 address is counted by its /64: the same /64 is one key, another /64 is another", () => {
    expect(addressLimitKey("2001:db8:1:2:aaaa::1")).toBe(addressLimitKey("2001:db8:1:2:bbbb::2"));
    expect(addressLimitKey("2001:db8:1:2:aaaa::1")).not.toBe(addressLimitKey("2001:db8:1:3::1"));
  });

  it("the same /64 written out in full is the same key", () => {
    expect(addressLimitKey("2001:db8:1:2:aaaa::1")).toBe(addressLimitKey("2001:0db8:0001:0002:0:0:0:5"));
  });

  it("an IPv4 key and an IPv6 key are never the same", () => {
    expect(addressLimitKey("203.0.113.9")).not.toBe(addressLimitKey("2001:db8:1:2::1"));
  });
});

describe("ignored and counted addresses, one case each (#2173)", () => {
  it.each(IGNORED)("%s (%s) is ignored", (address) => {
    expect(addressLimitKey(address)).toBeNull();
  });

  it.each(COUNTED)("%s (%s) is counted under the address itself", (address) => {
    expect(addressLimitKey(address)).toBe(address);
  });

  it("an ignored IPv4 address written IPv4-mapped is ignored too", () => {
    expect(addressLimitKey("::ffff:10.0.0.0")).toBeNull();
  });
});

describe("a forwarded ignored address (#2173)", () => {
  const saved = process.env.ORBIT_TRUSTED_PROXIES;
  afterEach(() => {
    if (saved === undefined) delete process.env.ORBIT_TRUSTED_PROXIES;
    else process.env.ORBIT_TRUSTED_PROXIES = saved;
  });

  it.each(IGNORED)("from a named proxy, a header naming %s (%s) is forwarded, that address, and no limit key", (address) => {
    process.env.ORBIT_TRUSTED_PROXIES = PROXY;
    expect(requestAddress(PROXY, address)).toEqual({ address, limitKey: null, kind: "forwarded" });
  });
});
