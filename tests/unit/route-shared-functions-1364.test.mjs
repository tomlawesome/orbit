import { beforeEach, describe, expect, it, vi } from "vitest";

/* #1364: the functions the routes now share, each with the answers the routes gave when they had a copy each. */
const mocks = vi.hoisted(() => ({ discoverProvider: vi.fn() }));
vi.mock("orbit/lib/auth/oidc", async (importOriginal) => ({ ...(await importOriginal()), discoverProvider: mocks.discoverProvider }));

const { assertPasswordBounds, hashNewPassword, rejectionMessage, verifyPassword } = await import("orbit/lib/auth/password");
const { VERIFICATION_MAX_CONCURRENT, VERIFICATION_MAX_QUEUED, verificationGate } = await import("orbit/lib/auth/verification-gate");
const { createPkceChallenge, openLoginTransaction } = await import("orbit/lib/auth/crypto");
const { readLenientJson } = await import("orbit/server/http/body");
const { declaredBytes, documentFilename } = await import("orbit/server/http/document-headers");
const { startOidc } = await import("orbit/server/http/oidc-start");
const { INVITATION_ADDRESS_MAX, INVITATION_ADDRESS_MIN } = await import("orbit/server/invitations");

/** What `run` throws; a plain value when it throws nothing, so the match fails. */
function thrown(run) {
  try {
    return { returned: run() };
  } catch (error) {
    return error;
  }
}

describe("a new password", () => {
  const SHORT = "Use a password of at least 12 characters";
  const LONG = "Use a password of at most 256 characters";

  it("has one message for each reason", () => {
    expect([rejectionMessage("too_short"), rejectionMessage("too_long")]).toEqual([SHORT, LONG]);
  });

  it.each([["", SHORT], ["p".repeat(11), SHORT], ["p".repeat(257), LONG]])("is refused 400 outside its bounds (%#)", (password, message) => {
    expect(thrown(() => assertPasswordBounds(password))).toMatchObject({ name: "AuthError", code: "password_rejected", status: 400, message });
  });

  it.each([12, 256])("passes at %i characters", (length) => {
    expect(() => assertPasswordBounds("p".repeat(length))).not.toThrow();
  });

  it("is hashed so that it verifies", async () => {
    const stored = await hashNewPassword("correct horse battery staple");
    expect(await verifyPassword(stored, "correct horse battery staple")).toMatchObject({ verified: true });
  });

  it("is answered 429 while the gate is full, and hashed again once it is not", async () => {
    /** @type {() => void} */
    let release = () => {};
    const held = new Promise((resolve) => { release = () => resolve(undefined); });
    /* Proven, as a new password is: it would take the place of a caller who has shown no proof. */
    const holders = Array.from({ length: VERIFICATION_MAX_CONCURRENT + VERIFICATION_MAX_QUEUED }, () => verificationGate.run(() => held, "proven"));
    try {
      await expect(hashNewPassword("correct horse battery staple")).rejects.toMatchObject({
        name: "AuthError", code: "too_many_attempts", status: 429, message: "Too many attempts at once; try again shortly",
      });
    } finally {
      release();
      await Promise.all(holders);
    }
    await expect(hashNewPassword("correct horse battery staple")).resolves.toMatch(/^\$argon2id\$/u);
  });

  it("does not call another failure a full gate", async () => {
    await expect(hashNewPassword("short")).rejects.toMatchObject({ name: "PasswordRejectedError" });
  });
});

describe("readLenientJson", () => {
  const request = (body) => new Request("https://orbit.example/", { method: "POST", body, duplex: "half" });

  it("gives the fields of an object", async () => {
    expect(await readLenientJson(request('{"token":"t","n":1}'))).toEqual({ token: "t", n: 1 });
  });

  it.each([["not JSON", '{"token":"t"'], ["null", "null"], ["text", '"token"'], ["a number", "7"], ["an empty body", ""], ["no body at all", undefined]])(
    "gives no fields for %s", async (_what, body) => {
      expect(await readLenientJson(request(body))).toEqual({});
    });

  it("gives an object with no named field for a list", async () => {
    const body = await readLenientJson(request('[{"token":"t"}]'));
    expect(body).toBeInstanceOf(Object);
    expect(body.token).toBeUndefined();
  });

  it("gives no fields for a body that breaks off", async () => {
    const broken = new ReadableStream({ pull: (controller) => controller.error(new Error("the client went away")) });
    expect(await readLenientJson(request(broken))).toEqual({});
  });
});

