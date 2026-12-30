import { afterEach, describe, expect, it, vi } from "vitest";
import type { AuthConfig } from "../env";
import {
  CLAIM_COOKIE_TTL_SECONDS,
  claimCookieName,
  clearClaimCookie,
  formatClaimNotice,
  generateClaim,
  hasActiveClaim,
  hasClaimProof,
  normaliseClaim,
  sealClaimProof,
  setActiveClaimForTests,
  setBootstrapClockForTests,
  setClaimCookie,
  verifyClaim,
} from "./bootstrap";
import { sealProof } from "./crypto";
import { VERIFICATION_MAX_CONCURRENT, VERIFICATION_MAX_QUEUED, verificationGate } from "./verification-gate";
import { log } from "../logger";
import { lockoutMs } from "../../server/local-credentials";
import { nextTurn } from "../../../scripts/test-wait.mjs";

const config: AuthConfig = {
  appUrl: new URL("https://orbit.example.org"),
  sessionSecret: "test-secret-that-is-at-least-thirty-two-characters",
  sessionTtlSeconds: 3600,
  secureCookies: true,
  oidc: null,
};

/** The cookie jar a route writes into, reduced to what these assertions read. */
function jar() {
  const written = new Map<string, { value: string; options: Record<string, unknown> }>();
  return {
    written,
    cookies: {
      get: (name: string) => written.get(name)?.value,
      set: (name: string, value: string, options: Record<string, unknown>) => {
        written.set(name, { value, options });
      },
    },
  };
}

afterEach(() => {
  setActiveClaimForTests(undefined);
  setBootstrapClockForTests(undefined);
});

describe("the claim code", () => {
  it("is 32 bytes of base32 in groups of four", () => {
    const claim = generateClaim();
    // 256 bits at 5 bits a character: 52 characters, the last one padded.
    expect(claim.normalised).toHaveLength(52);
    expect(claim.normalised).toMatch(/^[A-Z2-7]{52}$/);
    expect(claim.display).toBe(claim.normalised.match(/.{1,4}/gu)!.join("-"));
    expect(generateClaim().normalised).not.toBe(claim.normalised);
  });

  it("ignores case, spacing and hyphens on entry", () => {
    expect(normaliseClaim(" abcd-efgh ijkl ")).toBe("ABCDEFGHIJKL");
  });
});

describe("the notice printed at start-up", () => {
  const claim = { normalised: "ABCDEFGH", display: "ABCD-EFGH" };

  it("names the link and the bare code, in that order", () => {
    expect(formatClaimNotice(claim, config, "text")).toBe(
      [
        "Orbit is not yet claimed. Open this link to create the first administrator:",
        "  https://orbit.example.org/#claim=ABCD-EFGH",
        "or enter the code by hand on the sign-in screen: ABCD-EFGH",
      ].join("\n"),
    );
  });

  it("carries the code in the fragment, never in a query string", () => {
    const link = new URL(formatClaimNotice(claim, config, "text").split("\n")[1].trim());
    expect(link.hash).toBe("#claim=ABCD-EFGH");
    expect(link.search).toBe("");
  });

  it("is one JSON object under ORBIT_LOG_FORMAT=json", () => {
    expect(JSON.parse(formatClaimNotice(claim, config, "json"))).toEqual({
      event: "bootstrap.claim",
      url: "https://orbit.example.org/#claim=ABCD-EFGH",
      code: "ABCD-EFGH",
    });
  });
});

