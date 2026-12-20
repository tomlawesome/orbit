import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/*
 * #1151 W2-R7: `notificationclick` finds the matching tab via
 * `clients.matchAll()`, then calls `.focus()` on it. If that tab closes in
 * the window between `matchAll()` resolving and `.focus()` running, the
 * client is gone and `.focus()` rejects -- with no `.catch()`, the whole
 * `waitUntil` promise rejects and the tap is simply dropped: no window opens
 * at all, and the reader who tapped the notification sees nothing happen.
 *
 * The service worker is a plain script that registers its listeners on
 * `self` at import time, so each test stubs a fake `self` before importing
 * it fresh and drives the captured `notificationclick` listener directly.
 */

const TARGET = "https://orbit.example/home";

function stubSelf({ matchAll }) {
  const listeners = {};
  const openWindow = vi.fn(async () => ({ url: TARGET, focused: true }));
  const fakeSelf = {
    location: { origin: "https://orbit.example" },
    addEventListener: (type, handler) => { listeners[type] = handler; },
    clients: { matchAll, openWindow },
    registration: { showNotification: vi.fn() },
  };
  vi.stubGlobal("self", fakeSelf);
  return { listeners, openWindow };
}

/** @param {string} url */
function clickEvent(url) {
  let waited = Promise.resolve();
  const notification = { close: vi.fn(), data: { url } };
  const event = {
    notification,
    waitUntil: (promise) => { waited = promise; },
  };
  return { event, notification, result: () => waited };
}

