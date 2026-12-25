import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetLoggerForTests } from "@/lib/logger";
import { nextTurn, until } from "../../../scripts/test-wait.mjs";
import type { PasswordResetOutcome, PasswordResetWorker } from "./reset-request";
import { createPasswordResetQueue } from "./reset-queue";

/**
 * THE QUEUE BEHIND THE FORGOTTEN-PASSWORD FORM (#2172, ADR-0053 §2).
 *
 * The route puts what was typed on this queue and answers; one worker works
 * through it, one address at a time. Two rules keep a stranger from holding
 * it: one place per address, and a bounded line.
 *
 * Every worker here is a stub the test releases by hand, so what the queue
 * does while a send is slow is read off the stub and not off a clock. The
 * pause after a failed send belongs to the real worker; the flood with the
 * mail down is therefore tried against the real worker in
 * `tests/integration/password-reset-route-2172.test.ts`, and the flood with
 * slow mail is tried here, because slowness is only a stub that has not
 * answered yet.
 */

const WAITING_LIMIT = 64;

interface Held {
  typed: string;
  finish(outcome?: PasswordResetOutcome): void;
  fail(error: unknown): void;
}

/** A worker whose every call waits until the test lets it go. */
function heldWorker() {
  const calls: Held[] = [];
  const worker: PasswordResetWorker = {
    handle(typed) {
      return new Promise<PasswordResetOutcome>((resolve, reject) => {
        calls.push({ typed, finish: (outcome = "sent") => resolve(outcome), fail: reject });
      });
    },
  };
  return {
    worker,
    calls,
    /** What the worker has been asked for so far, as the queue's key would write it. */
    asked: () => calls.map((call) => call.typed.trim().toLowerCase()),
  };
}

let logged: string[] = [];
let spies: Array<ReturnType<typeof vi.spyOn>> = [];

beforeEach(() => {
  resetLoggerForTests();
  logged = [];
  const record = (...args: unknown[]) => { logged.push(args.map((arg) => String(arg)).join(" ")); };
  spies = [
    vi.spyOn(console, "log").mockImplementation(record),
    vi.spyOn(console, "warn").mockImplementation(record),
    vi.spyOn(console, "error").mockImplementation(record),
  ];
});

afterEach(() => {
  spies.forEach((spy) => spy.mockRestore());
});

const resetLines = () => logged.filter((line) => line.includes("auth.reset"));

