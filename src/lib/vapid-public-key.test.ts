import { describe, expect, it } from "vitest";

import { generateVapidKeyPair } from "./vapid-keys";

// #2055 T1: the public key is a pure function of the private key, in a module
// with no engine imports (src/lib/vapid-public-key.ts, not yet written).

const load = async () => (await import("./vapid-public-key")).deriveVapidPublicKey;

describe("deriveVapidPublicKey (#2055 T1)", () => {
  it("gives a generated pair's public key from its private key", async () => {
    const derive = await load();
    const pair = generateVapidKeyPair();
    expect(derive(pair.privateKey)).toBe(pair.publicKey);
  });

  it.each([
    ["an empty string", ""],
    ["42 characters", "A".repeat(42)],
    ["44 characters", "A".repeat(44)],
    ["a character outside base64url", `${"A".repeat(42)}+`],
  ])("gives undefined for %s", async (_label, value) => {
    const derive = await load();
    expect(derive(value)).toBeUndefined();
  });
});
