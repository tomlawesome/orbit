// #1974: the pill's "is it still moving?" rule, and the rested-pill loop.
import { describe, expect, it } from "vitest";
import { pillMotion, restedPill, PILL_ARRIVE_MS } from "../../web/tests/fidelity/pill-motion.js";

const fade = (over = {}) => ({ property: "opacity", playState: "finished", pending: false, to: 1, ...over });
const state = (over = {}) => ({ inlineOpacity: "", opacity: 1, transitions: [], ...over });

describe("pillMotion (#1974)", () => {
  it("a finished fade whose style lags (0.16, ends at 1) is moving", () => {
    expect(pillMotion(state({ opacity: 0.16, transitions: [fade()] }))).toBe("moving");
  });
  it("a finished fade at its end value is still", () => {
    expect(pillMotion(state({ opacity: 1, transitions: [fade()] }))).toBe("still");
  });
  it("no transition and opacity 0.3 is still (reported as faint)", () => {
    expect(pillMotion(state({ opacity: 0.3 }))).toBe("still");
  });
  it("a running fade is moving", () => {
    expect(pillMotion(state({ transitions: [fade({ playState: "running" })] }))).toBe("moving");
  });
  it("a pending fade is moving", () => {
    expect(pillMotion(state({ transitions: [fade({ playState: "idle", pending: true })] }))).toBe("moving");
  });
  it("inline opacity 0 is moving", () => {
    expect(pillMotion(state({ inlineOpacity: "0", opacity: 0 }))).toBe("moving");
  });
  /* The guards that keep the new rule from hiding a faint pill (review of cce213f7c). */
  it("a finished fade that ended faint (.38, ends at .38) is still, so it is reported as faint", () => {
    expect(pillMotion(state({ opacity: 0.38, transitions: [fade({ to: 0.38 })] }))).toBe("still");
  });
  it("a finished fade with no readable end value is still", () => {
    expect(pillMotion(state({ opacity: 0.3, transitions: [fade({ to: null })] }))).toBe("still");
  });
  it("a finished transition on another property is ignored", () => {
    expect(pillMotion(state({ opacity: 0.3, transitions: [fade({ property: "transform" })] }))).toBe("still");
  });
});

describe("restedPill (#1974)", () => {
  it("a pill that never arrives settles 3 times and returns the moving fault", async () => {
    let settles = 0;
    const faults = await restedPill({
      settle: async () => { settles++; },
      sample: async () => ({ faults: ["pill moving between places (opacity 0.10, home)"] }),
    });
    expect(settles).toBe(3);
    expect(faults).toHaveLength(1);
    expect(faults[0].startsWith("pill moving")).toBe(true);
  });
  it("a faint pill stops after one round and returns that fault", async () => {
    let settles = 0;
    const faults = await restedPill({
      settle: async () => { settles++; },
      sample: async () => ({ faults: ["pill faint (opacity 0.30, home)"] }),
    });
    expect(settles).toBe(1);
    expect(faults).toHaveLength(1);
    expect(faults[0].startsWith("pill faint")).toBe(true);
  });
});

describe("PILL_ARRIVE_MS (#1974)", () => {
  it("is 20000", () => {
    expect(PILL_ARRIVE_MS).toBe(20000);
  });
});
