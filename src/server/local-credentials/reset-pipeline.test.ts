import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetLoggerForTests } from "@/lib/logger";
import { nextTurn, until } from "../../../scripts/test-wait.mjs";
import { createPasswordResetPipeline } from "./reset-pipeline";
import type { ResetClock } from "./reset-request";

/**
 * THE PIPELINE BEHIND THE FORGOTTEN-PASSWORD FORM (#2172, ADR-0053 §2,
 * revised 2026-12-25): intake, share, order.
 *
 * The route offers what was typed, and the source it came from, and answers.
 * Stage 1 looks the text up, one at a time; stage 2 sends, one place per
 * account, two at a time. Every collaborator here is a stub the test releases
 * by hand, and the only clock is the one the test moves, so what the pipeline
 * does while the database or the mail is slow is read off a stub that has not
 * answered yet.
 *
 * What needs the real database and the real send stage (the order of two
 * sends and their cut-offs, how an address is typed, shutdown with a send in
 * progress, a mail that keeps failing) is in
 * `tests/integration/password-reset-pipeline-2172.test.ts`.
 *
 * Counting follows the revised text: the text being looked up is not one of
 * the 64 that may wait, but it does count towards its source's 8.
 */

const WAITING_LIMIT = 64;
const SHARE = 8;

/** A clock that only moves when the test moves it. */
class ManualClock implements ResetClock {
  private time = 1_000_000;
  private readonly timers = new Set<{ at: number; run: () => void }>();

  now(): number {
    return this.time;
  }

  after(milliseconds: number, run: () => void): () => void {
    const timer = { at: this.time + milliseconds, run };
    this.timers.add(timer);
    return () => { this.timers.delete(timer); };
  }

  advance(milliseconds: number): void {
    const target = this.time + milliseconds;
    for (;;) {
      const due = [...this.timers].filter((timer) => timer.at <= target).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      this.timers.delete(due);
      this.time = Math.max(this.time, due.at);
      due.run();
    }
    this.time = target;
  }
}

interface PendingLookup { typed: string; found(userId: string): void; none(): void; fail(error: unknown): void }
interface PendingSend { accountId: string; finish(): void; fail(error: unknown): void }

/** A lookup and a sender whose every call waits until the test lets it go. */
function heldStages() {
  const lookups: PendingLookup[] = [];
  const sends: PendingSend[] = [];
  return {
    lookups,
    sends,
    lookUp: (typed: string) => new Promise<{ userId: string } | null>((resolve, reject) => {
      lookups.push({ typed, found: (userId) => resolve({ userId }), none: () => resolve(null), fail: reject });
    }),
    sender: {
      handle: (accountId: string) => new Promise<unknown>((resolve, reject) => {
        sends.push({ accountId, finish: () => resolve("sent"), fail: reject });
      }),
    },
  };
}

/** A lookup that answers at once from a table of what was typed, and a sender that is held. */
function tableLookup(table: Record<string, string>) {
  const looked: string[] = [];
  const sends: PendingSend[] = [];
  return {
    looked,
    sends,
    lookUp: async (typed: string) => {
      looked.push(typed);
      const userId = table[typed.trim().toLowerCase()];
      return userId ? { userId } : null;
    },
    sender: {
      handle: (accountId: string) => new Promise<unknown>((resolve, reject) => {
        sends.push({ accountId, finish: () => resolve("sent"), fail: reject });
      }),
    },
  };
}

const MAIL = { async sendEmail() {} };

let logged: string[] = [];
let spies: Array<ReturnType<typeof vi.spyOn>> = [];
let clock: ManualClock;
let started: Array<{ stop(): Promise<void> }> = [];

beforeEach(() => {
  resetLoggerForTests();
  logged = [];
  clock = new ManualClock();
  started = [];
  const record = (...args: unknown[]) => { logged.push(args.map((arg) => String(arg)).join(" ")); };
  spies = [
    vi.spyOn(console, "log").mockImplementation(record),
    vi.spyOn(console, "warn").mockImplementation(record),
    vi.spyOn(console, "error").mockImplementation(record),
  ];
});

afterEach(async () => {
  for (const pipeline of started) {
    /* Stopping waits up to 3 seconds on the injected clock for a lookup that has not answered. */
    const stopping = pipeline.stop();
    clock.advance(3_000);
    await stopping;
  }
  spies.forEach((spy) => spy.mockRestore());
});