describe("verifying an entered code", () => {
  it("refuses everything when this process holds no code", async () => {
    expect(hasActiveClaim()).toBe(false);
    expect(await verifyClaim("ABCD-EFGH")).toEqual({ accepted: false, refusal: "unavailable" });
  });

  it("accepts the code however it was typed, and refuses anything else", async () => {
    const claim = generateClaim();
    setActiveClaimForTests(claim);
    expect(await verifyClaim(claim.display.toLowerCase())).toEqual({ accepted: true });
    expect(await verifyClaim(claim.normalised)).toEqual({ accepted: true });
    expect(await verifyClaim(`${claim.normalised.slice(0, -1)}X`)).toEqual({ accepted: false, refusal: "mismatch" });
    expect(await verifyClaim("")).toEqual({ accepted: false, refusal: "mismatch" });
  });

  it("accepts the right code while the backoff is locked, and refuses a wrong one as throttled without logging", async () => {
    const claim = generateClaim();
    setActiveClaimForTests(claim);
    let now = 1_000_000;
    setBootstrapClockForTests(() => now);

    for (let attempt = 0; attempt < 6; attempt += 1) {
      expect(await verifyClaim("WRONG")).toEqual({ accepted: false, refusal: "mismatch" });
    }

    const warned = vi.spyOn(log, "warn");
    try {
      now += 500;
      expect(await verifyClaim("WRONG")).toEqual({ accepted: false, refusal: "throttled" });
      expect(warned).not.toHaveBeenCalled();
    } finally {
      warned.mockRestore();
    }

    expect(await verifyClaim(claim.display)).toEqual({ accepted: true });
  });
});

describe("the claim backoff", () => {
  /** A live code and a fake clock the test advances; the sixth failure locks for one second. */
  function startBackoff() {
    const claim = generateClaim();
    setActiveClaimForTests(claim);
    const clock = { now: 1_000_000 };
    setBootstrapClockForTests(() => clock.now);
    return { claim, clock };
  }

  it("does not move the lock's end when a wrong code is refused while locked", async () => {
    const { clock } = startBackoff();
    for (let attempt = 0; attempt < 6; attempt += 1) await verifyClaim("WRONG");

    clock.now += 900;
    expect(await verifyClaim("WRONG")).toEqual({ accepted: false, refusal: "throttled" });
    // The first lock was one second from the sixth failure; it still ends there.
    clock.now += 101;
    expect(await verifyClaim("WRONG")).toEqual({ accepted: false, refusal: "mismatch" });
  });

  it("counts a wrong code while not locked and sets the lock from the failure count", async () => {
    const { clock } = startBackoff();
    for (let attempt = 0; attempt < 5; attempt += 1) {
      expect(await verifyClaim("WRONG")).toEqual({ accepted: false, refusal: "mismatch" });
    }
    // Sixth failure: one second. Seventh: two.
    expect(await verifyClaim("WRONG")).toEqual({ accepted: false, refusal: "mismatch" });
    clock.now += 999;
    expect(await verifyClaim("WRONG")).toEqual({ accepted: false, refusal: "throttled" });
    clock.now += 2;
    expect(await verifyClaim("WRONG")).toEqual({ accepted: false, refusal: "mismatch" });
    clock.now += 1_999;
    expect(await verifyClaim("WRONG")).toEqual({ accepted: false, refusal: "throttled" });
    clock.now += 2;
    expect(await verifyClaim("WRONG")).toEqual({ accepted: false, refusal: "mismatch" });
  });

  it("returns to zero failures once a code is accepted", async () => {
    const { claim, clock } = startBackoff();
    for (let attempt = 0; attempt < 6; attempt += 1) await verifyClaim("WRONG");
    clock.now += 1_001;
    expect(await verifyClaim(claim.display)).toEqual({ accepted: true });

    // Five free attempts again, none of them locked, and the right code still passes straight after.
    for (let attempt = 0; attempt < 5; attempt += 1) {
      expect(await verifyClaim("WRONG")).toEqual({ accepted: false, refusal: "mismatch" });
    }
    expect(await verifyClaim(claim.display)).toEqual({ accepted: true });
  });

  it("does not use the verification gate: right code, wrong code, and wrong code while locked", async () => {
    const { claim, clock } = startBackoff();
    const gated = vi.spyOn(verificationGate, "run");
    try {
      expect(await verifyClaim(claim.display)).toEqual({ accepted: true });
      expect(await verifyClaim("WRONG")).toEqual({ accepted: false, refusal: "mismatch" });
      for (let attempt = 0; attempt < 5; attempt += 1) await verifyClaim("WRONG");
      clock.now += 500;
      expect(await verifyClaim("WRONG")).toEqual({ accepted: false, refusal: "throttled" });
      expect(gated).not.toHaveBeenCalled();
    } finally {
      gated.mockRestore();
    }
  });

  it("accepts the code typed in lower case with spaces and hyphens while locked", async () => {
    const { claim, clock } = startBackoff();
    for (let attempt = 0; attempt < 6; attempt += 1) await verifyClaim("WRONG");
    clock.now += 500;
    expect(await verifyClaim("WRONG")).toEqual({ accepted: false, refusal: "throttled" });

    const typed = claim.normalised.toLowerCase().match(/.{1,3}/gu)!.join(" - ");
    expect(await verifyClaim(typed)).toEqual({ accepted: true });
  });

  it("counts twenty wrong codes started together one by one in call order, and the lock end never goes down", async () => {
    startBackoff();
    // A clock that moves 10 ms per call, so each call's lock end is distinguishable.
    let ticks = 0;
    setBootstrapClockForTests(() => 1_000_000 + 10 * ticks++);

    const verdicts = await Promise.all(Array.from({ length: 20 }, async () => verifyClaim("WRONG")));
    // Calls 1-6 are the free five and the sixth failure, which sets a one-second lock at call 6's time.
    expect(verdicts.slice(0, 6)).toEqual(Array(6).fill({ accepted: false, refusal: "mismatch" }));
    expect(verdicts.slice(6)).toEqual(Array(14).fill({ accepted: false, refusal: "throttled" }));

    // The lock still ends one second after the sixth call (at 1_000_050), not later or earlier.
    setBootstrapClockForTests(() => 1_001_049);
    expect(await verifyClaim("WRONG")).toEqual({ accepted: false, refusal: "throttled" });
    setBootstrapClockForTests(() => 1_001_051);
    expect(await verifyClaim("WRONG")).toEqual({ accepted: false, refusal: "mismatch" });
  });
});

