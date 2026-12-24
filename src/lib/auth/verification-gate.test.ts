import { afterEach, describe, expect, it, vi } from "vitest";
import {
  VERIFICATION_MAX_CONCURRENT,
  VERIFICATION_MAX_QUEUED,
  VERIFICATION_QUEUE_WAIT_MS,
  VerificationGate,
  type VerificationLane,
} from "./verification-gate";

/** A promise this test resolves by hand, standing in for a derivation. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

describe("the Argon2id verification gate", () => {
  it("ships the limits ADR-0021 §4 fixed", () => {
    expect(VERIFICATION_MAX_CONCURRENT).toBe(2);
    expect(VERIFICATION_MAX_QUEUED).toBe(16);
    expect(VERIFICATION_QUEUE_WAIT_MS).toBe(5_000);
  });

  it("runs two derivations, queues sixteen, refuses the nineteenth caller", async () => {
    const gate = new VerificationGate();
    const tasks = Array.from({ length: 18 }, () => deferred<string>());
    const runs = tasks.map((task, index) => gate.run(async () => `${await task.promise}-${index}`));

    expect(gate.running).toBe(2);
    expect(gate.waiting).toBe(16);

    await expect(gate.run(async () => "nineteenth")).rejects.toMatchObject({
      name: "VerificationGateRefusedError",
      reason: "queue_full",
    });

    // Completing one hands its slot to the head of the queue rather than
    // leaving the gate idle.
    tasks[0].resolve("done");
    await expect(runs[0]).resolves.toBe("done-0");
    expect(gate.running).toBe(2);
    expect(gate.waiting).toBe(15);

    for (const task of tasks) task.resolve("done");
    await Promise.all(runs);
    expect(gate.running).toBe(0);
    expect(gate.waiting).toBe(0);
  });

  it("refuses a caller that waits longer than the queue bound", async () => {
    const gate = new VerificationGate({ maxConcurrent: 1, maxQueued: 4, queueWaitMs: 20 });
    const blocker = deferred<string>();
    const held = gate.run(() => blocker.promise);

    await expect(gate.run(async () => "queued")).rejects.toMatchObject({ reason: "queue_timeout" });
    expect(gate.waiting).toBe(0);

    blocker.resolve("held");
    await expect(held).resolves.toBe("held");
    expect(gate.running).toBe(0);
  });

  it("releases the slot when the task throws", async () => {
    const gate = new VerificationGate({ maxConcurrent: 1, maxQueued: 1 });

    await expect(gate.run(async () => {
      throw new Error("derivation failed");
    })).rejects.toThrow("derivation failed");

    expect(gate.running).toBe(0);
    await expect(gate.run(async () => "after")).resolves.toBe("after");
  });
});

describe("the verification gate lanes", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  /** A run held on a promise this test resolves; records when it starts and how it ends. */
  function hold(gate: VerificationGate, lane: VerificationLane, label: string, started: string[]) {
    const task = deferred<string>();
    const state: { outcome?: string } = {};
    const run = gate
      .run(async () => {
        started.push(label);
        return task.promise;
      }, lane)
      .then(
        (value) => {
          state.outcome = value;
        },
        (error: { reason?: string }) => {
          state.outcome = `refused:${error.reason}`;
        },
      );
    return { label, state, run, release: () => task.resolve(label) };
  }

  /** Lets every pending promise step settle; real timers only. */
  const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

  /** Always releases and awaits what a test started, so no slot stays held. */
  async function drain(runs: ReturnType<typeof hold>[]) {
    for (const entry of runs) entry.release();
    await Promise.all(runs.map((entry) => entry.run));
  }

  it("queues a proven caller on a full queue by refusing the newest open waiter", async () => {
    const gate = new VerificationGate();
    const started: string[] = [];
    const runs = Array.from({ length: 18 }, (_, index) => hold(gate, "open", `open-${index}`, started));
    try {
      expect(gate.running).toBe(2);
      expect(gate.waiting).toBe(16);

      runs.push(hold(gate, "proven", "proven", started));
      await flush();

      expect(runs[17].state.outcome).toBe("refused:queue_full");
      expect(runs[16].state.outcome).toBeUndefined();
      expect(gate.running).toBe(2);
      expect(gate.waiting).toBe(16);
    } finally {
      await drain(runs);
    }
  });

  it("runs a proven waiter on the next release, ahead of earlier open waiters", async () => {
    const gate = new VerificationGate();
    const started: string[] = [];
    const runs = Array.from({ length: 18 }, (_, index) => hold(gate, "open", `open-${index}`, started));
    try {
      runs.push(hold(gate, "proven", "proven", started));
      runs[0].release();
      await runs[0].run;
      await flush();

      expect(started).toEqual(["open-0", "open-1", "proven"]);
      expect(gate.running).toBe(2);
    } finally {
      await drain(runs);
    }
  });

  it("refuses a seventeenth proven waiter and any open caller when sixteen proven are waiting", async () => {
    const gate = new VerificationGate();
    const started: string[] = [];
    const runs = Array.from({ length: 18 }, (_, index) => hold(gate, "proven", `proven-${index}`, started));
    try {
      runs.push(hold(gate, "proven", "proven-extra", started), hold(gate, "open", "open-extra", started));
      await flush();

      expect(runs[18].state.outcome).toBe("refused:queue_full");
      expect(runs[19].state.outcome).toBe("refused:queue_full");
      for (const entry of runs.slice(0, 18)) expect(entry.state.outcome).toBeUndefined();
      expect(gate.waiting).toBe(16);
    } finally {
      await drain(runs);
    }
  });

  it("never runs more than two or queues more than sixteen in any mix of lanes", async () => {
    const gate = new VerificationGate();
    const started: string[] = [];
    const runs: ReturnType<typeof hold>[] = [];
    try {
      for (let index = 0; index < 40; index += 1) {
        runs.push(hold(gate, index % 3 === 0 ? "proven" : "open", `caller-${index}`, started));
        if (index % 7 === 6) runs[index - 5].release();
        await flush();
        expect(gate.running).toBeLessThanOrEqual(2);
        expect(gate.waiting).toBeLessThanOrEqual(16);
      }
    } finally {
      await drain(runs);
    }
    expect(gate.running).toBe(0);
    expect(gate.waiting).toBe(0);
  });

  it("refuses a proven waiter that waits the full five seconds", async () => {
    vi.useFakeTimers();
    const gate = new VerificationGate();
    const started: string[] = [];
    const runs = [hold(gate, "open", "first", started), hold(gate, "open", "second", started)];
    try {
      const waiter = hold(gate, "proven", "proven", started);
      runs.push(waiter);
      expect(gate.waiting).toBe(1);

      await vi.advanceTimersByTimeAsync(VERIFICATION_QUEUE_WAIT_MS);

      expect(waiter.state.outcome).toBe("refused:queue_timeout");
      expect(gate.waiting).toBe(0);
    } finally {
      await drain(runs);
    }
  });
});