type Options = NonNullable<Parameters<typeof createPasswordResetPipeline>[0]>;

function pipelineOf(options: Options) {
  const pipeline = createPasswordResetPipeline({ mailer: MAIL, clock, ...options });
  started.push(pipeline);
  return pipeline;
}

const linesWith = (word: string) =>
  logged.filter((line) => line.includes("auth.reset") && new RegExp(`(?<![\\w])${word}(?![\\w])`, "u").test(line));
const resetLines = () => logged.filter((line) => line.includes("auth.reset"));

/** A few turns of the event loop: enough for what is already settled to be passed along. */
async function settle(): Promise<void> {
  for (let turn = 0; turn < 5; turn += 1) await nextTurn();
}

describe("offering a typed address", () => {
  it("returns at once and never throws, whatever was typed and whatever the stages do", async () => {
    const stages = heldStages();
    const pipeline = pipelineOf({ lookUp: stages.lookUp, sender: stages.sender });

    expect(pipeline.offer("a@example.org", "198.51.100.1")).toBeUndefined();
    expect(() => pipeline.offer("", null)).not.toThrow();
    expect(() => pipeline.offer("x".repeat(10_000), "198.51.100.1")).not.toThrow();
  });

  it("looks texts up one at a time, oldest first, and counts those waiting and the one being looked up", async () => {
    const stages = heldStages();
    const pipeline = pipelineOf({ lookUp: stages.lookUp, sender: stages.sender });

    pipeline.offer("a@example.org", null);
    pipeline.offer("b@example.org", null);
    pipeline.offer("c@example.org", null);
    await until("the first is being looked up", () => stages.lookups.length === 1);
    expect(stages.lookups.map((lookup) => lookup.typed.trim().toLowerCase())).toEqual(["a@example.org"]);
    expect(pipeline.intake).toBe(3);

    stages.lookups[0].none();
    await until("the second is being looked up", () => stages.lookups.length === 2);
    expect(pipeline.intake).toBe(2);
    stages.lookups[1].none();
    await until("the third is being looked up", () => stages.lookups.length === 3);
    stages.lookups[2].none();
    await until("the intake is empty", () => pipeline.intake === 0);
    expect(stages.lookups.map((lookup) => lookup.typed.trim().toLowerCase()))
      .toEqual(["a@example.org", "b@example.org", "c@example.org"]);
  });

  it("adds nothing for a text already waiting, however its case and spaces differ, and takes it again once it is done", async () => {
    const stages = heldStages();
    const pipeline = pipelineOf({ lookUp: stages.lookUp, sender: stages.sender });
    pipeline.offer("first@example.org", null);
    await until("the first is being looked up", () => stages.lookups.length === 1);
    pipeline.offer("A@Example.org ", null);

    pipeline.offer("a@example.org", null);
    pipeline.offer("  A@EXAMPLE.ORG", null);

    expect(pipeline.intake).toBe(2);
    stages.lookups[0].none();
    await until("the waiting one is being looked up", () => stages.lookups.length === 2);
    stages.lookups[1].none();
    await until("empty", () => pipeline.intake === 0);
    pipeline.offer("a@example.org", null);
    expect(pipeline.intake).toBe(1);
  });

  it.each([
    ["empty text", ""],
    ["spaces only", "    "],
    ["more than 254 characters once trimmed", `${"x".repeat(250)}@example.org`],
  ])("discards %s with no place, no log line and no lookup", async (_label, typed) => {
    const stages = heldStages();
    const pipeline = pipelineOf({ lookUp: stages.lookUp, sender: stages.sender });

    pipeline.offer(typed, null);
    pipeline.offer(`  ${typed}  `, "198.51.100.1");
    await settle();

    expect(pipeline.intake).toBe(0);
    expect(resetLines()).toEqual([]);
    expect(stages.lookups).toEqual([]);
  });

  it("takes text of exactly 254 characters, however much space is round it", async () => {
    const stages = heldStages();
    const pipeline = pipelineOf({ lookUp: stages.lookUp, sender: stages.sender });
    const typed = `${"x".repeat(254 - "@example.org".length)}@example.org`;

    pipeline.offer(`   ${typed}   `, null);

    expect(pipeline.intake).toBe(1);
    await until("looked up", () => stages.lookups.length === 1);
  });

  it("hands the lookup the trimmed text in the case it was typed", async () => {
    const stages = heldStages();
    const pipeline = pipelineOf({ lookUp: stages.lookUp, sender: stages.sender });

    pipeline.offer("  Mixed.Case@Example.ORG \t", null);
    await until("the text is being looked up", () => stages.lookups.length === 1);

    expect(stages.lookups[0].typed).toBe("Mixed.Case@Example.ORG");
  });

  it("carries on after a lookup that rejects or throws, and after a sender that does", async () => {
    const handed: string[] = [];
    const pipeline = pipelineOf({
      lookUp: (typed) => {
        if (typed.startsWith("sync")) throw new Error("lookup broke at once");
        if (typed.startsWith("async")) return Promise.reject(new Error("lookup broke later"));
        return Promise.resolve({ userId: typed.startsWith("send-throws") ? "T" : "F" });
      },
      sender: {
        handle: (accountId) => {
          handed.push(accountId);
          if (accountId === "T") throw new Error("sender broke at once");
          return Promise.resolve("sent");
        },
      },
    });

    pipeline.offer("async@example.org", null);
    pipeline.offer("sync@example.org", null);
    pipeline.offer("send-throws@example.org", null);
    pipeline.offer("fine@example.org", null);

    await until("everything was tried", () => handed.length === 2 && pipeline.intake === 0 && pipeline.sends === 0);
    expect(handed).toEqual(["T", "F"]);
  });
});