describe("verifying a code while the verification gate is full", () => {
  /** Fills the application gate: 2 running and 16 waiting, each held until `release`. */
  function fillGate() {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tasks = Array.from({ length: VERIFICATION_MAX_CONCURRENT + VERIFICATION_MAX_QUEUED }, async () =>
      verificationGate.run(async () => held),
    );
    return {
      release,
      done: async () => {
        release();
        await Promise.allSettled(tasks);
      },
    };
  }

  /** The verdict if it is already there, else a marker, so a blocked call cannot hold the test for the queue wait. */
  async function promptly<T>(call: Promise<T>): Promise<T | "still waiting"> {
    call.catch(() => undefined);
    return Promise.race([call, nextTurn().then(() => "still waiting" as const)]);
  }

  let gate: ReturnType<typeof fillGate> | undefined;
  afterEach(async () => {
    await gate?.done();
    gate = undefined;
  });

  it("accepts the right code at once, without any gate task being released", async () => {
    const claim = generateClaim();
    setActiveClaimForTests(claim);
    gate = fillGate();
    expect(verificationGate.running).toBe(VERIFICATION_MAX_CONCURRENT);
    expect(verificationGate.waiting).toBe(VERIFICATION_MAX_QUEUED);

    expect(await promptly(verifyClaim(claim.display))).toEqual({ accepted: true });
    expect(verificationGate.waiting).toBe(VERIFICATION_MAX_QUEUED);
  });

  it("answers a wrong code as a mismatch at once and sets the lock from the clock at that moment", async () => {
    const claim = generateClaim();
    setActiveClaimForTests(claim);
    const clock = { now: 1_000_000 };
    setBootstrapClockForTests(() => clock.now);
    for (let attempt = 0; attempt < 5; attempt += 1) await verifyClaim("WRONG");
    gate = fillGate();

    // The sixth failure: its lock is lockoutMs(6) from now.
    expect(await promptly(verifyClaim("WRONG"))).toEqual({ accepted: false, refusal: "mismatch" });
    clock.now += lockoutMs(6) - 1;
    expect(await promptly(verifyClaim("WRONG"))).toEqual({ accepted: false, refusal: "throttled" });
    clock.now += 2;
    expect(await promptly(verifyClaim("WRONG"))).toEqual({ accepted: false, refusal: "mismatch" });
  });

  it("resolves a code of another length, an empty one and a 100 000 character one as mismatch or throttled", async () => {
    const claim = generateClaim();
    setActiveClaimForTests(claim);
    setBootstrapClockForTests(() => 1_000_000);
    gate = fillGate();

    for (const input of [claim.normalised.slice(0, 10), `${claim.normalised}AAAA`, "", "A".repeat(100_000)]) {
      const verdict = await promptly(verifyClaim(input));
      expect(verdict).toMatchObject({ accepted: false });
      expect(["mismatch", "throttled"]).toContain((verdict as { refusal: string }).refusal);
    }
  });
});

