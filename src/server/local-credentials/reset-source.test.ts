import { describe, expect, it } from "vitest";
import { resetRequestSource } from "./reset-source";

/**
 * WHO A FORGOTTEN-PASSWORD REQUEST COMES FROM (#2172, ADR-0055 section 2):
 * the visitor's IPv4 address, or the /64 of an IPv6 one, which is what its
 * share of the intake is counted by. Apart from one private address, only
 * documentation ranges appear here: 192.0.2.0/24, 198.51.100.0/24,
 * 203.0.113.0/24, 2001:db8::/32 and 3fff::/20.
 */

describe("the source of a request", () => {
  it("is the visitor's own address for IPv4", () => {
    expect(resetRequestSource("192.0.2.17", null, undefined)).toBe("192.0.2.17");
    expect(resetRequestSource("192.0.2.18", null, undefined)).not.toBe(resetRequestSource("192.0.2.17", null, undefined));
  });

  it("is one source for every IPv6 address of one /64, however it is written", () => {
    const sameBlock = [
      "2001:db8::1",
      "2001:db8:0:0::2",
      "2001:db8:0:0:ffff::5",
      "2001:0db8:0000:0000:0000:0000:0000:0001",
      "2001:DB8:0:0:abcd:ef01:2345:6789",
    ].map((address) => resetRequestSource(address, null, undefined));

    expect(sameBlock[0]).not.toBeNull();
    expect(new Set(sameBlock).size).toBe(1);
  });

  it("is another source for the next /64, in any spelling", () => {
    const first = resetRequestSource("2001:db8::1", null, undefined);
    const others = [
      "2001:db8:0:1::5",
      "2001:db8:0:1:0:0:0:5",
      "2001:0db8:0000:0001:0000:0000:0000:0005",
      "2001:db8:0:2::1",
      "3fff::1",
    ].map((address) => resetRequestSource(address, null, undefined));

    for (const other of others) expect(other).not.toBe(first);
    expect(new Set(others.slice(0, 3)).size).toBe(1);
  });

  it("keeps the network half when :: stands inside the first four groups and groups after it belong to the network", () => {
    /* 2001:db8:0:5:1:2:3:4 is written out in full by the platform, so :: never
       stays in it. 3fff::/20 is the second IPv6 documentation range (RFC 9637);
       its short form keeps :: over groups two and three, and the network's
       fourth group comes after it. */
    const five = resetRequestSource("3fff::5:1:2:3:4", null, undefined);
    const nine = resetRequestSource("3fff::9:1:2:3:4", null, undefined);

    expect(five).not.toBe(nine);
    expect(resetRequestSource("3fff:0:0:5::1", null, undefined)).toBe(five);
    expect(resetRequestSource("3fff:0:0:5:ffff:ffff:ffff:ffff", null, undefined)).toBe(five);
    expect(resetRequestSource("3fff:0:0:9::1", null, undefined)).toBe(nine);
  });

  it("keeps the network half for the same shape inside 2001:db8::/32", () => {
    const five = resetRequestSource("2001:db8::5:1:2:3:4", null, undefined);
    const nine = resetRequestSource("2001:db8::9:1:2:3:4", null, undefined);

    expect(five).not.toBe(nine);
    expect(resetRequestSource("2001:db8:0:5::1", null, undefined)).toBe(five);
  });

  it("is not told apart between an IPv6 /64 and an IPv4 address", () => {
    expect(resetRequestSource("2001:db8::1", null, undefined)).not.toBe(resetRequestSource("192.0.2.1", null, undefined));
  });

  it("still has a source for a private address: only sign-in counting ignores those", () => {
    expect(resetRequestSource("192.168.0.0", null, undefined)).not.toBeNull();
  });

  it("is null when there is no address", () => {
    expect(resetRequestSource(null, null, undefined)).toBeNull();
    expect(resetRequestSource(null, "203.0.113.9", "198.51.100.0/24")).toBeNull();
  });

  it("ignores a forwarded header when no proxy is trusted", () => {
    expect(resetRequestSource("192.0.2.17", "203.0.113.9", undefined)).toBe("192.0.2.17");
  });

  it("ignores a forwarded header from a peer that is not a trusted proxy", () => {
    expect(resetRequestSource("192.0.2.17", "203.0.113.9", "198.51.100.0/24")).toBe("192.0.2.17");
  });

  it("counts the visitor named in the header when the peer is a trusted proxy", () => {
    expect(resetRequestSource("198.51.100.5", "203.0.113.9", "198.51.100.0/24")).toBe("203.0.113.9");
    expect(resetRequestSource("198.51.100.5", "203.0.113.9", "198.51.100.0/24"))
      .not.toBe(resetRequestSource("198.51.100.5", "203.0.113.10", "198.51.100.0/24"));
  });

  it("counts an IPv6 visitor behind a trusted proxy by its /64", () => {
    const one = resetRequestSource("198.51.100.5", "2001:db8::1", "198.51.100.0/24");
    const sameBlock = resetRequestSource("198.51.100.5", "2001:db8:0:0:1::9", "198.51.100.0/24");
    const nextBlock = resetRequestSource("198.51.100.5", "2001:db8:0:1::1", "198.51.100.0/24");

    expect(one).not.toBeNull();
    expect(sameBlock).toBe(one);
    expect(nextBlock).not.toBe(one);
  });

  it("is null for a setting that cannot be read", () => {
    for (const setting of ["not-an-address", "198.51.100.0/24, nonsense", "0.0.0.0/0"]) {
      expect(resetRequestSource("192.0.2.17", "203.0.113.9", setting), setting).toBeNull();
    }
  });
});