describe("the 64 places of the intake", () => {
  it("joins a text already waiting when 64 are waiting, and logs nothing", async () => {
    const stages = heldStages();
    const pipeline = pipelineOf({ lookUp: stages.lookUp, sender: stages.sender });
    pipeline.offer("first@example.org", null);
    await until("the first is being looked up", () => stages.lookups.length === 1);
    for (let index = 0; index < WAITING_LIMIT; index += 1) pipeline.offer(`waiting-${index}@example.org`, null);
    expect(pipeline.intake).toBe(WAITING_LIMIT + 1);

    pipeline.offer("  WAITING-3@Example.org ", null);

    expect(pipeline.intake).toBe(WAITING_LIMIT + 1);
    expect(resetLines()).toEqual([]);
  });

  it("holds 64 waiting besides the one being looked up, and drops the next with a queue_full line", async () => {
    const stages = heldStages();
    const pipeline = pipelineOf({ lookUp: stages.lookUp, sender: stages.sender });
    pipeline.offer("first@example.org", null);
    await until("the first is being looked up", () => stages.lookups.length === 1);
    for (let index = 0; index < WAITING_LIMIT; index += 1) pipeline.offer(`waiting-${index}@example.org`, null);
    expect(pipeline.intake).toBe(WAITING_LIMIT + 1);
    expect(resetLines()).toEqual([]);

    pipeline.offer("one-too-many@example.org", null);

    expect(pipeline.intake).toBe(WAITING_LIMIT + 1);
    const lines = linesWith("queue_full");
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain("one-too-many");
    expect(lines[0]).not.toContain("example.org");
  });

  it("takes a dropped text again once there is room", async () => {
    const stages = heldStages();
    const pipeline = pipelineOf({ lookUp: stages.lookUp, sender: stages.sender });
    pipeline.offer("first@example.org", null);
    await until("the first is being looked up", () => stages.lookups.length === 1);
    for (let index = 0; index < WAITING_LIMIT; index += 1) pipeline.offer(`waiting-${index}@example.org`, null);
    pipeline.offer("late@example.org", null);
    expect(pipeline.intake).toBe(WAITING_LIMIT + 1);

    stages.lookups[0].none();
    await until("the next is being looked up", () => stages.lookups.length === 2);
    pipeline.offer("late@example.org", null);

    expect(pipeline.intake).toBe(WAITING_LIMIT + 1);
  });

  it("gives no share to a caller whose source is not known, so 64 wait and the 65th is dropped", async () => {
    const stages = heldStages();
    const pipeline = pipelineOf({ lookUp: stages.lookUp, sender: stages.sender });
    pipeline.offer("first@example.org", null);
    await until("the first is being looked up", () => stages.lookups.length === 1);

    for (let index = 0; index < WAITING_LIMIT; index += 1) pipeline.offer(`nobody-${index}@example.org`, null);
    expect(pipeline.intake).toBe(WAITING_LIMIT + 1);
    pipeline.offer("the-65th@example.org", null);

    expect(pipeline.intake).toBe(WAITING_LIMIT + 1);
    expect(linesWith("queue_full")).toHaveLength(1);
  });
});