describe("the forgotten-password queue", () => {
  it("takes an address and returns at once, without ever throwing", () => {
    const held = heldWorker();
    const queue = createPasswordResetQueue(held.worker);

    expect(queue.add("a@example.org")).toBeUndefined();
    expect(() => queue.add("b@example.org")).not.toThrow();
  });

  it("works one address at a time, in the order they arrived", async () => {
    const held = heldWorker();
    const queue = createPasswordResetQueue(held.worker);

    queue.add("a@example.org");
    queue.add("b@example.org");
    queue.add("c@example.org");
    await until("the first is being worked on", () => held.calls.length === 1);
    expect(held.asked()).toEqual(["a@example.org"]);
    expect(queue.size).toBe(3);

    held.calls[0].finish();
    await until("the second is being worked on", () => held.calls.length === 2);
    expect(held.asked()).toEqual(["a@example.org", "b@example.org"]);
    expect(queue.size).toBe(2);

    held.calls[1].finish();
    await until("the third is being worked on", () => held.calls.length === 3);
    held.calls[2].finish();
    await until("the queue is empty", () => queue.size === 0);
    expect(held.asked()).toEqual(["a@example.org", "b@example.org", "c@example.org"]);
  });

  it("gives A@Example.org with a trailing space and a@example.org one place", async () => {
    const held = heldWorker();
    const queue = createPasswordResetQueue(held.worker);

    queue.add("A@Example.org ");
    queue.add("a@example.org");
    queue.add("  A@EXAMPLE.ORG");

    expect(queue.size).toBe(1);
    await until("worked on", () => held.calls.length === 1);
    held.calls[0].finish();
    await until("empty", () => queue.size === 0);
    expect(held.calls).toHaveLength(1);
  });

  it("joins an address that is waiting, and one that is being worked on, instead of adding it", async () => {
    const held = heldWorker();
    const queue = createPasswordResetQueue(held.worker);
    queue.add("a@example.org");
    queue.add("b@example.org");
    await until("the first is being worked on", () => held.calls.length === 1);

    queue.add("a@example.org");
    queue.add("b@example.org");

    expect(queue.size).toBe(2);
    held.calls[0].finish();
    await until("the second is being worked on", () => held.calls.length === 2);
    held.calls[1].finish();
    await until("empty", () => queue.size === 0);
    expect(held.asked()).toEqual(["a@example.org", "b@example.org"]);
  });

  it("lets the same address be added again once its item is finished", async () => {
    const held = heldWorker();
    const queue = createPasswordResetQueue(held.worker);
    queue.add("a@example.org");
    await until("worked on", () => held.calls.length === 1);
    held.calls[0].finish();
    await until("empty", () => queue.size === 0);

    queue.add("a@example.org");

    expect(queue.size).toBe(1);
    await until("worked on again", () => held.calls.length === 2);
    held.calls[1].finish();
    await until("empty again", () => queue.size === 0);
  });

  it("holds at most 64 waiting besides the one being worked on, and drops the next with a queue_full line", async () => {
    const held = heldWorker();
    const queue = createPasswordResetQueue(held.worker);
    queue.add("first@example.org");
    await until("the first is being worked on", () => held.calls.length === 1);
    for (let index = 0; index < WAITING_LIMIT; index += 1) queue.add(`waiting-${index}@example.org`);
    expect(queue.size).toBe(WAITING_LIMIT + 1);
    expect(resetLines()).toEqual([]);

    queue.add("one-too-many@example.org");

    expect(queue.size).toBe(WAITING_LIMIT + 1);
    const lines = resetLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/(?<![\w])queue_full(?![\w])/u);
    expect(lines[0]).not.toContain("one-too-many");
    expect(lines[0]).not.toContain("example.org");

    // Everything held is worked through; the dropped address was never one of them.
    for (let done = 0; done <= WAITING_LIMIT; done += 1) {
      await nextTurn();
      await until(`item ${done} is being worked on`, () => held.calls.length === done + 1);
      held.calls[done].finish();
    }
    await until("empty", () => queue.size === 0);
    expect(held.asked()).not.toContain("one-too-many@example.org");
    expect(held.calls).toHaveLength(WAITING_LIMIT + 1);
  });

  it("joins an address already waiting when 64 are waiting, and logs nothing for it", async () => {
    const held = heldWorker();
    const queue = createPasswordResetQueue(held.worker);
    queue.add("first@example.org");
    await until("the first is being worked on", () => held.calls.length === 1);
    for (let index = 0; index < WAITING_LIMIT; index += 1) queue.add(`waiting-${index}@example.org`);
    expect(queue.size).toBe(WAITING_LIMIT + 1);

    queue.add("Waiting-7@Example.org ");

    expect(queue.size).toBe(WAITING_LIMIT + 1);
    expect(resetLines()).toEqual([]);
  });

  it("hands the worker the text trimmed, in the case it was typed in", async () => {
    const held = heldWorker();
    const queue = createPasswordResetQueue(held.worker);

    queue.add("   Member@Example.org \t");

    await until("worked on", () => held.calls.length === 1);
    expect(held.calls[0].typed).toBe("Member@Example.org");
    held.calls[0].finish();
    await until("empty", () => queue.size === 0);
  });

  it("takes a dropped address again once there is room", async () => {
    const held = heldWorker();
    const queue = createPasswordResetQueue(held.worker);
    queue.add("first@example.org");
    await until("the first is being worked on", () => held.calls.length === 1);
    for (let index = 0; index < WAITING_LIMIT; index += 1) queue.add(`waiting-${index}@example.org`);
    queue.add("late@example.org");
    expect(queue.size).toBe(WAITING_LIMIT + 1);

    held.calls[0].finish();
    await until("the next is being worked on", () => held.calls.length === 2);
    queue.add("late@example.org");

    expect(queue.size).toBe(WAITING_LIMIT + 1);
  });

  it("carries on after a worker that rejects, and after one that throws at once", async () => {
    const calls: string[] = [];
    const worker: PasswordResetWorker = {
      handle(typed) {
        calls.push(typed);
        if (typed.startsWith("sync")) throw new Error("worker broke at once");
        if (typed.startsWith("async")) return Promise.reject(new Error("worker broke later"));
        return Promise.resolve("sent");
      },
    };
    const queue = createPasswordResetQueue(worker);

    queue.add("async@example.org");
    queue.add("sync@example.org");
    queue.add("fine@example.org");

    await until("all three were tried", () => calls.length === 3);
    await until("empty", () => queue.size === 0);
    expect(calls.map((call) => call.trim().toLowerCase())).toEqual([
      "async@example.org",
      "sync@example.org",
      "fine@example.org",
    ]);
    queue.add("async@example.org");
    await until("the broken address can be asked for again", () => calls.length === 4);
  });

  it.each([
    ["empty text", ""],
    ["spaces only", "    "],
    ["more than 254 characters once trimmed", `${"x".repeat(250)}@example.org`],
  ])("drops %s with no place, no log line and no worker call", async (_label, typed) => {
    const held = heldWorker();
    const queue = createPasswordResetQueue(held.worker);

    queue.add(typed);
    queue.add(`  ${typed}  `);

    expect(queue.size).toBe(0);
    expect(resetLines()).toEqual([]);
    expect(held.calls).toEqual([]);
  });

  it("takes text of exactly 254 characters, however much space is round it", async () => {
    const held = heldWorker();
    const queue = createPasswordResetQueue(held.worker);
    const typed = `${"x".repeat(254 - "@example.org".length)}@example.org`;
    expect(typed).toHaveLength(254);

    queue.add(`   ${typed}   `);

    expect(queue.size).toBe(1);
    await until("worked on", () => held.calls.length === 1);
    held.calls[0].finish();
    await until("empty", () => queue.size === 0);
  });

  it("holds one place for a thousand requests for one address, and serves the next address second (slow mail)", async () => {
    const held = heldWorker();
    const queue = createPasswordResetQueue(held.worker);
    let most = 0;

    for (let request = 0; request < 1000; request += 1) {
      queue.add(request % 2 === 0 ? "member-a@example.org" : " Member-A@Example.org");
      most = Math.max(most, queue.size);
    }
    queue.add("member-b@example.org");
    most = Math.max(most, queue.size);

    expect(most).toBeLessThanOrEqual(2);
    await until("A is being worked on", () => held.calls.length === 1);
    expect(held.asked()).toEqual(["member-a@example.org"]);
    // Still slow: the 1000 requests added nothing, and B waits its turn.
    expect(queue.size).toBe(2);
    held.calls[0].finish();
    await until("B is being worked on second", () => held.calls.length === 2);
    expect(held.asked()).toEqual(["member-a@example.org", "member-b@example.org"]);
    held.calls[1].finish();
    await until("empty", () => queue.size === 0);
    expect(held.calls).toHaveLength(2);
  });
});