describe("the document headers", () => {
  it("decodes the filename", () => {
    expect(documentFilename(new Headers({ "x-orbit-filename": "caf%C3%A9%20policy.pdf" }))).toBe("café policy.pdf");
  });

  it.each([
    ["missing", {}, "document_filename_required", "The document filename is required"],
    ["empty", { "x-orbit-filename": "" }, "document_filename_required", "The document filename is required"],
    ["in a broken encoding", { "x-orbit-filename": "%E0%A4%A" }, "document_filename_invalid", "The document filename is invalid"],
  ])("refuses a filename that is %s", (_what, headers, code, message) => {
    expect(thrown(() => documentFilename(new Headers(headers)))).toMatchObject({ name: "AppError", code, message, status: 422 });
  });

  describe.each([["content-length", "x-orbit-declared-bytes"], ["x-orbit-declared-bytes", "content-length"]])("the size in %s", (name, other) => {
    it("is read from that header alone", () => {
      expect(declaredBytes(new Headers({ [name]: "42", [other]: "7" }), name)).toBe(42);
      expect(declaredBytes(new Headers({ [other]: "7" }), name)).toBeUndefined();
    });

    it("keeps nought apart from no size given", () => {
      expect(declaredBytes(new Headers({ [name]: "0" }), name)).toBe(0);
      expect(declaredBytes(new Headers({ [name]: "" }), name)).toBeUndefined();
    });

    it.each(["-1", "1.5", "lots", "9007199254740992"])("is refused as %s", (value) => {
      expect(thrown(() => declaredBytes(new Headers({ [name]: value }), name)))
        .toMatchObject({ name: "AppError", code: "document_size_invalid", message: "The document size is invalid", status: 422 });
    });
  });
});

describe("startOidc", () => {
  const config = {
    appUrl: new URL("https://orbit.example"), sessionSecret: "s".repeat(48), sessionTtlSeconds: 3600, secureCookies: true,
    oidc: { issuer: "https://idp.example", clientId: "orbit", clientSecret: "x", callbackUrl: "https://orbit.example/api/auth/callback", scopes: "openid email", claims: {} },
  };

  beforeEach(() => {
    mocks.discoverProvider.mockReset().mockResolvedValue({ authorization_endpoint: "https://idp.example/authorize" });
  });

  async function start(own) {
    const set = vi.fn();
    const address = new URL(await startOidc({ cookies: { get: () => undefined, set } }, config, own));
    expect(set).toHaveBeenCalledExactlyOnceWith("__Host-orbit-oidc", expect.any(String), expect.objectContaining({ httpOnly: true, secure: true, sameSite: "lax", maxAge: 600, path: "/" }));
    const { state, nonce, codeVerifier, ...carried } = await openLoginTransaction(set.mock.calls[0][1], config);
    return { address, secrets: { state, nonce, codeVerifier }, carried };
  }

  it.each([
    ["a sign-in", { returnTo: "/" }, null],
    ["the first sign-in", { returnTo: "/", bootstrap: true }, null],
    ["a link", { returnTo: "/settings", linkUserId: "u-1" }, null],
    ["a step-up", { returnTo: "/settings", stepUpSessionId: "s-1", intent: "unlink_method", maxAge: 0 }, "0"],
  ])("seals what %s carries, and adds nothing of another's", async (_what, own, maxAge) => {
    const { address, carried } = await start(own);
    expect(carried).toMatchObject(own);
    for (const field of ["bootstrap", "linkUserId", "stepUpSessionId", "intent", "maxAge"]) expect(carried[field]).toBe(own[field]);
    expect(address.searchParams.get("max_age")).toBe(maxAge);
  });

  it("sends the provider the secrets it sealed, three of them, new each time", async () => {
    const first = await start({ returnTo: "/" });
    const second = await start({ returnTo: "/" });
    expect(first.address.origin + first.address.pathname).toBe("https://idp.example/authorize");
    expect(first.address.searchParams.get("state")).toBe(first.secrets.state);
    expect(first.address.searchParams.get("nonce")).toBe(first.secrets.nonce);
    expect(first.address.searchParams.get("code_challenge")).toBe(createPkceChallenge(first.secrets.codeVerifier));
    expect(new Set([...Object.values(first.secrets), ...Object.values(second.secrets)]).size).toBe(6);
  });
});

it("an invitation address runs from 3 to 320 characters", () => {
  expect([INVITATION_ADDRESS_MIN, INVITATION_ADDRESS_MAX]).toEqual([3, 320]);
});