describe("a source's share of eight", () => {
  it("lets one source hold 8 places, the one being looked up included, and drops its next with a queue_full line", async () => {
    const stages = heldStages();
    const pipeline = pipelineOf({ lookUp: stages.lookUp, sender: stages.sender });
    pipeline.offer("s-0@example.org", "198.51.100.1");
    await until("the first is being looked up", () => stages.lookups.length === 1);
    for (let index = 1; index < SHARE; index += 1) pipeline.offer(`s-${index}@example.org`, "198.51.100.1");
    expect(pipeline.intake).toBe(SHARE);
    expect(resetLines()).toEqual([]);

    pipeline.offer("s-8@example.org", "198.51.100.1");

    expect(pipeline.intake).toBe(SHARE);
    expect(linesWith("queue_full")).toHaveLength(1);
    pipeline.offer("other@example.org", "198.51.100.2");
    expect(pipeline.intake).toBe(SHARE + 1);
  });

  it("gives a place back to its source when the lookup ends", async () => {
    const stages = heldStages();
    const pipeline = pipelineOf({ lookUp: stages.lookUp, sender: stages.sender });
    for (let index = 0; index < SHARE; index += 1) pipeline.offer(`s-${index}@example.org`, "198.51.100.1");
    await until("the first is being looked up", () => stages.lookups.length === 1);
    pipeline.offer("refused@example.org", "198.51.100.1");
    expect(pipeline.intake).toBe(SHARE);

    stages.lookups[0].none();
    await until("the next is being looked up", () => stages.lookups.length === 2);
    pipeline.offer("taken@example.org", "198.51.100.1");

    expect(pipeline.intake).toBe(SHARE);
  });

  it("holds a source of 1,000 made-up texts in one turn to 8 places, and still takes a member from another source", async () => {
    const accounts = tableLookup({ "member-b@example.org": "B" });
    const pipeline = pipelineOf({ lookUp: accounts.lookUp, sender: accounts.sender });
    let most = 0;

    for (let index = 0; index < 1000; index += 1) {
      pipeline.offer(`made-up-${index}@example.org`, "198.51.100.1");
      most = Math.max(most, pipeline.intake);
    }
    pipeline.offer("member-b@example.org", "203.0.113.9");
    most = Math.max(most, pipeline.intake);

    expect(most).toBeLessThanOrEqual(SHARE + 1);
    expect(linesWith("queue_full")).not.toEqual([]);
    await until("B's account is handed to the send stage", () => accounts.sends.some((send) => send.accountId === "B"));
    expect(accounts.looked.filter((typed) => typed.startsWith("member-b"))).toHaveLength(1);
  });

  it("takes an eighth source when seven hold 8 each, and drops a ninth when eight hold 8 each, still answering normally", async () => {
    const stages = heldStages();
    const pipeline = pipelineOf({ lookUp: stages.lookUp, sender: stages.sender });
    // One text of its own being looked up, so that 64 waiting means exactly the sources' places.
    pipeline.offer("looked-up@example.org", "198.51.100.200");
    await until("it is being looked up", () => stages.lookups.length === 1);
    const fill = (source: number) => {
      for (let index = 0; index < SHARE; index += 1) pipeline.offer(`source-${source}-${index}@example.org`, `198.51.100.${source}`);
    };
    for (let source = 1; source <= 7; source += 1) fill(source);
    expect(pipeline.intake).toBe(1 + 7 * SHARE);

    pipeline.offer("source-8-0@example.org", "198.51.100.8");

    expect(pipeline.intake).toBe(1 + 7 * SHARE + 1);
    expect(resetLines()).toEqual([]);
    for (let index = 1; index < SHARE; index += 1) pipeline.offer(`source-8-${index}@example.org`, "198.51.100.8");
    expect(pipeline.intake).toBe(1 + WAITING_LIMIT);

    pipeline.offer("source-9-0@example.org", "198.51.100.9");

    expect(pipeline.intake).toBe(1 + WAITING_LIMIT);
    expect(linesWith("queue_full")).toHaveLength(1);
  });

  it("holds everybody to 8 places together when all of them show the same source", async () => {
    const stages = heldStages();
    const pipeline = pipelineOf({ lookUp: stages.lookUp, sender: stages.sender });
    pipeline.offer("one@example.org", "198.51.100.1");
    await until("the first is being looked up", () => stages.lookups.length === 1);
    for (let index = 2; index <= SHARE; index += 1) pipeline.offer(`caller-${index}@example.org`, "198.51.100.1");
    expect(pipeline.intake).toBe(SHARE);

    pipeline.offer("the-ninth@example.org", "198.51.100.1");

    expect(pipeline.intake).toBe(SHARE);
    expect(linesWith("queue_full")).toHaveLength(1);
  });
});

