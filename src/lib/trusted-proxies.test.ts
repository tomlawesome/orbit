import { describe, expect, it } from "vitest";
import { parseTrustedProxies } from "./trusted-proxies";

/*
 * ADR-0054 section 1 (#2173): ORBIT_TRUSTED_PROXIES is a comma-separated list
 * of IPv4 or IPv6 addresses or CIDR ranges, at most 32 entries, no host names
 * and no keywords. Unset or empty means no proxy is trusted. A value that does
 * not parse is `null`.
 */

const entries = (count: number) => Array.from({ length: count }, (_, index) => `192.0.2.${index + 1}`).join(",");

describe("the trusted proxies setting is read as a list of addresses and ranges (#2173)", () => {
  it.each([undefined, "", "   "])("%j is an empty list: nothing is trusted", (text) => {
    const list = parseTrustedProxies(text);
    expect(list).not.toBeNull();
    expect(list?.size).toBe(0);
    expect(list?.includes("192.0.2.1")).toBe(false);
    expect(list?.includes("2001:db8::1")).toBe(false);
  });

  it("reads one address of each family and says which addresses it holds", () => {
    const list = parseTrustedProxies("192.0.2.1, 2001:db8:1::/48");
    expect(list?.size).toBe(2);
    expect(list?.includes("192.0.2.1")).toBe(true);
    expect(list?.includes("192.0.2.2")).toBe(false);
    expect(list?.includes("2001:db8:1:ffff::5")).toBe(true);
    expect(list?.includes("2001:db8:2::1")).toBe(false);
  });

  it("reads ranges: an address inside holds, the next one outside does not", () => {
    const list = parseTrustedProxies("198.51.100.0/25,2001:db8:a::/48");
    expect(list?.size).toBe(2);
    expect(list?.includes("198.51.100.127")).toBe(true);
    expect(list?.includes("198.51.100.128")).toBe(false);
    expect(list?.includes("2001:db8:a:1::1")).toBe(true);
    expect(list?.includes("2001:db8:b::1")).toBe(false);
  });

  it("holds a single address as that address alone", () => {
    const list = parseTrustedProxies("192.0.2.77");
    expect(list?.size).toBe(1);
    expect(list?.includes("192.0.2.77")).toBe(true);
    expect(list?.includes("192.0.2.78")).toBe(false);
  });

  it("ignores spaces around entries", () => {
    const list = parseTrustedProxies("  192.0.2.1 ,\t192.0.2.2  ");
    expect(list?.size).toBe(2);
    expect(list?.includes("192.0.2.2")).toBe(true);
  });

  it("accepts 32 entries", () => {
    expect(parseTrustedProxies(entries(32))?.size).toBe(32);
  });

  it.each([
    ["a host name", "proxy.example"],
    ["a host name beside an address", "192.0.2.1,proxy.example"],
    ["an IPv4 prefix over 32", "198.51.100.0/33"],
    ["an IPv6 prefix over 128", "2001:db8::/129"],
    ["a keyword", "private"],
    ["33 entries", entries(33)],
  ])("rejects %s", (_name, text) => {
    expect(parseTrustedProxies(text)).toBeNull();
  });
});