beforeEach(() => {
  vi.resetModules();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("notificationclick", () => {
  it("opens a new window when no tab already has that address", async () => {
    const { listeners, openWindow } = stubSelf({ matchAll: vi.fn(async () => []) });
    await import("../../web/src/service-worker.js");
    const { event, result } = clickEvent("/home");

    listeners.notificationclick(event);
    await result();

    expect(openWindow).toHaveBeenCalledWith(TARGET);
  });

  it("focuses the matching tab when it is still open", async () => {
    const focus = vi.fn(async () => ({ url: TARGET, focused: true }));
    const { listeners, openWindow } = stubSelf({
      matchAll: vi.fn(async () => [{ url: TARGET, focus }]),
    });
    await import("../../web/src/service-worker.js");
    const { event, result } = clickEvent("/home");

    listeners.notificationclick(event);
    await result();

    expect(focus).toHaveBeenCalled();
    expect(openWindow).not.toHaveBeenCalled();
  });

  it(
    "falls back to opening a window when the matching tab closes between matchAll and focus",
    async () => {
      const focus = vi.fn(async () => { throw new DOMException("client gone", "InvalidStateError"); });
      const { listeners, openWindow } = stubSelf({
        matchAll: vi.fn(async () => [{ url: TARGET, focus }]),
      });
      await import("../../web/src/service-worker.js");
      const { event, result } = clickEvent("/home");

      listeners.notificationclick(event);
      await result();

      expect(focus).toHaveBeenCalled();
      expect(openWindow).toHaveBeenCalledWith(TARGET);
    },
  );
});

/*
 * #1384 audit B W-F1 (ruling, note 74924): "try again" on the offline page
 * no longer unregisters the worker. The page posts `{ type: "orbit:direct" }`;
 * the worker sets a one-shot flag and leaves the NEXT navigation unanswered
 * (no `respondWith`), so the browser shows its own error page. A flag older
 * than 10 seconds is ignored, shell assets never use it up, other messages set
 * nothing, and the message is answered on `event.ports[0]`.
 */
const ORIGIN = "https://orbit.example";
const SHELL_ASSET = `${ORIGIN}/icon.svg`;

async function loadBypassWorker() {
  const listeners = {};
  vi.stubGlobal("self", {
    location: { origin: ORIGIN },
    addEventListener: (type, handler) => { (listeners[type] ||= []).push(handler); },
    clients: { matchAll: vi.fn(async () => []), openWindow: vi.fn() },
    registration: { showNotification: vi.fn() },
  });
  const cache = { match: vi.fn(async (key) => new Response(`cached:${key}`)), addAll: vi.fn(async () => {}) };
  vi.stubGlobal("caches", { open: vi.fn(async () => cache), keys: vi.fn(async () => []), delete: vi.fn() });
  vi.stubGlobal("fetch", vi.fn(async (req) => new Response(`network:${req.url}`)));
  vi.doMock("$app/manifest", () => ({ immutable: [], assets: [{ path: "/icon.svg" }], prerendered: [] }));
  vi.doMock("$app/env", () => ({ version: "v-test" }));
  await import("../../web/src/service-worker.js");

  /** Posts a message to the worker; resolves to what was sent on the port. */
  async function message(data, { port = true } = {}) {
    const postMessage = vi.fn();
    const event = { data, ports: port ? [{ postMessage }] : [], waitUntil: () => {} };
    for (const handler of listeners.message || []) handler(event);
    await Promise.resolve();
    return postMessage;
  }

  /** Dispatches a GET and resolves to { answered, body }. */
  async function get(url, mode = "navigate") {
    let answer = null;
    const event = { request: { url, method: "GET", mode }, respondWith: (p) => { answer = Promise.resolve(p); }, waitUntil: () => {} };
    for (const handler of listeners.fetch || []) handler(event);
    const response = answer ? await answer : null;
    return { answered: answer !== null, body: response ? await response.text() : null };
  }
  return { message, get };
}

describe("one-shot bypass for the next navigation (W-F1)", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); vi.doUnmock("$app/manifest"); vi.doUnmock("$app/env"); });

  it("a navigation with no earlier message is answered, as today", async () => {
    const worker = await loadBypassWorker();
    expect((await worker.get(`${ORIGIN}/home`)).answered).toBe(true);
    expect((await worker.get(`${ORIGIN}/home`)).answered).toBe(true);
  });

  it("after orbit:direct the next navigation is left unanswered, and the one after is answered", async () => {
    const worker = await loadBypassWorker();
    await worker.message({ type: "orbit:direct" });
    expect((await worker.get(`${ORIGIN}/home`)).answered).toBe(false);
    const after = await worker.get(`${ORIGIN}/home`);
    expect(after.answered).toBe(true);
    expect(after.body).toBe(`network:${ORIGIN}/home`);
  });

  it("answers the message with 'ok' on its port", async () => {
    const worker = await loadBypassWorker();
    const port = await worker.message({ type: "orbit:direct" });
    expect(port).toHaveBeenCalledTimes(1);
    expect(port).toHaveBeenCalledWith("ok");
  });

  it("does not throw when the message has no port", async () => {
    const worker = await loadBypassWorker();
    await expect(worker.message({ type: "orbit:direct" }, { port: false })).resolves.toBeDefined();
    expect((await worker.get(`${ORIGIN}/home`)).answered).toBe(false);
  });

  it("ignores a flag older than 10 seconds, and answers that navigation", async () => {
    const worker = await loadBypassWorker();
    await worker.message({ type: "orbit:direct" });
    vi.advanceTimersByTime(10_500);
    expect((await worker.get(`${ORIGIN}/home`)).answered).toBe(true);
    expect((await worker.get(`${ORIGIN}/home`)).answered).toBe(true);
  });

  it("still bypasses a navigation just inside the 10 seconds", async () => {
    const worker = await loadBypassWorker();
    await worker.message({ type: "orbit:direct" });
    vi.advanceTimersByTime(9_000);
    expect((await worker.get(`${ORIGIN}/home`)).answered).toBe(false);
  });

  it("a shell asset request between the message and the navigation is served from the cache and does not use up the flag", async () => {
    const worker = await loadBypassWorker();
    await worker.message({ type: "orbit:direct" });
    const asset = await worker.get(SHELL_ASSET, "no-cors");
    expect(asset.answered).toBe(true);
    expect(asset.body).toBe(`cached:${SHELL_ASSET}`);
    expect((await worker.get(`${ORIGIN}/home`)).answered).toBe(false);
    expect((await worker.get(`${ORIGIN}/home`)).answered).toBe(true);
  });

  it("another message type sets nothing and gets no answer", async () => {
    const worker = await loadBypassWorker();
    const port = await worker.message({ type: "orbit:something-else" });
    await worker.message("orbit:direct");
    await worker.message(undefined);
    expect(port).not.toHaveBeenCalled();
    expect((await worker.get(`${ORIGIN}/home`)).answered).toBe(true);
  });
});