describe("the lookup stage", () => {
  it("gives a lookup up after 5 seconds of the injected clock, logs database_slow and looks the next text up", async () => {
    const stages = heldStages();
    const pipeline = pipelineOf({ lookUp: stages.lookUp, sender: stages.sender });
    pipeline.offer("stuck@example.org", null);
    pipeline.offer("next@example.org", null);
    await until("the first is being looked up", () => stages.lookups.length === 1);

    clock.advance(4_999);
    await settle();
    expect(stages.lookups).toHaveLength(1);
    expect(pipeline.intake).toBe(2);
    expect(linesWith("database_slow")).toEqual([]);

    clock.advance(1);
    await until("the next text is being looked up", () => stages.lookups.length === 2);

    expect(pipeline.intake).toBe(1);
    expect(linesWith("database_slow")).toHaveLength(1);
    expect(logged.join("\n")).not.toContain("example.org");
    stages.lookups[1].none();
    await until("empty", () => pipeline.intake === 0);
  });

  it("does not wait for mail: with two sends pending, 50 further unknown texts are all looked up", async () => {
    const accounts = tableLookup({ "a1@example.org": "A1", "a2@example.org": "A2" });
    const pipeline = pipelineOf({ lookUp: accounts.lookUp, sender: accounts.sender });
    pipeline.offer("a1@example.org", null);
    pipeline.offer("a2@example.org", null);
    await until("two sends are pending", () => accounts.sends.length === 2);

    for (let index = 0; index < 50; index += 1) pipeline.offer(`unknown-${index}@example.org`, null);

    await until("the intake is empty", () => pipeline.intake === 0);
    expect(accounts.looked).toHaveLength(52);
    expect(accounts.sends).toHaveLength(2);
  });

  it("stops at once, with the one word mail_not_configured and no lookup, when this Orbit has no mail", async () => {
    const stages = heldStages();
    const pipeline = pipelineOf({ mailer: null, lookUp: stages.lookUp, sender: stages.sender });

    pipeline.offer("member@example.org", null);
    await settle();

    expect(stages.lookups).toEqual([]);
    expect(pipeline.intake).toBe(0);
    expect(linesWith("mail_not_configured")).not.toEqual([]);
    expect(logged.join("\n")).not.toContain("example.org");
  });
});

