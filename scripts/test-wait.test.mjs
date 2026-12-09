import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS } from "./process-budget.mjs";
import { holds, nextTurn, until } from "./test-wait.mjs";

/*
 * #2039 chunk 2, section 2 of the wall-clock ruling. Paths assumed:
 * scripts/test-wait.mjs exports `until(label, condition, { unless })` and
 * `nextTurn()`; scripts/test-wait.sh defines `wait_for_path PATH [PID]`.
 * `unless` is a promise: when it settles first, `until` rejects naming the
 * label and, when it carries one, the reason. Everything runs on fake timers
 * or on events; nothing sleeps and nothing measures elapsed time.
 */
describe("until", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("resolves with the value once the condition holds", async () => {
    let ready = false;
    const done = until("ready", () => (ready ? "value" : false));
    let settled = false;
    done.then(() => { settled = true; });

    await vi.advanceTimersByTimeAsync(10_000);
    expect(settled).toBe(false);

    ready = true;
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(done).resolves.toBe("value");
  });

  it("resolves at once when the condition already holds", async () => {
    const done = until("already", () => true);
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(done).resolves.toBe(true);
  });

  it("accepts an async condition", async () => {
    let calls = 0;
    const done = until("async", async () => (++calls >= 3 ? "ok" : undefined));
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(done).resolves.toBe("ok");
  });

  it("polls the condition again while it does not hold", async () => {
    const condition = vi.fn(() => false);
    const done = until("never", condition);
    done.catch(() => {});
    await vi.advanceTimersByTimeAsync(10_000);
    expect(condition.mock.calls.length).toBeGreaterThan(1);
  });

  it("has no limit of its own: still pending past the 300 s hang guard", async () => {
    let ready = false;
    const done = until("patient", () => ready);
    let settled = false;
    done.then(() => { settled = true; }, () => { settled = true; });

    await vi.advanceTimersByTimeAsync(400_000);
    expect(settled).toBe(false);

    ready = true;
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(done).resolves.toBe(true);
  });

  it("rejects at once, naming the label and the reason, when unless settles first", async () => {
    let stop;
    const unless = new Promise((resolve) => { stop = resolve; });
    const done = until("the child to listen", () => false, { unless });
    const assertion = expect(done).rejects.toThrow(/the child to listen.*child exited with 3/su);

    stop("child exited with 3");
    await vi.advanceTimersByTimeAsync(0);
    await assertion;
  });

  it("rejects with the label even when unless carries no reason", async () => {
    const done = until("the marker", () => false, { unless: Promise.resolve() });
    const assertion = expect(done).rejects.toThrow(/the marker/u);
    await vi.advanceTimersByTimeAsync(0);
    await assertion;
  });

  it("resolves, not rejects, when the condition holds before unless settles", async () => {
    const unless = new Promise(() => {});
    const done = until("fast", () => "yes", { unless });
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(done).resolves.toBe("yes");
  });

  it("stops polling once unless has rejected the wait", async () => {
    const condition = vi.fn(() => false);
    const done = until("stopped", condition, { unless: Promise.resolve("gone") });
    done.catch(() => {});
    await vi.advanceTimersByTimeAsync(10_000);
    const callsAtStop = condition.mock.calls.length;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(condition.mock.calls.length).toBe(callsAtStop);
  });
});

describe("holds", () => {
  it("retries on any throw, and a failed wait reports the last assertion failure", async () => {
    const gaveUp = nextTurn().then(() => "test gave up");
    await expect(until("a state that never arrives", holds(() => expect(1).toBe(2)), { unless: gaveUp }))
      .rejects.toThrow(/gave up waiting for a state that never arrives[\s\S]*last assertion failure: expected 1 to be 2/u);
  });
  it("resolves once the assertion stops throwing", async () => {
    let ready = false;
    void nextTurn().then(() => { ready = true; });
    await until("the flag", holds(() => expect(ready).toBe(true)));
  });
});

describe("nextTurn", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("returns a promise that stays pending until one macrotask has run", async () => {
    let settled = false;
    nextTurn().then(() => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(true);
  });

  it("is one setTimeout with a zero delay, not a duration", async () => {
    const spy = vi.spyOn(globalThis, "setTimeout");
    const turn = nextTurn();
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0][1]).toBe(0);
    await vi.advanceTimersByTimeAsync(0);
    await turn;
  });

  it("yields exactly one turn: a timer queued before it has run, one queued after has not", async () => {
    const order = [];
    // eslint-disable-next-line no-restricted-syntax -- a fake-clock timer, queued to fix the order nextTurn must keep
    setTimeout(() => order.push("before"), 0);
    const turn = nextTurn().then(() => order.push("resumed"));
    // eslint-disable-next-line no-restricted-syntax -- a fake-clock timer, queued to fix the order nextTurn must keep
    setTimeout(() => order.push("after"), 0);

    await vi.advanceTimersByTimeAsync(0);
    await turn;
    expect(order.slice(0, 2)).toEqual(["before", "resumed"]);
  });
});

describe("wait_for_path (shell)", () => {
  vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS });
  const HELPER = new URL("./test-wait.sh", import.meta.url).pathname;
  let dir;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "wait-for-path-")); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  function waiter(path, pid) {
    const args = pid === undefined ? `"$1"` : `"$1" "$2"`;
    const child = spawn("bash", ["-c", `source "${HELPER}"; wait_for_path ${args}`, "bash", path, ...(pid === undefined ? [] : [String(pid)])], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    const started = new Promise((resolve) => child.on("spawn", resolve));
    const closed = new Promise((resolve) => child.on("close", (code) => resolve(code)));
    return { child, started, closed };
  }

  it("returns 0 when the path appears", async () => {
    const target = join(dir, "ready");
    const { started, closed } = waiter(target);
    await started;
    writeFileSync(target, "x");
    expect(await closed).toBe(0);
  });

  it("returns 0 at once for a path that is already there", async () => {
    const target = join(dir, "present");
    writeFileSync(target, "x");
    expect(await waiter(target).closed).toBe(0);
  });

  it("returns non-zero when the watched process exits before the path appears", async () => {
    const watched = spawn("cat", [], { stdio: ["pipe", "ignore", "ignore"] });
    const watchedGone = new Promise((resolve) => watched.on("close", resolve));
    const { started, closed } = waiter(join(dir, "never"), watched.pid);
    await started;
    watched.stdin.end();
    await watchedGone;
    expect(await closed).not.toBe(0);
  });

  it("returns 0 when the path appears while the watched process is still running", async () => {
    const watched = spawn("cat", [], { stdio: ["pipe", "ignore", "ignore"] });
    const watchedGone = new Promise((resolve) => watched.on("close", resolve));
    const target = join(dir, "ready");
    const { started, closed } = waiter(target, watched.pid);
    await started;
    writeFileSync(target, "x");
    const code = await closed;
    watched.stdin.end();
    await watchedGone;
    expect(code).toBe(0);
  });

  it("carries no try count: the helper source has no counter loop", async () => {
    const { readFileSync } = await import("node:fs");
    const source = readFileSync(HELPER, "utf8");
    expect(source).toMatch(/wait_for_path/u);
    expect(source).not.toMatch(/for\s+\w+\s+in\s+\$\(seq|for\s*\(\(|\bseq\s+\d+/u);
  });
});
