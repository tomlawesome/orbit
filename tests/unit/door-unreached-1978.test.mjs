import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import {
  DOOR, FAILED, LOCKED, STARTING, UNCONFIGURED, UNREACHED,
  availabilityOf, doorMessageFor, doorModeOf, nextDoorState, phaseOf, readinessOf,
} from "$lib/flight/door-state.js";
import { AVAILABILITY_FIXTURES } from "../../web/src/lib/data/fixtures/sign-in.js";

/*
 * #1978 (split from #1384, row 10): a door that got no answer at all says
 * "Orbit couldn’t be reached.", not "It’s not you, it’s us." Pinned without a
 * browser, like door-state.test.mjs.
 */

const root = path.resolve(import.meta.dirname, "../..");
const signInSource = readFileSync(path.join(root, "web/src/lib/flight/SignIn.svelte"), "utf8");

/** Lifts `fetchJson` out of SignIn.svelte and runs it against a fake `fetch`. */
function liftFetchJson(fakeFetch) {
  const match = /async function fetchJson\(url\) \{[\s\S]*?\n {2}\}\n/u.exec(signInSource);
  if (!match) throw new Error("fetchJson not found in SignIn.svelte");
  return new Function("fetch", "UNREACHED", `${match[0]}\nreturn fetchJson;`)(fakeFetch, UNREACHED);
}

describe("the UNREACHED door state (#1978)", () => {
  it("is its own word, distinct from every other state", () => {
    expect(typeof UNREACHED).toBe("string");
    for (const other of [DOOR, FAILED, LOCKED, STARTING, UNCONFIGURED]) expect(UNREACHED).not.toBe(other);
  });

  it("is what nextDoorState gives for phase UNREACHED, whatever readiness and availability say", () => {
    const availabilities = [
      null,
      { configured: true, contactAddress: null },
      { configured: false, contactAddress: "ops@example.com" },
      { configured: true, contactAddress: null, encryptionKey: "unusable" },
    ];
    for (const readiness of ["ready", "degraded", "maintenance", null]) {
      for (const availability of availabilities) {
        expect(nextDoorState({ phase: UNREACHED, readiness, availability })).toBe(UNREACHED);
      }
    }
  });
});

describe("the words for UNREACHED (#1978)", () => {
  it("says nothing answered, without a tail when no address is set", () => {
    const expected = {
      primary: "Orbit couldn’t be reached.",
      sub: "Nothing answered. Try again in a moment.",
    };
    expect(doorMessageFor(UNREACHED)).toEqual(expected);
    expect(doorMessageFor(UNREACHED, null)).toEqual(expected);
    expect(doorMessageFor(UNREACHED, "")).toEqual(expected);
    expect(doorMessageFor(UNREACHED, "   ")).toEqual(expected);
  });

  it("adds the same tail FAILED adds when an address is set", () => {
    expect(doorMessageFor(UNREACHED, "ops@example.com")).toEqual({
      primary: "Orbit couldn’t be reached.",
      sub: "Nothing answered. Try again in a moment. If it keeps happening, let us know at ops@example.com.",
    });
  });

  it("never says it is Orbit's fault", () => {
    expect(JSON.stringify(doorMessageFor(UNREACHED, "ops@example.com"))).not.toContain("not you");
  });
});

describe("FAILED keeps its ratified words byte for byte (#1978)", () => {
  it("without an address", () => {
    for (const address of [undefined, null, "", "  "]) {
      expect(doorMessageFor(FAILED, address)).toEqual({
        primary: "Orbit couldn’t open safely.",
        sub: "It’s not you, it’s us.",
      });
    }
  });

  it("with an address", () => {
    expect(doorMessageFor(FAILED, "ops@example.com")).toEqual({
      primary: "Orbit couldn’t open safely.",
      sub: "It’s not you, it’s us. If it keeps happening, let us know at ops@example.com.",
    });
  });
});

describe("SignIn.svelte's fetchJson (#1978)", () => {
  it("gives the UNREACHED marker when fetch itself rejects", async () => {
    const fetchJson = liftFetchJson(() => Promise.reject(new TypeError("Failed to fetch")));
    expect(await fetchJson("/api/auth/availability")).toBe(UNREACHED);
  });

  it("gives null for a 200 whose body is not JSON", async () => {
    const fetchJson = liftFetchJson(async () => new Response("<html>nope</html>", { status: 200 }));
    expect(await fetchJson("/api/health")).toBeNull();
  });

  it("gives the parsed body for JSON", async () => {
    const fetchJson = liftFetchJson(async () => new Response(JSON.stringify({ status: "ready" }), { status: 200 }));
    expect(await fetchJson("/api/health")).toEqual({ status: "ready" });
  });
});

/** Lifts `fetchJson` and `checkOnce` together, with door-state.js's imports injected. */
function liftCheckOnce(fakeFetch) {
  const grab = (name) => {
    const match = new RegExp(`async function ${name}\\([^)]*\\) \\{[\\s\\S]*?\\n {2}\\}\\n`, "u").exec(signInSource);
    if (!match) throw new Error(`${name} not found in SignIn.svelte`);
    return match[0];
  };
  return new Function(
    "fetch", "UNREACHED", "phaseOf", "availabilityOf", "readinessOf", "nextDoorState", "doorModeOf",
    `${grab("fetchJson")}\n${grab("checkOnce")}\nreturn checkOnce;`,
  )(fakeFetch, UNREACHED, phaseOf, availabilityOf, readinessOf, nextDoorState, doorModeOf);
}

const json = (body) => new Response(JSON.stringify(body), { status: 200 });

describe("SignIn.svelte's checkOnce (#1978)", () => {
  it("is UNREACHED when the availability fetch rejects", async () => {
    const checkOnce = liftCheckOnce(() => Promise.reject(new TypeError("Failed to fetch")));
    expect((await checkOnce()).state).toBe(UNREACHED);
  });

  it("is FAILED when availability answers running and configured but the health fetch rejects", async () => {
    const checkOnce = liftCheckOnce(async (url) => {
      if (url === "/api/auth/availability") return json(AVAILABILITY_FIXTURES.provider);
      throw new TypeError("Failed to fetch");
    });
    expect((await checkOnce()).state).toBe(FAILED);
  });

  it("is FAILED when availability answers with a body that is not JSON", async () => {
    const checkOnce = liftCheckOnce(async () => new Response("<html>nope</html>", { status: 200 }));
    expect((await checkOnce()).state).toBe(FAILED);
  });
});