describe("the send stage's set", () => {
  it("gives an account one place however many texts name it, so a thousand hand-overs mail once", async () => {
    const accounts = tableLookup({});
    const sameAccount = { async lookUp(typed: string) { accounts.looked.push(typed); return { userId: "ONE" }; } };
    const pipeline = pipelineOf({ lookUp: sameAccount.lookUp, sender: accounts.sender });

    for (let batch = 0; batch < 20; batch += 1) {
      for (let index = 0; index < 50; index += 1) pipeline.offer(`spelling-${batch}-${index}@example.org`, null);
      await until(`batch ${batch} is looked up`, () => pipeline.intake === 0);
    }

    expect(accounts.looked).toHaveLength(1000);
    expect(accounts.sends).toHaveLength(1);
    expect(pipeline.sends).toBe(1);
  }, 30_000);

  it("works two accounts at once, oldest first, and starts the next as one finishes", async () => {
    const accounts = tableLookup({
      "a1@example.org": "A1", "a2@example.org": "A2", "a3@example.org": "A3", "a4@example.org": "A4", "b@example.org": "B",
    });
    const pipeline = pipelineOf({ lookUp: accounts.lookUp, sender: accounts.sender });

    for (const typed of ["a1", "a2", "a3", "a4", "b"]) pipeline.offer(`${typed}@example.org`, null);
    await until("everything is looked up", () => pipeline.intake === 0 && pipeline.sends === 5);
    await settle();

    expect(accounts.sends.map((send) => send.accountId)).toEqual(["A1", "A2"]);

    accounts.sends[0].finish();
    await until("A3 starts", () => accounts.sends.length === 3);
    accounts.sends[1].finish();
    await until("A4 starts", () => accounts.sends.length === 4);
    accounts.sends[2].finish();
    await until("B starts", () => accounts.sends.length === 5);
    expect(accounts.sends.map((send) => send.accountId)).toEqual(["A1", "A2", "A3", "A4", "B"]);
    accounts.sends[3].finish();
    accounts.sends[4].finish();
    await until("nothing is left", () => pipeline.sends === 0);
  });

  it("lets an account be handed over again once its turn has ended", async () => {
    const accounts = tableLookup({ "a@example.org": "A" });
    const pipeline = pipelineOf({ lookUp: accounts.lookUp, sender: accounts.sender });
    pipeline.offer("a@example.org", null);
    await until("A's send is pending", () => accounts.sends.length === 1);
    accounts.sends[0].finish();
    await until("nothing is left", () => pipeline.sends === 0 && pipeline.intake === 0);

    pipeline.offer("a@example.org", null);

    await until("A's second turn", () => accounts.sends.length === 2);
  });

  it("keeps the log free of every address and account id it was given", async () => {
    const accounts = tableLookup({ "member@example.org": "ACCOUNT-ID-7" });
    const pipeline = pipelineOf({ lookUp: accounts.lookUp, sender: accounts.sender });
    for (let index = 0; index < 20; index += 1) pipeline.offer(`made-up-${index}@example.org`, "198.51.100.1");
    pipeline.offer("member@example.org", "203.0.113.9");
    await until("handed over", () => accounts.sends.length === 1);

    const everything = logged.join("\n");
    for (const secret of ["example.org", "ACCOUNT-ID-7", "198.51.100.1", "203.0.113.9"]) {
      expect(everything).not.toContain(secret);
    }
  });
});

describe("stopping", () => {
  it("empties the intake and the waiting send places with one dropped_at_shutdown line, leaves sends in progress alone, and takes nothing afterwards", async () => {
    const stages = heldStages();
    const pipeline = pipelineOf({ lookUp: stages.lookUp, sender: stages.sender });
    for (const typed of ["a", "b", "c"]) pipeline.offer(`${typed}@example.org`, null);
    for (let index = 0; index < 3; index += 1) {
      await until(`lookup ${index} is pending`, () => stages.lookups.length === index + 1);
      stages.lookups[index].found(`ACCOUNT-${index}`);
    }
    await until("two sends are pending and one waits", () => stages.sends.length === 2 && pipeline.sends === 3);
    pipeline.offer("d@example.org", null);
    pipeline.offer("e@example.org", null);
    await until("D is being looked up", () => stages.lookups.length === 4);
    resetLoggerForTests();
    logged = [];

    const stopping = pipeline.stop();
    // It waits up to 3 seconds in all for the lookup that has not answered, and no longer.
    clock.advance(3_000);
    await stopping;
    stages.lookups[3].none();
    await settle();

    expect(pipeline.intake).toBe(0);
    expect(linesWith("dropped_at_shutdown")).toHaveLength(1);
    expect(linesWith("mail_not_configured")).toEqual([]);
    // It did not wait for the sends in progress, and the waiting account is never worked on.
    stages.sends[0].finish();
    stages.sends[1].finish();
    await settle();
    expect(stages.sends).toHaveLength(2);

    const lookupsBefore = stages.lookups.length;
    pipeline.offer("late@example.org", null);
    await settle();
    expect(pipeline.intake).toBe(0);
    expect(stages.lookups).toHaveLength(lookupsBefore);
  });
});
