import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const webPushMock = vi.hoisted(() => ({
  setVapidDetails: vi.fn(),
  sendNotification: vi.fn(async () => ({ statusCode: 201, body: "", headers: {} })),
}));
vi.mock("web-push", () => ({ default: webPushMock }));

import { generateVapidKeyPair } from "@/lib/vapid-keys";
import { createDefaultNotificationProviders, getNotificationWorkerConfig } from "./notification-worker";

// #2055 T2-T9: the app works the public push key out from the private key, so
// the two can never disagree. New module src/server/push-keys.ts (not yet
// written) is loaded inside each test so a missing module fails that test, not
// the whole file.

const loadKeys = () => import("./push-keys");
const directories: string[] = [];

function keyFile(contents: string): string {
  const directory = mkdtempSync(join(tmpdir(), "orbit-push-keys-"));
  directories.push(directory);
  const path = join(directory, "vapid-private-key");
  writeFileSync(path, contents, { mode: 0o600 });
  return path;
}

const base = { NODE_ENV: "test", VAPID_SUBJECT: "mailto:ops@example.test" };
const env = (extra: Record<string, string>): NodeJS.ProcessEnv => ({ ...base, ...extra }) as NodeJS.ProcessEnv;

beforeEach(() => webPushMock.setVapidDetails.mockClear());
afterEach(() => directories.splice(0).forEach((directory) => rmSync(directory, { recursive: true, force: true })));

describe("the app's push keys (#2055)", () => {
  it("T2: a record of another pair does not win; web-push gets B's public and B's private", () => {
    const a = generateVapidKeyPair();
    const b = generateVapidKeyPair();
    const config = getNotificationWorkerConfig(env({ VAPID_PUBLIC_KEY: a.publicKey, VAPID_PRIVATE_KEY_FILE: keyFile(`${b.privateKey}\n`) }));
    expect(config.vapidPublicKey).toBe(b.publicKey);
    createDefaultNotificationProviders(config);
    expect(webPushMock.setVapidDetails).toHaveBeenCalledWith(base.VAPID_SUBJECT, b.publicKey, b.privateKey);
  });

  it("T3: pushPublicKey gives the same key as the worker, B's", async () => {
    const { pushPublicKey } = await loadKeys();
    const a = generateVapidKeyPair();
    const b = generateVapidKeyPair();
    const environment = env({ VAPID_PUBLIC_KEY: a.publicKey, VAPID_PRIVATE_KEY_FILE: keyFile(`${b.privateKey}\n`) });
    expect(pushPublicKey(environment)).toBe(b.publicKey);
    expect(pushPublicKey(environment)).toBe(getNotificationWorkerConfig(environment).vapidPublicKey);
  });

  it("T4: an empty record with a valid private key still gives the derived key from both readers", async () => {
    const { pushPublicKey } = await loadKeys();
    const pair = generateVapidKeyPair();
    const environment = env({ VAPID_PUBLIC_KEY: "", VAPID_PRIVATE_KEY_FILE: keyFile(`${pair.privateKey}\n`) });
    expect(getNotificationWorkerConfig(environment).vapidPublicKey).toBe(pair.publicKey);
    expect(pushPublicKey(environment)).toBe(pair.publicKey);
  });

  it("T5: a private key that does not derive reads as push not configured, and web-push is never given it", () => {
    const environment = env({ VAPID_PUBLIC_KEY: generateVapidKeyPair().publicKey, VAPID_PRIVATE_KEY: "private-key" });
    const config = getNotificationWorkerConfig(environment);
    expect(config.vapidPublicKey).toBe("");
    createDefaultNotificationProviders(config);
    expect(webPushMock.setVapidDetails).not.toHaveBeenCalled();
    // The worker's delivery step (push_unconfigured) and the administrator's
    // provider state (unconfigured) both test exactly this three-value check
    // (notification-worker.ts and admin-operations.ts), so an empty public key
    // is what makes both of them say "not configured".
    expect(Boolean(config.vapidSubject && config.vapidPublicKey && config.vapidPrivateKey)).toBe(false);
  });

  it("T6: no private key at all, a record set: both readers give an empty key", async () => {
    const { pushPublicKey } = await loadKeys();
    const environment = env({ VAPID_PUBLIC_KEY: generateVapidKeyPair().publicKey });
    expect(getNotificationWorkerConfig(environment).vapidPublicKey).toBe("");
    expect(pushPublicKey(environment)).toBe("");
  });

  it("T7: the direct form (VAPID_PRIVATE_KEY, no file) behaves as T2", async () => {
    const { pushPublicKey } = await loadKeys();
    const a = generateVapidKeyPair();
    const b = generateVapidKeyPair();
    const environment = env({ VAPID_PUBLIC_KEY: a.publicKey, VAPID_PRIVATE_KEY: b.privateKey });
    const config = getNotificationWorkerConfig(environment);
    expect(config.vapidPublicKey).toBe(b.publicKey);
    expect(pushPublicKey(environment)).toBe(b.publicKey);
    createDefaultNotificationProviders(config);
    expect(webPushMock.setVapidDetails).toHaveBeenCalledWith(base.VAPID_SUBJECT, b.publicKey, b.privateKey);
  });

  it.each([["a newline", "\n"], ["a CRLF", "\r\n"]])("T8: a key file ending in %s still derives", async (_label, ending) => {
    const { pushPublicKey } = await loadKeys();
    const pair = generateVapidKeyPair();
    const environment = env({ VAPID_PUBLIC_KEY: generateVapidKeyPair().publicKey, VAPID_PRIVATE_KEY_FILE: keyFile(`${pair.privateKey}${ending}`) });
    expect(pushPublicKey(environment)).toBe(pair.publicKey);
    expect(getNotificationWorkerConfig(environment).vapidPublicKey).toBe(pair.publicKey);
  });

  it("T9: a key file that is not there gives an empty key from pushPublicKey and does not throw", async () => {
    const { pushPublicKey } = await loadKeys();
    const environment = env({ VAPID_PUBLIC_KEY: generateVapidKeyPair().publicKey, VAPID_PRIVATE_KEY_FILE: join(tmpdir(), "orbit-no-such-dir", "vapid-private-key") });
    expect(() => pushPublicKey(environment)).not.toThrow();
    expect(pushPublicKey(environment)).toBe("");
  });
});
