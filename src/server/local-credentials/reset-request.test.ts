import { beforeEach, describe, expect, it, vi } from "vitest";
import { AppError } from "@/lib/app-error";

/**
 * One account's turn in the reset send stage, when the account's password
 * changes between reading it and writing the link. The link is refused under
 * the account's lock (409 `password_changed`); the turn then has nobody left to
 * mail, so it ends `not_eligible`, which is logged at info, not as a warning
 * that mail is degraded on a relay that is fine.
 *
 * Every collaborator is a stub: the database reads, the link write, the send.
 */

const PASSWORD_SET_AT = new Date("2026-12-01T10:00:00.000Z");

const mocks = vi.hoisted(() => ({
  readRecipient: vi.fn(),
  mayResetByMail: vi.fn(),
  persistSetupToken: vi.fn(),
  settleResetToken: vi.fn(),
  discardUnsentResetToken: vi.fn(),
  sendBoundedMail: vi.fn(),
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock("@/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/db")>()),
  /* No link of the account is live and none was made lately. */
  getDb: () => ({ select: () => ({ from: () => ({ where: async () => [] }) }) }),
}));
vi.mock("@/lib/logger", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/logger")>()), log: mocks.log }));
vi.mock("@/server/invitations/send", () => ({ sendBoundedMail: mocks.sendBoundedMail }));
vi.mock("@/server/local-credentials", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/local-credentials")>()),
  mayResetByMail: mocks.mayResetByMail,
  persistSetupToken: mocks.persistSetupToken,
  settleResetToken: mocks.settleResetToken,
  discardUnsentResetToken: mocks.discardUnsentResetToken,
}));
vi.mock("@/server/local-credentials/setup-mail", () => ({
  readRecipient: mocks.readRecipient,
  setupLink: (token: string) => `https://orbit.example/setup/${token}`,
}));

const { createPasswordResetSender } = await import("./reset-request");

const recipient = {
  id: "user-1",
  displayName: "Reset Tester",
  email: "reset@example.test",
  emailIndex: "index-1",
  passwordChangedAt: PASSWORD_SET_AT,
};

beforeEach(() => {
  for (const mock of [...Object.values(mocks).filter((value) => typeof value === "function"), ...Object.values(mocks.log)]) (mock as ReturnType<typeof vi.fn>).mockReset();
  mocks.readRecipient.mockResolvedValue({ recipient, addressState: undefined, hasCredential: true, disabledAt: null });
  mocks.mayResetByMail.mockResolvedValue(true);
  mocks.persistSetupToken.mockResolvedValue(true);
});

const changed = () => new AppError("password_changed", "This account's password changed while the link was being sent", 409);

describe("a reset turn whose password changed before the link was written", () => {
  it("hands the password's last change, as read, to the link write", async () => {
    mocks.sendBoundedMail.mockResolvedValue({ maybeDelivered: false });

    await createPasswordResetSender({ mailer: null }).handle("user-1");

    expect(mocks.persistSetupToken).toHaveBeenCalledTimes(1);
    expect(mocks.persistSetupToken.mock.calls[0][3]).toMatchObject({ passwordChangedAt: PASSWORD_SET_AT });
  });

  it("ends not_eligible, sends nothing, and logs at info with no warning", async () => {
    mocks.persistSetupToken.mockRejectedValue(changed());

    const outcome = await createPasswordResetSender({ mailer: null }).handle("user-1");

    expect(outcome).toBe("not_eligible");
    expect(mocks.sendBoundedMail).not.toHaveBeenCalled();
    expect(mocks.log.warn).not.toHaveBeenCalled();
    expect(mocks.log.info).toHaveBeenCalledTimes(1);
    expect(mocks.log.info.mock.calls[0][0]).toMatchObject({ event: "auth.reset", state: "completed" });
  });

  it("still ends send_failed, with a warning, for a failure that is not a moved account", async () => {
    mocks.persistSetupToken.mockRejectedValue(new Error("the database went away"));

    expect(await createPasswordResetSender({ mailer: null }).handle("user-1")).toBe("send_failed");
    expect(mocks.log.warn).toHaveBeenCalledTimes(1);
  });
});