describe("the claim cookie", () => {
  it("is host-scoped, http-only and lives five minutes", async () => {
    const sink = jar();
    setClaimCookie(sink.cookies, await sealClaimProof(config), config);
    const cookie = sink.written.get("__Host-orbit-claim");
    expect(cookie?.options).toMatchObject({
      httpOnly: true,
      secure: true,
      sameSite: "lax",
      path: "/",
      maxAge: 300,
    });
    expect(CLAIM_COOKIE_TTL_SECONDS).toBe(300);
    expect(claimCookieName({ ...config, secureCookies: false })).toBe("orbit-claim");
    expect(claimCookieName(config)).toBe("__Host-orbit-claim");
    expect(cookie?.options).not.toHaveProperty("domain");
  });

  it("opens only for the audience it was sealed with", async () => {
    const sink = jar();
    setClaimCookie(sink.cookies, await sealClaimProof(config), config);
    expect(await hasClaimProof(sink.cookies, config)).toBe(true);

    setClaimCookie(sink.cookies, await sealProof({ claim: true }, "oidc-login-transaction", 300, config), config);
    expect(await hasClaimProof(sink.cookies, config)).toBe(false);
  });

  it("does not accept a valid proof carried under the name the claim cookie had before it was host-bound", async () => {
    const sink = jar();
    const proof = await sealClaimProof(config);
    sink.cookies.set("__Secure-orbit-claim", proof, {});
    expect(await hasClaimProof(sink.cookies, config)).toBe(false);

    sink.cookies.set("__Host-orbit-claim", proof, {});
    expect(await hasClaimProof(sink.cookies, config)).toBe(true);
  });

  it("refuses a missing, forged or five-minute-old cookie", async () => {
    const sink = jar();
    expect(await hasClaimProof(sink.cookies, config)).toBe(false);

    setClaimCookie(sink.cookies, "not-a-sealed-proof", config);
    expect(await hasClaimProof(sink.cookies, config)).toBe(false);

    /* A real cookie, aged past its five minutes. Only `Date` is faked, so
       nothing here waits on a timer that will never fire; `jose` allows five
       seconds of clock skew, which is why the jump clears it. */
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const proof = await sealClaimProof(config);
      setClaimCookie(sink.cookies, proof, config);
      expect(await hasClaimProof(sink.cookies, config)).toBe(true);
      vi.setSystemTime(Date.now() + (CLAIM_COOKIE_TTL_SECONDS + 6) * 1_000);
      expect(await hasClaimProof(sink.cookies, config)).toBe(false);
    } finally {
      vi.useRealTimers();
    }

    clearClaimCookie(sink.cookies, config);
    expect(sink.written.get("__Host-orbit-claim")?.options).toMatchObject({ maxAge: 0, path: "/" });
    expect(await hasClaimProof(sink.cookies, config)).toBe(false);
  });
});
